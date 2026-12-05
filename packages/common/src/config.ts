import { z } from 'zod';

/** A boolean environment variable ("true"/"1" or "false"/"0"). */
export function envBool(defaultValue: boolean) {
  return z
    .enum(['true', 'false', '1', '0', ''])
    .default(defaultValue ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');
}

const bool = envBool(false);

const baseSchema = z.object({
  SERVICE_NAME: z.string().min(1),
  /** api: HTTP + event consumers + scheduler. worker: work-queue consumers only. */
  ROLE: z.enum(['api', 'worker']).default('api'),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().default(10),
  AMQP_URL: z.string().default('amqp://guest:guest@localhost:5672'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  S3_ENDPOINT: z.string().default('http://localhost:8333'),
  /** Host browsers use for presigned URLs; defaults to S3_ENDPOINT. */
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().default('ph-dev'),
  S3_SECRET_KEY: z.string().default('ph-dev-secret'),
  JWKS_URL: z.string().default('http://gateway:8080/.well-known/jwks.json'),
  /** Comma-separated queue names a worker process consumes. */
  WORKER_QUEUES: z.string().default(''),
  /** Per-consumer prefetch: the back-pressure bound on in-flight messages. */
  PREFETCH: z.coerce.number().int().positive().default(10),
  /**
   * Contract pins for running an older consumer build side by side with a newer one,
   * e.g. "allocation.seat_assignment_changed@1". See docs/events.md (versioning).
   */
  CONTRACT_PINS: z.string().default(''),
  ALLOW_CLOCK_CONTROL: bool,
  ALLOW_FAULTS: bool,
});

export type BaseConfig = z.infer<typeof baseSchema>;

let cached: BaseConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BaseConfig {
  if (cached && env === process.env) return cached;
  const parsed = baseSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  if (env === process.env) cached = parsed.data;
  return parsed.data;
}

/** Parse service-specific settings on top of the base config. */
export function loadExtraConfig<T extends z.ZodObject>(schema: T, env: NodeJS.ProcessEnv = process.env): z.infer<T> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
