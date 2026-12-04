const ACTIVE_STAGES = ["applied", "screening", "interview", "offer"];
const TERMINAL_STAGES = ["rejected", "withdrawn"];
const ALL_STAGES = [...ACTIVE_STAGES, ...TERMINAL_STAGES];

class RuleViolation extends Error {
  constructor(message) {
    super(message);
    this.name = "RuleViolation";
  }
}

function parseDate(value, fieldName) {
  const parsed = new Date(value);
  if (typeof value !== "string" || Number.isNaN(parsed.getTime())) {
    throw new RuleViolation(`${fieldName} must be a valid ISO date`);
  }
  return parsed;
}

function validateFollowUp({ appliedAt, followUpAt, now }) {
  if (followUpAt === undefined || followUpAt === null || followUpAt === "") return null;

  const appliedDate = parseDate(appliedAt, "appliedAt");
  const followUpDate = parseDate(followUpAt, "followUpAt");
  const currentTime = now instanceof Date ? now : new Date(now);

  if (followUpDate.getTime() <= currentTime.getTime()) {
    throw new RuleViolation("followUpAt must be in the future");
  }
  if (followUpDate.getTime() < appliedDate.getTime()) {
    throw new RuleViolation("followUpAt cannot be before appliedAt");
  }

  return followUpDate.toISOString();
}

function validateStageTransition(currentStage, nextStage) {
  if (!ALL_STAGES.includes(currentStage) || !ALL_STAGES.includes(nextStage)) {
    throw new RuleViolation("Unknown application stage");
  }
  if (TERMINAL_STAGES.includes(currentStage) && nextStage !== currentStage) {
    throw new RuleViolation(`Cannot move an application out of terminal stage "${currentStage}"`);
  }
  return nextStage;
}

function createApplication(input, { now = new Date() } = {}) {
  const company = typeof input.company === "string" ? input.company.trim() : "";
  const jobTitle = typeof input.jobTitle === "string" ? input.jobTitle.trim() : "";
  if (!company) throw new RuleViolation("company is required");
  if (!jobTitle) throw new RuleViolation("jobTitle is required");

  const appliedAt = parseDate(input.appliedAt, "appliedAt").toISOString();
  const followUpAt = validateFollowUp({
    appliedAt,
    followUpAt: input.followUpAt,
    now,
  });

  return {
    company,
    jobTitle,
    stage: "applied",
    appliedAt,
    followUpAt,
    createdAt: now.toISOString(),
  };
}

module.exports = {
  RuleViolation,
  createApplication,
  validateFollowUp,
  validateStageTransition,
};
