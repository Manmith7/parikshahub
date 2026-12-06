# ParikshaHub

A recruitment exam platform for one exam cycle of 9 lakh candidates. It covers:
- applications and fees;
- seat allocation;
- admit cards;
- answer-sheet scanning;
- scoring and normalisation;
- answer-key objections and refunds;
- results at the announced minute;
- result-day notifications.

It is built as services that own their data and talk through events and work queues. The invariants the brief cares about (no double charge, no overfilled centre, no lost or double-scored sheet, at most one message per channel, and the rest) are enforced by database constraints. They are checked by a scenario runner that injects the failures.

- **Live URL:** none. The hiring team confirmed no deployment is needed; the submission runs locally with the one command below. (Deployment steps, for reference: [operations.md §1.2](docs/operations.md#12-public-deployment).)
- **Walkthrough video (≤ 3 min):** https://drive.google.com/file/d/1S_7MNg9VTk_Px3nVf-wh9W-hKULPU29P/view?usp=sharing
- **Stack:**
  - React + Vite;
  - Node.js 26 + Express + TypeScript;
  - PostgreSQL 17 + Drizzle;
  - Redis 7;
  - RabbitMQ 4 (quorum queues);
  - SeaweedFS (S3 API);
  - k6.

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Derived requirements, conflicts and decisions, architecture diagram, service and worker boundaries, decision records, **scenario pass table**, known limitations, use of AI |
| [docs/operations.md](docs/operations.md) | Deployment, admit-card release and result day with measured numbers, how marks and money stay correct, monitoring and alerts, monthly cost |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retries, dead letters; how a department verifies a notification |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public HTTP endpoint |
| [PLAN.md](PLAN.md) | The implementation plan written before the build (kept for the record; solution.md is what was built) |

## Run it: one command

You need only a container runtime: Docker Desktop, or Docker Engine with the compose plugin. Give it 8 GB of memory or more.

```bash
git clone <this repository> parikshahub && cd parikshahub
docker compose up -d --build
```

That one command:
1. builds one image;
2. starts every service, worker, data store, the broker, the object store and the simulators;
3. runs the one-shot `seed` service, which takes the demo exam `demo-2026` through the whole golden path: about 1,800 applicants, the demo candidate's own application, payment, seats, admit cards, sheets uploaded by the hubs, final keys, normalisation, and a published result.

The first build takes a few minutes, and the seed about 3 more. Follow the seed with `docker compose logs -f seed`.

| Open | Address |
|---|---|
| Web app (every role) | http://localhost:8080 |
| RabbitMQ management (watch queues drain) | http://localhost:15672 (user `ph`, password `ph-dev`) |
| Payment gateway simulator (hosted checkout page) | http://localhost:8090 |

Every default in `docker-compose.yml` is for local development. To change any of them, copy `.env.example` to `.env`. No secret is committed: JWT signing keys are generated on first boot.

### Demo logins

Every account's password is `demo-pass-2026`. The login page also has one-click buttons for each role.

| Role | Email | What to look at |
|---|---|---|
| Candidate | `candidate@parikshahub.test` | Application, fee, seat, admit card (with QR), own result |
| Admin (controller of examinations) | `admin@parikshahub.test` | Allocation, card release, shift closure, scoring, publication gate, notifications, fee ledger |
| Ops (as admin) | `admin@parikshahub.test` → Ops | Exam clock, read model, alerts, trace view, queue depths |
| Finance | `finance@parikshahub.test` | Ledger, a candidate's orders and gateway events |
| Subject expert | `expert@parikshahub.test` | Publish key versions, scoring runs |
| Sheet reviewer | `reviewer@parikshahub.test` | Claim and resolve unreadable sheets |
| Helpdesk | `helpdesk@parikshahub.test` | Look up by roll number: fee, seat, card versions, notifications, "why did my marks change" |
| Centre superintendent | `centre@parikshahub.test` | Attendance for centre D01-C01 |
| Scanning hub | `hub01@parikshahub.test` … `hub30@parikshahub.test` | Batch status, roster |

The public result lookup is at `/results`. The demo candidate's roll number is shown on their page, and their date of birth is `2000-01-15`. Admit-card QR codes open `/verify/<token>`.

## Tests, scenario runner, load test

All of these run in containers against the running stack, with nothing installed on the host.

**Scenario runner.** It runs a scenario end to end on a fresh exam, injects the faults, then checks every invariant. Runs are repeatable from a seed.

```bash
docker compose --profile tools run --rm runner list                    # the scenarios
docker compose --profile tools run --rm runner scenario 9 --seed 42    # one
docker compose --profile tools run --rm runner scenario all --seed 42  # all of them (~30 min)
SCENARIO_SCALE=0.002 docker compose --profile tools run --rm runner scenario 4   # smaller exam
```

The default scale is 1% of 9 lakh (9,000 applicants). Each result prints the exam id, the seed, and every invariant with its evidence.

**Test suite** (vitest):

```bash
docker compose --profile test run --rm tests pnpm vitest run --project unit   # pure logic, seconds
docker compose --profile test run --rm tests                                  # unit + every scenario + random-sequence tests
docker compose --profile test run --rm -e PROPERTY_RUNS=20 tests pnpm vitest run tools/runner/test/invariants234.property.e2e.test.ts
```

The random-sequence tests use fast-check against the live system:
- `invariant1.property.e2e.test.ts`: checkouts, payments, callbacks, faults and clock jumps in random order.
- `invariants234.property.e2e.test.ts`: applications, allocation runs, cancellations, late applicants, uploads (repeated, concurrent, broken off) and attendance in random order.

Invariants are checked after every action.

**Load test.** k6 on result lookups, through the gateway, ramping in steps:

```bash
docker compose --profile load run --rm load                               # peak 1,500 lookups/s
PEAK_RPS=3000 STEP_SECONDS=30 docker compose --profile load run --rm load   # find where it struggles
```

Measured on one laptop (10 cores, 16 GB, Docker Desktop), through the gateway, every run with 0 errors:

| Run | Requests | Avg/s over the ramp | p95 | p99 |
|---|---|---|---|---|
| Peak 1,500/s | 93,500 | 779 | 15.0 ms | 52.6 ms |
| Peak 3,000/s, 2 lookup replicas | — | 1,538 | 12.1 ms | 88.1 ms |
| Target 5,000/s, 2 lookup replicas (k6 could not keep up) | 246,313 | 2,052 | 200 ms | 381 ms |
| Peak 1,500/s with `evaluation`, `scoring-worker`, `results` stopped | 92,954 | 775 | 12.5 ms | 77.9 ms |

The full table, CPU use, what breaks first and the sizing for 20 lakh visitors in the first hour are in [docs/operations.md](docs/operations.md#3-result-day).

## Scale, kill, restart

Every worker is the same image with `ROLE=worker`; it scales on its own, and every job is idempotent.

```bash
docker compose up -d --scale scoring-worker=4          # more copies of any worker
docker compose up -d --scale admitcard-worker=3 --scale notification-worker=4
docker compose kill admitcard-worker                   # kill one component; its messages go back to the queue
docker compose restart scan                            # restart any single service
docker compose stop evaluation scoring-worker results  # result lookups keep working (Redis read model)
```

| Worker | Queue(s) |
|---|---|
| `allocation-worker` | `allocation.run` |
| `admitcard-worker` | `admitcard.generate.urgent`, `admitcard.generate.bulk` |
| `scan-worker` | `scan.read` |
| `scoring-worker` | `scoring.chunk` |
| `notification-worker` | `notify.sms`, `notify.whatsapp` |
| `payment-worker` | `payment.refund` |

Simulator faults are switched at run time. The runner does this for each scenario.

| Simulator | Control | Faults |
|---|---|---|
| Payment gateway (`:8090`) | `POST /control` | `createDelayMs`, `callbackCopies`, `holdLastCallback`, `staleStatus`, `refundDelayMs`, `refundLostResponseRate`, `refundErrorRate` |
| SMS and WhatsApp vendors | `POST /control` on `sim-sms` / `sim-whatsapp` | `ratePerSecond`, `dropRate`, `failRate`, `receiptDelayMs`, `slowRate`, `down` |

The scanning-hub simulator uploads generated answer sheets for one district and shift, with faults:

```bash
docker compose --profile tools run --rm --entrypoint node runner simulators/scanning-hub/src/cli.ts \
  --exam demo-2026 --hub 1 --shift 1 --abort-at 0.5 --duplicate --smudge 0.05 --corrupt 1
```

| Option | Effect |
|---|---|
| `--abort-at` | break the upload off partway, then resume it |
| `--duplicate` | upload the batch twice |
| `--smudge` | share of sheets the machine can't read, which go to human review |
| `--corrupt` | number of corrupt images |

Move an exam's clock (admin; enabled by `ALLOW_CLOCK_CONTROL`):

```bash
PUT /api/admin/clock/<examId>  {"advanceMs": 3600000}
```

## Repository layout

```
apps/web                 React + Vite app (every role)
packages/common          platform library: config, logging, trace context, HTTP, DB, outbox, inbox, broker, retries, scheduler, clock, S3
packages/contracts       event schemas and versions, queue topology, service names, roles
packages/omr             answer-sheet image format (render and read bubbles)
services/<name>          one folder per service: src/main.ts, src/db/schema.ts, drizzle/ migrations, domain/ pure logic + unit tests
simulators/              payment gateway, SMS/WhatsApp vendor, scanning hub
tools/runner             scenario runner, invariant checker, seed, e2e and random-sequence tests
tools/load               k6 result-lookup test and its data preparation
infra/                   Postgres init (database and role per service), object-store entrypoint
```
