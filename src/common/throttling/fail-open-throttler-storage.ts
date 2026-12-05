import { Logger } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import { withTimeout } from '../async/with-timeout';

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/** Keeps a Redis outage from adding the 5s command timeout to every request. */
const DEFAULT_STORAGE_TIMEOUT_MS = 500;

/**
 * Throttler storage decorator that fails OPEN (ADR 0009).
 *
 * The rate limit is a protection, not a dependency: when the shared storage
 * (Redis) errors or hangs, the request passes without counting and a warning
 * is logged. Readiness already reports Redis as `error`, so the outage is
 * visible without turning every API call into a 500.
 */
export class FailOpenThrottlerStorage implements ThrottlerStorage {
  constructor(
    private readonly inner: ThrottlerStorage,
    private readonly timeoutMs: number = DEFAULT_STORAGE_TIMEOUT_MS,
    private readonly logger: Pick<Logger, 'warn'> = new Logger(FailOpenThrottlerStorage.name),
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    try {
      return await withTimeout(
        this.inner.increment(key, ttl, limit, blockDuration, throttlerName),
        this.timeoutMs,
        'Throttler storage',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Rate limit skipped (storage unavailable): ${message}`);
      return { totalHits: 0, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 };
    }
  }
}
