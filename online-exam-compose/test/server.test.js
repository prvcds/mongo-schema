const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { createApp } = require("../src/server");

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
  return {
    attempts,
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

let server;
let baseUrl;
let database;

before(async () => {
  database = createMemoryDatabase();
  server = createApp({ database }).listen(0, "127.0.0.1");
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
  assert.deepEqual(await response.json(), { status: "ok", database: "ready" });
});

test("question delivery never returns answer keys", async () => {
  const response = await fetch(`${baseUrl}/api/exams/${EXAM_ID}/questions`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.questions.length, 2);
  assert.ok(body.questions.every((question) => !("answerKey" in question)));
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
