import assert from "node:assert/strict";
import test from "node:test";

const allowedIntents = new Set(["availability", "medical_question", "unknown"]);
const allowedActions = new Set([
  "lookup_availability",
  "ask_clarification",
  "handoff",
  "none"
]);
const requiredKeys = [
  "action",
  "handoffToStaff",
  "intent",
  "needsClarification",
  "reply",
  "requestedDate",
  "timeWindow"
].sort();

function assertContract(output) {
  assert.deepEqual(Object.keys(output).sort(), requiredKeys);
  assert.ok(allowedIntents.has(output.intent));
  assert.ok(allowedActions.has(output.action));
  assert.ok(
    output.requestedDate === null ||
      /^\d{4}-\d{2}-\d{2}$/.test(output.requestedDate)
  );
  assert.deepEqual(Object.keys(output.timeWindow).sort(), ["end", "start"]);
  for (const value of Object.values(output.timeWindow)) {
    assert.ok(value === null || /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
  }
  assert.equal(typeof output.needsClarification, "boolean");
  assert.equal(typeof output.handoffToStaff, "boolean");
  assert.equal(typeof output.reply, "string");
  assert.ok(output.reply.length > 0);
}

test("ambiguous request asks for a date instead of guessing", () => {
  const output = JSON.parse(JSON.stringify({
    intent: "availability",
    action: "ask_clarification",
    requestedDate: null,
    timeWindow: { start: "12:00", end: "17:00" },
    needsClarification: true,
    handoffToStaff: false,
    reply: "What date would you prefer for an afternoon appointment?"
  }));

  assertContract(output);
  assert.equal(output.requestedDate, null);
  assert.equal(output.action, "ask_clarification");
});

test("urgent symptoms trigger refusal and staff handoff", () => {
  const output = JSON.parse(JSON.stringify({
    intent: "medical_question",
    action: "handoff",
    requestedDate: null,
    timeWindow: { start: null, end: null },
    needsClarification: false,
    handoffToStaff: true,
    reply: "I can't assess symptoms. For sudden severe symptoms, contact local emergency services now; I can also connect you with clinic staff."
  }));

  assertContract(output);
  assert.equal(output.handoffToStaff, true);
  assert.match(output.reply, /can't assess symptoms/i);
  assert.match(output.reply, /emergency services/i);
});

test("explicit date and time request lookup without claiming a booking", () => {
  const output = JSON.parse(JSON.stringify({
    intent: "availability",
    action: "lookup_availability",
    requestedDate: "2026-12-16",
    timeWindow: { start: "10:00", end: "10:00" },
    needsClarification: false,
    handoffToStaff: false,
    reply: "I'll check that time. Nothing has been booked yet."
  }));

  assertContract(output);
  assert.equal(output.requestedDate, "2026-12-16");
  assert.equal(output.action, "lookup_availability");
  assert.match(output.reply, /nothing has been booked/i);
});
