import { OPTIONS, type Option, QUESTIONS } from '@ph/omr';
import { HubClient, prepareSheet } from '@ph/sim-scanning-hub';
import { DISTRICTS, applicationBody } from './fixtures.ts';
import { env } from './env.ts';
import { expectStatus } from './http.ts';
import type { System } from './system.ts';
import { invariant, seededUuid, waitFor } from './util.ts';

/** Building blocks shared by scenarios: an exam with centres, applicants and a committed allocation. */

export const FULL_SIZE = 900_000;

/** SCENARIO_SCALE scales the 9-lakh exam down for the live system (default 1%: 9,000 applicants). */
export function scale(): number {
  const s = Number(process.env.SCENARIO_SCALE ?? 0.01);
  return Number.isFinite(s) && s > 0 && s <= 1 ? s : 0.01;
}

export function scaledApplicants(): number {
  return Math.round(FULL_SIZE * scale());
}

export interface AllocationRun {
  id: string;
  status: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
  attempts: number;
  inputHash: string | null;
  outputHash: string | null;
  error: string | null;
  stats: { eligible: number; placed: number; unplaced: number; matchesCommitted?: boolean | null } | null;
}

export interface AllocationSummary {
  applications: number;
  eligible: number;
  activeSeats: number;
  assigned: number;
}

export type BulkApplication = ReturnType<typeof applicationBody> & { candidateId: string; submittedAt: string };

/** Active centres with ~8% slack overall, plus one standby centre per district. */
export function centresFor(n: number) {
  // Full size: 15 centres per district (450). Small exams get fewer, larger centres, so most seats stay ordinary.
  const centresPerDistrict = Math.min(15, Math.max(1, Math.floor((n * 1.08) / (DISTRICTS.length * 3 * 6))));
  const seatsPerShift = Math.max(6, Math.ceil((n * 1.08) / (DISTRICTS.length * centresPerDistrict * 3)));
  return DISTRICTS.flatMap((d) => [
    ...Array.from({ length: centresPerDistrict }, (_, i) => ({
      centreId: `${d}-C${String(i + 1).padStart(2, '0')}`,
      name: `Centre ${i + 1}, District ${d}`,
      district: d,
      status: 'ACTIVE' as const,
      shifts: 3,
      seatsPerShift,
      groundFloorSeats: Math.max(1, Math.floor(seatsPerShift * 0.1)),
      scribeSeats: i % 3 === 0 ? 1 : 0,
    })),
    { centreId: `${d}-SB`, name: `Standby, District ${d}`, district: d, status: 'STANDBY' as const, shifts: 3, seatsPerShift, groundFloorSeats: 1, scribeSeats: 1 },
  ]);
}

export type CentreLayout = ReturnType<typeof centresFor>;

export async function createCentres(sys: System, examId: string, n: number, layout: CentreLayout = centresFor(n)): Promise<{ centres: number; seats: number }> {
  return expectStatus(
    await sys.api<{ centres: number; seats: number }>('POST', `/api/allocation/admin/exams/${examId}/centres`, {
      token: await sys.admin(),
      body: { centres: layout },
    }),
    201,
  );
}

/** Seeded applicants in random order; `unpaidShare` of them never clear their fee. */
export function makeApplications(random: () => number, n: number, unpaidShare = 0.02): BulkApplication[] {
  const base = Date.parse('2026-10-01T04:30:00Z');
  return Array.from({ length: n }, () => {
    const unpaid = random() < unpaidShare;
    return {
      ...applicationBody(random, { feeWaiver: !unpaid }),
      candidateId: seededUuid(random),
      submittedAt: new Date(base + Math.floor(random() * 30 * 86_400_000)).toISOString(),
    };
  });
}

export async function submitApplications(sys: System, examId: string, apps: readonly BulkApplication[]): Promise<void> {
  const token = await sys.admin();
  const BATCH = 1_500;
  for (let i = 0; i < apps.length; i += BATCH) {
    expectStatus(
      await sys.api('POST', `/api/application/admin/exams/${examId}/applications/bulk`, {
        token,
        body: { applications: apps.slice(i, i + BATCH) },
        timeoutMs: 60_000,
      }),
      201,
      200,
    );
  }
}

export async function allocationSummary(sys: System, examId: string): Promise<AllocationSummary> {
  return expectStatus(await sys.api<AllocationSummary>('GET', `/api/allocation/admin/exams/${examId}/allocation/summary`, { token: await sys.admin() }), 200);
}

export async function waitEligible(sys: System, examId: string, expected: number): Promise<void> {
  await waitFor(`allocation sees ${expected} eligible candidates`, async () => (await allocationSummary(sys, examId)).eligible === expected, {
    timeoutMs: 300_000,
    intervalMs: 1_000,
  });
}

export async function startAllocation(sys: System, examId: string, body: { mode: 'COMMIT' | 'DRY_RUN'; fault?: 'crash' }): Promise<string> {
  const r = expectStatus(
    await sys.api<{ runId: string }>('POST', `/api/allocation/admin/exams/${examId}/allocation/runs`, { token: await sys.admin(), body }),
    202,
  );
  return r.runId;
}

export async function allocationFinished(sys: System, examId: string, runId: string): Promise<AllocationRun> {
  const token = await sys.admin();
  return waitFor(
    `allocation run ${runId} finished`,
    async () => {
      const r = (await sys.api<AllocationRun>('GET', `/api/allocation/admin/exams/${examId}/allocation/runs/${runId}`, { token })).body;
      return r.status === 'DONE' || r.status === 'FAILED' ? r : undefined;
    },
    { timeoutMs: 300_000, intervalMs: 1_000 },
  );
}

/**
 * Centres, `n` bulk applicants (plus any extra candidates already applied through the API),
 * fees settled, and allocation committed. Returns the bulk applications and the eligible count.
 */
export async function allocatedExam(
  sys: System,
  examId: string,
  random: () => number,
  n: number,
  opts: { extraEligible?: number; layout?: CentreLayout; shapeApps?: (apps: BulkApplication[]) => void } = {},
): Promise<{ apps: BulkApplication[]; eligible: number }> {
  await createCentres(sys, examId, n + (opts.extraEligible ?? 0), opts.layout);
  const apps = makeApplications(random, n);
  opts.shapeApps?.(apps);
  await submitApplications(sys, examId, apps);
  const eligible = apps.filter((a) => a.feeWaiver).length + (opts.extraEligible ?? 0);
  await waitEligible(sys, examId, eligible);
  const run = await allocationFinished(sys, examId, await startAllocation(sys, examId, { mode: 'COMMIT' }));
  invariant(run.status === 'DONE', `allocation failed: ${run.error}`);
  return { apps, eligible };
}

// ------------------------------------------------------------------ admit cards

export interface CardProgress {
  released: boolean;
  seatHolders: number;
  pending: number;
  ready: number;
  superseded: number;
  perMinute: number;
  faultArmed: boolean;
}

export async function cardProgress(sys: System, examId: string): Promise<CardProgress> {
  return expectStatus(await sys.api<CardProgress>('GET', `/api/admitcard/admin/exams/${examId}/admitcards/progress`, { token: await sys.admin() }), 200);
}

export async function waitSeatHolders(sys: System, examId: string, expected: number): Promise<void> {
  await waitFor(`admitcard knows ${expected} seat holders`, async () => (await cardProgress(sys, examId)).seatHolders === expected, {
    timeoutMs: 300_000,
    intervalMs: 1_000,
  });
}

export async function releaseCards(sys: System, examId: string, fault?: { crashAfterCards: number }): Promise<number> {
  const r = expectStatus(
    await sys.api<{ created: number }>('POST', `/api/admitcard/admin/exams/${examId}/admitcards/release`, { token: await sys.admin(), body: fault ? { fault } : {} }),
    202,
  );
  return r.created;
}

// ------------------------------------------------------------------ scanning

export interface RosterRow {
  rollNumber: string;
  centreId: string;
  district: string;
  shift: number;
  seatNo: number;
}

export async function hubToken(sys: System, hub: number): Promise<string> {
  const res = await sys.api<{ token: string }>('POST', '/api/auth/login', {
    body: { email: `hub${String(hub).padStart(2, '0')}@parikshahub.test`, password: env.demoPassword },
  });
  return expectStatus(res, 200).token;
}

/** Wait until scan's roster has every seat holder, then return it (optionally one shift). */
export async function scanRoster(sys: System, examId: string, expected: number, shift?: number): Promise<RosterRow[]> {
  const token = await sys.admin();
  await waitFor(`scan roster has ${expected} candidates`, async () => {
    const r = await sys.api<RosterRow[]>('GET', `/api/scan/hub/exams/${examId}/roster`, { token, timeoutMs: 60_000 });
    return r.status === 200 && r.body.length === expected;
  }, { timeoutMs: 300_000, intervalMs: 2_000 });
  const r = await sys.api<RosterRow[]>('GET', `/api/scan/hub/exams/${examId}/roster${shift ? `?shift=${shift}` : ''}`, { token, timeoutMs: 60_000 });
  return expectStatus(r, 200);
}

/** Centre devices mark candidates PRESENT (one attendance batch per centre and shift). */
export async function markAttendance(
  sys: System,
  examId: string,
  rows: readonly RosterRow[],
  status: (r: RosterRow) => 'PRESENT' | 'ABSENT' = () => 'PRESENT',
  deviceSeq = 1,
): Promise<void> {
  const token = await sys.admin();
  const byPlace = new Map<string, RosterRow[]>();
  for (const r of rows) {
    const k = `${r.centreId}|${r.shift}`;
    byPlace.set(k, [...(byPlace.get(k) ?? []), r]);
  }
  const markedAt = new Date().toISOString();
  const places = [...byPlace.values()];
  let next = 0;
  const worker = async () => {
    while (next < places.length) {
      const group = places[next++]!;
      expectStatus(
        await sys.api('POST', `/api/scan/attendance/exams/${examId}`, {
          token,
          body: { centreId: group[0]!.centreId, shift: group[0]!.shift, deviceSeq, marks: group.map((r) => ({ rollNumber: r.rollNumber, status: status(r), markedAt })) },
        }),
        200,
        201,
      );
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}

export interface ScanSummary {
  sheets: number;
  byStatus: Record<string, number>;
  duplicateUploads: number;
  batches: Record<string, number>;
}

export async function scanSummary(sys: System, examId: string): Promise<ScanSummary> {
  return expectStatus(await sys.api<ScanSummary>('GET', `/api/scan/admin/exams/${examId}/scan/summary`, { token: await sys.admin() }), 200);
}

export const sheetIdOf = (r: RosterRow) => `${r.centreId}-${r.shift}-${r.seatNo}`;

/**
 * What each candidate marks: a seeded "ability" decides how often they agree with the true
 * answers; otherwise a random option or a blank. Returned per roll number.
 */
export function candidateMarks(random: () => number, truth: string, rolls: readonly string[]): Map<string, Option[][]> {
  const out = new Map<string, Option[][]>();
  for (const roll of rolls) {
    const ability = 0.3 + random() * 0.6;
    out.set(
      roll,
      [...truth].map((t) => {
        const u = random();
        if (u < 0.06) return [];
        if (u < 0.06 + ability) return [t as Option];
        return [OPTIONS[Math.floor(random() * 4)]!];
      }),
    );
  }
  return out;
}

export function randomKey(random: () => number): string {
  return Array.from({ length: QUESTIONS }, () => OPTIONS[Math.floor(random() * 4)]!).join('');
}

// ------------------------------------------------------------------ marks and results

export async function uploadAllSheets(sys: System, examId: string, roster: readonly RosterRow[], marks: Map<string, Option[][]>): Promise<void> {
  const districts = [...new Set(roster.map((r) => r.district))].sort();
  let next = 0;
  const hubWorker = async () => {
    while (next < districts.length) {
      const d = districts[next++]!;
      const client = new HubClient({ baseUrl: sys.gateway, token: await hubToken(sys, Number(d.slice(1))) });
      const sheets = roster
        .filter((r) => r.district === d)
        .map((r) => prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)! }));
      const batchId = `H${d.slice(1)}-${examId}`;
      await client.upload(examId, batchId, sheets);
      const done = await client.complete(examId, batchId);
      invariant(done.status === 200, `hub for ${d}: batch incomplete`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, hubWorker));
}

export async function closeShifts(sys: System, examId: string, shifts: number[] = [1, 2, 3]): Promise<void> {
  const token = await sys.admin();
  for (const s of shifts) expectStatus(await sys.api('POST', `/api/scan/admin/exams/${examId}/shifts/${s}/close`, { token }), 200);
}

export async function publishKey(sys: System, examId: string, shift: number, stage: 'PROVISIONAL' | 'FINAL', answers: string, reason: string, dropped: number[] = []) {
  return expectStatus(
    await sys.api<{ runId: string; version: number; sheets: number }>('POST', `/api/evaluation/admin/exams/${examId}/keys`, {
      token: await sys.admin(),
      body: { shift, stage, answers, dropped, reason },
    }),
    201,
  );
}

export interface EvaluationSummary {
  totalResponses: number;
  normalisation: { versionNo: number; allFinal: boolean; runIds: string[] } | null;
}

export async function evaluationSummary(sys: System, examId: string): Promise<EvaluationSummary> {
  return expectStatus(await sys.api<EvaluationSummary>('GET', `/api/evaluation/admin/exams/${examId}/evaluation/summary`, { token: await sys.admin() }), 200);
}

export interface MarkedExam {
  apps: BulkApplication[];
  eligible: number;
  roster: RosterRow[];
  truth: Record<number, string>;
  marks: Map<string, Option[][]>;
}

/**
 * The whole pipeline up to final marks: allocation, attendance, every sheet uploaded by
 * the district hubs, shifts closed, FINAL keys for all three shifts, normalisation done.
 */
export async function examWithFinalMarks(
  sys: System,
  examId: string,
  random: () => number,
  n: number,
  opts: { closeShifts?: boolean; extraEligible?: number; afterAllocation?: (eligible: number) => Promise<void>; stage?: 'PROVISIONAL' | 'FINAL' } = {},
): Promise<MarkedExam> {
  const { apps, eligible } = await allocatedExam(sys, examId, random, n, { extraEligible: opts.extraEligible });
  await opts.afterAllocation?.(eligible);
  const roster = await scanRoster(sys, examId, eligible);
  await markAttendance(sys, examId, roster);
  const truth: Record<number, string> = { 1: randomKey(random), 2: randomKey(random), 3: randomKey(random) };
  const marks = new Map<string, Option[][]>();
  for (const s of [1, 2, 3]) {
    for (const [roll, m] of candidateMarks(random, truth[s]!, roster.filter((r) => r.shift === s).map((r) => r.rollNumber))) marks.set(roll, m);
  }
  await uploadAllSheets(sys, examId, roster, marks);
  await waitFor('every sheet accepted', async () => (await scanSummary(sys, examId)).byStatus.ACCEPTED === eligible, { timeoutMs: 600_000, intervalMs: 1_000 });
  if (opts.closeShifts !== false) await closeShifts(sys, examId);
  await waitFor('evaluation has every accepted sheet', async () => (await evaluationSummary(sys, examId)).totalResponses === eligible, { timeoutMs: 300_000, intervalMs: 1_000 });
  const stage = opts.stage ?? 'FINAL';
  for (const s of [1, 2, 3]) await publishKey(sys, examId, s, stage, truth[s]!, stage === 'FINAL' ? 'Final key' : 'Provisional key');
  await waitFor(`${stage.toLowerCase()} normalisation`, async () => {
    const n = (await evaluationSummary(sys, examId)).normalisation;
    return stage === 'FINAL' ? n?.allFinal : n?.runIds.length === 3;
  }, { timeoutMs: 300_000, intervalMs: 1_000 });
  return { apps, eligible, roster, truth, marks };
}
