const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  RuleViolation,
  validateFollowUp,
  validateStageTransition,
} = require("../src/domain");

const now = new Date("2026-12-04T10:00:00.000Z");
const appliedAt = "2026-12-01T10:00:00.000Z";

test("rejects a follow-up reminder at or before the current time", () => {
  for (const followUpAt of [
    "2026-12-04T09:59:59.999Z",
    "2026-12-04T10:00:00.000Z",
  ]) {
    assert.throws(
      () => validateFollowUp({ appliedAt, followUpAt, now }),
      (error) => error instanceof RuleViolation && /must be in the future/.test(error.message),
    );
  }
});

test("rejects a follow-up date before the application was submitted", () => {
  assert.throws(
    () => validateFollowUp({
      appliedAt: "2026-12-08T10:00:00.000Z",
      followUpAt: "2026-12-06T09:59:59.999Z",
      now,
    }),
    (error) => error instanceof RuleViolation && /cannot be before appliedAt/.test(error.message),
  );
});

test("does not allow a rejected application to return to an active stage", () => {
  assert.throws(
    () => validateStageTransition("rejected", "interview"),
    (error) => error instanceof RuleViolation && /terminal stage "rejected"/.test(error.message),
  );
});
