import { HttpClientService } from './http-client.service';
import { HttpClientError } from './http-client.error';
import { CORRELATION_ID_HEADER } from '../common/correlation/correlation.constants';
import { CorrelationContext } from '../common/correlation/correlation.context';

describe('HttpClientService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('propagates x-correlation-id from CorrelationContext', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });
    global.fetch = fetchMock;

    const service = new HttpClientService();

    await CorrelationContext.runAsync('trace-123', async () => {
      await service.get('https://api.example.com/resource');
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/resource',
      expect.objectContaining({
        headers: expect.objectContaining({
          [CORRELATION_ID_HEADER]: 'trace-123',
        }),
      }),
    );
  });

  it('sends JSON body on POST', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: '1' }),
    });
    global.fetch = fetchMock;

    const service = new HttpClientService();
    await service.post('https://api.example.com/items', { body: { name: 'test' } });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/items',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'test' }),
      }),
    );
  });

  it('normalizes header names so correlation and JSON content type are not duplicated', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 204 });
    await CorrelationContext.runAsync('current-trace', () =>
      new HttpClientService().post('https://api.example.com/items', {
        headers: {
          'X-Correlation-ID': 'stale-trace',
          'Content-Type': 'text/plain',
          Accept: 'text/plain',
        },
        body: { message: 'hello' },
      }),
    );
    const [, init] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get('x-correlation-id')).toBe('current-trace');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('text/plain');
  });

  it('aborts unread error bodies before returning, freeing the connection', async () => {
    let signal: AbortSignal | undefined;
    global.fetch = jest.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return { ok: false, status: 400 };
    });
    await expect(new HttpClientService().get('https://api.example.com/fail')).rejects.toThrow(
      HttpClientError,
    );
    expect(signal?.aborted).toBe(true);
  });

  it('throws HttpClientError with statusCode on non-ok response (non-retryable)', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400 });

    const service = new HttpClientService();
    await expect(service.get('https://api.example.com/fail')).rejects.toThrow(HttpClientError);
    await expect(service.get('https://api.example.com/fail')).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(global.fetch).toHaveBeenCalledTimes(2); // no retries on 400
  });

  it('omits query parameters from HttpClientError messages', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400 });

    const service = new HttpClientService();

    await expect(service.get('https://api.example.com/fail?token=secret-value')).rejects.toThrow(
      'HTTP 400 for GET https://api.example.com/fail',
    );
  });

  it('wraps a non-JSON success body in HttpClientError (no raw SyntaxError)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });

    const service = new HttpClientService();

    await expect(service.get('https://api.example.com/html')).rejects.toMatchObject({
      name: 'HttpClientError',
      statusCode: 200,
    });
    expect(global.fetch).toHaveBeenCalledTimes(1); // 200 is not retryable
  });

  it('preserves the cause of invalid JSON responses', async () => {
    const cause = new SyntaxError('Invalid JSON');
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw cause;
      },
    });
    await expect(new HttpClientService().get('https://api.example.com/html')).rejects.toMatchObject(
      { name: 'HttpClientError', cause },
    );
  });

  describe('retry behavior', () => {
    beforeEach(() => jest.useFakeTimers());

    const networkError = (code: string) =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(code), { code }),
      });

    it('does not follow redirects (redirect: manual) and surfaces 3xx as HttpClientError', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 302 });
      const promise = new HttpClientService().get('https://api.example.com/moved', {
        headers: { 'x-api-key': 'k' },
      });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toMatchObject({ name: 'HttpClientError', statusCode: 302 });
      const [, init] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
      expect(init.redirect).toBe('manual');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('does NOT retry programming TypeErrors (e.g. invalid URL)', async () => {
      global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to parse URL from nope'));
      const promise = new HttpClientService().get('nope');
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toThrow('Failed to parse URL');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('fails body serialization before any fetch and without retry', async () => {
      global.fetch = jest.fn();
      const stringify = jest.spyOn(JSON, 'stringify');
      const promise = new HttpClientService().put('https://api.example.com/x', {
        body: { n: BigInt(1) },
      });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toBeInstanceOf(TypeError);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(stringify).toHaveBeenCalledTimes(1);
    });

    it('retries TypeErrors whose cause carries a network error code', async () => {
      global.fetch = jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new TypeError('terminated'), {
            cause: { code: 'UND_ERR_SOCKET' },
          }),
        )
        .mockRejectedValueOnce(networkError('ECONNRESET'))
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1 }) });
      const promise = new HttpClientService().get('https://api.example.com/x');
      await jest.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ ok: 1 });
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('enforces an overall deadline across attempts and backoffs', async () => {
      let calls = 0;
      global.fetch = jest.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            calls += 1;
            init.signal?.addEventListener('abort', () =>
              reject(
                Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
              ),
            );
          }),
      );
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/slow', {
        timeoutMs: 1_000,
        deadlineMs: 1_500,
      });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      expect(Date.now() - start).toBeLessThanOrEqual(1_500);
      expect(calls).toBe(2);
    });

    it('defaults the overall deadline to twice the per-attempt timeout', async () => {
      global.fetch = jest.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          }),
      );
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/slow', {
        timeoutMs: 1_000,
      });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      expect(Date.now() - start).toBeLessThanOrEqual(2_000);
    });

    it('honors Retry-After delta-seconds on 429', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '3' }),
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1 }) });
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/x');
      await jest.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ ok: 1 });
      expect(Date.now() - start).toBeGreaterThanOrEqual(3_000);
    });

    it('honors Retry-After HTTP-date on 503', async () => {
      jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          headers: new Headers({ 'retry-after': 'Thu, 01 Jan 2026 00:00:04 GMT' }),
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1 }) });
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/x');
      await jest.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ ok: 1 });
      expect(Date.now() - start).toBeGreaterThanOrEqual(4_000);
    });

    it('does not retry when Retry-After exceeds the remaining deadline', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue({
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '60' }),
        });
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/x');
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();
      await expect(promise).rejects.toMatchObject({ statusCode: 429 });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(Date.now() - start).toBeLessThan(1_000);
    });

    it('uses a 200ms exponential backoff base with full jitter', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5);
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 502 })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1 }) });
      const start = Date.now();
      const promise = new HttpClientService().get('https://api.example.com/x');
      await jest.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ ok: 1 });
      // 0.5 * 200ms * 2^1: the first retry waits ~200ms (previously ~100ms).
      expect(Date.now() - start).toBeGreaterThanOrEqual(200);
    });

    it('retries an interrupted response body instead of misclassifying it as invalid JSON', async () => {
      const abortError = new DOMException('Response body timed out', 'AbortError');
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => {
            throw abortError;
          },
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ recovered: true }) });
      const promise = new HttpClientService().get('https://api.example.com/slow');
      const assertion = expect(promise).resolves.toEqual({ recovered: true });
      await jest.runAllTimersAsync();
      await assertion;
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('retries on 502 up to MAX_ATTEMPTS and then throws', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502 });
      const service = new HttpClientService();

      const promise = service.get('https://api.example.com/fail');
      // Attach rejection handler immediately to prevent unhandled rejection before timers fire.
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toBeInstanceOf(HttpClientError);
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('retries on 429 (rate limited) and eventually throws', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429 });
      const service = new HttpClientService();

      const promise = service.get('https://api.example.com/rate-limited');
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toMatchObject({ statusCode: 429 });
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('succeeds on retry after transient 503', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503 })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ recovered: true }) });
      global.fetch = fetchMock;

      const service = new HttpClientService();
      const promise = service.get<{ recovered: boolean }>('https://api.example.com/flaky');
      await jest.runAllTimersAsync();

      await expect(promise).resolves.toEqual({ recovered: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries network failures (TypeError) on idempotent methods', async () => {
      global.fetch = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
      const service = new HttpClientService();

      const promise = service.get('https://api.example.com/unreachable');
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toThrow('fetch failed');
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('retries timeouts (AbortError) on idempotent methods', async () => {
      const abortError = Object.assign(new Error('This operation was aborted'), {
        name: 'AbortError',
      });
      global.fetch = jest.fn().mockRejectedValue(abortError);
      const service = new HttpClientService();

      const promise = service.get('https://api.example.com/slow');
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toThrow('aborted');
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('does NOT retry network failures on POST by default', async () => {
      global.fetch = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
      const service = new HttpClientService();

      const promise = service.post('https://api.example.com/orders', { body: { id: 1 } });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toThrow('fetch failed');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('does NOT retry POST by default (non-idempotent — effect may have applied)', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502 });
      const service = new HttpClientService();

      const promise = service.post('https://api.example.com/orders', { body: { id: 1 } });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toBeInstanceOf(HttpClientError);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('retries POST when explicitly opted in via retry: true', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502 });
      const service = new HttpClientService();

      const promise = service.post('https://api.example.com/orders', {
        body: { id: 1 },
        retry: true,
      });
      promise.catch(() => undefined);
      await jest.runAllTimersAsync();

      await expect(promise).rejects.toBeInstanceOf(HttpClientError);
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });
  });
});
