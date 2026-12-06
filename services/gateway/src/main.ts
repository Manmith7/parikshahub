import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { SERVICES_WITH_DATABASE, isServiceName } from '@ph/contracts';
import {
  CLOCK_DEFAULT_KEY,
  HttpError,
  type Principal,
  type Role,
  type ServiceContext,
  type TraceEntry,
  advanceClock,
  clock,
  configureAuth,
  conflict,
  currentContext,
  emitEvent,
  envBool,
  loadExtraConfig,
  logger,
  notFound,
  parseInput,
  principalOf,
  readDatabaseTrace,
  readRedisTrace,
  requireDb,
  requireRole,
  resetClock,
  runService,
  setClock,
  unauthorized,
  uuidv7,
} from '@ph/common';
import { users } from './db/schema.ts';
import { type KeyRing, loadKeyRing } from './keys.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import { proxyTo } from './proxy.ts';

/**
 * gateway: the single public entry point.
 * - Identity: logins for every role, candidate sign-up, token signing (Ed25519, JWKS published).
 * - Routing: /api/<service>/... is streamed to that service. /internal/* is never exposed.
 * - Operations: controllable exam clock, platform self-test, trace timeline, queue depths.
 * - Serves the React app.
 */
const extra = loadExtraConfig(
  z.object({
    WEB_DIST: z.string().default(fileURLToPath(new URL('../../../apps/web/dist', import.meta.url))),
    SEED_DEMO_USERS: envBool(true),
    DEMO_PASSWORD: z.string().min(8).default('demo-pass-2026'),
    SERVICE_PORT: z.coerce.number().int().default(8080),
    RABBITMQ_API_URL: z.string().default('http://rabbitmq:15672'),
    RABBITMQ_API_USER: z.string().default('guest'),
    RABBITMQ_API_PASSWORD: z.string().default('guest'),
  }),
);

/** Demo staff accounts (fictional, .test domain), one per role, plus a scanning hub per district. */
const DEMO_STAFF: { email: string; role: Role; displayName: string; hubId?: string; centreId?: string }[] = [
  { email: 'admin@parikshahub.test', role: 'admin', displayName: 'Controller of Examinations (demo)' },
  { email: 'finance@parikshahub.test', role: 'finance', displayName: 'Finance Officer (demo)' },
  { email: 'expert@parikshahub.test', role: 'expert', displayName: 'Subject Expert (demo)' },
  { email: 'reviewer@parikshahub.test', role: 'reviewer', displayName: 'Sheet Reviewer (demo)' },
  { email: 'helpdesk@parikshahub.test', role: 'helpdesk', displayName: 'Candidate Helpdesk (demo)' },
  { email: 'centre@parikshahub.test', role: 'centre', displayName: 'Centre Superintendent (demo)', centreId: 'D01-C01' },
  // One scanning hub per district: hub01..hub30 (hubId H01..H30).
  ...Array.from({ length: 30 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return { email: `hub${n}@parikshahub.test`, role: 'hub' as const, displayName: `Scanning Hub, District D${n} (demo)`, hubId: `H${n}` };
  }),
];

let keyRing: KeyRing;

async function seedDemoStaff(svc: ServiceContext): Promise<void> {
  const db = requireDb(svc);
  for (const staff of DEMO_STAFF) {
    await db
      .insert(users)
      .values({
        id: uuidv7(),
        email: staff.email,
        passwordHash: await hashPassword(extra.DEMO_PASSWORD),
        role: staff.role,
        displayName: staff.displayName,
        hubId: staff.hubId ?? null,
        centreId: staff.centreId ?? null,
      })
      .onConflictDoNothing({ target: users.email });
  }
  logger.info({ count: DEMO_STAFF.length }, 'demo staff accounts ensured');
}

function principalFromUser(u: typeof users.$inferSelect): Principal {
  return {
    sub: u.id,
    role: u.role as Role,
    name: u.displayName,
    deptId: u.deptId ?? undefined,
    hubId: u.hubId ?? undefined,
    centreId: u.centreId ?? undefined,
  };
}

const loginBody = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1) });
const signupBody = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(2).max(120),
});
const clockBody = z
  .object({
    now: z.iso.datetime({ offset: true }).optional(),
    advanceMs: z.number().int().optional(),
    reset: z.boolean().optional(),
  })
  .refine((b) => [b.now, b.advanceMs, b.reset].filter((v) => v !== undefined).length === 1, {
    message: 'Give exactly one of now, advanceMs, reset',
  });

async function rateLimit(svc: ServiceContext, key: string, limit: number, windowSeconds: number): Promise<void> {
  const count = await svc.redis.incr(`ratelimit:${key}`);
  if (count === 1) await svc.redis.expire(`ratelimit:${key}`, windowSeconds);
  if (count > limit) throw new HttpError(429, 'too_many_requests', 'Too many attempts; try again shortly');
}

async function aggregateTrace(svc: ServiceContext, traceId: string) {
  const pool = svc.pool;
  if (!pool) throw new Error('gateway has no database');
  const unreachable: string[] = [];
  const remote = await Promise.all(
    SERVICES_WITH_DATABASE.filter((s) => s !== 'gateway').map(async (service) => {
      try {
        const r = await fetch(`http://${service}:${extra.SERVICE_PORT}/internal/trace/${traceId}`, {
          signal: AbortSignal.timeout(3_000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return ((await r.json()) as { entries: TraceEntry[] }).entries;
      } catch {
        unreachable.push(service);
        return [];
      }
    }),
  );
  const entries = [
    ...(await readDatabaseTrace(pool, 'gateway', traceId)),
    ...(await readRedisTrace(svc.redis, traceId)),
    ...remote.flat(),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return { traceId, entries, services: [...new Set(entries.map((e) => e.service))].sort(), unreachable };
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  app.get('/.well-known/jwks.json', (_req: Request, res: Response) => {
    res.set('cache-control', 'public, max-age=300').json(keyRing.jwks);
  });

  // ---- identity ----
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const body = parseInput(loginBody, req.body);
    await rateLimit(svc, `login:${body.email}`, 10, 60);
    const [user] = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) throw unauthorized('Wrong email or password');
    const principal = principalFromUser(user);
    res.json({ token: await keyRing.sign(principal), user: principal });
  });

  app.post('/api/auth/signup', async (req: Request, res: Response) => {
    const body = parseInput(signupBody, req.body);
    await rateLimit(svc, `signup:${req.ip}`, 20, 60);
    const [created] = await db
      .insert(users)
      .values({
        id: uuidv7(),
        email: body.email,
        passwordHash: await hashPassword(body.password),
        role: 'candidate',
        displayName: body.name,
      })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!created) throw conflict('An account with this email already exists');
    const principal = principalFromUser(created);
    res.status(201).json({ token: await keyRing.sign(principal), user: principal });
  });

  app.get('/api/auth/me', (_req: Request, res: Response) => {
    res.json(principalOf(res));
  });

  // ---- operations (admin) ----
  app.get('/api/admin/clock/:examId', requireRole('admin'), (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const key = examId === CLOCK_DEFAULT_KEY ? null : examId;
    res.json({ examId, now: clock.now(key).toISOString(), offsetMs: clock.offsetMs(key) });
  });

  app.put('/api/admin/clock/:examId', requireRole('admin'), async (req: Request, res: Response) => {
    if (!svc.config.ALLOW_CLOCK_CONTROL) {
      throw new HttpError(403, 'clock_control_disabled', 'Clock control is disabled in this environment');
    }
    const examId = String(req.params.examId);
    const body = parseInput(clockBody, req.body);
    if (body.reset) await resetClock(svc.redis, examId);
    else if (body.now) await setClock(svc.redis, examId, new Date(body.now));
    else if (body.advanceMs !== undefined) await advanceClock(svc.redis, examId, body.advanceMs);
    const key = examId === CLOCK_DEFAULT_KEY ? null : examId;
    logger.info({ examId, body }, 'clock changed');
    res.json({ examId, now: clock.now(key).toISOString(), offsetMs: clock.offsetMs(key) });
  });

  // Test harness only (ALLOW_FAULTS): act as candidates created in bulk, who have no password,
  // to drive candidate-facing endpoints (objections, payments) at scale.
  app.post('/api/admin/test/candidate-tokens', requireRole('admin'), async (req: Request, res: Response) => {
    if (!svc.config.ALLOW_FAULTS) throw new HttpError(403, 'test_tokens_disabled', 'Test tokens are disabled in this environment');
    const body = parseInput(z.object({ candidateIds: z.array(z.string().uuid()).min(1).max(5_000) }), req.body);
    const tokens: Record<string, string> = {};
    for (const id of body.candidateIds) tokens[id] = await keyRing.sign({ sub: id, role: 'candidate', name: 'Test candidate' });
    logger.warn({ count: body.candidateIds.length, by: principalOf(res).sub }, 'test candidate tokens issued');
    res.json({ tokens });
  });

  app.post('/api/admin/selftest', requireRole('admin'), async (req: Request, res: Response) => {
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : 'self-test';
    const p = principalOf(res);
    const eventId = await db.transaction((tx) =>
      emitEvent(tx, { type: 'platform.ping', payload: { note, requestedBy: p.sub } }),
    );
    res.status(202).json({ traceId: currentContext()?.traceId, eventId });
  });

  app.get('/api/admin/trace/:traceId', requireRole('admin'), async (req: Request, res: Response) => {
    const traceId = String(req.params.traceId);
    if (!/^[0-9a-f]{32}$/.test(traceId)) throw new HttpError(400, 'bad_trace_id', 'A trace id is 32 hex characters');
    res.json(await aggregateTrace(svc, traceId));
  });

  app.get('/api/admin/queues', requireRole('admin'), async (_req: Request, res: Response) => {
    const auth = Buffer.from(`${extra.RABBITMQ_API_USER}:${extra.RABBITMQ_API_PASSWORD}`).toString('base64');
    const r = await fetch(
      `${extra.RABBITMQ_API_URL}/api/queues?columns=name,messages,messages_ready,messages_unacknowledged,consumers`,
      { headers: { authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(5_000) },
    );
    if (!r.ok) throw new HttpError(502, 'broker_api_unavailable', `RabbitMQ management API returned ${r.status}`);
    const queues = (await r.json()) as { name: string }[];
    res.json(queues.filter((q) => !q.name.startsWith('amq.')).sort((a, b) => a.name.localeCompare(b.name)));
  });

  // ---- routing: /api/<service>/<path> → http://<service>:8080/<path> ----
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const match = /^\/([a-z]+)(\/.*)?$/.exec(req.path);
    const service = match?.[1];
    if (!service || service === 'auth' || service === 'admin') return next();
    if (!isServiceName(service) || service === 'gateway') return next(notFound(`Unknown service ${service}`));
    const prefix = `/api/${service}`;
    const rest = req.originalUrl.slice(prefix.length) || '/';
    if (rest.startsWith('/internal')) return next(notFound());
    proxyTo(service, extra.SERVICE_PORT, rest, req, res);
  });

  // ---- web app ----
  if (existsSync(extra.WEB_DIST)) {
    app.use(express.static(extra.WEB_DIST, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/|internal\/|\.well-known\/).*/, (_req: Request, res: Response) => {
      res.set('cache-control', 'no-cache').sendFile(path.join(extra.WEB_DIST, 'index.html'));
    });
  } else {
    logger.warn({ dir: extra.WEB_DIST }, 'web build not found; UI not served');
  }
}

await runService({
  name: 'gateway',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  // Proxied requests are streamed untouched; only the gateway's own routes parse JSON.
  rawBodyPaths: /^\/api\/(?!auth\/|admin\/)/,
  async onStart(svc) {
    keyRing = await loadKeyRing(requireDb(svc));
    configureAuth({ jwks: keyRing.jwks });
    if (extra.SEED_DEMO_USERS && svc.config.ROLE === 'api') await seedDemoStaff(svc);
  },
  routes: registerRoutes,
});
