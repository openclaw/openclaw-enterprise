# Provision users and groups with SCIM

Use the System for Cross-domain Identity Management (SCIM) 2.0 protocol
to provision accounts from one directory in an OpenClaw Enterprise Installation.
OpenID Connect (OIDC) authenticates users. Native IAM decides what they can do.
User provisioning and group provisioning are off by default.

## Select the source and identity mode

Choose a permanent source name of 1–63 lowercase letters, digits or hyphens.
Start with a letter. Set `OCC_SCIM_SOURCE` to this name. In Helm, select
`auth.scim.enabled: true`, `auth.scim.source`, and `auth.scim.anchor`.
These settings select the source. An administrator enables provisioning separately.
Once created, the source cannot switch issuer, client ID or identity claim.

Map the following signed claim to each User's **initial** SCIM `externalId`.
Set `OCC_SCIM_ANCHOR` or `auth.scim.anchor` to the claim name.

| Claim           | Required mapping                                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sub` (default) | Exact OIDC subject for the configured issuer **and client**. A subject issued to another client can differ.                                                            |
| `oid`           | Microsoft Entra object ID as a lowercase, nonzero GUID. Use the tenant-specific issuer `https://login.microsoftonline.com/<tenant-guid>/v2.0` and the `profile` scope. |

OCE verifies the signature, issuer, audience and nonce. For `oid`, it also checks
the signed tenant and object ID. See [OIDC settings](../../reference/settings/oidc.md).
**Email never proves identity.** If the directory omits the initial `externalId`,
the account cannot sign in. Profile edits and manual grants cannot attach a method.

## Check administrator permissions

Use a human session in the Console or the [administrator API](../../reference/api.md#get-apiauthscim).
The API also accepts Installation-scoped keys for non-Agent ServicePrincipals.
For either caller, `installation.administer` scoped to this Installation ID
is sufficient for all SCIM settings and token operations.

Grant this permission only to callers you trust to delegate provisioning.
By default, enabling group provisioning lets the bearer manage any Installation
Group, including groups that grant administrative access. To limit this authority,
[set a group allowlist](#limit-group-provisioning) before enabling Groups.

## Enable directory provisioning

1. Configure PostgreSQL, native IAM, [OIDC](oidc-sign-in.md) and
   `auth.passwordSignIn: recovery-only`. Verify the designated administrator
   can sign in locally without the provider. This account must remain outside SCIM.
2. Apply the source settings. Route verified HTTPS to `/scim/v2`. To advertise
   a separate endpoint, set `OCC_SCIM_BASE_URL` to a canonical HTTPS origin and
   that path, such as `https://directory.example.com/scim/v2`. Omit credentials,
   a trailing slash, query and fragment. This setting changes the advertised links.
   It does not configure routing or move Console sign-in.
3. As an Installation administrator, open **Settings → Directory provisioning
   (SCIM)**. Check the provider, endpoint and prerequisites. Select **Enable SCIM**.
   Unprovisioned identities on this provider and non-recovery password sessions
   lose access. Sign-in stops creating accounts and adding memberships. The
   configured admission claim still applies. Recovery transfers are blocked.
4. Select **Generate bearer token**. Copy the endpoint and token into the
   provisioning application's protected settings. OCE stores only the token
   digest and shows the token once.
5. Provision a disposable user. Verify sign-in, updates, deactivation during an
   active session, reactivation and deletion. Compare directory receipts with
   OCE's account, session and audit records.
6. Review group names, members and grants before selecting **Enable group
   provisioning**. Without an allowlist, first sync replaces a matched Group's local membership.
   Run a full sync and verify permissions.

## Manage the bearer token and enablement

| Console action                 | Effect                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| **Rotate bearer token**        | Invalidates the old token immediately on commit. Provisioning pauses until the directory uses the replacement.                   |
| **Revoke bearer token**        | Closes all provisioning routes, including discovery. Retains accounts, memberships and existing access.                          |
| **Disable group provisioning** | Hides group routes and discovery. Retains group links, memberships and access.                                                   |
| **Disable SCIM**               | Revokes the token, stops group provisioning and resumes the provider's configured OIDC enrollment rules. Retains directory data. |

Before disabling SCIM, check the confirmation or `oidc.enrollment` in the
administrator API. At the next sign-in, [configured rules](../../reference/authentication/team-enrollment.md)
can create accounts and add group memberships for eligible identities outside
the directory. If enrollment is off, it stays off. Directory accounts keep their
sign-in restrictions. Inactive and deleted identities cannot enroll again through OIDC.

Tokens do not expire. To stop provisioning without resuming enrollment,
revoke the token. To resume provisioning after disabling SCIM, enable it,
generate a new token, enable groups separately and run a full sync.

For API changes, submit the current `expectedVersion`. Human sessions require a
configured Console origin. Missing configuration returns `503`. An untrusted
origin or missing grants return `403`. A stale version returns `409`.
After an uncertain write, check the recorded
version, token generation and audited operation before retrying. If a new token
is active but its value was lost, rotate it.

Each controller replica limits `/scim/v2` to 500 requests per second per
direct peer, with a burst of 1,000. Clients behind one proxy share its limit.
On `429`, wait the number of seconds in `Retry-After` before retrying.

## User provisioning and sign-in

Require a nonblank `userName` unique without regard to case. Supply one email
or mark exactly one of several addresses as primary. With no addresses, OCE
uses `userName` if it is a valid email. It trims and lowercases the selected
address. OCE uses `displayName`, then `name.formatted`, ignoring blank values.
The selected name must fit in 200 characters. If both are blank, OCE displays
the first 200 characters of the email and stores the full address.
Invalid or ambiguous profiles return `400`.
Username or email conflicts return `409`. Passwords are discarded.

An exact provider and stable identity match takes over an existing account,
including an administrator, while preserving its Principal and permissions.
Recovery, ambiguous and email-only matches are refused. A newly provisioned
user joins locally managed default groups. Later edits to `externalId` cannot
transfer sign-in. SCIM profile roles confer no grants.

`/Users` supports create, read, list, PUT, PATCH and DELETE. Use one-based
pagination with up to 200 results. Join up to eight equality predicates on
`id`, `externalId`, `userName`, `active` and email values with `and`.
Updates are atomic. PUT preserves activation if omitted.

Only the directory changes activation. For a temporary withdrawal, set
`active` to `false`. This ends sessions and blocks sign-in while preserving
memberships, grants and ownership. Reactivation requires a fresh sign-in.
Administrators can revoke sessions.

`DELETE /Users/{id}` permanently retires the SCIM ID and OCE account. It
removes sign-in methods, sessions, memberships and direct grants except Owner
bindings. The retired Principal remains the owner of existing resources.
Running Agents, service keys and downstream credentials have separate lifecycles.

Reprovisioning the same identity creates a new OCE account, Principal and SCIM
ID. Current default groups and new directory assignments apply. The new account
inherits no direct grants or ownership from the retired Principal. Arrange
access to owned resources separately before deletion.

### Recover from a lost response

After a timeout, disconnect or `5xx`, the write may have committed. Reading
current state cannot identify which request committed.

- For POST, filter by the original `userName`. Confirm the identity against
  the directory's original mapping before saving the returned ID. Neither a
  matching email nor the editable `externalId` alone proves ownership.
  Retry only if the user is absent and still wanted. Resolve a `409` or an
  uncertain match before linking.
- For DELETE, read or retry by the original ID. Both return `404` once it is
  retired, even after reprovisioning. Never retry against the replacement ID.
- For PUT or PATCH, read by ID and reconcile with the latest directory state.
  OCE does not support ETags. A late `active: true` on the same ID allows
  sign-in again. Use a connector that orders writes per user and discards
  superseded retries. Verify withdrawal after outstanding requests settle.

A connector that cached the inactive profile can report a successful sync
without sending a withdrawal. If the directory shows the user as inactive
but `GET /Users/{id}` still returns `active: true`, stop pending retries.
Send a SCIM PATCH to that ID replacing `active` with `false`. Read the User
again and confirm `active: false` before relying on the withdrawal.

## Limit group provisioning

To restrict which Groups the directory can create, change or delete,
[configure the SCIM Group allowlist](scim-group-allowlist.md).
You can bind Roles to approved Groups before or after their first sync.

## Groups and memberships

`/Groups` supports the same operations and pagination. Without an allowlist,
OCE compares Installation Group names ignoring case and surrounding whitespace
on first sync. It takes over the matching Group or creates one if none match.
Multiple matches return `409`. A Group created under an allowlist stays
protected from adoption even if you later omit the list.
Renaming keeps both IDs and the Group's role bindings.

First sync returns `409` if it would remove the
recovery administrator's last Installation admin grant. Give that account
independent admin access before retrying.

Members inherit the group's permissions. A full replacement removes omitted
members, including local additions. An empty list removes everyone. Incremental
updates affect only the named users. Invalid additions or replacements fail
atomically. Removing an absent member succeeds, even after User deletion.
OCE ignores nested groups. Users' `groups` lists are read-only.

For each direct member, set `value` to the current SCIM User ID from this
directory. OCE accepts an omitted `type`, `User` or the `value` type that
PingFederate sends on group replacement. If you include `$ref`, it must
identify the same User.

Group names allow 200 characters. Each group supports 5,000 direct users from
the same directory. Requests allow 100 PATCH operations and 1 MiB of JSON.
Filter by `id`, `externalId`, `displayName` or `members.value`. Select
`attributes` or `excludedAttributes` to limit responses.

When OCE accepts `DELETE /Groups/{id}`, it removes the group's memberships
and keeps the empty native group and its role bindings. Members lose access
from that group on their next request, including in existing sessions.
Direct grants and access through other groups still apply. Disabling group
provisioning preserves existing memberships.

### Recover when a former member still has access

Inspect the provider's last Group request and check the roster with
`GET /Groups/{id}`.

| Observation                                                                | What to check                                                                                                                                         |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| No request arrived, or a PATCH returned `200` but only updated the profile | Does the OCE roster still include the former member? A profile-only update leaves membership unchanged.                                               |
| A write returned `403`                                                     | Compare the audited target ID and the [allowlist entry](scim-group-allowlist.md) with the source Group.                                               |
| A roster replacement was rejected                                          | Check the 5,000-member limit. It still applies when the replacement omits a departing member.                                                         |
| The provider relinked a Group after `404`                                  | Check the original target ID. Relinking can leave stale memberships in place.                                                                         |
| OCE confirms the member was removed                                        | Check direct grants and other Groups that authorize the same operation. For older deletions, inspect the Installation Group for leftover memberships. |

If you need to withdraw an unexpected grant while you repair sync, use this procedure.

1. [Remove the affected Role bindings](../../reference/authorization/default-users.md#group-membership).
   This affects every member. Verify denial of the unwanted access.
2. Keep those bindings removed while you fully sync each current or former
   granting Group. If [Okta requires reactivation to repush](https://help.okta.com/oie/en-us/content/Topics/users-groups-profiles/usgp-group-push-troubleshoot.htm),
   wait until you intend to reactivate the user.
3. Compare each OCE roster with the directory, including anyone removed
   during a pause. Restore only intended bindings.
4. For active users, [verify which requests OCE allows](scim-group-allowlist.md#verify-access-after-removal).
   Check both existing sessions and a fresh sign-in.

### Recover from a Group update timeout

After a `503`, read the Group and check the audit before retrying. A
PostgreSQL statement timeout during the membership insert rolls back the
whole update, including any removals.

If the insert repeatedly times out after a large User import, check for
lock waits. On older releases, a cached query can scan the provider’s
Users for each new member. The database owner can refresh statistics
for that lookup with `ANALYZE occ.scim_users;`.

Retry the same update through the connector. Verify the roster and check
that a removed member’s existing session has lost access granted only by
that Group.

## Test a disposable staging Installation

Run the [QA scenario](../../testing/ci/qa-advisory.md) only on a disposable Installation.

On the test runner, check out the deployed release. With the Node.js and
pnpm versions in [`package.json`](../../../package.json), run
`pnpm install --frozen-lockfile` from the checkout root.

Stop other directory writers. Enable SCIM and Groups with an empty directory,
no active token and one verified HTTPS origin. Read the Installation ID at
`GET /installation` and `sourceId` and `providerId` at `GET /api/auth/scim`.
Set `origin`, `installation`, `source` and `provider` to these values.
Set `email` to the recovery address and `file` to a runner-owned regular
password file with mode `0600`.

To test the [Group allowlist](./scim-group-allowlist.md), generate a values
file in the test shell. It pins the Group’s original and new names to the
same `externalId`.

```sh
qa=$(mktemp -d)
export OCC_TEST_QA_SCIM_GROUP_VALUES_FILE="$qa/groups.json"
node tests/helpers/qa-scim-group-values.ts "$OCC_TEST_QA_SCIM_GROUP_VALUES_FILE"
```

Deploy with `--values "$OCC_TEST_QA_SCIM_GROUP_VALUES_FILE"` in Helm.
For other deployments, set `OCC_SCIM_GROUP_ALLOWLIST` to the file's
`auth.scim.groupAllowlist` array on every Controller. Keep the file
private and run the scenario below from the same shell. It checks that
OCE rejects an unlisted name and a rename without proof, preserves the
roster after both denials, and omits the pin from an ordinary Group read.
The test deletes the Group, which reserves both names. Deploy fresh
values for each run.
Remove the file when you tear down the Installation.

If you don't use an allowlist, leave the values file variable unset.

Run the scenario alone from the repository root.

```sh
unset OCC_TEST_QA_PRESET
OCC_TEST_QA_MATRIX=1 OCC_TEST_QA_SCENARIOS=scim-staging \
OCC_TEST_QA_INSTALLATION=staging OCC_TEST_QA_SCIM_DISPOSABLE=1 \
OCC_TEST_QA_SCIM_ORIGIN="$origin" OCC_TEST_QA_SCIM_INSTALLATION_ID="$installation" \
OCC_TEST_QA_SCIM_SOURCE="$source" OCC_TEST_QA_SCIM_PROVIDER_ID="$provider" \
OCC_TEST_QA_SCIM_ADMIN_EMAIL="$email" OCC_TEST_QA_SCIM_ADMIN_PASSWORD_FILE="$file" \
node --test tests/integration/qa-matrix-real.test.mjs
```

Check `matrix.json` in the printed evidence directory. The scenario revokes
its token and signs out. The deleted account and empty native group persist.
After interruption, verify revocation and dispose of the Installation.

For interoperability, connect a dedicated IdP to the intended ingress.
Confirm signed sign-in, profile updates, group permissions, token rotation,
retry after failure, full sync after re-enablement and offboarding during an
active session. Match provider receipts to the stored OCE membership,
session and audit results. Controller QA alone leaves these checks open.

## Upgrade and restore

Back up the database and verify a restore before upgrading. Verify local
recovery after an upgrade, a provider change or restoration. A restored backup can revive
older sessions and tokens. Before serving traffic, [purge restored sessions](auth-maintenance.md)
and revoke restored provisioning credentials.

Before promoting a PostgreSQL standby, confirm it has replayed all committed
revocations. A standby can receive those writes while still holding valid
sessions and tokens. If replay is uncertain, keep traffic closed and follow
the restore precautions above.

## Provision, rotate and revoke the directory bearer

For stopped maintenance, use the matching checkout and privately set
`OCC_MIGRATION_DATABASE_URL` to the [migration owner's URL](../../reference/settings/operations.md#postgresql-connection-authentication).
Check all enablement prerequisites first. The utility writes versioned changes
and an audit event. Use the current token generation, starting at 0 for a new
source. Add `--oid` after the generation for Entra object IDs.

```sh
set -eu
umask 077
private_dir=$(mktemp -d)
node scripts/scim-source.mjs provision "$installation" "$source" "$issuer" "$client_id" 0 "$private_dir/first"
node scripts/scim-source.mjs rotate "$installation" "$source" "$issuer" "$client_id" 1 "$private_dir/second"
node scripts/scim-source.mjs revoke "$installation" "$source" "$issuer" "$client_id" 2
```

The utility creates a private file before submitting the digest. After a lost
acknowledgment, check the generation and audit before using the file.
See the [SCIM flow](../../flows/scim-provisioning.md) for transaction boundaries.
