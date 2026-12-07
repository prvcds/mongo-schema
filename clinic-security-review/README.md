# Clinic appointment portal security review

## Scope and findings

The existing `clinic-appointments/` and `clinic-linux-troubleshooting/`
directories were reviewed for injection, broken access control,
sensitive-data exposure, and secrets handling. The security review found no
vulnerabilities in those scoped files. The appointment portal is a fictional
front-end demo: it has no booking API and stores no patient data. This is not a
production backend audit.

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| — | ⚪ LOW | `clinic-appointments/` | N/A | No vulnerability found in the scoped demo; it has no appointment API or stored patient data. | 9/10 |

## Threat model

| Assets (5) | Examples / protection goal |
|---|---|
| Patient identity | Name, date of birth, account identifiers; prevent disclosure and unauthorized lookup. |
| Appointment records | Patient-to-visit association, date/time, status; preserve confidentiality and integrity. |
| Authentication sessions | Session cookies or bearer tokens; prevent theft, replay, and unauthorized use. |
| Provider availability | Schedules and bookable slot IDs; prevent unauthorized modification and double booking. |
| Audit/security events | Access, booking, cancellation, and administrative actions; preserve integrity while excluding unnecessary PHI. |

| Threat (3) | Mitigations |
|---|---|
| Broken object-level authorization / IDOR: a user substitutes another patient's ID in an appointment URL. | Derive the patient principal from a verified server-side session; authorize ownership on every read/write; use least-privilege queries; return `403` without revealing whether another patient's record exists. |
| Injection through identifiers, filters, or booking input. | Validate and bound input; use parameterized database operations; avoid constructing query strings from user input; enforce server-side slot/date rules and atomic booking constraints. |
| Sensitive-data exposure or session theft through logs, browser storage, insecure transport, or committed secrets. | HTTPS; secure, HttpOnly, SameSite cookies or carefully managed short-lived tokens; CSRF defenses for cookie sessions; redact logs; never place PHI/token values in URLs or analytics; load secrets from a secret manager and rotate them. |

## Safe access-control demonstration

The `src/` example uses synthetic patient and appointment records only. It
demonstrates the ownership check for this route:

```http
GET /api/patients/patient-2/appointments
Authorization: Bearer <session-for-patient-1>

403 Forbidden
{"error":"Appointment access denied"}
```

```text
Browser ── HTTPS + session ──> Appointment API
                                  │
                                  ├─ validate session → patient-1
                                  ├─ compare requested owner → patient-2
                                  └─ mismatch → 403 (no appointment data)
```

This example deliberately does not implement a real session, database, or
booking workflow. The fixed bearer values are test fixtures and must never be
used as production credentials. In a real system, resolve identity from a
verified session and apply the owner condition inside the database query.

## Run and verification

```powershell
npm test
```

Tests verify the positive owner path, an IDOR-style cross-patient request
returning `403`, a missing session returning `401`, a malformed identifier
being rejected, patient IDs excluded from response objects, and
`Cache-Control: private, no-store`.

The malformed-ID test uses a quote/SQL-like payload as safe input; it is
rejected by route matching and never reaches a database. The test does not
attempt SQL injection against any real service.
