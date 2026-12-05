# ParikshaHub: Implementation Plan

> **Window:** Sat 5 Dec 13:45 IST → Sun 6 Dec 23:59 IST. That is about 34 h, including about 5 h of sleep. **Feature freeze: Sun 20:30. Code freeze: Sun 23:30.**
> **Email questions to Algohire before Sat 20:00 IST** (draft in §2).

---

## 0. Strategy on one screen

- **What gets judged, in order:** invariants under failure, then architecture, problem understanding, tests/runner/load, judgement and honesty, code quality. The UI is worth almost nothing. The docs are worth a lot.
- **Build order** follows both the exam pipeline and the grading rubric:
  1. **Minimum:** scenarios 1, 2, 4, 7, 10.
  2. **Strong:** scenarios 3, 5, 9, 11, 12, 13, 16, plus random-sequence tests for invariants 2–4, the read model, the deployment and real ops numbers.
  3. **Outstanding:** scenarios 14, 15, 17, 18, plus tracing.
- **Build the platform library first:** outbox, inbox, queues with retry and dead-letter queues (DLQ), clock and tracing. Every invariant depends on it, and once it exists each service is mostly domain logic.
- **Put correctness in Postgres constraints, not in code paths.** Unique and partial-unique indexes make double charges, overfilled seats, double scoring and duplicate notifications *impossible*, not just unlikely. Postgres is the source of truth; the broker only moves messages.
- **Write each scenario once.** Each scenario is one module, used by both the vitest suite and the scenario runner. "Covered by an automated test" and "runnable on demand" are then the same code.
- **Deploy the walking skeleton on day 1** and redeploy after every phase. Don't leave deployment until the last night.
- **Write the solution document as you go.** §3 and §4 below are its first draft.

---

## 1. Schedule (wall clock, IST)

| Phase | When | Build | Done when |
|---|---|---|---|
| P0 | Sat 13:45–14:45 | Lock decisions, **send questions email**, create the public GitHub repo and the monorepo, provision the VM | Repo pushed, email sent |
| P1 | Sat 14:45–19:00 | **Platform skeleton:** compose with every piece of infra, the `common` and `contracts` packages, 2 stub services and 1 stub worker talking through outbox → RabbitMQ → inbox, retry and DLQ working, runner and vitest skeletons, **deployed to the VM** | A demo event flows A→B; a failing job lands in the DLQ; the public URL serves the stub UI |
| P2 | Sat 19:00–21:30 | `application` + `payment` + payment-gateway simulator | S1 passes; random-sequence test for invariant 1 |
| P3 | Sat 21:30–01:00 | `allocation`: pure allocator, seat rows, worker, commit, cancellation algorithm | S2 passes (9 lakh in memory, DB-backed at scale); random-sequence test for invariants 2 and 3 |
| — | 01:00–06:30 | Sleep | |
| P4 | Sun 06:30–10:00 | `admitcard` + worker + `lookup` (card status and QR) | S4, S5, S6, S3 pass |
| P5 | Sun 10:00–13:00 | `scan` + worker + hub simulator + attendance + review queue | S7, S16, S8 (scan side), S15 pass |
| P6 | Sun 13:00–16:30 | `evaluation`: keys, scoring worker, normalisation, explanations, objections and refunds | S10, S11, S9 pass. **Minimum level complete.** |
| P7 | Sun 16:30–19:30 | `results` + `lookup` results + `notification` + SMS, WhatsApp and department simulators + webhook worker | S12, S13, S14, S18 pass |
| P8 | Sun 19:30–20:30 | S17 (versioning), trace view, load test run and numbers | Numbers in ops doc |
| P9 | Sun 20:30–22:45 | Docs (solution, events, openapi, operations), README, final deploy with demo data | All deliverables in the repo |
| P10 | Sun 22:45–23:45 | Video (≤3 min), check a fresh clone in an empty folder, open every link in an incognito window, **submit** | Form submitted; no push after 23:59 |

**Cut lines.** Decide at these times; don't slip silently.
- **Sat 19:00, skeleton not done:** drop per-service JWT checks (auth at the gateway only) and keep the bare minimum in `common`. Do not start P2 without outbox, inbox and DLQ.
- **Sun 01:00:** if centre cancellation isn't done, move it into P4 together with S3.
- **Sun 13:00, scan behind:** replace bubble-reading of the PNG with a response payload embedded in a PNG text chunk. Drop gap detection for attendance closure.
- **Sun 16:30, minimum not complete:** stop new features. Finish minimum, docs, deploy, video.
- **Sun 19:30:** whatever is left of P7 and P8 gets marked "not done" in the scenario table, with the reason. Docs and deployment are never cut.

**UI:** about 15–20 min per role page, built in the same phase as its API. Plain React and fetch with classless CSS. Nothing more.

**Parallel Claude Code sessions after P1:** once `common` and `contracts` are stable, run side sessions in git worktrees:
- (a) all 5 simulators, which are small independent HTTP servers;
- (b) web UI pages as their APIs land;
- (c) the openapi.yaml and events.md skeletons.

The main thread builds the services. Change `common` and `contracts` only on main, and merge often.

---

## 2. Questions to email (send by Sat 20:00 IST)

Each question states the default being built, so the work doesn't wait on an answer.

1. **Notification target vs SMS capacity.** At 100 SMS/s, 9 lakh SMS take 2.5 h; only about 1.8 lakh fit in 30 min. Is the 30-minute target firm, accepting the WhatsApp cost? *Default:* send by SMS as many as fit in the window and the rest by WhatsApp, with the other channel as fallback for anyone not reached.
2. **Allocation order.** "By district preference, then by application time": does that mean rounds by preference rank (everyone's 1st choice before anyone's 2nd), or each applicant in time order taking their best available district? If all 3 districts are full, can we place the candidate elsewhere? Is the shift ours to choose? *Default:* rounds by preference rank, time order within a round; out-of-preference placement flagged; shifts balanced by us.
3. **Normalisation.** Population or sample standard deviation? Are the "overall" mean and SD taken over the pooled raw marks of every present candidate across all shifts? Rounding half-up or half-even? *Default:* population, pooled, half-up.
4. **Multiple bubbles** marked on one question: wrong (−0.25) or blank? *Default:* wrong.
5. **Upheld objection.** Decided per question or per claim? For example, the objection says B and the experts change the key to C. *Default:* upheld if the claimed answer is accepted in the final key, or if the question is dropped.
6. **Tie-break after date of birth**, if two candidates share it. *Default:* earlier application time.
7. **Selection to posts.** How are the top candidates mapped to the 40 departments: post preferences, reservation categories? *Default:* candidates rank departments when they apply; we allocate in merit order to the first preferred department with vacancies; reservations are out of scope.
8. **Public QR check.** What may an anonymous verifier see? *Default:* validity, roll number, centre, shift and a masked name. No photo and no date of birth.

---

## 3. Derived requirements

### 3.1 Last year's failures → requirement → mechanism

| Failure | Requirement | Mechanism |
|---|---|---|
| Fee charged twice | At most one capture per applicant; callbacks idempotent | One live gateway order per applicant (row lock); monotonic order state machine; `ledger` partial unique on `(exam, applicant) WHERE kind='FEE_CHARGE'` |
| Centres sent more candidates than seats | Capacity cannot be exceeded under concurrency | A `seats` row per physical seat per shift; `seat_assignments.seat_id UNIQUE`; allocation mutations take an advisory lock |
| Admit cards with an old photo | A card always reflects the current inputs; a stale card is visibly invalid | Card stores `photo_version` and `assignment_version` (via `inputs_hash`); any change supersedes the old card at once and regenerates it with priority |
| Revised key applied to 2 of 3 shifts | Publishing must be impossible unless every shift is scored against its FINAL key | Publish gate per shift: a FINAL key exists (even if unchanged), the scoring run used it, and scored count = accepted count |
| Results site down for 3 h | Lookups must not depend on the computing services | Results pre-staged into a Redis read model; stateless `lookup` replicas; load-tested |
| Same SMS 3 times, or never | ≤1 per channel per notification; ≥1 channel reached | `UNIQUE(notification, channel)`; no same-channel retry once the vendor accepted or the outcome is unknown; receipt timeout → other channel |

### 3.2 Derived functional requirements (short)
- **R1** An exam cycle (`examId`) scopes all data. Scenarios run against a fresh exam, so they never disturb demo data and can run against the live deployment.
- **R2** Eligibility for allocation = application complete by the deadline **and** fee cleared (paid or waived).
- **R3** Allocation is a pure function of `(eligible candidates, seats)`. Its output hash is stored and recomputable. The result does not depend on input order.
- **R4** Cancelling a centre is an incremental, deterministic change applied in one transaction. Only the displaced candidates move. If spare capacity (free plus standby seats) can't absorb them, the cancellation is rejected atomically, so nobody is ever seatless.
- **R5** Cards are released at a clock-controlled release time. Before that, the status endpoint says "not released".
- **R6** A sheet is identified by the OMR serial. Image storage is content-addressed (sha256). A batch carries a manifest, and the batch status endpoint lets a hub resume.
- **R7** A sheet is scored only if it is (read OR reviewed) AND the candidate's attendance is PRESENT AND the roll number matches the seat roster. Otherwise it is parked or flagged, and it never blocks other sheets.
- **R8** Normalisation for a shift waits for the whole shift population (all reviews resolved, attendance closed). Scoring of individual sheets never waits.
- **R9** Keys, scoring rules and normalisation methods are versioned, immutable data rows. Marks reference versions.
- **R10** Raw marks are integer quarter-marks (+4 / −1 / 0, dropped = +4). Normalisation uses decimal arithmetic. Rounding is a declared data parameter.
- **R11** Results are revisions (rev 1..n): append-only, each with a reason and a diff. Candidates and departments see the history.
- **R12** Department delivery: signed (HMAC), ordered by per-department sequence number, at-least-once with retries for days, plus a pull feed `?after=seq` for recovery.
- **R13** Time is per-exam and controllable (`clock.now(examId)`). Every deadline, publication minute, retry horizon and receipt timeout reads it.
- **R14** One `traceId` flows through HTTP, events, jobs and logs. A bulk run's jobs share the run's traceId.

---

## 4. Conflicts, open questions and decisions

| # | Tension | Decision |
|---|---|---|
| C1 | IT: SMS 100/s vs 9 lakh notifications in 30 min (needs about 2.5 h) | Plan channels by capacity: SMS takes `rate × (SLA − receipt timeout)`, about 1.2 lakh; WhatsApp takes the rest; the other channel is the fallback. Each notification kind has its own data-driven policy. Scenario 13 uses SMS-primary as written. Cost is quantified in the ops doc. |
| C2 | Chairman: "never wrong" vs "live at the exact minute" | Correctness wins. A minute can only be announced after the revision is **staged, verified and loaded** into `lookup`. If the gate fails after the announcement, publication is held and a notice is shown. Results are never published partially. |
| C3 | "By preference then time" vs "accessibility must be met" vs "fair" | Pass 1 places PwD candidates (scribe first, then ground-floor) on suitable seats; pass 2 places everyone else. Within a pass: rounds by preference rank, application-time order. Non-PwD candidates take non-ground-floor seats first, so accessible seats stay free for reallocation. |
| C4 | "Rerun gives the same result" vs "a centre cancels 3 days before" | A rerun on the same data is identical. A cancellation is a new input (an event), and the change it causes is itself deterministic given (committed allocation, cancellation). A full rerun is never used after commit, so nobody else is disturbed. |
| C5 | "QR anyone can check" vs "nobody sees another's details or photo" | The public check returns validity, version, roll number, centre, shift and a masked name. The full photo and details go only to authenticated centre staff. |
| C6 | "Scoring doesn't wait for manual review" vs normalisation needs everyone | Per-sheet scoring never waits. Shift normalisation, merit and publication wait for that shift's reviews and attendance to close. |
| C7 | Helpdesk: "marks changed between provisional and final" vs invariant 6: no result before the final key | During the objection window, a candidate sees only their own responses and a raw score labelled *provisional*, with no rank and no normalisation. That is not a "result". The final revision includes a per-question explanation of the change. |
| C8 | Gateway callback and status query disagree | SUCCESS from either signed source is final (absorbing). FAILED becomes final only once the status query confirms EXPIRED or CANCELLED. A new order is created only after the old one is confirmed EXPIRED, so a second capture is impossible by construction. Defence in depth: a capture on a non-live order → automatic refund plus alert. |
| C9 | Departments: "know at once even if our server was down" | Push with retries on the exam clock for up to 3 days, plus a pull feed, plus per-department sequence numbers so gaps are detectable. |
| C10 | WhatsApp receipts arrive late vs "no duplicate" | Never resend on the same channel once the vendor accepted the message or the outcome is unknown. Wait the per-channel receipt timeout (SMS 5 min, WA 20 min), then use the other channel. A cross-channel duplicate is allowed. |
| C11 | Late attendance vs "results at the minute" | The publish gate requires every centre/shift attendance to be **closed**, using a final sequence number with gap detection. |
| C12 | Normalisation formula gaps (SD type, rounding, SD = 0) | Population SD, pooled overall stats, decimal half-up rounding to 2 dp. Ranking uses the rounded value, so a candidate can verify their own rank. SD = 0 blocks publication and raises an alert. |
| C13 | Ties beyond the spec | normalised ↓, wrong ↑, DOB ↑, application time ↑, applicationId ↑. This is a total order, so ranks are unique and reproducible. |
| C14 | Selection to posts unspecified | Department preferences taken at application; candidates assigned in merit order to the first department with vacancies. Reservations listed as out of scope. |
| C15 | Not enough seats after a cancellation | Standby centres (a small reserve per district) are seeded. The cancellation is rejected atomically if capacity is short, with an alert saying how many seats are needed. |
| C16 | Photo updates late in the cycle | Allowed until exam start minus 24 h (configurable). Each update supersedes the card and regenerates it urgently. |
| C17 | Objection paid after the window closes | The order time counts: an objection whose order was created before the deadline is valid. |

---

## 5. Architecture

### 5.1 Infrastructure choices (each must survive the question "why is it here?")

| Component | Why |
|---|---|
| **PostgreSQL 16**, one database per service on one server, one role per database | Truth and constraints. A role can connect only to its own database, which *enforces* "no service reads another's database". |
| **Drizzle** + drizzle-kit migrations (run on boot under an advisory lock) | SQL-first; easy raw SQL for `FOR UPDATE SKIP LOCKED`, advisory locks, `ON CONFLICT`, bulk inserts and triggers. Prisma is weaker for bulk and raw SQL. |
| **RabbitMQ 4** (quorum queues) | One broker covers events (topic exchange, fan-out per consumer) and work queues (competing consumers, prefetch back-pressure, DLX, `x-delivery-limit` for crash loops). Separate urgent and bulk queues. The management UI lets reviewers watch queues drain. Kafka is heavier and has no per-message retry or priority; BullMQ is not a pub/sub event broker. |
| **Redis 7** | Read models for `lookup`, the global SMS token bucket, per-exam clock offsets with pub/sub, rate limits. |
| **MinIO** | S3-compatible storage for photos, sheet images, admit-card PDFs and claim-check exports. |
| **React + Vite** | Served as static files by `gateway`, so there is no nginx. |
| **k6** (load profile only) | A standard load tool that runs as a container. |
| **Caddy** (deploy override only) | Automatic TLS on the public VM. |

Libraries: express, zod, drizzle-orm, pg, amqplib, ioredis, @aws-sdk/client-s3 (+ presigner), pino, jose (JWT), decimal.js, pdfkit, qrcode, pngjs, fast-check, vitest, @faker-js/faker (seeded, `en_IN`), dockerode (runner only), tsx.

### 5.2 Services (each owns its own database)

| Service | Owns | Publishes | Consumes | Workers / queues |
|---|---|---|---|---|
| `gateway` | users and roles, login → JWT, routing, traceId, rate limits, static SPA, admin clock/fault controls | — | — | — |
| `application` | applicants, photos, district and department preferences, accessibility, waiver category, contacts | `application.submitted`, `application.photo_updated` | — | — |
| `payment` | fee accounts, orders, gateway events, ledger, refunds | `payment.fee_cleared`, `payment.objection_fee_paid`, `payment.refund_completed`, `ops.alert` | `application.submitted`, `evaluation.objection_created`, `evaluation.objection_decided` | `payment-worker`: reconcile and refunds |
| `allocation` | centres, seats, runs, assignments, cancellations | `allocation.seat_assignment_changed` (v1 and v2), `allocation.run_committed` | `application.*`, `payment.fee_cleared` | `allocation-worker`: `allocation.run` |
| `admitcard` | card versions, release runs, local copies of candidate and seat data | `admitcard.status_changed`, `admitcard.reissued` | `application.*`, `allocation.seat_assignment_changed` | `admitcard-worker`: `admitcard.generate.urgent` / `.bulk` |
| `scan` | hubs, batches, sheets, review tasks, attendance, closures | `scan.sheet_accepted`, `scan.sheet_withdrawn`, `scan.shift_closed`, `ops.alert` | `allocation.seat_assignment_changed` (roster) | `scan-worker`: `scan.read` |
| `evaluation` | keys, objections, sheet responses, scoring runs and chunks, normalisation versions | `evaluation.key_published`, `evaluation.objection_created/decided`, `evaluation.scoring_run_completed`, `evaluation.normalisation_computed` | `scan.*`, `payment.objection_fee_paid`, `application.submitted` | `scoring-worker`: `scoring.chunk`, `scoring.sheet` |
| `results` | merit, selection, revisions, publication process, department feeds, own event log | `results.revision_staged`, `results.revision_published`, `results.selection_letter_changed` | `evaluation.*`, `application.*`, `lookup.revision_loaded` | `webhook-worker`: `results.webhook.deliver` |
| `notification` | notifications, deliveries, receipts, channel plans | `ops.alert` | `results.revision_published`, `admitcard.reissued`, `application.submitted` (contacts) | `notify-sms`, `notify-wa`: `notify.sms` / `notify.whatsapp` |
| `lookup` | Redis read models: result docs, card status, QR and letter validity | `lookup.revision_loaded` | `results.*`, `admitcard.*` | — (N stateless replicas) |

**Simulators** (one image, separate compose services, each with `POST /control` for faults, seeded): `sim-gateway`, `sim-sms`, `sim-whatsapp`, `sim-hub`, `sim-department`.

**Why the boundaries fall here:**
- Each service is one consistency boundary that one team could own.
- Money (`payment`) is isolated so its invariants never share a transaction with anything else.
- `lookup` is separate so result day survives the compute side being down.
- `scan` (physical intake: images, attendance, humans) is split from `evaluation` (pure computation over versioned data).
- `results` owns the public truth (revisions) and the department contract.

### 5.3 Diagram

```mermaid
flowchart LR
  subgraph Edge
    W[React SPA] --> G[gateway]
    HUB[sim-hub] --> G
    PG[sim-gateway] -- callbacks --> G
    SMS[sim-sms] -- DLR --> G
    WA[sim-whatsapp] -- receipts --> G
  end
  G --> APP[application] & PAY[payment] & ALC[allocation] & ADM[admitcard] & SCN[scan] & EVL[evaluation] & RES[results] & NOT[notification] & LK[lookup]
  subgraph Broker[RabbitMQ]
    EX((events topic)) 
    WQ((work queues + retry + DLQ))
  end
  APP & PAY & ALC & ADM & SCN & EVL & RES & LK -- outbox relay --> EX
  EX --> PAY & ALC & ADM & SCN & EVL & RES & NOT & LK
  ADM --> WQ --> AW[admitcard-worker]
  SCN --> WQ --> SW[scan-worker]
  EVL --> WQ --> CW[scoring-worker]
  ALC --> WQ --> LW[allocation-worker]
  NOT --> WQ --> NW[notify-sms / notify-wa] --> SMS & WA
  RES --> WQ --> HW[webhook-worker] --> DEP[sim-department]
  PAY --> PW[payment-worker] --> PG
  AW & SW & CW & EVL & RES --> S3[(MinIO)]
  LK --> R[(Redis read models)]
  APP & PAY & ALC & ADM & SCN & EVL & RES & NOT --> PGDB[(Postgres: DB per service)]
```

---

## 6. Platform foundations (`packages/common`, `packages/contracts`): build in P1

These are shared contracts. Freeze them early; change them only on main.

1. **Config and logger.** zod-validated env. pino JSON logs that always include `traceId`, `service`, `examId`.
2. **Trace context.** `AsyncLocalStorage` holds `{traceId, spanId, causationId}`.
   - The gateway accepts or creates `traceparent`.
   - Outgoing HTTP, outbox rows, envelopes and job headers all carry it.
   - Consumers restore it from the envelope.
3. **HTTP factory.** Express with trace middleware, JWT verification (jose; public key shared through env), role guards, a zod request validator and an error mapper. Every service exposes `/healthz`, `/readyz` and `/internal/trace/:traceId`.
4. **DB.** Drizzle and pg pool, `migrate()` on boot under `pg_advisory_lock`, and a `tx()` helper.
5. **Outbox.**
   - `outbox(id bigserial, event_id uuid unique, exchange, routing_key, type, version, aggregate_id, payload jsonb, headers jsonb, trace_id, created_at, published_at)`.
   - `emit(tx, event)` writes rows inside the business transaction. It handles both events and commands (work jobs), so a state change and its jobs never disagree.
   - The relay is a loop inside each process: `SELECT … WHERE published_at IS NULL ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED` → publish with confirms → mark published. It wakes on `LISTEN/NOTIFY`.
   - A crash between publish and mark means the message is published again, and the inbox deduplicates it.
   - Rows are never deleted: the outbox doubles as the service's event history and replay source.
6. **Inbox.**
   - `inbox(consumer, event_id, type, version, payload jsonb, received_at, PK(consumer, event_id))`.
   - `handle(tx, consumer, envelope, fn)` inserts with `ON CONFLICT DO NOTHING`; a duplicate is skipped. This runs in the **same transaction** as the state change.
   - The stored payload is the service's consumed history, used to rebuild its own projections (S18).
7. **Events are state-based where possible.** They carry the full current state plus an aggregate version. Consumers apply last-writer-wins by version, which tolerates reordering and missed intermediate events.
8. **Broker topology** (declared on boot, idempotent):
   - Exchange `events` (topic); routing key `<domain>.<event>.v<N>`.
   - Exchange `work` (direct); one quorum queue per job type with `x-delivery-limit: 5` and DLX → `<q>.dlq`.
   - Retry tiers `retry.5s`, `retry.30s`, `retry.2m`, `retry.5m`: per-tier queues with a TTL that dead-letter back to `work`, keeping the original routing key.
   - `consume(queue, handler, {prefetch, backoff, classify})`:
     - transient error → next retry tier;
     - permanent error, or retries exhausted → DLQ plus an `ops.alert`;
     - unknown event version → `<q>.parked` (not an alert storm).
   - Backoff longer than 5 min goes to the DB scheduler instead, because it must follow the controllable clock.
9. **Clock.** `clock.now(examId)` = real time + `offset[examId]`, read from the Redis hash `clock:offset`, refreshed by pub/sub plus a 1 s poll. The gateway exposes `PUT /api/admin/clock/:examId` (enabled only when `ALLOW_CLOCK_CONTROL=true`).
10. **Scheduler.** `scheduled_tasks(id, exam_id, kind, due_at, payload, status, locked_until)`, polled every second with SKIP LOCKED against the exam clock. Used for publication, receipt timeouts, payment reconciliation, webhook retries, deadlines and sweepers.
11. **Object storage.** `putObject` (sha256 verified), `presignGet(ttl)`, NDJSON stream read and write for **claim checks**: bulk payloads go to S3, and the event carries `{objectKey, sha256, count}`.
12. **Seeded RNG and fault switches.**
    - `rng(seed)` uses mulberry32.
    - `decide(seed, itemId, rate)` is hash-based, so a fault is reproducible per item whatever the concurrency.
    - Fault switches live in Redis `faults:*`, e.g. `scoring.crashAfterChunks=5`, `normalisation.shiftMeanOffset.S2=1.5`.
13. **Contracts.** zod schema per `(type, version)`, upcasters (vN → vN+1), downcasters for dual publishing, and the queue and routing-key names. Tolerant readers use `.passthrough()`. A breaking change gets a new version.
14. **Envelope:** `{eventId (uuidv7), type, version, examId, aggregateId, aggregateVersion, occurredAt, producer, traceId, causationId, payload}`.

---

## 7. Per-service design (key tables, constraints, flows)

All tables carry `exam_id`. The invariant-bearing constraints are in **bold**.

### `payment` (S1, S9)
- **Tables:**
  - `fee_accounts(exam, applicant, status UNPAID|PENDING|PAID|WAIVED)` with PK `(exam, applicant)`.
  - `orders(id, purpose EXAM_FEE|OBJECTION, ref, amount, status CREATED|PENDING|UNKNOWN|SUCCEEDED|FAILED|EXPIRED, gateway_order_id UNIQUE)`, with **a partial unique index on `(exam, applicant, purpose, ref) WHERE status IN (CREATED, PENDING, UNKNOWN, SUCCEEDED)`**.
  - `gateway_events` (every callback and status query, kept for audit).
  - `ledger(kind FEE_CHARGE|OBJECTION_CHARGE|OBJECTION_REFUND|ANOMALY_REFUND, …)` with **`UNIQUE(exam, applicant) WHERE kind=FEE_CHARGE`** and **`UNIQUE(ref) WHERE kind=OBJECTION_REFUND`**.
  - `refunds(objection_id UNIQUE, idempotency_key, status)`.
- **Checkout:**
  1. `SELECT fee_account FOR UPDATE`.
  2. If PAID or WAIVED → 409.
  3. If a live order exists → reconcile it (status query) and return it. **Never create a second live order.**
  4. Otherwise create an order and call the simulator with idempotency key = order id. A timeout leaves the order UNKNOWN.
- **Transition function** (shared by callbacks and status queries): SUCCEEDED is absorbing; FAILED only counts once the status query confirms EXPIRED. On SUCCEEDED it writes the ledger row, `fee_account=PAID` and outbox `payment.fee_cleared`.
- **Reconciler task:** status query for UNKNOWN or PENDING orders older than 2 min (exam clock).
- **Refund:** on `objection_decided(upheld)` → insert refund (unique) → enqueue a job → gateway refund call with the idempotency key → `refund_completed`.

### `allocation` (S2, S3)
- **Tables:**
  - `centres(id, district, status ACTIVE|STANDBY|CANCELLED)`.
  - `seats(id, centre, shift, seat_no, ground_floor, scribe_room)`: one row per physical seat per shift.
  - `runs(id, input_hash, output_hash, status)`.
  - `run_results(run, candidate, seat)` with UNIQUE `(run, candidate)` and `(run, seat)`.
  - **`seat_assignments(exam, candidate PK, seat_id UNIQUE, version, reason, run_id)`** and `assignment_history`.
- **Allocator** (a pure function in `domain/allocate.ts`):
  1. Order candidates by `(needsScribe ↓, needsGroundFloor ↓, appliedAt ↑, applicationId ↑)` into passes.
  2. Each pass runs rounds k = 1..3 over preference k.
  3. Seat choice: within the district, pick the centre-shift slot with the most remaining *suitable* seats (tie → centre code, then shift); take the lowest free seat number. Non-PwD candidates prefer non-ground-floor seats.
  4. Fallback: the district with the most free seats, flagged `OUT_OF_PREFERENCE`.
  5. Output hash = sha256 over sorted `candidate:seat` lines.
- **Run:** the worker takes the job, holds an advisory lock, computes, bulk-inserts `run_results` (idempotent on run id = hash of the inputs), then commits by replacing `seat_assignments` and writing outbox events in one transaction. Commit is all-or-nothing; an unplaceable candidate fails the run with a report.
- **Cancel centre:** a single transaction under the advisory lock.
  1. Displaced candidates are ordered the same way.
  2. Target order for each: same district and shift → same district, other shift → their other preferences → standby centres.
  3. Seat versions go up; outbox `seat_assignment_changed` with `reason=CENTRE_CANCELLED`, `urgent=true`.
  4. If short of capacity → rollback, plus an alert saying how many seats are needed.

### `admitcard` (S3, S4, S5, S6)
- **Tables:**
  - Local copies: `candidates` (name, roll, photo key, sha, photo_version) and `seats` (assignment_version).
  - **`cards(candidate, version)` UNIQUE, `(candidate, inputs_hash)` UNIQUE**, with `status PENDING|READY|SUPERSEDED|REVOKED`, `object_key`, `sha256`, `run_id`, `seq`.
  - `runs(total, done)`.
- **`ensureCard(candidate)`:**
  1. Compute the inputs hash. If the current card has the same hash, stop.
  2. Insert version + 1 as PENDING.
  3. **Mark the previous card SUPERSEDED immediately.**
  4. Outbox: status_changed, plus a job on `admitcard.generate.urgent` (single changes) or `.bulk` (release run, chunks of 200).
- **Worker:** loads the latest PENDING card. If it isn't the latest or is already READY → no-op. Otherwise it renders the PDF (pdfkit, photo, QR = `/verify/c/{cardId}.{version}.{sig}`), PUTs it to a **deterministic key** `admit-cards/{exam}/{candidate}/v{version}.pdf`, and does a conditional update to READY plus outbox.
- **Sweeper:** re-enqueues PENDING cards older than N min. A run is complete only when no card is PENDING and READY-current = eligible.
- **Priority:** separate urgent and bulk queues. Workers consume both, with dedicated prefetch for urgent. A dedicated urgent replica is optional.

### `lookup` (S6, S12, QR checks, S18 rebuild)
- **Redis keys** (generation-prefixed so the store can be rebuilt):
  - `card:{gen}:{exam}:{cand}` → status, position, ETA;
  - `qr:{gen}:{cardId}` → validity and masked details;
  - `res:{gen}:{exam}:{roll}` → `{dobHash, revisions[{revNo, publishAt, marks, rank, explanation, provenance}]}`;
  - `letter:{gen}:{id}`.
- **Results lookup:** `roll + DOB` → return only revisions with `publishAt ≤ clock.now(exam)`. Before that → "Results will be published at HH:MM". It depends on nothing except Redis and the clock offset. Requests are rate-limited per IP and per roll number (DOB brute force).
- **Queue position** = `card.seq − run.doneCount` (counters in Redis); the ETA uses observed throughput.
- **Download** → presigned URL issued only to the owner, valid 60 s.
- **Rebuild:** create a new gen → emit `replay.requested` → producers replay their outbox to `replay.lookup.{gen}` → wait for completion markers → switch the `lookup:gen` pointer atomically.

### `scan` (S7, S8, S15, S16)
- **Upload protocol** (hub API key):
  1. `POST /batches {batchId, manifest[{sheetId, sha256, bytes}]}`: idempotent; a different manifest for the same id → 409.
  2. `PUT /batches/:b/sheets/:sheetId` with `x-sha256` and the PNG body: verify, write `sheets/{sha256}.png`, upsert the sheet (**`UNIQUE(exam, sheet_id)`**) as RECEIVED, plus a `scan.read` job. A repeat PUT → 200 no-op, and a duplicate counter goes up. Same sheetId with a different sha → `SHEET_CONFLICT`, flagged.
  3. `GET /batches/:b` → received and missing lists, for resuming.
  4. `POST /batches/:b/complete` → 409 with the missing list if anything is outstanding.
- **Reader worker:** decodes the PNG (pngjs) and samples the bubble grid → roll number, responses, confidence.
  - Decode error = **permanent** → sheet CORRUPT, `ops.alert`, `RescanRequested`, ack.
  - Storage error = transient → retry.
  - A process crash loop → the quorum delivery limit moves it to the DLQ.
  - Low confidence → `review_tasks`, claimed by human reviewers with `SKIP LOCKED` and a lease.
- **Acceptance:** read or reviewed AND roster match AND attendance:
  - PRESENT → ACCEPTED and `scan.sheet_accepted`, with a **partial unique on candidate for accepted sheets**;
  - ABSENT → FLAGGED_ABSENT, not scored;
  - unknown → AWAITING_ATTENDANCE (parked).
- **Attendance:** batches keyed `(centre, shift, deviceSeq)` (idempotent). Each candidate's status is last-writer-wins on `(deviceSeq, markedAt)`. `close(centre, shift, finalSeq)` only takes effect when sequences 1..finalSeq are all present. Each attendance change re-evaluates that candidate's sheet; ACCEPTED → ABSENT emits `sheet_withdrawn`.
- **`scan.shift_closed`** fires when every centre for the shift is closed, every batch complete, and no sheet is RECEIVED, NEEDS_REVIEW, AWAITING, open-flagged or open-corrupt. It carries `{acceptedCount}`. A later change emits `shift_reopened`.

### `evaluation` (S9, S10, S11)
- **Tables:**
  - `answer_keys(shift, version, stage PROVISIONAL|FINAL, entries jsonb[150]{accepted[], dropped}, rules jsonb, reason)`, immutable after publish (trigger).
  - `responses(sheet, candidate, shift, answers char(150), image_key, image_sha)`.
  - `scoring_runs(shift, key_id, status)`, `scoring_chunks(run, chunk_no)` PK.
  - **`sheet_scores(run, sheet)` PK** with `raw_q`, `correct`, `wrong`, `blank`, `multi`, `dropped`.
  - `normalisation_versions(method jsonb, stats jsonb, run_ids, reason, supersedes)`, `normalised_marks(norm_version, candidate, …)`.
  - `objections(candidate, key_id, q_no)` UNIQUE, with `claim`, `status`, `payment_order`.
- **Scoring:** `score(answers, key, rules)` is a pure function.
  - A run is cut into chunks of 1,000 sheets.
  - The worker computes a chunk in memory, then in one transaction inserts with `ON CONFLICT DO NOTHING` and marks the chunk done.
  - Sheets accepted after the run is cut → `scoring.sheet` jobs into the current run.
  - A superseded run → its chunks do nothing.
  - The run is complete when every chunk is done AND scored count = accepted count AND `shift_closed`.
- **Normalisation:**
  - Uses decimal.js at 40 digits over integer raw marks, with explicit population SD and half-up rounding to 2 dp.
  - The fault switch `normalisation.shiftMeanOffset.S2` injects the S14 bug.
  - Exports NDJSON to S3 and emits `normalisation_computed {versionId, objectKey, sha256, count, reason}`.
- **Explain:** `explain(candidate, fromKey, toKey, fromNorm, toNorm)` → per-question changes (`Q37: key B→C, you answered C: −0.25 → +1`) plus the shift and overall stats change. It is precomputed into the staged revision.
- **Objections:**
  1. Created only while the window is open (exam clock) → `objection_created` → payment collects the fee → `objection_fee_paid` → FILED.
  2. On FINAL key publication, each filed objection's outcome is derived (C-default from §2 Q5) → `objection_decided`.

### `results` (S12, S14, S18)
- **Process table:** `publication_process(state, step, last_error)`. Steps:
  1. All shifts have a FINAL key.
  2. Every `scoring_run_completed` used that FINAL key, with count = `shift_closed.acceptedCount`.
  3. Normalisation imported (sha256 verified).
  4. Merit and selection computed.
  5. Verified by an independent recompute (hashes match).
  6. Staged (NDJSON claim check).
  7. `lookup.revision_loaded`.
  8. Approved, with `publish_at` ≥ now + lead time.
  9. Scheduled.
  10. At `publish_at` → `revision_published`.
  - Any failed step → process FAILED plus an alert. Nothing is published. There is no compensation before publication; after publication the only fix is a new revision.
- **Tables:**
  - `revisions(rev_no, norm_version, key_ids, status, publish_at, reason, content_hash, diff_summary)`, append-only after publish (a trigger rejects UPDATE and DELETE).
  - `merit_entries(rev, candidate)` PK, `selections`, `selection_letters(status VALID|WITHDRAWN)`.
  - `dept_feed(dept, seq)` UNIQUE, with payload, attempts, next_attempt_at.
- **Departments:**
  - Each revision diffs the selection list per department. A department with changes gets the next feed seq.
  - The webhook worker delivers in seq order, signed (`X-PH-Signature: t=…,v1=HMAC_SHA256(secret, t+"."+body)`, plus `X-PH-Event-Id` and `X-PH-Seq`).
  - Backoff 1m → 5m → 15m → 1h, up to 3 days, on the exam clock.
  - Pull feed `GET /departments/me/feed?after=seq`.
- **Rebuild (S18):** delete `merit_entries` → replay this service's inbox history and the immutable claim-check files → recompute → compare `content_hash` with the published revision.

### `notification` (S3, S13)
- **Tables:**
  - **`notifications(dedupe_key UNIQUE)`**, where `dedupe_key` = `kind:ref:candidate`.
  - **`deliveries(notification, channel) UNIQUE`**, with `status QUEUED|SENDING|ACCEPTED|DELIVERED|FAILED|EXPIRED|REJECTED_PRE_ACCEPT`, `client_ref` and `vendor_msg_id`.
- **Planner:**
  - On `revision_published`, read the candidate NDJSON → bulk-insert notifications → choose the primary channel per policy → enqueue chunked delivery jobs.
  - `admitcard.reissued` → a single notification.
- **Send:**
  1. Take a token from the global Redis token-bucket (Lua) at the vendor's rate.
  2. Mark SENDING.
  3. Call the vendor.
  4. Accepted → ACCEPTED. A definite pre-accept rejection (connection refused, 429, 5xx) → retry on the same channel. **A timeout or ambiguous result → never retry on the same channel**; it becomes EXPIRED after the receipt timeout.
- **Receipts** are monotonic (DELIVERED is terminal) and idempotent.
- **Reconciler task:** ACCEPTED with no receipt after the channel timeout → EXPIRED → if the notification is not REACHED, try the other channel (if unused) → otherwise UNREACHED, plus a helpdesk list and an alert.
- **Circuit breaker:** a vendor returning 5xx or 429 pauses its consumer, so the queue waits on disk instead of flooding the vendor.

### `gateway`
- Logins for every role, seeded:
  - candidate: roll number + DOB, or email + password;
  - admin, finance, expert, reviewer, helpdesk;
  - one user per department;
  - hub API keys.
- Proxies `/api/{svc}/…` and sets the trace header.
- `/api/admin/trace/:traceId` fans out to every service's `/internal/trace` and merges a timeline of events produced and consumed and jobs. This needs no Jaeger.
- Serves the SPA.

---

## 8. Event and queue catalogue (initial; grows into `docs/events.md`)

| Routing key | Producer | Consumers | Notes |
|---|---|---|---|
| `application.submitted.v1` | application | payment, allocation, admitcard, evaluation, results, notification | state-based, versioned |
| `application.photo_updated.v1` | application | admitcard | `{photoKey, sha256, photoVersion}` |
| `payment.fee_cleared.v1` | payment | allocation | PAID or WAIVED |
| `payment.objection_fee_paid.v1` / `payment.refund_completed.v1` | payment | evaluation | |
| `allocation.seat_assignment_changed.v1` / **`.v2`** | allocation | admitcard, scan | **S17:** v2 nests `seat{…, floor, room}` and changes `shift` from a number to a code; dual-published during migration |
| `allocation.run_committed.v1` | allocation | admitcard | triggers the release eligibility count |
| `admitcard.status_changed.v1` | admitcard | lookup | state-based, includes `seq` |
| `admitcard.reissued.v1` | admitcard | notification | dedupe on `card:version` |
| `scan.sheet_accepted.v1` / `scan.sheet_withdrawn.v1` | scan | evaluation | |
| `scan.shift_closed.v1` / `scan.shift_reopened.v1` | scan | evaluation, results | |
| `evaluation.key_published.v1` | evaluation | results | |
| `evaluation.objection_created.v1` / `evaluation.objection_decided.v1` | evaluation | payment | |
| `evaluation.scoring_run_completed.v1` | evaluation | results | |
| `evaluation.normalisation_computed.v1` | evaluation | results | claim check |
| `results.revision_staged.v1` | results | lookup | claim check |
| `results.revision_published.v1` | results | notification | |
| `results.selection_letter_changed.v1` | results | lookup | |
| `lookup.revision_loaded.v1` | lookup | results | |
| `ops.alert.v1` | any | notification (ops channel) | |

**Work queues:** `allocation.run`, `admitcard.generate.urgent`, `admitcard.generate.bulk`, `scan.read`, `scoring.chunk`, `scoring.sheet`, `payment.refund`, `notify.sms`, `notify.whatsapp`, `results.webhook.deliver`.
- Each queue has retry tiers 5s, 30s, 2m and 5m, a `.dlq`, and `x-delivery-limit=5`.
- Event consumer queues are named `<service>.<event>.v<N>`.

**Versioning rule (S17):**
- Additive change → same version; tolerant readers ignore unknown fields.
- Breaking change → vN+1, and the producer dual-publishes vN and vN+1 (via a downcaster) for a set window.
- An old instance binds to the vN queue and a new instance to the vN+1 queue.
- The **shared inbox keyed by eventId** makes sure each logical event is applied once, whichever copy arrives first.
- Replay of old history → upcasters.
- An unknown version on a queue → parked, not DLQ'd.

---

## 9. Invariants → enforcement → proof

| # | Enforcement (storage-level first) | Proof |
|---|---|---|
| 1 | Partial unique on live orders; ledger partial uniques; row lock at checkout; absorbing SUCCEEDED; no new order until EXPIRED is confirmed; refund `UNIQUE(objection)` + gateway idempotency key | S1, S9, and a **fast-check random sequence** of {checkout, concurrent checkout, callback, duplicate callback, late callback, status query, timeout} → exactly one FEE_CHARGE, and the simulator shows exactly one capture |
| 2 | Seat rows = capacity; `seat_id UNIQUE`; advisory lock on every allocation mutation | S2, S3, and a **random sequence** of {allocate, rerun, cancel centre, add standby, concurrent cancels} → count ≤ capacity |
| 3 | `candidate` PK on assignments; a total-order pure allocator; output hash | S2 (rerun hash), a **shuffle-invariance property** `allocate(shuffle(x)) == allocate(x)`, and the random sequence above |
| 4 | `UNIQUE(sheet_id)`; content-addressed images; manifest reconciliation; `PK(run, sheet)`; one accepted sheet per candidate; completion counts | S7, S11, and a **random sequence** of {upload, abort mid-batch, resume, duplicate batch, duplicate PUT, worker crash, redeliver, reorder} |
| 5 | Each score row → sheet (image key + sha) + key id + run; each normalised mark → norm version; result docs carry provenance | The checker walks the chain for every published mark |
| 6 | Publish gate (§7 results); time-gated read model; notifications scheduled at `publish_at` | S12: before T, nothing; at T, every replica; with compute services stopped |
| 7 | Revisions append-only (trigger); reason required; diff; history shown to candidates and departments | S14; a direct UPDATE attempt is rejected |
| 8 | Card and letter status in the read model; QR verify; downloads refuse superseded cards | S3, S5, S14 |
| 9 | `UNIQUE(notification, channel)`; no same-channel retry after acceptance or ambiguity; cross-channel fallback | S13: each simulator counts per `(recipient, notification)` ≤ 1; each candidate has ≥ 1 DELIVERED |
| 10 | JWT subject checks on every candidate-scoped route; presigned URLs only for the owner; DOB required for lookups; rate limits | A route-table-driven test: candidate A's token against every candidate route for B → 403 |

---

## 10. Scenarios → mechanism → injected faults → phase

| # | Faults injected by the runner | Assertions | Phase |
|---|---|---|---|
| 1 | Simulator create-order timeout; candidate retries checkout ×3 concurrently; 2 success callbacks, the 2nd held until the runner moves the clock +1 h and releases it | 1 capture at the simulator, 1 FEE_CHARGE, 1 `fee_cleared` | P2 |
| 2 | Rerun; shuffled input; kill allocation-worker mid-run | Capacity per centre-shift; every PwD on a suitable seat; exactly 1 seat each; identical hash. The full 9 lakh runs in the unit test (pure function); the DB-backed run is at `--scale` | P3 |
| 3 | Clock = exam − 3d; cancel a 900-candidate centre; duplicate cancel request; kill admitcard-worker | Diff contains only displaced candidates; capacity holds; old QR shows INVALID; new card READY; 1 notification each | P4 |
| 4 | `docker kill` one of N admitcard-workers at about 50%, then restart | READY-current = eligible; no candidate with 2 current cards; S3 objects = READY cards | P4 |
| 5 | Photo update during the bulk run | Only that candidate's card version goes up; ready within 10 s while the bulk backlog > 0; old card SUPERSEDED | P4 |
| 6 | 2,000 concurrent status and download calls during the run | 0 errors with status ≥ 500; positions decrease; p95 recorded | P4 |
| 7 | Hub aborts at 50% then resumes; same batch uploaded twice (same and new batchId) | Every manifest sheet stored and accepted exactly once; duplicate counter > 0 | P5 |
| 8 | 3,000 smudged sheets (scaled) | Readable sheets scored before the reviews finish; shift not closed until the reviews are done | P5/P6 |
| 9 | 12,000 objections (scaled); refund API timeouts; duplicate `objection_decided` | Refunds = upheld, each exactly once | P6 |
| 10 | Revised key: 3 answers changed, 1 question dropped | Every sheet in the shift rescored against v2; norm v2; per-question explanation correct | P6 |
| 11 | Kill scoring-worker mid-run (docker, and the in-process crash switch) | Scores equal a pure recompute; counts match; no duplicates | P6 |
| 12 | Stop evaluation, results and scoring-worker; clock to T−1s, then T | Nothing before T; everything at T; k6 smoke test shows 0 errors | P7 |
| 13 | SMS simulator at 100/s dropping 2% (hash-deterministic); WhatsApp receipts delayed | Each candidate ≥ 1 delivered; ≤ 1 per channel | P7 |
| 14 | Shift-2 normalisation fault published, then corrected; department simulator down; clock +1d | Rev 2 shows its reason; ranks change; affected departments receive every seq in order; old letters INVALID | P7 |
| 15 | Attendance batches shuffled and delayed; an absent candidate with a sheet | Sheet flagged, not scored; shift not closed until the sequence gaps are filled | P5 |
| 16 | Corrupt PNG at the head of the queue; a crash-loop message | Later sheets processed; alert recorded; DLQ count = 1 | P5 |
| 17 | admitcard on contract v1 and v2 side by side; producer dual-publishes | Each change applied once; DLQ and parked queues empty | P8 |
| 18 | Delete `merit_entries` | Rebuilt `content_hash` = the published one; exports byte-equal | P7 |

---

## 11. Testing, scenario runner and load test

- **Unit (vitest)** for the pure domain functions:
  - allocator, including a **full 9-lakh** in-memory run timed in the test;
  - scorer, normalisation (exact decimals, known vectors), merit order;
  - payment transition function, channel planner, up- and downcasters, explain diff.
- **Property tests (fast-check):**
  - invariants 2 and 3 (allocator plus a DB-backed command sequence);
  - invariant 4 (scan and scoring command sequence);
  - invariant 1 (payment command sequence).
  - Each test checks the invariant after **every** step and runs ≥ 100 sequences.
- **Scenario modules** in `tools/runner/scenarios/sNN.ts` export `{setup, act, assert}`:
  - `vitest` wraps each module as a test;
  - `runner scenario <n|all> --seed 42 --scale 0.01` runs the same module against the live stack, then runs **`checkAllInvariants(examId)`**.
- **Invariant checker:** a test oracle with read-only DB roles across every service database, plus the public APIs. This is documented as a test tool, not a service.
- **Fault injection:** simulator `/control` endpoints; Redis fault switches; the runner kills and restarts containers through the mounted Docker socket (dockerode).
- **Determinism:** the seed drives data generation (faker `en_IN`, seeded), fault schedules and per-item hash decisions.
- **Load test** (`k6`, profile `load`):
  - Constant arrival rate stepping 250 → 500 → 1k → 2k → 4k rps against the `lookup` results endpoint through the gateway, with random seeded roll numbers and DOBs.
  - Record p50, p95 and p99 and the error rate at each step, plus the knee. Repeat with `--scale lookup=4`.
  - Repeat with the compute services stopped.
  - Run it locally and on the VM. Write the numbers into `docs/operations.md`, noting where the load generator itself saturates.

---

## 12. Repository layout and commands

```
parikshahub/
  docker-compose.yml              # everything; profiles: test, load
  docker-compose.deploy.yml       # caddy + VM overrides
  Dockerfile                      # one image for every Node process (tsx entrypoints)
  pnpm-workspace.yaml  package.json  tsconfig.base.json
  infra/postgres/init.sql         # databases + roles per service
  infra/rabbitmq/{rabbitmq.conf,definitions.json}
  packages/common/  packages/contracts/
  services/{gateway,application,payment,allocation,admitcard,scan,evaluation,results,notification,lookup}/
      src/{main.ts,http/,domain/,db/schema.ts,consumers/,workers/}  drizzle/
  simulators/{gateway,sms,whatsapp,hub,department}/
  apps/web/                       # React + Vite
  tools/seed/  tools/runner/  tools/load/
  tests/                          # property + cross-service suites
  docs/{solution.md,openapi.yaml,events.md,operations.md,adr/,ai-log.md}
```

| Goal | Command (needs only Docker) |
|---|---|
| Everything, with demo data | `docker compose up -d --build` (a one-shot `seed` container runs the demo lifecycle if the demo exam is missing) |
| Tests | `docker compose --profile test run --rm tests` |
| One scenario | `docker compose run --rm runner scenario 4 --seed 42 --scale 0.01` |
| Every scenario | `docker compose run --rm runner scenario all --seed 42` |
| Load test | `docker compose --profile load run --rm k6` |
| Scale a worker | `docker compose up -d --scale scoring-worker=4` |
| Kill one | `docker compose kill admitcard-worker` (or `docker kill <container>`) |
| Trace | `GET /api/admin/trace/<traceId>` or the admin UI's Trace page |

**Demo data:** the `seed` tool runs the golden path for `exam=demo-2026` at scale 0.01 (9,000 applicants, 450 centres scaled):

> apply → pay or waive → allocate → release cards → exam (clock) → hub uploads → reviews auto-resolved → provisional key → objections → final key → score → normalise → stage → publish

The video uses this same path for "one candidate from application to published result".

---

## 13. Deployment

- **One VM running Docker Compose**, identical to local. That is the most honest option, and it is also what reviewers run.
  - Candidates: a Hetzner CPX41 (8 vCPU / 16 GB, about €27/month) or an Oracle Ampere free tier (4 OCPU / 24 GB, arm64; every image is multi-arch).
- `docker-compose.deploy.yml` adds Caddy with TLS on `<ip>.sslip.io` or DuckDNS. Only port 443 is exposed. The RabbitMQ management UI goes behind basic auth at `/rabbit`.
- Provision in P0 and deploy the skeleton in P1. Redeploy with `git pull && docker compose … up -d --build`.
- The ops doc describes the production target: managed Postgres (per-service databases), Amazon MQ or CloudAMQP, S3 plus a CDN for PDFs, ElastiCache, ECS or K8s with workers autoscaled on queue depth, `lookup` autoscaled on CPU, and a monthly cost estimate.

---

## 14. Docs and video (write as you go; finish in P9)

- **`docs/solution.md`:**
  - §3 and §4 of this plan, polished;
  - the architecture diagram;
  - boundaries and their reasons;
  - ADRs (short): broker, outbox and inbox, database per service, Drizzle, integer marks and decimal normalisation, claim check, deterministic allocator and incremental cancellation, time-gated read model, channel policy, event versioning, exam scoping and the per-exam clock, signed department webhooks, homegrown tracing, single-VM deployment;
  - a **scenario pass/fail table that matches reality**;
  - known bugs and limitations;
  - AI usage and how its output was checked (keep notes in `docs/ai-log.md` as you go: 2 minutes per phase).
- **`docs/events.md`:** the §8 table with full message shapes, versions, retry rules, and a department signature-verification recipe with sample code.
- **`docs/openapi.yaml`:** public, hub, department and admin endpoints. Write it incrementally per phase, about 10 minutes each.
- **`docs/operations.md`:** measured numbers for admit-card release and result day:
  - PDFs/s per worker × replicas;
  - lookups/s per replica and the knee;
  - SMS plan math (9L/100 = 2.5 h → split);
  - what breaks first (gateway CPU, then Redis network);
  - how queues drain;
  - how marks and money stay correct;
  - alerts: DLQ > 0, queue age, receipt-timeout rate, unreached count, publish gate failures;
  - monthly cost.
- **Video (≤ 3 min):**
  - 0:00–0:40 architecture diagram;
  - 0:40–1:40 one candidate through events and queues (trace view plus the RabbitMQ UI);
  - 1:40–3:00 S4 or S11 live: kill a worker, the queue redelivers, the run completes, the invariant checker is green.

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Too many services for 34 h | `common` makes each service thin; parallel worktree sessions; cut lines in §1; the minimum path is protected |
| Topology or retry bugs in RabbitMQ consume time | Build and test `consume()`, retry and DLQ in P1 against a deliberately failing job before any domain work |
| 9-lakh bulk writes slow | Batched multi-row inserts (5k per batch); chunked jobs; full scale proven by the pure-function test plus timed DB runs reported honestly |
| PDF throughput | Measure in P4; scale `admitcard-worker`; report the real rate |
| Deployment surprises | Deploy in P1; redeploy every phase |
| Flaky scenario timing | Poll for conditions with timeouts, never sleep; seeded, hash-based faults; per-exam clock |
| Running out of time for docs | §3 and §4 already drafted here; write ADRs and openapi as you go; P9 is protected |

---

## 16. Phase checklists

**P1 Skeleton.**
- pnpm workspace, tsconfig and Dockerfile.
- Compose: postgres (init.sql), rabbitmq, redis, minio (bucket init), gateway, application and payment stubs, one worker, one simulator, web.
- `common` items 1–12.
- `contracts` with one event.
- Prove the event flow plus redelivery after a crash, retry → DLQ, and a parked unknown version.
- Runner CLI skeleton and invariant-checker skeleton; vitest.
- Deploy to the VM.
- Commit: "platform skeleton".

**P2 Payment.**
- Application API: submit, photo upload to S3, preferences.
- Payment: checkout, callback, status reconciler, ledger, waiver.
- Gateway simulator (timeouts, duplicate callbacks, held callbacks, status disagreement, cancel and expiry).
- S1 module; fast-check test for invariant 1.
- Candidate apply and pay pages.

**P3 Allocation.**
- Centre and seat seed generator (with slack and standby centres).
- Pure allocator plus the 9L test plus shuffle invariance.
- Worker run and commit; cancellation transaction.
- S2 module; random sequences for invariants 2 and 3.
- Admin allocation page.

**P4 Admit cards and lookup.**
- Local projections; `ensureCard`; bulk release run; urgent and bulk queues; PDF + QR + S3; sweeper.
- Lookup card status, position and ETA; QR verify; presigned download.
- S4, S5, S6, S3 (with a notification stub or the real one if it's ready).
- Candidate card page; public verify page.

**P5 Scan.**
- Hub simulator: PNG generator with smudges and corrupt files, resumable uploader, duplicate batches, attendance sender with shuffle and delay.
- Batch API; reader worker; review tasks and UI; attendance last-writer-wins and closure; acceptance; `shift_closed`; corrupt → alert.
- S7, S8, S15, S16.

**P6 Evaluation.**
- Keys (provisional and final) API and expert UI.
- Responses projection; scoring runs and chunks; scoring worker; normalisation (decimal) plus export; explain.
- Objections plus the payment hookup plus derived outcomes plus refunds.
- S10, S11, S9.

**P7 Results and notifications.**
- Publication process and gate; merit and selection; staging NDJSON.
- Lookup results ingest plus time gate.
- Notification planner, SMS and WA workers, token bucket, receipts, reconciler; SMS, WA and department simulators.
- Department feed plus webhook worker plus HMAC; revisions plus diff.
- S12, S13, S14, S18.

**P8.**
- Dual publishing of `seat_assignment_changed` v2 plus a legacy admitcard instance (S17).
- Trace aggregation endpoint and page.
- k6 runs (local and VM) → numbers.

**P9/P10.** Docs, README (setup, tests, runner, load, scaling, logins, live URL, video link, doc index), final deploy, video, fresh-clone check, incognito check, submit.
