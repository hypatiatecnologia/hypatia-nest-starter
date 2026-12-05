import { Injectable } from '@nestjs/common';
import { CORRELATION_ID_HEADER } from '../common/correlation/correlation.constants';
import { CorrelationContext } from '../common/correlation/correlation.context';
import { HttpClientError } from './http-client.error';

export interface HttpClientRequestOptions {
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  /**
   * Overall budget for the whole call: every attempt plus backoffs.
   * Defaults to 2 x timeoutMs (20s with the default 10s timeout).
   */
  deadlineMs?: number;
  /**
   * Opt into retries for non-idempotent requests (POST). Only safe when the
   * upstream endpoint deduplicates (e.g. accepts an idempotency key) —
   * a retried POST that DID reach the server applies its effect twice.
   */
  retry?: boolean;
}

/**
 * Outbound HTTP client that propagates x-correlation-id to upstream services.
 * Uses native fetch (Node 20+) — no extra dependency.
 *
 * Retries idempotent methods (GET, PUT, DELETE) up to MAX_ATTEMPTS times on
 * transient errors — HTTP 429/502/503/504, network failures (TypeError
 * 'fetch failed' or a coded network cause), and timeouts — with full-jitter
 * exponential backoff (200ms base). Retry-After on 429/503 (seconds or
 * HTTP-date) replaces the backoff. Other TypeErrors (invalid URL, body
 * serialization) are programming errors and are never retried.
 * POST is never retried unless `options.retry` is set explicitly.
 *
 * Each attempt is bounded by `timeoutMs` (default 10s) and the whole call,
 * backoffs included, by `deadlineMs` (default 2 x timeoutMs). No retry starts
 * if its wait would cross the deadline; the last error is rethrown.
 *
 * Redirects are NOT followed (`redirect: 'manual'`): a 3xx rejects with
 * HttpClientError(3xx). Following would forward custom headers such as
 * x-api-key to whatever host the Location points at; internal service URLs
 * should be configured with their final address.
 *
 * Usage (inject it — HttpClientModule is global):
 *   const order = await this.http.get<Order>(`${ordersBaseUrl}/orders/${id}`);
 *   await this.http.post(url, { body: { sku }, timeoutMs: 5_000 });
 *
 * Failures throw HttpClientError with the status code (query strings are
 * stripped from messages — they may carry tokens). Timeouts default to 10s.
 */
@Injectable()
export class HttpClientService {
  private static readonly MAX_ATTEMPTS = 3;
  private static readonly RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
  private static readonly IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE']);
  private static readonly DEFAULT_TIMEOUT_MS = 10_000;
  private static readonly BACKOFF_BASE_MS = 200;
  private static readonly NETWORK_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
  ]);

  private readonly retryAfterMs = new WeakMap<object, number>();

  async get<T>(url: string, options: HttpClientRequestOptions = {}): Promise<T> {
    return this.requestWithRetry<T>('GET', url, options);
  }

  async post<T>(url: string, options: HttpClientRequestOptions = {}): Promise<T> {
    return this.requestWithRetry<T>('POST', url, options);
  }

  async put<T>(url: string, options: HttpClientRequestOptions = {}): Promise<T> {
    return this.requestWithRetry<T>('PUT', url, options);
  }

  async delete<T>(url: string, options: HttpClientRequestOptions = {}): Promise<T> {
    return this.requestWithRetry<T>('DELETE', url, options);
  }

  private async requestWithRetry<T>(
    method: string,
    url: string,
    options: HttpClientRequestOptions,
  ): Promise<T> {
    // Serialize once, outside the retry loop: a non-serializable body is a
    // programming error, not a transient failure.
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const timeoutMs = options.timeoutMs ?? HttpClientService.DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + (options.deadlineMs ?? timeoutMs * 2);
    const methodIsRetryable =
      options.retry ?? HttpClientService.IDEMPOTENT_METHODS.has(method.toUpperCase());

    for (let attempt = 1; ; attempt++) {
      try {
        const attemptTimeout = Math.min(timeoutMs, deadline - Date.now());
        return await this.executeRequest<T>(method, url, options, body, attemptTimeout);
      } catch (error) {
        if (
          !methodIsRetryable ||
          !this.isTransientError(error) ||
          attempt >= HttpClientService.MAX_ATTEMPTS
        ) {
          throw error;
        }
        const remaining = deadline - Date.now();
        const retryAfter = this.retryAfterMs.get(error as object);
        // Full jitter: spreads concurrent retries instead of synchronizing them.
        const wait =
          retryAfter ??
          // eslint-disable-next-line sonarjs/pseudo-random -- jitter, not security
          Math.random() * HttpClientService.BACKOFF_BASE_MS * 2 ** attempt;
        // Never start a backoff/attempt that cannot finish inside the deadline.
        if (wait >= remaining) throw error;
        await this.delay(wait);
      }
    }
  }

  private async executeRequest<T>(
    method: string,
    url: string,
    options: HttpClientRequestOptions,
    body: string | undefined,
    timeoutMs: number,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers = this.buildHeaders(options.headers);
      const init: RequestInit = { method, headers, signal: controller.signal, redirect: 'manual' };

      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = body;
      }

      const response = await fetch(url, init);
      if (!response.ok) {
        const error = new HttpClientError(response.status, method, url);
        const retryAfter = this.parseRetryAfter(response);
        if (retryAfter !== undefined) this.retryAfterMs.set(error, retryAfter);
        throw error;
      }

      if (response.status === 204) {
        return undefined as T;
      }

      try {
        return (await response.json()) as T;
      } catch (error) {
        // Reading the body can fail because of a timeout or network reset.
        // Preserve those failures so the retry policy can recognize them.
        if (!(error instanceof SyntaxError)) throw error;
        throw new HttpClientError(
          response.status,
          method,
          url,
          'response body is not valid JSON',
          error,
        );
      }
    } finally {
      clearTimeout(timeout);
      // Error responses have unread bodies. Abort them instead of retaining
      // connections while the upstream keeps streaming an ignored body.
      controller.abort();
    }
  }

  /** Retry-After (delta-seconds or HTTP-date) on 429/503, in milliseconds. */
  private parseRetryAfter(response: Response): number | undefined {
    if (response.status !== 429 && response.status !== 503) return undefined;
    const value = response.headers?.get('retry-after')?.trim();
    if (!value) return undefined;
    if (/^\d+$/.test(value)) return Number(value) * 1_000;
    const date = Date.parse(value);
    return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
  }

  private isTransientError(error: unknown): boolean {
    if (error instanceof HttpClientError) {
      return HttpClientService.RETRYABLE_STATUSES.has(error.statusCode);
    }

    // AbortError: the per-attempt timeout fired (or the body read was cut).
    const name = (error as { name?: string } | null)?.name;
    if (name === 'AbortError') return true;

    // undici rejects network failures with TypeError('fetch failed') and a
    // coded cause. Other TypeErrors (invalid URL, bad header) are bugs.
    if (!(error instanceof TypeError)) return false;
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === 'string') {
      return HttpClientService.NETWORK_ERROR_CODES.has(code) || code.startsWith('UND_ERR_');
    }
    return error.message === 'fetch failed';
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = Object.fromEntries(new Headers(extra));
    headers.accept ??= 'application/json';
    const correlationId = CorrelationContext.get();
    if (correlationId) {
      headers[CORRELATION_ID_HEADER] = correlationId;
    }
    return headers;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
