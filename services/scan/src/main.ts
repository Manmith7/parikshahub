import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  HttpError,
  type ServiceContext,
  badRequest,
  conflict,
  emitEvent,
  enqueueJobs,
  forbidden,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireDb,
  requireRole,
  runService,
  sha256Hex,
} from '@ph/common';
import { rollNumber } from '@ph/contracts';
import { attendance, attendanceBatches, batchSheets, batches, roster, sheets, shiftClosures } from './db/schema.ts';
import { decide, lockSheet, readJob, redecideForRolls } from './sheets.ts';

/**
 * scan: owns hub batches, sheets, review, attendance. Invariant 4 (no sheet lost or scored
 * twice): a sheet is one row however often it is uploaded; batches are reconciled against
 * their manifest; one accepted sheet per candidate; sheet_accepted is emitted once.
 */

const manifestLine = z.object({
  sheetId: z.string().min(1).max(80),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive().max(1_000_000),
  centreId: z.string(),
  shift: z.number().int().min(1).max(3),
});
const batchBody = z.object({
  batchId: z.string().min(1).max(80),
  manifest: z.array(manifestLine).min(1).max(5_000),
});
const attendanceBody = z.object({
  centreId: z.string(),
  shift: z.number().int().min(1).max(3),
  deviceSeq: z.number().int().positive(),
  marks: z
    .array(z.object({ rollNumber: z.string(), status: z.enum(['PRESENT', 'ABSENT']), markedAt: z.iso.datetime({ offset: true }) }))
    .max(5_000),
});
const reviewBody = z.object({
  rollNumber: z.string().regex(/^PH\d{10}$/),
  answers: z.string().regex(/^[ABCD*-]{150}$/),
});

/** Hub H07 serves district D07. Admin may act for any hub. */
function hubDistrict(res: Response): string | null {
  const p = principalOf(res);
  if (p.role === 'admin') return null;
  if (!p.hubId) throw forbidden('No hub on this account');
  return `D${p.hubId.slice(1)}`;
}

function manifestHash(lines: z.infer<typeof manifestLine>[]): string {
  const sorted = [...lines].sort((a, b) => (a.sheetId < b.sheetId ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  // Rosters, so hubs and centre devices know who sits where.
  app.get('/hub/exams/:examId/roster', requireRole('hub', 'admin', 'centre'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const own = principalOf(res).role === 'hub' ? hubDistrict(res) : null;
    const district = own ?? (req.query.district ? String(req.query.district) : null);
    const shift = req.query.shift ? Number(req.query.shift) : null;
    const rows = await db
      .select({ rollNumber: roster.rollNumber, centreId: roster.centreId, district: roster.district, shift: roster.shift, seatNo: roster.seatNo })
      .from(roster)
      .where(and(eq(roster.examId, examId), district ? eq(roster.district, district) : undefined, shift ? eq(roster.shift, shift) : undefined))
      .orderBy(roster.centreId, roster.shift, roster.seatNo);
    res.json(rows);
  });

  // 1. Open a batch with its manifest. Idempotent; a different manifest under the same id is refused.
  app.post('/hub/exams/:examId/batches', requireRole('hub', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(batchBody, req.body);
    const district = hubDistrict(res);
    if (district && body.manifest.some((l) => !l.centreId.startsWith(`${district}-`))) throw forbidden(`This hub uploads for ${district} only`);
    const ids = new Set(body.manifest.map((l) => l.sheetId));
    if (ids.size !== body.manifest.length) throw badRequest('Manifest lists a sheet twice');
    const hash = manifestHash(body.manifest);
    const result = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(batches)
        .values({ examId, batchId: body.batchId, hubId: principalOf(res).hubId ?? 'ADMIN', manifestHash: hash, sheetCount: body.manifest.length, status: 'OPEN' })
        .onConflictDoNothing()
        .returning();
      if (!created) {
        const [existing] = await tx.select().from(batches).where(and(eq(batches.examId, examId), eq(batches.batchId, body.batchId)));
        if (existing?.manifestHash !== hash) throw conflict('A batch with this id exists with a different manifest');
        return { created: false };
      }
      for (let i = 0; i < body.manifest.length; i += 1_000) {
        await tx.insert(batchSheets).values(body.manifest.slice(i, i + 1_000).map((l) => ({ examId, batchId: body.batchId, ...l })));
      }
      return { created: true };
    });
    res.status(result.created ? 201 : 200).json({ batchId: body.batchId, ...result });
  });

  // 2. Upload one sheet. The bytes must match the manifest's checksum; repeats are no-ops (counted).
  app.put(
    '/hub/exams/:examId/batches/:batchId/sheets/:sheetId',
    requireRole('hub', 'admin'),
    express.raw({ type: 'image/png', limit: '1mb' }),
    async (req: Request, res: Response) => {
      const examId = String(req.params.examId);
      const batchId = String(req.params.batchId);
      const sheetId = String(req.params.sheetId);
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw badRequest('Send the sheet as image/png');
      const [line] = await db
        .select()
        .from(batchSheets)
        .where(and(eq(batchSheets.examId, examId), eq(batchSheets.batchId, batchId), eq(batchSheets.sheetId, sheetId)));
      if (!line) throw notFound('Sheet is not in this batch\'s manifest');
      const sha = sha256Hex(body);
      if (sha !== line.sha256 || body.length !== line.bytes || (req.header('x-sha256') && req.header('x-sha256') !== sha)) {
        // A transfer cut off half-way lands here; the hub simply sends it again.
        throw new HttpError(422, 'checksum_mismatch', 'Received bytes do not match the manifest; resend the sheet', { expected: line.sha256, got: sha, bytes: body.length });
      }

      const [existing] = await db.select().from(sheets).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
      if (existing) {
        if (existing.sha256 !== sha) throw conflict('SHEET_CONFLICT: this sheet id was received with different content', { sheetId });
        await db.update(sheets).set({ duplicatePuts: sql`${sheets.duplicatePuts} + 1` }).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
        res.json({ sheetId, duplicate: true });
        return;
      }

      // Content-addressed: writing the same image twice is harmless.
      const imageKey = `${examId}/${sha}.png`;
      await svc.storage.put(BUCKETS.sheets, imageKey, body, 'image/png');
      const inserted = await db.transaction(async (tx) => {
        const rows = await tx
          .insert(sheets)
          .values({ examId, sheetId, sha256: sha, imageKey, centreId: line.centreId, shift: line.shift, firstBatchId: batchId, status: 'RECEIVED' })
          .onConflictDoNothing()
          .returning({ sheetId: sheets.sheetId });
        if (rows.length) await enqueueJobs(tx, [{ queue: 'scan.read', examId, aggregateId: sheetId, payload: { examId, sheetId } }]);
        else await tx.update(sheets).set({ duplicatePuts: sql`${sheets.duplicatePuts} + 1` }).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
        return rows.length > 0;
      });
      res.status(inserted ? 201 : 200).json({ sheetId, duplicate: !inserted });
    },
  );

  // 3. What has arrived and what is missing, so an interrupted hub resumes where it stopped.
  app.get('/hub/exams/:examId/batches/:batchId', requireRole('hub', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const batchId = String(req.params.batchId);
    const [batch] = await db.select().from(batches).where(and(eq(batches.examId, examId), eq(batches.batchId, batchId)));
    if (!batch) throw notFound('No such batch');
    const r = await db.execute(sql`
      select b.sheet_id, (s.sheet_id is not null and s.sha256 = b.sha256) as received
        from batch_sheets b left join sheets s on s.exam_id = b.exam_id and s.sheet_id = b.sheet_id
       where b.exam_id = ${examId} and b.batch_id = ${batchId}`);
    const rows = r.rows as { sheet_id: string; received: boolean }[];
    res.json({
      batchId,
      status: batch.status,
      expected: batch.sheetCount,
      received: rows.filter((x) => x.received).length,
      missing: rows.filter((x) => !x.received).map((x) => x.sheet_id),
    });
  });

  // 4. Close the batch: refused while anything in the manifest is missing.
  app.post('/hub/exams/:examId/batches/:batchId/complete', requireRole('hub', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const batchId = String(req.params.batchId);
    const r = await db.execute(sql`
      select b.sheet_id from batch_sheets b
        left join sheets s on s.exam_id = b.exam_id and s.sheet_id = b.sheet_id and s.sha256 = b.sha256
       where b.exam_id = ${examId} and b.batch_id = ${batchId} and s.sheet_id is null`);
    const missing = (r.rows as { sheet_id: string }[]).map((x) => x.sheet_id);
    if (missing.length) throw conflict(`${missing.length} sheets in the manifest have not arrived`, { missing });
    const [batch] = await db
      .update(batches)
      .set({ status: 'COMPLETE', completedAt: sql`coalesce(${batches.completedAt}, now())` })
      .where(and(eq(batches.examId, examId), eq(batches.batchId, batchId)))
      .returning();
    if (!batch) throw notFound('No such batch');
    res.json({ batchId, status: batch.status });
  });

  // Attendance from centre devices: idempotent per (centre, shift, deviceSeq); last writer wins per candidate.
  app.post('/attendance/exams/:examId', requireRole('centre', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(attendanceBody, req.body);
    const p = principalOf(res);
    if (p.role === 'centre' && p.centreId !== body.centreId) throw forbidden('This device belongs to another centre');
    const out = await db.transaction(async (tx) => {
      const [fresh] = await tx
        .insert(attendanceBatches)
        .values({ examId, centreId: body.centreId, shift: body.shift, deviceSeq: body.deviceSeq, marks: body.marks })
        .onConflictDoNothing()
        .returning({ deviceSeq: attendanceBatches.deviceSeq });
      if (!fresh) return { duplicate: true, changed: 0, redecided: 0 };
      const changed: string[] = [];
      for (const m of body.marks) {
        const rows = await tx
          .insert(attendance)
          .values({ examId, centreId: body.centreId, shift: body.shift, rollNumber: m.rollNumber, status: m.status, deviceSeq: body.deviceSeq, markedAt: new Date(m.markedAt) })
          .onConflictDoUpdate({
            target: [attendance.examId, attendance.centreId, attendance.shift, attendance.rollNumber],
            set: { status: m.status, deviceSeq: body.deviceSeq, markedAt: new Date(m.markedAt) },
            setWhere: sql`(${attendance.deviceSeq}, ${attendance.markedAt}) < (${body.deviceSeq}, ${new Date(m.markedAt).toISOString()}::timestamptz)`,
          })
          .returning({ roll: attendance.rollNumber });
        if (rows.length) changed.push(m.rollNumber);
      }
      return { duplicate: false, changed: changed.length, redecided: await redecideForRolls(tx, examId, changed) };
    });
    res.status(out.duplicate ? 200 : 201).json(out);
  });

  // Human review of sheets the machine could not read with confidence. Claims are leased.
  app.post('/review/exams/:examId/claim', requireRole('reviewer', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const r = await db.execute(sql`
      update sheets set review_lease_until = now() + interval '5 minutes', reviewed_by = ${principalOf(res).sub}
       where (exam_id, sheet_id) = (
         select exam_id, sheet_id from sheets
          where exam_id = ${examId} and status = 'NEEDS_REVIEW' and (review_lease_until is null or review_lease_until < now())
          order by received_at limit 1 for update skip locked)
      returning sheet_id, image_key, roll_number, answers, unsure`);
    const row = r.rows[0] as { sheet_id: string; image_key: string; roll_number: string | null; answers: string; unsure: number[] } | undefined;
    if (!row) {
      res.status(204).end();
      return;
    }
    res.json({
      sheetId: row.sheet_id,
      imageUrl: await svc.storage.presignGet(BUCKETS.sheets, row.image_key, 300),
      machineReading: { rollNumber: row.roll_number, answers: row.answers, unsureQuestions: row.unsure },
    });
  });

  app.post('/review/exams/:examId/sheets/:sheetId', requireRole('reviewer', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const sheetId = String(req.params.sheetId);
    const body = parseInput(reviewBody, req.body);
    const status = await db.transaction(async (tx) => {
      const s = await lockSheet(tx, examId, sheetId);
      if (!s) throw notFound('No such sheet');
      if (s.status !== 'NEEDS_REVIEW') throw conflict(`Sheet is ${s.status}, not awaiting review`);
      if (s.reviewedBy !== principalOf(res).sub) throw conflict('Claim the sheet before reviewing it');
      const update = { rollNumber: body.rollNumber, answers: body.answers, unsure: [] as number[], reviewed: 1, reviewLeaseUntil: null };
      await tx.update(sheets).set(update).where(and(eq(sheets.examId, examId), eq(sheets.sheetId, sheetId)));
      return decide(tx, { ...s, ...update });
    });
    res.json({ sheetId, status });
  });

  // Close a shift: refused while any of its sheets is unread, under review or awaiting attendance.
  app.post('/admin/exams/:examId/shifts/:shift/close', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const shift = Number(req.params.shift);
    if (![1, 2, 3].includes(shift)) throw badRequest('shift must be 1, 2 or 3');
    const out = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(727400, hashtext(${examId}))`);
      const open = await tx
        .select({ status: sheets.status, n: sql<number>`count(*)::int` })
        .from(sheets)
        .where(and(eq(sheets.examId, examId), eq(sheets.shift, shift), sql`${sheets.status} in ('RECEIVED','NEEDS_REVIEW','AWAITING_ATTENDANCE')`))
        .groupBy(sheets.status);
      if (open.length) throw conflict('Shift has undecided sheets', Object.fromEntries(open.map((o) => [o.status, o.n])));
      const [acc] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(sheets)
        .where(and(eq(sheets.examId, examId), eq(sheets.shift, shift), eq(sheets.status, 'ACCEPTED')));
      const [closed] = await tx.insert(shiftClosures).values({ examId, shift, acceptedCount: acc?.n ?? 0 }).onConflictDoNothing().returning();
      if (!closed) {
        const [existing] = await tx.select().from(shiftClosures).where(and(eq(shiftClosures.examId, examId), eq(shiftClosures.shift, shift)));
        return { shift, acceptedCount: existing!.acceptedCount, alreadyClosed: true };
      }
      await emitEvent(tx, { type: 'scan.shift_closed', examId, aggregateId: String(shift), payload: { shift, acceptedCount: closed.acceptedCount, closedAt: closed.closedAt.toISOString() } });
      return { shift, acceptedCount: closed.acceptedCount, alreadyClosed: false };
    });
    res.json(out);
  });

  app.get('/admin/exams/:examId/scan/summary', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const byStatus = await db
      .select({ status: sheets.status, n: sql<number>`count(*)::int`, dup: sql<number>`coalesce(sum(${sheets.duplicatePuts}),0)::int` })
      .from(sheets)
      .where(eq(sheets.examId, examId))
      .groupBy(sheets.status);
    const b = await db
      .select({ status: batches.status, n: sql<number>`count(*)::int` })
      .from(batches)
      .where(eq(batches.examId, examId))
      .groupBy(batches.status);
    const counts = Object.fromEntries(byStatus.map((r) => [r.status, r.n]));
    res.json({
      sheets: byStatus.reduce((a, r) => a + r.n, 0),
      byStatus: counts,
      duplicateUploads: byStatus.reduce((a, r) => a + r.dup, 0),
      batches: Object.fromEntries(b.map((r) => [r.status, r.n])),
    });
  });

  app.get('/admin/exams/:examId/sheets/:sheetId', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const [s] = await db
      .select()
      .from(sheets)
      .where(and(eq(sheets.examId, String(req.params.examId)), eq(sheets.sheetId, String(req.params.sheetId))));
    if (!s) throw notFound('No such sheet');
    res.json(s);
  });
}

await runService({
  name: 'scan',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  buckets: [BUCKETS.sheets],
  // Only the hub image upload streams its body; every other route (review answers included) is JSON.
  rawBodyPaths: /^\/hub\/exams\/[^/]+\/batches\/[^/]+\/sheets\/[^/]+$/,
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'allocation.seat_assignment_changed': async ({ tx, envelope, payload }) => {
      const row = {
        examId: envelope.examId!,
        candidateId: payload.candidateId,
        rollNumber: rollNumber(payload.candidateId),
        centreId: payload.seat.centreId,
        district: payload.seat.district,
        shift: payload.seat.shift,
        seatNo: payload.seat.seatNo,
        assignmentVersion: payload.assignmentVersion,
      };
      await tx
        .insert(roster)
        .values(row)
        .onConflictDoUpdate({
          target: [roster.examId, roster.candidateId],
          set: row,
          setWhere: sql`${roster.assignmentVersion} < ${payload.assignmentVersion}`,
        });
    },
  },
  jobs: {
    'scan.read': async (job, svc) => {
      const outcome = await readJob(svc, String(job.payload.examId), String(job.payload.sheetId));
      logger.debug({ sheetId: job.payload.sheetId, outcome }, 'sheet read');
    },
  },
});
