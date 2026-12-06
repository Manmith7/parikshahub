import http from 'node:http';
import type { Express, Request, Response } from 'express';
import type pg from 'pg';
import {
  type Envelope,
  type EventType,
  type PayloadOf,
  type QueueName,
  type ServiceName,
  QUEUES,
  SUBSCRIPTIONS,
  convertPayload,
  eventDefinition,
  eventQueueName,
  isQueueName,
  knownVersions,
  parsePayload,
} from '@ph/contracts';
import { authenticate, configureAuth } from './auth.ts';
import { type Broker, PermanentError, connectBroker, declareTopology } from './broker.ts';
import { startClock } from './clock.ts';
import { type BaseConfig, loadConfig } from './config.ts';
import { type Database, type Tx, createDatabase, runMigrations, waitForDatabase } from './db.ts';
import { createApp, finishApp } from './http.ts';
import { claimInbox, claimRedisInbox, seenRedisInbox } from './inbox.ts';
import { logger } from './logger.ts';
import { type Relay, startOutboxRelay } from './outbox.ts';
import { createRedis, type Redis } from './redis.ts';
import { type TaskHandler, startScheduler } from './scheduler.ts';
import { type Storage, createStorage } from './storage.ts';
import { readDatabaseTrace, readRedisTrace, recordTrace } from './trace.ts';

export interface ServiceContext {
  name: ServiceName;
  config: BaseConfig;
  redis: Redis;
  broker: Broker;
  storage: Storage;
  /** Present for services that own a database. */
  db: Database | undefined;
  pool: pg.Pool | undefined;
}

export interface EventContext<E extends EventType> {
  /** The consumer's transaction; the inbox row is already in it. */
  tx: Tx;
  envelope: Envelope<PayloadOf<E>>;
  payload: PayloadOf<E>;
}
export type EventHandler<E extends EventType> = (ctx: EventContext<E>, svc: ServiceContext) => Promise<void>;

export interface ReadModelEventContext<E extends EventType> {
  envelope: Envelope<PayloadOf<E>>;
  payload: PayloadOf<E>;
}
export type ReadModelEventHandler<E extends EventType> = (
  ctx: ReadModelEventContext<E>,
  svc: ServiceContext,
) => Promise<void>;

export interface JobContext {
  envelope: Envelope<Record<string, unknown>>;
  payload: Record<string, unknown>;
  attempt: number;
  redelivered: boolean;
}
export type JobHandler = (job: JobContext, svc: ServiceContext) => Promise<void>;

export interface ServiceDefinition {
  name: ServiceName;
  /** Drizzle migrations folder. Omit for a service without a database. */
  migrationsFolder?: string;
  /** Buckets this service writes to; created on boot if missing. */
  buckets?: readonly string[];
  routes?: (app: Express, svc: ServiceContext) => void | Promise<void>;
  /** Event handlers for database services: run in one transaction with the inbox claim. */
  events?: { [E in EventType]?: EventHandler<E> };
  /** Event handlers for read-model services without a database (Redis inbox). */
  readModelEvents?: { [E in EventType]?: ReadModelEventHandler<E> };
  /** Work-queue handlers, run by processes started with ROLE=worker. */
  jobs?: { [Q in QueueName]?: JobHandler };
  /** Durable timer handlers (api role). */
  tasks?: Record<string, TaskHandler>;
  /** Runs once the platform is connected, before consumers and HTTP start. */
  onStart?: (svc: ServiceContext) => Promise<void>;
  /** Request paths whose bodies are streamed rather than parsed as JSON. */
  rawBodyPaths?: RegExp;
}

/** CONTRACT_PINS="type@maxVersion,..." makes this process behave like an older build for those events. */
function parsePins(raw: string): Map<string, number> {
  const pins = new Map<string, number>();
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [type, version] = part.split('@');
    if (!type || !version || !Number.isInteger(Number(version))) throw new Error(`Bad CONTRACT_PINS entry: ${part}`);
    pins.set(type, Number(version));
  }
  return pins;
}

export function requireDb(svc: ServiceContext): Database {
  if (!svc.db) throw new Error(`${svc.name} has no database`);
  return svc.db;
}

export async function runService(def: ServiceDefinition): Promise<void> {
  const config = loadConfig();
  if (config.SERVICE_NAME !== def.name) {
    throw new Error(`SERVICE_NAME=${config.SERVICE_NAME} does not match service definition ${def.name}`);
  }
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'unhandled promise rejection; exiting');
    process.exit(1);
  });

  const redis = createRedis(config.REDIS_URL, 'main');
  const clockSubscriber = createRedis(config.REDIS_URL, 'clock');
  await startClock(redis, clockSubscriber);

  let pool: pg.Pool | undefined;
  let db: Database | undefined;
  if (def.migrationsFolder) {
    if (!config.DATABASE_URL) throw new Error(`${def.name} needs DATABASE_URL`);
    ({ pool, db } = createDatabase(config.DATABASE_URL, config.DATABASE_POOL_MAX));
    await waitForDatabase(pool);
    await runMigrations(pool, def.migrationsFolder);
  }

  const broker = await connectBroker(config.AMQP_URL);
  await declareTopology(broker);

  const storage = createStorage({
    endpoint: config.S3_ENDPOINT,
    publicEndpoint: config.S3_PUBLIC_ENDPOINT,
    region: config.S3_REGION,
    accessKey: config.S3_ACCESS_KEY,
    secretKey: config.S3_SECRET_KEY,
  });
  if (def.buckets?.length) await storage.ensureBuckets(def.buckets);

  configureAuth({ jwksUrl: config.JWKS_URL });

  const svc: ServiceContext = { name: def.name, config, redis, broker, storage, db, pool };
  const relay: Relay | undefined = pool ? await startOutboxRelay({ pool, broker }) : undefined;
  let scheduler: { stop(): Promise<void> } | undefined;

  await def.onStart?.(svc);

  if (config.ROLE === 'api') {
    await startEventConsumers(def, svc, parsePins(config.CONTRACT_PINS));
    if (def.tasks && db) scheduler = startScheduler({ db, handlers: def.tasks });
  } else {
    await startWorkers(def, svc);
  }

  const app = createApp({ rawBodyPaths: def.rawBodyPaths });
  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ ok: true, service: def.name, role: config.ROLE });
  });
  app.get('/readyz', async (_req: Request, res: Response) => {
    try {
      await redis.ping();
      if (pool) await pool.query('select 1');
      res.json({ ready: true });
    } catch (err) {
      res.status(503).json({ ready: false, error: (err as Error).message });
    }
  });
  app.get('/internal/trace/:traceId', async (req: Request, res: Response) => {
    const traceId = String(req.params.traceId);
    const entries = pool ? await readDatabaseTrace(pool, def.name, traceId) : [];
    res.json({ service: def.name, entries });
  });
  app.get('/internal/trace-redis/:traceId', async (req: Request, res: Response) => {
    res.json({ entries: await readRedisTrace(redis, String(req.params.traceId)) });
  });
  app.use(authenticate());
  if (config.ROLE === 'api' && def.routes) await def.routes(app, svc);
  finishApp(app);

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve) => server.listen(config.PORT, resolve));
  logger.info({ port: config.PORT, role: config.ROLE }, 'service started');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    server.close();
    await broker.close(); // stops consumers after their in-flight messages finish
    await scheduler?.stop();
    await relay?.stop();
    await pool?.end();
    redis.disconnect();
    clockSubscriber.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

async function startEventConsumers(def: ServiceDefinition, svc: ServiceContext, pins: Map<string, number>): Promise<void> {
  const subscribed = new Set<string>(SUBSCRIPTIONS[def.name]);
  const handlers = { ...(def.events ?? {}), ...(def.readModelEvents ?? {}) } as Record<string, unknown>;
  const readModel = new Set(Object.keys(def.readModelEvents ?? {}));

  for (const [type, handler] of Object.entries(handlers)) {
    if (!handler) continue;
    if (!subscribed.has(type)) {
      throw new Error(`${def.name} handles ${type} but contracts SUBSCRIPTIONS does not list it`);
    }
    const eventType = type as EventType;
    const maxVersion = pins.get(type) ?? eventDefinition(eventType).latest;
    for (const version of knownVersions(eventType).filter((v) => v <= maxVersion)) {
      const queue = eventQueueName(def.name, eventType, version);
      await svc.broker.consume(
        queue,
        async ({ envelope }) => {
          let payload: unknown;
          try {
            const parsed = parsePayload(eventType, envelope.version, envelope.payload);
            payload = parsePayload(eventType, maxVersion, convertPayload(eventType, parsed, envelope.version, maxVersion));
          } catch (err) {
            throw new PermanentError(`payload does not match ${type} v${envelope.version}: ${(err as Error).message}`);
          }
          const typed = { ...envelope, payload } as Envelope<never>;

          if (readModel.has(type)) {
            if (await seenRedisInbox(svc.redis, def.name, envelope)) return;
            await (handler as ReadModelEventHandler<EventType>)({ envelope: typed, payload: payload as never }, svc);
            await claimRedisInbox(svc.redis, def.name, envelope);
            return;
          }
          const db = requireDb(svc);
          await db.transaction(async (tx) => {
            if (!(await claimInbox(tx, def.name, envelope))) {
              logger.debug({ eventId: envelope.eventId, type }, 'duplicate event skipped');
              return;
            }
            await (handler as EventHandler<EventType>)({ tx, envelope: typed, payload: payload as never }, svc);
          });
        },
        { prefetch: svc.config.PREFETCH, redis: svc.redis },
      );
      logger.info({ queue, maxVersion }, 'consuming events');
    }
  }
}

async function startWorkers(def: ServiceDefinition, svc: ServiceContext): Promise<void> {
  const requested = svc.config.WORKER_QUEUES.split(',').map((s) => s.trim()).filter(Boolean);
  const queues = requested.length ? requested : Object.keys(def.jobs ?? {});
  if (queues.length === 0) throw new Error(`${def.name} worker has no queues to consume`);

  for (const queue of queues) {
    if (!isQueueName(queue)) throw new Error(`Unknown queue ${queue}`);
    const handler = def.jobs?.[queue];
    if (!handler) throw new Error(`${def.name} has no handler for queue ${queue}`);
    await svc.broker.consume(
      queue,
      async ({ envelope, attempt, redelivered }) => {
        const payload = (envelope.payload ?? {}) as Record<string, unknown>;
        const job: JobContext = { envelope: envelope as Envelope<Record<string, unknown>>, payload, attempt, redelivered };
        try {
          await handler(job, svc);
          await recordTrace(svc.redis, envelope.traceId, { service: def.name, kind: 'job.done', type: queue, id: envelope.eventId });
        } catch (err) {
          await recordTrace(svc.redis, envelope.traceId, {
            service: def.name,
            kind: 'job.failed',
            type: queue,
            id: envelope.eventId,
            detail: { attempt, error: (err as Error).message },
          }).catch(() => undefined);
          throw err;
        }
      },
      { prefetch: (QUEUES[queue] as { prefetch?: number }).prefetch ?? svc.config.PREFETCH, backoff: QUEUES[queue].backoff, redis: svc.redis },
    );
    logger.info({ queue }, 'consuming jobs');
  }
}
