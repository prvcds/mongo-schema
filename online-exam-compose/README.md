# Online exam: Docker Compose and dependencies

This example runs a small question-delivery and attempt-submission API beside
MongoDB. Compose waits for MongoDB's authenticated ping health check before
starting the app. A named volume keeps exam questions and attempts when the
containers are recreated.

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

## Verify startup and persistence

With `.env` configured, run:

```powershell
npm run verify:compose
```

The script builds and starts the stack, waits for both health checks, confirms
question delivery does not expose `answerKey`, submits a quiz attempt, restarts
the app container, recreates both services without deleting the volume, and
reads back the attempt plus its audit event. It then stops the Compose services
but deliberately keeps the named volume.

Expected output:

```text
PASS: MongoDB and app reached healthy status.
PASS: seeded exam questions delivered without answer keys.
PASS: attempt and audit event stored in MongoDB.
PASS: attempt and audit event remain available after app restart.
PASS: attempt and audit event persisted across full stack recreation via named volume.
```

Observed locally: all 4 `npm test` tests passed, `npm audit` reported 0
vulnerabilities, and `npm run verify:compose` produced the passing output above
with both services healthy. The verification creates a fresh attempt ID each run.

`docker compose down` retains named volumes. To remove the persistent exam data
as well, run `docker compose down -v` only when intentionally resetting this
local demo.

## Trade-off and production boundary

The single MongoDB document is a simple atomic unit for a submitted attempt and
its initial audit event, avoiding a multi-document transaction and the
operational cost of a replica set. The trade-off is that an embedded audit
trail can grow without bound if an attempt gains many events; production should
cap attempt events or use an append-only audit collection with transaction or
outbox guarantees. The local demo has no authentication, grading, attempt
limits, or tamper-resistant audit controls. Add candidate authorization,
server-side grading, rate limits, and a protected audit strategy before
handling real examinations.
