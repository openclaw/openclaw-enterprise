---
rfc: ../rfcs/20261117-scim-provisioning.md
---

# Implementation plan: Deliver SCIM users and groups

- **Delivery status:** In progress. Both milestones are implemented. Rollout checks remain open.
- **Owner:** caseysilver-oai.
- **Authority:** [RFC-20261117-scim-provisioning acceptance criteria](../rfcs/20261117-scim-provisioning.md#acceptance-criteria).
- **Source baseline:** OCE architecture and enrollment at `5fe51f64`.

## Outcome and scope

In v0, one directory per installation can provision new users, take over provisioning for eligible existing accounts, and withdraw sign-in and sessions. In v1, directory membership determines who inherits a synced OpenClaw group’s existing permissions. Group sync does not create or change roles or role bindings. The designated recovery administrator stays outside SCIM.

## Contract and source touchpoints

The controller authenticates SCIM requests and verifies signed OIDC claims at sign-in. The Console manages provisioning tokens and the separate group setting. The SCIM and administrator APIs enforce account and recovery rules in PostgreSQL `State`, in the transaction that changes accounts, sign-in methods, sessions, or memberships and records the audit event. Native IAM evaluates existing bindings. Submit a separate RFC before changing a `Driver` contract.

## Milestone v0: Users

- [ ] **Storage.** Scope resources to the installation and directory. Keep the initial provider and stable user ID separate from mutable `externalId` metadata. Never reuse deleted SCIM IDs. Retain the retired account and Principal for audit and ownership, not for reuse. Test migration and backup restoration on a populated database. Verify that the restricted application role cannot replace a live sign-in identity or manage token hashes directly.
- [ ] **SCIM setup and token management.** Require `installation.administer` on the target installation for SCIM settings and token operations in the Console and administrator API. Verify that revoking the token stops provisioning without ending user sessions or resuming OIDC enrollment. Display generated tokens only once for copying to the IdP, persist only their hashes and versions, and omit expiration in v0. Rotation immediately invalidates the old token; document the interruption until the IdP switches. Test unauthorized access, session and request protections, stale versions, uncertain outcomes, absence of plaintext from later reads and logs, and rejection on every route after rotation or revocation. Record Console browser test results and the required UI review evidence.
- [x] **Users API.** Implement discovery, filtering, pagination, and atomic updates. Apply the [profile rules](../rfcs/20261117-scim-provisioning.md#user-accounts-v0) to creates and updates. Enforce case-insensitive username uniqueness, email selection and uniqueness, and display name fallbacks. Discard passwords. Preserve activation when `PUT` omits `active`.
- [x] **Human authentication.** Match an existing account only by the configured OIDC provider and stable user ID. Preserve its permissions, including for administrators. Reject ambiguous, email-only, username-only, and recovery account matches. Block alternate sign-in methods, stale sessions, and sign-in by unprovisioned users. While SCIM is enabled, enforce the provider’s sign-in requirements without creating accounts or changing group memberships at sign-in. When SCIM is disabled, resume only the configured enrollment rules for users outside the directory. Apply OpenClaw-managed default groups to new accounts; the IdP alone sets membership in synced groups.
- [x] **Offboarding.** Deactivation ends sessions but preserves the account, Principal, memberships, grants, and ownership. Reactivation requires a fresh sign-in. Deletion retires the account and SCIM ID and removes sign-in methods, sessions, memberships, and direct grants except Owner bindings. Ownership stays with the retired Principal. Running agents continue. Reprovision the same identity with a new account, Principal, and SCIM ID. Apply current default groups and new IdP assignments.
- [x] **Recovery.** Check the designated account and SCIM enablement in the same transaction as a transfer or withdrawal. Reject administrator transfers only while SCIM is enabled. Never allow the IdP to manage the recovery account or reassign the designation. Recovery availability must not block offboarding other users.
- [ ] **Evidence and rollout.** Agree on redacted, bounded denial telemetry before enabling it. Update the authentication reference, operator guide, source-backed flow and API discovery together. Document separate cleanup of independent resources. Verify that the Console shows which OIDC rules will resume before an administrator confirms disabling SCIM. Deactivated or deleted directory users must not regain access through sign-in.

## Milestone v1: Groups and direct memberships

- [x] **Storage and isolation.** Keep one stable SCIM group ID for the linked OpenClaw group across renames. Enforce `externalId` uniqueness per source and resource type. Serialize user deletion with membership changes and commit audit records atomically.
- [ ] **Capability and discovery.** Require an authorized administrator to enable Groups explicitly through the Console or administrator API after migration; default to disabled even on upgrade. Expose Group schema, ResourceType and routes consistently across replicas only when enabled. Verify token revocation covers every Group route.
- [x] **Group matching.** On first sync, trim leading and trailing whitespace and compare names without regard to case within the installation. Use the single match, create a group if none match, or return `409 Conflict` without changes if several match. Use the returned SCIM ID for subsequent changes. No manual mapping is required or available.
- [x] **Groups API.** Implement discovery, filtering, pagination, read-only membership lists on users, and atomic membership changes. A replacement removes omitted members, including local additions; incremental changes affect only the listed members. Validate additions and replacements against the same installation and directory. Ignore nested groups. A filtered removal of an absent member succeeds, including after user deletion.
- [x] **Authorization boundary.** Verify that synced members inherit permissions from existing OpenClaw role bindings. An empty replacement removes all members. An IdP group deletion ends synchronization but preserves the OpenClaw group, members, bindings, and access. Neither operation changes account activation or sessions.
- [ ] **Interoperability and rollout.** Set connector-informed limits, run a real IdP Group sync and reconciliation cycle, test failure/retry and concurrent deletion, and document capability disablement, retained data and re-enablement.

## Verification

### Acceptance criteria

- **AC-1 — Administrator setup (G5):** Verify that an administrator with `installation.administer` scoped to the installation can enable and disable SCIM, manage group provisioning, and issue, rotate, or revoke provisioning tokens through the Console or administrator API. The token appears only at issuance and has no expiration; later reads do not expose it, unauthorized users cannot manage it, and rotation or revocation immediately invalidates the old token. Verify through Console browser tests, controller integration tests, database and audit checks, including stale versions, uncertain outcomes and provisioning interruption until the IdP uses the replacement.
- **AC-2 — Users API (G1, G5):** Given an enabled v0 installation and a valid directory token, the IdP can create, list, update and delete users through the real API. Discovery exposes users and groups in v1. Pagination and retries behave as documented, passwords are omitted, and source boundaries are enforced. Test `POST`, `PUT`, and `PATCH` against the API backed by PostgreSQL. Verify email selection and normalization, display name fallbacks, and case-insensitive username uniqueness. Invalid or ambiguous profiles return `400 Bad Request`; duplicate usernames or emails return `409 Conflict`. A rejected request creates no account and leaves existing accounts unchanged. Simulate a successful `POST /Users` whose response never reaches the IdP. Verify that looking up the user by `userName` returns the original SCIM ID and that retrying the same request returns `409 Conflict` without creating a duplicate or changing the account. Verify that a unique match on the OIDC provider and stable user ID preserves the existing account, resources, and permissions, including for administrators. Verify that ambiguous matches, matches based only on email or username, and matches to the designated recovery administrator return `409 Conflict` without changing any account.
- **AC-3 Identity and authorization (G1):** Given a provisioned user and signed OIDC tokens, the original subject can sign-in after a metadata rename; a replacement subject or unlinked user cannot take over the identity. Verify that neither a profile update nor an OpenClaw administrator can reassign a SCIM-managed account to a different person. Verify that reprovisioning a deleted user creates a new account, Principal, and SCIM ID, even when the OIDC provider and stable user ID match the original identity. Old sessions remain invalid, and the user must sign in again. The new account inherits neither direct grants nor ownership from the retired Principal. Verify with actual session admission, principal and policy reads. Verify that OpenClaw automatically adds a newly provisioned user to the default groups it manages. When group sync is enabled, verify that the user joins a SCIM-managed group only if the IdP explicitly lists them as a member.
- **AC-4 — Invalidating Sessions (G2):** Set `active: false` and verify that sign-in is blocked and all sessions end. Set `active: true` and verify that the original account, Principal, group memberships, grants, and ownership are preserved, but a fresh sign-in is required. Delete the user and verify that sign-in methods, sessions, memberships, and all direct grants except Owner bindings are removed. Deletion returns `204`, the user no longer appears in SCIM lists, and requests for the old ID return `404`. Account changes and audit commit together, including under concurrent user deactivations or audit failure. Verify with database integration tests, fault injection and readback after uncertain writes. Verify that OpenClaw rejects administrator requests to disable or reactivate a SCIM-managed account, even during a concurrent IdP update. Verify that an administrator can revoke sessions without changing the account’s status and that the user can sign in again only if the IdP still marks the account active.
- **AC-5 — Recovery and rollout (G4):** Verify that OpenClaw rejects attempts to disable or delete the designated recovery account. Verify that an authorized administrator’s request to transfer the recovery designation to an eligible account fails when SCIM is enabled and succeeds when SCIM is disabled. The IdP can never transfer the designation or manage the designated recovery account. These protections must hold even when requests arrive concurrently. After migration, a provider change, rollback, or backup restoration, verify that the same recovery administrator can sign in locally without the IdP. Revoked sessions must remain invalid across all database replicas.
- **AC-6 — User interoperability (G1, G2, G4, G5):** Given a dedicated test IdP, verified HTTPS and an enabled staging installation, the directory completes onboarding, updates, token rotation and offboarding during an active session. Verify with provider receipts and OpenClaw account, session and audit results; the criterion remains open without those prerequisites.
- **AC-7 — Group capability (G3, G5):** Given a v1 installation, an authorized administrator can explicitly enable group provisioning. Discovery and group routes become available. Disabled groups return 404 and revoked tokens cannot access them. Verify with Console, controller and deployment integration checks.
- **AC-8 — Group synchronization (G3):** Given enabled groups and users from the same directory source, the IdP can perform group CRUD, filtering and atomic membership additions, removals and replacements. Verify that an unknown or out-of-scope user ID in an addition or replacement leaves the group unchanged. In one `PATCH`, remove a previously deleted user and add a valid user. The request must succeed and add the valid user exactly once, even if retried. Concurrent user deletion must leave no membership for the deleted user. Verify against the database, including audit failures and races.
- **AC-9 — Group permissions (G3):** Verify that the first sync matches an existing group by normalized name within the installation. Rename the group, then update its membership using the original SCIM ID. Verify that the update affects the same group and leaves its role bindings unchanged. Verify that on first sync, OpenClaw creates one group if no group matches and returns `409 Conflict` without changing any group if multiple groups match. Adding or removing members changes who gets access through the group, without changing roles, bindings, account status, or sessions. Syncing an empty membership list removes everyone. Deleting the IdP group stops synchronization but preserves the OpenClaw group, its members, and their access.
- **AC-10 — Group interoperability (G3):** Given a dedicated IdP, verified HTTPS and v1 staging, the directory synchronizes groups and direct memberships, retries failures and reconciles after disablement and re-enablement within agreed limits. Verify with provider receipts and persisted group and membership results.

### Additional integration checks

- **Administrator API (AC-3 and AC-4).** Verify that administrators can revoke sessions but cannot disable, reactivate, or reassign a SCIM-managed account. Test through the administrator API after provisioning, after deactivation, and while the IdP updates the account.
- **Identity and access (AC-2, AC-3, and AC-9).** Use signed test tokens with distinct subjects and Entra object IDs. Inspect the Principal, effective permissions, and sessions before and after reprovisioning and group updates. Confirm that an existing account retains its permissions when SCIM first takes over provisioning.
- **Concurrent writes (AC-2 and AC-4).** Provision 1,000 synthetic users. Race duplicate creates, enumerate IDs, and update, deactivate, reactivate, and delete users at bounded concurrency. Report first-attempt success counts and p50/p95 latency separately from retries. Account for every user and unexpected skip.
- **Ordered updates (AC-4 and AC-6).** Simulate a lost response to reactivation followed by deactivation. Verify that the IdP discards the outdated activation retry, `GET /Users/{id}` returns `active: false`, and sign-in fails.
- **Recovery (AC-5).** Race administrator transfer with SCIM enablement. Confirm that unrelated offboarding succeeds even if the recovery administrator is unavailable.

Every criterion remains open until its corresponding evidence is recorded.

Register the deterministic database scenarios in the PostgreSQL authentication lane. Register the staging workflow in the QA matrix with explicit inputs and a disposable Installation. A local protocol check cannot close the external IdP or ingress gate.

## Open decisions

The [RFC’s unresolved questions](../rfcs/20261117-scim-provisioning.md#unresolved-questions) identify the proposed owners for denial telemetry and offboarding success and latency targets.

## Delivery record

[#7927](https://github.com/openclaw/openclaw-enterprise/pull/7927) implemented both milestones in [`0a3d0179`](https://github.com/openclaw/openclaw-enterprise/commit/0a3d017914f7c1681534cd35e583f7adf655998d). See the [SCIM guide](../../docs/guides/deploy/scim-users.md) and [provisioning flow](../../docs/flows/scim-provisioning.md).

[CI on the merged commit](https://github.com/openclaw/openclaw-enterprise/actions/runs/48231442177) passed the PostgreSQL authentication and migration suites, Keycloak sign-in tests, and Console browser tests. The PR also reports live endpoint testing. In local tests, Authentik reported success but sent no deactivation after two lost reactivation responses. The session stayed active until a corrective update arrived. Group sync needed a second reconciliation after re-enablement.

Before rollout, record the following results:

- **AC-5 and AC-7:** Confirm recovery sign-in after restoring a backup. Check session revocation and Group availability across replicas.
- **AC-6 and AC-10:** With a dedicated IdP and HTTPS staging installation, verify token rotation, offboarding during an active session, [retry ordering](../../docs/guides/deploy/scim-users.md#recover-from-a-lost-response), and group reconciliation after re-enablement.

## Manual Notes

## Changelog

- 2026-11-17: Prepared the unnumbered working plan for review.
- 2026-11-18: Expanded the RFC and primary plan to include a separate Groups and direct-membership milestone; deferred Role and binding integration.
- 2026-11-18: Replaced credential file delivery with administrator setup and token management in the Console.
- 2026-11-18: Narrowed recovery protection, separated activation updates from deletion, allowed fresh provisioning after deletion, and specified tokens without expiration and immediate rotation.
- 2026-11-25: Revised the plan from `ed92ed8` to cover existing accounts, recovery transfers, reprovisioning, and group matching and permissions.
- 2026-12-08: Updated the account lifecycle, SCIM administration, and OIDC enrollment rules to match the [implementation proposal](https://github.com/openclaw/openclaw-enterprise/pull/7927).
- 2026-12-09: Recorded both milestones at `0a3d0179` and separated implementation from rollout checks.
