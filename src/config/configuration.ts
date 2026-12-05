import { z } from 'zod';

/**
 * Typed application configuration loaded once at startup via ConfigModule.
 *
 * All env access should go through this file — avoid scattered `process.env` calls.
 * Archetype presets live in `archetypes/api.env.example` and `archetypes/worker.env.example`.
 *
 * Adding a new variable (checklist):
 *   1. Add the UPPER_SNAKE_CASE key to `envSchema` below (default or validation)
 *   2. Add the camelCase field to `AppConfig` and map it in `mapToAppConfig`
 *   3. Document it in `.env.example` (and archetypes/ when archetype-specific)
 *   4. Read it via `config.get('field', { infer: true })` — never process.env
 *
 * Invalid or missing config aborts the boot with a readable error listing every
 * offending variable — a service with broken config must not come up half-alive.
 *
 * RABBITMQ_MODE:
 *   off       — no RabbitMQ connection (e.g. services without messaging)
 *   publisher — connect and publish events (api archetype)
 *   consumer  — connect and consume from RABBITMQ_QUEUE (worker archetype)
 */
export type RabbitMqMode = 'off' | 'publisher' | 'consumer';
export type NodeEnv = 'development' | 'test' | 'production';

/**
 * Local dev broker URL used as the default in non-production environments.
 * In production an explicit RABBITMQ_URL is mandatory — a service booting with
 * example credentials against localhost is always a misconfiguration.
 */
const DEV_RABBITMQ_URL = 'amqp://hypatia:hypatia-rabbitmq-dev@localhost:5672';

/** Practical floor for HS256 secrets and the internal API key: 32 bytes (256 bits). */
const MIN_SECRET_LENGTH = 32;

export interface AppConfig {
  port: number;
  nodeEnv: NodeEnv;
  serviceName: string;
  databaseUrl: string;
  redisUrl: string;
  rabbitmqUrl: string;
  rabbitmqMode: RabbitMqMode;
  rabbitmqExchange: string;
  rabbitmqDlxExchange: string;
  rabbitmqQueue: string;
  argusJwtSecret?: string;
  argusJwtIssuer?: string;
  argusJwtAudience?: string;
  internalApiKey?: string;
  /** Express `trust proxy` — set when running behind a gateway/reverse proxy. */
  trustProxy?: number | string;
  throttleTtlMs: number;
  throttleLimit: number;
}

const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    SERVICE_NAME: z.string().min(1, 'SERVICE_NAME is required'),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: z.string().min(1, 'REDIS_URL is required').default('redis://localhost:6379'),
    RABBITMQ_URL: z.string().default(DEV_RABBITMQ_URL),
    RABBITMQ_MODE: z.enum(['off', 'publisher', 'consumer']).default('off'),
    RABBITMQ_EXCHANGE: z.string().default('hypatia.events'),
    RABBITMQ_DLX_EXCHANGE: z.string().default('hypatia.events.dlx'),
    RABBITMQ_QUEUE: z.string().default('hypatia-service.events'),
    ARGUS_JWT_SECRET: z.string().optional(),
    ARGUS_JWT_ISSUER: z.string().optional(),
    ARGUS_JWT_AUDIENCE: z.string().optional(),
    INTERNAL_API_KEY: z.string().optional(),
    TRUST_PROXY: z.string().optional(),
    THROTTLE_TTL_MS: z.coerce.number().int().min(1000).default(60000),
    THROTTLE_LIMIT: z.coerce.number().int().min(1).default(100),
  })
  .superRefine((env, ctx) => {
    if (env.RABBITMQ_MODE !== 'off' && !env.RABBITMQ_URL?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['RABBITMQ_URL'],
        message: 'RABBITMQ_URL is required when RABBITMQ_MODE is publisher or consumer',
      });
    }

    refineProductionEnv(env, ctx);
  });

const PRODUCTION_PLACEHOLDER_SECRETS = new Set([
  'change-me-local-dev',
  'changeme',
  'secret',
  'password',
]);

type ProductionEnv = {
  NODE_ENV: NodeEnv;
  RABBITMQ_MODE: RabbitMqMode;
  RABBITMQ_URL?: string;
  ARGUS_JWT_SECRET?: string;
  ARGUS_JWT_ISSUER?: string;
  ARGUS_JWT_AUDIENCE?: string;
  INTERNAL_API_KEY?: string;
};

function refineProductionEnv(env: ProductionEnv, ctx: z.RefinementCtx): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }

  refineProductionRabbitmq(env, ctx);

  const jwtSecret = env.ARGUS_JWT_SECRET?.trim();
  const apiKey = env.INTERNAL_API_KEY?.trim();
  if (!jwtSecret && !apiKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ARGUS_JWT_SECRET'],
      message: 'ARGUS_JWT_SECRET or INTERNAL_API_KEY is required in production',
    });
    return;
  }

  if (apiKey) refineProductionSecret(ctx, 'INTERNAL_API_KEY', apiKey);
  if (jwtSecret) {
    refineProductionSecret(ctx, 'ARGUS_JWT_SECRET', jwtSecret);
    requireJwtIssuerAndAudience(env, ctx);
  }
}

function refineProductionRabbitmq(env: ProductionEnv, ctx: z.RefinementCtx): void {
  const url = env.RABBITMQ_URL?.trim();
  if (env.RABBITMQ_MODE === 'off' || (url && url !== DEV_RABBITMQ_URL)) {
    return;
  }

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['RABBITMQ_URL'],
    message:
      'RABBITMQ_URL must be set explicitly in production when RABBITMQ_MODE is publisher or consumer (the localhost dev default is not accepted)',
  });
}

/** Placeholder and minimum-length checks shared by every production secret. */
function refineProductionSecret(
  ctx: z.RefinementCtx,
  path: 'INTERNAL_API_KEY' | 'ARGUS_JWT_SECRET',
  value: string,
): void {
  rejectPlaceholderSecret(ctx, path, value);

  if (value.length < MIN_SECRET_LENGTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [path],
      message: `${path} must be at least ${MIN_SECRET_LENGTH} characters in production`,
    });
  }
}

// Without iss/aud pinning, any token signed with a secret shared with another
// service would be accepted here.
function requireJwtIssuerAndAudience(env: ProductionEnv, ctx: z.RefinementCtx): void {
  for (const key of ['ARGUS_JWT_ISSUER', 'ARGUS_JWT_AUDIENCE'] as const) {
    if (!env[key]?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `${key} is required in production when ARGUS_JWT_SECRET is set`,
      });
    }
  }
}

function rejectPlaceholderSecret(
  ctx: z.RefinementCtx,
  path: 'INTERNAL_API_KEY' | 'ARGUS_JWT_SECRET',
  value?: string,
): void {
  if (!value || !PRODUCTION_PLACEHOLDER_SECRETS.has(value.toLowerCase())) {
    return;
  }

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: [path],
    message: `${path} must not use a documented example placeholder in production`,
  });
}

/**
 * TRUST_PROXY accepts the same values as Express `trust proxy`:
 *   "true"      → 1 (trust the first hop only — safer than trusting all proxies)
 *   "2"         → number of hops
 *   "loopback" / CIDR list → passed through as-is
 * Unset/"false" → proxy headers are NOT trusted (direct exposure).
 */
function parseTrustProxy(raw?: string): number | string | undefined {
  const value = raw?.trim();
  if (!value || value.toLowerCase() === 'false') {
    return undefined;
  }
  if (value.toLowerCase() === 'true') {
    return 1;
  }
  return /^\d+$/.test(value) ? Number(value) : value;
}

function mapToAppConfig(env: z.infer<typeof envSchema>): AppConfig {
  return {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    serviceName: env.SERVICE_NAME,
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    rabbitmqUrl: env.RABBITMQ_URL,
    rabbitmqMode: env.RABBITMQ_MODE,
    rabbitmqExchange: env.RABBITMQ_EXCHANGE,
    rabbitmqDlxExchange: env.RABBITMQ_DLX_EXCHANGE,
    rabbitmqQueue: env.RABBITMQ_QUEUE,
    argusJwtSecret: env.ARGUS_JWT_SECRET?.trim() || undefined,
    argusJwtIssuer: env.ARGUS_JWT_ISSUER?.trim() || undefined,
    argusJwtAudience: env.ARGUS_JWT_AUDIENCE?.trim() || undefined,
    internalApiKey: env.INTERNAL_API_KEY?.trim() || undefined,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    throttleTtlMs: env.THROTTLE_TTL_MS,
    throttleLimit: env.THROTTLE_LIMIT,
  };
}

/**
 * Validates raw environment variables (UPPER_SNAKE_CASE) via Zod.
 * Called by ConfigModule.forRoot({ validate }) before the app boots.
 */
export function validateConfig(rawEnv: Record<string, unknown>): AppConfig {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Configuration validation failed:\n${details}`);
  }
  return mapToAppConfig(result.data);
}

export default function loadConfiguration(): AppConfig {
  return validateConfig(process.env as Record<string, unknown>);
}
