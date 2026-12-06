import { createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import {
  BUCKETS,
  type ServiceContext,
  HttpError,
  clock,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireRole,
  runService,
  sha256Hex,
} from '@ph/common';

/**
 * lookup: the public read models (result lookups, admit-card status).
 * No database of its own: it serves from Redis, filled from events and claim-check files,
 * so it keeps answering when the services behind it are down. Results are time-gated: a
 * staged revision is loaded in advance and becomes visible at its publishAt, on the exam
 * clock, on every replica at once (scenario 12). Run several replicas; each is stateless.
 */

const STATUS_RANK = { PENDING: 1, READY: 2, SUPERSEDED: 3 } as const;

/**
 * Apply a card status only if it is newer than what is stored: (version, status) is a total
 * order, so duplicates and out-of-order deliveries can never move the read model backwards.
 */
const APPLY_CARD = `
local cur = redis.call('HGET', KEYS[1], 'rank')
if cur and tonumber(cur) >= tonumber(ARGV[1]) then return 0 end
redis.call('HSET', KEYS[1], 'rank', ARGV[1], 'version', ARGV[2], 'status', ARGV[3], 'cardId', ARGV[4], 'centreId', ARGV[5], 'shift', ARGV[6])
return 1`;

const cardKey = (examId: string, candidateId: string) => `lk:card:${examId}:${candidateId}`;
/** Per candidate: field "dob" = DOB hash, field "rev:<n>" = that revision's result document. */
const resultKey = (examId: string, roll: string) => `lk:res:${examId}:${roll}`;
/** Per exam: revNo → publishAt (ms), for "results will be published at …". */
const revsKey = (examId: string) => `lk:revs:${examId}`;
/** Wrong-DOB attempts per (roll, client IP): a guesser locks out only themselves, never the candidate. */
const failKey = (examId: string, roll: string, ip: string) => `lk:fail:${examId}:${roll}:${ip}`;

const MAX_FAILED_DOB = 10;

interface ResultDoc {
  rollNumber: string;
  dobHash: string;
  name: string;
  shift: number;
  raw: string;
  normalised: string;
  rank: number;
  of: number;
  revNo: number;
  publishAt: string;
  reason: string;
}

const lookupBody = z.object({
  rollNumber: z.string().regex(/^PH\d{10}$/),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

function registerRoutes(app: Express, svc: ServiceContext): void {
  app.get('/exams/:examId/admitcard', requireRole('candidate'), async (req: Request, res: Response) => {
    const card = await svc.redis.hgetall(cardKey(String(req.params.examId), principalOf(res).sub));
    if (!card.status) throw notFound('No admit card yet');
    res.json({ status: card.status, version: Number(card.version), centreId: card.centreId || null, shift: card.shift ? Number(card.shift) : null });
  });

  // Public result lookup by roll number + date of birth. Depends only on Redis and the exam clock.
  app.post('/results/:examId', async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(lookupBody, req.body);
    const nowMs = clock.nowMs(examId);
    const revs = await svc.redis.hgetall(revsKey(examId));
    const visible = Object.entries(revs)
      .map(([rev, at]) => ({ rev: Number(rev), at: Number(at) }))
      .filter((r) => r.at <= nowMs)
      .sort((a, b) => b.rev - a.rev);
    if (visible.length === 0) {
      const next = Object.values(revs).map(Number).sort((a, b) => a - b)[0];
      res.json({ status: 'NOT_YET_PUBLISHED', publishAt: next ? new Date(next).toISOString() : null });
      return;
    }
    const ip = req.ip ?? 'unknown';
    const failures = Number((await svc.redis.get(failKey(examId, body.rollNumber, ip))) ?? 0);
    if (failures >= MAX_FAILED_DOB) throw new HttpError(429, 'too_many_attempts', 'Too many wrong attempts from this address for this roll number; try again later');

    const key = resultKey(examId, body.rollNumber);
    const fields = await svc.redis.hmget(key, 'dob', ...visible.map((v) => `rev:${v.rev}`));
    const expected = createHash('sha256').update(`${examId}|${body.rollNumber}|${body.dob}`).digest('hex');
    if (!fields[0] || fields[0] !== expected) {
      await svc.redis.multi().incr(failKey(examId, body.rollNumber, ip)).expire(failKey(examId, body.rollNumber, ip), 900).exec();
      throw notFound('No result for this roll number and date of birth');
    }
    const docs = fields.slice(1).flatMap((f) => (f ? [JSON.parse(f) as ResultDoc] : []));
    if (docs.length === 0) throw notFound('No result for this roll number and date of birth');
    const [latest, ...older] = docs;
    const { dobHash: _omit, ...doc } = latest!;
    res.json({
      status: 'PUBLISHED',
      result: doc,
      history: older.map((d) => ({ revNo: d.revNo, publishAt: d.publishAt, raw: d.raw, normalised: d.normalised, rank: d.rank, reason: d.reason })),
    });
  });

  app.get('/admin/results/:examId', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const revs = await svc.redis.hgetall(revsKey(examId));
    const loaded = await svc.redis.hgetall(`lk:loaded:${examId}`);
    res.json({
      now: clock.now(examId).toISOString(),
      revisions: Object.entries(revs).map(([rev, at]) => ({ revNo: Number(rev), publishAt: new Date(Number(at)).toISOString(), loaded: Number(loaded[rev] ?? 0) })),
    });
  });
}

/** Load a staged revision from its claim-check file. Idempotent: rewriting the same fields is harmless. */
async function loadRevision(svc: ServiceContext, examId: string, p: { revNo: number; publishAt: string; objectKey: string; sha256: string; count: number }) {
  const file = await svc.storage.getBytes(BUCKETS.exports, p.objectKey);
  if (sha256Hex(file) !== p.sha256) throw new Error(`revision file ${p.objectKey} does not match its checksum`);
  const lines = file.toString('utf8').trim().split('\n').filter(Boolean);
  if (lines.length !== p.count) throw new Error(`revision file has ${lines.length} entries, expected ${p.count}`);
  for (let i = 0; i < lines.length; i += 1_000) {
    const pipe = svc.redis.pipeline();
    for (const line of lines.slice(i, i + 1_000)) {
      const doc = JSON.parse(line) as ResultDoc;
      pipe.hset(resultKey(examId, doc.rollNumber), 'dob', doc.dobHash, `rev:${p.revNo}`, line);
    }
    await pipe.exec();
  }
  // Visible only once every entry is in place.
  await svc.redis.hset(`lk:loaded:${examId}`, String(p.revNo), lines.length);
  await svc.redis.hset(revsKey(examId), String(p.revNo), new Date(p.publishAt).getTime());
  logger.info({ examId, revNo: p.revNo, entries: lines.length, publishAt: p.publishAt }, 'result revision loaded');
}

await runService({
  name: 'lookup',
  buckets: [BUCKETS.exports],
  routes: registerRoutes,
  readModelEvents: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'admitcard.status_changed': async ({ envelope, payload }, svc) => {
      const rank = payload.version * 10 + STATUS_RANK[payload.status];
      await svc.redis.eval(
        APPLY_CARD,
        1,
        cardKey(envelope.examId!, payload.candidateId),
        rank,
        payload.version,
        payload.status,
        payload.cardId,
        payload.centreId ?? '',
        payload.shift ?? '',
      );
    },
    'results.revision_staged': async ({ envelope, payload }, svc) => {
      await loadRevision(svc, envelope.examId!, payload);
    },
  },
});
