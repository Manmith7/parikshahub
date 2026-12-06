# ParikshaHub: operations

This document covers:
1. how the platform is deployed;
2. how it handles the two peaks, admit-card release and result day: what scales, what breaks first, how queues drain, and how marks and money stay correct;
3. monitoring and alerts;
4. a rough monthly cost.

All numbers come from runs of this repository, unless they are marked as an estimate.

**Measurement setup.** Unless stated otherwise, measurements are from one laptop (Apple silicon, 10 cores, 16 GB memory, Docker Desktop). Every service, worker, simulator, data store and the load generator share that one machine, so these are floor numbers, not ceilings.

---

## 1. Deployed setup

### 1.1 What runs

The whole platform is one `docker compose` project (see the README for one-command setup). It builds one application image and runs about 30 containers.

| Kind | Containers |
|---|---|
| Data stores | `postgres` (one database and one role per service, plus a read-only `ph_checker` role), `rabbitmq` (quorum queues, management UI on 15672), `redis` (AOF every second), `s3` (SeaweedFS, S3 API) |
| HTTP services | `gateway` (public edge on 8080, serves the web app), `application`, `payment`, `allocation`, `admitcard`, `scan`, `evaluation`, `results`, `notification`, `lookup` ×2 |
| Workers (same image, `ROLE=worker`) | `allocation-worker`, `admitcard-worker` ×2, `scan-worker` ×2, `scoring-worker` ×2, `notification-worker` ×2, `payment-worker` |
| Simulators | `sim-gateway` (payments), `sim-sms`, `sim-whatsapp`. The scanning-hub simulator is a client library and CLI used by the runner and the hub page. |
| One-shot | `seed` (demo exam `demo-2026`). Profiles: `tests`, `runner`, `load-prepare` + `load` (k6). |

### 1.2 Public deployment

**Not deployed, by agreement.** The hiring team confirmed that this take-home needs no public deployment or live link: it is run locally from a fresh clone with one command (see the README). Everything in this document was measured on that local `docker compose` stack.

For reference, deploying the same stack to one VM takes these steps:
1. **Host.** 4+ vCPU and 16 GB, with Docker installed.
2. **Code.** `git clone`, then `cp .env.example .env` and set:
   - every password and secret;
   - `PUBLIC_BASE_URL` (the address QR codes point to);
   - `S3_PUBLIC_ENDPOINT` (the address in presigned download URLs);
   - `PAYMENT_GATEWAY_PUBLIC_URL`.
3. **Start.** `docker compose up -d --build`.
4. **TLS.** Put a TLS reverse proxy (for example Caddy) in front of port 8080, plus 8333 (object-store downloads) and 8090 (the simulated checkout page).
5. **Firewall.** Close every other port.

The seed creates the demo data and a login for each role on first start.

### 1.3 Configuration and secrets

- Every setting is an environment variable, validated by zod at boot (`packages/common/src/config.ts`).
- Compose carries local-development defaults only. A deployment sets its own values in `.env`; see `.env.example`.
- No secret is committed: JWT signing keys are generated on first boot and kept in the gateway's database.
- The test-only switches stay on in the demo environment so reviewers can run scenarios against it:
  - `ALLOW_CLOCK_CONTROL` (move an exam's clock);
  - `ALLOW_FAULTS` (simulator faults, worker crash switches, test candidate tokens).

  A real exam environment sets both to `false`.

### 1.4 Production shape (not built; what I would deploy for a real 9-lakh cycle)

| Piece | Production choice | Why |
|---|---|---|
| Services and workers | Containers on a managed orchestrator (ECS or Kubernetes), same image, scaled by role | Workers scale on queue depth; HTTP services on CPU and p95. |
| PostgreSQL | Managed, primary plus a synchronous standby (Multi-AZ), PITR backups | The source of truth for money and marks. Databases stay separate per service; the busy ones (scan, evaluation, admitcard) can move to their own servers without code changes. |
| RabbitMQ | 3-node cluster, quorum queues | A queue survives the loss of one node without losing acknowledged messages. |
| Redis | Primary plus replica, AOF. `lookup` reads can go to replicas. | Read models can be rebuilt from history, so losing Redis costs time, not data. |
| Object storage | S3 (or any S3-compatible store), versioning on, lifecycle to infrequent access after the cycle | Sheet images and admit cards are evidence. |
| Edge | Load balancer with TLS. A CDN in front of the web app's static files. | The gateway stays stateless. |

---

## 2. Admit-card release (9 lakh cards)

### 2.1 How it works

- **Release.** `POST /api/admitcard/admin/exams/:examId/admitcards/release` writes a release run and one PENDING card per seated candidate. It queues **bulk jobs of 200 cards** on `admitcard.generate.bulk` (prefetch 1 per worker), all in one transaction.
- **Workers.** Each worker renders a PDF (pdfkit, photo from S3, QR code), PUTs it to a **deterministic key** (`admit-cards/{exam}/{candidate}/v{n}.pdf`), and marks the card READY with a version check.
  - A worker killed between the PUT and the update leaves a PENDING card. The job is redelivered, overwrites the same object and marks it READY. No gaps, no duplicates (scenario 4).
- **Urgent queue.** Single-card changes (photo update, centre cancellation) go to `admitcard.generate.urgent`, which every worker also consumes. So a reissue never waits behind the bulk run (scenario 5: ready within 10 s while the bulk run is going).
- **Candidates.** Candidates have two endpoints:
  - `GET /api/lookup/exams/:examId/admitcard` reads the card status from the Redis read model, so it survives `admitcard` being down.
  - `GET /api/admitcard/exams/:examId/admitcard` adds the **queue position** and an **ETA** computed from observed throughput.

  Once a card is READY, `…/admitcard/download` returns a short-lived presigned URL.

### 2.2 Measured

From the latest scenario runs (seed 42):

| Measure | Value |
|---|---|
| Release of 8,849 cards, 2 `admitcard-worker` replicas, one crashed halfway | all READY in **59 s ≈ 150 cards/s**; no gaps, no duplicates |
| Urgent reissue during a bulk run (scenario 5) | the changed card was READY in **291 ms**, with 4,473 bulk cards still pending |
| Centre cancellation (scenario 3): 900 candidates moved | 900 replacement cards READY **11.7 s** after the cancel call; old QR codes say REPLACED at once |

### 2.3 Scaling to 9 lakh

| Lever | Effect |
|---|---|
| `docker compose up -d --scale admitcard-worker=N` | Throughput grows about linearly with workers until Postgres or S3 is the limit. Rendering is CPU-bound and independent per card. |
| Chunk size (200) and prefetch 1 | A dead worker loses at most one chunk of work, which is redone, not lost. |
| Urgent queue | Reissues stay at seconds whatever the backlog. |

**Rough arithmetic for 9 lakh** (an estimate from the measured rate, assuming linear scaling):
- At the measured 150 cards/s, 9 lakh cards take about **100 minutes**. That is acceptable for a release announced a day ahead.
- Releasing within 30 minutes needs about 500 cards/s: roughly 7 workers at the measured ~75 cards/s each, on hardware that isn't shared with the rest of the platform.

**What breaks first, in order:**
1. **Worker CPU** (PDF rendering). Fix: add workers.
2. **Postgres write rate** on `cards`: two row updates per card, plus outbox rows. Fix: larger batches per transaction, a bigger instance, or admitcard's database on its own server.
3. **S3 PUT rate.** Not a concern on real S3; it is on a single-node local store.

**Download spike.** Downloads go straight to object storage through presigned URLs, never through our services. Status checks can be served entirely from the `lookup` Redis read model, which `admitcard.status_changed` events keep current.

---

## 3. Result day

### 3.1 The publication minute

- The revision is staged before the announced minute:
  1. the publication gate passes;
  2. ranks are computed;
  3. one result document per candidate is written to Redis by `lookup`.
- `lookup` serves a result only when `publishAt ≤ clock.now(exam)`. At the minute itself nothing has to run, so every candidate sees the result at the same moment (scenario 12: nobody at T−1 s, everyone at T).
- **What `lookup` depends on:** Redis only. It doesn't use `results`, `evaluation`, the scoring workers or Postgres. It keeps answering with all of them stopped.

### 3.2 Lookup load test (k6)

`docker compose --profile load run --rm load`, with `PEAK_RPS` and `STEP_SECONDS` to change the shape.
- The load ramps the arrival rate in six steps up to the peak.
- 99% of requests are valid roll + date-of-birth lookups for the demo exam's candidates.
- 1% use a wrong date of birth and must get a 404 that reveals nothing.
- Requests go through the gateway, as real traffic would.

| Run | Requests/s (avg over run) | p50 | p95 | p99 | max | errors |
|---|---|---|---|---|---|---|
| Peak 1,500/s | 779 | 0.6 ms | 15.0 ms | 52.6 ms | 267 ms | 0 (93,500 requests, 0 dropped) |
| Peak 3,000/s, 2 lookup replicas | 1,538 | 0.5 ms | 12.1 ms | 88.1 ms | 351 ms | 0 |
| Target 5,000/s, 2 lookup replicas | 2,052 (k6 dropped 47,442 planned requests: it could not keep up) | 4.0 ms | 200 ms | 381 ms | 1,147 ms | 0 (246,313 requests) |
| Peak 1,500/s with `evaluation`, `scoring-worker` and `results` stopped | 775 | 0.6 ms | 12.5 ms | 77.9 ms | 496 ms | 0 (92,954 requests, 100% checks passed) |

The averages are over the whole ramp, including the low early steps. At the 5,000/s target, k6 and the platform share the laptop's 10 cores, and latency rises with CPU contention; no request failed. The row with services stopped shows result lookups do not depend on the scoring or results services: they are served from the Redis read model through the gateway.

At 3,000/s the CPU use was:

| Container | CPU |
|---|---|
| each `lookup` replica | ≤ 25% of one core |
| `gateway` | ≈ 32% |
| Redis | < 10% |
| k6 | ≈ 46% |

**What breaks first.**
- **On this laptop:** the load generator itself. Asked for 5,000/s, k6 averaged about 2,050/s over the ramp and dropped 47,442 planned requests. With k6 and the platform sharing the same 10 cores, latency rose (p95 200 ms), but no request failed.
- **In the platform:** the single `gateway` process. It is the busiest container (it proxies every request). Assuming linear CPU scaling, one gateway process saturates at roughly 4,500 requests/s (an estimate).
- **Fix:** run several gateways behind the load balancer, or route `/api/lookup/*` straight from the load balancer to the `lookup` replicas. Each `lookup` replica would saturate at roughly 6,000 requests/s; Redis is far from its limit.

**Sizing for 20 lakh visitors in the first hour** (estimate):
- Average: 20,00,000 / 3,600 ≈ 560 lookups/s.
- Assume a burst of 10× in the first minutes: about 5,600 lookups/s.
- That needs 2 gateway processes and 2–3 `lookup` replicas at under 50% CPU.
- Provision 4 of each across two zones, so losing a zone is harmless.

**Abuse protection.** A wrong date of birth is throttled per (exam, roll number, client IP), so nobody can brute-force a candidate's date of birth. A valid lookup is not throttled.

### 3.3 Result notifications (9 lakh in 30 minutes)

The SMS vendor takes 100/s, which is 1.8 lakh in 30 minutes at best, so SMS alone cannot meet the window. The notification planner plans channels by capacity (decision C1):

| Step | Number |
|---|---|
| SMS budget | 90/s × 1,800 s × 0.9 ≈ **1,45,800** (90/s leaves headroom under the vendor's 100/s for jitter) |
| Opted in to WhatsApp | WhatsApp first |
| Everyone else | SMS until the budget is used, then WhatsApp: ≈ **7,54,200** on WhatsApp (≈ 420/s) |
| Silently dropped SMS (≈2%) | No receipt by the SMS deadline → sent on WhatsApp |
| Not reached on either channel | Marked UNREACHED; a `CANDIDATES_UNREACHED` alert goes to the helpdesk list |

**How the guarantee is enforced:**
- A delivery row per (notification, channel) is unique, so a duplicate on one channel is impossible.
- The SMS rate is enforced by Redis: sends get evenly spaced global slots, so adding workers never exceeds 90/s.
- A vendor timeout is never re-sent on the same channel.

**Measured** (scenario 13, scaled to 4,422 candidates):

| Measure | Value |
|---|---|
| All candidates notified | in 71 s |
| Peak SMS rate | 91/s |
| Vendor throttled | 0 |
| Silently dropped SMS | 33, all caught and delivered on WhatsApp |
| Same notification twice on one channel | 0 |

**What breaks first.** Vendor capacity, by design. The queues absorb the backlog: deliveries wait in RabbitMQ and the database, and they are sent when a token is free. Workers only need to keep WhatsApp at about 420/s. That is 8 concurrent requests per worker and about 50 ms per call, so 2 workers are enough. Add more with `--scale notification-worker=N`.

---

## 4. How marks and money stay correct

**Marks:**
- A sheet is scored at most once per run (primary key `(run, sheet)`).
- A run uses one immutable key version.
- Normalisation records the runs it used and a checksum of its marks file.
- Publication requires every shift's final-key run to be complete and its shift closed (attendance, reviews and corrupt sheets resolved).
- Re-scoring is a new run; the old run is SUPERSEDED, never edited.
- A crashed scoring worker leaves its chunk unacknowledged, so it is redone with identical results (scenario 11).

**Money:**
- One live order per (candidate, purpose, ref).
- One `FEE_CHARGE` per candidate, one `OBJECTION_CHARGE` and at most one `OBJECTION_REFUND` per objection (partial unique indexes).
- Callbacks and status reconciliation go through the same capture function, under a row lock.
- An order is replaced only after the gateway confirms its cancellation.
- A refund carries its own id as the idempotency key on every retry.
- A capture that should not have happened is recorded as `DUPLICATE_CHARGE` and raises a critical alert.

**Messages:**
- Every state change and its events are committed together (outbox). Every consumer applies an event once (inbox).
- A message that keeps failing goes to a dead-letter queue with an alert; it is not dropped.
- A message is acknowledged only after its transaction commits.

**Audits.** The invariant checker (`tools/runner/src/checker.ts`) reads every service's database with a read-only role and compares it with the simulators' own records. In production the same queries become nightly audit jobs, comparing against the gateway's settlement report and the vendors' delivery reports instead of simulators.

**Queue drain after an outage.** The worked example is the scoring workers dying in the middle of a run:
1. The chunk jobs stay in `scoring.chunk` (quorum queue, on disk).
2. Unacknowledged ones go back to ready.
3. Restarted or added workers drain them at prefetch speed.
4. The last chunk completes the run, which starts normalisation through events.

Nothing waits on a person, and nothing is lost. The same holds for every queue. Messages whose retries are exhausted are in `<queue>.dlq`, listed on the Ops page.

---

## 5. Monitoring and alerts

**What exists:**
- **Ops alerts as events.** Any service can emit `ops.alert {severity, source, code, message, details}`. The notification service stores them, and the Ops page lists open alerts with an acknowledge button. Alerts raised today:

  | Code | Raised when |
  |---|---|
  | `FEE_DOUBLE_CAPTURE` | money captured where it should not have been |
  | `SHEET_CORRUPT` | a sheet image can't be read |
  | `NO_SEAT_FOR_LATE_CANDIDATE` | a candidate who became eligible after the commit has no seat |
  | `CANDIDATES_UNREACHED` | notifications failed on both channels |
  | `MESSAGE_DEAD_LETTERED` | a message went to a dead-letter queue |

- **Queues.** `GET /api/admin/queues` (and the Ops page) shows, for each queue, ready and unacknowledged messages and consumers. The DLQs are included. The RabbitMQ management UI is on port 15672.
- **Tracing.** `GET /api/admin/trace/:traceId` merges what every service did for one trace: requests, outbox events, inbox handling and jobs. The gateway accepts a W3C `traceparent` or `x-trace-id` header, or creates an id. It returns the id as `x-trace-id`, and the id appears in every log line.
- **Logs.** Structured JSON (pino) with `service`, `role`, `traceId` and `examId` on every line.
- **Health.** Every service has `/healthz` (the process is up) and `/readyz` (its dependencies are reachable). The compose health checks use them.

**What production adds** (thresholds as a starting point):

| Signal | Alert when |
|---|---|
| DLQ depth, any queue | > 0 (page during exam windows) |
| Queue age (oldest ready message), urgent queues | > 30 s |
| `admitcard.generate.bulk` drain ETA | beyond the announced release time |
| Lookup p95 / error rate | > 100 ms / > 0.5% for 5 min |
| SMS throttled by vendor (429) | > 1% of sends |
| Deliveries UNKNOWN or EXPIRED | > 3% of a run |
| Payment orders UNKNOWN older than 30 min | > 0 |
| `DUPLICATE_CHARGE`, `NO_SEAT_*`, invariant audit failure | any (critical) |
| Postgres replication lag, disk, connections | the usual |

The logs and metrics would go to a managed stack (for example CloudWatch, or Grafana with Loki and Prometheus). RabbitMQ and Redis exporters already exist.

---

## 6. Rough monthly cost

**These are estimates, not quotes.**
- Prices are AWS Mumbai (ap-south-1) on-demand list prices as I know them, in US$.
- Sizing assumes one exam cycle of about 9 lakh candidates, with a steady month plus two peak days (admit-card release and result day).
- Vendor message prices are typical Indian rates and vary by contract.

| Item | Size | Per month |
|---|---|---|
| Application containers | 4 × 4 vCPU / 16 GB baseline; doubled for two peak days | ≈ $600 |
| PostgreSQL (managed, Multi-AZ) | 4 vCPU / 16 GB, 500 GB storage, backups | ≈ $700 |
| RabbitMQ (managed, 3-node cluster) | 3 × 2 vCPU / 8 GB | ≈ $650 |
| Redis (managed, primary + replica) | 2 × 2 vCPU / 13 GB | ≈ $250 |
| Object storage | ≈ 300 GB (sheets ~150 KB × 9 lakh, cards, photos), requests, egress for card downloads | ≈ $40 |
| Load balancer, NAT, logs and metrics | | ≈ $250 |
| **Infrastructure total** | | **≈ $2,500 / month** |
| SMS on result day | ≈ 1.46 lakh × ~₹0.20 | ≈ ₹29,000 (≈ $350) per result day |
| WhatsApp on result day | ≈ 7.5 lakh utility messages × ~₹0.15 | ≈ ₹1,13,000 (≈ $1,360) per result day |
| Admit-card reissue notices | a few thousand, mostly SMS | negligible |

**What drives cost.** Messaging on result day costs more than half a month of infrastructure. The lever is the notification policy. It is data (`firstChannel` in `services/notification/src/delivery.ts`), and it is the trade-off in decision C1: relax the 30-minute target and more messages fit in the SMS budget, which is cheaper.

Outside the exam peaks:
- Workers scale to zero or one.
- The read models can drop to one replica.
- Infrastructure falls to roughly half of the total above.
