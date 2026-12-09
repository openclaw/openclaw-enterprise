#!/bin/sh
# Keep the writer container alive through temporary volume faults. The status server
# starts only after flock owns the sole writer lock.
set -u
umask 077
child=
stop() {
  trap - TERM INT
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || :
    wait "$child" 2>/dev/null || :
  fi
  exit 0
}
trap stop TERM INT
delay=1
while :; do
  started=$(date +%s)
  /usr/bin/flock -F -x "$OCC_AUDIT_ARCHIVE_DIRECTORY/.writer.lock" node apps/controller/src/archive-storage.mjs writer &
  child=$!
  wait "$child" || :
  child=
  # A writer that ran for a minute was healthy: retry its loss quickly again.
  [ $(($(date +%s) - started)) -lt 60 ] || delay=1
  sleep "$delay" &
  child=$!
  wait "$child" || :
  child=
  if [ "$delay" -lt 30 ]; then
    delay=$((delay * 2))
    [ "$delay" -le 30 ] || delay=30
  fi
done
