# Job application tracker: focused testing strategy

Small Express API for recording job applications and follow-up reminders. It
uses an in-memory repository so the test setup is fast and deterministic; data
resets on restart and this is not intended as a production database.

## Setup and test

```powershell
npm install
npm test
npm start
```

Create an application with `POST http://127.0.0.1:4320/api/applications`:

```json
{
  "company": "Northstar Labs",
  "jobTitle": "Product Engineer",
  "appliedAt": "2026-12-03T20:00:00.000Z",
  "followUpAt": "2026-12-08T10:00:00.000Z"
}
```

## Test setup and business decisions

`test/domain.test.js` tests pure business rules with a fixed clock, avoiding
sleep/timing flakiness:

1. A reminder must be strictly later than now (including rejecting an
   equal-to-now timestamp). Prevents reminders that are already due when saved.
2. A follow-up cannot predate the application submission. Prevents nonsensical
   chronology caused by a timezone or input error.
3. `rejected` and `withdrawn` are terminal stages. Prevents a closed application
   from silently returning to an active pipeline stage.

`test/applications.integration.test.js` starts the real Express app on an
ephemeral local port with an in-memory repository and injected fixed clock. It
POSTs an application and asserts the `201` status, normalized company/title,
default `applied` stage, UTC-normalized timestamps, generated ID, repository
write, and successful GET read-back. This catches wiring/serialization bugs
that pure unit tests cannot detect.

## Trade-offs

- Dates are ISO timestamps and normalized to UTC; the reminder must be strictly
  future-dated relative to the injected server clock.
- Stage transitions are modeled as a domain rule, but the example API currently
  only creates/reads applications. A stage-update route should call
  `validateStageTransition` before writing.
- The fixed clock and in-memory repository prioritize readable deterministic
  tests over persistence. Production should use a database and inject a
  trustworthy server clock; do not rely on a client-supplied "now".

## Verification

Run `npm test`. The three domain edge cases and one API integration test should
all pass; the edge-case tests assert both the typed rule error and its specific
reason.
