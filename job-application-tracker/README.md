# Job application tracker: focused testing strategy

Small Express API for recording job applications and follow-up reminders. It
uses an in-memory repository so the test setup is fast and deterministic; data
resets on restart and this is not intended as a production database.

Applications may include a résumé or cover letter in PDF format. The example
uses synthetic records and a local private file store; do not upload real
applicant documents to this in-memory demo.

## Setup and test

```powershell
npm install
npm test
```

For the local API, configure a demo session in the same PowerShell window:

```powershell
$env:DEMO_USER_ID = "local-user"
$env:DEMO_SESSION_TOKEN = (node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")
$env:JOB_UPLOAD_DIR = "$HOME\.job-application-tracker\private-uploads"
npm start
```

The upload directory defaults to a private folder under the user's home
directory, outside the app's public routes. `DEMO_SESSION_TOKEN` is a local
development credential; production must use the application's real
authenticated session middleware and enforce ownership in the persistent data
store. On Windows, restrict the upload directory with NTFS ACLs; Node's POSIX
file mode flags are not a substitute for Windows ACL configuration.

Create an application with `POST http://127.0.0.1:4320/api/applications` and
the configured bearer session:

```json
{
  "company": "Northstar Labs",
  "jobTitle": "Product Engineer",
  "appliedAt": "2026-12-03T20:00:00.000Z",
  "followUpAt": "2026-12-08T10:00:00.000Z"
}
```

Send `Authorization: Bearer $env:DEMO_SESSION_TOKEN` with that request. Upload
a PDF with `POST /api/applications/:id/documents` as
`multipart/form-data`: include a `file` field and `documentType` set to `resume`
or `cover-letter`, using the same authorization header.

## Upload flow

```text
Authenticated applicant
      │ POST multipart PDF + documentType
      ▼
Session check → application owner check → 5 MiB / one-file limit
      │
      ├─ declared MIME must be application/pdf
      ├─ PDF signature must start with %PDF-
      └─ invalid input → 400 / 401 / 404 / 413 / 415
      │
      ▼
Private storage: random UUID.pdf, exclusive create, 0600 file / 0700 directory
      │
      ├─ metadata insert succeeds → 201 (metadata only)
      └─ metadata insert fails → delete stored blob → generic 500
      │
      ▼
Owner-checked download → attachment + nosniff + private, no-store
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

The upload integration cases verify a synthetic PDF upload/download, generated
storage names despite a traversal-like client filename, private POSIX
permissions where supported, cross-user access denial, missing authentication,
MIME and PDF-signature rejection, the 5 MiB limit, document-type validation,
and file cleanup when metadata persistence fails.

## Trade-offs

- Dates are ISO timestamps and normalized to UTC; the reminder must be strictly
  future-dated relative to the injected server clock.
- Stage transitions are modeled as a domain rule, but the example API currently
  only creates/reads applications. A stage-update route should call
  `validateStageTransition` before writing.
- The fixed clock and in-memory repository prioritize readable deterministic
  tests over persistence. Production should use a database and inject a
  trustworthy server clock; do not rely on a client-supplied "now".
- Uploads are restricted to PDF, maximum 5 MiB, and stored under random names
  outside the app's static/public paths. The original filename is discarded;
  downloads use a fixed attachment name. MIME and signature checks are useful
  gates, not malware scanning: production should scan/quarantine PDFs, use
  private object storage with encryption and lifecycle controls, and apply
  authorization on every document request.
- The example keeps file bytes in bounded memory before writing. Production
  should stream to a private quarantine/object-storage destination with
  concurrency limits. A persistent metadata store and file store need an
  outbox/cleanup reconciliation job for process crashes between file and
  metadata writes; the in-process rollback covers handled metadata errors.

## Verification

Run `npm test`. The three domain edge cases and application/upload integration
tests should all pass; tests use synthetic PDFs in a temporary directory, then
remove that exact test directory.
