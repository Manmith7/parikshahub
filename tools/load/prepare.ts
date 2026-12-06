import { writeFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Load-test input: real (roll number, date of birth) pairs for an exam with a published
 * result, read through the read-only checker role. Written as JSON for k6.
 *
 *   node tools/load/prepare.ts [examId] [outFile]
 */
const examId = process.argv[2] ?? process.env.LOAD_EXAM_ID ?? 'demo-2026';
const out = process.argv[3] ?? process.env.LOAD_PAIRS_FILE ?? '/load/pairs.json';
const url = (process.env.PH_CHECKER_URL_TEMPLATE ?? 'postgres://ph_checker:ph-dev-checker@localhost:55432/{db}').replace('{db}', 'results');
const pool = new pg.Pool({ connectionString: url, max: 1 });
const { rows } = await pool.query<{ roll_number: string; dob: string }>(
  `select c.roll_number, c.dob from result_candidates c
     join merit_entries m on m.exam_id = c.exam_id and m.candidate_id = c.candidate_id
    where c.exam_id = $1 and m.rev_no = (select max(rev_no) from revisions where exam_id = $1)`,
  [examId],
);
await pool.end();
if (rows.length === 0) {
  console.error(`no published results for ${examId}; run the seed (or scenario 12) first`);
  process.exit(1);
}
writeFileSync(out, JSON.stringify({ examId, pairs: rows.map((r) => [r.roll_number, r.dob]) }));
console.log(`wrote ${rows.length} lookup pairs for ${examId} to ${out}`);
