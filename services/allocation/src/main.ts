import { fileURLToPath } from 'node:url';
import type { Express, Request, Response } from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type ServiceContext,
  assertSelf,
  badRequest,
  conflict,
  enqueueJobs,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireDb,
  requireRole,
  runService,
  uuidv7,
} from '@ph/common';
import { candidates, centres, feeClearances, runs } from './db/schema.ts';
import { CancelError, cancelCentre, placeLate } from './cancel.ts';
import { executeRun, lockExam } from './run.ts';

/**
 * allocation: owns centres, seats, allocation runs and seat assignments.
 * Invariants 2 and 3 live here: seat rows are the capacity, seat_assignments has the
 * candidate as primary key and seat_id UNIQUE, and every mutation holds the exam's lock.
 */

const centreInput = z.object({
  centreId: z.string().min(1).max(40),
  name: z.string().min(1),
  district: z.string().min(1),
  status: z.enum(['ACTIVE', 'STANDBY']).default('ACTIVE'),
  shifts: z.number().int().min(1).max(3).default(3),
  seatsPerShift: z.number().int().min(1).max(5_000),
  /** Ground-floor seats per shift, not counting scribe rooms. */
  groundFloorSeats: z.number().int().min(0).default(0),
  /** Scribe-room seats per shift (on the ground floor). */
  scribeSeats: z.number().int().min(0).default(0),
});
const centresBody = z.object({ centres: z.array(centreInput).min(1).max(2_000) });

const runBody = z.object({
  mode: z.enum(['DRY_RUN', 'COMMIT']),
  fault: z.enum(['crash']).optional(),
});

interface SeatView {
  centre_id: string;
  centre_name: string;
  district: string;
  shift: number;
  seat_no: number;
  ground_floor: boolean;
  scribe_room: boolean;
  version: number;
  reason: string;
  preference_rank: number;
}

async function seatOf(svc: ServiceContext, examId: string, candidateId: string): Promise<SeatView | undefined> {
  const res = await requireDb(svc).execute(sql`
    select c.centre_id, c.name as centre_name, c.district, s.shift, s.seat_no, s.ground_floor, s.scribe_room,
           a.version, a.reason, a.preference_rank
      from seat_assignments a
      join seats s on s.id = a.seat_id
      join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
     where a.exam_id = ${examId} and a.candidate_id = ${candidateId}`);
  return res.rows[0] as unknown as SeatView | undefined;
}

function seatView(s: SeatView) {
  return {
    centreId: s.centre_id,
    centreName: s.centre_name,
    district: s.district,
    shift: s.shift,
    seatNo: s.seat_no,
    groundFloor: s.ground_floor,
    scribeRoom: s.scribe_room,
    assignmentVersion: s.version,
    reason: s.reason,
    preferenceRank: s.preference_rank,
  };
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  // Centres and their seats, one row per seat per shift. Idempotent: resending a centre changes nothing.
  app.post('/admin/exams/:examId/centres', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(centresBody, req.body);
    for (const c of body.centres) {
      if (c.groundFloorSeats + c.scribeSeats > c.seatsPerShift) {
        throw badRequest(`centre ${c.centreId}: ground-floor plus scribe seats exceed seats per shift`);
      }
    }
    const result = await db.transaction(async (tx) => {
      await lockExam(tx, examId);
      const inserted = await tx
        .insert(centres)
        .values(body.centres.map((c) => ({ examId, centreId: c.centreId, name: c.name, district: c.district, status: c.status })))
        .onConflictDoNothing()
        .returning({ centreId: centres.centreId });
      const fresh = new Set(inserted.map((r) => r.centreId));
      const spec = body.centres
        .filter((c) => fresh.has(c.centreId))
        .map((c) => ({ centre_id: c.centreId, shifts: c.shifts, seats: c.seatsPerShift, gf: c.groundFloorSeats, scribe: c.scribeSeats }));
      if (spec.length === 0) return { centres: 0, seats: 0 };
      const seatsRes = await tx.execute(sql`
        insert into seats (exam_id, centre_id, shift, seat_no, ground_floor, scribe_room)
        select ${examId}, c.centre_id, sh, n, n <= c.scribe + c.gf, n <= c.scribe
          from jsonb_to_recordset(${JSON.stringify(spec)}::jsonb) as c(centre_id text, shifts int, seats int, gf int, scribe int)
          cross join lateral generate_series(1, c.shifts) sh
          cross join lateral generate_series(1, c.seats) n
        on conflict do nothing`);
      return { centres: inserted.length, seats: seatsRes.rowCount ?? 0 };
    });
    res.status(201).json(result);
  });

  // Cancel a centre after allocation: its candidates move (same shift), nobody else does (scenario 3).
  app.post('/admin/exams/:examId/centres/:centreId/cancel', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const centreId = String(req.params.centreId);
    try {
      res.json(await db.transaction((tx) => cancelCentre(tx, examId, centreId)));
    } catch (err) {
      if (err instanceof CancelError) throw conflict(err.message, err.details);
      throw err;
    }
  });

  app.get('/admin/exams/:examId/allocation/summary', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const r = await db.execute(sql`
      select
        (select count(*)::int from candidates where exam_id = ${examId}) as applications,
        (select count(*)::int from candidates c join fee_clearances f using (exam_id, candidate_id) where c.exam_id = ${examId}) as eligible,
        (select count(*)::int from centres where exam_id = ${examId} and status = 'ACTIVE') as active_centres,
        (select count(*)::int from centres where exam_id = ${examId} and status = 'STANDBY') as standby_centres,
        (select count(*)::int from seats s join centres c using (exam_id, centre_id) where s.exam_id = ${examId} and c.status = 'ACTIVE') as active_seats,
        (select count(*)::int from seat_assignments where exam_id = ${examId}) as assigned`);
    const row = r.rows[0] as Record<string, number>;
    res.json({
      applications: row.applications,
      eligible: row.eligible,
      activeCentres: row.active_centres,
      standbyCentres: row.standby_centres,
      activeSeats: row.active_seats,
      assigned: row.assigned,
    });
  });

  // Runs are executed by allocation-worker; the request only records and enqueues it, atomically.
  app.post('/admin/exams/:examId/allocation/runs', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(runBody, req.body);
    if (body.fault && !svc.config.ALLOW_FAULTS) throw badRequest('Fault injection is disabled (ALLOW_FAULTS=false)');
    const runId = uuidv7();
    await db.transaction(async (tx) => {
      await tx.insert(runs).values({
        id: runId,
        examId,
        mode: body.mode,
        status: 'QUEUED',
        fault: body.fault ?? null,
        requestedBy: principalOf(res).sub,
      });
      await enqueueJobs(tx, [{ queue: 'allocation.run', examId, aggregateId: runId, jobId: runId, payload: { runId } }]);
    });
    res.status(202).json({ runId, status: 'QUEUED' });
  });

  app.get('/admin/exams/:examId/allocation/runs', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const list = await db.select().from(runs).where(eq(runs.examId, String(req.params.examId))).orderBy(desc(runs.createdAt)).limit(50);
    res.json(list);
  });

  app.get('/admin/exams/:examId/allocation/runs/:runId', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const [run] = await db
      .select()
      .from(runs)
      .where(and(eq(runs.examId, String(req.params.examId)), eq(runs.id, String(req.params.runId))));
    if (!run) throw notFound('No such run');
    res.json(run);
  });

  app.get('/exams/:examId/seat', requireRole('candidate'), async (req: Request, res: Response) => {
    const seat = await seatOf(svc, String(req.params.examId), principalOf(res).sub);
    if (!seat) throw notFound('No seat assigned yet');
    res.json(seatView(seat));
  });

  app.get('/admin/exams/:examId/candidates/:candidateId/seat', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const candidateId = String(req.params.candidateId);
    assertSelf(res, candidateId);
    const seat = await seatOf(svc, String(req.params.examId), candidateId);
    if (!seat) throw notFound('No seat assigned');
    res.json(seatView(seat));
  });
}

await runService({
  name: 'allocation',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    // Keep the highest application version; it may arrive out of order.
    'application.submitted': async ({ tx, envelope, payload }) => {
      const row = {
        examId: envelope.examId!,
        candidateId: payload.candidateId,
        applicationId: payload.applicationId,
        submittedAt: payload.submittedAt,
        districtPrefs: payload.districtPrefs,
        needsGroundFloor: payload.accessibility.groundFloor,
        needsScribe: payload.accessibility.scribe,
        appVersion: payload.version,
      };
      await tx
        .insert(candidates)
        .values(row)
        .onConflictDoUpdate({
          target: [candidates.examId, candidates.candidateId],
          set: row,
          setWhere: sql`${candidates.appVersion} < ${payload.version}`,
        });
      await placeLate(tx, envelope.examId!, payload.candidateId);
    },
    'payment.fee_cleared': async ({ tx, envelope, payload }) => {
      await tx
        .insert(feeClearances)
        .values({ examId: envelope.examId!, candidateId: payload.candidateId, mode: payload.mode })
        .onConflictDoNothing();
      // Cleared after the allocation was committed (e.g. a callback an hour late): seat them now.
      await placeLate(tx, envelope.examId!, payload.candidateId);
    },
  },
  jobs: {
    'allocation.run': async (job, svc) => {
      await executeRun(requireDb(svc), { runId: String(job.payload.runId) }, { allowFaults: svc.config.ALLOW_FAULTS });
    },
  },
});
