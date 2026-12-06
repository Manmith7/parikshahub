import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { HttpError, type Tx, clock, emitEvents, logger, uuidv7 } from '@ph/common';
import { answerKeys, objections, responses } from './db/schema.ts';
import type { KeyEntry } from './domain/score.ts';

/** ₹100 per question, in paise. */
export const OBJECTION_FEE_PAISE = 10_000;

type Objection = typeof objections.$inferSelect;

/**
 * Key publication takes this lock exclusively; filing and payment take it shared. So an
 * objection is either in place before a final key is decided, and is judged with the rest,
 * or arrives after it and is judged on arrival. None slips between the two.
 */
async function sharedExamLock(tx: Tx, examId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(727300, hashtext(${examId}))`);
}

/**
 * A candidate objects to questions of their shift's provisional key. Allowed while the shift
 * has a provisional key and no final one. Repeating a filing returns the existing objection.
 */
export async function fileObjections(tx: Tx, examId: string, candidateId: string, items: { question: number; claimed: string }[]): Promise<Objection[]> {
  await sharedExamLock(tx, examId);
  const [sat] = await tx.select({ shift: responses.shift }).from(responses).where(and(eq(responses.examId, examId), eq(responses.candidateId, candidateId)));
  if (!sat) throw new HttpError(409, 'no_sheet', 'No answer sheet of yours has been accepted for this exam');
  const keys = await tx
    .select({ version: answerKeys.version, stage: answerKeys.stage })
    .from(answerKeys)
    .where(and(eq(answerKeys.examId, examId), eq(answerKeys.shift, sat.shift)))
    .orderBy(desc(answerKeys.version));
  const provisional = keys.find((k) => k.stage === 'PROVISIONAL');
  if (!provisional) throw new HttpError(409, 'no_provisional_key', 'The provisional key for your shift is not out yet');
  if (keys.some((k) => k.stage === 'FINAL')) throw new HttpError(409, 'window_closed', 'Objections for your shift are closed: the final key is out');

  const now = clock.now(examId);
  const created = await tx
    .insert(objections)
    .values(
      items.map((i) => ({
        id: uuidv7(),
        examId,
        candidateId,
        shift: sat.shift,
        question: i.question,
        claimed: i.claimed,
        keyVersion: provisional.version,
        amountPaise: OBJECTION_FEE_PAISE,
        status: 'AWAITING_PAYMENT' as const,
        createdAt: now,
      })),
    )
    .onConflictDoNothing()
    .returning();
  await emitEvents(
    tx,
    created.map((o) => ({
      type: 'evaluation.objection_created' as const,
      examId,
      aggregateId: o.id,
      payload: { objectionId: o.id, candidateId, shift: o.shift, question: o.question, claimed: o.claimed as 'A' | 'B' | 'C' | 'D', amountPaise: o.amountPaise },
    })),
  );
  return tx
    .select()
    .from(objections)
    .where(and(eq(objections.examId, examId), eq(objections.candidateId, candidateId), inArray(objections.question, items.map((i) => i.question))))
    .orderBy(asc(objections.question));
}

/** Whether a key entry gives the claimed answer the mark. */
const favours = (e: KeyEntry | undefined, claimed: string) => !!e && (e.dropped || e.accepted.includes(claimed));

/**
 * Judge paid objections of a shift against a final key. Upheld when the final key gives the
 * claimed answer the mark (accepted, or the question dropped) and the provisional key the
 * candidate objected to did not. UPHELD never changes again, so a refund is asked for once.
 */
export async function decideObjections(tx: Tx, examId: string, shift: number, finalVersion: number, finalEntries: KeyEntry[], onlyIds?: string[]): Promise<{ upheld: number; rejected: number }> {
  const filters = [eq(objections.examId, examId), eq(objections.shift, shift), inArray(objections.status, ['PAID', 'REJECTED'])];
  if (onlyIds) filters.push(inArray(objections.id, onlyIds));
  const open = await tx.select().from(objections).where(and(...filters));
  if (open.length === 0) return { upheld: 0, rejected: 0 };
  const keys = await tx.select({ version: answerKeys.version, entries: answerKeys.entries }).from(answerKeys).where(and(eq(answerKeys.examId, examId), eq(answerKeys.shift, shift)));
  const entriesOf = new Map(keys.map((k) => [k.version, k.entries as KeyEntry[]]));

  const upheld: Objection[] = [];
  const rejected: Objection[] = [];
  for (const o of open) {
    const before = entriesOf.get(o.keyVersion)?.[o.question - 1];
    const after = finalEntries[o.question - 1];
    if (favours(after, o.claimed) && !favours(before, o.claimed)) upheld.push(o);
    else if (o.status === 'PAID') rejected.push(o); // already-REJECTED ones stay as they are, silently
  }
  const now = clock.now(examId);
  for (const [status, list] of [['UPHELD', upheld], ['REJECTED', rejected]] as const) {
    for (let i = 0; i < list.length; i += 5_000) {
      const ids = list.slice(i, i + 5_000).map((o) => o.id);
      await tx.update(objections).set({ status, decidedKeyVersion: finalVersion, decidedAt: now }).where(inArray(objections.id, ids));
    }
    await emitEvents(
      tx,
      list.map((o) => ({
        type: 'evaluation.objection_decided' as const,
        examId,
        aggregateId: o.id,
        payload: { objectionId: o.id, candidateId: o.candidateId, shift, question: o.question, outcome: status, keyVersion: finalVersion, amountPaise: o.amountPaise },
      })),
    );
  }
  logger.info({ examId, shift, finalVersion, upheld: upheld.length, rejected: rejected.length }, 'objections decided');
  return { upheld: upheld.length, rejected: rejected.length };
}

/** The fee was captured. If the shift's final key is already out, the objection is judged now. */
export async function objectionPaid(tx: Tx, examId: string, p: { objectionId: string; orderId: string; paidAt: string }): Promise<void> {
  await sharedExamLock(tx, examId);
  const [o] = await tx
    .update(objections)
    .set({ status: 'PAID', orderId: p.orderId, paidAt: new Date(p.paidAt) })
    .where(and(eq(objections.id, p.objectionId), eq(objections.status, 'AWAITING_PAYMENT')))
    .returning();
  if (!o) return; // unknown or already paid: nothing to do
  const [finalKey] = await tx
    .select()
    .from(answerKeys)
    .where(and(eq(answerKeys.examId, examId), eq(answerKeys.shift, o.shift), eq(answerKeys.stage, 'FINAL')))
    .orderBy(desc(answerKeys.version))
    .limit(1);
  if (finalKey) await decideObjections(tx, examId, o.shift, finalKey.version, finalKey.entries as KeyEntry[], [o.id]);
}
