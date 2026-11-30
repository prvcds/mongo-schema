const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const projectRoot = path.resolve(__dirname, "..");
const baseUrl = "http://127.0.0.1:3002";

function compose(args) {
  return execFileSync("docker", ["compose", ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function inspectHealth(containerId) {
  return execFileSync(
    "docker",
    ["inspect", "--format={{.State.Health.Status}}", containerId],
    { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

async function waitForHealthyService(service, timeoutMs = 120_000) {
  const containerId = compose(["ps", "-q", service]);
  if (!containerId) throw new Error(`Compose did not create the ${service} container`);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = inspectHealth(containerId);
    if (health === "healthy") return;
    if (health === "unhealthy") {
      throw new Error(`${service} became unhealthy:\n${compose(["logs", service])}`);
    }
    await delay(2000);
  }
  throw new Error(`Timed out waiting for ${service} health:\n${compose(["logs", service])}`);
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function verify() {
  if (!fs.existsSync(path.join(projectRoot, ".env"))) {
    throw new Error("Missing .env. Copy .env.example to .env and set a local Mongo password first.");
  }

  let stackStarted = false;
  try {
    stackStarted = true;
    console.log(compose(["up", "-d", "--build"]));

    await waitForHealthyService("db");
    await waitForHealthyService("app");
    console.log("PASS: MongoDB and app reached healthy status.");

    const examId = "exam-algebra-basics";
    const questions = await requestJson(`${baseUrl}/api/exams/${examId}/questions`);
    if (questions.questions.length !== 2) throw new Error("Unexpected question count");
    if (questions.questions.some((question) => "answerKey" in question)) {
      throw new Error("Question delivery exposed an answer key");
    }
    console.log("PASS: seeded exam questions delivered without answer keys.");

    const candidateId = `smoke-candidate-${crypto.randomUUID().slice(0, 8)}`;
    const attempt = await requestJson(`${baseUrl}/api/exams/${examId}/attempts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        candidateId,
        answers: { q1: "5", q2: "2a + 6" },
      }),
    });
    if (
      attempt.status !== "submitted" ||
      attempt.auditTrail[0]?.type !== "attempt.submitted"
    ) {
      throw new Error("Attempt submission did not return the expected audit event");
    }
    console.log("PASS: attempt and audit event stored in MongoDB.");

    compose(["restart", "app"]);
    await waitForHealthyService("app");
    const persistedAttempt = await requestJson(`${baseUrl}/api/attempts/${attempt.attemptId}`);
    if (
      persistedAttempt.attemptId !== attempt.attemptId ||
      persistedAttempt.auditTrail[0]?.type !== "attempt.submitted"
    ) {
      throw new Error("Attempt was not available after app restart");
    }
    console.log("PASS: attempt and audit event remain available after app restart.");

    console.log(compose(["down"]));
    console.log("Compose stopped; named volume retained (not removed).");
    console.log(compose(["up", "-d"]));
    await waitForHealthyService("db");
    await waitForHealthyService("app");
    const restoredAttempt = await requestJson(`${baseUrl}/api/attempts/${attempt.attemptId}`);
    if (
      restoredAttempt.attemptId !== attempt.attemptId ||
      restoredAttempt.auditTrail[0]?.type !== "attempt.submitted"
    ) {
      throw new Error("Attempt was not available after recreating the database container");
    }
    console.log("PASS: attempt and audit event persisted across full stack recreation via named volume.");
    console.log(`Attempt ID: ${attempt.attemptId}`);
    console.log(compose(["ps"]));
  } finally {
    if (stackStarted) {
      console.log(compose(["down"]));
      console.log("Compose stopped; named volume retained (not removed).");
    }
  }
}

verify().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
