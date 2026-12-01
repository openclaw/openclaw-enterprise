#!/bin/sh
set -eu
umask 077
cache=${KRB5CCNAME#FILE:}
stage="${cache}.next"
trap 'rm -f "$OCE_CONDITION" "$stage" "$cache"' EXIT
trap 'exit 0' TERM INT
rm -f "$OCE_CONDITION" "$stage" "$cache"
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

# Publish the complete cache atomically. No client can observe a partial renewal.
acquire() {
  rm -f "$stage"
  if [ -s "$cache" ] && cp "$cache" "$stage" && timeout 5 kinit -c "$stage" -R 2>/dev/null; then
    operation=renewed
  else
    rm -f "$stage"
    timeout 5 kinit -c "$stage" -k -t "$OCE_KEYTAB" -l 5m -r 1d "$OCE_PRINCIPAL" 2>/dev/null || return 1
    operation=acquired
  fi
  timeout 5 kvno -c "$stage" "$OCE_SERVICE" >/dev/null 2>&1 || return 1
  klist -s -c "$stage" || return 1
  mv -f "$stage" "$cache"
  printf '%s\n' "$operation"
}

next=0
while :; do
  now=$(date +%s)
  if [ "$now" -ge "$next" ] || ! klist -s -c "$cache"; then
    if ! acquire; then
      rm -f "$OCE_CONDITION" "$cache" "$stage"
      sleep 2
      continue
    fi
    next=$((now + 30))
  fi
  date +%s > "${OCE_CONDITION}.next"
  mv -f "${OCE_CONDITION}.next" "$OCE_CONDITION"
  sleep 2
done
