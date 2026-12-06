# ParikshaHub: solution document

ParikshaHub runs one recruitment exam cycle end to end: applications and fees, seat allocation, admit cards, answer-sheet scanning, scoring and normalisation, objections, result publication and result-day notifications. It was built for the Algohire take-home between Sat 5 Dec and Sun 6 Dec 2026.

This document covers:
1. the requirements I derived;
2. the conflicts and open questions, and what I decided;
3. the architecture;
4. service and worker boundaries;
5. the decision records;
6. which scenarios pass;
7. known bugs and limitations;
8. how I used AI.

Related documents:
- [operations.md](operations.md): deployment, admit-card release and result day, monitoring, cost.
- [events.md](events.md): every event and queue.
- [openapi.yaml](openapi.yaml): every HTTP endpoint.

---

## 1. Requirements I derived

### 1.1 Last year's failures, turned into requirements and mechanisms

The stakeholder quotes describe six failures. Each became a requirement, and each requirement is enforced by a **database constraint or a state machine**, not by a code path that has to be remembered.

| Failure | Requirement | Mechanism (where) |
|---|---|---|
| Fee charged twice | At most one capture per applicant. Callbacks and status queries are idempotent. | One live gateway order per (candidate, purpose, ref): partial unique index `orders_one_live_idx`. SUCCEEDED is absorbing. A new order is created only after the old one was *cancelled at the gateway*. Ledger partial unique index: one `FEE_CHARGE` per candidate (`payment`). |
| Upheld objection refunded zero or two times | Exactly one refund per upheld objection | `refunds.objection_id UNIQUE`. The refund id is the gateway idempotency key on every retry. Ledger: one `OBJECTION_REFUND` per objection. UPHELD is a terminal state (`payment`, `evaluation`). |
| Centres sent more candidates than seats | Capacity cannot be exceeded under any concurrency | One `seats` row per physical seat per shift. `seat_assignments.seat_id UNIQUE`. Each candidate's assignment is its primary key. Every mutation takes an advisory lock per exam (`allocation`). |
| Admit cards with an old photo | A card always reflects its current inputs; a replaced card is visibly invalid at once | Cards are versioned by an inputs hash (photo version + assignment version + details). A change supersedes the old card **in the same transaction** and queues an urgent regeneration. The QR check reads the card's live status (`admitcard`, `lookup`). |
| Revised key applied to 2 of 3 shifts | Publication is impossible unless every shift was scored against its FINAL key | The publication gate checks per shift: a FINAL key exists, the run used it, scored = accepted, and the shift is closed (`results`). |
| Results site down for 3 hours | Lookups don't depend on the computing services | Results are pre-staged into a Redis read model behind stateless `lookup` replicas. Visibility is time-gated by the exam clock. Load-tested (`lookup`, `tools/load`). |
| Same SMS 3 times, or never | At most one per channel per notification; at least one channel reached | `deliveries UNIQUE(notification, channel)`. A token is taken from a global rate limiter *before* claiming a send. A timeout is UNKNOWN, never re-sent on the same channel. A missing receipt leads to the other channel (`notification`). |

### 1.2 Derived functional requirements

- **R1 Exam scope.** Every row carries `exam_id`. Each scenario runs on a fresh exam, so scenarios never disturb each other or the demo data, and they can run against any running deployment.
- **R2 Eligibility.** A candidate is eligible for a seat when their application is submitted **and** their fee is cleared (paid or waived).
- **R3 Deterministic allocation.** Allocation is a pure function of (eligible candidates, seats). Input order doesn't matter: inputs are sorted before allocation. The output hash is stored, so a rerun can be compared byte for byte.
- **R4 Cancellation.** Cancelling a centre is a deterministic change applied in one transaction. Only the displaced candidates move, within their own shift. It is all or nothing: if spare suitable capacity can't absorb everyone, nothing changes and the operator is told how short it is.
- **R5 Late eligibility.** A candidate who becomes eligible after the commit (late fee callback) gets a free seat by the same rules, without moving anyone else. If no seat is free, an operator is alerted.
- **R6 Sheets.** A sheet is identified by its OMR serial. Images are content-addressed (sha256) in object storage. Every batch has a manifest, and a status endpoint lets a hub resume an upload.
- **R7 Acceptance.** A sheet is scored only if it was read (or reviewed by a person), its roll number matches the seat roster, and the candidate was marked PRESENT. Otherwise it is parked or flagged, and it never blocks other sheets.
- **R8 Waiting.** Scoring a sheet never waits for anything. Normalisation of a shift waits for that whole shift to be closed (attendance, reviews, corrupt sheets resolved).
- **R9 Versioned data.** Keys and normalisations are versioned, immutable rows (a trigger rejects updates to keys). Marks point to their run, key version and normalisation version.
- **R10 Exact arithmetic.** Raw marks are integer quarter-marks (+4 / −1 / 0; a dropped question gives +4 to everyone). Normalisation uses decimal arithmetic with declared rounding (half-up, 2 dp). Ranking compares exact hundredths as BigInt.
- **R11 Revisions.** Results are numbered revisions, each with a reason. The candidate sees the history and a per-question explanation of what changed.
- **R12 Controllable time.** Time is per exam (`clock.now(examId)`). Every deadline, publication minute, reconciliation timer and receipt timeout reads it, so tests move time instead of waiting.
- **R13 Tracing.** One `traceId` flows through HTTP, outbox rows, event envelopes, job headers and logs. `GET /api/admin/trace/:traceId` merges every service's view of one trace.

---

## 2. Conflicts, open questions and decisions

Some requirements pull against each other and some questions are left open. I couldn't wait for answers, so each decision below is the default I built, chosen so it can be changed as data or configuration where possible.

| # | Tension or open question | Decision |
|---|---|---|
| C1 | **IT:** the SMS vendor takes 100/s, but 9 lakh result notifications in a 30-minute window needs 500/s. SMS alone takes 2.5 h. | Channels are **planned by capacity**. Candidates opted in to WhatsApp get WhatsApp first. SMS takes what fits: rate × window × 0.9 (≈1.46 lakh in 30 min at 90/s, kept under the vendor's 100/s). The rest go to WhatsApp. The other channel is the fallback for anyone not confirmed. The cost of this is in operations.md. |
| C2 | **Chairman:** "never wrong" vs "live at the exact minute" | Correctness wins. A minute can only be scheduled after the revision is **staged and loaded** into the read model. Visibility is then a pure function of the clock in `lookup`, so everyone sees it at the same minute and no compute is needed at that moment. If the gate fails, nothing is published, and the admin sees which step failed. |
| C3 | "By preference, then by application time" vs "accessibility must be met" vs "fair" | Two passes. Pass 1 places candidates needing a scribe, then those needing the ground floor, onto suitable seats. Pass 2 places everyone else. Within a pass: rounds by preference rank (everyone's 1st choice before anyone's 2nd), in application-time order. Others take non-ground-floor seats first, so accessible seats stay free for later moves. If all three districts are full, the candidate goes to the district with the most free seats and is flagged `outOfPreference`. |
| C4 | "Rerun gives the same result" vs "a centre cancels 3 days before" | A rerun on the same inputs is byte-identical (output hash). A cancellation is a *new input*, and its effect is a deterministic change on top of the committed allocation. A full rerun is never used after the commit, so nobody else moves. |
| C5 | "Anyone can check the QR" vs "nobody sees another's details or photo" | The public check returns only validity, version, roll number, centre, shift and a masked name. No photo and no date of birth. |
| C6 | "Scoring doesn't wait for manual review" vs normalisation needs everyone | Per-sheet scoring never waits. Normalisation, merit and publication wait for the shift to close. That is the "when it must" of scenario 8. |
| C7 | Helpdesk: "marks changed between provisional and final" vs invariant 6 (no result before the final key) | Provisional keys produce a provisional normalisation for internal checks only. Nothing is published from it. Candidates see marks only in a published revision, with a per-question explanation of the change since the provisional key. |
| C8 | The gateway callback and the status query disagree | SUCCEEDED from either source is final. "Unpaid" becomes final only when *our cancel* succeeds at the gateway, and only then may a new order be opened. A capture arriving for an order that shouldn't have been paid is recorded as `DUPLICATE_CHARGE` with a critical alert. |
| C9 | Objections: what counts as "upheld"? Per question or per claim? | Per claim. Upheld if the final key gives the **claimed** answer the mark (accepted, or the question dropped) and the provisional key the candidate objected to did not. One objection = one question = ₹100 = one order. UPHELD is final. A REJECTED objection can still become UPHELD under a later final key, and is then refunded once. |
| C10 | WhatsApp receipts arrive late vs "no duplicate" | Never re-send on the same channel once the vendor accepted the message or the outcome is unknown. Wait the channel's receipt timeout (SMS 10 min, WhatsApp 15 min in production config), then use the other channel. A cross-channel duplicate is allowed by invariant 9 and is counted. |
| C11 | Late attendance vs results at the minute | A shift can close only when every centre's attendance is in. Sheets of candidates with unknown attendance are parked (AWAITING_ATTENDANCE), not scored. Absent ones are flagged and never scored. |
| C12 | Normalisation formula gaps (type of SD, rounding, SD = 0) | Population SD, pooled overall statistics, decimal half-up to 2 dp. Ranking uses the rounded value, so a candidate can check their own rank. |
| C13 | Ties beyond the spec | Normalised marks ↓, then wrong answers ↑, then date of birth ↑ (older first). Candidates equal on all three share a rank (competition ranking 1, 2, 2, 4). Roll number fixes only the listing order. I chose a shared rank over an arbitrary tie-break because the spec gives no further rule. |
| C14 | Selection of candidates to the 40 departments' posts is not specified | **Not built.** See §7. The planned contract is documented in events.md. |
| C15 | Not enough seats after a cancellation | Each district has a standby centre (seeded as STANDBY). A cancellation uses free active seats and standby seats, and activates a standby centre when it receives anyone. If capacity is still short, it is refused atomically with a 409 that lists who couldn't be placed. |
| C16 | Photo updates late in the cycle | Allowed. The old card is superseded at once and the new one is generated on the urgent queue, ahead of any bulk run. |
| C17 | Objection fee paid after the final key | The objection was filed in the window, so it counts. It is judged on arrival against the final key, and refunded if upheld. Filing after the final key is refused. |

**Questions I would ask Algohire.** These are the defaults above, in question form:
1. Is the 30-minute notification target firm, given its WhatsApp cost?
2. Does allocation by preference mean rounds by preference rank?
3. Population or sample SD?
4. Is a question with several bubbles marked wrong (−1) or blank? I chose wrong.
5. What counts as an upheld objection?
6. What breaks a tie after date of birth?
7. How are candidates mapped to department posts?
8. What may an anonymous QR verifier see?

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Clients
    WEB[React SPA<br/>every role]
    HUB[sim-hub<br/>scanning hubs]
    PGW[sim-gateway<br/>payments]
    SMS[sim-sms]
    WA[sim-whatsapp]
  end
  WEB & HUB --> GW[gateway<br/>auth, JWT, routing,<br/>clock, trace, static SPA]
  PGW -- signed callbacks --> GW
  SMS & WA -- signed receipts --> GW
  GW --> APP[application] & PAY[payment] & ALC[allocation] & ADM[admitcard] & SCN[scan] & EVL[evaluation] & RES[results] & NOT[notification] & LK[lookup x2]

  subgraph RabbitMQ
    EV((events<br/>topic))
    WK((work<br/>direct + retry tiers + DLQ))
  end
  APP & PAY & ALC & ADM & SCN & EVL & RES -- outbox relay --> EV
  EV -- inbox dedupe --> PAY & ALC & ADM & SCN & EVL & RES & NOT & LK
  ALC -- allocation.run --> WK
  ADM -- admitcard.generate.urgent / .bulk --> WK
  SCN -- scan.read --> WK
  EVL -- scoring.chunk --> WK
  NOT -- notify.sms / notify.whatsapp --> WK
  PAY -- payment.refund --> WK
  WK --> AW[allocation-worker] & CW[admitcard-worker x2] & SW[scan-worker x2] & SC[scoring-worker x2] & NW[notification-worker x2] & PW[payment-worker]
  NW --> SMS & WA
  PW --> PGW
  PAY --> PGW

  subgraph Data
    PG[(PostgreSQL<br/>one database + role per service)]
    RD[(Redis<br/>read models, clock,<br/>rate limits)]
    S3[(S3 / SeaweedFS<br/>photos, sheets,<br/>admit cards, exports)]
  end
  APP & PAY & ALC & ADM & SCN & EVL & RES & NOT --> PG
  LK --> RD
  APP & ADM & SCN & EVL & RES --> S3
```

**How a candidate flows through it.** This is the golden path that `seed` runs for the demo exam.

1. `application` stores the form and photo (object storage) and emits `application.submitted` through its outbox.
2. `payment` opens a fee account. The candidate checks out, the gateway simulator calls back (signed), and `payment.fee_cleared` is emitted.
3. `allocation` copies eligible candidates. An admin's COMMIT queues an `allocation.run` job; the worker computes the allocation deterministically and commits it. Each seat is announced with `allocation.seat_assignment_changed`.
4. `admitcard` keeps local copies of candidate and seat. Releasing cards queues bulk chunks; changes go to the urgent queue. The worker renders the PDF to object storage. `lookup` serves card status and QR checks from Redis.
5. Hubs upload sheet images (`scan`). `scan-worker` reads the bubbles (OMR). Once attendance and the roster agree, `scan.sheet_accepted` is emitted. When every centre of a shift is closed, `scan.shift_closed` follows.
6. Experts publish a key version. `evaluation` cuts the shift into chunks of 1,000 sheets for `scoring-worker`. When every shift's run is done, it normalises, writes the marks file to object storage (a claim check) and emits `evaluation.normalisation_computed`.
7. `results` checks the gate, ranks, stages a revision (`results.revision_staged`), which `lookup` loads into Redis. At the announced minute the revision becomes visible in `lookup` by the clock alone.
8. `results.revision_published` makes `notification` plan the channels and send through its workers. Vendor receipts confirm delivery, and the sweeper falls back to the other channel.

### 3.1 Infrastructure, and why each piece is there

| Component | Why it is here |
|---|---|
| **PostgreSQL 17**, one database and one login role per service | Source of truth, with the constraints that carry the invariants. A role can connect only to its own database, so "no service reads another's database" is *enforced*. A separate read-only `checker` role exists only for the test runner. |
| **Drizzle** with generated SQL migrations | SQL-first, with easy raw SQL for `FOR UPDATE SKIP LOCKED`, advisory locks, `ON CONFLICT`, `UPDATE … FROM (VALUES …)` and bulk inserts. Migrations run on boot under an advisory lock. |
| **RabbitMQ 4** with quorum queues | One broker covers both needs: pub/sub events (topic exchange, one queue per consumer per event version) and work queues (competing consumers, prefetch for back-pressure, dead-letter exchanges, `x-delivery-limit` against crash loops, per-tier retry queues). Separate urgent and bulk queues give priority. The management UI shows queues draining. Kafka would add partitions and offsets without giving per-message retry or a DLQ. BullMQ (Redis) is a job queue, not a pub/sub broker. |
| **Redis 7** (AOF) | The `lookup` read models (results, card status, QR), the per-exam clock offset, the global SMS rate limit, login and DOB throttles, fault switches. |
| **SeaweedFS** (S3 API) | Object storage for photos, sheet images, admit-card PDFs and claim-check exports. It runs as one small container. |
| **React + Vite** | The role pages. Built into the image and served by `gateway`, so there is no extra web server. |
| **k6** | Load test for result lookups, run as a container. |

### 3.2 Platform library (`packages/common`, `packages/contracts`)

Every invariant depends on these. They were built first.

- **Transactional outbox.** `emitEvent(tx, …)` and `enqueueJobs(tx, …)` write rows in the business transaction. A relay in each process publishes them with publisher confirms and marks them sent. A crash between publish and mark means the message is published again, and the consumer's inbox drops the copy. So *state and announcements never disagree* (architecture requirement). Rows are kept: they are the service's event history.
- **Inbox.** `(consumer, event_id)` primary key, inserted in the **same transaction** as the handler's changes. A duplicate delivery is a no-op. Handlers are written to tolerate reordering: aggregate versions and last-writer-wins, or monotonic state machines.
- **Retries.** Transient errors go to per-tier retry queues (1 s / 5 s / 30 s / 2 m / 5 m) that dead-letter back to the original queue. Permanent errors, or exhausted retries, go to `<queue>.dlq` with an `ops.alert`. `x-delivery-limit` catches a message that crashes its worker every time.
- **Scheduler.** `scheduled_tasks` is polled with `SKIP LOCKED` against the **exam clock**. It drives reconciliation timers, publication and anything longer than a retry tier.
- **Clock.** `clock.now(examId)` = real time + a Redis offset per exam, refreshed by pub/sub. `PUT /api/admin/clock/:examId` moves it, only when `ALLOW_CLOCK_CONTROL=true`.
- **Contracts.** A zod schema per (event type, version), upcast/downcast functions, and routing key `<type>.v<N>`. Queue names and retry tiers are code. Every process declares the whole topology on boot, idempotently.
- **Trace.** `AsyncLocalStorage` carries `traceId` through HTTP, outbox, envelopes and jobs. Every service exposes `/internal/trace/:traceId`, and the gateway merges them.

---

## 4. Service and worker boundaries

| Service | Owns | Why it is its own service | Worker processes (queues) |
|---|---|---|---|
| `gateway` | users, roles, login, JWT (EdDSA signing keys, published as JWKS), routing, clock control, trace view, static SPA | The one public edge: authentication happens once, and services verify the JWT themselves. | — |
| `application` | applications, photos (S3), contacts, accessibility needs, district preferences | The candidate's own data. Changes rarely, read by many through events. | — |
| `payment` | fee accounts, orders, gateway events, ledger, objection fees, refunds | Money is isolated, so its invariants never share a transaction or a deploy with anything else. | `payment-worker` (`payment.refund`) |
| `allocation` | centres, seats, runs, assignments, cancellations | One consistency boundary for capacity: every seat mutation happens under one lock. | `allocation-worker` (`allocation.run`) |
| `admitcard` | card versions, release runs, local copies of candidate and seat | The highest-volume rendering work, with its own priority needs. | `admitcard-worker` ×2 (`admitcard.generate.urgent`, `.bulk`) |
| `scan` | hubs, batches, sheet images, OMR reads, review tasks, attendance, shift closure | The physical intake: unreliable networks, people and devices. | `scan-worker` ×2 (`scan.read`) |
| `evaluation` | responses, keys, scoring runs and chunks, sheet scores, normalisation, objections | Pure computation over versioned data. It can be rerun at will. | `scoring-worker` ×2 (`scoring.chunk`) |
| `results` | merit, revisions, publication gate and schedule | Owns the public truth (revisions) and the publication process. | — |
| `notification` | recipients, notifications, per-channel deliveries, receipts | Talks to unreliable vendors under a global rate limit. | `notification-worker` ×2 (`notify.sms`, `notify.whatsapp`) |
| `lookup` | Redis read models only (no database) | Result day must survive the compute side being down. Stateless and replicated. | — (2 HTTP replicas) |

A worker is the **same image and code as its service**, started with `ROLE=worker` and `WORKER_QUEUES=…`. It shares the service's database (it is the same team's code) but serves no HTTP API. So a kind of worker scales with `docker compose up -d --scale scoring-worker=4`, and killing one only slows its queue. Unacknowledged messages go back to the queue, and every job is idempotent: scores by `(run, sheet)` primary key, cards by deterministic object key and version check, sends by token-then-claim, refunds by idempotency key.

**Back-pressure.** Each queue has a bounded prefetch, so a slow vendor or database makes messages wait in RabbitMQ (on disk, quorum queues) instead of piling up in memory. The SMS rate limit is global across replicas (Redis fixed window), so adding workers cannot flood the vendor. A vendor 429 or 503 is a definite "not accepted" and is retried with back-off. A timeout is "unknown" and is never re-sent on the same channel.

**Long-running processes** (revised key → re-score → re-normalise → republish) are chained by events, and each step is idempotent and resumable:
- `publishKey` creates the run and its chunk jobs in one transaction.
- The last chunk completes the run and supersedes older runs.
- Normalisation runs once every shift has a completed run.
- `results` receives the normalisation and runs the publication gate.

A crashed worker leaves its chunk unacknowledged, so another worker repeats it: scenario 11, `attempts = 2`, and the scores are identical. A failed gate leaves the revision unpublished with the reason visible to the admin.

---

## 5. Decision records

Short records of the decisions that shaped the build.

**ADR-1. Invariants live in Postgres constraints.**
- *Context:* every invariant must hold "under any concurrency, retry, restart or reordering".
- *Decision:* every invariant has a unique index, a partial unique index, a primary key or a guarded state transition (`UPDATE … WHERE status = …`) backing it. Code paths are the first line of defence; the constraint is the guarantee.
- *Consequence:* some handlers end in `ON CONFLICT DO NOTHING` and check the row count instead of reading first.

**ADR-2. Transactional outbox and inbox on every service.**
- *Context:* "a service's state and the events it announces must never disagree, even if it crashes between the two".
- *Decision:* events and jobs are rows written in the business transaction, then relayed. Consumers dedupe in the same transaction as their changes.
- *Consequence:* at-least-once delivery with effectively-once effects, at the cost of a relay loop and table growth (to be pruned in production).

**ADR-3. RabbitMQ for both events and work.**
- *Decision:* topic exchange for events, direct exchange plus quorum queues for jobs, TTL retry tiers, a DLX per queue, `x-delivery-limit`.
- *Rejected:* Kafka (no per-message retry or DLQ; partitions add operational weight for this volume) and Redis queues (not a durable pub/sub broker).

**ADR-4. One database per service, enforced by roles.**
- *Decision:* one Postgres server, one database and one role per service; a read-only checker role for tests.
- *Consequence:* there are no cross-service joins. Services keep the copies they need from events (admitcard's candidate copy, allocation's eligibility copy, notification's recipients).

**ADR-5. Allocation is a pure function; the commit is a separate step.**
- *Decision:* `allocate(candidates, seats)` sorts its inputs and is deterministic, and its output hash is stored. A DRY_RUN computes and records; a COMMIT writes seat assignments in one transaction.
- *Consequence:* scenario 2 proves determinism by rerunning and comparing hashes. Cancellation and late placement reuse the same function on the free seats only, so the same rules apply everywhere.

**ADR-6. Versioned admit cards with an inputs hash.**
- *Decision:* a card version is the hash of what is printed on it. A changed input supersedes the previous version in the same transaction as the change, and queues the new version on the urgent queue.
- *Consequence:* a stale card is invalid the moment its input changes, not when the new PDF is ready. The QR code checks live status.

**ADR-7. Keys and normalisations are data.**
- *Decision:* key versions are immutable rows (a trigger rejects updates). Scoring runs reference a key version. Normalisation versions reference the runs they used and carry a file checksum.
- *Consequence:* invariant 5 is a chain of foreign references. The "why did my marks change" view is a diff between two key versions.

**ADR-8. Results are served from a read model that only the clock unlocks.**
- *Decision:* `results` stages a revision into Redis through `lookup` *before* the publication minute. `lookup` decides visibility by `publishAt ≤ clock.now(exam)`.
- *Consequence:* at the announced minute nothing needs to happen, so it happens for everyone at once. Lookups keep working with every compute service stopped (scenario 12).

**ADR-9. Notifications: take a token before claiming; never resend on an unknown outcome.**
- *Context:* the SMS vendor silently drops about 2% of messages, and WhatsApp receipts are late.
- *Decision:* the per-channel delivery row is unique. The rate-limit token is taken before the QUEUED→SENDING claim, so a claimed message is never held back. A timeout is UNKNOWN and is never re-sent on that channel. A missing receipt by the channel deadline moves to the other channel.
- *Consequence:* at most one per channel per notification, by construction. The price is that a few candidates get the message on both channels.

**ADR-10. Money flows reuse one capture function.**
- *Decision:* callbacks and status reconciliation both call `applyCapture` under the order's row lock. Objection fees reuse the exam-fee machinery (`purpose = OBJECTION`, `ref = objectionId`). Refunds use a stored refund id as the idempotency key on every attempt.
- *Consequence:* scenario 9's faults — duplicate callbacks, double clicks, refund answers lost after processing, refunds failing with 503 — all end in exactly one charge and at most one refund.

**ADR-11. Scenarios are code, shared by tests and runner.**
- *Decision:* each scenario is a module in `tools/runner/src/scenarios`. The CLI (`scenario <id>|all --seed N`) and the vitest suite run the same modules, and every run ends with the invariant checker.
- *Consequence:* "covered by an automated test" and "runnable on demand against the live system" are the same thing.

**ADR-12. Controllable time.**
- *Decision:* a per-exam clock offset in Redis. All business time reads it, so it can be told to move.
- *Consequence:* scenario 1's "an hour late" callback and scenario 12's publication minute run in seconds.

---

## 6. Scenarios

Run any scenario with `docker compose --profile tools run --rm runner scenario <id> --seed 42`. Each run creates a fresh exam, injects the faults, then checks every invariant. The numbers are from runs on one laptop (10 cores, 16 GB, Docker Desktop) at the default scale (1% of 9 lakh = 9,000 applicants unless stated).

| # | Scenario | Status | Evidence (latest run) |
|---|---|---|---|
| 1 | Gateway times out, success callback twice, one an hour late | **Pass** | 3 concurrent checkouts → 1 order. Fee PAID once. The held callback is released after the exam clock moves 1 h: a no-op. Reconciliation agrees. 1 ledger charge. |
| 2 | Allocation for 9 lakh: no overfill, accessibility met, rerun identical | **Pass** | The allocation worker is killed mid-commit and the job is retried. A dry rerun gives the identical output hash, and a second commit is refused. Invariants 2 and 3 checked against the database. The pure allocator places the full 9 lakh in memory in a unit test (`allocate.test.ts`). |
| 3 | A 900-candidate centre cancels | **Pass** | 900 moved to the district standby (all first preference). 0 other candidates disturbed. Replacement cards ready in 11.7 s. Old QR codes say REPLACED. Each moved candidate told once (0 on two channels). |
| 4 | Admit cards for everyone; worker killed halfway | **Pass** | 8,849 cards in 59 s (≈150/s, 2 workers). A worker crashes halfway, between writing the PDF and marking it READY. No gaps, no duplicates: one READY card per eligible candidate, object keys unique. |
| 5 | Photo updated after the card | **Pass** | Only that card is regenerated. It was READY in 291 ms on the urgent queue, while 4,473 bulk cards were still pending. The old version's QR says REPLACED. |
| 6 | Thousands download while generation runs | **Partial** | Card status shows queue position and ETA from the read model. No dedicated load scenario. |
| 7 | Upload breaks halfway and resumes; a batch uploaded twice | **Pass** | The hub breaks after 59 of 120 sheets and resumes with the 61 missing. A batch is uploaded three times: 240 duplicates counted, not stored. Every sheet stored and accepted once (invariant 4). |
| 8 | 3,000 unreadable sheets go to people | **Partial** | Low-confidence reads go to a review queue (claim with lease, reviewer page); scoring of other sheets doesn't wait; a shift closes only when its reviews are done. No scenario module at 3,000 sheets. |
| 9 | 12,000 objections paid for; upheld refunded exactly once | **Pass** | See §6.1. |
| 10 | Revised key changes 3 answers and drops 1 | **Pass** | All 2,951 shift-2 sheets rescored, equal to an independent recompute. Shift-2 mean went from 92.76 to 90.85, and normalisation was recomputed. A sample candidate's explanation: Q10 −0.25→1.00, Q20 and Q30 1.00→−0.25, Q40 dropped 0→1.00 (raw −0.25, normalised +1.30). |
| 11 | Scoring worker crashes mid re-score | **Pass** | Re-scoring 2,956 sheets in 3 chunks. The worker process dies on chunk 1, which is attempted twice. The run finishes, and every sheet matches the oracle; none is scored twice. |
| 12 | Results at the announced minute; lookups survive scoring down | **Pass** | The gate first refuses (shift not closed). The revision is staged and loaded. Nobody (328 sampled) sees anything at T−2 s, and everybody sees their result at T. Survival with scoring down was measured with the load test while `evaluation`, `scoring-worker` and `results` were stopped (operations.md). |
| 13 | 9 lakh SMS at 100/s, 2% silently dropped | **Pass** (scaled) | 4,422 candidates notified in 71 s. Peak 91 SMS/s, vendor throttled 0. All 33 silently dropped SMS caught and sent on WhatsApp. Invariant 9 holds by handset logs. |
| 14 | Corrected revision after publication; departments notified | **Not done** | Revisions are numbered with reasons, and a staged revision can be replaced. Department delivery is not built (see §7). |
| 15 | Attendance hours late and out of order; absent candidate's sheet flagged | **Partial** | Sheets wait for attendance and are flagged, not scored, when the candidate is ABSENT. Out-of-order device records settle by (sequence, time), and the random-sequence test exercises this. **Gap:** an ABSENT correction arriving after the sheet was accepted does not withdraw it (§7.1). No scenario module. |
| 16 | A corrupt sheet image | **Pass** | Set aside as CORRUPT in 13 s while the 1,181 sheets behind it were accepted. Operator alerted ("cannot be decoded; ask the hub to rescan it"). The rescan is accepted, the shifts close, and the DLQ is empty. |
| 17 | An event changes shape; old and new versions side by side | **Pass** (on demand) | `allocation.seat_assignment_changed` v2 replaces `urgent` with `priority`. Started with `compose.mixed-versions.yml`, which pins `allocation-worker` (old producer) and `scan` (old consumer) to v1. 2,950 bulk events published as v1 only; the new admit-card service upcasts them and generates every card. A centre cancellation by the new allocation api publishes 18 moves as v1 and v2 under one event id. The old scan applies v1 only (2,968 = 2,950 + 18, each once); admit-card applies each event once, whichever copy came first. 0 dead letters. The 18 v2 copies wait on scan's v2 queue; after scan is unpinned they drain as duplicates. Not in `scenario all`, because it needs the pinned processes. |
| 18 | Merit list deleted and rebuilt | **Pass** | After publication the merit list is deleted (fault switch). `results` rebuilds it only from its own inbox history (applications, normalisation announcements) and the checksummed normalisation file, with the same pure ranking function. 2,950 rows rebuilt in 1.5 s, identical row for row to the list read before the delete, and the rendered file's sha256 equals the published content hash. A second rebuild changes nothing. 25 lookups during the outage all answered (read model). |

**Random action sequences** (`tools/runner/test/*.property.e2e.test.ts`, fast-check against the live stack):
- **Invariant 1:** concurrent checkouts, duplicate and delayed callbacks, timeouts, in random order.
- **Invariants 2, 3 and 4:**
  - Random sequences of: application batches (some re-sent), dry runs, commits (repeated), centre cancellations, late applicants after the commit, hub uploads (normal, twice, two at once, broken off and resumed), and attendance (some absent, some out of order).
  - Invariants 2 and 4 are checked after every action, while work is still in flight. Invariant 3 is checked once the system has settled.
  - 6–10 runs per seed pass.

### 6.1 Scenario 9 in detail

12,000 objections from about 6,000 candidates, each ₹100.
- **Gateway faults:** every callback is sent twice, and 5% of candidates press "pay" twice at once.
- **Final keys:** each shift's final key changes 3 answers, accepts a second answer on 1 question, and drops 1.
- **Late payers:** 3% pay only after the final key (judged on arrival), and 3% never pay.
- **Refund faults:** the gateway loses 20% of refund responses *after processing them* and fails 10% with 503.
- **Later correction:** a later correction to shift 1's final key upholds objections that had been rejected.

The runner decides each objection's expected outcome by its own rule and compares every one. The invariant checker then compares the gateway's own refund records, the ledger and the evaluation decisions:
- each objection captured at most once;
- each upheld objection refunded exactly once at the gateway and once in the ledger;
- nothing else refunded.

Latest run (seed 42, in the full `scenario all` run):

| Measure | Value |
|---|---|
| Objections filed | 12,000 from 6,004 candidates in 15 s |
| Paid on time | 11,310 in 53 s, including 558 double clicks (one order each, one capture each) |
| Paid after the final key | 326 (judged on arrival) |
| Never paid | 364 (never judged, never refunded) |
| Upheld | 3,413, of which 114 were upheld by the later correction |
| Rejected | 8,223 |
| Refunds that needed a retry | 919 (lost answers and 503s). All finished 14 s after the decisions. |
| Money | ₹11,63,600 charged; ₹3,41,300 refunded = 3,413 × ₹100 |
| Invariant 1 | 11,636 objection fees captured once each; 3,413 upheld objections refunded exactly once at the gateway and in the ledger |

---

## 7. Known bugs and limitations

Honest list, roughly by importance.

1. **A late ABSENT correction does not withdraw an already accepted sheet (bug).**
   - *What works:* attendance is last-writer-wins by (device sequence, time), so records arriving out of order settle correctly. A sheet waits (AWAITING_ATTENDANCE) until its candidate has any mark.
   - *The bug:* if the first record says PRESENT and the sheet is accepted, a later correction to ABSENT only updates the attendance row. The sheet stays accepted and scored.
   - *The fix* (designed, not built): hold acceptance until the centre-shift attendance is closed by the device's final sequence number with no gaps, and on a change after acceptance, withdraw the sheet (`scan.sheet_withdrawn`) so evaluation drops its scores.
   - This is why scenario 15 is only partial.
2. **Department delivery is not built** (selection to posts, signed webhooks, pull feed, department simulator). This also leaves scenario 14 incomplete. The planned contract is in events.md and openapi.yaml (marked planned).
3. **Scenario 17 runs on demand only.** It needs two processes restarted with `compose.mixed-versions.yml` (`docker compose -f docker-compose.yml -f compose.mixed-versions.yml up -d allocation-worker scan`), so `scenario all` leaves it out. Only one event has a v2 so far.
4. **No application closing window.** Applications are accepted until allocation; a late one is placed on a free seat or raises an alert.
5. **Sheets accepted after a scoring run was cut** are not added to that run (the `scoring.sheet` queue is declared but unused). The shift gate makes this safe: a shift can't close while sheets are pending, and a later key version rescores everything. But a late sheet after closure needs a new key version to be scored.
6. **The provisional result isn't shown to candidates.** The C7 default allows showing their own provisional raw marks; only the explanation after the final key is built.
7. **Old exams created before a contract change** can dead-letter events their consumers now expect (for example notifications planned for revisions of exams seeded before the notification service subscribed). A fresh stack has none.
8. **The outbox and inbox tables are never pruned.** Production needs a retention job after archiving.
9. **Not deployed at a public URL.** The stack runs from a fresh clone with one command. operations.md §1.2 lists the deployment steps.
10. **Test-only switches** (`ALLOW_CLOCK_CONTROL`, `ALLOW_FAULTS`, admin-issued test candidate tokens) default to on, so scenarios can run against any environment. A real deployment turns them off.
11. **Single Postgres, RabbitMQ and Redis nodes** in compose. operations.md describes the production shape.
12. **Smaller gaps found in review:**
    - An event of an unknown version goes to the DLQ with an alert; there is no separate "parked" queue.
    - There is no DLQ replay tool (replay by hand through the RabbitMQ UI).
    - A durable timer that fails 10 times is marked failed without an alert.
    - The `FEE_DOUBLE_CAPTURE` alert is published from inside the transaction, so it could fire for a transaction that then rolls back. The ledger row is still correct.
    - `payment.refund_completed` and `allocation.run_committed` have no consumer yet.
13. **Scale.** Scenarios run at 1% scale by default (`SCENARIO_SCALE`). The allocator is proven at full scale in memory. The DB-backed paths have been run up to the sizes listed above, not at 9 lakh.

---

## 8. Where I used AI and how I checked it

I built this with Claude Code (Claude Opus) as a pair programmer.
- **What it did:** most code; first drafts of tests, simulators and documents.
- **What I did:** the plan, the decisions above and the review.

**How the output was checked:**
- **Invariants are checked from outside.** The scenario runner and checker use only public HTTP interfaces and a read-only database role, and compare against independently written oracles. Examples: the runner's own scoring function for scenarios 10 and 11, its own objection rule for scenario 9, vendor handset logs for invariant 9, the gateway simulator's own capture and refund records for invariant 1. A service that agrees with itself is not taken as evidence.
- **Random action sequences** (fast-check) found real bugs that hand-written cases missed. For example, candidates who became eligible after the commit had no seat, which led to the late-placement path.
- **Failure injection everywhere.** Each simulator has fault switches, and scenarios kill workers mid-run.
- **I ran every scenario in this document** and recorded the numbers from those runs. Where something is partial or missing it says so above. Generated code that failed typecheck, tests or a scenario was fixed until it passed, not bypassed.
- **Bugs found this way during the build:**
  - two SMS rate-limit bugs, both caught by the vendor simulator's throttle counter:
    - a claim taken before the token;
    - a fixed one-second counter, which let bursts either side of a second boundary exceed 100/s in the vendor's own window. It was replaced by evenly spaced global slots, run at 90/s;
  - receipt webhooks rejected because the body was parsed before the HMAC check;
  - a reissue dedupe key that collapsed to a constant (`card::v`), which would have suppressed notifications;
  - stale merit ranks after the tie rule changed;
  - found by the agents that wrote events.md and openapi.yaml, while checking the docs against the code:
    - the read-model inbox was marked before its handler ran, so a failed revision load would never have been retried;
    - scan's raw-body route pattern also caught the reviewer's JSON answers.

    Both are fixed.
