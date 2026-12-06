import type { Express, Request, Response } from 'express';
import { type ServiceContext, logger, notFound, principalOf, requireRole, runService } from '@ph/common';

/**
 * lookup: the public read models (result lookups, admit-card status, QR checks).
 * No database of its own: it serves from Redis, filled from events and rebuildable
 * from the producers' history, so it keeps answering when the services behind it are down.
 * Run several replicas; each is stateless.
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

function registerRoutes(app: Express, svc: ServiceContext): void {
  app.get('/exams/:examId/admitcard', requireRole('candidate'), async (req: Request, res: Response) => {
    const card = await svc.redis.hgetall(cardKey(String(req.params.examId), principalOf(res).sub));
    if (!card.status) throw notFound('No admit card yet');
    res.json({ status: card.status, version: Number(card.version), centreId: card.centreId || null, shift: card.shift ? Number(card.shift) : null });
  });
}

await runService({
  name: 'lookup',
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
  },
});
