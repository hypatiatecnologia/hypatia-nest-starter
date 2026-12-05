import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common';
import { json, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { correlationMiddleware } from './common/correlation/correlation.middleware';

/**
 * HTTP pipeline shared by main.ts and e2e tests.
 *
 * Keeping it in one place prevents test apps from drifting from production
 * wiring (middleware order, validation flags, security headers).
 */
export function configureApp<T extends INestApplication>(app: T): T {
  // Correlation id before everything so access logs share the request id.
  app.use(correlationMiddleware);

  // Security headers (CSP, HSTS, X-Powered-By removal, etc.).
  app.use(helmet());

  // JSON body parsing registered here (before Nest's default parser, which
  // then sees an already-parsed body and skips). Nest maps the parser's
  // SyntaxError to BadRequestException(err.message), and that message quotes
  // the raw body — so translate it to a generic 400 first. Other parser
  // errors (413, 415) keep their http-errors shape for AllExceptionsFilter.
  app.use(json(), rejectMalformedJson);

  // Global validation, applied to every DTO:
  //   whitelist            — drops properties not declared in the DTO
  //   forbidNonWhitelisted — …and rejects with 400 instead of dropping silently,
  //                          so typos and probing payloads fail loudly
  //   transform            — turns the raw JSON body into a DTO class instance
  //                          (enables defaults and @Type() coercion)
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );

  return app;
}

function rejectMalformedJson(
  error: unknown,
  _req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const parseFailed =
    typeof error === 'object' &&
    error !== null &&
    (error as { type?: unknown }).type === 'entity.parse.failed';
  next(parseFailed ? new BadRequestException('Malformed JSON body') : error);
}
