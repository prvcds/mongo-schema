const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { createServer } = require("../src/server");

let server;
let baseUrl;

before(async () => {
  server = createServer().listen(0, "127.0.0.1");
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

test("authenticated patient can read only their own appointments", async () => {
  const response = await fetch(`${baseUrl}/api/patients/patient-1/appointments`, {
    headers: { authorization: "Bearer demo-session-patient-1" },
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(body.appointments.length, 1);
  assert.deepEqual(body.appointments[0], {
    id: "appointment-demo-1",
    startsAt: "2026-12-10T17:00:00.000Z",
    visitType: "primary-care",
  });
  assert.equal("patientId" in body.appointments[0], false);
});

test("blocks an insecure direct-object-reference attempt", async () => {
  const response = await fetch(`${baseUrl}/api/patients/patient-2/appointments`, {
    headers: { authorization: "Bearer demo-session-patient-1" },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Appointment access denied" });
});

test("requires authentication and rejects malformed patient identifiers", async () => {
  const unauthenticated = await fetch(`${baseUrl}/api/patients/patient-1/appointments`);
  assert.equal(unauthenticated.status, 401);

  const invalidId = await fetch(`${baseUrl}/api/patients/patient-1%27%20OR%201=1/appointments`, {
    headers: { authorization: "Bearer demo-session-patient-1" },
  });
  assert.equal(invalidId.status, 404);
});
