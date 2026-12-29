# Permissions cheat sheet

Look up which permission OpenClaw Control Plane (OCC) checks for a public
operation. A permission is an exact `action` and `resourceKind`; a Role grants it
through an AccessBinding. Missing grants are denied, matching Restrictions
override grants, and one action never implies another. See
[Authorization](../authorization.md) for the full policy.

## Actions

| Action               | What it permits                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create`             | Create a resource in its parent Installation or Namespace.                                                                                                                                 |
| `read`               | Read a resource or include it in a list. Credential Source reads return metadata.                                                                                                          |
| `update`             | Change a resource or its credential.                                                                                                                                                       |
| `delete`             | Request deletion of the exact resource.                                                                                                                                                    |
| `deploy`             | Create an Agent revision or recover its exact first-deployment receipt.                                                                                                                    |
| `operate`            | Stop an Agent, retry credential delivery, provision runtime credentials, write workspace files, manage native cron jobs, read its runtime status, or use a bound Source.                   |
| `interact`           | Use [browser chat](../agent-native-admin.md) or submit [HTTP turns](../agent-http-chat.md) to the Agent. Tools can act with its permissions.                                               |
| `administer`         | Run Installation administration, access the exact Agent’s native admin UI, or read its runtime log text. It does not imply `read`, `deploy`, or other actions.                             |
| `publish_plugins`    | Preview and publish a plugin release in one Namespace.                                                                                                                                     |
| `read_logs`          | Read the exact Agent’s runtime log text without `administer`. Not granted by bootstrap; grant it through a Namespace Role.                                                                 |
| `manage_policy`      | Change sandbox policy additions or request live application on the exact Agent. See [policy authority](../sandbox-policies.md#authority-and-admission) for the other required permissions. |
| `manage_automations` | Manage native cron jobs through the Agent automation API when paired with `operate`. It grants no other Agent administration.                                                              |
| `read_audit`         | Read selected audit metadata for one Agent. Requires a direct AccessBinding on the Agent and a human session.                                                                              |
| `read_audit_content` | Open linked or captured content. Requires a human session and direct grants for both `read_audit` and `read_audit_content` on the Agent.                                                   |
| `delete_audit`       | Request deletion of retained evidence for a deleted Agent or check its status. Requires a human session and a direct grant on that Agent.                                                  |

## Resources and scopes

This is the set checked by current public operations. Native IAM bootstrap
grants most of these pairs to the human administrator and the non-Agent bootstrap
service principal. Grant `read_logs`, `read_audit`, `read_audit_content` and `delete_audit` separately.

| Resource kind                                   | Actions                                                                                                                                                                                     | Scope checked                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`installation`](../api.md#installation)        | `read`, `administer`                                                                                                                                                                        | Singleton Installation.                                                                                                                                                                                                                                                                                              |
| [`namespace`](../api.md#namespaces)             | `create`, `read`, `delete`, `publish_plugins`                                                                                                                                               | Installation for create; exact Namespace otherwise.                                                                                                                                                                                                                                                                  |
| [`configuration`](../api.md#configurations)     | `create`, `read`, `update`, `delete`                                                                                                                                                        | Namespace for create; exact Configuration otherwise.                                                                                                                                                                                                                                                                 |
| [`preset`](../presets.md)                       | `create`, `read`, `update`, `delete`                                                                                                                                                        | Namespace for create; list needs Namespace `read` and returns only Presets with exact `read`. Exact Preset otherwise.                                                                                                                                                                                                |
| [`service_account`](../api.md#service-accounts) | `create`, `read`, `update`, `delete`                                                                                                                                                        | Namespace for create; exact ServiceAccount otherwise. Credential creation also uses `update`.                                                                                                                                                                                                                        |
| [`credential_source`](../credential-sources.md) | `create`, `read`, `update`, `delete`, `operate`                                                                                                                                             | Create in a Namespace. Google workload identity also requires Installation `administer` for creation. List needs Namespace `read` and filters by Source `read`. All other actions target the exact Source. Reads expose nonsecret metadata. OAuth owners can disconnect with read and operate; others need delete.   |
| [`agent`](../api.md#agents)                     | `create`, `read`, `update`, `delete`, `deploy`, `operate`, `interact`, `administer`, `read_logs`, `manage_policy`, `manage_automations`, `read_audit`, `read_audit_content`, `delete_audit` | Namespace for create; exact Agent otherwise. Native browser chat, administration, and audit reads require a human session. [HTTP chat](../agent-http-chat.md) also accepts non-Agent service keys with `interact`. See [Read an Agent’s audit events](../../guides/topics/audit-log.md#read-an-agents-audit-events). |
| [`sandbox_policy`](../sandbox-policies.md)      | `read`, `update`                                                                                                                                                                            | Exact Agent-owned policy, or an exact binding on its Agent. See the SandboxPolicy permission conditions below.                                                                                                                                                                                                       |
| [`agent_revision`](../api.md#agent-revisions)   | `read`                                                                                                                                                                                      | Exact AgentRevision, or an exact binding on its Agent; deployment-status reads use this permission too.                                                                                                                                                                                                              |

SandboxPolicy reads and discovery require Agent and SandboxPolicy `read`.
Preview, save and live application require Agent `manage_policy`, SandboxPolicy
`update` and enabled editing. Viewing [restricted requests](../sandbox-policies.md#discovery-and-preview)
also needs read access to the Agent, its Configuration and each draft Source.
Live application also requires SandboxPolicy `read`. Deployment, including the
first deployment, requires SandboxPolicy `read` for saved network additions or
[GitHub App repository access](../sandbox-policies.md#repository-network-policy).
GitHub App access also requires Agent `manage_policy` and SandboxPolicy `update`
on the exact resources. An Agent update that leaves
repository bindings requires SandboxPolicy `read` when saved additions exist.

Namespace, Preset, Agent, ServiceAccount, AgentRevision, and credential
source lists check each returned resource. Listing Agents, ServiceAccounts or Presets also requires `namespace:read`;
listing AgentRevisions also requires `agent:read` on the parent. The
[HTTP API reference](../api.md#operations) lists exact targets and conditions for
each operation.

[Sign-in, sign-out, and session lookup](../api.md#authentication) use session
rules rather than resource permissions. Installation bootstrap and account
creation require a human session; service-key administration also accepts an
authorized Installation-scoped service key. Listing, issuing, and revoking a key
require Installation `administer` and coverage of the target ServicePrincipal's
current grants. A Namespace-scoped key cannot access
another Namespace or Installation endpoints. An Installation-scoped key still
needs its principal’s own grants; it does not inherit the issuer’s. See
[service key scope](../authentication/service-api-keys.md#request-admission-and-scope).
The direct binding for an account created with the Installation administrator
`roleId` grants only `installation:administer` and `installation:read`. Configured
Group and other bindings can add access. See
[Appoint an administrator](../../guides/topics/iam.md#appoint-an-administrator).

Reading or changing the [Agent system prompt](../settings.md#agent-system-prompt)
requires Installation `administer`. Agent ownership alone grants neither operation.

Reading or saving the [Installation network policy ceiling](../sandbox-policies.md#installation-ceiling)
requires `installation.administer`. An Agent's existing policy read permissions
allow inspection of the ceiling rules without the administrator attribution.

[SCIM administration](../../guides/deploy/scim-users.md#check-administrator-permissions)
requires `installation.administer`. A grant scoped to the current Installation ID
covers all SCIM settings and token operations.

## Configured Roles

The Installation `iam` configuration can declare Installation-level Roles with
any permission in the table above except `installation` ones. OCC writes each as
`role_config_<id>` and binds it only as the configuration says, or to each
creator as the `ownerRole`. See
[Default users and configured Roles](../authorization/default-users.md).

## Denial messages

A `403 FORBIDDEN` can name the required action and safe scope, for example
`Not authorized: this needs Agent deploy on Agent agt_1. Ask an Installation
administrator to grant it.` Ordinary create and Namespace delete denials
end with `Review this permission with whoever manages IAM.`
[Configured Roles](#configured-roles) can grant permissions that the exact
Namespace policy API cannot issue.

A message names a resource ID only when your request sent it in the path or an
ID field, or you can already read that resource. It does not name a binding,
Role, Restriction ID, or another principal. A Credential Source that
an Agent or Configuration binds is named only when you can
also read the record that binds it. Log text needs
`Agent read_logs (or Agent administer)`.
Ordinary denials do not distinguish a matching Restriction from a missing grant
or disclose whether an unreadable resource exists. The exception is an actual
non-Namespace create refused to a confirmed Installation administrator when OCC
has matching Restriction evidence. That denial says a Restriction denies create
without naming its ID. Advisory permission booleans do not provide that evidence.

A denial about your own account, session or provisioning job says so:
`The acting account is disabled.`,
`The acting identity is unavailable.`, `The human administrator session is no
longer current.`, `The assigning session is no longer current.`, `Only the
initiating actor can retry provisioning.` or `Only the initiating actor can read
provisioning status.` A denial that names no grant says `The exact platform
operation was not authorized.`

## Additional checks

- [Guided Agent creation](../authorization/default-users.md#create-agents-in-the-console)
  requires Agent and Configuration `create` in the Namespace and `operate` on
  each bound Source. Setting `gatewayManagedMode` to `false` also requires
  Installation `administer`.

- [Agent automation APIs](../agent-automations.md) require `operate` on the
  requested Agent for every native cron operation. A non-Agent ServicePrincipal
  using a service key also needs `manage_automations` on that Agent. The human
  issuing the key must be authorized for the same grants. Either caller can
  manage all of that Agent's jobs. OCC keeps the Gateway credentials private.
- [Native browser access](../agent-native-admin.md#native-authority-and-drift)
  delegates `operator.sessions.write` for exact-Agent `interact`, or
  `operator.admin` for `administer`, under the person's native profile. Native
  roles can narrow either grant. `administer` takes precedence in the browser.
  HTTP chat always requires `interact`, including for administrators.
- [Experimental personal Codex login](../../guides/deploy/credential-lifecycle.md#use-a-personal-codex-login)
  (device login) requires Namespace `agent:create`, or exact `agent:read` and
  `agent:update` for an existing Agent. Start also requires
  `credential_source:create` in the Namespace. Only the initiating actor can poll
  or cancel the login, with current Agent permissions. Polling additionally
  requires exact `credential_source:operate` on the resulting source. The
  temporary login session is not an IAM resource. Saved-Agent discovery also
  checks the Agent principal's source grant.

- [Channel directory lookup](../api.md#post-namespacesnamespaceidchanneldirectorylookup)
  requires `agent:create` in the Namespace, or `agent:update` or
  `configuration:update` on the exact edit target, plus `credential_source:operate`
  on the exact same-Namespace bot Source.
- Listing or editing the Installation [Model Provider catalog](../drivers/kubernetes-compute/model-provider.md#saved-model-providers) requires
  `installation:administer`. Listing usable providers requires `agent:create`
  in the Namespace. Binding a key also requires `credential_source:operate`.
- [Model discovery](../api.md#post-namespacesnamespaceidagentsmodels) requires
  `agent:create` in the Namespace. For a saved provider, it also requires
  `credential_source:operate` on the selected Source. Discovery does not save
  a supplied API key or service account token.
- [Checking an Agent create](../api.md#post-namespacesnamespaceidagentsvalidate) before saving
  requires `agent:create` in the exact Namespace and `credential_source:operate` on
  each Source submitted for the Harness, a Plugin connection or the Channel proxy. The check creates no resources or grants.
- [Reading the Agent configuration schema](../api.md#get-namespacesnamespaceidagentsconfigurationschema)
  requires `namespace:read` on the exact Namespace and no other permission.
- [Create](../api.md#post-namespacesnamespaceidagents), [update](../api.md#patch-namespacesnamespaceidagentsagentid), and
  [deploy an Agent](../api.md#post-namespacesnamespaceidagentsagentiddeploy) also
  require `configuration:read` and `credential_source:operate` on each Source in the
  selected Configuration, Harness, Channel proxy and Agent bindings. For an issued
  ServiceAccount, select its Source. If a saved binding still names the account,
  updating the Agent or reading or retrying provisioning requires `service_account:read`
  on that account.
  An update checks current and requested bindings, including a saved proxy omitted from
  the request. Create and deploy check every selected Plugin Source. An update that
  submits Plugin selections checks both old and new Plugin Sources. An update that
  submits `credentialSources` also checks the selected Plugin Sources.
  At deployment the Agent's service principal also needs `credential_source:operate`
  on each bound Source.
  With managed Native IAM, OCC can
  [grant the Agent access at deployment](../authorization/default-users.md#grant-an-agent-its-credentials-at-deployment).
  Otherwise the selected IAM policy must already authorize the Agent.
- GitHub App administration, optional Installation limits, Namespace grants and
  assigning or changing an Agent's Client require `installation:administer`. This
  also covers changing or clearing a Console-managed GitHub installation.
  An authorized Agent editor can choose repositories
  for the assigned Client and account within Namespace policy. Deploying the saved GitHub access also requires
  `agent:manage_policy` and `sandbox_policy:read` and `update`. The caller needs
  `credential_source:operate` on the Source and `credential_source:create` in the
  Namespace if deployment needs to create one.
- Selecting or changing an [Agent Gateway channel proxy credential](../agents/network-proxy.md)
  requires `credential_source:operate` on the exact Source in the Agent's
  Namespace. Deployment also checks the Agent service principal's access.
- Creating an Agent with [Gateway managed mode](../agent-native-admin.md#gateway-managed-mode)
  off or changing the setting also requires `installation:administer`.
- [Withdrawing a credential source](../api.md#post-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdraw)
  from an Agent requires `agent:operate`; the worker rechecks it before revoking.
- [Retrying credential delivery](../api.md#post-namespacesnamespaceidagentsagentidcredentialspush)
  requires exact `agent:operate` and `credential_source:update` on every selected
  deployed Source. The Agent service principal also needs `credential_source:operate`.
- [First-deployment receipt recovery](../agents/deployment.md#guarded-first-deployment)
  requires current exact Agent `deploy` and reviewed Configuration `read`.
  It does not grant Agent revision `read`; deployment-status access needs that
  separate permission.
- [Create](../api.md#post-namespacesnamespaceidconfigurations) or
  [update a Configuration](../api.md#patch-namespacesnamespaceidconfigurationsconfigurationid)
  requires `credential_source:operate` on each bound Source the result keeps.
- [Adopting an existing Kubernetes namespace](../api.md#post-namespaces) also
  requires `installation:administer`.
- [Provisioning Agent runtime credentials](../api.md#post-namespacesnamespaceidagentsagentidruntimecredentials)
  requires both `agent:operate` and `agent:read`.
- [Agent runtime status](../api.md#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntime)
  requires `agent:operate`, `agent:read` and `agent_revision:read`;
  [runtime log text](../api.md#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntimelogs)
  requires `agent:read_logs` or `agent:administer`, plus `agent:read`, for every
  Agent revision; a `read_logs` Restriction also blocks `administer`. See
  [Agent logs](../../guides/topics/agent-logs.md#who-can-see-what).
- A first [Agent deployment](../agents/deployment.md#versions-and-deployment)
  also requires exact-Agent `read` and `operate` when the selected Compute Driver
  must create missing generated transport credentials.
- [Namespace IAM operations](../api.md#iam) require `installation:administer`
  and `namespace:read`. [Creating an AccessBinding](../api.md#post-namespacesnamespaceidiamaccessbindings)
  also requires `read` on its exact target. [Listing Backends](../api.md#get-backends)
  uses `installation:administer`; Backend and IAM policy objects have no
  separate permission resource kinds.
- [Reading the display names of directly bound human Principals](../console/agent-sharing.md#direct-grants-and-removal)
  requires a human session from the trusted Console origin, `installation:administer`,
  and read access to the exact Namespace and Agent.
- [Reading the observability destination](../api.md#get-observability) uses
  `installation:administer`. The configured external service enforces its own access.

The [Namespace policy API](../authorization.md#manage-namespace-policy) accepts
the per-kind actions in the table above on `agent`, `agent_revision`,
`configuration`, `credential_source`, `preset`, `sandbox_policy`, and
`service_account`, except `create`.
It refuses, with `400 INVALID_REQUEST`, a Role with a combination no operation
checks, such as `credential_source:read_logs` or `configuration:deploy`, because it would
grant nothing, and a Role with any `create` Permission, which no exact-resource
binding can grant. On the exact Namespace in the request path, a Role can
grant `read` or `publish_plugins`.
It can bind an existing human Principal or a Namespace-local ServicePrincipal
to an existing exact resource, including the path Namespace itself. Exact
Namespace access does not grant access to child resources.
It cannot create Installation or Namespace-wide grants, including the collection
permission needed to create resources. Existing Namespace-wide and Group
bindings can still be listed or deleted. Groups and Restrictions cannot be
managed through this API.

Per-Agent policy editing configuration requires Installation and exact-Agent `administer`. See [policy authority](../sandbox-policies.md#authority-and-admission).
