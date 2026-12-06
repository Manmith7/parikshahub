import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { BUCKETS, type JobInput, type ServiceContext, type Tx, emitEvent, emitEvents, enqueueJobs, logger, requireDb, uuidv7 } from '@ph/common';
import { cards } from './db/schema.ts';
import { renderCardPdf } from './render.ts';

export const BULK_CHUNK = 200;

type Reason = 'RELEASE' | 'PHOTO_CHANGED' | 'SEAT_CHANGED' | 'DETAILS_CHANGED';

/** One lock per exam for card creation, so a release and a photo change never race on versions. */
async function lockCards(tx: Tx, examId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(727200, hashtext(${examId}))`);
}

/** Everything printed on the card. The same expression is used to create and to render a card. */
const INPUTS_HASH = sql.raw(
  `md5(concat_ws('|', c.name, coalesce(c.photo_sha256, ''), c.photo_version, s.assignment_version, s.seat::text))`,
);

interface Changed {
  candidate_id: string;
  h: string;
  cur_id: string | null;
  next_version: number;
}

export interface NewCard {
  id: string;
  candidateId: string;
  version: number;
  replaced: boolean;
}

/**
 * Make sure each candidate (one, or every seat holder of the exam) has a current card for
 * their current inputs. If the inputs changed, the old card is superseded *now* (it stops
 * being valid before the new one exists) and a new PENDING version is created and queued.
 * Same inputs → nothing happens, so this is safe to call any number of times.
 */
export async function ensureCards(
  tx: Tx,
  examId: string,
  opts: { candidateId?: string; reason: Reason; urgent: boolean },
): Promise<NewCard[]> {
  await lockCards(tx, examId);
  const res = await tx.execute(sql`
    select i.candidate_id, i.h, cur.id as cur_id, coalesce(mx.v, 0) + 1 as next_version
      from (
        select c.candidate_id, ${INPUTS_HASH} as h
          from card_candidates c
          join card_seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
         where c.exam_id = ${examId} and c.name is not null
           ${opts.candidateId ? sql`and c.candidate_id = ${opts.candidateId}` : sql``}
      ) i
      left join cards cur on cur.exam_id = ${examId} and cur.candidate_id = i.candidate_id and cur.status in ('PENDING', 'READY')
      left join lateral (select max(version) v from cards m where m.exam_id = ${examId} and m.candidate_id = i.candidate_id) mx on true
     where cur.id is null or cur.inputs_hash <> i.h
     order by i.candidate_id`);
  const changed = res.rows as unknown as Changed[];
  if (changed.length === 0) return [];

  const superseded = changed.map((c) => c.cur_id).filter((id): id is string => id !== null);
  for (let i = 0; i < superseded.length; i += 5_000) {
    await tx.update(cards).set({ status: 'SUPERSEDED' }).where(inArray(cards.id, superseded.slice(i, i + 5_000)));
  }

  const created: NewCard[] = changed.map((c) => ({ id: uuidv7(), candidateId: c.candidate_id, version: Number(c.next_version), replaced: c.cur_id !== null }));
  for (let i = 0; i < created.length; i += 2_000) {
    await tx.insert(cards).values(
      created.slice(i, i + 2_000).map((c, j) => ({
        id: c.id,
        examId,
        candidateId: c.candidateId,
        version: c.version,
        inputsHash: changed[i + j]!.h,
        status: 'PENDING' as const,
        reason: c.replaced ? opts.reason : 'RELEASE',
        priority: opts.urgent ? ('URGENT' as const) : ('BULK' as const),
      })),
    );
  }

  const jobs: JobInput[] = [];
  if (opts.urgent) {
    for (const c of created) jobs.push({ queue: 'admitcard.generate.urgent', examId, aggregateId: c.candidateId, payload: { cardIds: [c.id] } });
  } else {
    for (let i = 0; i < created.length; i += BULK_CHUNK) {
      jobs.push({ queue: 'admitcard.generate.bulk', examId, payload: { cardIds: created.slice(i, i + BULK_CHUNK).map((c) => c.id) } });
    }
  }
  await enqueueJobs(tx, jobs);
  if (opts.urgent) {
    await emitEvents(
      tx,
      created.map((c) => ({
        type: 'admitcard.status_changed' as const,
        examId,
        aggregateId: c.candidateId,
        aggregateVersion: c.version,
        payload: { cardId: c.id, candidateId: c.candidateId, version: c.version, status: 'PENDING' as const, centreId: null, shift: null },
      })),
    );
  }
  return created;
}

// ------------------------------------------------------------------ QR tokens

export function qrToken(secret: string, cardId: string, version: number): string {
  const sig = createHmac('sha256', secret).update(`${cardId}.${version}`).digest('base64url').slice(0, 22);
  return `${cardId}.${version}.${sig}`;
}

export function parseQrToken(secret: string, token: string): { cardId: string; version: number } | null {
  const [cardId, v, sig] = token.split('.');
  if (!cardId || !v || !sig) return null;
  const expected = qrToken(secret, cardId, Number(v)).split('.')[2]!;
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return { cardId, version: Number(v) };
}

// ------------------------------------------------------------------ worker

export interface GenerateSettings {
  qrSecret: string;
  publicBaseUrl: string;
  allowFaults: boolean;
}

interface CardInputs {
  id: string;
  exam_id: string;
  candidate_id: string;
  version: number;
  status: string;
  reason: Reason;
  inputs_hash: string;
  h: string | null;
  name: string | null;
  photo_key: string | null;
  seat: { centreId: string; centreName: string; district: string; shift: number; seatNo: number; groundFloor: boolean; scribeRoom: boolean } | null;
}

export function crashKey(examId: string): string {
  return `fault:admitcard:crash-after:${examId}`;
}

export function rollNumber(candidateId: string): string {
  return `PH${BigInt(`0x${candidateId.replace(/-/g, '').slice(0, 12)}`).toString().padStart(15, '0').slice(-10)}`;
}

/**
 * Generate one card. Idempotent: the PDF is deterministic and stored under a deterministic
 * key, and READY is a conditional update from PENDING. A crash anywhere means the job is
 * redelivered and the card finishes once; a superseded card is skipped.
 */
export async function generateCard(svc: ServiceContext, cardId: string, settings: GenerateSettings): Promise<'ready' | 'skipped'> {
  const db = requireDb(svc);
  const res = await db.execute(sql`
    select k.id, k.exam_id, k.candidate_id, k.version, k.status, k.reason, k.inputs_hash,
           ${INPUTS_HASH} as h, c.name, c.photo_key, s.seat
      from cards k
      left join card_candidates c on c.exam_id = k.exam_id and c.candidate_id = k.candidate_id
      left join card_seats s on s.exam_id = k.exam_id and s.candidate_id = k.candidate_id
     where k.id = ${cardId}`);
  const card = res.rows[0] as unknown as CardInputs | undefined;
  if (!card || card.status !== 'PENDING') return 'skipped';
  // Inputs moved on since this version was created: a newer version is (or will be) queued.
  if (card.h !== card.inputs_hash || !card.seat || !card.name) return 'skipped';

  let photo: Buffer | null = null;
  if (card.photo_key) {
    photo = await svc.storage.getBytes(BUCKETS.photos, card.photo_key).catch((err) => {
      logger.warn({ cardId, err: (err as Error).message }, 'photo unavailable; card will be retried');
      throw err;
    });
  }
  const token = qrToken(settings.qrSecret, card.id, card.version);
  const pdf = await renderCardPdf({
    examId: card.exam_id,
    rollNumber: rollNumber(card.candidate_id),
    name: card.name,
    version: card.version,
    seat: card.seat,
    photo,
    verifyUrl: `${settings.publicBaseUrl}/api/admitcard/public/verify/${token}`,
  });
  const key = `${card.exam_id}/${card.candidate_id}/v${card.version}.pdf`;
  const put = await svc.storage.put(BUCKETS.admitCards, key, pdf, 'application/pdf');

  if (settings.allowFaults && (await svc.redis.exists(crashKey(card.exam_id)))) {
    const left = await svc.redis.decr(crashKey(card.exam_id));
    if (left <= 0) {
      await svc.redis.del(crashKey(card.exam_id));
      // The PDF is stored but the card is not marked READY: the worst moment to die.
      logger.warn({ cardId }, 'FAULT: admitcard worker crashing between S3 write and READY');
      process.exit(137);
    }
  }

  return db.transaction(async (tx) => {
    const updated = await tx
      .update(cards)
      .set({ status: 'READY', objectKey: key, sha256: put.sha256, readyAt: new Date(), renders: sql`${cards.renders} + 1` })
      .where(and(eq(cards.id, card.id), eq(cards.status, 'PENDING')))
      .returning({ id: cards.id });
    if (updated.length === 0) return 'skipped' as const;
    await emitEvent(tx, {
      type: 'admitcard.status_changed',
      examId: card.exam_id,
      aggregateId: card.candidate_id,
      aggregateVersion: card.version,
      payload: { cardId: card.id, candidateId: card.candidate_id, version: card.version, status: 'READY', centreId: card.seat!.centreId, shift: card.seat!.shift },
    });
    if (card.reason !== 'RELEASE') {
      await emitEvent(tx, {
        type: 'admitcard.reissued',
        examId: card.exam_id,
        aggregateId: card.candidate_id,
        aggregateVersion: card.version,
        payload: { cardId: card.id, candidateId: card.candidate_id, version: card.version, reason: card.reason },
      });
    }
    return 'ready' as const;
  });
}
