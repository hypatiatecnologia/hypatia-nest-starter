import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Request, Response } from 'express';
import { resolveErrorCode } from '../errors/domain.exception';
import { CorrelationContext } from '../correlation/correlation.context';

/**
 * Normalizes error responses across the API.
 *
 * 4xx HttpException → status, message, and stable `code` (snake_case).
 * 5xx and unknown errors → 500 with code `internal_error` and a generic
 * message (driver/SQL details stay in the server log, never the client body).
 *
 * Every error, on every route, has this shape:
 *   {
 *     "statusCode": 404, "code": "not_found", "message": "Order not found",
 *     "correlationId": "…", "path": "/orders/42", "timestamp": "…"
 *   }
 * Clients branch on `code`; `correlationId` links the response to server logs
 * (ask the caller for it when debugging). Unknown/unexpected errors stay
 * generic on purpose — internals (stack, query, driver messages) never leak
 * to the client, only to the log line emitted below.
 *
 * Registered via APP_FILTER in AppModule to allow DI (PinoLogger injection).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    @InjectPinoLogger(AllExceptionsFilter.name)
    private readonly logger: PinoLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const clientError = resolveExposedClientError(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (clientError?.status ?? HttpStatus.INTERNAL_SERVER_ERROR);
    const correlationId = request.correlationId ?? CorrelationContext.get();
    // Strip query string — tokens/PII in ?query must not echo to clients or logs.
    const path = sanitizeRequestPath(request.url);
    const exposeClientDetails = status < HttpStatus.INTERNAL_SERVER_ERROR;

    if (clientError) {
      // Client mistake (malformed JSON, oversized body): no stack, warn level.
      this.logger.warn(
        { method: request.method, url: path, statusCode: status, correlationId },
        `${request.method} ${path} — client error ${status}`,
      );
    } else {
      this.logInternalIfNeeded(exception, request.method, path, correlationId, exposeClientDetails);
    }
    response.status(status).json({
      statusCode: status,
      ...(clientError
        ? { code: clientError.code, message: clientError.message }
        : {
            code: exposeClientDetails ? resolveErrorCode(exception) : 'internal_error',
            ...this.resolveBody(exception, exposeClientDetails),
          }),
      ...(correlationId ? { correlationId } : {}),
      path,
      timestamp: new Date().toISOString(),
    });
  }

  private logInternalIfNeeded(
    exception: unknown,
    method: string,
    path: string,
    correlationId: string | undefined,
    exposeClientDetails: boolean,
  ): void {
    if (exposeClientDetails) {
      return;
    }

    this.logger.error(
      {
        err: exception instanceof Error ? exception : new Error(String(exception)),
        method,
        url: path,
        correlationId,
      },
      `${method} ${path} — internal error`,
    );
  }

  private resolveBody(
    exception: unknown,
    exposeClientDetails: boolean,
  ): {
    message: string | string[];
    error?: string;
    details?: Record<string, unknown>;
  } {
    if (!exposeClientDetails) {
      return { message: 'Internal server error', error: 'Internal Server Error' };
    }

    if (!(exception instanceof HttpException)) {
      return { message: 'Internal server error', error: 'Internal Server Error' };
    }

    const res = exception.getResponse();
    if (typeof res === 'string') {
      return { message: res };
    }

    if (typeof res === 'object' && res !== null) {
      const payload = res as Record<string, unknown>;
      return {
        message: (payload['message'] as string | string[]) ?? exception.message,
        ...(payload['error'] ? { error: String(payload['error']) } : {}),
        ...(payload['details'] && typeof payload['details'] === 'object'
          ? { details: payload['details'] as Record<string, unknown> }
          : {}),
      };
    }

    return { message: exception.message };
  }
}

function sanitizeRequestPath(url: string): string {
  const separator = url.indexOf('?');
  return separator === -1 ? url : url.slice(0, separator);
}

/**
 * Non-HttpException errors in the http-errors shape (body-parser's
 * `entity.parse.failed`, `entity.too.large`, …) carry a 4xx `status` and
 * `expose: true`. Their `message` may contain request body fragments, so the
 * client only gets a generic message per status.
 */
const CLIENT_ERROR_RESPONSES: Record<number, { code: string; message: string }> = {
  [HttpStatus.BAD_REQUEST]: { code: 'invalid_input', message: 'Invalid request' },
  [HttpStatus.PAYLOAD_TOO_LARGE]: { code: 'payload_too_large', message: 'Payload too large' },
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: {
    code: 'unsupported_media_type',
    message: 'Unsupported media type',
  },
};

function resolveExposedClientError(
  exception: unknown,
): { status: number; code: string; message: string } | undefined {
  if (exception instanceof HttpException || typeof exception !== 'object' || exception === null) {
    return undefined;
  }

  const candidate = exception as { status?: unknown; statusCode?: unknown; expose?: unknown };
  const status = typeof candidate.status === 'number' ? candidate.status : candidate.statusCode;
  if (
    candidate.expose !== true ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 499
  ) {
    return undefined;
  }

  return {
    status,
    ...(CLIENT_ERROR_RESPONSES[status] ?? { code: 'client_error', message: 'Bad request' }),
  };
}
