// k6 load test: result lookups on result day (scaled down).
//
//   docker compose --profile load run --rm load
//
// Ramps the arrival rate of POST /api/lookup/results/:exam (roll number + date of birth)
// through the gateway, the way result-day traffic arrives, and reports latency and errors
// per stage so you can see where it starts to struggle. 99% of requests are valid lookups,
// 1% use a wrong date of birth (they must get 404 and reveal nothing).
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const data = JSON.parse(open(__ENV.PAIRS_FILE || '/load/pairs.json'));
const BASE = __ENV.BASE_URL || 'http://gateway:8080';
const PEAK = Number(__ENV.PEAK_RPS || 1500);
const STEP = Number(__ENV.STEP_SECONDS || 20);

const serverErrors = new Counter('server_errors');
const lookupMs = new Trend('lookup_ms', true);

export const options = {
  discardResponseBodies: false,
  scenarios: {
    result_day: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 2000,
      stages: [
        { target: Math.round(PEAK * 0.1), duration: `${STEP}s` },
        { target: Math.round(PEAK * 0.25), duration: `${STEP}s` },
        { target: Math.round(PEAK * 0.5), duration: `${STEP}s` },
        { target: Math.round(PEAK * 0.75), duration: `${STEP}s` },
        { target: PEAK, duration: `${STEP}s` },
        { target: PEAK, duration: `${STEP}s` },
      ],
    },
  },
  thresholds: {
    'http_req_failed{expected_response:true}': ['rate<0.01'],
    server_errors: ['count<1'],
    lookup_ms: ['p(95)<500'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const [roll, dob] = data.pairs[Math.floor(Math.random() * data.pairs.length)];
  const wrong = Math.random() < 0.01;
  const res = http.post(`${BASE}/api/lookup/results/${data.examId}`, JSON.stringify({ rollNumber: roll, dob: wrong ? '1901-01-01' : dob }), {
    headers: { 'content-type': 'application/json' },
    tags: { kind: wrong ? 'wrong_dob' : 'lookup' },
    responseCallback: http.expectedStatuses(200, 404, 429),
  });
  lookupMs.add(res.timings.duration);
  if (res.status >= 500 || res.status === 0) serverErrors.add(1);
  if (wrong) check(res, { 'wrong DOB reveals nothing': (r) => r.status === 404 || r.status === 429 });
  else check(res, { 'result returned': (r) => r.status === 200 && r.json('status') === 'PUBLISHED' });
}

export function handleSummary(summary) {
  return {
    '/load/summary.json': JSON.stringify(summary, null, 2),
    stdout: textSummary(summary),
  };
}

function textSummary(s) {
  const m = s.metrics;
  const t = m.lookup_ms?.values ?? {};
  const lines = [
    `requests: ${m.http_reqs?.values.count} (${(m.http_reqs?.values.rate ?? 0).toFixed(0)}/s average)`,
    `lookup latency ms: p50 ${t['p(50)']?.toFixed(1)}  p95 ${t['p(95)']?.toFixed(1)}  p99 ${t['p(99)']?.toFixed(1)}  max ${t.max?.toFixed(1)}`,
    `unexpected failures: ${((m['http_req_failed{expected_response:true}']?.values.rate ?? m.http_req_failed?.values.rate ?? 0) * 100).toFixed(2)}%  server errors: ${m.server_errors?.values.count ?? 0}`,
    `dropped iterations (load generator could not keep up): ${m.dropped_iterations?.values.count ?? 0}`,
    `checks passed: ${((m.checks?.values.rate ?? 0) * 100).toFixed(2)}%`,
  ];
  return `\n${lines.join('\n')}\n`;
}
