# Day 16 — Queue & background jobs

## Task: notify a project owner about new feedback

After feedback is validated and saved for a portfolio project, send the owner an
email notification in the background. The API should not wait for the email
provider: a temporary provider outage must not prevent a visitor from submitting
feedback. This extends the `express-feedback` prototype, which currently does
not persist feedback or send email.

### Job contract

```json
{
  "schemaVersion": 1,
  "eventId": "evt_01J...",
  "feedbackId": "fb_01J...",
  "projectId": "portfolio-site",
  "ownerId": "user_42",
  "createdAt": "2026-12-11T04:00:00.000Z",
  "idempotencyKey": "feedback-owner-email:fb_01J..."
}
```

Store feedback and an outbox event in one database transaction. An outbox
dispatcher publishes the event to a BullMQ/Redis queue; the worker loads the
feedback and owner email from storage rather than putting message text or email
addresses in the job. Keep feedback as the source of truth if notification
delivery is delayed or fails.

### Delivery policy and UX

- Retry transient timeouts, rate limits, and provider 5xx responses up to five
  attempts, with exponential delays of 1, 5, 25, and 120 seconds plus jitter
  (capped at five minutes). Do not retry invalid addresses or other permanent
  4xx errors.
- After retries are exhausted, move the job to a dead-letter queue, record
  `notificationStatus: "failed"` with the reason, and alert an operator.
  Correct the issue and replay from the DLQ with the same idempotency key.
- Deduplicate by `eventId`/`feedbackId` in the delivery record and pass the
  idempotency key to the email provider. This makes retries safe when the
  provider supports idempotent sends.
- Return `201 Created` once feedback and its outbox event are committed, with
  `notificationStatus: "queued"`. Show the visitor “Feedback submitted.”
  In the project owner's dashboard show “New feedback notification: sending”,
  then “sent” or “needs attention”; email failure never rolls back feedback.

### Edge case: provider accepted email, worker crashed

The provider accepts the email, but the worker crashes before acknowledging the
job. The queue redelivers after the visibility timeout. The worker retries with
the same idempotency key; the provider returns the original send result instead
of sending a duplicate, and the worker records the delivery as sent. If the
provider cannot deduplicate sends, exactly-once email cannot be guaranteed:
record that limitation and reconcile delivery status before replaying.
