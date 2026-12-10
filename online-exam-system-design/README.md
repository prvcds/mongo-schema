# Online Exam Platform — System Design (Question Delivery & Attempt Audit Trail)

Day-15 system design artifact and runnable verification prototype for an online
exam platform handling **question delivery** and an **append-only attempt audit
trail**.

- Visual component diagram: [`docs/architecture.svg`](docs/architecture.svg)
- Runnable verification prototype: `src/` (`app.js`, `cache.js`, `store.js`, `queue.js`, `server.js`)
- Automated architecture tests: `test/architecture.test.js`

---

## 1. Component-level architecture

```text
                        ┌──────────────────────────────────────────────┐
                        │  FAILURE BOUNDARY 1: FAIL-OPEN CACHE         │
                        │                                              │
                        │   Redis Question Cache                       │
                        │   - key: exam:<examId>:questions:v1          │
                        │   - TTL: 60s + single-flight coalescing      │
                        │   - error -> bypass to DB (header: BYPASS)   │
                        └───────────────────▲──────────────────────────┘
                                            │ 1. Read-aside / coalesce
┌──────────────┐       ┌────────────────────┴────┐
│ Exam Client  │ HTTPS │ Stateless API Tier      │
│ (Browser)    │──────▶│ (ALB + N Node/Express)  │
│              │       │ - GET  /exams/:id/q..   │
│ - JWT auth   │       │ - POST /exams/:id/att.. │
│ - Idempotency│       │ - POST /attempts/:id/ev │
│   -Key       │       │ - GET  /attempts/:id/au │
└──────────────┘       └────────────────────┬────┘
                                            │ 2. Durable atomic commit
                        ┌───────────────────▼──────────────────────────┐
                        │  FAILURE BOUNDARY 2: FAIL-CLOSED PRIMARY DB  │
                        │                                              │
                        │   MongoDB Replica Set / Sharded Cluster      │
                        │   - questions (answerKey never projected)    │
                        │   - attempts (unique idempotencyKey index)   │
                        │   - audit_events (append-only, {attemptId,   │
                        │     seq} unique)                             │
                        │   - outbox (pending export rows)             │
                        │   - primary down -> HTTP 503 (retryable)     │
                        └───────────────────┬──────────────────────────┘
                                            │ 3. Outbox relay (async)
                        ┌───────────────────▼──────────────────────────┐
                        │  FAILURE BOUNDARY 3: FAIL-ISOLATED QUEUE     │
                        │                                              │
                        │   Audit Export Queue + Workers               │
                        │   - Redis Streams / SQS + WORM archive       │
                        │   - Deduplicated by eventId                  │
                        │   - Worker lag -> outbox buffers; submits    │
                        │     still return 201                         │
                        └──────────────────────────────────────────────┘
```

```mermaid
flowchart LR
  Client["Exam Client (Browser + Idempotency-Key)"] -->|HTTPS| API["Stateless API Tier (N Pods)"]
  API -->|1. Read-aside + single-flight| Cache["Redis Question Cache (Fail-Open)"]
  Cache -.->|Miss / Bypass| DB["MongoDB Primary (Fail-Closed)"]
  API -->|2. Atomic write: attempt + audit_events + outbox| DB
  DB -->|3. Outbox relay| Queue["Audit Export Queue (Fail-Isolated)"]
  Queue --> Workers["WORM Archive & Proctor Analytics"]
```

---

## 2. Core design choices & justifications

### API (`src/app.js`)
- **`GET /api/exams/:examId/questions`**: Read-heavy delivery route. Projects
  only `{ questionId, prompt, options }`, strictly strips `answerKey`, and sets
  `Cache-Control: private, no-store` so browsers and shared proxies never cache
  exam prompts across sessions. Returns `X-Question-Cache: HIT | MISS | COALESCED | BYPASS`.
- **`POST /api/exams/:examId/attempts`**: Validates `candidateId`, `answers`
  against known question IDs, and requires an `Idempotency-Key`. Retries over
  flaky exam-room Wi-Fi return `200` with `X-Idempotent-Replay: true` instead
  of creating duplicate attempts or duplicate audit events.
- **`POST /api/attempts/:attemptId/events`** and **`GET /api/attempts/:attemptId/audit`**:
  Appends ordered lifecycle events (`attempt.submitted`, `answer.saved`,
  `proctor.flag_cleared`) with monotonic `seq` and unique `eventId`, and reads
  back the ordered audit trail.
- **`GET /health`** & **`GET /metrics`**: Separates critical DB readiness (`503`
  when down) from degradable dependencies (`200` with `status: "degraded"` when
  cache is bypassing or the async export queue is unhealthy).
- **Justification**: Stateless HTTP/JSON API instances behind a load balancer
  let us scale horizontally before an exam window, and `Idempotency-Key` makes
  HTTP retries safe without sticky sessions.

### Database (`src/store.js`)
- **Primary Store — MongoDB (Replica Set, `writeConcern: "majority"`)**:
  - `questions`: `{ examId, questionId, prompt, options, answerKey }` with unique
    index `{ examId: 1, questionId: 1 }`. Answer keys stay in the DB and are
    never returned by question-delivery queries.
  - `attempts`: `{ attemptId, examId, candidateId, idempotencyKey, status, answers, submittedAt }`
    with unique index `{ examId: 1, candidateId: 1, idempotencyKey: 1 }`.
  - `audit_events` (**separate append-only collection**):
    `{ eventId, attemptId, seq, eventType, actorId, occurredAt, payload }` with
    unique indexes `{ attemptId: 1, seq: 1 }` and `{ eventId: 1 }`.
  - `outbox`: `{ outboxId, eventId, attemptId, eventType, status, createdAt }`.
- **Justification**: Exam questions have flexible shapes (MCQ, multi-select,
  code snippets) that map cleanly to documents. Separating `audit_events` into
  its own append-only collection instead of embedding an ever-growing
  `auditTrail[]` array inside `attempts` prevents hitting MongoDB's 16 MB BSON
  document limit and avoids write amplification on every autosave or proctor
  event.

### Cache & Queue (`src/cache.js`, `src/queue.js`)
- **Cache — Redis (`exam:<examId>:questions:v1`, 60s TTL + single-flight coalescing)**:
  - **Justified for question delivery**: At 9:00 AM exam start, thousands of
    candidates request the exact same small, immutable question payload
    simultaneously. Caching the already-projected public payload shifts 99%+ of
    question reads off MongoDB, and single-flight coalescing collapses N
    concurrent cold-cache requests into 1 DB read.
  - **Not used for attempts/audit writes**: Attempts and audit trails are
    candidate-specific and must be durably committed before returning `201`.
- **Queue — Outbox + Async Audit Export Queue**:
  - **Justified for downstream work only**: Cold WORM audit archival, proctoring
    analytics, and grading notifications can be slow or temporarily unavailable.
    Storing an `outbox` row atomically with the `attempts` + `audit_events`
    commit and draining asynchronously keeps submission latency low and isolated.
  - **Not used to replace primary DB commit**: Blindly queuing a student's
    attempt submission without committing to the primary DB first would risk
    returning a false `201` receipt if the broker dropped a message or delay
    immediate read-after-write audit confirmation.

---

## 3. Bottleneck

1. **Primary Bottleneck — Exam-end submission & autosave write burst on `attempts` and `audit_events`**:
   In the final 60 seconds before a timed exam closes, thousands of candidates
   click Submit at once. Unlike reads (which Redis absorbs), every submission
   and audit event is a unique write that requires durable `majority` commit on
   the MongoDB primary and updates multiple secondary indexes (`idempotencyKey`,
   `{ attemptId, seq }`, `eventId`). Primary write IOPS, WiredTiger cache
   pressure, and connection pool saturation become the limiting resource.
2. **Secondary Bottleneck — Exam-start cache stampede ("thundering herd")**:
   Mitigated via Redis cache-aside (`60s` TTL) plus in-process **single-flight
   coalescing** (`QuestionCache.coalesce`), verified in tests to collapse 50
   concurrent cold reads into **1** DB read.

---

## 4. Failure boundaries

| Boundary | Dependency | Failure Mode | System Behavior |
|---|---|---|---|
| **1. Cache Boundary** | Redis question cache | **Fail-Open** | `GET /questions` bypasses Redis to MongoDB (`X-Question-Cache: BYPASS`), `/health` reports `degraded` (`200`), exam continues. |
| **2. Primary DB Boundary** | MongoDB primary | **Fail-Closed** | `POST /attempts` & `POST /events` return `503 Service Unavailable` (`retryable: true`). Never returns a false `201` without durable persistence. |
| **3. Async Queue Boundary** | Audit export queue / worker | **Fail-Isolated** | Submissions still commit `201` to MongoDB with `outbox` status `pending`; when the worker recovers, `drain()` exports pending events idempotently by `eventId`. |

---

## 5. Scaling option (and justification)

- **Chosen Option: Stateless Horizontal API Scaling + MongoDB Sharding on `attempts` & `audit_events` (`{ attemptId: "hashed" }`)**
  - **API tier**: Scale stateless Node/Express pods behind the load balancer
    based on CPU/request concurrency; keep Redis shared across pods.
  - **Database tier**: Shard `attempts`, `audit_events`, and `outbox` using a
    hashed `attemptId` (or `{ examId: 1, attemptId: 1 }` compound) shard key so
    exam-end write bursts distribute evenly across N shard primaries instead of
    bottlenecking on one primary node, while single-attempt audit reads
    (`GET /api/attempts/:attemptId/audit`) route to a single shard without
    scatter-gather. Keep `questions` unsharded (tiny dataset, served from Redis).
  - **Why this over vertical scaling alone**: Vertical scaling (bigger primary
    disk/CPU) is a good Phase-1 step, but hits a single-node write-IOPS and
    failover-blast-radius ceiling during large concurrent exam windows.

---

## 6. Trade-off note

- **Synchronous primary commit + async outbox vs. queue-first ingestion**:
  Committing `attempts`, `audit_events`, and `outbox` synchronously on MongoDB
  adds a few milliseconds to `POST /attempts` p99 compared to pushing straight
  to a message broker, and bounds peak write throughput to MongoDB shard
  capacity. We accept this trade-off because exam submissions require **zero
  silent data loss** and **immediate read-after-write receipt verification**,
  while still isolating slow archival/analytics behind the outbox queue.
- **Cache-aside + 60s TTL vs. distributed push invalidation**:
  Serving cached question projections with a 60s TTL means an emergency question
  typo fix that bypasses cache invalidation can remain stale for up to 60s,
  traded for operational simplicity and safe fail-open behavior during Redis
  outages.

---

## 7. Run & verified test output

Run the self-contained verification suite (Node.js >= 20, zero external package
install required):

```powershell
cd online-exam-system-design
node --test test/architecture.test.js
```

Start the local demo server:

```powershell
node src/server.js
```

Observed output from `node --test online-exam-system-design/test/architecture.test.js`:

```text
TAP version 13
# Subtest: question delivery caches public projection and strips answerKey
ok 1 - question delivery caches public projection and strips answerKey
  ---
  duration_ms: 2.076
  ...
# Subtest: single-flight coalescing prevents exam-start cache stampede on DB
ok 2 - single-flight coalescing prevents exam-start cache stampede on DB
  ---
  duration_ms: 40.0024
  ...
# Subtest: attempt submission commits atomic audit event and honors Idempotency-Key
ok 3 - attempt submission commits atomic audit event and honors Idempotency-Key
  ---
  duration_ms: 3.8745
  ...
# Subtest: append-only audit trail preserves monotonic sequence and deduplicates eventId
ok 4 - append-only audit trail preserves monotonic sequence and deduplicates eventId
  ---
  duration_ms: 2.9607
  ...
# Subtest: failure boundary: cache outage fails open to DB with BYPASS header
ok 5 - failure boundary: cache outage fails open to DB with BYPASS header
  ---
  duration_ms: 0.3969
  ...
# Subtest: failure boundary: audit queue outage isolates submission path and recovers via outbox
ok 6 - failure boundary: audit queue outage isolates submission path and recovers via outbox
  ---
  duration_ms: 0.8419
  ...
# Subtest: failure boundary: primary DB outage fails closed (503) on attempt writes
ok 7 - failure boundary: primary DB outage fails closed (503) on attempt writes
  ---
  duration_ms: 0.6823
  ...
1..7
# tests 7
# suites 0
# pass 7
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 131.5082
```
