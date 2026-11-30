const crypto = require("node:crypto");
const express = require("express");
const { MongoClient } = require("mongodb");

const SAMPLE_EXAM_ID = "exam-algebra-basics";
const SAMPLE_QUESTIONS = [
  {
    id: "q1",
    prompt: "Solve for x: 3x + 4 = 19",
    options: ["3", "5", "7", "9"],
    answerKey: "5",
  },
  {
    id: "q2",
    prompt: "Which expression is equivalent to 2(a + 3)?",
    options: ["2a + 3", "2a + 6", "a + 6", "5a"],
    answerKey: "2a + 6",
  },
];

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function createMongoClient(env = process.env) {
  const host = env.MONGO_HOST || "127.0.0.1";
  const port = env.MONGO_PORT || "27017";
  const username = requiredEnv("MONGO_USERNAME");
  const password = requiredEnv("MONGO_PASSWORD");
  const authSource = env.MONGO_AUTH_SOURCE || "admin";
  const database = requiredEnv("MONGO_DATABASE");
  const credentials = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`;
  const uri = `mongodb://${credentials}@${host}:${port}/${encodeURIComponent(database)}?authSource=${encodeURIComponent(authSource)}`;
  return new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
}

async function initializeDatabase(database) {
  const questions = database.collection("questions");
  await questions.createIndex({ examId: 1, questionId: 1 }, { unique: true });
  await database.collection("attempts").createIndex({ candidateId: 1, startedAt: -1 });
  await database.collection("attempts").createIndex({ "auditTrail.eventId": 1 });

  for (const question of SAMPLE_QUESTIONS) {
    await questions.updateOne(
      { examId: SAMPLE_EXAM_ID, questionId: question.id },
      {
        $setOnInsert: {
          examId: SAMPLE_EXAM_ID,
          questionId: question.id,
          prompt: question.prompt,
          options: question.options,
          answerKey: question.answerKey,
        },
      },
      { upsert: true },
    );
  }
}

function createApp({ database }) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  app.get("/health", async (req, res, next) => {
    try {
      await database.command({ ping: 1 });
      res.json({ status: "ok", database: "ready" });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/exams/:examId/questions", async (req, res, next) => {
    try {
      const questions = await database
        .collection("questions")
        .find({ examId: req.params.examId })
        .project({ _id: 0, questionId: 1, prompt: 1, options: 1 })
        .toArray();
      if (questions.length === 0) return res.status(404).json({ error: "Exam not found" });
      return res.json({ examId: req.params.examId, questions });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/exams/:examId/attempts", async (req, res, next) => {
    try {
      const { candidateId, answers } = req.body || {};
      if (
        typeof candidateId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(candidateId) ||
        !answers ||
        typeof answers !== "object" ||
        Array.isArray(answers)
      ) {
        return res.status(400).json({ error: "Provide a valid candidateId and answers object" });
      }

      const examQuestions = await database
        .collection("questions")
        .find({ examId: req.params.examId })
        .project({ _id: 0, questionId: 1 })
        .toArray();
      if (examQuestions.length === 0) return res.status(404).json({ error: "Exam not found" });

      const allowedQuestionIds = new Set(examQuestions.map(({ questionId }) => questionId));
      const submittedIds = Object.keys(answers);
      if (
        submittedIds.length === 0 ||
        submittedIds.some((questionId) => !allowedQuestionIds.has(questionId)) ||
        submittedIds.some((questionId) => typeof answers[questionId] !== "string")
      ) {
        return res.status(400).json({ error: "Answers must use valid exam question IDs and string values" });
      }

      const attemptId = crypto.randomUUID();
      const submittedAt = new Date();
      const attempt = {
        _id: attemptId,
        examId: req.params.examId,
        candidateId,
        status: "submitted",
        answers,
        startedAt: submittedAt,
        submittedAt,
        auditTrail: [{
          eventId: crypto.randomUUID(),
          type: "attempt.submitted",
          at: submittedAt,
          actorId: candidateId,
          details: { answerCount: submittedIds.length },
        }],
      };

      await database.collection("attempts").insertOne(attempt);
      return res.status(201).json({
        attemptId,
        examId: attempt.examId,
        status: attempt.status,
        auditTrail: attempt.auditTrail.map((event) => ({
          type: event.type,
          at: event.at,
          details: event.details,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/attempts/:attemptId", async (req, res, next) => {
    try {
      const attempt = await database.collection("attempts").findOne(
        { _id: req.params.attemptId },
        { projection: { _id: 1, examId: 1, status: 1, submittedAt: 1, auditTrail: 1 } },
      );
      if (!attempt) return res.status(404).json({ error: "Attempt not found" });
      return res.json({
        attemptId: attempt._id,
        examId: attempt.examId,
        status: attempt.status,
        submittedAt: attempt.submittedAt,
        auditTrail: attempt.auditTrail,
      });
    } catch (error) {
      return next(error);
    }
  });

  app.use((req, res) => res.status(404).json({ error: "Route not found" }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Request body must be valid JSON" });
    }
    console.error(JSON.stringify({ errorName: error.name, message: error.message }));
    return res.status(503).json({ error: "Exam service temporarily unavailable" });
  });

  return app;
}

async function start() {
  const client = createMongoClient();
  await client.connect();
  const database = client.db(requiredEnv("MONGO_DATABASE"));
  await initializeDatabase(database);
  const app = createApp({ database });
  const port = Number(process.env.APP_PORT) || 3002;
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Online exam API listening on port ${port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await client.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (require.main === module) {
  start().catch((error) => {
    console.error(`Unable to start online exam API: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createApp, initializeDatabase, start };
