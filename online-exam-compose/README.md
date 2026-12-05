# Online exam: Docker Compose and dependencies

This example runs a small question-delivery and attempt-submission API beside
MongoDB and Redis. Compose waits for MongoDB's authenticated ping and Redis
health check before starting the app. A named volume keeps exam questions and
attempts when the containers are recreated; Redis is a disposable cache.

The sample exam is fictional. Question delivery excludes answer keys. Attempt
submission stores the candidate's responses and an initial audit event in one
MongoDB document, so that submitted state and its audit record are written
atomically. The demo candidate ID is not a real identity.

## Run

Requires Docker Desktop with the Compose plugin and PowerShell:

```powershell
Copy-Item .env.example .env
# Set distinct local-only values for MONGO_ROOT_PASSWORD and MONGO_APP_PASSWORD.
docker compose up -d --build
docker compose ps
Invoke-RestMethod http://localhost:3002/health
Invoke-RestMethod http://localhost:3002/api/exams/exam-algebra-basics/questions
```

`.env` is ignored by git. Compose passes its values as environment variables to
MongoDB and the app. A Mongo init script creates a dedicated `readWrite` user
for the app; the separate root account is only used for database initialization
and its health check. The named `mongo_data` volume mounts MongoDB's `/data/db`.
Keep both passwords stable while reusing an initialized volume; Mongo's
initialization variables only apply when the data directory is empty.

## Redis question cache

The read-heavy endpoint `GET /api/exams/:examId/questions` caches its projected
public question payload (IDs, prompts, options; never answer keys):

- Key: `exam:<examId>:questions:v1`
- TTL: 60 seconds
- Hit: return cached payload and set `X-Question-Cache: HIT`.
- Miss: read MongoDB, return the payload, and cache only a non-empty successful
  result; set `X-Question-Cache: MISS`. Unknown exams are not negative-cached.
- Every response uses `Cache-Control: private, no-store`; HTTP browsers and
  shared proxies must not retain exam questions.
- Redis error: fail open to MongoDB, return the data with
  `X-Question-Cache: BYPASS`, and log only the operation and error type.
- Invalidation: question writes use `upsertQuestion`, which deletes that
  exam's versioned key after MongoDB commits. The TTL bounds stale data if
  Redis is unavailable during invalidation.

The Compose stack enables `/debug/cache-metrics` for this local demo only. It
reports process-local hits, misses, bypasses, and Mongo question reads; disable
it in a real deployment or expose metrics only through a protected internal
monitoring path.

## Verify startup and persistence

With `.env` configured, run:

```powershell
npm run verify:compose
```

The script builds and starts all services, waits for health checks, confirms
question delivery does not expose `answerKey`, measures repeated cached reads,
submits a quiz attempt, restarts the app, recreates the stack without deleting
the Mongo volume, and reads back the attempt plus audit event. It then stops
the services but keeps the named volume.

Expected output:

```text
PASS: MongoDB, Redis, and app reached healthy status.
PASS: seeded exam questions delivered without answer keys.
Cache measurement (100 repeated reads): estimated without cache = 100 Mongo reads; with Redis = 0 additional Mongo reads, 100 Redis hits.
PASS: attempt and audit event stored in MongoDB.
PASS: attempt and audit event remain available after app restart.
PASS: attempt and audit event persisted across full stack recreation via named volume.
```

`npm test` also runs a deterministic measurement: for 100 identical requests,
the uncached path performs 100 mock Mongo reads; the Redis-backed path performs
one Mongo read on the miss and serves 99 hits. It asserts the key, 60-second
TTL, Redis-error fallback, and that unexpected cached fields (including an
answer key) are stripped. The full Compose verification measures 100 requests
after the cache is warm (0 additional Mongo reads).

Verified with Docker Compose and real Redis:

```text
PASS: MongoDB, Redis, and app reached healthy status.
PASS: seeded exam questions delivered without answer keys.
Cache measurement (100 repeated reads): estimated without cache = 100 Mongo reads; with Redis = 0 additional Mongo reads, 100 Redis hits.
PASS: attempt and audit event stored in MongoDB.
PASS: attempt and audit event persisted across full stack recreation via named volume.
```

`docker compose down` retains named volumes. To remove the persistent exam data
as well, run `docker compose down -v` only when intentionally resetting this
local demo.

## Trade-off and production boundary

Redis saves repeated question reads from MongoDB, but adds a service and can
serve a question version up to 60 seconds stale if a writer bypasses the
invalidation helper. Redis is not authoritative: errors fall back to MongoDB,
and cache data is neither persisted nor needed to recover an attempt. A bounded
128 MB `allkeys-lru` policy lets old question entries be evicted under memory
pressure.

Separately, a single MongoDB attempt document keeps submission and its initial
audit event atomic without a replica set. An embedded audit trail can grow
without bound, so production should cap it or use an append-only collection
with transaction/outbox guarantees. The demo has no authentication, grading,
attempt limits, or tamper-resistant audit controls.
