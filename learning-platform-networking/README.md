# Networking and HTTP debugging: learning platform

This local exercise traces a browser quiz-attempt request through a separate
web origin and API origin. The sample learner token and quiz answers are fake;
the service stores attempts only in memory and is for networking education,
not a production authentication system.

## Assumptions

- The browser app runs at `http://localhost:4311`; the API listens on
  `http://127.0.0.1:4310`.
- A real student session supplies a short-lived access token. This demo uses a
  fixed fake token only to keep the request path reproducible.
- The browser sends JSON and an `Authorization` header. These non-simple
  request headers trigger a CORS preflight.
- Local HTTP does not use TLS. Production must serve both origins over HTTPS
  and must not expose real quiz answers or learner identifiers in logs.

## Start the services

Run each command in its own terminal from this folder:

```powershell
npm run start:api
```

```powershell
npm run start:web
```

Open `http://localhost:4311` and click **Submit sample attempt**. The success
response is `201 Created` with an opaque attempt ID, quiz ID, and timestamp.

## Request path

```text
Browser at localhost:4311
  ├─ DNS: localhost resolves to loopback (127.0.0.1 / ::1)
  ├─ TCP: connect to API port 4310
  ├─ TLS: none for this local HTTP demo; production uses HTTPS
  ├─ OPTIONS preflight: POST + Authorization + Content-Type
  └─ POST /api/courses/course-web-basics/quizzes/quiz-http/attempts
       Authorization: Bearer <session token>
       Content-Type: application/json
       {"answers":{"q1":"A","q2":"C"}}
       └─ 201 Created (or 401/400/403/404)
```

### DNS, TCP/TLS, HTTP, and CORS

- **DNS:** The browser resolves the API hostname before connecting. For this
  local test, `127.0.0.1` is already an IP literal and `localhost` resolves to
  loopback. A failure here appears as a name-resolution error and no HTTP
  response.
- **TCP:** The browser establishes a connection to the API host/port. A stopped
  API, blocked port, or port mismatch appears as connection refused/timeout.
- **TLS:** For an HTTPS origin, TLS negotiates encryption and validates the
  server certificate after TCP connects and before HTTP is exchanged. A
  certificate/handshake failure is not an HTTP status. This local demo uses
  HTTP only, so no TLS handshake occurs.
- **HTTP status:** A response proves HTTP reached the server. `201` means the
  demo created a quiz-attempt record, `400` means malformed/invalid payload,
  `401` means no valid demo bearer token, `403` means a disallowed origin, and
  `404` means an unknown path.
- **CORS:** Browsers enforce cross-origin response access. Because the request
  includes `Authorization` and JSON content type, the browser first sends
  `OPTIONS`. The API must allow the exact page origin, `POST`, and both headers.
  CORS is not authentication: non-browser clients can call the API, so the
  server still validates tokens and authorization.

## Reproduce and diagnose a failure

Reproduce a strict CORS mismatch by allowing the wrong origin on the API:

```powershell
$env:CORS_ALLOWED_ORIGIN = "http://localhost:4312"
npm run start:api
```

Reload the page at `http://localhost:4311` and submit. In browser DevTools,
Network shows the `OPTIONS` request returning `403` with no
`Access-Control-Allow-Origin`; Console reports a CORS policy block. The `POST`
does not reach the application handler. This is different from `401`: an
unauthenticated request with an allowed origin returns an HTTP `401` response.

Stop the API and restart it with the matching origin:

```powershell
$env:CORS_ALLOWED_ORIGIN = "http://localhost:4311"
npm run start:api
```

Retry from the same page. The preflight returns `204`, includes the required
allow-origin/method/header values, and the authenticated attempt returns
`201 Created`.

## Test evidence and edge cases

Run:

```powershell
npm test
```

The tests verify that matching-origin preflight is `204`, mismatched-origin
preflight is `403` without a CORS allow-origin header, missing authentication
returns `401`, and a valid fake token creates an attempt with `201`.

Verified locally:

```text
> npm test
tests 3
pass 3
fail 0
```

Browser verification (actual page origin `http://localhost:4311`, API
`http://127.0.0.1:4310`):

```text
Misconfigured CORS_ALLOWED_ORIGIN=http://localhost:4312:
OPTIONS preflight → 403, no Access-Control-Allow-Origin
Browser Console → blocked by CORS policy; POST net::ERR_FAILED
Page → "Browser fetch failed: Failed to fetch"

Corrected CORS_ALLOWED_ORIGIN=http://localhost:4311:
OPTIONS preflight → 204 with matching Access-Control-Allow-Origin
POST quiz attempt → 201 Created
Page → HTTP 201 with attemptId, quizId, answerCount, submittedAt
```

The most useful edge case is a browser/server origin mismatch (`localhost`
versus `127.0.0.1` also counts as cross-origin). It can look like an API outage
in page JavaScript even though the preflight received an HTTP response. Check
Network for the `OPTIONS` status and response headers before debugging the
quiz route itself.
