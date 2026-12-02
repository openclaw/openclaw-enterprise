#!/bin/sh
set -eu
umask 077
cd /run/realm
export KRB5_CONFIG=/run/realm/krb5.conf
export KRB5_KDC_PROFILE=/run/realm/kdc.conf
export KRB5_KTNAME=/run/realm/http.keytab
cat >krb5.conf <<CONF
[libdefaults]
 default_realm = EXAMPLE.TEST
 dns_lookup_kdc = false
 rdns = false
[realms]
 EXAMPLE.TEST = {
  kdc = 127.0.0.1:88
 }
CONF
cat >kdc.conf <<CONF
[kdcdefaults]
 kdc_ports = 88
 kdc_tcp_ports = 88
[realms]
 EXAMPLE.TEST = {
  database_name = /run/realm/db
  key_stash_file = /run/realm/stash
  max_life = 5m
  max_renewable_life = 1d
  default_principal_flags = +preauth
 }
CONF
kdb5_util create -s -P "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" >/dev/null
kadmin.local -q 'addprinc -randkey agent@EXAMPLE.TEST' >/dev/null
kadmin.local -q 'ktadd -k /run/realm/agent.keytab agent@EXAMPLE.TEST' >/dev/null
kadmin.local -q "addprinc -randkey HTTP/$POD_IP@EXAMPLE.TEST" >/dev/null
kadmin.local -q "ktadd -k /run/realm/http.keytab HTTP/$POD_IP@EXAMPLE.TEST" >/dev/null
krb5kdc -n -P /run/realm/kdc.pid &
exec /usr/bin/python3 /opt/fixture/service.py
