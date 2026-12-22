---
rfc: index.md
---

# Preserve existing chat decisions at cutover

[Decision](index.md) · [Grant audit](grant-audit.md)

For every identity and Agent, at the same lifecycle state and with unchanged
credentials, the first new IAM decision for `agent:interact` must equal the
last old decision for `agent:operate`. Preserve the decisions for `operate`,
`administer` and all other actions. The browser still checks `administer` first.
An administrator denied `operate` keeps native admin access and remains denied
HTTP chat. A new `interact` deny has the same limits.

This is a one-time conversion. Once operators can change the two permissions
independently, reapplying the conversion could undo a revocation.

## 1. Qualify readers before writing policy

Current [PostgreSQL readers](../../../packages/occ/src/state/postgres-iam-policy.ts#L42-L87)
reject unknown actions when loading policy. Even a Namespace read can fail.
Ship a preparatory controller release that reads, validates and preserves the
new pair in stored Roles and Restrictions. Include the worker, policy responses
and IAM packages. Keep the existing chat checks, seeds and public write inputs
in this release. It must never create a new grant or deny for `interact`.
[Stored policy](../../../packages/occ/src/state/postgres-iam-policy.ts#L31-L85),
[startup input](../../../apps/controller/src/composition/installation-config.ts#L537-L553)
and [Role writes](../../../packages/occ/src/iam-policy-operations.ts#L193-L241)
share an action list today. Separate read validation in the preparatory release.
Verify that premature writes and startup grants fail. Return to one list at cutover.

Require this reader or a qualified equivalent before the split. Prove the
[released controller](../../../docs/testing/postgresql.md#released-controller-compatibility)
can serve reads after SQL, after candidate policy activation and after restart.
Keep the old fixture policy for the first upgrade and the converted one for
the second. Run the saved-connection and worker cases too. This proves
readability. A reader that still uses `operate` cannot enforce a later chat
revocation. The [compatibility harness](../../../tests/helpers/released-controller-process.mts#L206-L213)
can skip reconciliation. Also rehearse [production startup](../../../apps/controller/src/composition/production.ts#L286-L294)
with an old file and prove the upgrade refuses it before it can change policy.

## 2. Prepare both policy sources

Before stopping writers, the Installation operator must:

1. Match the installed release, Installation ID, migration history and active
   IAM Driver. Take protected backups of policy, database and startup inputs.
   Rehearse on a populated copy. Record pre-upgrade Roles, Restrictions,
   AccessBindings, Group memberships, subject scopes and effective decisions.
   Include disabled identities and unbound Roles in the structural comparison.
2. Compare the active `iam` section with stored configured policy. Resolve drift
   before migration. For **each** declared Role with the literal `agent:operate`,
   append `agent:interact` exactly once. Keep Role IDs, `ownerRole`, Groups,
   scopes, bindings and all other entries unchanged. Leave an absent `iam`
   section absent. Convert managed templates and GitOps inputs too.
3. Stage one reviewed configuration for every API and worker. Current
   [upgrade guards](../../../docs/guides/deploy/production-upgrade.md#include-reviewed-settings)
   reject IAM edits. Teach [plan](../../../scripts/upgrade-production#L628-L668)
   and [apply](../../../scripts/upgrade-production-images#L2898-L2943) to use
   the same exact comparison for this pending migration or its recorded resume.
   Reject omitted conversions and extra IAM edits. Keep checksums, immutable
   Secret selection, saved candidates and resume evidence consistent. Disallow
   this exception for later upgrades. For manual upgrades require the same
   comparison before startup. During cutover, keep old replicas stopped and
   verify the reviewed configuration digest before any reconciliation. Include
   a restart after SQL committed but the controller rollout failed. Check this only during the
   recorded upgrade. Later removal of `interact` is a valid policy change.
4. Require equivalent policy conversion and coverage checks from any external
   IAM authority. Stage both sides before enabling either. If the provider
   cannot represent an independent grant or matching deny, hold the upgrade.

For example, a custom Owner's Agent permissions change as follows. Preserve
every permission omitted from this illustration.

```diff
- permissions: [agent:read, agent:operate, agent:deploy]
+ permissions: [agent:read, agent:operate, agent:deploy, agent:interact]
```

## 3. Convert PostgreSQL policy once

Freeze policy and membership changes, drain chat and stop all old API and
worker instances. Take the final matching backup and refresh the comparison
under the freeze. Use the existing migration Job or
[separate database procedure](../../../docs/guides/deploy/separate-database-upgrade.md).
Keep traffic closed until verification succeeds.

Run [migration 0163](../../../migrations/0163_agent_interact.sql) under `occ_migrator`. The
[application role](../../../migrations/0071_default_users.sql#L45-L68)
cannot update ordinary Roles. Keep the migration lock and validate scope
constraints. Commit these changes and the migration receipt together:

1. Extend [`iam_restrictions_action_valid`](../../../migrations/0132_audit_milestone_4.sql#L375-L376)
   to permit `interact` for Agents. Keep the [schema](../../../packages/occ/src/state/postgres-schema.ts#L1282-L1308)
   consistent.
2. Append `{"resourceKind":"agent","action":"interact"}` to each
   `occ.iam_roles.permissions` array that contains
   `{"resourceKind":"agent","action":"operate"}` and lacks the new pair.
   Match both fields in one array element.
   Preserve order, other pairs, names and IDs. Check for invalid or duplicate
   pairs and the 64-permission limit before writing. Refuse an imported
   `interact` without `operate` because enabling it would create access.
   This check runs only during conversion.
3. For each [Agent operate deny](../../../migrations/0002_namespace_lifecycle_and_iam.sql#L46-L66)
   retain the original and insert an `interact` deny. Its ID is
   `restriction_interact_` plus the SHA-256 hex digest of the original UTF-8 ID.
   Copy `namespace_id`, `resource_kind`, `resource_id` and `effect` exactly,
   including nulls. Include global, Namespace-wide and exact denies even
   without a current matching grant. Verify the source-to-copy mapping. Abort
   on a collision or invalid scope. Restrictions have no subject field.
4. Set `occ.installation.agent_interact_pending` when a configured Role
   grants Agent `operate`. It defaults to false for a new Installation.
   Give the application role permission to clear this column at startup.
5. Compare expected and actual deltas in the transaction. A failed assertion
   rolls back the migration. Leave identities, memberships, bindings, service
   keys, Agent state and prior audit events untouched.

Append the migration to the [journal](../../../migrations/meta/_journal.json)
and [canonical history](../../../migrations/meta/_canonical-history.json).
Register the previous completed receipt count and schema in
[history admission](../../../scripts/migration-history.mjs#L299-L321)
and [preflight](../../../scripts/migration-history-preflight.ts).
On retry, consult the verified receipt before any conversion. Never infer
completion from a Role name or the presence of a permission.

## 4. Activate the new rules

The [upgrade helper](../../../scripts/upgrade-production-images) binds the reviewed
file to `OCC_INSTALLATION_CHECKSUM`. [Startup](../../../apps/controller/src/composition/startup-file.ts)
checks the bytes before parsing. Under the exclusive IAM lock, OCC
[compares configured policy](../../../packages/occ/src/iam-policy-operations.ts#L644-L695)
with the migrated Roles, Groups and bindings if the flag is set.
Reconciliation and clearing the flag commit together. A mismatch rolls back
both. The checksum and file review also cover YAML-only choices such as
`ownerRole` and `defaultUserGroups`. Verify policy after a second restart.
Never infer ownership or restore a removed binding.

Ship [action validation](../../../packages/contracts/src/index.ts#L1525-L1574),
[API schemas](../../../packages/contracts/src/api/common.ts#L602-L649),
[advisory responses](../../../packages/contracts/src/api/resources.ts#L1122-L1149)
and the [caller changes](grant-audit.md#caller-and-fixture-audit) in this release.
Update the [architecture claim](../../../docs/design.md#native-admin-pilot-exception),
IAM and chat references, permission sheet, generated API, sharing and revocation
guides, and both [browser](../../../docs/flows/agent-native-admin.md) and
[HTTP](../../../docs/flows/agent-http-chat.md) flows. Keep historical RFCs intact.

## Prove parity before reopening

- **Policy.** Compare every Role and deny by ID and scope with the expected
  transformation. Compare all other binding and membership rows unchanged.
  Counts alone can hide a swapped scope. Record actor, release, Installation,
  receipt, affected IDs, deny mapping and results in protected upgrade evidence.
  Do not record credentials or message content.
- **Decisions.** For Native IAM, identical bindings, membership and scope plus
  equal grants and matching denies establish parity for every subject. Check
  this through the selected Driver across each [grant path](grant-audit.md),
  including overlapping grants, a deny that wins, an unrelated Namespace,
  a revoked owner and both bootstrap identities. Verify
  [access coverage](../../../packages/iam/src/index.ts#L1043-L1116) for
  [key issuance and revocation](../../../apps/controller/src/http/service-key-routes.ts#L156-L173)
  and [account administration](../../../apps/controller/src/http/auth-routes.ts#L430-L493). Neither `operate` nor
  `administer` alone covers `interact`.
- **Users.** Run [AC-1 through AC-4](index.md#acceptance-criteria) on the
  populated rehearsal. Extend the [migration cases](../../../tests/integration/postgres-migration-compatibility.test.mjs#L3994-L4053)
  for both stock and customized Roles. Keep the historical inputs unchanged.
  On the target, confirm the converted policy, original credentials and
  representative allowed and denied calls before reopening.
- **Independence.** In rehearsal create an operations-only Role and a chat-only
  Role. Revoke each action separately through the policy source that grants it.
  Restart and upgrade again. No migration,
  bootstrap rerun, provisioning retry or reconciliation may restore the removed
  grant. A future `operate` deny affects operations alone.

## Recovery

On a mismatch, leave access closed. Before commit restore the prior inputs
after confirming rollback. If commit is uncertain, inspect the Job and receipt
under the freeze. After commit prefer a corrected candidate that understands
both the schema history and independent decisions. Verify
[recovery compatibility](../../../docs/testing/postgresql.md#check-a-recovery-controller-before-maintenance).
A Helm rollback cannot undo SQL. A full return requires a coordinated restore
of the matching pre-upgrade backup, policy and configuration, with explicit
review of lost writes and revoked access. Never run an older authorization
rule against independently edited policy.
