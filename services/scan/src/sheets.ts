import { and, eq, sql } from 'drizzle-orm';
import { BUCKETS, type ServiceContext, type Tx, emitEvent, logger, requireDb, sha256Hex } from '@ph/common';
import { CorruptSheetError, readSheet } from '@ph/omr';
import { attendance, roster, sheets } from './db/schema.ts';

type Sheet = typeof sheets.$inferSelect;

const UNDECIDED = new Set(['RECEIVED', 'NEEDS_REVIEW', 'AWAITING_ATTENDANCE']);

/**
 * Decide what happens to a read (or reviewed) sheet. R7: a sheet is scored only if the
 * roll number matches the seat roster for that centre and shift AND the candidate was
 * marked PRESENT. Otherwise it is flagged or parked; it never blocks other sheets.
 * Call with the sheet row locked.
 */
export async function decide(tx: Tx, s: Sheet): Promise<Sheet['status']> {
  if (!UNDECIDED.has(s.status) || !s.rollNumber || !s.answers) return s.status;
  const where = and(eq(sheets.examId, s.examId), eq(sheets.sheetId, s.sheetId));
  const flag = async (reason: string, candidateId: string | null = null) => {
    await tx.update(sheets).set({ status: 'FLAGGED', flagReason: reason, candidateId, decidedAt: new Date() }).where(where);
    return 'FLAGGED' as const;
  };

  const [seat] = await tx.select().from(roster).where(and(eq(roster.examId, s.examId), eq(roster.rollNumber, s.rollNumber)));
  if (!seat) return flag('ROLL_UNKNOWN');
  if (seat.centreId !== s.centreId || seat.shift !== s.shift) return flag('WRONG_CENTRE_OR_SHIFT', seat.candidateId);

  const [mark] = await tx
    .select()
    .from(attendance)
    .where(and(eq(attendance.examId, s.examId), eq(attendance.centreId, seat.centreId), eq(attendance.shift, seat.shift), eq(attendance.rollNumber, s.rollNumber)));
  if (!mark) {
    await tx.update(sheets).set({ status: 'AWAITING_ATTENDANCE', candidateId: seat.candidateId }).where(where);
    return 'AWAITING_ATTENDANCE';
  }
  if (mark.status === 'ABSENT') return flag('MARKED_ABSENT', seat.candidateId);

  const [other] = await tx
    .select({ sheetId: sheets.sheetId })
    .from(sheets)
    .where(and(eq(sheets.examId, s.examId), eq(sheets.candidateId, seat.candidateId), eq(sheets.status, 'ACCEPTED')));
  if (other) return flag(`SECOND_SHEET_FOR_CANDIDATE (accepted: ${other.sheetId})`, seat.candidateId);

  await tx.update(sheets).set({ status: 'ACCEPTED', candidateId: seat.candidateId, flagReason: null, decidedAt: new Date() }).where(where);
  await emitEvent(tx, {
    type: 'scan.sheet_accepted',
    examId: s.examId,
    aggregateId: s.sheetId,
    payload: {
      sheetId: s.sheetId,
      candidateId: seat.candidateId,
      rollNumber: s.rollNumber,
      centreId: s.centreId,
      shift: s.shift,
      answers: s.answers,
      imageKey: s.imageKey,
      imageSha256: s.sha256,
      reviewed: s.reviewed > 0,
    },
  });
  return 'ACCEPTED';
}

export async function lockSheet(tx: Tx, examId: string, sheetId: string): Promise<Sheet | undefined> {
  const [s] = await tx
    .select()
    .from(sheets)
    .where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)))
    .for('update');
  return s;
}

/**
 * The reader worker's job. A sheet that cannot be decoded is a *permanent* failure: it is
 * marked CORRUPT, an alert is raised and the message is acknowledged, so it never blocks
 * the queue behind it (S16). Storage errors are transient and retried with backoff.
 */
export async function readJob(svc: ServiceContext, examId: string, sheetId: string): Promise<string> {
  const db = requireDb(svc);
  const [s] = await db.select().from(sheets).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
  if (!s || s.status !== 'RECEIVED' || s.rollNumber) return 'skipped';

  const image = await svc.storage.getBytes(BUCKETS.sheets, s.imageKey);
  if (sha256Hex(image) !== s.sha256) throw new Error(`stored image for ${sheetId} does not match its checksum`);

  let reading: ReturnType<typeof readSheet> | undefined;
  let corrupt: string | undefined;
  try {
    reading = readSheet(image);
  } catch (err) {
    if (!(err instanceof CorruptSheetError)) throw err;
    corrupt = err.message;
  }

  return db.transaction(async (tx) => {
    const row = await lockSheet(tx, examId, sheetId);
    if (!row || row.status !== 'RECEIVED' || row.rollNumber) return 'skipped';
    if (corrupt || !reading) {
      await tx.update(sheets).set({ status: 'CORRUPT', flagReason: corrupt ?? 'unreadable', decidedAt: new Date() }).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
      await emitEvent(tx, {
        type: 'ops.alert',
        examId,
        aggregateId: sheetId,
        payload: {
          severity: 'warning',
          source: 'scan',
          code: 'SHEET_CORRUPT',
          message: `Sheet ${sheetId} cannot be decoded; ask the hub to rescan it`,
          details: { sheetId, centreId: row.centreId, shift: row.shift, error: corrupt },
        },
      });
      logger.warn({ sheetId, error: corrupt }, 'corrupt sheet set aside');
      return 'CORRUPT';
    }
    const update = { rollNumber: reading.rollNumber ?? null, answers: reading.answers, unsure: reading.unsure };
    if (!reading.confident) {
      await tx.update(sheets).set({ ...update, status: 'NEEDS_REVIEW' }).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
      return 'NEEDS_REVIEW';
    }
    await tx.update(sheets).set(update).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
    return decide(tx, { ...row, ...update });
  });
}

/** Re-decide parked sheets for these roll numbers after attendance changed. */
export async function redecideForRolls(tx: Tx, examId: string, rolls: string[]): Promise<number> {
  if (rolls.length === 0) return 0;
  const parked = await tx
    .select()
    .from(sheets)
    .where(and(eq(sheets.examId, examId), eq(sheets.status, 'AWAITING_ATTENDANCE'), sql`${sheets.rollNumber} = any(${`{${rolls.join(',')}}`}::text[])`))
    .for('update');
  for (const s of parked) await decide(tx, s);
  return parked.length;
}
