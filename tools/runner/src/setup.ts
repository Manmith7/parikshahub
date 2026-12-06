import { DISTRICTS, applicationBody } from './fixtures.ts';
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

/** 15 active centres per district with ~8% slack overall, plus one standby centre per district. */
export function centresFor(n: number) {
  const centresPerDistrict = 15;
  const seatsPerShift = Math.max(2, Math.ceil((n * 1.08) / (DISTRICTS.length * centresPerDistrict * 3)));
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

export async function createCentres(sys: System, examId: string, n: number): Promise<{ centres: number; seats: number }> {
  return expectStatus(
    await sys.api<{ centres: number; seats: number }>('POST', `/api/allocation/admin/exams/${examId}/centres`, {
      token: await sys.admin(),
      body: { centres: centresFor(n) },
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
  opts: { extraEligible?: number } = {},
): Promise<{ apps: BulkApplication[]; eligible: number }> {
  await createCentres(sys, examId, n + (opts.extraEligible ?? 0));
  const apps = makeApplications(random, n);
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
