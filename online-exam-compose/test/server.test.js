const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { createApp, upsertQuestion } = require("../src/server");
const { QUESTION_CACHE_TTL_SECONDS, questionCacheKey } = require("../src/question-cache");

const EXAM_ID = "exam-algebra-basics";
const seededQuestions = [
  {
    examId: EXAM_ID,
    questionId: "q1",
    prompt: "Solve for x: 3x + 4 = 19",
    options: ["3", "5", "7", "9"],
    answerKey: "5",
  },
  {
    examId: EXAM_ID,
    questionId: "q2",
    prompt: "Which expression is equivalent to 2(a + 3)?",
    options: ["2a + 3", "2a + 6", "a + 6", "5a"],
    answerKey: "2a + 6",
  },
];

function createMemoryDatabase() {
  const attempts = new Map();
  let questionReadCount = 0;
  return {
    attempts,
    get questionReadCount() {
      return questionReadCount;
    },
    command: async () => ({ ok: 1 }),
    collection(name) {
      if (name === "questions") {
        return {
          find(filter) {
            let projection = null;
            return {
              project(value) {
                projection = value;
                return this;
              },
              async toArray() {
                questionReadCount += 1;
                return seededQuestions
                  .filter((question) => question.examId === filter.examId)
                  .map((question) => {
                    if (!projection) return question;
                    return Object.fromEntries(
                      Object.keys(projection)
                        .filter((key) => projection[key] === 1)
                        .map((key) => [key, question[key]]),
                    );
                  });
              },
            };
          },
        };
      }

      return {
        async insertOne(document) {
          attempts.set(document._id, document);
        },
        async findOne(filter) {
          return attempts.get(filter._id) || null;
        },
      };
    },
  };
}

function createMemoryCache() {
  const entries = new Map();
  const ttlByKey = new Map();
  return {
    entries,
    ttlByKey,
    isReady: true,
    failReads: false,
    async get(key) {
      if (this.failReads) throw new Error("Redis unavailable");
      return entries.get(key) || null;
    },
    async set(key, value, options) {
      entries.set(key, value);
      ttlByKey.set(key, options.EX);
      return "OK";
    },
    async del(key) {
      return entries.delete(key) ? 1 : 0;
    },
    clear() {
      entries.clear();
      ttlByKey.clear();
    },
  };
}

let server;
let baseUrl;
let database;
let cache;
let cacheWarnings;

before(async () => {
  database = createMemoryDatabase();
  cache = createMemoryCache();
  cacheWarnings = [];
  server = createApp({
    database,
    cache,
    cacheMetricsEnabled: true,
    logger: { warn: (message) => cacheWarnings.push(message) },
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("health reports database readiness", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ok",
    database: "ready",
    cache: "ready",
  });
});

test("question delivery never returns answer keys", async () => {
  const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/questions`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-question-cache"), "MISS");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(body.questions.length, 2);
  assert.ok(body.questions.every((question) => !("answerKey" in question)));
});

test("cached question delivery strips unexpected fields", async () => {
  cache.entries.set(questionCacheKey(EXAM_ID), JSON.stringify([{
    questionId: "q-cached",
    prompt: "Cached prompt",
    options: ["A", "B"],
    answerKey: "B",
  }]));
  const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/questions`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-question-cache"), "HIT");
  assert.deepEqual(body.questions, [{
    questionId: "q-cached",
    prompt: "Cached prompt",
    options: ["A", "B"],
  }]);
  cache.clear();
});

test("repeated question delivery reduces 100 database reads to one Redis miss", async () => {
  cache.clear();
  const originalReadCount = database.questionReadCount;
  const uncachedServer = createApp({ database }).listen(0, "127.0.0.1");
  await new Promise((resolve) => uncachedServer.once("listening", resolve));
  const uncachedUrl = `http://127.0.0.1:${uncachedServer.address().port}`;

  try {
    for (let index = 0; index < 100; index += 1) {
      const response = await fetch(`${uncachedUrl}/api/exams/${EXAM_ID}/questions`);
      assert.equal(response.status, 200);
    }
    const uncachedDatabaseReads = database.questionReadCount - originalReadCount;

    cache.clear();
    const beforeResponse = await fetch(`${baseUrl}/debug/cache-metrics`);
    const before = await beforeResponse.json();
    const cachedReadStart = database.questionReadCount;
    let firstCacheStatus;
    let lastCacheStatus;
    for (let index = 0; index < 100; index += 1) {
      const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/questions`);
      assert.equal(response.status, 200);
      if (index === 0) firstCacheStatus = response.headers.get("x-question-cache");
      if (index === 99) lastCacheStatus = response.headers.get("x-question-cache");
    }
    const cachedDatabaseReads = database.questionReadCount - cachedReadStart;
    const afterResponse = await fetch(`${baseUrl}/debug/cache-metrics`);
    const after = await afterResponse.json();

    assert.equal(firstCacheStatus, "MISS");
    assert.equal(lastCacheStatus, "HIT");
    assert.equal(uncachedDatabaseReads, 100);
    assert.equal(cachedDatabaseReads, 1);
    assert.equal(after.hits - before.hits, 99);
    assert.equal(after.misses - before.misses, 1);
    assert.equal(cache.ttlByKey.get(questionCacheKey(EXAM_ID)), QUESTION_CACHE_TTL_SECONDS);
    console.log(
      `Question cache measurement: 100 requests; DB reads without cache=${uncachedDatabaseReads}, with Redis=${cachedDatabaseReads}; Redis hits=99, TTL=${QUESTION_CACHE_TTL_SECONDS}s.`,
    );
  } finally {
    await new Promise((resolve, reject) => {
      uncachedServer.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("Redis read failure falls back to Mongo and returns the question payload", async () => {
  cache.clear();
  cache.failReads = true;
  const beforeReadCount = database.questionReadCount;
  try {
    const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/questions`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-question-cache"), "BYPASS");
    assert.equal(body.questions.length, 2);
    assert.equal(database.questionReadCount - beforeReadCount, 1);
    assert.ok(cacheWarnings.some((message) => message.includes('"operation":"read"')));
  } finally {
    cache.failReads = false;
  }
});

test("question updates invalidate the versioned exam cache key", async () => {
  const key = questionCacheKey(EXAM_ID);
  cache.entries.set(key, JSON.stringify([{ questionId: "stale" }]));
  const updates = [];
  const databaseWithUpdate = {
    collection(name) {
      assert.equal(name, "questions");
      return {
        async updateOne(filter, update, options) {
          updates.push({ filter, update, options });
        },
      };
    },
  };

  await upsertQuestion(databaseWithUpdate, cache, {
    id: "q-new",
    prompt: "New prompt",
    options: ["A", "B"],
    answerKey: "B",
  }, { warn: (message) => cacheWarnings.push(message) });

  assert.equal(updates.length, 1);
  assert.equal(cache.entries.has(key), false);
});

test("valid attempt stores its audit event atomically and can be retrieved", async () => {
  const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/attempts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      candidateId: "candidate-test",
      answers: { q1: "5", q2: "2a + 6" },
    }),
  });
  const submitted = await response.json();
  const stored = database.attempts.get(submitted.attemptId);
  const retrievedResponse = await fetch(`${baseUrl}/api/attempts/${submitted.attemptId}`);
  const retrieved = await retrievedResponse.json();

  assert.equal(response.status, 201);
  assert.equal(stored.candidateId, "candidate-test");
  assert.equal(stored.auditTrail.length, 1);
  assert.equal(stored.auditTrail[0].type, "attempt.submitted");
  assert.equal(retrievedResponse.status, 200);
  assert.equal(retrieved.auditTrail[0].type, "attempt.submitted");
});

test("attempt rejects answers outside the selected exam", async () => {
  const existingAttemptCount = database.attempts.size;
  const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/attempts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      candidateId: "candidate-test",
      answers: { q999: "not-an-exam-question" },
    }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "Answers must use valid exam question IDs and string values",
  });
  assert.equal(database.attempts.size, existingAttemptCount);
});
