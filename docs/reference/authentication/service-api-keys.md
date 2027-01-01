# Service API keys

Use a service API key to authenticate non-Agent automation to OpenClaw Control
Plane (OCC). The key represents an existing IAM ServicePrincipal, not the
administrator who issues it. Issuing a key does not create an account or grant
permissions. These keys cannot authenticate Agents and are separate from the
upstream credentials managed by [Service accounts](../service-accounts.md).

## Requirements

- A working OCC Installation and a loopback development URL or approved
  production HTTPS endpoint, assigned to `OCC_URL`. Set `OCC_ORIGIN` to the
  matching origin of `OCC_AUTH_BASE_URL` (scheme, host, and optional port only).
- A human administrator session, or an Installation-scoped service principal
  with current `administer` on the singleton Installation.
- An existing non-Agent service principal and its exact Namespace, if it has
  one. Fresh bootstrap creates an Installation service administrator. For
  Namespace automation or a member's CLI, create a Namespace service principal
  with `occ iam service-principal create` (`POST
/namespaces/:namespaceId/iam/service-principals`) and grant it a Role with an
  AccessBinding; both use the [Namespace IAM API](../authorization.md#manage-namespace-policy).
  A new service principal holds no grant. You must already hold every grant of
  the principal whose key you issue or revoke.
- A private directory for credentials. Keep shell tracing disabled, do not print
  keys, and run the examples from the repository root. CLI examples assume the
  [`occ` executable](../../guides/cli.md) is installed and on `PATH`.

## Manage keys in the Console

Open **Settings → Service API keys** and choose a Namespace by name. The
Console selects its ServicePrincipal if the Namespace lists just one. If it
lists several, search by ID or the names of IAM roles bound directly to the
identity, then select one. Select **Installation** for an Installation
ServicePrincipal and enter its ID. Use **Enter a Namespace ID** if the
Namespace is missing from the list. You can also enter a ServicePrincipal ID
when the Console cannot list identities in that Namespace.

Select **Load keys** to see each stored key's name, ID, and expiration. OCC
checks your Installation `administer` grant and your coverage of the
ServicePrincipal's grants before returning the list. Select **Load more keys**
if more entries are available.

Select **Issue service API key** and enter a name and a lifetime in days.
Select **Download key file** before closing the confirmation. Point
`OCC_SERVICE_KEY_FILE` to the downloaded JSON file. Move it to private storage
and make it readable only by its owner. You can revoke a key from the list.
Clients that use it lose access on their next request.

If issuance could not be confirmed, load the list again. If OCC saved the key,
revoke the unusable entry before issuing a replacement. OCC returns the
credential only in the issuance response.

## Issue a service key

If you do not have a human session cookie, [sign in](#sign-in-as-a-human-administrator)
or use an [existing service administrator](#manage-keys-with-a-service-administrator).
The sample issues a 30-day Namespace key into an owner-readable file. Omit
`namespaceId` only for an Installation-scoped principal.

```bash
umask 077
export OCC_SERVICE_KEY_DIRECTORY='/secure/occ/service-keys'
install -d -m 700 "$OCC_SERVICE_KEY_DIRECTORY"
export OCC_SERVICE_KEY_FILE="$(mktemp "$OCC_SERVICE_KEY_DIRECTORY/key.XXXXXX")"
curl --fail-with-body --silent --show-error --cookie "$OCC_SESSION_COOKIE_JAR" \
  "$OCC_URL/api/auth/service-keys" -H "Origin: $OCC_ORIGIN" -H 'Content-Type: application/json' \
  --data '{"servicePrincipalId":"<service-principal-id>","namespaceId":"<namespace-id>","name":"nightly-reader","expiresIn":2592000}' \
  --output "$OCC_SERVICE_KEY_FILE"
```

`occ service-key create --service-principal ID --name NAME --out FILE`, with
`--namespace` for a Namespace principal, makes the same request and writes the
response to a new `0600` file without printing the key. The name is 1 to 32
characters, counted as Unicode code points rather than bytes, and must contain
a non-whitespace character, the same rule as the API. The CLI refuses any
other name before it creates the key file or sends the request. For an
Installation principal, unset `OCC_NAMESPACE`, which the CLI also sends as
`namespaceId`.

Success returns HTTP `201`. The response contains the credential exactly once in
`data.key` and a non-secret `data.id` needed to revoke it. Record the key and
principal IDs separately for recovery; there is no plaintext retrieval endpoint.
If the request fails, read and then delete the file (it holds the error
response, or nothing); never give it to an automation client.

## Use a service key

The CLI reads the key from the response file selected by `OCC_SERVICE_KEY_FILE`:

```bash
export OCC_NAMESPACE='<namespace-id>'
occ namespace get "$OCC_NAMESPACE"
```

An authorized request returns the Namespace. Invalid, expired, or revoked keys
produce HTTP `401`; missing exact IAM permission produces `403`. For HTTP clients,
send the credential in `x-api-key`, not `Authorization: Bearer`. A supplied
`x-api-key` takes precedence over a session cookie; an invalid key cannot fall
back to the cookie.

For [Agent automations](../agent-automations.md), the ServicePrincipal needs
both `operate` and `manage_automations` on the requested Agent, even to list
jobs or read run history. The person issuing the key must have coverage for
the ServicePrincipal's grants. The key does not grant access to the native
browser UI.

## Revoke or rotate a service key

To revoke the key in `OCC_SERVICE_KEY_FILE` with the administrator session:

```bash
OCC_SERVICE_KEY_ID="$(python3 -c 'import json, os, pathlib; print(json.loads(pathlib.Path(os.environ["OCC_SERVICE_KEY_FILE"]).read_text())["data"]["id"])')"
curl --fail-with-body --silent --show-error --cookie "$OCC_SESSION_COOKIE_JAR" \
  -H "Origin: $OCC_ORIGIN" \
  --request DELETE "$OCC_URL/api/auth/service-keys/$OCC_SERVICE_KEY_ID"
```

`occ service-key revoke ID` makes the same request with a service-key file.
Success returns HTTP `200` and `data.revoked: true`; subsequent use of the key
returns `401`. To rotate without interrupting clients, issue a replacement to a
new private file, switch the clients, verify access, then revoke the old key by
its recorded ID. OCC does not rotate keys automatically.

Revoking a service key blocks later API requests. It does not pause or delete
[Agent automation jobs](../agent-automations.md) already saved in the Gateway.
To stop future scheduled runs, use another authorized caller to pause or delete
those jobs.

## Sign in as a human administrator

Use a human session for recovery, human-issued keys, and account-only APIs. For
production, obtain the first administrator’s password through the protected
bootstrap storage procedure. The following sends it from a file and keeps the
session cookie in a private directory. Set `OCC_URL` to the approved HTTPS
endpoint and `OCC_ORIGIN` as in [Requirements](#requirements); without it,
sign-out returns `403` and the session stays live.

When local startup printed an HTTPS browser console URL, set `OCC_URL` to its
origin (`https://console.<cluster>.oce.localhost:<port>`, without `/console/`)
and export `CURL_CA_BUNDLE` as the printed browser CA certificate file; unset it
when finished. Do not use the loopback API URL there: sign-in returns `200`, but
the session cookie is `Secure` and scoped to the console's domain, so curl never
sends it to `http://127.0.0.1` and the next request returns `401`.

```bash
set -o pipefail
umask 077
: "${OCC_URL:?Set OCC_URL to the approved HTTPS endpoint or local console origin}"
: "${OCC_ORIGIN:?Set OCC_ORIGIN to the console origin; see Requirements}"
export OCC_ADMIN_EMAIL='<first-admin@example.com>'
export OCC_ADMIN_PASSWORD_FILE='/secure/occ/admin-password'
OCC_SESSION_DIRECTORY="$(mktemp -d)"
export OCC_SESSION_COOKIE_JAR="$OCC_SESSION_DIRECTORY/cookies"
python3 -c 'import json, os, pathlib, sys; json.dump({"email": os.environ["OCC_ADMIN_EMAIL"], "password": pathlib.Path(os.environ["OCC_ADMIN_PASSWORD_FILE"]).read_text().rstrip("\n")}, sys.stdout)' |
  curl --fail-with-body --silent --show-error --cookie-jar "$OCC_SESSION_COOKIE_JAR" "$OCC_URL/api/auth/sign-in/email" -H 'Content-Type: application/json' --data-binary @- --output /dev/null
curl --fail-with-body --silent --show-error --cookie "$OCC_SESSION_COOKIE_JAR" "$OCC_URL/installation"
```

For local development, use the configured administrator credentials. Once
finished, revoke the session and remove its file:

```bash
curl --fail-with-body --silent --show-error \
  --cookie "$OCC_SESSION_COOKIE_JAR" --cookie-jar "$OCC_SESSION_COOKIE_JAR" \
  -H "Origin: $OCC_ORIGIN" \
  --request POST "$OCC_URL/api/auth/sign-out" --output /dev/null
rm -- "$OCC_SESSION_COOKIE_JAR"
rmdir -- "$OCC_SESSION_DIRECTORY"
```

## Manage keys with a service administrator

An Installation-scoped non-Agent service principal with `administer` can issue
or revoke keys without a human cookie. It can issue keys only for principals
whose grants it already holds, as described in [issuance](#issuance). Set `OCC_ADMIN_SERVICE_KEY_FILE` to its
protected key-response file and `OCC_SERVICE_KEY_FILE` to a new, private output
file as in [issuance](#issue-a-service-key). Send the admin key through stdin so
it does not appear in process arguments:

```bash
set -o pipefail
python3 -c 'import json, os, pathlib, sys; key=json.loads(pathlib.Path(os.environ["OCC_ADMIN_SERVICE_KEY_FILE"]).read_text())["data"]["key"]; sys.stdout.write("x-api-key: " + key + "\n")' |
  curl --fail-with-body --silent --show-error --header @- "$OCC_URL/api/auth/service-keys" \
  -H 'Content-Type: application/json' \
  --data '{"servicePrincipalId":"<service-principal-id>","namespaceId":"<namespace-id>","name":"nightly-reader","expiresIn":2592000}' \
  --output "$OCC_SERVICE_KEY_FILE"
```

Use the same protected header pattern with `DELETE /api/auth/service-keys/:keyId`
to revoke a key. Revocation needs the same coverage as issuance: a caller that
does not hold every grant of the key's principal gets `403`. Namespace-scoped keys cannot manage service keys. Account
creation and bootstrap still require human sessions.

## Retrieve the bootstrap service key

Fresh bootstrap registers the operator-supplied key for the Installation service
administrator. It expires 30 days after registration. Bootstrap does not return
or write credentials. Use your retained source file or approved access to the
source Kubernetes Secret. Reading that Secret grants access to both administrator
identities; do not print its contents. See the [bootstrap input contract](../authentication.md#installation-and-account-ownership).

For a local stack started with `occ dev up` or `scripts/dev-up`, use the
`Service key file` path it prints. The setup tool prepares that file before
bootstrap; no container extraction is needed.

With automatic `occ installation install`, use `bootstrap-client-key.json` in
the recovery directory recorded by `bootstrap-secret.json` in the installation
receipt. The file contains prepared material; authenticate it before treating
installation access as verified. See [production sign-in](../../guides/deploy/production-installation.md#authenticate-to-the-production-api).

For a manual install, wrap the retained raw key in the CLI's `data.key` envelope.
This example uses the default production input filename and refuses overwrites:

```bash
umask 077
export OCC_SERVICE_KEY_FILE=/secure/occ/initial-admin-service-key.json
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const key = readFileSync('/secure/occ/admin-service-key', 'utf8').replace(/\r?\n$/, '');
writeFileSync(process.env.OCC_SERVICE_KEY_FILE, JSON.stringify({ data: { key } }), { mode: 0o600, flag: 'wx' });
JS
occ installation get --output json
```

The local JSON contains no key ID, expiry, or Installation ID. Obtain the
server-owned Installation ID from `id` in CLI JSON output (`data.id` in the
HTTP response envelope).
Preparing a key file does not prove that installation succeeded. Ordinary key
issuance still returns its complete response with metadata and a generated key.

## Recover an incomplete bootstrap

Fresh bootstrap reads and validates both input files before creating credentials.
A rejected input does not establish an empty database: migration may already
have run. Correct invalid files only after checking the original attempt's state.

If the Job reports `COMMIT_OUTCOME_UNKNOWN`, compare its attempt IDs with the
Installation, IAM bindings and the `bootstrap` success row in `occ.audit_events`.
The row identifies the original human Principal, service principal, key and
default Namespace. It confirms the grant committed. Check current access
separately. A missing row alone cannot prove rollback. Older installations
may lack the row and metadata retention can remove it.

Bootstrap makes one attempt. Better Auth writes and the Installation/IAM commit
are separate. On failure, preserve logs, non-secret attempt IDs, and protected
inputs. Confirm database commit state before changing anything. If the attempt
did not commit, remove only proven orphan accounts or keys under an authorized
reconciliation procedure. If it committed, retain the credentials and use normal
account or key recovery. Do not reset the database, generate replacements, or
rerun bootstrap as an automatic fallback. A verified existing Installation reads
neither input and does not reset passwords, import a new key, renew expiry, or
restore grants. Editing the source Secret is not rotation. See
[bootstrap behavior](../authentication.md#installation-and-account-ownership).

## Recover a lost or exposed service key

If you retained the key and principal IDs, sign in as a human administrator,
revoke the old key, then [issue a replacement](#issue-a-service-key). Otherwise,
load the ServicePrincipal's key list in the Console or through
`GET /api/auth/service-keys`. The list contains only metadata. If the response
includes `nextCursor`, pass it as `cursor` with the same `servicePrincipalId`
and `namespaceId` to get the next page. If you also lost the ServicePrincipal
ID, ask an administrator to identify it from IAM bindings and issuance audit
events.

## Issuance

`POST /api/auth/service-keys` requires current IAM `administer` on the singleton
Installation, even for a Namespace key. A key carries every grant of its
principal, so the caller must also already hold each of that principal's grants
at the same or a broader scope; otherwise issuance returns `403`. Agent
`administer` counts for a delegated Agent `read_logs` grant, since both admit log
reads. An administrator bound only to the exact Installation cannot issue a key for the
unscoped bootstrap service administrator or for a Namespace principal. The body names an existing
`servicePrincipalId`, its exact `namespaceId` when scoped, and a nonblank `name`
of 1–32 characters. Optional `expiresIn` is an integer from 86,400 to
31,536,000 seconds (1–365 days); omission gives 30 days. Other fields are
rejected. The `201` response includes `id`, `servicePrincipalId`, optional
`namespaceId`, `name`, `expiresAt`, and one-time `key`. See the
[HTTP API reference](../api.md) for the complete schema.

## Request admission and scope

The key's Installation and optional Namespace are fixed at issuance. A Namespace
key cannot access another Namespace or Installation-level endpoints. An
Installation key still requires each exact IAM permission. It does not inherit
its issuer's rights; changes to current IAM policy apply to subsequent requests.
If the principal changes scope, obtain a new key. Keys are verified from storage
on each request and cannot create a human session through `GET /api/auth/session`.

The controller stores key hashes through Better Auth and does not enable its
per-key rate limits. OCC exposes the issue and revoke endpoints above, not Better
Auth’s own key-management API. There is no endpoint for updating a key’s name or
lifetime; issue a replacement. Routine issuance needs no additional controller
settings; initial delivery uses the [bootstrap settings](../settings/production.md#production-installation-bootstrap-environment).

## Revocation and audit

`DELETE /api/auth/service-keys/:keyId` requires the same authority as issuance.
It returns `200` with `data: {"id":"<key-id>","revoked":true}`. Subsequent
requests fail across controller instances; a request already authorized can
finish. An unknown or removed key returns `404`. Revoking an issuer’s key does
not revoke other keys issued through it or delete a principal or its bindings.

HTTP issuance and revocation emit [audit events](../../guides/topics/audit-log.md)
with the caller, the principal ID, and the key's ID (`serviceKeyId`) and name
(`serviceKeyName`). PostgreSQL commits the key change before [audit delivery](../../flows/audit-ledger.md).
A missing event cannot tell you whether issuance or revocation succeeded. Check
the current keys before acting on an uncertain response.

An audit event for an API request made with a service key names that key
in `actorServiceKeyId`, so you can tell which of a principal's keys acted.
Events OCC writes for the work itself, such as `openclaw.agents.provision` and
worker `reconcile` events, name only the principal.

## Service-key failures

| Condition                                                                                                  | Result                                                                |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Missing, invalid, expired, or revoked credential; key used for account creation or bootstrap               | `401 UNAUTHENTICATED`.                                                |
| Missing identity or exact grant, changed principal scope, cross-Namespace request, or matching Restriction | `403 FORBIDDEN`.                                                      |
| Unknown, Agent-owned, or incorrectly scoped principal at issuance; invalid name, lifetime, or fields       | `400 INVALID_REQUEST`.                                                |
| Unknown or removed key at revocation                                                                       | `404 NOT_FOUND`.                                                      |
| Required authentication or IAM dependency unavailable                                                      | `503 DEPENDENCY_UNAVAILABLE`; do not retry with a broader credential. |
