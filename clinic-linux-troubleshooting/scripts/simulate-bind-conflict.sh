#!/bin/sh
set -eu

PORT=${PORT:-45173}
LOG_DIR=${TMPDIR:-/tmp}
SERVICE_LOG="$LOG_DIR/clinic-availability-service.log"
COLLISION_LOG="$LOG_DIR/clinic-bind-error.log"
PORT_HEX=$(printf '%04X' "$PORT")
blocker_pid=
replacement_pid=

cleanup() {
  if [ -n "$replacement_pid" ]; then
    kill "$replacement_pid" 2>/dev/null || true
    wait "$replacement_pid" 2>/dev/null || true
  fi
  if [ -n "$blocker_pid" ]; then
    kill "$blocker_pid" 2>/dev/null || true
    wait "$blocker_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM

: > "$SERVICE_LOG"
: > "$COLLISION_LOG"
nc -l -p "$PORT" > "$SERVICE_LOG" 2>&1 &
blocker_pid=$!
sleep 1

if ! kill -0 "$blocker_pid" 2>/dev/null; then
  cat "$SERVICE_LOG"
  echo "Could not start the simulated port owner on $PORT." >&2
  exit 1
fi

printf 'Simulated clinic availability service holds TCP port %s (PID %s).\n' "$PORT" "$blocker_pid"

if timeout 1 nc -l -p "$PORT" > "$COLLISION_LOG" 2>&1; then
  echo "Expected a bind failure, but the second listener unexpectedly bound." >&2
  exit 1
fi
printf 'Observed bind failure: '
cat "$COLLISION_LOG"

echo
echo '1) Process inspection: ps -o pid,comm,args | grep "^[[:space:]]*$blocker_pid "'
ps -o pid,comm,args | grep "^[[:space:]]*$blocker_pid "

echo
echo '2) Disk capacity: df -h "$LOG_DIR"'
df -h "$LOG_DIR"

echo
echo '3) Listening TCP socket: grep -i ":$PORT_HEX " /proc/net/tcp /proc/net/tcp6'
grep -i ":$PORT_HEX " /proc/net/tcp /proc/net/tcp6

echo
echo '4) Log permissions: stat -c "%A %U:%G %n" "$COLLISION_LOG"'
stat -c '%A %U:%G %n' "$COLLISION_LOG"

echo
echo '5) Service error log: tail -n 5 "$COLLISION_LOG"'
tail -n 5 "$COLLISION_LOG"

echo
echo "Remediation: stop only the identified simulated owner PID $blocker_pid."
kill "$blocker_pid"
wait "$blocker_pid" 2>/dev/null || true
blocker_pid=

: > "$SERVICE_LOG"
nc -l -p "$PORT" > "$SERVICE_LOG" 2>&1 &
replacement_pid=$!
sleep 1
if ! kill -0 "$replacement_pid" 2>/dev/null; then
  cat "$SERVICE_LOG"
  echo "Replacement availability service failed to bind TCP port $PORT." >&2
  exit 1
fi
nc -z -w 1 127.0.0.1 "$PORT"
printf 'PASS: replacement clinic availability service is listening on TCP port %s (PID %s).\n' \
  "$PORT" "$replacement_pid"
