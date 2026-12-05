import { EventEmitter } from 'node:events';
import {
  isShuttingDown,
  registerShutdownSignals,
  resetShutdownStateForTests,
  SHUTDOWN_DEADLINE_MS,
} from './shutdown';

describe('registerShutdownSignals', () => {
  let proc: EventEmitter & { exit: jest.Mock };
  let logger: { error: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers();
    resetShutdownStateForTests();
    proc = Object.assign(new EventEmitter(), { exit: jest.fn() });
    logger = { error: jest.fn() };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('marks the process as shutting down synchronously on SIGTERM', () => {
    registerShutdownSignals(logger, proc);
    expect(isShuttingDown()).toBe(false);

    proc.emit('SIGTERM', 'SIGTERM');

    expect(isShuttingDown()).toBe(true);
  });

  it('exits with 1 when shutdown exceeds the deadline', () => {
    registerShutdownSignals(logger, proc);
    proc.emit('SIGINT', 'SIGINT');

    jest.advanceTimersByTime(SHUTDOWN_DEADLINE_MS - 1);
    expect(proc.exit).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(logger.error).toHaveBeenCalled();
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('uses an unref-ed timer so the deadline never keeps the process alive', () => {
    const unref = jest.fn();
    const spy = jest.spyOn(global, 'setTimeout').mockReturnValue({ unref } as never);
    registerShutdownSignals(logger, proc);

    proc.emit('SIGTERM', 'SIGTERM');

    expect(unref).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('listens once so the re-raised signal reaches the default handler', () => {
    registerShutdownSignals(logger, proc);
    proc.emit('SIGTERM', 'SIGTERM');

    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('keeps the deadline below the default k8s grace period (30 s)', () => {
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThan(30_000);
  });
});
