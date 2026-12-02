# Linux clinic service troubleshooting

This exercise applies Linux process, disk, port, permission, and log checks to
the clinic appointment portal's availability service. It simulates a stale
process holding the availability listener port, confirms a second service
cannot bind, identifies and stops only the simulated process, then verifies a
replacement listener.

The demo uses fake availability and no patient data. Run it in a Linux shell
with `nc` (netcat), `timeout`, and standard `/proc` tools:

```sh
sh scripts/simulate-bind-conflict.sh
```

By default the demo uses TCP port `45173`. To check a different port, for
example the portal's local Vite development port, set `PORT=5173` before
running. Use an unprivileged port above 1024 unless the service specifically
requires otherwise.

## Five diagnostic commands used

The simulation runs these commands against its own service process and
temporary log files:

1. `ps -o pid,comm,args | grep "^[[:space:]]*$blocker_pid "` — verify which
   process owns the simulated service process.
2. `df -h "$LOG_DIR"` — check capacity for service logs and temporary data.
3. `grep -i ":$PORT_HEX " /proc/net/tcp /proc/net/tcp6` — confirm the port has
   a TCP LISTEN socket (`0A`) while the simulated owner is active. On a full
   Linux distro, `ss -ltnp "sport = :$PORT"` is a more readable equivalent.
4. `stat -c '%A %U:%G %n' "$COLLISION_LOG"` — check the error log's permissions
   and owner.
5. `tail -n 5 "$COLLISION_LOG"` — read the latest bind error.

For a deployed portal, corresponding operational checks might be:

```sh
ps -eo pid,user,comm,args | grep '[c]linic'
df -h /var/log
sudo ss -ltnp 'sport = :5173'
stat -c '%A %U:%G %n' /var/log/clinic-api
sudo journalctl -u clinic-api --since '10 minutes ago' --no-pager
```

## Troubleshooting the bind failure

```text
Browser ── GET /api/appointments/availability?date=YYYY-MM-DD ──> Clinic API
                                                                  │
                                                                  └── TCP :45173
                                                                       ↑
                                                stale process owns listener
```

The simulation reports `nc: bind: Address in use`, checks the listener and
process, and shows the bind-error log. Resolution is to stop the known stale
service using its service manager (for example, `sudo systemctl restart
clinic-api`) or, in this isolated simulation only, its exact reported PID. Do
not kill an arbitrary PID from a port scan or terminate a process before
confirming its service identity. It then starts a replacement listener and
checks the port with `nc -z`.

The existing portal's availability UI is a front-end demo, not an API server.
A real availability response should return only the selected date, time zone,
and bookable slot IDs/times—never patient details or internal provider notes.
Avoid logging access tokens, patient identifiers, or appointment payloads
during incident response.

Example patient-safe response:

```http
GET /api/appointments/availability?date=2026-12-03

200 OK
{"date":"2026-12-03","timezone":"America/Los_Angeles","slots":[{"id":"slot_01","startsAt":"2026-12-03T17:00:00Z"}]}
```

## Verification evidence

Verified in the available WSL2 Linux shell (`docker-desktop`, BusyBox tools):

```text
Simulated clinic availability service holds TCP port 45173 (PID <pid>).
Observed bind failure: nc: bind: Address in use

1) Process inspection: ...
  PID COMMAND          COMMAND
  <pid> nc             nc -l -p 45173

2) Disk capacity: ...
Filesystem ... Use% Mounted on

3) Listening TCP socket: ...
...:B075 ... 0A ...

4) Log permissions: ...
-rw-r--r-- root:root /tmp/clinic-bind-error.log

5) Service error log: ...
nc: bind: Address in use

Remediation: stop only the identified simulated owner PID <pid>.
PASS: replacement clinic availability service is listening on TCP port 45173 (PID <pid>).
```

The PIDs, disk figures, and TCP row vary between runs. The script cleans up its
own simulated listener processes when it exits. WSL's minimal `docker-desktop`
distribution does not include `ss` or systemd/journald, so the reproducible
exercise inspects `/proc/net/tcp` and a temporary service log; use `ss` and
`journalctl` on a full Linux host as shown above.
