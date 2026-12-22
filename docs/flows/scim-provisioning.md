---
created: "2026-11-20"
updated: "2026-12-22 21:59"
last_updated_session: "authoring-run/13277f5d-79f7-4d5e-b0aa-59beb0b07557"
---

# SCIM provisioning flow

## Overview

An administrator enables directory provisioning. The directory changes
accounts and group memberships. Native IAM evaluates the resulting policy.
This flow stops at the SCIM response or the proof handed to the
[human session transaction](local-password-authentication.md).

## Entry Points

- Trigger: Console directory settings, administrator requests to
  `/api/auth/scim`, bearer requests under `/scim/v2`, or an OIDC callback.
- Source: `apps/controller/src/index.ts:createFastifyApp`,
  `apps/controller/src/auth/scim.ts:registerScim` and
  `packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication.snapshotExternal`.
- Assumptions: PostgreSQL State, native IAM, one configured OIDC provider,
  recovery-only password sign-in and a designated local administrator outside SCIM.

## Flow

```mermaid
graph TD
  A["Administrator selects action"] --> B["Check authority and version"]
  B --> C["Commit settings and audit"]
  C --> D["Return status and any new token"]
  P["Directory write"] --> T{"Current token?"}
  T -->|No| R["Refuse with 401"]
  T -->|Yes| K{"Requested resource"}
  K -->|User| U["Check profile and identity"]
  K -->|Group sync off| X["Return 404"]
  K -->|Group sync on| H{"Group change allowed?"}
  H -->|No| D1["Roll back and return 403"]
  H -->|Yes| DEL{"Group operation"}
  DEL -->|Delete| DET["Remove memberships, then detach the native group"]
  DET --> M
  DEL -->|Approved withdrawal by target ID| Z["Remove missing members and keep the pin"]
  Z --> M
  DEL -->|Other updates or creation| W{"Group name available?"}
  W -->|No| D2["Roll back and return 409"]
  W -->|Yes or unchanged| G["Check members"]
  U --> M["Commit account or memberships with audit"]
  G -->|First approved sync| Y["Apply pending Group grants"]
  G -->|Other writes| M
  Y --> M
  M --> N["Return SCIM response"]
  O["Verify OIDC identity and admission"] --> E{"SCIM enabled or identity reserved?"}
  E -->|Yes| I{"Identity bound to active account?"}
  E -->|No| F["Apply configured enrollment rules"]
  F --> I
  I -->|No| J["Refuse sign-in"]
  I -->|Yes| L["Recheck method at session issuance"]
```

## Execution Trace

### 1. Read and change configuration

`apps/controller/src/auth/index.ts:createPostgresControllerAuth` selects the
source, provider and advertised HTTPS endpoint. Resource links use that
endpoint independently of forwarded headers. `apps/controller/src/http/auth-routes.ts:registerAuthRoutes`
registers no-store administrator routes. Human mutations require a trusted
Origin. A service key must be Installation-scoped and belong to a non-Agent
ServicePrincipal. A grant of `installation.administer` scoped to this
Installation ID suffices for either caller.

`packages/occ/src/state/scim-configuration.ts:PostgresScimConfiguration.change`
holds the recovery and source locks, checks native authority and compares
`expectedVersion`. Enabling SCIM or Groups and issuing or rotating a token
also require a matching provider and a working recovery account.

The first enable creates the source at version 1. OIDC
enrollment stops creating accounts or changing memberships. Groups remain
off. The recovery administrator cannot transfer the designation until SCIM
is disabled. The disable confirmation uses the provider's resolved
enrollment settings to show which rules will resume.

### 2. Issue or retire a token

`migrations/0135_scim_directory.sql:change_scim_source` generates the
bearer in PostgreSQL. The application can read status but cannot select or
write the digest. Issue, rotation, revocation and disablement change admission
in the same transaction as the administrator audit. Rotation replaces the
token immediately. Disablement clears the digest and turns off group sync.

`apps/controller/src/console/scim-settings.mts:renderScimSettings` shows a new
token only in the issuance dialog. After an uncertain write, it checks
persisted status and the audited operation for that version before offering
another action. A committed token lost in transit requires rotation.
`scripts/scim-source.mjs:manageScimSource` provides the
[operator utility](../guides/deploy/scim-users.md#provision-rotate-and-revoke-the-directory-bearer)
for migration-owner access.

### 3. Admit a provisioning request

`apps/controller/src/auth/scim.ts:registerScim` enforces a shared request limit
on all provisioning and discovery routes. Excess requests return `429` with
`Retry-After`. Otherwise, the controller checks the credential before body
parsing and returns `401` for a revoked token. `PostgresScimConfiguration.authorized`
rechecks it inside the resource transaction. A shared source lock serializes
admitted work with configuration changes. The source supplies the Installation,
provider and Group capability. Disabled Group schemas, resource type and
routes return `404`.

### 4. Persist or withdraw a User

`packages/occ/src/state/scim-users.ts:PostgresScimUsers.create` checks the
profile, then matches the initial `externalId` under a provider and subject
lock. An eligible existing local account retains its Principal. A new account
receives locally managed default groups. Later profile edits preserve the
original sign-in anchor.

`PostgresScimUsers.change` locks the target account. Only a recovery match
blocks withdrawal. Deactivation ends sessions and preserves grants and
ownership. DELETE retires the User ID and disables the account permanently.
The controller withdraws sessions and methods. At commit,
`migrations/0135_scim_directory.sql:retire_scim_user` checks withdrawal
and removes memberships and direct grants other than Owner bindings.
User, Group and configuration changes use `PostgresPlatformState.appendAuditReceipt`.
If that receipt cannot be written, the change rolls back.
Reprovisioning creates a new account and Principal. Ownership stays with
the retired Principal. Retirement and OIDC method association use READ
COMMITTED so each write sees reservations and grants committed while it waited.

### 5. Associate a directory identity

`apps/controller/src/auth/oidc.ts:exchangeOidcSubject` verifies the signed
subject or tenant-specific Entra object ID. A configured admission claim
still applies. `PostgresHumanAuthentication.snapshotExternal` looks up
the provider and subject. An email match cannot create a binding.

`PostgresHumanAuthentication.enrollExternal` checks `blocksEnrollment`
under the shared recovery lock. While SCIM is enabled for this provider,
sign-in cannot create accounts or add group memberships. Disabling SCIM
resumes the configured rules for identities outside the directory.
Directory accounts and retired identities remain excluded.

`packages/occ/src/state/human-authentication.ts:directoryMethodAllowed`
excludes alternate methods for directory accounts. Session issuance and
subsequent requests recheck the method and active account. The directory
does not issue a human session.

### 6. Synchronize native Groups

`apps/controller/src/auth/configuration.ts:scimOperatorSettings` reads the
[optional allowlist](../guides/deploy/scim-group-allowlist.md)
at API startup. Invalid entries or duplicate names prevent startup.
With a list, `apps/controller/src/auth/scim-groups.ts:scimGroupDiscovery`
advertises case-sensitive Group names. `PostgresScimGroups.list` matches
the trimmed name exactly. In `apps/controller/src/auth/scim-groups.ts:scimGroupHandlers`,
reads omit a pinned `externalId` unless the filter supplied it.

`apps/controller/src/auth/scim-group-profile.ts:memberValues` treats
PingFederate's `type: "value"` as a direct User reference. It checks any
`$ref` against the User ID and the allowed base URLs. In the same file,
`scimGroupPatch` records intermediate additions for validation.
`packages/occ/src/state/scim-groups.ts:PostgresScimGroups` serializes writes
with User deletion and requires current SCIM IDs from the same source.

`replaceMembers` inserts only the new members. Before the insert, it
runs `DISCARD PLANS` once. Without it, a foreign key check planned
before a large User import can scan the provider's Users for each
new member. PostgreSQL also replans other cached queries on that
connection when it next uses them.

With an allowlist, `PostgresScimGroups.create` checks the exact trimmed
directory name and any required `externalId`. It reserves a fresh Installation
Group in the same transaction and verifies the saved link before writing
members. An exact name collision fails the native uniqueness check.
`migrations/0135_scim_directory.sql:link_scim_group` rejects ambiguous
matches that differ only in case or surrounding whitespace. Without a list,
the trigger can adopt an existing Group or create a new one. OCC rolls
back adoption of a Group previously created under an allowlist.

`packages/occ/src/iam-policy-operations.ts:configuredScimGroupId` derives
a separate IAM ID from the first approved name. Local Group names cannot
produce that ID. A rename keeps it. `bindScimGroup` applies pending
`group.scim` bindings through the IAM Driver in the first sync transaction.
When startup would retire a configured Group, `applyIAMConfiguration`
checks its IAM ID under the same lock. In
`packages/occ/src/state/postgres-native-iam.ts`, `scimLinkedGroupIds`
reads the stored links even when provisioning is off. For an adopted
Group, removing the last binding leaves the roster intact.
`PostgresScimGroups.resolveBindings` checks the live directory link,
current name and any pinned `externalId` before applying a new grant.
It holds a PostgreSQL KEY SHARE lock on each live link until commit.
`applyConfiguredPolicy` in `packages/occ/src/iam-policy-operations.ts`
resolves only the directory Groups named in the new Namespace's bindings.
Detached or unlisted Groups keep only the bindings that still exist
and are still configured. These bindings follow later Role edits.
If the [chat upgrade](../guides/deploy/one-off-upgrades.md#agent-chat-permissions)
converted configured Roles, the first startup compares the policy it
would apply with the migrated policy. A mismatch rolls back the
transaction and leaves the startup check pending.

`PostgresScimGroups.change` checks the locked Group against the current
list before changing members or deleting the Group. With a list, the
directory cannot change `externalId`. A rename also requires an entry for
the new name with the existing, nonempty `externalId`. Changes to a
pinned name require the exact source ID by default.
`apps/controller/src/auth/scim-group-profile.ts:scimGroupPatch` tracks
explicit ID edits separately from inherited fields. Conflicting edits
cannot confirm an ID. `scimGroupDeleteId` reads the percent-encoded
`X-OCC-SCIM-External-Id` header. An unconfirmed write returns `403`
unless the pin enables `allowRemovalsWithoutExternalId` and the request
qualifies for withdrawal by target ID.

`scimGroupPut` requires an explicit roster for this exception.
`scimGroupPatch` rules out ID edits and member additions.
`packages/occ/src/state/scim-groups.ts:onlyRemovesMembers` compares the profile,
the final roster and intermediate replacements with the locked Group.
An unchanged profile or roster returns without a write. Otherwise,
`removeMembersExcept` only deletes membership rows. Both responses omit the pin.
A bodyless DELETE without the header follows the normal retirement path.
A successful change through either path records `details.externalIdOmitted`.
OCE cannot distinguish two source Groups mapped to the same target in this mode.

A refusal leaves both rosters unchanged. The audit sink records
denials independently of transaction rollback. Denied updates and deletions
identify the target SCIM Group in `details.groupId`.

Statement triggers mirror direct memberships to native IAM and update
resource timestamps. The Group keeps its role bindings.

`migrations/0136_scim_group_ownership.sql:lock_scim_group_ownership`
coordinates the first sync with local membership changes. If a local grant
starts first, the sync waits for it to finish before replacing memberships.
If the sync starts first, the local writer sees the directory link and cannot
add a grant. PostgreSQL rejects writes that use a fixed transaction snapshot.

`packages/occ/src/state/postgres-native-iam.ts:addLocalGroupMemberships`
and `removeLocalGroupMemberships` skip directory-managed Groups. When an
administrator creates an account, the audit event lists only the Groups the
account joined.

On an approved Group deletion, `PostgresScimGroups.get` locks the retiring
row for update. A grant already using that directory link finishes first.
If deletion commits first, a waiting grant excludes the retired Group.
`PostgresScimGroups.change` removes the directory memberships while the
native Group ID is still available.
`migrations/0149_scim_membership_removal.sql:apply_scim_group_membership_delta`
resolves the native group and principal IDs together before deleting the
matching memberships. This avoids scanning the entire native group for
each member after an empty sync. The same transaction retires
the directory Group, detaches the native group and records the audit event.
The native group and its role bindings remain. Existing sessions use the
updated policy on their next request.

## Debugging and Verification

- Check the configuration version, token generation and `lastOperation`.
  Status omits the bearer and digest. Check prerequisites before enabling.
- A `403` on a Group write can indicate a missing name or a mismatched directory ID.
- An invalid profile or member returns `400`. A conflicting identity,
  group name or recovery target returns `409`. After an uncertain response,
  inspect the resource and audit before retrying. Keep tokens, filters and
  profiles out of diagnostics.
- In the prepared `postgres-auth` lane, the
  [User](../../tests/integration/postgres-scim-users.test.ts),
  [Group](../../tests/integration/postgres-scim-groups.test.ts) and
  [Console](../../tests/integration/postgres-scim-console.test.ts) scenarios
  exercise provisioning, access changes and deletion races. To verify delivery
  from an external provider, compare its receipts with the account and audit records.

## Related docs

- [Provision users and groups with SCIM](../guides/deploy/scim-users.md)
- [Bootstrap and human authentication flow](local-password-authentication.md)
- [External sign-in and account controls](../reference/authentication/external-sign-in.md)
- [PostgreSQL testing](../testing/postgresql.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-22 21:59: Trace the new ownership check when removing an adopted Group’s last grant. (authoring-run/13277f5d-79f7-4d5e-b0aa-59beb0b07557 - abb2c254be772cd07fdfdd248cbd2bc01a771f40)
- 2026-12-22 15:10: Trace retained bindings through Role edits and the first startup after the chat upgrade. (authoring-run/5e99f4a8-5944-47ef-8738-94b4537ab9f5 - 36dc8030f4dedfaca9cd60c5cc157f59f27ff065)
- 2026-12-22 15:08: Trace User lookups during Group additions. (authoring-run/5e99f4a8-5944-47ef-8738-94b4537ab9f5 - 6244c46bf7b68eec2e2d46e357bf8cccb7ff42e1)
- 2026-12-18 08:54: Trace which grant writes must finish before a Group can retire. (authoring-run/c85aff30-ca0e-4fe6-a560-9f1f6c3cf83f - 761111738a2aec87371fff92e900a514619108d8)
- 2026-12-16 23:13: Trace optional withdrawals by Group ID and the checks that preserve the directory pin. (authoring-run/15e71ebe-f0b0-4f70-88df-9c9cb359cd43 - daf86abc3841a5a43673d1681a954d5366ed3de4)
- 2026-12-16 00:36: Trace explicit directory IDs on pinned Group writes and reads. (authoring-run/08eeee1c-2697-4f1b-b4bb-40c1ac0178d7 - 9f3acc0b5e229b3c222a07662ec0fd5266e0cc49)
- 2026-12-15 10:22: Trace allowlist checks, pending grants and membership removal before group retirement. (authoring-run/4f3cb218-5c1d-4c42-805b-85d81b3f415b - dfbe49060e45028d003b3bb3c64d1045cbb5637f)
- 2026-12-14 22:12: Note that OIDC group mapping removal also skips directory-managed Groups. (authoring-run/5770d02c-7033-4f24-8025-420e2e661671 - a11c7868583645006fdb0479cde3f31d4771136c)
- 2026-12-10 19:02: Trace native membership removal for large Groups. (authoring-run/206770e4-b662-47a1-8688-cf06a0ef3442 - e2d7f633bb820a491e1ec7db604842f96ea81e81)
- 2026-12-10 11:11: Trace direct User references and membership removal on Group deletion. (authoring-run/d595c9e1-7943-43e4-8261-9248eef17e52 - 70ec881ad3e9d74c6852df2003ee071a9fc0f098)
- 2026-12-09 22:21: Trace directory Role bindings before and after first sync. (authoring-run/ad551bbc-d2c2-4510-b1b1-72e21394ad95 - 11aaffe0d4d7517c5414b56c64b1a5d687478559)
- 2026-12-09 06:09: Trace name approvals, collision protection and permission-preserving renames. (authoring-run/b2472576-9afd-4c07-82fb-0647d6e17c6a - 98ad7965e8f3690b2b63ea9e9e1b492e05091fe8)
- 2026-12-09 05:17: Trace Group allowlist checks on first sync and subsequent writes. (authoring-run/414bd92e-e12a-4aef-86db-87019ef35d8a - 0a3d017914f7c1681534cd35e583f7adf655998d)
- 2026-12-09 00:40: Describe how first sync coordinates local grants and how account creation records them. (authoring-run/96ab06a8-bafa-4d1d-82fc-3a8b75a268a6 - fa45c7a5cf70cb734d9f9eaaa982ec3ded76fe50)
- 2026-12-08 18:27: Document Installation-scoped administration and automatic OIDC enrollment resumption. (authoring-run/d89c91f8-0c46-4e07-b3df-d1eddd9b3943 - eadedc92dc2c24fc5b81c87a3897012b61c25d27)
- 2026-12-08 10:44: Document permanent account retirement, ownership and transactional SCIM receipts. (authoring-run/b2dc7963-e292-4224-b6fb-f450f8d51e2a - e44cd0896119d802a3d8c24a8cc48089539beb9b)
- 2026-12-02 22:19: Document SCIM request limits, account provisioning and group access. (authoring-run/24bb9076-be5a-4d90-b8de-b691d7eed0bb - 8282a54584409d47bd59a1fd49d595c624e923dc)
