const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { createRealtimeServer, TOKEN_AUDIENCE, TOKEN_ISSUER } = require("./realtime-server");

const jwtSecret = process.env.JWT_SECRET;
if (typeof jwtSecret !== "string" || Buffer.byteLength(jwtSecret, "utf8") < 32) {
  throw new Error("Set JWT_SECRET to a random secret of at least 32 bytes");
}

const users = new Map([
  ["student-demo", { id: "student-demo", role: "student", active: true }],
  ["student-second", { id: "student-second", role: "student", active: true }],
  ["instructor-demo", { id: "instructor-demo", role: "instructor", active: true }],
]);
const courses = new Map([
  ["course-web-basics", {
    id: "course-web-basics",
    studentIds: ["student-demo"],
    instructorIds: ["instructor-demo"],
  }],
  ["course-data-basics", {
    id: "course-data-basics",
    studentIds: ["student-second"],
    instructorIds: [],
  }],
]);

const realtime = createRealtimeServer({
  jwtSecret,
  users,
  courses,
  allowedOrigin: process.env.ALLOWED_WEB_ORIGIN || "http://localhost:4311",
});
const port = Number(process.env.PORT) || 4312;

realtime.httpServer.listen(port, "127.0.0.1", () => {
  console.log(`Learning realtime API listening at http://127.0.0.1:${port}`);
  console.log(`WebSocket endpoint: ws://127.0.0.1:${port}/realtime`);
  console.log(`Allowed browser origin: ${process.env.ALLOWED_WEB_ORIGIN || "http://localhost:4311"}`);
  console.log("Use an existing learning-platform JWT or issue a local demo token with scripts/issue-demo-token.js.");
});

async function shutdown() {
  await realtime.close();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

module.exports = { realtime };
