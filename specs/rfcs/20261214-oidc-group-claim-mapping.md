---
status: Proposed
implementation_status: Implemented
author: EmilienM
---

# Proposal: Map OIDC group claim values to Groups at sign-in

- **ID:** RFC-20261214-oidc-group-claim-mapping
- **Created:** 2026-12-14
- **Last updated:** 2026-12-15
- **Implementation:** [#8815](https://github.com/openclaw/openclaw-enterprise/pull/8815). See the [enrollment reference](../../docs/reference/authentication/team-enrollment.md#map-claim-values-to-groups), the [sign-in flow](../../docs/flows/local-password-authentication.md#6-enroll-an-oidc-identity) and the [tests](../../tests/integration/postgres-oidc-group-mappings.test.ts).
- **Implementation plan:** None. The change is small and keeps its delivery record below.
- **Related:** [RFC-0032](0032-oidc-account-enrollment.md), [RFC-0037](0037-oidc-enrollment-claims.md), [SCIM provisioning](20261117-scim-provisioning.md), [default users proposal (#4207)](https://github.com/openclaw/openclaw-enterprise/pull/4207), [Group administration (#820)](https://github.com/openclaw/openclaw-enterprise/issues/820)

<a id="problem-and-decision"></a>

## Summary

An operator adds rules to a provider's OIDC enrollment policy. Each rule maps one exact value of the signed groups claim to configured Installation Groups. At each admitted sign-in with a newer token, OpenClaw Control Plane (OCC) adds the memberships that the token selects and removes the mapped memberships that it no longer selects. OCC records the latest token time per account and provider in PostgreSQL. The change adds no API operation, IAM permission or Driver member. The [default users proposal](https://github.com/openclaw/openclaw-enterprise/pull/4207) also describes a follow-up for editing rules at runtime.

## Motivation

A platform team runs one OpenClaw Enterprise (OCE) Installation for several teams. Each team has a Namespace, a configured Group and a Group binding. The IdP already puts group names in the ID token. The operator wants this result without an account or a binding for each person:

- Alice is in the IdP groups `team-ui` and `team-backend`. She works with both Namespaces.
- Bob is in `team-backend` only. He cannot read the `ui` Namespace.
- When Bob leaves `team-backend`, he loses that access at his next admitted sign-in with a newer token. He stays in the IdP group that admission requires.

Before this change, enrollment could not give this result. The callback compared the claim with `admission.anyOf`, then returned the same `groupIds` for each admitted identity, and `addLocalGroupMemberships` only inserts. With two teams in `groupIds`, each admitted person joined both Groups and stayed in them. The [default users reference](../../docs/reference/authorization/default-users.md#current-limits) listed identity provider group mappings and removal at sign-in as not implemented.

The other paths do not fit. A [binding for each person](../../docs/reference/authorization.md#manage-namespace-policy) must be repeated for each person and resource. [SCIM](../../docs/guides/deploy/scim-users.md) needs a directory client, a bearer token and `auth.passwordSignIn: recovery-only`, and an operator whose IdP only issues tokens cannot use it.

<a id="scope"></a>

## Goals

- **G1:** One provider policy gives different people different Groups, from the signed claim alone.
- **G2:** One person can be a member of several mapped Groups.
- **G3:** A person who no longer has a mapped claim value loses that membership at the next admitted sign-in with a newer token. Memberships in other Groups do not change.
- **G4:** The operator declares the rules as configuration, with no directory call or action for each person.
- **G5:** A policy without rules behaves as before.

## Non-goals

- Rules that an administrator changes at runtime. See [Follow-up](#follow-up-rules-that-change-at-runtime).
- Rules for Google sign-in, a column that records the source of each membership, and Group or membership administration.
- Mapping a claim value to a Role or to a Namespace Group.
- Removal when a sign-in is refused, and continuous synchronization. SCIM owns these.
- A new real-IdP (Keycloak) lane. See [Verification](#delivery-and-verification).

<a id="design"></a>

## Proposal

### Rules in the enrollment policy

The policy gets one optional field, `groupMappings`. The [enrollment reference](../../docs/reference/authentication/team-enrollment.md#map-claim-values-to-groups) has the example and the rules.

- A rule reads the claim that `admission.groupsClaim` names, with the same string-or-array handling as admission. The comparison is exact and case-sensitive. Admission runs first and does not change. A mapped value does not admit a person.
- The API parser owns the shape. `claimValue` is a nonempty string and unique in the list. `groupIds` is a nonempty list without duplicates. Unknown fields fail.
- Each mapped Group must be an existing Installation Group whose ID starts with `group_config_`, because PostgreSQL lets the application role delete memberships only from configured Groups (`guard_local_group_membership` in [migration 0135](../../migrations/0135_scim_directory.sql)). This is a reference rule, so the State reference check owns it: `validateEnrollment` runs it at startup and `enrollExternal` runs it again in each enrollment transaction, together with the existing `groupIds` and Role checks.
- The parser stores the rules sorted. A policy with no field, or an empty list, has the same parsed object and `policyId` as before. A rule change changes `policyId` and invalidates pending sign-in attempts.
- A mapped Group has one source of members. Startup fails if a mapped Group is also in the resolved `groupIds` of any provider, in `iam.defaultUserGroups`, or in the rules of another provider. Startup checks only the configuration, so members that a Group had before it was mapped stay until their next admitted sign-in through the provider.

### Membership at each sign-in

`enrollExternal` in [`human-authentication.ts`](../../packages/occ/src/state/human-authentication.ts) runs once for each admitted sign-in. After its existing gates, it adds the `groupIds` memberships. The change adds two steps in that block, in the same transaction, under the same locks:

- Add the matched Groups that are missing. Each addition writes `authentication.group.enrol`.
- Delete the person's memberships in the mapped Groups that no rule matched, through `removeLocalGroupMemberships`. It takes the shared IAM configuration lock and skips Groups that SCIM links. The reference check and the database membership guard keep the list to configured Groups. Each removal writes the new event `authentication.group.unenrol`.

Both events carry `userId`, `groupId`, `providerId`, `subject` and `policyId`. A first sign-in that creates an account adds its matched memberships in the same transaction. A newer token that matches no rule leaves only fixed and unrelated memberships.

Failed admission, a missing or malformed claim, an invalid token, an unavailable provider or a disabled account prevents membership writes and Group audit events. The denied `authentication.login` row is still written. A sign-in while SCIM is enabled for the provider, or for a SCIM directory User, also writes no membership: this is the gate that already blocks `groupIds`.

### When a change applies

OCC applies changed claims at the next admitted sign-in with a newer token. A removal applies to the person's existing sessions at their next request, because authorization loads current memberships for each request. A rule change applies after the next API startup, then at each sign-in. Removing the last rule for a Group or its provider stops synchronization but leaves grants effective. Operators must [withdraw the dedicated Group's bindings](../../docs/guides/deploy/oidc-operations.md#retire-a-group-mapping) in the same change.

### Security and failure

- **The IdP now decides team access.** A person who can change group membership in the IdP can join a mapped Group. A rule names only a configured Group, never a Role.
- **A stale token is still stale.** A reused IdP session can return old groups. Disable the account for immediate removal.
- **A person who never signs in again, or is no longer admitted, keeps the mapped memberships.** Disabling the account stops their access at once but does not remove memberships.
- **Existing members stay.** A Group that had members before it was mapped keeps those without an identity at the provider, such as local password accounts and SCIM directory Users. Map a new Group to gate access by the claim.
- **Admission precedes enrollment.** A later session failure cannot undo a committed enrollment.
- **Concurrency.** After locking the user, OCC compares the verified token's `iat` with the latest time applied across all subjects on that account at the same provider. A newer token advances the time even without membership changes. An older token cannot change mapped memberships. Ties permit only removals.

## Interface changes

### APIs

`GET /api/auth/scim`: `oidc.enrollment.assignGroups` is also `true` when the policy has rules, so the Console warns that Group assignment resumes when SCIM is disabled. No schema change.

### Configuration

`groupMappings` in `auth.oidc.enrollment`, `auth.oidc.providers.<key>.enrollment`, profile `controlPlane.oidc.enrollment`, `OCC_AUTH_OIDC_ENROLLMENT` and `OCC_AUTH_OIDC_<KEY>_ENROLLMENT`. Helm passes the policy as JSON without checking the rules. At startup the API parser refuses a bad shape, and the State reference check refuses a mapped Group that does not exist or lacks the `group_config_` prefix. The profile renderer already runs the same parser, so it carries the rules without a code change and does not check Group references.

### IAM

No changes. The change adds no action, resource kind or binding rule.

### Database entities

`occ.oidc_group_mapping_times` stores the latest verified `issued_at` for each `(user_id, provider_id)` pair. OCC creates the row on the first eligible sign-in with mappings. The row belongs to the account so replacing a sign-in method cannot reset the time. `occ.iam_group_memberships` keeps its columns. Its guard already lets the application role delete memberships of unlinked configured Groups.

### Driver contracts

No changes. State writes memberships, and the [IAM Driver contract](../../packages/contracts/src/drivers/iam/index.ts) has no membership member.

## Simplifications

The first design recorded the source of each membership in a table or column. The rule "a mapped Group has one source of members" avoids per-membership state. An operator cannot mix mapped members with other members in one Group, and no API adds members to a configured Group today. Rules in the existing policy avoid a new API, permission and Console page. No infrastructure simplifications.

## Acceptance Criteria

Each criterion runs the production callback, account transaction, native IAM and audit against PostgreSQL. Only the upstream IdP HTTP is a fixture. Tests are in `postgres-oidc-group-mappings.test.ts` unless noted.

- **AC-1 (G1, G2):** Given two rules and two Namespaces with Group bindings, when Alice signs in with both claim values and Bob with one, then Alice reads both Namespaces and Bob's read of the other is denied. The audit events carry the five fields.
- **AC-2 (G3):** Given AC-1, when Alice signs in with one value, then her operations in the other Namespace are denied, including those of her earlier session. An `authentication.group.unenrol` event names the Group. Her `groupIds` membership, and a mapped Group that her remaining rule also selects, do not change.
- **AC-3 (G3):** Given AC-1, when the claim is missing or malformed or fails admission, then OCC refuses the sign-in and no membership and no `authentication.group.*` audit event changes. A disabled account keeps its memberships. An admitted person who matches no rule keeps only the `groupIds` Groups.
- **AC-4 (G4):** Given a policy with an unknown mapped Group, an existing Installation Group without the `group_config_` prefix, a Group in `groupIds` or `defaultUserGroups`, or one Group in two providers through their rules or another provider's `groupIds`, when the API starts against PostgreSQL, then startup fails. The parser cases in `sign-in-chart-enrollment-cases.ts` cover each invalid rule shape.
- **AC-5 (G5):** Given a policy without rules, `postgres-oidc-enrollment.test.ts` passes unchanged, and `groupMappings: []` parses to the same policy. Given SCIM enabled, a sign-in changes no membership (`postgres-scim-users.test.ts`).

<a id="delivery-and-verification"></a>

## Delivery and verification

The implementation covers policy validation, token ordering, transactional enrollment and audit, Helm transport and integration tests.

Initial runs on Node 24 against PostgreSQL 18.6, on base `2045b64290`, had 0 failures and 0 skips: `postgres-oidc-group-mappings` 8/8, `postgres-oidc-enrollment` 17/17, `postgres-scim-users` 15/15, `postgres-scim-groups` 8/8, `postgres-oidc-sign-in` 11/11, `postgres-oidc-multi-provider` 5/5, `postgres-human-authentication` 30/30, `postgres-default-users` 5/5, `oidc-id-token` 12/12, `sign-in-chart-parity` 26/26 (with Helm and `yq`), `profile-renderer` 89/89 and `profile-preflight-chart-parity` 36/36. Typecheck, lint, format and workspace checks pass.

Deliberate breaks to the product code, each run against `postgres-oidc-group-mappings` (the failure counts include the parent test):

- Skip the delete of unmatched mapped memberships: 3 tests failed.
- Count every mapped Group as matched: 4 tests failed.
- Match claim values case-insensitively: the suite first passed, because no test sent a value that differs only in case. The no-match test now sends `Team-UI`, and the same break made 2 tests fail.
- Drop the prefix rule from the State reference check: 2 tests failed, because startup accepted an existing Installation Group without the prefix.
- Accept a mapped Group that another provider lists in `groupIds`: 2 tests failed.
- Remove the Groups of every unmatched rule without keeping the matched Groups: 3 tests failed, because a Group that two rules share was removed.

**No new real-IdP lane.** The existing Keycloak lane ([`keycloak-oidc-sign-in.test.mjs`](../../tests/integration/keycloak-oidc-sign-in.test.mjs)) already uses a real realm with a group-membership mapper that emits a top-level `groups` claim in the ID token. Its cases cover strings, arrays and malformed or differently cased values through admission. That is what a real IdP can prove: how it emits the claim. Matching reads the same validated values after admission, so a new lane would repeat that proof. This review read the lane and did not run it.

**Not proved.**

- Removal skips a `group_config_` Group that SCIM links. Only a rolled-back SQL probe covered the filter.
- The account and its memberships commit together. The outcome shows it, but no test injects a fault.
- Live clusters and a real IdP. No real-runtime lane ran.

<a id="follow-up-rules-that-change-at-runtime"></a>

### Follow-up: rules that change at runtime

A later change stores rules in PostgreSQL and lets an Installation administrator edit them through an API and the Console, as the default users proposal describes. It needs storage, an API, a permission check, a Console page and a decision on how stored rules relate to `policyId`. The sign-in step stays the same.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Groups are the unit that one binding gives to many people, and enrollment already writes their memberships at sign-in. The change selects Groups from the claim and removes what the rules added.

- **One named provider for each team.** Startup rejects two providers with the same issuer and client ID, so each team needs its own IdP client and a person in two teams has two identities.
- **SCIM only.** It is the design for continuous synchronization, but it needs a directory client and cannot combine with rules on one provider.
- **Record the source of each membership.** It is needed when administrators can also add members to the same Group. It can come with Group administration (#820) and does not change the policy field.
- **Add memberships and never remove them.** It meets G1 and G2 but not G3.
- **Match claim values without case.** The default users proposal normalizes case. This RFC keeps the exact match of admission, so one claim has one comparison rule and a value cannot map without also being comparable for admission.

<a id="unresolved-questions"></a>

## Retiring a mapping

Operators must withdraw the dedicated Group's bindings in the same stopped change that removes its last rule or provider. IAM owns the bindings. Deleting an enrollment rule gives OCC no authority to delete grants from the Installation's IAM configuration. Before reopening ingress, [verify that the retired grants no longer authorize requests](../../docs/guides/deploy/oidc-operations.md#retire-a-group-mapping) and that independent grants still work.

## References

- [OIDC account enrollment](../../docs/reference/authentication/team-enrollment.md) and [default users](../../docs/reference/authorization/default-users.md#group-membership)
- [RFC-0032](0032-oidc-account-enrollment.md), [RFC-0037](0037-oidc-enrollment-claims.md), [SCIM provisioning](20261117-scim-provisioning.md)
- [Default users proposal (#4207)](https://github.com/openclaw/openclaw-enterprise/pull/4207)
