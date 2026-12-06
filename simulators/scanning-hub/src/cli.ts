import { OPTIONS, type Option, QUESTIONS } from '@ph/omr';
import { HubClient, prepareSheet } from './hub.ts';

/**
 * Run a scanning hub by hand against the live platform:
 *
 *   node simulators/scanning-hub/src/cli.ts --exam demo-2026 --hub 1 --shift 1 \
 *        [--abort-at 0.5] [--duplicate] [--smudge 0.05] [--corrupt 1] [--seed 7]
 *
 * Logs in as hubNN@parikshahub.test, fetches its district's roster, generates a sheet per
 * candidate and uploads them as one batch, with the faults asked for.
 */
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith('--') ? process.argv[i + 1]! : fallback;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const baseUrl = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const examId = arg('exam');
const hub = String(arg('hub', '1')).padStart(2, '0');
const shift = Number(arg('shift', '1'));
if (!examId) {
  console.error('usage: cli.ts --exam <examId> [--hub 1] [--shift 1] [--abort-at 0.5] [--duplicate] [--smudge 0.05] [--corrupt 1]');
  process.exit(2);
}

let seed = Number(arg('seed', '7')) >>> 0;
const random = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const login = await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: `hub${hub}@parikshahub.test`, password: process.env.DEMO_PASSWORD ?? 'demo-pass-2026' }),
});
if (!login.ok) throw new Error(`hub login failed: HTTP ${login.status}`);
const { token } = (await login.json()) as { token: string };
const client = new HubClient({ baseUrl, token });

const roster = await client.roster(examId, shift);
const smudge = Number(arg('smudge', '0'));
const corrupt = Number(arg('corrupt', '0'));
const sheets = roster.map((r, i) =>
  prepareSheet({
    sheetId: `${r.centreId}-${r.shift}-${r.seatNo}`,
    rollNumber: r.rollNumber,
    centreId: r.centreId,
    shift: r.shift,
    marks: Array.from({ length: QUESTIONS }, () => (random() < 0.08 ? [] : [OPTIONS[Math.floor(random() * 4)]!])) as Option[][],
    smudges: random() < smudge ? [[1 + Math.floor(random() * QUESTIONS), 'C']] : undefined,
    corrupt: i < corrupt,
  }),
);
const batchId = `H${hub}-${examId}-S${shift}`;
console.log(`hub H${hub}: ${sheets.length} sheets for shift ${shift}, batch ${batchId}`);

const abortAt = arg('abort-at');
const first = await client.upload(examId, batchId, sheets, abortAt ? { abortAfter: Number(abortAt), truncateIndex: Math.floor(sheets.length * Number(abortAt)) - 1 } : {});
console.log('upload', first);
if (first.aborted) console.log('connection lost; resuming…');
console.log('resume', await client.resume(examId, batchId, sheets));
if (flag('duplicate')) {
  console.log('same batch again', await client.upload(examId, batchId, sheets));
  console.log('same sheets, new batch id', await client.upload(examId, `${batchId}-again`, sheets));
  await client.complete(examId, `${batchId}-again`);
}
console.log('status', await client.status(examId, batchId));
