import { ThrottlerStorage } from '@nestjs/throttler';
import { FailOpenThrottlerStorage } from './fail-open-throttler-storage';

describe('FailOpenThrottlerStorage', () => {
  const record = { totalHits: 3, timeToExpire: 10, isBlocked: false, timeToBlockExpire: 0 };

  function build(increment: ThrottlerStorage['increment']) {
    const logger = { warn: jest.fn() };
    const storage = new FailOpenThrottlerStorage({ increment }, 50, logger);
    return { storage, logger };
  }

  it('delegates to the inner storage when it answers', async () => {
    const inner = jest.fn().mockResolvedValue(record);
    const { storage, logger } = build(inner);

    await expect(storage.increment('k', 60_000, 100, 0, 'default')).resolves.toEqual(record);
    expect(inner).toHaveBeenCalledWith('k', 60_000, 100, 0, 'default');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('lets the request through and warns when the inner storage fails', async () => {
    const { storage, logger } = build(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const result = await storage.increment('k', 60_000, 100, 0, 'default');

    expect(result.isBlocked).toBe(false);
    expect(result.totalHits).toBeLessThanOrEqual(100);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('lets the request through when the inner storage hangs past the timeout', async () => {
    const { storage, logger } = build(() => new Promise(() => undefined));

    const result = await storage.increment('k', 60_000, 100, 0, 'default');

    expect(result.isBlocked).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
  });
});
