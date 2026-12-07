const http = require("node:http");

const DEMO_SESSIONS = new Map([
  ["demo-session-patient-1", "patient-1"],
  ["demo-session-patient-2", "patient-2"],
]);

const DEMO_APPOINTMENTS = [
  {
    id: "appointment-demo-1",
    patientId: "patient-1",
    startsAt: "2026-12-10T17:00:00.000Z",
    visitType: "primary-care",
  },
  {
    id: "appointment-demo-2",
    patientId: "patient-2",
    startsAt: "2026-12-11T18:30:00.000Z",
    visitType: "follow-up",
  },
];

function createServer({ sessions = DEMO_SESSIONS, appointments = DEMO_APPOINTMENTS } = {}) {
  return http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "private, no-store");

    const match = /^\/api\/patients\/([a-zA-Z0-9-]+)\/appointments$/.exec(req.url);
    if (!match) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: "Not found" }));
    }

    const patientId = match[1];
    if (!/^patient-[a-zA-Z0-9-]+$/.test(patientId)) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "Invalid patient ID" }));
    }

    const tokenMatch = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || "");
    const authenticatedPatientId = tokenMatch ? sessions.get(tokenMatch[1]) : null;
    if (!authenticatedPatientId) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: "Authentication required" }));
    }

    if (authenticatedPatientId !== patientId) {
      res.writeHead(403);
      return res.end(JSON.stringify({ error: "Appointment access denied" }));
    }

    const patientAppointments = appointments
      .filter((appointment) => appointment.patientId === authenticatedPatientId)
      .map(({ id, startsAt, visitType }) => ({ id, startsAt, visitType }));
    res.writeHead(200);
    return res.end(JSON.stringify({ appointments: patientAppointments }));
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 4330;
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`Synthetic clinic security demo listening on http://127.0.0.1:${port}`);
  });
}

module.exports = { createServer };
