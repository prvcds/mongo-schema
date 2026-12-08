# Realtime course progress

This example adds an authorized WebSocket stream for learning-platform course
progress. It sends progress percentages and version metadata only; quiz
answers, feedback text, and other private learner details are not broadcast.
The demo uses in-memory users/courses and fake IDs. Production should publish
events after a durable progress update, ideally through a transactional
outbox.

## Run

Install dependencies, then in PowerShell create one random secret for both the
existing learning auth API and this demo:

```powershell
npm install
$env:JWT_SECRET = (node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")
$env:ALLOWED_WEB_ORIGIN = "http://localhost:4311"
npm start
```

In another terminal, generate a short-lived demo JWT with that same secret:

```powershell
$env:JWT_SECRET = "<same local-only secret>"
node scripts/issue-demo-token.js student-demo
```

The script writes the token to stdout for local testing. Do not commit or log
it. In a real app, obtain the token through the existing authenticated login
flow and keep it in memory; do not put it in a WebSocket URL or browser storage.
The service listens at `ws://127.0.0.1:4312/realtime`. The default allowed web
origin is `http://localhost:4311`.

Run the integration tests with:

```powershell
npm test
```

## Event protocol

The client sends a JWT in the first WebSocket message rather than the URL:

```json
{"type":"auth","token":"<short-lived access token>"}
{"type":"subscribe","courseId":"course-web-basics","afterSequence":12}
```

The server validates the existing platform token's HS256 signature, issuer,
audience, expiry, and active user. It also checks the exact `Origin` header.
Only after authentication can a client subscribe. Students may subscribe only
to their own enrolled course progress; instructors may subscribe to courses
assigned to them. Authenticated subscriptions are rechecked against current
course membership.

Example server event:

```json
{
  "type":"course.progress.updated",
  "eventId":"progress-change-81",
  "courseId":"course-web-basics",
  "studentId":"student-demo",
  "progressPercent":65,
  "progressVersion":8,
  "sequence":13,
  "updatedAt":"2026-12-08T03:45:00.000Z"
}
```

The application service publishes only after its durable progress write:

```js
realtime.publishProgress({
  eventId: outboxEvent.id,
  courseId: progress.courseId,
  studentId: progress.studentId,
  progressPercent: progress.percent,
  progressVersion: progress.version,
});
```

## Reconnect, stale events, and failures

- The included `createProgressClient` reconnects with capped exponential delay
  and jitter, gets a fresh token for each connection, then resubscribes with
  the last accepted sequence for each course.
- The server retains the most recent 100 course events in memory. A cursor
  older than that window (or ahead of the server) receives
  `replay.reset`; fetch `GET /api/courses/:courseId/progress` with the same
  bearer token and rebuild the view before applying newer events. The client
  buffers incoming events while the snapshot callback runs. If snapshot
  refresh fails, it reconnects without advancing its old cursor.
- `eventId` provides idempotency within the replay window. Re-publishing the
  same ID is ignored. `progressVersion` must increase per student/course;
  lower or equal versions are stale and are not broadcast. Clients also ignore
  events with an already-seen ID or sequence at/below their cursor.
- WebSocket sessions close when their JWT expires. The client reconnects and
  asks its token provider for a fresh token.
- Missing/expired JWT fails authentication; foreign `Origin` is rejected at
  handshake; course membership failure sends `COURSE_ACCESS_DENIED`. If the
  replay cursor is too old, the failure mode is a snapshot resync—not silent
  loss of updates.

```text
Progress write + outbox
        │ publish eventId/version
        ▼
Realtime service ── authenticate JWT + Origin ──> course subscription
        │                                           │
        ├── replay sequence cursor                  └── authorized progress event
        └── duplicate/stale version: ignore
```

Example snapshot recovery callback:

```js
onReset: async ({ courseId }) => {
  const response = await fetch(`${apiUrl}/api/courses/${courseId}/progress`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error("Could not refresh course progress");
  const snapshot = await response.json();
  renderProgress(snapshot.progress);
  return { latestSequence: snapshot.latestSequence };
}
```

The callback's returned sequence lets the client skip events already included
in the refreshed snapshot while still applying newer buffered events.

## Assumptions and trade-off

This is a single-process demo: sequence counters, replay history, and
idempotency keys are in memory. A restart loses the replay window, so clients
must recover from the authorized REST progress snapshot. For multiple
instances, move sequencing/idempotency and fan-out to durable storage or a
broker (for example Redis Streams/Kafka) and use a transactional outbox to
avoid publishing progress that was not committed. The bounded in-memory log
keeps the sample simple but is not a durable audit trail.

## Test evidence

`npm test` covers authorized delivery, cross-course denial, expired JWT and
foreign origin rejection, duplicate IDs and stale versions, reconnect cursor
replay, cursor-too-old snapshot recovery, and a reconnecting client applying
each event once.
