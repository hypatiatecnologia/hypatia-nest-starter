/**
 * Process-wide shutdown state and deadline.
 *
 * A module-level flag (not a DI provider) is set synchronously by a signal
 * listener registered before `app.enableShutdownHooks()`. Node runs listeners
 * in registration order, so readiness flips to 503 before Nest starts
 * `onModuleDestroy` — no dependency on hook ordering between providers.
 */

// Below the k8s default terminationGracePeriodSeconds (30 s): exit on our own
// terms, with a log line, instead of being SIGKILLed mid-flush.
export const SHUTDOWN_DEADLINE_MS = 25_000;

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function markShuttingDown(): void {
  shuttingDown = true;
}

export function resetShutdownStateForTests(): void {
  shuttingDown = false;
}

interface ShutdownProcess {
  once(event: string, listener: (signal: string) => void): unknown;
  exit(code: number): never | void;
}

/**
 * Must be called before `app.enableShutdownHooks()`. Uses `once` so that,
 * when Nest re-raises the signal after `close()`, no listener of ours remains
 * and the default handler terminates the process.
 */
export function registerShutdownSignals(
  logger: { error(message: string): void },
  proc: ShutdownProcess = process,
): void {
  for (const signal of SIGNALS) {
    proc.once(signal, () => {
      markShuttingDown();
      // unref: the deadline must never be what keeps the event loop alive.
      setTimeout(() => {
        logger.error(`Shutdown exceeded ${SHUTDOWN_DEADLINE_MS} ms after ${signal}; forcing exit`);
        proc.exit(1);
      }, SHUTDOWN_DEADLINE_MS).unref();
    });
  }
}
