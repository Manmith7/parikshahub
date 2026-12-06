import { closeChecker } from './checker.ts';
import { env } from './env.ts';
import { pngImage } from './fixtures.ts';
import { expectStatus } from './http.ts';
import { cardProgress, examWithFinalMarks, releaseCards, waitSeatHolders } from './setup.ts';
import { System } from './system.ts';
import { rng, waitFor } from './util.ts';

/**
 * Demo data: runs the golden path for exam `demo-2026` against the live platform, so a fresh
 * `docker compose up` ends with something to look at. Idempotent: does nothing if the demo
 * exam already has a result.
 *
 *   candidate@parikshahub.test applies, uploads a photo and pays through the gateway
 *   simulator; ~1,800 more applicants are imported; seats are allocated, admit cards
 *   generated, every hub uploads its sheets, final keys are published, results are
 *   normalised, staged and published.
 */
const EXAM = process.env.DEMO_EXAM_ID ?? 'demo-2026';
const N = Number(process.env.DEMO_APPLICANTS ?? 1_800);
const DEMO_EMAIL = 'candidate@parikshahub.test';
const DEMO_DOB = '2000-01-15';

const sys = new System();
const log = (msg: string, data?: unknown) => console.log(`[seed] ${msg}${data ? ` ${JSON.stringify(data)}` : ''}`);

async function main(): Promise<void> {
  await waitFor('gateway is up', async () => (await sys.api('GET', '/healthz').catch(() => ({ status: 0 }))).status === 200, { timeoutMs: 300_000, intervalMs: 2_000 });
  const admin = await sys.admin();
  const existing = await sys.api<{ revisions: unknown[] }>('GET', `/api/lookup/admin/results/${EXAM}`, { token: admin });
  if (existing.status === 200 && existing.body.revisions.length > 0) {
    log(`exam ${EXAM} already has results; nothing to do`);
    return;
  }

  // The demo candidate: a real account that goes through every step itself.
  let token: string;
  const signup = await sys.api<{ token: string }>('POST', '/api/auth/signup', { body: { email: DEMO_EMAIL, password: env.demoPassword, name: 'Demo Candidate' } });
  if (signup.status === 201) token = signup.body.token;
  else token = expectStatus(await sys.api<{ token: string }>('POST', '/api/auth/login', { body: { email: DEMO_EMAIL, password: env.demoPassword } }), 200).token;
  const apply = await sys.api('POST', `/api/application/exams/${EXAM}/application`, {
    token,
    body: {
      name: 'Demo Candidate',
      dob: DEMO_DOB,
      phone: '+919000000001',
      whatsappOptIn: true,
      districtPrefs: ['D01', 'D02', 'D03'],
      accessibility: { groundFloor: false, scribe: false },
      deptPrefs: ['DEPT01', 'DEPT02', 'DEPT03'],
      feeWaiver: false,
    },
  });
  expectStatus(apply, 201, 409);
  expectStatus(await sys.api('PUT', `/api/application/exams/${EXAM}/application/photo`, { token, raw: { data: pngImage(60, 75, [52, 101, 164]), contentType: 'image/png' } }), 200);
  await waitFor('fee account opened', async () => (await sys.api('GET', `/api/payment/exams/${EXAM}/fee`, { token })).status === 200);
  const fee = await sys.api<{ status: string }>('GET', `/api/payment/exams/${EXAM}/fee`, { token });
  if (fee.body.status !== 'PAID') {
    const order = expectStatus(await sys.api<{ orderId: string }>('POST', `/api/payment/exams/${EXAM}/fee/checkout`, { token }), 200, 202);
    await waitFor('gateway order exists', async () => (await sys.sim('GET', `/orders?receipt=${order.orderId}`)).status === 200);
    await sys.sim('POST', `/orders/by-receipt/${order.orderId}/pay`, { outcome: 'success' });
    await waitFor('fee paid', async () => (await sys.api<{ status: string }>('GET', `/api/payment/exams/${EXAM}/fee`, { token })).body.status === 'PAID');
  }
  log('demo candidate applied, uploaded a photo and paid', { email: DEMO_EMAIL });

  const exam = await examWithFinalMarks(sys, EXAM, rng(2026), N, {
    extraEligible: 1,
    afterAllocation: async (eligible) => {
      await waitSeatHolders(sys, EXAM, eligible);
      await releaseCards(sys, EXAM);
      await waitFor('admit cards generated', async () => (await cardProgress(sys, EXAM)).pending === 0, { timeoutMs: 600_000, intervalMs: 2_000 });
      log('seats allocated and admit cards generated', { candidates: eligible });
    },
  });
  log('sheets scanned and scored against final keys', { candidates: exam.eligible });

  const now = Date.parse((await sys.setClock(EXAM, { advanceMs: 0 })).now);
  const publishAt = new Date(now + 2 * 60_000).toISOString();
  await waitFor('result staged', async () => {
    const r = await sys.api('POST', `/api/results/admin/exams/${EXAM}/results/revisions`, { token: admin, body: { publishAt, reason: 'Final result' } });
    return r.status === 201;
  }, { timeoutMs: 120_000, intervalMs: 2_000 });
  // Move the demo exam's clock to the publish time so the result is visible straight away.
  await sys.setClock(EXAM, { now: publishAt });
  log('result published', { exam: EXAM, publishAt });
  log(`done. Try: candidate ${DEMO_EMAIL} / ${env.demoPassword}, result lookup with date of birth ${DEMO_DOB}`);
}

await main()
  .catch((err) => {
    console.error('[seed] failed:', err);
    process.exitCode = 1;
  })
  .finally(closeChecker);
