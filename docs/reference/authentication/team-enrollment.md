# OIDC account enrollment

Set an enrollment policy for each provider that must check admission or
create accounts at first sign-in. Without a policy, that provider requires an
explicitly attached identity or, for flat OIDC, an eligible [SCIM directory User](../../guides/deploy/scim-users.md#user-provisioning-and-sign-in). A policy on one provider does not restrict
sign-in through another method.

For flat settings, use `auth.oidc.enrollment` as shown below, profile
`controlPlane.oidc.enrollment` or JSON in `OCC_AUTH_OIDC_ENROLLMENT`.
For [named providers](../settings/oidc.md#multiple-oidc-providers), put
`enrollment` inside the provider entry or use `OCC_AUTH_OIDC_<KEY>_ENROLLMENT`.

See [OIDC setup](../../guides/deploy/oidc-sign-in.md) and the
[upgrade from direct GitHub sign-in](../../guides/deploy/oidc-upgrade.md).

## Select admission and initial access

```yaml
auth:
  oidc:
    enrollment:
      admission:
        groupsClaim: groups
        anyOf: [oce-members]
      additionalScopes: [groups]
      createAccount:
        enabled: true
        requireVerifiedEmail: true
        role:
          id: role_config_agent_creator
          scope:
            namespaceId: "<existing Namespace ID>"
      groupIds: [group_config_default-user]
      groupMappings:
        - claimValue: team-ui
          groupIds: [group_config_ui]
        - claimValue: team-backend
          groupIds: [group_config_backend]
```

The referenced Role, Namespace and Groups, including the mapped Groups, must exist. Startup validates these
references after applying the Installation's IAM configuration. Every enrollment
transaction checks them again. Unknown fields and invalid policy combinations
fail activation.

`admission` is required. The verified ID token must contain the named top-level
claim as a string or an array of strings, with at least one exact `anyOf` value.
A string is one group; OCE does not split commas or trim group values. Values and
claim names are case-sensitive; the allowlist cannot be empty. Missing or malformed
claims refuse sign-in for both new and attached identities. This is an admission
rule, not a mapping from IdP groups to Roles. Configure the IdP to emit the claim
in its signed ID token.

Without a dedicated scope override, enrollment requests `openid email profile` and
any explicit `additionalScopes`. `OCC_AUTH_OIDC_SCOPES` overrides that request list
without changing this policy. See [OIDC controller settings](../settings/oidc.md).
OCE does not call UserInfo. Scope names must be OAuth scope tokens, without spaces.

`createAccount.enabled` defaults to `false`. When `true`, `role` is required:

| Role selection                         | Initial direct grant                              |
| -------------------------------------- | ------------------------------------------------- |
| `null`                                 | None. Group grants can still provide access.      |
| `{id: ..., scope: installation}`       | The exact singleton Installation resource.        |
| `{id: ..., scope: {namespaceId: ...}}` | The existing Namespace and its resources.         |
| `{id: ..., scope: all}`                | Unscoped binding, including descendant resources. |

The Role must be Installation-scoped. Define such Roles in the
[Installation `iam` configuration](../authorization/default-users.md#installation-iam-configuration);
its configured `role_config_` Roles are supported, as is the bootstrap
administrator Role. `POST /namespaces/{namespaceId}/iam/roles`
creates only Namespace-scoped Roles, which enrollment rejects. A policy that
names one fails API startup when the policy is applied.

An exact Installation binding does not grant Agent or Namespace access. Initial
Role bindings apply only to newly created accounts; later logins do not add,
restore or change them. Review the Role's permissions and scope together.

`groupIds` selects existing Installation Groups by exact ID. Omission inherits
[configured default Groups](../authorization/default-users.md). An explicit list replaces those defaults. Set `groupIds: []` to disable only fixed assignments. Rules in `groupMappings` can still add or remove memberships. Enrollment adds missing fixed memberships and preserves existing ones and their bindings.

## Map claim values to Groups

`groupMappings` is an optional list of rules. Each rule has a `claimValue` and a
`groupIds` list. Use it to give different people different Groups from the same
signed claim.

A rule matches when its `claimValue` equals one value of the admission claim.
The comparison is exact and case-sensitive, and a string claim is one value, as
for admission. Admission runs first. A mapped value does not admit a person.

Each rule must follow these limits:

- `claimValue` is a nonempty string. Two rules cannot have the same `claimValue`.
- `groupIds` is a nonempty list without duplicates. Each ID starts with
  `group_config_` and names an existing Installation Group. Sign-in can remove
  memberships only from these configured Groups. The reference check at startup
  and in each enrollment transaction refuses an unknown Group or a Group without
  this prefix.
- Unknown fields in a rule fail activation. OCE sorts the rules and their
  `groupIds`, so their order does not change the policy. An empty list is the same
  as no `groupMappings`.

A mapped Group has one source of members: its rules. API startup fails when a
mapped Group is also in the resolved `groupIds` (set or inherited) of any
provider, in `iam.defaultUserGroups`, or in the rules of another provider.

Startup checks only the configuration. Existing members of a newly mapped Group
stay until this provider supplies a current claim at an admitted sign-in. Sign-in cannot remove that membership from accounts without an identity there or from SCIM directory Users. To gate access by the claim,
map a new Group and move the binding to it.

All subjects attached to one account at the same provider share mapped memberships. OCE compares the verified ID token's issuance time (`iat`) with the latest time it applied for that account and provider. A newer token from any attached subject replaces the previous selection. Older tokens cannot change mapped memberships. At equal times, OCE can only remove mapped memberships. To add one after a tie, sign in with a newer token. Fixed assignments still apply.

For the first or a newer token, OCE applies these rules in the enrollment transaction.

- It adds the memberships that a matching rule selects and the person does not
  have. For a first sign-in, this happens with account creation.
- It removes the memberships in mapped Groups that no matching rule selects. A
  person who matches no rule keeps the `groupIds` Groups and has no mapped membership.
- It does not change memberships in other Groups, or in a Group that
  [SCIM](../../guides/deploy/scim-users.md) manages. If SCIM created the Group
  under an allowlist, its ID stays reserved after deletion. Neither `groupIds`
  nor `groupMappings` can add members to it. The same rule can still assign
  memberships in local Groups.

Failed admission, a missing or malformed claim, an invalid token, an unavailable provider or a disabled account prevents enrollment. A later failure to issue a session leaves committed membership changes and audit events in place.
While SCIM is enabled for the provider, and for a SCIM directory User, sign-in
also changes no membership. `GET /api/auth/scim` reports
`oidc.enrollment.assignGroups: true` when the policy has rules.

A removal applies to the person's existing sessions at their next request,
because authorization reads current memberships for each operation. OCE applies changed claims at the next admitted sign-in with a newer token. Restart the API to load changed rules. The same token ordering applies.

Removing the last rule for a Group or retiring its provider stops synchronization. Existing memberships and bindings can still grant access through another sign-in method. Operators must [withdraw the dedicated Group's bindings](../../guides/deploy/oidc-operations.md#retire-a-group-mapping) in the same stopped change and verify access before reopening ingress.

For each membership that sign-in adds or removes, OCC records `authentication.group.enrol` or `authentication.group.unenrol`, respectively. Both events
carry `userId`, `groupId`, `providerId`, `subject` and `policyId`.

## Identity, profile and transactions

OCE resolves the provider instance and signed `sub` or configured Entra `oid`.
An existing identity keeps its OCE user ID, Principal, name, email, ownership
and direct grants. It needs no
profile claims to sign in. To use a manually created account, an administrator must
[attach its OIDC identity explicitly](../../guides/deploy/oidc-sign-in.md#attach-and-detach).
Email cannot attach or transfer an identity. Enabling SCIM blocks account
creation and membership changes at sign-in for this provider. The configured
admission claim still applies. [Disabling SCIM](../../guides/deploy/scim-users.md#manage-the-bearer-token-and-enablement)
resumes the configured rules for identities outside the directory. If enrollment
is off, it stays off.

An unknown identity can create an account only when creation is enabled. Its
standard `email` must be valid, and the trimmed, lowercased email must be unused
in OCE. `createAccount.requireVerifiedEmail` defaults to `true` and requires
`email_verified` to be boolean `true`. Set it to `false` to accept boolean `true`,
boolean `false`, or an absent claim. A present non-boolean claim always refuses
creation. The stored email verification is true only for a true claim.
This policy applies only to first-login account creation; returning identities
keep their stored profile and verification status. The optional `name` supplies the
display name; otherwise OCE uses the email. Alternative email claims are not read.
Perform profile mapping at the IdP. Configure verified email only when the IdP can
vouch for that address. A collision requires administrator resolution.

Creation commits the account, Principal, external method, initial Role binding,
Group memberships and their audit records together. OCE hashes a random local
password and discards it; it does not deliver a password or retain provider tokens.
The normal session transaction then checks the account and method before issuing
a cookie. A later session failure can leave a fully enrolled account without a
session. Retry sign-in; do not create another account.

Concurrent first logins create at most one identity. An attempt that predates
another callback's creation or an administrator's account change can be refused;
start a new login. Only the transaction that creates an identity may issue its
initial proof without an older account snapshot. Disabled or stale accounts are
never repaired by enrollment. Changing the effective policy invalidates pending
attempts, including changes to `requireVerifiedEmail` and inherited default Groups.

## Offboarding and troubleshooting

Admission is checked on each OIDC login. It does not continuously synchronize
IdP membership, end existing sessions, or remove OCE grants. With
[`groupMappings`](#map-claim-values-to-groups), an admitted sign-in with a newer token also removes
the mapped memberships that the token no longer selects. A person who never
signs in again, or is no longer admitted, keeps their mapped memberships.
Disabling the account stops their access at once but does not remove
memberships. Memberships in `groupIds` Groups and direct bindings stay. Qualify the IdP's
membership refresh behavior, including reused broker sessions, against the
required revocation delay. A fresh token alone does not prove fresh membership.
Use [account disablement](external-sign-in.md#session-and-recovery-controls) for
immediate offboarding and revoke separately issued service keys independently.

A refused admission or profile returns the generic sign-in error. Check the
signed claim mapping, creation policy and email ownership. Missing Role, Namespace
or Group references fail startup or enrollment; restore the intended policy
reference before retrying. Never resolve an identity conflict by rewriting the
subject or creating a replacement for an existing person's account.
