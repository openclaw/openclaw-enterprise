---
created: "2026-09-20"
updated: "2026-12-25"
last_updated_session: "authoring-run/fa158057-973e-4e31-84d9-07ea2b620517"
---

# Namespace IAM Policy Flow

## Overview

OCC authorizes Namespace Role, AccessBinding and ServicePrincipal changes
in the target Namespace. PostgreSQL commits policy before [audit delivery](audit-ledger.md).

## Entry Points

- Trigger: `GET`, `POST`, or `DELETE` under `/namespaces/:namespaceId/iam/*`
- Trigger: controller startup with an `iam` configuration, `POST /api/auth/accounts`,
  each create in a Namespace, and `POST /namespaces/:namespaceId/agents/:agentId/deploy`
- Source: `packages/contracts/src/api/routes.ts:occApiRoutes`
- Source: `apps/controller/src/http/permission-metadata.ts:routePermissionMetadata`
- Source: `apps/controller/src/http/iam.ts:iamHandlers`
- Assumptions: the caller is admitted to the Installation, the selected IAM
  Driver implements Namespace policy management, and the requested Namespace
  already exists.

## Flow

```mermaid
graph TD
  A["Caller invokes Namespace IAM route"] --> B["OCC admits identity and required permissions"]
  B --> C{"Read or mutation?"}
  C -->|read| D["Controller asks selected IAM Driver to read Namespace policy"]
  C -->|create/delete| S{"Human-session caller?"}
  S -->|yes| L{"Assigning session current?"}
  L -->|yes, held through transaction| CFI["Hold shared IAM configuration lock"]
  L -->|revoked or expired| X["Roll back and deny"]
  S -->|no| CFI
  CFI --> E["Controller validates Role, subject, and exact target"]
  E --> T{"IAM Driver joins transaction?"}
  T -->|yes| F["Selected IAM Driver mutates platform IAM policy"]
  T -->|no| U["Reject with 503 before policy write"]
  F --> G["Controller stages the audit event"]
  D --> H["API returns policy metadata"]
  G -->|COMMIT validates held session| H
  G -->|held session expired| X
  M["Startup checks configured policy"] -->|accepted| P["IAM Driver writes Roles, Groups and bindings"]
  M -->|migration mismatch| MH["Roll back and stop startup"]
  N["Caller creates a resource in an existing Namespace or deploys an Agent"] --> AC["OCC authorizes the exact operation under the Namespace lock"]
  AC --> O["OCC writes the Owner binding<br/>or missing Source grants"]
  P --> Q["Commit policy before delivering audit events"]
  O --> Q
```

## Execution Trace

### 1. Route admission and permission selection

`apps/controller/src/index.ts` admits the caller. The selected IAM Driver checks
Installation `administer` and exact Namespace `read`. Delegation requires both
grants even when the caller can access the target.
`apps/controller/src/http/permission-metadata.ts:routePermissionMetadata` documents these grants.

### 2. Role and AccessBinding commands reach the controller

`apps/controller/src/http/iam.ts:iamHandlers`

Reads return policy metadata. Create and delete use `transactIAM` and return
after commit. For human sessions, authentication holds the session through
`controller.transact` and checks expiry after staging the event.
For guarded profiles,
`packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication.holdSession`
validates the bound account and sign-in method through the actor guard.
PostgreSQL locks the user in shared mode before locking the session. OCC then
takes the shared IAM configuration lock before Namespace and account locks.
Session holds preserve policy transaction timeouts. Account-management operations
keep exclusive locks, a five-second lock limit, and a ten-second statement limit.
Independent sessions can write different Namespaces concurrently. Logout and
account or method revocation wait for protected writes, and a revocation that
finishes first prevents the write. Expiry during the write or at server-side
COMMIT validation rolls back policy and discards the staged success event. The memory adapter serializes writes
with local logout and rechecks the session inside the transaction. Non-session
credentials use their usual admission path.

Mutation events record Installation `administer` in `authorization`.
Role events include the Namespace, `roleId` and `permissions`. AccessBinding
events include the target, `bindingId`, `subjectKind`, `subjectId` and `roleId`.
Deletion reads the row for audit in the same transaction.
ServicePrincipal creation accepts an empty body and audits the Namespace and
`servicePrincipalId`. The [service key flow](service-api-keys.md) covers keys.

### 3. OCC validates policy ownership

`packages/occ/src/iam-policy-operations.ts:holdIAMPolicyAuthority`
`packages/occ/src/iam-policy-operations.ts:createIAMAccessBinding`

The shared configuration fence orders configured-read withdrawal with the final
authorization checks. A denied write saves no policy change or success audit.
Configured Roles cannot grant Installation permissions.

[Plugin publication](agent-plugins.md) uses this fence.

Roles require nonempty, duplicate-free Namespace resource permissions.
Namespace actions include `read` and `publish_plugins`. `iamRolePermissions`
also refuses action/kind pairs outside `SUPPORTED_PERMISSION_ACTIONS` (contracts),
because no operation checks them, and then any `create` Permission, because `create`
is checked on the Namespace and this API binds only exact resources
(`NAMESPACE_POLICY_CREATE_REASON`). AccessBinding creation accepts identity subjects and exact
targets in the same Namespace, including the Namespace itself when the target
ID matches the path Namespace. OCC verifies the target resource exists and that
the caller can read it before asking the IAM Driver to create the binding.
`assertAccessBindingRoleApplies` then refuses, with `400`, a Role that has no
Permission for the target's kind, or a `create` Permission stored before Role
creation refused them, because evaluation would drop those grants.

### 4. The IAM Driver persists or reads policy

`packages/iam/src/index.ts:NativeIAMDriver`

`packages/occ/src/iam-policy-operations.ts:listIAMRoles` and
`listIAMAccessBindings` pass the selected Driver a policy view for the request.
For [filtered lists](../reference/authorization.md), the view limits the
repository query to the requested Role IDs or exact resource.
`packages/occ/src/state/postgres-iam-policy.ts:postgresIAMPolicy` applies
those conditions with the Namespace ID before it reads the rows. OCC also
filters the result because a Driver can supply its own rows.

OCC returns `503` before writes unless the Driver declares
`namespacePolicyTransaction: "platform-unit-of-work"`. Reads need no declaration.
The native Driver rejects missing Roles, cross-Namespace targets, unsupported
subjects, duplicate IDs, referenced Role deletion, and unknown exact bindings.
HTTP maps `IAMPolicyValidationError` to `400 INVALID_REQUEST` with the offending
field as the detail path for invalid Role or binding input. Deleting a referenced Role raises `IAMRoleInUseError`
(`409 RESOURCE_CONFLICT`). Human Principals can receive bindings directly.
ServicePrincipal subjects must belong to the exact Namespace.

`PostgresPlatformState.loadNativeIAMState` reuses the original transaction inside
a State callback, so authorization sees pending grants and removals. Outside a
callback it opens a read transaction. Escaped work fails on the closed
transaction after commit, rollback, or an unknown outcome, without obtaining a
new client. Phases 2 and 3 describe write ordering. Human HTTP writes use
`holdAuthenticationSession` in the original PostgreSQL unit.

`readNativeIAMState` reads six ordered collections together. Read-only REPEATABLE
READ transactions share one snapshot across decisions. Writers reread the
full policy after intervening statements, including `lockNamespace`, to see
committed revocations and their own writes. Within a transaction, identical
JSON lets OCC reuse the immutable snapshot and its validated indexes. Decisions
sharing a snapshot miss intervening commits.

`packages/occ/src/agent-drafts.ts:updateAgent` rechecks Agent `update` after the Namespace lock. IAM writes share this lock. If a withdrawal commits first and leaves no Agent update grant, save returns `403` and preserves the draft.

### 5. Platform State commits policy

`packages/occ/src/state/postgres-state.ts:PostgresPlatformState`

PostgreSQL stages observations during Role and AccessBinding writes. An unchanged-row
UPDATE locks a held session, preserving its lifetime and authentication metadata.
It queues the deferred `occ.require_held_authentication_session` constraint to
check expiry with the database clock at COMMIT, including when the client delays
COMMIT after its final authentication check. Expiry raises
`held_authentication_session_is_current`. State maps it to `403`, rolls back policy
and discards the success event. The API reports the denial separately.
On unknown commit, State discards the connection without another query. OCC
reports dependency failure. The caller must neither assume rollback nor replay
the mutation. Later requests read current policy through the IAM Driver.
The Namespace lock serializes grant creation with Namespace deletion. Exact
targets retain their deletion locks. Deleting a
target removes its bindings in the same transaction. Identity foreign keys
protect bindings without expanding application-role privileges.
`packages/occ/src/iam-policy-cleanup.ts` uses the caller's transaction for
deletion audit projections and Namespace policy removal.
Both adapters apply one subject rule on every AccessBinding write: a human
without a Namespace, a non-Agent ServicePrincipal of the exact Namespace, or the
ServicePrincipal of a live Agent there. PostgreSQL checks the owning Agent in
the same query because its Agent owner key is deferred to commit. The in-memory
adapter resolves subjects live through its `resolveIAMIdentity` lookup, so
humans enrolled after construction can be bound, then falls back to identities
provisioned at construction. Agent-owned ServicePrincipals resolve only through
its current Agent state.

State also provides an opt-in Installation authority and native-IAM barrier
for an original transaction. Its SQL supplier is unregistered, and the
Namespace routes above do not use it. It does not protect these routes until the
selected account, session, and policy writers join the same protocol.

### 6. Default users, owners, and deploy-time grants

See [Default users](../reference/authorization/default-users.md).

- **Configured policy.** At startup and after bootstrap, `applyIAMConfiguration`
  holds the exclusive IAM lock. `configuredPolicy` derives Roles, Groups and
  bindings from `iam`. If `consumeAgentInteractCheck` clears
  `installation.agent_interact_pending`, these rows must match the migrated
  `listConfiguredPolicy` result. A mismatch rolls back the transaction, including
  the flag. Later startups can remove `interact` independently. The Driver creates
  missing rows, updates Roles and removes unlisted rows unless still bound.
  `createNamespace` fills gaps. `auditConfiguredPolicy` records changes.
- **Membership.** The `createAuthAccount` route adds
  `controller.defaultUserGroupIds` to the account seed and its audit event as
  `groupIds`. `insertNativeIAMPrincipal` takes the IAM configuration lock shared
  and inserts each membership with the account.
- **Authority fence.** `performFenced` runs each session request inside
  `controller.withAuthorityFence`. The four Namespace Role and AccessBinding
  mutations, the create paths below, and `deployAgentWithAuthorization` call
  `packages/occ/src/controller-authority.ts:holdAuthority` first. It holds the
  session through COMMIT and takes the IAM configuration lock shared. Each
  create in an existing Namespace and the deploy authorize again after
  `lockNamespace`, which AccessBinding deletes also take. `createNamespace`
  instead authorizes `create` on the Namespace collection at the Installation
  before it creates the Namespace.
  `fenceAgentProvisioning` also takes the IAM configuration lock before
  `lockNamespace`. The final `completeNamespaceConnection` transaction holds the
  browser session, then this shared lock before authorizing and granting
  exact-source access. `updateAgent` takes it at transaction entry for
  `repositoryStandingApproval`; ordinary edits are unchanged. Startup's
  `initializeDefaultPresets` takes the same
  lock before Installation authorization and Namespace locks. A configured
  permission withdrawal commits before these decisions or after the resulting
  authority commits.
- **Agent Backend selection.** `createAgent` resolves a supplied Backend ID and
  checks its type only after the second `agent:create` authorization. A caller
  without that grant receives `403` for both configured and unknown valid IDs.
  An authorized creator can select a compatible Backend without Installation
  `administer`; that permission still protects `GET /backends`.
- **Owner bindings.** `createNamespace`, `createAgent`, `createConfiguration`,
  `createCredentialSource`, `createPreset`, `ensureNamespaceDefaultPresets`, and
  `createServiceAccount` call `bindCreator` in the insert transaction.
  With `ownerRole`, Driver support for `createOwnerBinding`, and no `authorize`
  override, `createOCCBinding` writes `binding_owner_<resource-id>`.
  The Role determines chat access. `auditBinding` records `reason: "creator"`.
  Namespace ownership authorizes default Preset creation.
- **Guided provisioning.** `apps/controller/src/worker.ts` passes Installation IAM settings.
  In `packages/occ/src/agent-provisioning-worker.ts`, `processAgentProvisioningConfiguration`
  calls `bindCreator` for the requester's Agent and Configuration. `auditAgentOperateGrant`
  records each new Source grant with the requester as actor and reason `agent_deploy`.
- **Parent checks.** `authorizationDecision` passes `parentAgentId` with each
  `agent_revision` and `sandbox_policy` check. Revision reads name the Agent
  they loaded, or the route's Agent in `getRevision`. A sandbox policy's parent
  derives from its ID, which migration 0058 ties to the Agent ID. The native
  Driver's `sameResource` then matches an exact binding on that Agent.
- **Deployment.** `packages/occ/src/agent-credential-access.ts:grantDeployedAgentSources`
  checks deployer and Agent access to each bound Source. With transactional Native IAM,
  `ensureAgentOperateGrants` adds missing exact grants. OCC audits them as `agent_deploy`
  and rolls them back on failure. Other IAM configurations must already authorize the Agent.

## Debugging and Verification

- `node --test tests/integration/occ-api-namespace-iam-policy.test.ts` checks HTTP admission,
  including refusal of all five writes without transaction support.
- `tests/integration/occ-api.test.mjs` checks identical denials for known and unknown
  Backend IDs, request audit, unchanged State and successful creation by an authorized member.
- `tests/integration/postgres-default-users.test.ts` checks configured policy,
  membership, ownership, isolation, deployment grants, restarts and authority fences.
  `tests/integration/postgres-agent-provisioning-ownership.test.ts` checks both
  requester bindings after guided provisioning.
- `node --test tests/conformance/occ-api-security.test.ts` checks that Agent
  responses expose `servicePrincipalId` without accepting caller-supplied values.
- `node --test tests/integration/postgres-namespace-iam-policy.test.ts` checks
  pending writes, rollback, audit delivery and deletion order.
  `tests/integration/postgres-namespace-locking.test.ts` checks policy reuse
  across concurrent deployments in one Namespace.
- `node --test tests/conformance/postgres-transaction-unknown-commit.test.ts`
  checks that an unknown commit does not wait for a later rollback query.
- The production bootstrap Sharing case in
  `tests/integration/postgres-production-wireup.test.ts` checks revocation after
  real HTTP admission, both commit orders for configured Namespace and target-read
  withdrawal, cross-replica logout ordering, expiry during policy work, and expiry
  after the final client check with COMMIT paused at the transport. It uses
  real authentication, IAM and PostgreSQL; its passive Compute does not prove a native Gateway.
- The guarded activation case in
  `tests/integration/postgres-password-default-activation.test.ts` checks a
  Namespace wait beyond five seconds, an independent session's write, and
  subsequent account revocation. These cases emit credential-free execution
  diagnostics for review evidence.
- A `403` signals missing Installation administration, exact Namespace read,
  or target read for binding creation. It can also signal session revocation
  or expiry before the protected transaction completed. A `400` names the
  invalid field in its detail path. A `409` on Role deletion means a binding still
  references the Role.

## Related docs

- [Identity and access management](../reference/authorization.md)
- [Default users and configured Roles](../reference/authorization/default-users.md)
- [Agents](../reference/agents.md)
- [API reference](../reference/api.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-25 01:56: Clarify snapshot reuse. (authoring-run/fa158057-973e-4e31-84d9-07ea2b620517 - c362e40d597bfa5555921080876cd15df008cd92)
- 2026-12-19 07:23: Trace policy reads and snapshot reuse during deployment. (authoring-run/3c8e9d26-3eea-44f1-a67e-0baefcc0804f - 786f7fd0fe2ed1f7f4b6933d59f3d0c75d15317e)
- 2026-12-16 15:07: Trace the first startup check and Owner chat grants. (authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537 - 469fbe5cfeeb18a2da04515dc0710d992338d100)
- 2026-12-14 18:49: Trace provisioning grant audits. (authoring-run/737fd42c-3785-4f6d-8921-3e4e752452ed - 2045b64290ef1b771bd5530ed88b718d414086b0)
- 2026-12-14 23:41: Trace filtered AccessBinding and Role lists. (authoring-run/fa2cd8e4-72d0-4a9c-8184-b3ff430c5d98 - f4ba5878a0c0fa407e3a2e3a8121f9e51833e489)
- 2026-12-07 17:57: Trace guided provisioning ownership. (authoring-run/7b741bbf-0cda-47f7-807b-6d35360b5727 - f9e56ddfbc479f0226ec50f346a19062371cff90)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)
- 2026-12-05 05:42: Trace Source ownership and exact Agent grants after Namespace Secret retirement. (authoring-run/4f6c8999-e011-45e6-b783-bd3bf0d624ad - 9e7ef1f0d75f4e386b1220ddaaf5b7328a2faceb)
- 2026-11-30 13:48: Explain the Namespace publication grant and policy fence. (authoring-run/01a22e6c-47da-7c23-bf64-ba3c02cbc61c - 4ae1eb1db6f89cc9fab76188f903ad7a5d0072ef)
- 2026-11-20 17:01: Point to deployment grant creation in the Agent credential access module. (authoring-run/fda3d531-de1b-4732-984e-f4c3f1c19868 - 91d5a4bc0ddd450d83d4ec939dd9c377cc145f8e)

- 2026-11-20 16:54: Point to Agent draft operations. (authoring-run/1d1eaa12-f12f-4086-bf6e-c99b882c7f39 - 193c5644e642321ea5c5f626cdf1d49729637cab)

- 2026-11-20 16:40: Update source pointers for Namespace policy commands and configured grants. (authoring-run/5e3917d4-e775-43a5-9016-4f8ba744675e - dde01a7334a51ced932f1eb0ea6a4561c3e97581)
- 2026-11-20 16:23: Point to the shared authority fence used by OCC transactions. (authoring-run/44d201ec-ee79-4633-aebb-a4ae8e9cd904 - 83c718c15ec9fed6fcc77f8db70c81982bdfd566)
- 2026-11-17 19:20: Order Connection ownership, standing repository approval, and startup Preset ownership against configured-policy changes. (authoring-run/01a1bfc4-452e-7521-a7b2-2e1c44f855df - ecf6a80b605ec64c9d68a150cb07dbda5055d2a8)
- 2026-11-13 06:59: Condense the Namespace IAM policy flow while retaining authorization and transaction boundaries. (authoring-run/91737212-2ec5-4aca-981d-501670320fd5 - 6192588c3a8fce971689a174fc34ae9deb1c8c80)
- 2026-11-13 05:56: Authorize Agent creation before configured Backend lookup; preserve creator and catalog permissions, distinguish Namespace creation admission, and cover denial audit and unchanged State. (authoring-run/3e297b79-1580-4c10-ade8-4fa8031618a7 - 4ecf71da20e0606cb4f78fc90551462af11b4981)
- 2026-11-12 13:00: Fence Namespace Role and AccessBinding writes against configured read withdrawal. (authoring-run/51e5643c-98f0-4498-9876-768fbfd19f63 - ea43cfdb21e17e6025b53e3d3585977b7df6dcde)
- 2026-11-04 12:00: Replace the built-in Roles, Group, and membership routes with the configured policy and membership at account creation; deploy grants for any Role. (claude/session_01HzmRt1DGB79VEnEWHt7PRy)
- 2026-12-02 12:00: Read IAM once for advice. (fix-7762)
- 2026-11-04 02:25: Recheck Agent update permission under the Namespace lock. (authoring-run/fbfcb29f-156c-4cfd-af1d-fa15224dd2e5 - fdca6e74421067adc66dce4f141d153af0355f68)
- 2026-11-02 10:00: Trace Owner bindings for every create, the default Namespace binding, and the Namespace Creator setting; drop the Namespace limit. (claude/session_01HzmRt1DGB79VEnEWHt7PRy - aba993606)
- 2026-11-02 16:00: Trace parent checks that apply an exact Agent binding to the Agent's revisions and sandbox policy. (claude/session_01HzmRt1DGB79VEnEWHt7PRy)
- 2026-11-02 21:00: Trace the second authorization under the Namespace lock for creates and deploy, and the provisioning authority lock. (claude/session_01HzmRt1DGB79VEnEWHt7PRy)
- 2026-11-02 18:00: Trace the authority fence; correct the membership session hold. (claude/session_01HzmRt1DGB79VEnEWHt7PRy)
- 2026-10-30 09:02: Trace Default users membership, the Namespace owner binding, and deploy-time Agent grants; working tree changes uncommitted. (claude/session_01HzmRt1DGB79VEnEWHt7PRy - a382326dde18057a250e93a222aa8f4000477166)
- 2026-10-15 13:28: Retain assigning sessions through policy COMMIT, require transactional IAM writes, and preserve caller limits with shared guarded-session holds. (authoring-run/ec3b3e9d-0724-4b9e-a41d-4eb8a44d4851 - a302a3e2061575b64dcc37e212c55075d5c74b9a)
- 2026-10-14 11:00: Read, validate and index native policy once per State unit of work instead of once per decision. (fix-1322)
- 2026-10-01 20:30: Refuse AccessBindings whose Role cannot apply to the target. (fix-d93-d100)
- 2026-09-29 16:40: Record the Installation authorization and the Role or AccessBinding changed in IAM policy audit events. (fix-5)
- 2026-09-29 05:28: Bind selected native policy reloads to the original State transaction and reject escaped reads. (codex/01a0eb4c-5933-7752-bddc-f787e8da79e7 - 2a191c74c0079e329db130d0a81a1f0f87869bb9)
- 2026-09-27 19:15: Clarify unknown commit handling and the unregistered authority barrier. (codex/01a0b3bf-83a8-7392-ae2d-1a369b54ab3f - 181b0472f9a5a9d422035edf5121d3a15c200cb5)
- 2026-09-23 22:56: Update source ownership for extracted IAM HTTP handlers; preserve admission and transaction boundaries. (codex/01a0d075-a358-7620-8c16-fd4290acddf1 - 4df9f9800836dc1c2b57afd5f8af4d91f55088d5)

- 2026-09-23 08:44: Extend the managed grant path to existing humans and exact Namespace targets. (authoring-run/1d5da2d1-e61e-4277-bd91-037d64c10744 - 370570d788725a178a7441f8388a333c47c29798)
- 2026-09-20 09:32: Document Namespace IAM policy management flow. (codex/01a0bce5-9f29-7110-85fd-6b140674d362 - 5f7728e8c5d128bc7067b7035e07f06c3c4da92c)
