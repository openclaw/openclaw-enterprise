---
rfc: index.md
---

# Where Agent chat access comes from

[Decision](index.md) · [Migration and verification](migration.md)

This audit covers the tracked source at
[`476b8af70`](https://github.com/openclaw/openclaw-enterprise/commit/476b8af705fdc143b2ff4fce9c1dc90cd7c23b87).
It traces permission producers, binding writers, membership changes and callers.
Operators must inventory their own startup files, database and external IAM policy.
The Console shows only direct grants.

## How a grant reaches a caller

In [Native IAM](../../../packages/iam/src/index.ts#L887-L1027), a Role contains
permission pairs. An AccessBinding selects the Role, subject and scope. An
identity can match several bindings. A human can also match Group bindings.
Any matching deny Restriction overrides an allow for that action.

The solid arrows show existing paths. The dashed arrows show the proposed
changes to Roles and Restrictions. Each binding still selects the same Role.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 26
    rankSpacing: 30
    padding: 12
---
flowchart TB
  Create["Agent creator or<br/>provisioning requester"] -->|exact Agent| Binding
  Namespace["Namespace creator"] -->|whole Namespace| Binding
  Other["Direct and Group grants"] -->|existing scope| Binding
  Binding["AccessBinding"] -->|selects by ID| Role["Role permissions"]
  Change["Migration and startup policy"] -.->|add interact beside Agent operate| Role
  Role -->|matching grant| IAM["IAM decides for one Agent"]
  Deny["Matching deny Restriction"] -->|overrides grant| IAM
  Change -.->|copy each Agent operate deny| Deny
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef data fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Create,Namespace,Other actor
  class Binding,Role,Deny data
  class IAM gate
  class Change pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Who defines the permission list?

| Source                                                                                                                                        | Current grant                                                                                                                                                                                                                      | Required change                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Fresh bootstrap](../../../scripts/bootstrap-installation.mjs#L97-L122) and [administrator seed](../../../packages/iam/src/index.ts#L87-L253) | The human administrator and bootstrap ServicePrincipal share one Role through separate unfiltered bindings. It includes Agent `operate` and `administer`.                                                                          | Seed both `operate` and `interact`. Upgrade the stored Role once for both subjects. [Bootstrap verification](../../../scripts/bootstrap-installation.mjs#L125-L195) cannot repair it.                 |
| [Installation policy](../../../apps/controller/src/composition/installation-config.ts#L537-L638)                                              | Operators declare `iam.roles[].permissions`. Each Role becomes `role_config_<id>`. The same Role can serve owners and Groups.                                                                                                      | Convert each qualifying Role in the file and database, including unused Roles and former Owner Roles. Keep every ID. Update the source that renders the file.                                         |
| [Namespace policy](../../../packages/occ/src/iam-policy-operations.ts#L193-L264)                                                              | An administrator creates a Role through the [API or CLI](../../../docs/guides/topics/iam.md). Namespace Roles are immutable through the API.                                                                                       | Migrate custom and mixed Roles in place. After cutover grant chat explicitly. To change a bound Namespace Role, create a replacement and change the intended bindings. Review any other grants first. |
| [Stored policy](../../../packages/occ/src/state/postgres-native-iam.ts#L82-L118)                                                              | Existing Installations can contain customized, older or imported Roles, including unbound ones. Prior [administrator upgrades](../../../migrations/0102_namespace_plugin_releases.sql#L38-L59) matched a specific permission list. | Match the exact permission pair across all Roles, regardless of name, prefix, date, scope, other permissions or current use.                                                                          |
| [Other IAM Drivers](../../../packages/contracts/src/drivers/iam/index.ts)                                                                     | A package can evaluate its own policy. Native SQL cannot change an external authority.                                                                                                                                             | The provider must migrate equivalent allows and denies, including inherited access, and prove parity before traffic resumes.                                                                          |

## Who gets access automatically?

**Owners.** The [creator hook](../../../packages/occ/src/iam-policy-operations.ts#L660-L741)
writes `binding_owner_<resource-id>` for the creator in the resource transaction,
with audit reason `creator`. The binding points to `role_config_<iam.ownerRole>`.
Creation never synthesizes an Agent permission list.

| Creation path                                                                                                 | Binding and post-upgrade check                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Direct Agent creation](../../../packages/occ/src/agent-drafts.ts#L672-L707)                                  | The caller gets an exact Agent binding. The Agent's new ServicePrincipal is a different identity. Browser enablement changes no grants.                                                                                                              |
| [Guided provisioning](../../../packages/occ/src/agent-provisioning-worker.ts#L1153-L1235)                     | The worker binds `record.actorId` separately for each new Configuration and Agent. Retry skips existing resources. Keep [post-create checks](../../../packages/occ/src/agent-provisioning-requests.ts#L734-L779) for Agent read, operate and deploy. |
| [Namespace creation or adoption](../../../packages/occ/src/namespace-operations.ts#L188-L226)                 | The creator gets a Namespace-wide binding. It can cover other creators' Agents and future Agents. An exact binding to the Namespace resource alone cannot do this.                                                                                   |
| [Other owned resources](../../../docs/reference/authorization/default-users.md#creators-own-what-they-create) | Exact Configuration, Preset, ServiceAccount and Credential Source bindings convey no Agent chat. Agent child permissions retain their own resource kinds.                                                                                            |

The [sample Owner](../../../docs/reference/authorization/default-users.md#installation-iam-configuration)
has `agent:operate`. Add `agent:interact` there and in the
[executable policy](../../../tests/helpers/default-users-iam.ts#L20-L77).
Keep `agent_creator`, `namespace_creator` and the `default-user` Group bindings
unchanged. An owner with both actions and `administer` still opens the admin UI.
Use HTTP and an Owner without `administer` to detect a missed migration.

With no `ownerRole`, no ownership hook or a Driver that does not own the policy,
there is no automatic binding. A participating Driver must join the transaction
or creation fails. Preserve these cases. Never infer access from creator history,
recreate deleted bindings or automatically add chat to a future custom Owner Role.

**Groups and accounts.** Preserve all existing links.

- [Configured Group bindings](../../../packages/iam/src/index.ts#L1453-L1579)
  cover the Installation or a named Namespace. Full reconciliation updates
  permissions. Namespace creation adds missing rows and skips existing Roles.
- [Local account creation](../../../apps/controller/src/http/auth-routes.ts#L1190-L1209)
  applies local default Groups. A supplied [Role ID](../../../packages/iam/src/index.ts#L234-L289)
  binds the exact Installation resource and grants no Agent access by itself.
- [OIDC enrollment](../../../packages/occ/src/state/human-authentication.ts#L837-L940)
  can bind an existing Role at account creation. Scope `all` or a Namespace can
  reach Agents. Exact Installation scope cannot. Preserve default or explicit
  [Group IDs and sign-in mappings](../../../apps/controller/src/auth/oidc-enrollment.ts#L29-L46).
- [SCIM users](../../../packages/occ/src/state/scim-users.ts#L282-L319) start
  without a direct Role. Local defaults and [linked Groups](../../../packages/occ/src/state/scim-groups.ts)
  can confer access. Verify removal, disabled accounts and later reactivation.

## Direct grants and lookalikes

- [Exact bindings](../../../packages/occ/src/state/postgres-iam-policy.ts#L287-L355)
  can name a human, a Namespace ServicePrincipal or a live Agent's ServicePrincipal
  in that Namespace. Keep existing key scope and eligibility. A binding alone
  issues no key. Only [non-Agent ServicePrincipals](../../../docs/reference/authorization.md)
  can use ordinary service keys. Preserve the audit-only rule for deleted Agents.
- [Console sharing](../../../apps/controller/src/console/agents/access.mts#L30-L45)
  grants discovery plus Agent `read` and `administer`. That set contains no
  `operate`. Keep existing shares unchanged. Update [Role reuse](../../../apps/controller/src/console/agents/access.mts#L775-L815)
  and direct grant labels for the new Chat choice.
- [Plugin save and deployment](../../../packages/occ/src/agent-credential-access.ts#L756-L810)
  give the Agent principal `credential_source:operate` on exact Sources. The
  [first-Agent helper](../../../scripts/first-agent.ts#L775) does the same.
  Neither grants chat. A Role with Agent `read` and Source `operate` is a
  required negative case.

## Caller and fixture audit

| Area                                                                                                                                                                                                                                                          | Change or retain                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Agent queries](../../../packages/occ/src/agent-queries.ts), [native proxy](../../../apps/controller/src/http/native-admin.ts), [HTTP relay](../../../apps/controller/src/http/agent-chat.ts)                                                                 | Change access checks, denial evidence, renewal, final check and audit actions together. Keep the [Gateway scope assertions](../../../tests/conformance/kubernetes-compute.test.mjs#L5294-L5299).                                                                                  |
| [Agent routes](../../../packages/contracts/src/api/routes.ts), [first deploy](../../../packages/occ/src/agent-deployment-admission.ts#L1140), [worker](../../../apps/controller/src/worker.ts)                                                                | Keep `operate` for Stop, automation and run history, provisioning retry, runtime credentials, credential push and withdrawal, workspace writes, diagnosis and runtime status. Keep additional checks for each operation.                                                          |
| [Permission advice](../../../apps/controller/src/http/permission-advice.ts#L90-L130), [Agent details](../../../apps/controller/src/console/agents/detail.mts#L2039-L2054), [launcher](../../../apps/controller/src/console/agents/native-admin.mts#L470-L490) | Use `interact` for chat visibility and refresh. Keep Stop independent. Update creation guidance, [Storybook](../../../scripts/console-storybook/public/scenario-groups/agent-detail.mts#L169) and [mixed grants](../../../tests/browser/console-agent-state.test.ts#L2022-L2068). |
| [Browser users and regrant](../../../tests/helpers/native-admin-browser.mjs#L781-L785), [OIDC user](../../../tests/helpers/native-admin-browser.mjs#L2253-L2351)                                                                                              | Use read plus interact. Exercise automation creation under a separate operational grant. Update [lease withdrawal](../../../tests/integration/native-admin-session-lease-cases.ts) and its [CI selection](../../../scripts/ci/test-suites/postgres-auth.json).                    |
| [HTTP service user](../../../tests/helpers/qa-http-chat.ts#L343-L368), [HTTP integration](../../../tests/integration/agent-http-chat.test.ts), [final check](../../../tests/integration/postgres-http-chat-final-check.test.ts)                               | Grant only interact for turns and revoke that action during the response. Keep [deployment](../../../tests/integration/qa-matrix-real.test.mjs#L117-L143) and [workspace](../../../tests/conformance/workspace-files.test.ts) grants operational.                                 |
