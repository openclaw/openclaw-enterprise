#!/bin/sh
set -eu
umask 077
export LC_ALL=C
cache=${KRB5CCNAME#FILE:}
tgt="$OCE_PRIVATE/tgt"
exported="$OCE_PRIVATE/service"
publish="${cache}.next"
condition_next="${OCE_CONDITION}.next"

cleanup() {
  rm -f "$OCE_CONDITION" "$condition_next" "$publish" "$cache" "$exported" "$tgt"
}
trap cleanup EXIT
trap 'exit 0' TERM INT
cleanup
cat > "$KRB5_CONFIG" <<CONF
[libdefaults]
 default_realm = $OCE_REALM
 dns_lookup_kdc = false
 dns_lookup_realm = false
 dns_canonicalize_hostname = false
 rdns = false
 udp_preference_limit = 1
 forwardable = false
[realms]
 $OCE_REALM = {
  kdc = $OCE_KDC:88
 }
CONF

acquire() {
  rm -f "$exported" "$publish" || return 1
  if [ -s "$cache" ] && timeout 5 kinit -c "$tgt" -R >/dev/null 2>&1; then
    operation=renewed
  else
    rm -f "$tgt" || return 1
    timeout 5 kinit -c "$tgt" -k -t "$OCE_KEYTAB" -l 5m -r 1d "$OCE_PRINCIPAL" >/dev/null 2>&1 || return 1
    operation=acquired
  fi

  # Keep the TGT and all KDC output on the companion-only volume. Only the
  # single service credential can cross into the Harness read-only mount.
  timeout 5 kvno -c "$tgt" --no-store --out-cache "FILE:$exported" "$OCE_SERVICE" >/dev/null 2>&1 || return 1
  klist -s -c "$exported" || return 1
  # Reject a redirected service or any extra ticket before copying any bytes.
  # MIT klist in the C locale starts each credential row with its start date.
  listing=$(klist -c "$exported" 2>/dev/null) || return 1
  printf '%s\n' "$listing" | awk -v service="$OCE_SERVICE" '
    /^[0-9]/ { count++; if ($NF != service) unexpected = 1 }
    END { exit !(count == 1 && !unexpected) }
  ' || return 1
  # Copy across volumes, then rename on the shared volume for atomic refresh.
  cp "$exported" "$publish" || return 1
  mv -f "$publish" "$cache" || return 1
  rm -f "$exported" || return 1
  printf '%s\n' "$operation"
}

next=0
while :; do
  now=$(date +%s)
  if [ "$now" -ge "$next" ] || ! klist -s -c "$cache"; then
    if ! acquire; then
      cleanup
      sleep 2
      continue
    fi
    next=$((now + 30))
  fi
  date +%s > "$condition_next"
  mv -f "$condition_next" "$OCE_CONDITION"
  sleep 2
done
