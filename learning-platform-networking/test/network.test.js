const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { after, before, test } = require("node:test");
const path = require("node:path");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const root = path.join(__dirname, "..");
let api;
let apiUrl;

async function waitForServer(child, port) {
  const address = `http://127.0.0.1:${port}/health`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error("API child exited before starting");
    try {
      const response = await fetch(address);
      if (response.ok) return;
    } catch {
      await delay(50);
    }
  }
  throw new Error("API child did not become ready");
}

before(async () => {
  const net = require("node:net");
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  api = spawn(process.execPath, [path.join(root, "src", "api-server.js")], {
    cwd: root,
    env: {
      ...process.env,
      API_PORT: String(port),
      CORS_ALLOWED_ORIGIN: "http://localhost:4311",
    },
    stdio: "ignore",
  });
  apiUrl = `http://127.0.0.1:${port}`;
  await waitForServer(api, port);
});

after(async () => {
  if (api && api.exitCode === null) {
    api.kill();
    await once(api, "exit");
  }
});

test("CORS preflight allows the configured web origin", async () => {
  const response = await fetch(`${apiUrl}/api/courses/course-web-basics/quizzes/quiz-http/attempts`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:4311",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:4311");
  assert.match(response.headers.get("access-control-allow-headers"), /Authorization/i);
});

test("CORS preflight rejects a mismatched web origin", async () => {
  const response = await fetch(`${apiUrl}/api/courses/course-web-basics/quizzes/quiz-http/attempts`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:4312",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });

  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("quiz attempt returns 401 without auth and 201 for a valid student token", async () => {
  const endpoint = `${apiUrl}/api/courses/course-web-basics/quizzes/quiz-http/attempts`;
  const payload = JSON.stringify({ answers: { q1: "A" } });
  const noToken = await fetch(endpoint, {
    method: "POST",
    headers: {
      Origin: "http://localhost:4311",
      "Content-Type": "application/json",
    },
    body: payload,
  });
  assert.equal(noToken.status, 401);

  const authenticated = await fetch(endpoint, {
    method: "POST",
    headers: {
      Origin: "http://localhost:4311",
      "Content-Type": "application/json",
      Authorization: "Bearer demo-student-token",
    },
    body: payload,
  });
  assert.equal(authenticated.status, 201);
  assert.equal(authenticated.headers.get("access-control-allow-origin"), "http://localhost:4311");
});
