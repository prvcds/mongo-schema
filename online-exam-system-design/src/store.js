const crypto = require("node:crypto");

const SAMPLE_EXAMS = {
  "exam-systems-101": [
    {
      questionId: "q1",
      prompt: "Which component absorbs an exam-start read burst for immutable question sets?",
      options: [
        "Read-through Redis cache with TTL",
        "Unbounded client polling",
        "Primary write lock",
        "Manual database backups",
      ],
      answerKey: "Read-through Redis cache with TTL",
    },
    {
      questionId: "q2",
      prompt: "Why should attempt audit events use an append-only collection rather than an unbounded array?",
      options: [
        "To avoid hitting document size limits and write amplification",
        "To disable schema validation",
        "To allow silent event overwrites",
        "To bypass database indexes",
      ],
      answerKey: "To avoid hitting document size limits and write amplification",
    },
  ],
};

/**
 * In-memory simulation of the primary MongoDB replica set + transactional
 * outbox for exam questions, attempts, and append-only audit events.
 */
class ExamStore {
  constructor({ seedExams = SAMPLE_EXAMS, questionReadDelayMs = 0 } = {}) {
    this.primaryHealthy = true;
    this.questionReadDelayMs = questionReadDelayMs;
    this.questionsByExam = new Map();
    this.attemptsById = new Map();
    this.idempotencyIndex = new Map();
    this.auditEventsByAttempt = new Map();
    this.seenEventIds = new Set();
    this.outbox = new Map();

    for (const [examId, questions] of Object.entries(seedExams)) {
      this.questionsByExam.set(
        examId,
        questions.map((question) => ({ ...question, options: [...question.options] })),
      );
    }
  }

  setPrimaryHealthy(healthy) {
    this.primaryHealthy = Boolean(healthy);
  }

  assertPrimaryHealthy() {
    if (!this.primaryHealthy) {
      const error = new Error("Primary database unavailable");
      error.code = "DB_UNAVAILABLE";
      throw error;
    }
  }

  async ping() {
    this.assertPrimaryHealthy();
    return { ok: 1 };
  }

  /**
   * Projects only safe delivery fields; answerKey remains confined to the DB.
   */
  async getPublicQuestions(examId) {
    this.assertPrimaryHealthy();
    if (this.questionReadDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.questionReadDelayMs));
    }

    const records = this.questionsByExam.get(examId);
    if (!records || records.length === 0) return null;

    return records.map(({ questionId, prompt, options }) => ({
      questionId,
      prompt,
      options: [...options],
    }));
  }

  /**
   * Commits an attempt, its initial audit event, and an outbox record atomically.
   * Duplicate requests sharing (examId, candidateId, idempotencyKey) replay the
   * committed record without creating duplicate attempts or audit rows.
   */
  async createAttemptWithAudit({ examId, candidateId, answers, idempotencyKey, occurredAt }) {
    this.assertPrimaryHealthy();

    const examQuestions = this.questionsByExam.get(examId);
    if (!examQuestions || examQuestions.length === 0) {
      return { status: "not_found" };
    }

    const dedupeKey = `${examId}:${candidateId}:${idempotencyKey}`;
    const existingAttemptId = this.idempotencyIndex.get(dedupeKey);
    if (existingAttemptId) {
      return {
        status: "replayed",
        attempt: this.cloneAttempt(this.attemptsById.get(existingAttemptId)),
        auditEvents: this.getAuditEventsSync(existingAttemptId),
      };
    }

    const allowedIds = new Set(examQuestions.map((question) => question.questionId));
    const submittedIds = Object.keys(answers);
    const allValid =
      submittedIds.length > 0 &&
      submittedIds.every(
        (questionId) => allowedIds.has(questionId) && typeof answers[questionId] === "string",
      );

    if (!allValid) {
      return { status: "invalid_answers" };
    }

    const timestamp = occurredAt || new Date().toISOString();
    const attemptId = `att-${crypto.randomUUID()}`;
    const eventId = `evt-${crypto.randomUUID()}`;

    const attempt = {
      attemptId,
      examId,
      candidateId,
      idempotencyKey,
      status: "submitted",
      answers: { ...answers },
      startedAt: timestamp,
      submittedAt: timestamp,
      version: 1,
    };

    const initialEvent = {
      eventId,
      attemptId,
      seq: 1,
      eventType: "attempt.submitted",
      actorId: candidateId,
      occurredAt: timestamp,
      payload: {
        examId,
        answeredQuestionIds: [...submittedIds].sort(),
      },
    };

    const outboxRecord = {
      outboxId: `out-${crypto.randomUUID()}`,
      eventId,
      attemptId,
      eventType: initialEvent.eventType,
      status: "pending",
      createdAt: timestamp,
    };

    this.attemptsById.set(attemptId, attempt);
    this.idempotencyIndex.set(dedupeKey, attemptId);
    this.auditEventsByAttempt.set(attemptId, [initialEvent]);
    this.seenEventIds.add(eventId);
    this.outbox.set(eventId, outboxRecord);

    return {
      status: "created",
      attempt: this.cloneAttempt(attempt),
      initialEvent: { ...initialEvent },
      outboxRecord: { ...outboxRecord },
    };
  }

  /**
   * Appends a strictly monotonic sequence audit event and stages its outbox item.
   */
  async appendAuditEvent({ attemptId, eventId, eventType, actorId, payload = {}, occurredAt }) {
    this.assertPrimaryHealthy();

    const attempt = this.attemptsById.get(attemptId);
    if (!attempt) {
      return { status: "not_found" };
    }

    if (this.seenEventIds.has(eventId)) {
      const existing = (this.auditEventsByAttempt.get(attemptId) || []).find(
        (event) => event.eventId === eventId,
      );
      if (!existing) {
        return { status: "conflict", error: "eventId already belongs to another attempt" };
      }
      return { status: "replayed", event: { ...existing } };
    }

    const events = this.auditEventsByAttempt.get(attemptId) || [];
    const nextSeq = events.length + 1;
    const timestamp = occurredAt || new Date().toISOString();

    const event = {
      eventId,
      attemptId,
      seq: nextSeq,
      eventType,
      actorId,
      occurredAt: timestamp,
      payload: { ...payload },
    };

    const outboxRecord = {
      outboxId: `out-${crypto.randomUUID()}`,
      eventId,
      attemptId,
      eventType,
      status: "pending",
      createdAt: timestamp,
    };

    events.push(event);
    this.auditEventsByAttempt.set(attemptId, events);
    this.seenEventIds.add(eventId);
    this.outbox.set(eventId, outboxRecord);

    return {
      status: "created",
      event: { ...event },
      outboxRecord: { ...outboxRecord },
    };
  }

  async getAttemptAudit(attemptId) {
    this.assertPrimaryHealthy();
    const attempt = this.attemptsById.get(attemptId);
    if (!attempt) return null;

    const auditEvents = this.getAuditEventsSync(attemptId).map((event) => ({
      ...event,
      exportStatus: this.outbox.get(event.eventId)?.status || "unknown",
    }));

    return {
      attempt: this.cloneAttempt(attempt),
      auditEvents,
    };
  }

  markOutboxExported(eventId) {
    const record = this.outbox.get(eventId);
    if (record) {
      record.status = "exported";
    }
  }

  getPendingOutbox() {
    return Array.from(this.outbox.values())
      .filter((record) => record.status === "pending")
      .map((record) => ({ ...record }));
  }

  getAuditEventsSync(attemptId) {
    return (this.auditEventsByAttempt.get(attemptId) || []).map((event) => ({
      ...event,
      payload: { ...event.payload },
    }));
  }

  cloneAttempt(attempt) {
    return {
      ...attempt,
      answers: { ...attempt.answers },
    };
  }
}

module.exports = {
  ExamStore,
  SAMPLE_EXAMS,
};
