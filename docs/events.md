# Events and queues

This document covers every event and work queue in ParikshaHub: message shapes, versions, producers, consumers and retry rules. It also covers how a recruiting department will verify and recover notifications, and how vendor callbacks are authenticated.

Sources of truth (if this document and the code disagree, the code wins):

| What | Where |
|---|---|
| Event catalogue (schemas, versions, producers) | `packages/contracts/src/events.ts` |
| Exchanges, retry tiers, subscriptions, work queues | `packages/contracts/src/topology.ts` |
| Envelope | `packages/contracts/src/envelope.ts` |
| Outbox, relay, inbox, consumer and retry logic | `packages/common/src/outbox.ts`, `inbox.ts`, `broker.ts`, `service.ts` |
| Durable timers on the exam clock | `packages/common/src/scheduler.ts` |

---

## 1. Overview

### Exchanges and queues

All of the topology is declared by every process at boot (`declareTopology`, idempotent), so a producer never publishes into a queue that does not exist yet.

| Exchange | Type | Routing key | Bound queues |
|---|---|---|---|
| `events` | topic | `<type>.v<N>`, e.g. `payment.fee_cleared.v1` | `<service>.<type>.v<N>`: one queue per (consumer service, event type, version) |
| `work` | direct | the queue name, e.g. `scan.read` | the work queue of the same name (competing workers) |
| `retry.1s`, `retry.5s`, `retry.30s`, `retry.2m`, `retry.5m` | fanout | (ignored) | queue `retry.<tier>` with `x-message-ttl` = the tier; expired messages dead-letter through the default exchange back to the original queue |
| `dlx` | direct | `<queue>.dlq` | `<queue>.dlq` |

Every consumer queue (event queue or work queue) is a durable quorum queue with:
- `x-dead-letter-exchange: dlx`, `x-dead-letter-routing-key: <queue>.dlq`;
- `x-delivery-limit: 10`, a broker-side backstop against redelivery loops.

Messages are published persistent, with publisher confirms and `mandatory: true`.

### Delivery guarantees

| Side | Mechanism | Guarantee |
|---|---|---|
| Producer | **Transactional outbox.** `emitEvent` / `emitEvents` / `enqueueJobs` insert rows into the service's `outbox` table in the same transaction as the state change, then `pg_notify('outbox')`. | An event or job exists if and only if the state change committed. |
| Relay | One loop in each process: `select … where published_at is null order by id limit 500 for update skip locked`, publish with confirms, then mark `published_at`. Wakes on NOTIFY and polls every 500 ms. Several replicas can relay at once. | At-least-once. A crash between the broker confirm and the update publishes the batch again. |
| Consumer (services with a database) | **Inbox.** `claimInbox` inserts `(consumer, eventId)` into `inbox` with `ON CONFLICT DO NOTHING`, in the same transaction as the handler's writes. A conflict means the event was already applied, and the handler is skipped. | Effectively-once processing. |
| Consumer (`lookup`, no database) | Redis key `inbox:<consumer>:<eventId>` (7-day TTL), written only **after** the handler succeeded, so a failed or interrupted apply is redone on retry. This is an optimisation only: the lookup writes are versioned and idempotent by construction. | Idempotent apply. |
| Work-queue handler | No inbox. Every handler is idempotent on its own state (see section 5). | Effectively-once. |

Outbox rows are never deleted: the outbox is also the service's event history and its trace source. Inbox rows keep the payload, so a consumer can rebuild its own projections without asking anyone.

### Ordering

There is **no ordering guarantee** across or within queues. Retries come back behind newer messages, prefetch allows several messages in flight at once, and several relays can publish concurrently. Consumers cope in two ways:

- **State-based events with a version, applied last-writer-wins.** The consumer upserts with `… on conflict do update … where stored_version < incoming_version`. This covers `application.submitted` (`version`), `application.photo_updated` (`photoVersion`), `allocation.seat_assignment_changed` (`assignmentVersion`) and `admitcard.status_changed` (`version`×10 + status rank). The envelope's `aggregateVersion` carries the same number.
- **Causal dependencies are retried, not assumed.** A handler that needs a fact that has not arrived yet throws a transient error, and the retry tiers redeliver it later. Examples: notification gets `results.revision_published` before `results.revision_staged`; payment gets `evaluation.objection_decided` before its own capture is recorded; notification gets `admitcard.reissued` before the candidate's contact details.

### Claim checks

Bulk data never travels on the broker. The producer writes the file to object storage, and the event carries `{ objectKey, sha256, count }`. The consumer downloads the file, checks the SHA-256 and the line count, and fails (and so retries) on a mismatch.

| Event | File |
|---|---|
| `evaluation.normalisation_computed` | NDJSON of normalised marks, bucket `exports` |
| `results.revision_staged` | NDJSON of the published result documents, bucket `exports` |
| `scan.sheet_accepted` | `imageKey` and `imageSha256` reference the sheet image in bucket `sheets`. The 150-character answer string is inline. |
| `application.photo_updated` | `photoKey` and `photoSha256` reference the photo in bucket `photos` |

### Tracing

Each envelope carries a `traceId`, and each outbox row stores it. A consumer runs its handler with `{ traceId, causationId: eventId, examId }` restored, so everything it emits continues the same trace. The relay also sets the AMQP headers `x-trace-id` and `x-version`. `GET /api/admin/trace/:traceId` merges every service's outbox, inbox, timer and worker records into one timeline.

---

## 2. Envelope

One shape for every message on the broker, both events and jobs (`envelopeSchema`):

| Field | Type | Meaning |
|---|---|---|
| `eventId` | uuid (v7) | Unique per logical message. It is the **same across the version copies** of a dual-published event, so an inbox applies the event once. For a job, this is the job id. |
| `type` | string | Event type (e.g. `payment.fee_cleared`). For a job, the queue name. |
| `version` | int ≥ 1 | Payload schema version. Jobs are always 1. |
| `examId` | string, nullable | Exam the message belongs to. Every domain event sets it. `platform.ping` and broker-raised `ops.alert` do not. |
| `aggregateId` | string, nullable | Entity the event is about (candidate id, sheet id, run id, revision number, …). |
| `aggregateVersion` | int, nullable | Version of that entity, for last-writer-wins. Set on application, photo, seat and card events. |
| `occurredAt` | ISO-8601 | When it happened, **on the exam clock** (`clock.now(examId)`), so fast-forwarded scenarios stay consistent. |
| `producer` | string | `SERVICE_NAME` of the emitting process. |
| `traceId` | 32 hex | Trace the message belongs to. |
| `causationId` | string, nullable | `eventId` of the message whose handler emitted this one. |
| `payload` | object | Validated against the schema for (`type`, `version`). |

AMQP message properties: `messageId` (unique per broker message, so it differs between version copies), `type`, `contentType: application/json`, and the headers `x-trace-id` and `x-version`. Retries add `x-attempt` and `x-last-error`. Dead-lettering adds `x-original-queue`, `x-error`, `x-failed-at` and `x-attempts`.

---

## 3. Versioning and evolution

Rules (header of `events.ts`):

1. **Additive change** (a new optional field): keep the same version. Readers ignore unknown fields: zod object schemas strip them.
2. **Breaking change**: add a new version. During the migration window, the producer publishes every version listed in `publish`, each on its own routing key `<type>.v<N>`. Older versions are built from the latest one with `downcast`. All copies share one `eventId`.
3. New consumers read vN+1 and **upcast** older copies (`upcast[n]` turns vN into vN+1). Old consumers keep reading vN.
4. Each consumer's inbox, keyed by `(consumer, eventId)`, applies the event once, whichever copy arrives first.
5. Old schemas and upcasters stay in the catalogue after the window closes, so history in outboxes and inboxes can still be read.

Mechanics in the code:
- **Queues.** `declareTopology` creates and binds `<service>.<type>.v<N>` for **every known version** of every subscribed type, so the vN+1 queues exist as soon as any process running the new contracts boots.
- **Consumers.** A process consumes every known version up to `latest`. It parses each copy with its own version's schema, then converts it to `latest` (`convertPayload`) before calling the handler.
- **`CONTRACT_PINS`.** `CONTRACT_PINS="type@maxVersion,…"` makes a process behave like an older build for those types. It consumes only queues with versions ≤ the pin, and its handler receives that version. Use it to run old and new consumer builds side by side.
- **Payload that fails its schema, or an unknown version** on a queue: `PermanentError`. The message goes straight to the DLQ with an `ops.alert` (see section 6). PLAN.md describes a separate `<queue>.parked` queue for unknown versions. **That queue is not implemented.**
- **Copies for a version a consumer does not read yet** (e.g. it is pinned to v1) wait in that consumer's `.v2` queue. When the consumer is upgraded, it drains the queue and its inbox skips copies it already applied through v1.

### Worked example (built): `allocation.seat_assignment_changed` v2

v2 replaced the boolean `urgent` with `priority: 'URGENT' | 'NORMAL'`. This is a breaking change: a v1 reader would not find `urgent`.

1. **Contracts** (`packages/contracts/src/events.ts`):
   - The v2 schema is v1 without `urgent`, plus `priority`.
   - `upcast[1]` maps `urgent` → `priority`, and `downcast[2]` maps it back.
   - `latest: 2`, `publish: [1, 2]`.
   - A unit test checks the round trip (`events.test.ts`).
2. **Producer.** `allocation` builds v2 payloads. `emitEvent` validates against v2 and writes two outbox rows with the same `eventId`: the downcast v1 copy on `…changed.v1` and the v2 copy on `…changed.v2`. The `admitcard.…v2` and `scan.…v2` queues are declared at boot.
3. **Old builds next to new ones.** `CONTRACT_PINS=allocation.seat_assignment_changed@1` makes a process behave like a build that only knows v1:
   - as a **producer**, it publishes v1 only, so new consumers must upcast its events;
   - as a **consumer**, it reads only the v1 queue, and its v2 queue fills up in the meantime.

   `compose.mixed-versions.yml` runs `allocation-worker` (the bulk commit) and `scan` this way, while `allocation` (api) and `admitcard` run the new build.
4. **Scenario 17 checks the mixed fleet:**
   - bulk events go out as v1 only, and cancellation moves as v1 + v2;
   - admit cards are generated (from upcast v1) and reissued;
   - the old `scan` keeps its roster right from v1;
   - each consumer applied each event exactly once;
   - nothing went to a DLQ;
   - the v2 copies wait in `scan…v2` for scan's upgrade.
5. **Upgrade a consumer.** Remove the pin (`docker compose up -d scan`). It reads both queues, drains the waiting v2 copies, and its inbox skips the ones it already applied through v1. In the run recorded in solution.md, scan's 18 waiting v2 copies drained this way with 0 dead letters.
6. **Close the window.** When no process is pinned to v1, set `publish: [2]`. Keep the v1 schema and its upcaster so history can still be replayed.

---

## 4. Event catalogue

Every event is at **v1** (`latest: 1`, `publish: [1]`), except `allocation.seat_assignment_changed`, which is at **v2** and still publishes v1 (`publish: [1, 2]`). Routing key `<type>.v<N>`; consumer queue `<consumer>.<type>.v<N>`.

Summary:

| Event | Producer | Consumers |
|---|---|---|
| `application.submitted` | application | payment, allocation, admitcard, results, notification |
| `application.photo_updated` | application | admitcard |
| `payment.fee_cleared` | payment | allocation |
| `payment.objection_fee_paid` | payment | evaluation |
| `payment.refund_completed` | payment | *(none)* |
| `allocation.seat_assignment_changed` | allocation | admitcard, scan |
| `allocation.run_committed` | allocation | *(none)* |
| `admitcard.status_changed` | admitcard | lookup |
| `admitcard.reissued` | admitcard | notification |
| `scan.sheet_accepted` | scan | evaluation |
| `scan.shift_closed` | scan | results |
| `evaluation.scoring_run_completed` | evaluation | results |
| `evaluation.objection_created` | evaluation | payment |
| `evaluation.objection_decided` | evaluation | payment |
| `evaluation.normalisation_computed` | evaluation | results |
| `results.revision_staged` | results | notification, lookup |
| `results.revision_published` | results | notification |
| `platform.ping` | gateway | every service except gateway |
| `ops.alert` | any | notification |

### `application.submitted` v1

- **Producer:** application. Emitted on `POST /exams/:examId/application` and, once per inserted row, on the admin bulk import. A duplicate application is refused (409) and emits nothing.
- **Envelope:** `aggregateId` = candidateId, `aggregateVersion` = application `version`.
- **Kind:** state-based; carries the full application.

| Field | Type | Meaning |
|---|---|---|
| `applicationId` | uuid | Application id |
| `candidateId` | uuid | Candidate (also the JWT subject). The roll number is derived from it. |
| `name` | string | Full name |
| `dob` | `YYYY-MM-DD` | Date of birth (result lookup, merit tie-break) |
| `phone` | string | Mobile number for SMS and WhatsApp |
| `whatsappOptIn` | boolean | Candidate accepts WhatsApp messages |
| `districtPrefs` | string[3] | Exam district preferences, in order |
| `accessibility` | `{ groundFloor: boolean, scribe: boolean }` | Seat needs |
| `deptPrefs` | string[] | Recruiting department preferences |
| `feeWaiver` | boolean | Fee is waived |
| `submittedAt` | ISO-8601 | Submission time (exam clock); the allocation priority order |
| `version` | int > 0 | Application version; consumers keep the highest |

| Consumer | What it does |
|---|---|
| payment | Opens the fee account (`UNPAID`, or `WAIVED` if `feeWaiver`), insert-once. A waived account emits `payment.fee_cleared` (mode `WAIVED`) in the same transaction. |
| allocation | Upserts the candidate if `version` is newer. If the allocation is already committed, places the candidate late (`placeLate`). |
| admitcard | Upserts the name if `version` is newer. After card release, regenerates that card on the urgent queue (`DETAILS_CHANGED`). |
| results | Upserts roll number, name and DOB if `version` is newer (merit and gate inputs). |
| notification | Upserts the recipient (phone, WhatsApp opt-in) if `version` is newer. |

### `application.photo_updated` v1

- **Producer:** application, on `PUT /exams/:examId/application/photo`. A row lock makes concurrent uploads get consecutive versions.
- **Envelope:** `aggregateId` = candidateId, `aggregateVersion` = `photoVersion`.

| Field | Type | Meaning |
|---|---|---|
| `applicationId` | uuid | Application |
| `candidateId` | uuid | Candidate |
| `photoKey` | string | Object key in bucket `photos` (`<exam>/<candidate>/v<n>.<ext>`) |
| `photoSha256` | hex | SHA-256 of the photo |
| `photoVersion` | int > 0 | Only increases; consumers keep the highest |

| Consumer | What it does |
|---|---|
| admitcard | Keeps the highest `photoVersion`. After release, supersedes the current card and queues a new version on `admitcard.generate.urgent` (`PHOTO_CHANGED`). |

### `payment.fee_cleared` v1

- **Producer:** payment. Emitted once per candidate: on capture of the exam-fee order (`applyCapture`), or when a waived fee account is opened. The ledger's unique `FEE_CHARGE` per candidate and the order's absorbing `SUCCEEDED` state make it once-only.
- **Envelope:** `aggregateId` = candidateId.

| Field | Type | Meaning |
|---|---|---|
| `candidateId` | uuid | Candidate |
| `applicationId` | uuid | Application |
| `mode` | `PAID` \| `WAIVED` | How it was cleared |
| `orderId` | uuid \| null | Paying order; null when waived |
| `amountPaise` | int ≥ 0 | Amount charged (0 when waived) |
| `clearedAt` | ISO-8601 | Exam clock |

| Consumer | What it does |
|---|---|
| allocation | Records the clearance (insert-once; the candidate becomes eligible). If the allocation is already committed, seats the candidate on a free seat (`placeLate`). If none fits, raises `ops.alert` `NO_SEAT_FOR_LATE_CANDIDATE`. |

### `payment.objection_fee_paid` v1

- **Producer:** payment, on capture of an objection order. Emitted once per objection (one `OBJECTION_CHARGE` per objection in the ledger).
- **Envelope:** `aggregateId` = objectionId.

| Field | Type | Meaning |
|---|---|---|
| `objectionId` | uuid | Objection |
| `candidateId` | uuid | Candidate |
| `orderId` | uuid | Paying order |
| `amountPaise` | int > 0 | Fee (₹100 = 10000) |
| `orderedAt` | ISO-8601 | When the order was opened (exam clock). An order opened inside the window counts. |
| `paidAt` | ISO-8601 | Capture time (exam clock) |

| Consumer | What it does |
|---|---|
| evaluation | Moves the objection `AWAITING_PAYMENT → PAID` (no-op if already paid). If the shift's final key is already out, judges it immediately, which emits `evaluation.objection_decided`. |

### `payment.refund_completed` v1

- **Producer:** payment, when the `payment.refund` job gets the gateway's answer and marks the refund `DONE`. Emitted once per objection (the refund is unique per objection).
- **Envelope:** `aggregateId` = objectionId.

| Field | Type | Meaning |
|---|---|---|
| `objectionId` | uuid | Objection |
| `candidateId` | uuid | Candidate |
| `refundId` | uuid | Our refund id (also the gateway idempotency key) |
| `gatewayRefundId` | string | Gateway's refund id |
| `amountPaise` | int > 0 | Refunded amount |

**Consumers:** none.

### `allocation.seat_assignment_changed` v2 (v1 still published)

- **Producer:** allocation. Emitted in three cases:

  | Case | `reason` | `assignmentVersion` | v2 `priority` (v1 `urgent`) |
  |---|---|---|---|
  | Allocation run commit (one event per candidate, multi-row outbox insert) | `INITIAL` | 1 | `NORMAL` (false) |
  | Late-eligible candidate placed after the commit | `INITIAL` | 1 | `URGENT` (true) |
  | Centre cancellation (one event per moved candidate) | `CENTRE_CANCELLED` | previous + 1 | `URGENT` (true) |

- **Envelope:** `aggregateId` = candidateId, `aggregateVersion` = `assignmentVersion`.
- **Kind:** state-based; consumers keep the highest `assignmentVersion`.

| Field | Type | Meaning |
|---|---|---|
| `candidateId` | uuid | Candidate |
| `assignmentVersion` | int > 0 | Only increases |
| `seat.centreId` | string | Centre |
| `seat.centreName` | string | Centre name |
| `seat.district` | string | District |
| `seat.shift` | 1–3 | Shift |
| `seat.seatNo` | int > 0 | Seat number in the centre and shift |
| `seat.groundFloor` | boolean | Ground-floor seat |
| `seat.scribeRoom` | boolean | Scribe room |
| `reason` | `INITIAL` \| `CENTRE_CANCELLED` | Why it changed |
| `priority` (v2) | `URGENT` \| `NORMAL` | Reissues must not wait behind bulk work |
| `urgent` (v1 only) | boolean | The same, in v1: `priority === 'URGENT'` |

| Consumer | What it does |
|---|---|
| admitcard | Upserts the seat if `assignmentVersion` is newer. After release, supersedes the current card and queues a new version on the urgent queue (`SEAT_CHANGED`). |
| scan | Upserts the seat roster (roll number → centre, shift, seat) if `assignmentVersion` is newer. Sheets are matched against this roster. |

### `allocation.run_committed` v1

- **Producer:** allocation, in the commit transaction of a non-dry-run allocation run.
- **Envelope:** `aggregateId` = runId.

| Field | Type | Meaning |
|---|---|---|
| `runId` | uuid | Run |
| `candidates` | int ≥ 0 | Candidates seated |
| `inputHash` | string | Hash of the allocator input (determinism check) |
| `outputHash` | string | Hash of the allocator output |

**Consumers:** none.

### `admitcard.status_changed` v1

- **Producer:** admitcard. `PENDING` when a reissued (urgent) card version is created; `READY` when the worker has rendered and stored the PDF.
- **Envelope:** `aggregateId` = candidateId, `aggregateVersion` = card `version`.
- **Kind:** state-based; (`version`, `status`) only moves forward.

| Field | Type | Meaning |
|---|---|---|
| `cardId` | uuid | Card version id |
| `candidateId` | uuid | Candidate |
| `version` | int > 0 | Card version |
| `status` | `PENDING` \| `READY` \| `SUPERSEDED` | Status (see the note below) |
| `centreId` | string \| null | Set when `READY` |
| `shift` | int \| null | Set when `READY` |

| Consumer | What it does |
|---|---|
| lookup | A Redis Lua script stores the card status only if `version × 10 + rank(status)` is higher than the stored value (`PENDING`=1, `READY`=2, `SUPERSEDED`=3). |

Note: `SUPERSEDED` is never emitted. Superseding happens as a bulk row update. lookup sees the newer version's `PENDING` or `READY`, which outranks the old card.

### `admitcard.reissued` v1

- **Producer:** admitcard. Emitted with `READY`, for a card version that replaced one the candidate already had (`reason` ≠ `RELEASE`).
- **Envelope:** `aggregateId` = candidateId, `aggregateVersion` = card `version`.

| Field | Type | Meaning |
|---|---|---|
| `cardId` | uuid | New card version |
| `candidateId` | uuid | Candidate |
| `version` | int > 0 | New version |
| `reason` | `PHOTO_CHANGED` \| `SEAT_CHANGED` \| `DETAILS_CHANGED` | Why it was reissued |

| Consumer | What it does |
|---|---|
| notification | Plans one `ADMIT_CARD_REISSUED` notification, deduplicated by `card:<cardId>:v<version>`, and queues its first send. If the contact details have not arrived yet, it retries. |

### `scan.sheet_accepted` v1

- **Producer:** scan. Emitted once per sheet, when a read or human-reviewed sheet matches a seated candidate who is marked present and has no other accepted sheet.
- **Envelope:** `aggregateId` = sheetId.

| Field | Type | Meaning |
|---|---|---|
| `sheetId` | string | Sheet id from the hub manifest |
| `candidateId` | uuid | Matched candidate |
| `rollNumber` | string | Roll number read from the sheet |
| `centreId` | string | Centre |
| `shift` | 1–3 | Shift |
| `answers` | string(150) | One character per question: `A`–`D`, `-` blank, `*` more than one mark |
| `imageKey` | string | Claim check: image in bucket `sheets` (content-addressed) |
| `imageSha256` | hex | Image checksum |
| `reviewed` | boolean | A person reviewed the reading |

| Consumer | What it does |
|---|---|
| evaluation | Stores the response (insert-once by sheet). It is scored when the next key version for the shift is published. |

### `scan.shift_closed` v1

- **Producer:** scan, on `POST /admin/exams/:examId/shifts/:shift/close`. Refused while any sheet of the shift is `RECEIVED`, `NEEDS_REVIEW` or `AWAITING_ATTENDANCE`. Emitted once per shift.
- **Envelope:** `aggregateId` = shift.

| Field | Type | Meaning |
|---|---|---|
| `shift` | 1–3 | Shift |
| `acceptedCount` | int ≥ 0 | Accepted sheets; the publication gate checks scored = accepted |
| `closedAt` | ISO-8601 | Close time |

| Consumer | What it does |
|---|---|
| results | Records the closure (insert-once) as a publication-gate input. |

### `evaluation.scoring_run_completed` v1

- **Producer:** evaluation, when the last chunk of a scoring run commits. The same transaction schedules a re-normalisation.
- **Envelope:** `aggregateId` = runId.

| Field | Type | Meaning |
|---|---|---|
| `runId` | uuid | Scoring run |
| `shift` | int | Shift |
| `keyVersion` | int > 0 | Answer-key version used |
| `keyStage` | `PROVISIONAL` \| `FINAL` | Key stage |
| `sheets` | int ≥ 0 | Sheets scored |

| Consumer | What it does |
|---|---|
| results | Records the completed run (insert-once) as a publication-gate input. |

### `evaluation.objection_created` v1

- **Producer:** evaluation, when a candidate files objections on the provisional key. Emitted once per new objection; repeating a filing emits nothing.
- **Envelope:** `aggregateId` = objectionId.

| Field | Type | Meaning |
|---|---|---|
| `objectionId` | uuid | Objection |
| `candidateId` | uuid | Candidate |
| `shift` | int | Shift |
| `question` | 1–150 | Question |
| `claimed` | `A`–`D` | Answer the candidate claims is correct |
| `amountPaise` | int > 0 | Fee to pay |

| Consumer | What it does |
|---|---|
| payment | Creates the objection fee record `UNPAID` (insert-once), so a checkout can be opened for it. |

### `evaluation.objection_decided` v1

- **Producer:** evaluation. Emitted when a final key is published (all paid objections of the shift are judged), or when a fee is paid after the final key is out.
- **Envelope:** `aggregateId` = objectionId.
- **Note:** an objection can be decided more than once. A `REJECTED` objection can become `UPHELD` under a later final key; `UPHELD` is final. Each decision is a separate event with its own `eventId`.

| Field | Type | Meaning |
|---|---|---|
| `objectionId` | uuid | Objection |
| `candidateId` | uuid | Candidate |
| `shift` | int | Shift |
| `question` | int | Question |
| `outcome` | `UPHELD` \| `REJECTED` | Decision |
| `keyVersion` | int > 0 | Final key version it was judged against |
| `amountPaise` | int > 0 | Fee paid |

| Consumer | What it does |
|---|---|
| payment | `UPHELD` only: creates the refund row (unique per objection) and enqueues `payment.refund`, with job id = refund id. A repeated decision finds the existing row and does nothing. If the capture is not recorded as paid yet, it retries. |

### `evaluation.normalisation_computed` v1

- **Producer:** evaluation, from the durable `evaluation.renormalise` timer, after a run completes. Emitted only when the set of latest runs per shift changed.
- **Envelope:** `aggregateId` = versionId.
- **Claim check:** NDJSON marks file in bucket `exports`.

| Field | Type | Meaning |
|---|---|---|
| `versionId` | uuid | Normalisation version id |
| `versionNo` | int > 0 | Sequential number |
| `runIds` | uuid[] | Latest completed run of every shift |
| `objectKey` | string | Marks file |
| `sha256` | hex | File checksum |
| `count` | int ≥ 0 | Lines in the file |
| `allFinal` | boolean | Every run used a FINAL key |
| `reason` | string | Why it was computed |

| Consumer | What it does |
|---|---|
| results | Records the version (insert-once). The gate later reads the file and verifies its checksum and count. |

### `results.revision_staged` v1

- **Producer:** results, when an admin stages a revision and the publication gate passes. The same transaction schedules the `results.publish` timer at `publishAt`.
- **Envelope:** `aggregateId` = revNo.
- **Claim check:** NDJSON of the result documents in bucket `exports`.

| Field | Type | Meaning |
|---|---|---|
| `revNo` | int > 0 | Revision number |
| `publishAt` | ISO-8601 | When it becomes visible (exam clock) |
| `objectKey` | string | Result file |
| `sha256` | hex | File checksum |
| `count` | int ≥ 0 | Entries |
| `reason` | string | E.g. "Final result" or a correction note |

| Consumer | What it does |
|---|---|
| lookup | Downloads the file, verifies the checksum and count, and writes each roll number's document to Redis. It marks the revision loaded last, so it becomes visible at `publishAt` on every replica. |
| notification | Records the revision (key, checksum, count) for planning on publish. |

### `results.revision_published` v1

- **Producer:** results, from the `results.publish` timer at `publishAt`. Emitted once per revision (`STAGED → PUBLISHED`).
- **Envelope:** `aggregateId` = revNo.

| Field | Type | Meaning |
|---|---|---|
| `revNo` | int > 0 | Revision |
| `publishAt` | ISO-8601 | Scheduled publish time |
| `count` | int ≥ 0 | Entries |

| Consumer | What it does |
|---|---|
| notification | Plans notifications once per revision: every candidate for revision 1, and only candidates whose result changed for later revisions. Deduplicated by `result:<exam>:rev<n>:<candidate>`. Retries if the staging event or any contact detail has not arrived. |

### `platform.ping` v1

- **Producer:** gateway, on `POST /api/admin/selftest`.

| Field | Type | Meaning |
|---|---|---|
| `note` | string | Free text (≤ 200 characters) |
| `requestedBy` | string | Admin subject |

| Consumer | What it does |
|---|---|
| all services except gateway | Log it. The inbox or trace record proves the outbox → broker → inbox path; follow it with `GET /api/admin/trace/:traceId`. |

### `ops.alert` v1

- **Producer:** any service. It is sent two ways:
  - through the outbox, inside a business transaction (scan, allocation);
  - directly from failure paths with no transaction open (`broker.alert`: DLQ, payment, notification sweep). These are best-effort, with a wall-clock `occurredAt` and no `examId`.

| Field | Type | Meaning |
|---|---|---|
| `severity` | `info` \| `warning` \| `critical` | Severity |
| `source` | string | Emitting service |
| `code` | string | Machine code (table below) |
| `message` | string | Human text |
| `details` | object, optional | Context (ids, queue, …) |

| Code | Source | Severity | When |
|---|---|---|---|
| `MESSAGE_DEAD_LETTERED` | any consumer | warning | A message was moved to a DLQ |
| `SHEET_CORRUPT` | scan | warning | A sheet image cannot be decoded; the hub must rescan |
| `NO_SEAT_FOR_LATE_CANDIDATE` | allocation | critical | A late-eligible candidate has no suitable free seat |
| `FEE_DOUBLE_CAPTURE` | payment | critical | A second capture arrived for a fee already charged; Finance must refund |
| `CANDIDATES_UNREACHED` | notification | warning | A notification failed on both SMS and WhatsApp; the helpdesk must call |

| Consumer | What it does |
|---|---|
| notification | Stores the alert in `ops_alerts`, deduplicated by `eventId`. Admins list alerts with `GET /api/notification/alerts?open=true` and acknowledge with `POST /api/notification/alerts/:eventId/ack`. |

---

## 5. Work queues

Jobs are enqueued through the outbox (`enqueueJobs`, `kind = 'job'`) in the transaction that needs them. They go to exchange `work` with routing key = queue name. The envelope `type` is the queue name, and `eventId` is the job id (stable where it matters). A process started with `ROLE=worker` consumes the queues in `WORKER_QUEUES`. Every work queue has a DLQ named `<queue>.dlq`.

| Queue | Worker process | One message is | Backoff (then DLQ) | Prefetch | Idempotency |
|---|---|---|---|---|---|
| `allocation.run` | allocation-worker | `{ runId }`, job id = runId | 5s, 30s, 2m | 1 (compose) | Skips runs already `DONE` or `FAILED`. The whole run commits in one transaction. |
| `admitcard.generate.urgent` | admitcard-worker ×2 | `{ cardIds: [one] }` for a reissue | 1s, 5s, 30s | 4 (compose) | A card is set `READY` only from `PENDING`; the PDF key is per card version. |
| `admitcard.generate.bulk` | admitcard-worker | `{ cardIds }`, a chunk of 200 for a release | 5s, 30s, 2m | **1** (queue setting) | Same as urgent. |
| `scan.read` | scan-worker ×2 | `{ examId, sheetId }` | 5s, 30s, 2m | 8 (compose) | Skips unless the sheet is `RECEIVED` and unread; row lock. A corrupt image is marked `CORRUPT` and acknowledged, not retried. |
| `scoring.chunk` | scoring-worker ×2 | `{ runId, chunkNo }`, up to 1000 sheets | 5s, 30s, 2m | 1 (compose) | Scores insert `ON CONFLICT (run, sheet) DO NOTHING`; the chunk is marked done once; chunks of a superseded run do nothing. |
| `scoring.sheet` | evaluation | (declared only) | 5s, 30s, 2m | default | **Not implemented:** no producer and no handler. |
| `payment.refund` | payment-worker | `{ refundId }`, job id = refundId | 5s, 30s, 2m, 5m | 10 (default) | The gateway idempotency key is the refund id, so a retried call returns the same refund. Marked `DONE` only once. |
| `notify.sms` | notification-worker ×2 | `{ deliveryIds }`, up to 200 | 5s, 30s, 2m | 10 (default) | Each delivery is claimed `QUEUED → SENDING` before the vendor call. A timed-out call becomes `UNKNOWN` and is never re-sent on that channel. Global rate limit: evenly spaced slots on Redis's clock (90/s by default). |
| `notify.whatsapp` | notification-worker ×2 | `{ deliveryIds }`, up to 200 | 5s, 30s, 2m | 10 (default) | Same as SMS; up to 8 sends in flight per job. |
| `results.webhook.deliver` | results | (declared only) | 5s, 30s | default | **Not implemented:** department delivery is planned (section 7). |

Event consumer queues (`<service>.<type>.v1`, 31 in total) are consumed by the `ROLE=api` process of each service, with the default backoff **5s, 30s, 2m**, prefetch `PREFETCH` (default 10) and the inbox for idempotency.

### Durable timers (not broker queues)

Waits longer than 5 minutes, and anything that must follow the controllable exam clock, live in each service's `scheduled_tasks` table instead of broker TTLs. A timer runs in its own transaction with `FOR UPDATE SKIP LOCKED`; up to 8 due timers run at once per service process. A failed timer is rescheduled with exponential backoff (5 s doubling, capped at 10 min), up to 10 attempts, then marked `failed`.

| Task | Service | Purpose |
|---|---|---|
| `results.publish` | results | At `publishAt`: mark the revision published and emit `results.revision_published` |
| `evaluation.renormalise` | evaluation | After a scoring run completes: compute a new normalisation |
| `payment.reconcile-order` | payment | Query the gateway for an order's status (covers lost or late callbacks) |

---

## 6. Retry, dead-letter and alert rules

The same rules apply to event and work queues (`startConsumer` in `broker.ts`):

| Situation | Classification | What happens |
|---|---|---|
| Handler throws an ordinary error, and a backoff tier remains | Transient | The message is republished to `retry.<tier>` with routing key = queue name and headers `x-attempt` (+1) and `x-last-error`; the original is acknowledged. After the TTL it dead-letters through the default exchange **back into the same queue only**, so other consumers of the event are unaffected. |
| Handler throws and the backoff list is exhausted | Exhausted | Dead-letter (below). |
| Handler throws `PermanentError` (bad data, a corrupt file, a payload that fails its schema, an unknown version) | Permanent | Dead-letter immediately, with no retries. |
| Envelope is not valid JSON or fails `envelopeSchema` | Permanent | Dead-letter immediately. |
| Process dies while holding the message (crash loop) | Poison | The broker redelivers with `redelivered=true`. Redeliveries are counted in Redis (`redeliveries:<queue>:<eventId>:<attempt>`, 24 h). At 5, the message is dead-lettered. The quorum queue's `x-delivery-limit: 10` is the broker-side backstop. |
| The retry or dead-letter publish itself fails (broker trouble) | — | The message is left unacknowledged and returns to the queue when the channel closes. Losing the broker connection exits the process so it restarts cleanly. |

**Dead-letter** means:
1. Publish to `dlx` with routing key `<queue>.dlq` and headers `x-original-queue`, `x-error` (≤ 1000 characters), `x-failed-at` and `x-attempts`, then acknowledge the original.
2. Raise `ops.alert` `MESSAGE_DEAD_LETTERED` (warning) with `{ queue, eventId, type }`.

Attempt budget:
- Event consumers: 4 attempts over about 2.5 minutes.
- Work queues: 1 + the length of the queue's backoff list.
- `payment.refund`: 5 attempts over about 7.5 minutes.

**After a dead-letter:** inspect the message in `<queue>.dlq` (RabbitMQ management UI), fix the cause, then move it back to the queue named in `x-original-queue`. Replaying is safe because every consumer is idempotent (inbox or state guards). There is no replay command in the repository yet. Separately, the notification sweeper re-queues SMS and WhatsApp deliveries left `QUEUED` for over 10 minutes (for example, after their job was dead-lettered during a vendor outage).

---

## 7. Department notifications

> **Status: designed, not yet implemented.** The code has no department feed, no webhook delivery and no department simulator. The `results.webhook.deliver` queue is declared in `topology.ts` but has no producer or consumer. This section is the planned contract; field names in the body may change.

### Planned design

- **Source.** Each published result revision is compared with the previous one, per department (from candidates' `deptPrefs`). A department whose selection list changed gets the next entry in its own feed, with a **per-department sequence number** `seq` (1, 2, 3, … with no gaps).
- **Push.** The results webhook worker (`results.webhook.deliver`) POSTs each entry to the department's registered URL, in `seq` order. Entry N+1 is not sent before entry N is acknowledged.
- **Pull.** The same entries can be fetched at any time from `GET /api/results/departments/me/feed?after=<seq>` (department credentials), in `seq` order.
- **Acknowledgement.** Any 2xx response acknowledges the entry. Anything else, or a timeout, is retried.
- **Retry horizon.** Retries follow the exam clock (durable timers, not broker TTLs): 1 min, 5 min, 15 min, 1 h, then hourly, for **up to 3 days**. After that the entry stays available on the pull feed.

### Request

```
POST <department webhook URL>
Content-Type: application/json
X-PH-Event-Id: <uuid>                  unique per feed entry; the same on every retry
X-PH-Seq: <integer>                    per-department sequence number
X-PH-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>

{ "seq": 42, "eventId": "…", "revNo": 2, "changes": [ … ] }   (planned body; fields not final)
```

Signature: `v1 = hex(HMAC_SHA256(departmentSecret, t + "." + rawBody))`. `rawBody` is the exact bytes of the request body. Each department has its own secret.

### Verifying a notification (receiver side)

1. Read the **raw** body. Do not re-serialise parsed JSON.
2. Parse `t` and `v1` from `X-PH-Signature`. Reject the request if `|now − t| > 300` seconds (replay window).
3. Compute the HMAC over `t + "." + rawBody` and compare it with `v1` **in constant time**.
4. Deduplicate on `X-PH-Event-Id`. A retry of an entry you already stored must still return 2xx.
5. Store the entry durably, then return 2xx.

```js
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

const SECRET = process.env.PH_WEBHOOK_SECRET;
const TOLERANCE_S = 300;

function verify(raw, header) {
  const parts = Object.fromEntries((header ?? '').split(',').map((p) => p.trim().split('=', 2)));
  const t = Number(parts.t);
  if (!parts.v1 || !Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > TOLERANCE_S) return false;
  const expected = createHmac('sha256', SECRET).update(`${t}.`).update(raw).digest();
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const app = express();
app.post('/ph-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!verify(req.body, req.get('X-PH-Signature'))) return res.status(401).end();
  const seq = Number(req.get('X-PH-Seq'));
  const eventId = req.get('X-PH-Event-Id');
  await store.saveOnce(eventId, seq, JSON.parse(req.body.toString('utf8'))); // no-op if eventId exists
  if (seq > (await store.lastContiguousSeq()) + 1) void recover();          // a gap: fetch what is missing
  res.status(204).end();
});
```

### Recovering missed notifications

- Keep `lastSeq`, the highest sequence number up to which you hold **every** entry.
- **Gap on arrival.** A push with `X-PH-Seq` > `lastSeq` + 1 means something was missed. Call `GET /api/results/departments/me/feed?after=<lastSeq>` and apply the entries in order.
- **After downtime.** On startup, and periodically (e.g. every 15 minutes), call the feed with `after=<lastSeq>` until it returns nothing new. This covers outages longer than the 3-day push window.
- The feed and the push carry the same `eventId` and `seq`, so applying an entry from both is harmless if you deduplicate on `eventId`.

---

## 8. Vendor callbacks

All vendor callbacks are authenticated with an HMAC over the **exact received bytes**: the routes use `express.raw` and check the signature before parsing. Comparisons are constant-time. Callbacks carry no timestamp, so replay protection relies on every callback being idempotent.

| Callback | Route (via gateway) | Signature header | Construction | Body | Idempotency |
|---|---|---|---|---|---|
| Payment gateway | `POST /api/payment/webhooks/gateway` | `x-gateway-signature` | hex `HMAC_SHA256(gatewaySecret, rawBody)` | `eventId`, `event` (`payment.captured` \| `payment.failed`), `orderId` (gateway order), `receipt` (our order id), `paymentId`, `amount` | Every callback is appended to `gateway_events` (audit). A capture goes through `applyCapture` under a row lock on the order: `SUCCEEDED` is absorbing, so duplicates and late callbacks are no-ops. A capture on an already-charged fee is recorded as `DUPLICATE_CHARGE` and alerted. `payment.failed` is recorded but ignored: an order counts as failed only after a status query confirms it expired. Lost callbacks are covered by the `payment.reconcile-order` timer. |
| SMS vendor | `POST /api/notification/webhooks/sms` | `x-signature` | hex `HMAC_SHA256(smsSecret, rawBody)` | `clientRef` (our delivery id), `status` (`DELIVERED` \| `FAILED` \| …), `messageId`, `channel`, `at` | A delivery is never moved back from `DELIVERED`. A late receipt still counts. An unknown `clientRef` returns `{ ok: true, known: false }`. A missing receipt makes the delivery `EXPIRED` after the timeout (SMS 600 s, WhatsApp 900 s), then the other channel is tried, then `CANDIDATES_UNREACHED`. |
| WhatsApp vendor | `POST /api/notification/webhooks/whatsapp` | `x-signature` | hex `HMAC_SHA256(whatsappSecret, rawBody)` | as SMS | as SMS |

A bad or missing signature gets 401. Outbound calls are idempotent too:
- gateway orders use the order id as the idempotency key;
- refunds use the refund id;
- SMS and WhatsApp sends carry the delivery id as `clientRef`.
