const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const MemoryRepository = require("../src/memory-repository");
const createApp = require("../src/app");

const FIXED_NOW = new Date("2026-12-04T10:00:00.000Z");
let server;
let baseUrl;
let repository;

before(async () => {
  repository = new MemoryRepository();
  server = createApp({
    repository,
    clock: () => new Date(FIXED_NOW),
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

test("POST /api/applications creates a normalized record with its follow-up reminder", async () => {
  const response = await fetch(`${baseUrl}/api/applications`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      company: "  Northstar Labs  ",
      jobTitle: "  Product Engineer ",
      appliedAt: "2026-12-03T15:00:00-05:00",
      followUpAt: "2026-12-08T10:00:00.000Z",
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.match(body.application.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(body.application, {
    id: body.application.id,
    company: "Northstar Labs",
    jobTitle: "Product Engineer",
    stage: "applied",
    appliedAt: "2026-12-03T20:00:00.000Z",
    followUpAt: "2026-12-08T10:00:00.000Z",
    createdAt: FIXED_NOW.toISOString(),
  });
  assert.deepEqual(repository.findById(body.application.id), body.application);

  const readResponse = await fetch(`${baseUrl}/api/applications/${body.application.id}`);
  assert.equal(readResponse.status, 200);
  assert.deepEqual((await readResponse.json()).application, body.application);
});
