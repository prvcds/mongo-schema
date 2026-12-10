const crypto = require("node:crypto");
const { questionCacheKey } = require("./cache");

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_BODY_BYTES = 32 * 1024;

function sendJson(res, statusCode, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    ...headers,
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const error = new Error("Payload too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Malformed JSON body");
    error.statusCode = 400;
    throw error;
  }
}

function isValidCachedQuestions(parsed) {
  return (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every(
      (question) =>
        question &&
        typeof question.questionId === "string" &&
        typeof question.prompt === "string" &&
        Array.isArray(question.options),
    )
  );
}

/**
 * Creates the stateless HTTP API request handler representing the API tier.
 */
function createApiHandler({ store, cache, auditQueue, autoDrainQueue = true }) {
  const metrics = {
    questionDbReads: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheBypasses: 0,
    coalescedReads: 0,
    attemptsCommitted: 0,
    idempotentReplays: 0,
    auditEventsAppended: 0,
  };

  async function handleGetQuestions(req, res, examId) {
    const key = questionCacheKey(examId);

    // 1. Attempt read from Redis cache-aside; fail open on cache outage.
    if (cache) {
      try {
        const cached = await cache.get(key);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (isValidCachedQuestions(parsed)) {
            const safeQuestions = parsed.map(({ questionId, prompt, options }) => ({
              questionId,
              prompt,
              options,
            }));
            metrics.cacheHits += 1;
            return sendJson(
              res,
              200,
              { examId, questions: safeQuestions },
              { "X-Question-Cache": "HIT" },
            );
          }
          await cache.del(key);
        }
      } catch {
        metrics.cacheBypasses += 1;
        const questions = await store.getPublicQuestions(examId);
        metrics.questionDbReads += 1;
        if (!questions) {
          return sendJson(res, 404, { error: "Exam not found" });
        }
        return sendJson(
          res,
          200,
          { examId, questions },
          { "X-Question-Cache": "BYPASS" },
        );
      }
    }

    // 2. Coalesce concurrent cold-cache requests to mitigate exam-start stampedes.
    const loadFromOrigin = async () => {
      metrics.questionDbReads += 1;
      const questions = await store.getPublicQuestions(examId);
      if (!questions) return null;

      if (cache) {
        try {
          await cache.set(key, JSON.stringify(questions));
        } catch {
          metrics.cacheBypasses += 1;
          return { questions, cacheStatus: "BYPASS" };
        }
      }
      return { questions, cacheStatus: cache ? "MISS" : "BYPASS" };
    };

    const { promise, coalesced } = cache
      ? cache.coalesce(key, loadFromOrigin)
      : { promise: loadFromOrigin(), coalesced: false };

    const result = await promise;
    if (!result) {
      return sendJson(res, 404, { error: "Exam not found" });
    }

    if (coalesced) {
      metrics.coalescedReads += 1;
    } else if (result.cacheStatus === "MISS") {
      metrics.cacheMisses += 1;
    }

    return sendJson(
      res,
      200,
      { examId, questions: result.questions },
      { "X-Question-Cache": coalesced ? "COALESCED" : result.cacheStatus },
    );
  }

  async function handleCreateAttempt(req, res, examId) {
    const body = await readJsonBody(req);
    const { candidateId, answers } = body || {};
    const headerKey = req.headers["idempotency-key"];
    const idempotencyKey =
      typeof headerKey === "string" && headerKey.trim()
        ? headerKey.trim()
        : typeof body?.idempotencyKey === "string"
          ? body.idempotencyKey.trim()
          : "";

    if (
      typeof candidateId !== "string" ||
      !ID_PATTERN.test(candidateId) ||
      !answers ||
      typeof answers !== "object" ||
      Array.isArray(answers) ||
      !idempotencyKey ||
      !ID_PATTERN.test(idempotencyKey)
    ) {
      return sendJson(res, 400, {
        error: "Provide valid candidateId, answers object, and Idempotency-Key",
      });
    }

    const result = await store.createAttemptWithAudit({
      examId,
      candidateId,
      answers,
      idempotencyKey,
    });

    if (result.status === "not_found") {
      return sendJson(res, 404, { error: "Exam not found" });
    }
    if (result.status === "invalid_answers") {
      return sendJson(res, 400, {
        error: "Answers must reference valid questionIds with string values",
      });
    }
    if (result.status === "replayed") {
      metrics.idempotentReplays += 1;
      return sendJson(
        res,
        200,
        {
          attempt: result.attempt,
          auditEvents: result.auditEvents,
        },
        { "X-Idempotent-Replay": "true" },
      );
    }

    metrics.attemptsCommitted += 1;
    metrics.auditEventsAppended += 1;

    // Decouple downstream export/analytics from the synchronous attempt commit.
    if (auditQueue) {
      auditQueue.enqueue(result.outboxRecord);
      if (autoDrainQueue) {
        await auditQueue.drain();
      }
    }

    return sendJson(res, 201, {
      attempt: result.attempt,
      initialEvent: result.initialEvent,
    });
  }

  async function handleAppendAuditEvent(req, res, attemptId) {
    const body = await readJsonBody(req);
    const { eventType, actorId, payload } = body || {};
    const eventId =
      typeof body?.eventId === "string" && body.eventId.trim()
        ? body.eventId.trim()
        : `evt-${crypto.randomUUID()}`;

    if (
      typeof eventType !== "string" ||
      !eventType.trim() ||
      typeof actorId !== "string" ||
      !ID_PATTERN.test(actorId) ||
      !ID_PATTERN.test(eventId)
    ) {
      return sendJson(res, 400, {
        error: "Provide valid eventType, actorId, and optional eventId",
      });
    }

    const result = await store.appendAuditEvent({
      attemptId,
      eventId,
      eventType: eventType.trim(),
      actorId,
      payload: payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {},
    });

    if (result.status === "not_found") {
      return sendJson(res, 404, { error: "Attempt not found" });
    }
    if (result.status === "conflict") {
      return sendJson(res, 409, { error: result.error });
    }
    if (result.status === "replayed") {
      metrics.idempotentReplays += 1;
      return sendJson(
        res,
        200,
        { event: result.event },
        { "X-Idempotent-Replay": "true" },
      );
    }

    metrics.auditEventsAppended += 1;
    if (auditQueue) {
      auditQueue.enqueue(result.outboxRecord);
      if (autoDrainQueue) {
        await auditQueue.drain();
      }
    }

    return sendJson(res, 201, { event: result.event });
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const { pathname } = url;

    try {
      if (req.method === "GET" && pathname === "/health") {
        await store.ping();
        const cacheStatus = !cache ? "disabled" : cache.healthy ? "ready" : "bypass";
        const queueStatus = !auditQueue
          ? "disabled"
          : auditQueue.healthy
            ? "ready"
            : "degraded";
        const overallStatus =
          cacheStatus === "bypass" || queueStatus === "degraded" ? "degraded" : "ok";

        return sendJson(res, 200, {
          status: overallStatus,
          database: "ready",
          cache: cacheStatus,
          auditQueue: queueStatus,
        });
      }

      if (req.method === "GET" && pathname === "/metrics") {
        return sendJson(res, 200, {
          ...metrics,
          auditQueue: auditQueue ? auditQueue.status() : null,
        });
      }

      const questionsMatch = pathname.match(/^\/api\/exams\/([a-zA-Z0-9_-]{1,80})\/questions$/);
      if (req.method === "GET" && questionsMatch) {
        return await handleGetQuestions(req, res, questionsMatch[1]);
      }

      const attemptsMatch = pathname.match(/^\/api\/exams\/([a-zA-Z0-9_-]{1,80})\/attempts$/);
      if (req.method === "POST" && attemptsMatch) {
        return await handleCreateAttempt(req, res, attemptsMatch[1]);
      }

      const appendEventMatch = pathname.match(/^\/api\/attempts\/([a-zA-Z0-9_-]{1,80})\/events$/);
      if (req.method === "POST" && appendEventMatch) {
        return await handleAppendAuditEvent(req, res, appendEventMatch[1]);
      }

      const getAuditMatch = pathname.match(/^\/api\/attempts\/([a-zA-Z0-9_-]{1,80})\/audit$/);
      if (req.method === "GET" && getAuditMatch) {
        const audit = await store.getAttemptAudit(getAuditMatch[1]);
        if (!audit) return sendJson(res, 404, { error: "Attempt not found" });
        return sendJson(res, 200, audit);
      }

      return sendJson(res, 404, { error: "Route not found" });
    } catch (error) {
      if (error.code === "DB_UNAVAILABLE") {
        return sendJson(res, 503, {
          error: "Primary database unavailable",
          retryable: true,
        });
      }
      if (error.statusCode) {
        return sendJson(res, error.statusCode, { error: error.message });
      }
      return sendJson(res, 500, { error: "Internal server error" });
    }
  };
}

module.exports = {
  createApiHandler,
};
