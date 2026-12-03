const http = require("node:http");
const { randomUUID } = require("node:crypto");

const API_PORT = Number(process.env.API_PORT) || 4310;
const ALLOWED_ORIGIN = process.env.CORS_ALLOWED_ORIGIN || "http://localhost:4311";
const records = [];

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && origin === ALLOWED_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  return !origin || origin === ALLOWED_ORIGIN;
}

const server = http.createServer((req, res) => {
  const originAllowed = applyCors(req, res);
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    if (!originAllowed) {
      res.writeHead(403, { "Content-Length": "0" });
      return res.end();
    }
    res.writeHead(204, { "Content-Length": "0" });
    return res.end();
  }

  if (url.pathname === "/health" && req.method === "GET") {
    return sendJson(res, 200, { status: "ok", service: "learning-platform-api" });
  }

  if (url.pathname === "/api/courses/course-web-basics/quizzes/quiz-http/attempts" && req.method === "POST") {
    if (!originAllowed) {
      return sendJson(res, 403, { error: "Origin is not allowed" });
    }
    if (req.headers.authorization !== "Bearer demo-student-token") {
      return sendJson(res, 401, { error: "Authentication required" });
    }

    let rawBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      rawBody += chunk;
      if (rawBody.length > 10_000) req.destroy();
    });
    req.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return sendJson(res, 400, { error: "Request body must be valid JSON" });
      }

      if (!payload.answers || typeof payload.answers !== "object" || Array.isArray(payload.answers)) {
        return sendJson(res, 400, { error: "answers must be an object" });
      }

      const attempt = {
        attemptId: randomUUID(),
        courseId: "course-web-basics",
        quizId: "quiz-http",
        answerCount: Object.keys(payload.answers).length,
        submittedAt: new Date().toISOString(),
      };
      records.push(attempt);
      console.log(JSON.stringify({ event: "quiz.attempt.submitted", ...attempt }));
      return sendJson(res, 201, attempt);
    });
    return;
  }

  if (url.pathname === "/api/debug/attempts" && req.method === "GET") {
    return sendJson(res, 200, { count: records.length });
  }

  return sendJson(res, 404, { error: "Route not found" });
});

server.listen(API_PORT, "127.0.0.1", () => {
  console.log(`Learning platform API listening at http://127.0.0.1:${API_PORT}`);
  console.log(`Allowed browser origin: ${ALLOWED_ORIGIN}`);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`API bind failed: port ${API_PORT} is already in use (EADDRINUSE).`);
  } else {
    console.error(`API server error: ${error.message}`);
  }
  process.exitCode = 1;
});
