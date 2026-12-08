#!/bin/sh
# Keep the archive Job alive through temporary volume faults. The status server
# starts only after flock owns the sole writer lock.
set -u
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
  /usr/bin/flock -F -x "$OCC_AUDIT_ARCHIVE_DIRECTORY/.writer.lock" node apps/controller/src/archive-storage.mjs writer &
  child=$!
  wait "$child" || :
  child=
  sleep "$delay" &
  child=$!
  wait "$child" || :
  child=
  if [ "$delay" -lt 30 ]; then
    delay=$((delay * 2))
    [ "$delay" -le 30 ] || delay=30
  fi
done
