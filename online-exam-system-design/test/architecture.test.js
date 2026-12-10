const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const test = require("node:test");
const { QuestionCache } = require("../src/cache");
const { ExamStore } = require("../src/store");
const { AuditExportQueue } = require("../src/queue");
const { createApiHandler } = require("../src/app");

function createTestContext(options = {}) {
  const store = new ExamStore({
    questionReadDelayMs: options.questionReadDelayMs || 0,
  });
  const cache = new QuestionCache();
  const auditQueue = new AuditExportQueue({ store });
  const handler = createApiHandler({ store, cache, auditQueue });

  async function request(method, path, { headers = {}, body = null } = {}) {
    const rawBody = body === null ? Buffer.alloc(0) : Buffer.from(body, "utf8");
    const req = Readable.from(rawBody.length > 0 ? [rawBody] : []);
    req.method = method;
    req.url = path;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );

    let statusCode = 200;
    let responseHeaders = {};
    const chunks = [];

    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        responseHeaders = Object.fromEntries(
          Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]),
        );
      },
      end(chunk) {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
      },
    };

    await handler(req, res);
    const text = Buffer.concat(chunks).toString("utf8");
    return {
      status: statusCode,
      headers: {
        get: (name) => responseHeaders[name.toLowerCase()] ?? null,
      },
      json: async () => JSON.parse(text),
    };
  }

  return { store, cache, auditQueue, request };
}

test("question delivery caches public projection and strips answerKey", async () => {
  const ctx = createTestContext();

  const first = await ctx.request("GET", "/api/exams/exam-systems-101/questions");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-question-cache"), "MISS");
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  const firstBody = await first.json();
  assert.equal(firstBody.questions.length, 2);
  for (const question of firstBody.questions) {
    assert.equal("answerKey" in question, false);
  }

  const second = await ctx.request("GET", "/api/exams/exam-systems-101/questions");
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-question-cache"), "HIT");

  const metrics = await (await ctx.request("GET", "/metrics")).json();
  assert.equal(metrics.questionDbReads, 1);
  assert.equal(metrics.cacheMisses, 1);
  assert.equal(metrics.cacheHits, 1);
});

test("single-flight coalescing prevents exam-start cache stampede on DB", async () => {
  const ctx = createTestContext({ questionReadDelayMs: 25 });

  const burst = await Promise.all(
    Array.from({ length: 50 }, () =>
      ctx.request("GET", "/api/exams/exam-systems-101/questions"),
    ),
  );

  for (const response of burst) {
    assert.equal(response.status, 200);
  }

  const cacheHeaders = burst.map((response) => response.headers.get("x-question-cache"));
  assert.equal(cacheHeaders.filter((value) => value === "MISS").length, 1);
  assert.equal(cacheHeaders.filter((value) => value === "COALESCED").length, 49);

  const metrics = await (await ctx.request("GET", "/metrics")).json();
  assert.equal(metrics.questionDbReads, 1);
  assert.equal(metrics.coalescedReads, 49);
});

test("attempt submission commits atomic audit event and honors Idempotency-Key", async () => {
  const ctx = createTestContext();

  const requestBody = JSON.stringify({
    candidateId: "cand-1042",
    answers: {
      q1: "Read-through Redis cache with TTL",
      q2: "To avoid hitting document size limits and write amplification",
    },
  });

  const first = await ctx.request("POST", "/api/exams/exam-systems-101/attempts", {
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "submit-cand-1042-v1",
    },
    body: requestBody,
  });
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.initialEvent.seq, 1);
  assert.equal(created.initialEvent.eventType, "attempt.submitted");

  // Network retry with the same Idempotency-Key must replay without duplicating data.
  const retry = await ctx.request("POST", "/api/exams/exam-systems-101/attempts", {
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "submit-cand-1042-v1",
    },
    body: requestBody,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get("x-idempotent-replay"), "true");
  const replayed = await retry.json();
  assert.equal(replayed.attempt.attemptId, created.attempt.attemptId);
  assert.equal(replayed.auditEvents.length, 1);
});

test("append-only audit trail preserves monotonic sequence and deduplicates eventId", async () => {
  const ctx = createTestContext();

  const submitRes = await ctx.request("POST", "/api/exams/exam-systems-101/attempts", {
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "submit-seq-test",
    },
    body: JSON.stringify({
      candidateId: "cand-seq",
      answers: { q1: "Read-through Redis cache with TTL" },
    }),
  });
  const { attempt } = await submitRes.json();

  const ev2 = await ctx.request("POST", `/api/attempts/${attempt.attemptId}/events`, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      eventId: "evt-proctor-1",
      eventType: "proctor.flag_cleared",
      actorId: "proctor-7",
      payload: { note: "Brief camera reconnect" },
    }),
  });
  assert.equal(ev2.status, 201);
  assert.equal((await ev2.json()).event.seq, 2);

  // Duplicate eventId replays idempotently instead of creating seq 3.
  const dup = await ctx.request("POST", `/api/attempts/${attempt.attemptId}/events`, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      eventId: "evt-proctor-1",
      eventType: "proctor.flag_cleared",
      actorId: "proctor-7",
    }),
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.headers.get("x-idempotent-replay"), "true");

  const auditRes = await ctx.request("GET", `/api/attempts/${attempt.attemptId}/audit`);
  assert.equal(auditRes.status, 200);
  const auditBody = await auditRes.json();
  assert.deepEqual(
    auditBody.auditEvents.map((event) => event.seq),
    [1, 2],
  );
});

test("failure boundary: cache outage fails open to DB with BYPASS header", async () => {
  const ctx = createTestContext();

  ctx.cache.setHealthy(false);

  const health = await ctx.request("GET", "/health");
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.status, "degraded");
  assert.equal(healthBody.cache, "bypass");

  const res = await ctx.request("GET", "/api/exams/exam-systems-101/questions");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-question-cache"), "BYPASS");
  const body = await res.json();
  assert.equal(body.questions.length, 2);
});

test("failure boundary: audit queue outage isolates submission path and recovers via outbox", async () => {
  const ctx = createTestContext();

  ctx.auditQueue.setHealthy(false);

  const res = await ctx.request("POST", "/api/exams/exam-systems-101/attempts", {
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "submit-during-queue-outage",
    },
    body: JSON.stringify({
      candidateId: "cand-outbox",
      answers: { q1: "Read-through Redis cache with TTL" },
    }),
  });
  assert.equal(res.status, 201);
  const { attempt } = await res.json();

  // Audit event is durably committed in DB outbox even though async export failed.
  const pendingAudit = await (await ctx.request("GET", `/api/attempts/${attempt.attemptId}/audit`)).json();
  assert.equal(pendingAudit.auditEvents[0].exportStatus, "pending");

  // Once worker recovers, outbox drains with zero lost events.
  ctx.auditQueue.setHealthy(true);
  const drainResult = await ctx.auditQueue.drain();
  assert.equal(drainResult.ok, true);
  assert.equal(drainResult.processed, 1);
  assert.equal(drainResult.pendingOutbox, 0);

  const exportedAudit = await (await ctx.request("GET", `/api/attempts/${attempt.attemptId}/audit`)).json();
  assert.equal(exportedAudit.auditEvents[0].exportStatus, "exported");
});

test("failure boundary: primary DB outage fails closed (503) on attempt writes", async () => {
  const ctx = createTestContext();

  ctx.store.setPrimaryHealthy(false);

  const health = await ctx.request("GET", "/health");
  assert.equal(health.status, 503);

  const res = await ctx.request("POST", "/api/exams/exam-systems-101/attempts", {
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "submit-during-db-outage",
    },
    body: JSON.stringify({
      candidateId: "cand-fail-closed",
      answers: { q1: "Read-through Redis cache with TTL" },
    }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.retryable, true);
});
