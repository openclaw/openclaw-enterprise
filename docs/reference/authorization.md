# Authorization

Identity and access management (IAM) determines who can read, create, change,
or operate OpenClaw Enterprise resources. Every operation is checked against
its exact action, resource, and [Namespace](namespaces.md). Requests without an
explicit matching grant are denied. This page defines the current authorization
contract; [authentication](authentication.md) defines how API clients establish
a session or verify a service key.

```text
Principal, ServicePrincipal, or Group
        │
        ▼
AccessBinding ──► Role ──► Permission
        │                     │
        └── exact scope ──────┘
                 │
                 ▼
       Matching Restriction?
           yes ──► deny
            no ──► allow
```

## Supported policy surface

Fresh native-IAM bootstrap provisions the human administrator and one
Installation-scoped non-Agent ServicePrincipal. Separate unfiltered bindings
grant both the same administrator Role.

| Resource kind                                | Actions                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `installation`                               | `administer`, `read`                                                                     |
| `namespace`                                  | `create`, `read`, `delete`, `publish_plugins`                                            |
| `configuration`, `preset`, `service_account` | `create`, `read`, `update`, `delete`                                                     |
| `credential_source`                          | `create`, `read`, `update`, `delete`, `operate`                                          |
| `agent`                                      | `create`, `read`, `update`, `delete`, `deploy`, `operate`, `administer`, `manage_policy` |
| `agent_revision`                             | `read`                                                                                   |
| `sandbox_policy`                             | `read`, `update`                                                                         |

These grants cover existing and future Namespaces in this Installation, subject
to exact authorization and matching Restrictions. They confer no Kubernetes or
provider authority. Rerunning bootstrap leaves stored grants unchanged. Upgrades
can extend an unchanged built-in administrator Role with credential source,
Preset, sandbox policy, and plugin publication permissions. Check the stored
Role after upgrading. These upgrades leave custom Roles unchanged. See
[Preset upgrade eligibility](presets.md#crud-and-permissions). Removing the original human account does not
remove the service identity. See
[bootstrap authentication](authentication.md#installation-and-account-ownership)
for credential delivery and lifecycle.

Administrators can provision additional local authentication accounts with a
binding to an existing Role, as defined in
[account provisioning](authentication.md#account-provisioning). Public signup
is disabled. Creating an account does not create a Role or implicitly grant
administrator rights.

Administrators manage immutable Namespace Roles and exact-resource identity
AccessBindings through the [Namespace policy APIs](#manage-namespace-policy),
which do not manage Groups, memberships, Restrictions, or broad grants. The
Installation configuration declares the
[Default users](authorization/default-users.md) Groups and bindings.

## Principals

A principal names the actor requesting access. The platform has exactly two
principal types:

- **Principal:** An explicitly provisioned human identity identified by its
  trusted issuer and immutable subject.
- **ServicePrincipal:** An automation identity scoped to the Installation or
  one Namespace. Each [Agent](agents.md) owns exactly one immutable,
  Namespace-scoped ServicePrincipal; ordinary service principals can represent
  non-Agent automation.

The controller authenticates a user session for the human Principal or a
[service API key](authentication/service-api-keys.md#service-api-keys) for an explicitly provisioned,
non-Agent ServicePrincipal. Service-key lookup supplies the verified
`servicePrincipalId` and its stored Namespace to the selected IAM Driver; it does
not reinterpret a human issuer/subject as an automation identity.
An Agent created or deployed by that Principal retains its own ServicePrincipal,
with the same role-granted platform capabilities as a human Principal, subject
to its Namespace scope, exact resource grants, and matching Restrictions.
Ordinary service keys are deliberately unavailable to Agent-owned principals.
When explicitly selected, the
[Kubernetes Compute Driver](drivers/kubernetes-compute.md) provisions an Agent-specific
ServiceAccount and can project a short-lived, audience-scoped ServiceAccount
token into that Agent's version Pods. The token is credential evidence for the
Agent's existing ServicePrincipal, not another platform principal.

That evidence comes from its issuing cluster and ServiceAccount; it is not a
portable OCE Agent identity, so a Gateway and dedicated Harness in different
cluster trust domains cannot share one cluster's ServiceAccount identity. OCC
token verification, identity exchange, and ServicePrincipal workload
authentication through the controller API remain deferred: a future path must
verify each environment's local evidence, exchange it for a short-lived
credential scoped to the existing Agent ServicePrincipal and version, and authenticate the Gateway and Harness
independently. Until OCC has that verifier, exchange, authorization, and a
runtime client, the projected token does not authenticate an Agent request.

An unknown identity is denied. Email addresses, display names, caller-supplied
identity headers, or membership in another Namespace do not grant access.

## Permissions and Roles

A Permission pairs an `action` with a `resourceKind`; a Role groups these
Permissions. The kind selects a category such as `agent`, not an individual
Agent ID. The [permissions cheat sheet](cheatsheets/permissions.md) lists the
supported action/kind pairs and operations requiring additional grants.
`read_logs` delegates Agent log access without `administer` and is not granted
by fresh bootstrap.

An OCC-owned [service account](service-accounts.md) is not an IAM principal,
and IAM never accesses its credentials. Creation requires `create` in its exact
Namespace and other operations their exact-account permission; its reference
defines the account `read` that associated Agent operations need.

The [generated API reference](api.md) documents session and service-key
authentication and each operation's exact permissions, taken from the
`x-openclaw-permissions` array (`action`, `resourceKind`, scope) beside each
operation description in the
[generated OpenAPI contract](../../packages/contracts/openapi/occ-api.openapi.json).
Collection scopes distinguish access to the requested parent from the
permission checked for each returned resource.

The following TypeScript interfaces summarize the
[internal models](../../packages/contracts/src/index.ts). Fields without `?`
are required; `?` marks optional model fields, not permission to omit them from
creation requests.

```ts
import type { PermissionAction, ResourceKind } from "@openclaw-enterprise/contracts";

interface Permission {
  action: PermissionAction;
  resourceKind: ResourceKind;
}

interface Role {
  id: string;
  namespaceId?: string;
  name?: string;
  permissions: readonly Permission[];
}
```

`id` identifies the stored Role; `name` is an optional display label, not an
authority. `namespaceId` limits its Permissions to one Namespace; omission means
Installation scope. The Role grants nothing until an AccessBinding assigns it.

## Access bindings and Groups

An AccessBinding attaches a Role to one identity or Group:

```ts
interface AccessBinding {
  id: string;
  namespaceId?: string;
  subjectKind: "identity" | "group";
  subjectId: string;
  roleId: string;
  resourceKind?: ResourceKind;
  resourceId?: string;
}
```

`id` identifies the binding. `subjectKind` selects whether `subjectId` names a
Principal/ServicePrincipal (`identity`) or a Group; `roleId` selects the Role.
`namespaceId` bounds the grant's Namespace. `resourceKind` and `resourceId`
select an exact target and must appear together or both be absent. For an exact
target, only Role Permissions matching that target kind apply.

With neither target field, a Namespace-scoped binding grants the Role's actions
across matching resource kinds in that Namespace, including future resources.
Omitting both the Namespace and target filters permits Installation-wide grants.
An exact `namespace` target instead grants only Namespace actions; Namespace
`read` never grants access to children or permission to create them.

The [Namespace read schemas](../../packages/contracts/src/api/resources.ts)
require `id` and `namespaceId`, retain optional Role `name`, and can return Group
or untargeted bindings. The API creation forms are narrower, as described below.

Groups collect human Principals so one binding can grant the same Role to
multiple members; ServicePrincipals receive direct AccessBindings rather than
Group membership. Membership is direct and must remain inside the Group's scope;
a Namespace-scoped Group cannot grant access in another Namespace.

## Manage Namespace policy

Namespace policy writes require an IAM Driver that declares
`namespacePolicyTransaction: "platform-unit-of-work"`. Otherwise OCC rejects the
write before calling the Driver, so a later denial cannot leave an external grant.

Human-session policy mutations retain the assigning session through the transaction.
Completed revocation prevents a pending write. PostgreSQL validates session expiry
during COMMIT and rolls back policy if the session expired. State discards the staged success event.
A protected write may finish before logout completes.
See the [Namespace IAM flow](../flows/namespace-iam-policy.md) for the implementation.

Use `/namespaces/:namespaceId/iam/roles`,
`/namespaces/:namespaceId/iam/access-bindings`, and
`/namespaces/:namespaceId/iam/service-principals`. Collection `GET` lists policy in
that Namespace (`200`) and `POST` creates a server-identified resource (`201`).
Item `GET` reads one (`200`); item `DELETE` removes only that Role or AccessBinding
(`204`). Missing resources return `404`. A ServicePrincipal created here is a
non-Agent identity fixed to the Namespace with no grant; bind it like any
subject and issue its [service key](authentication/service-api-keys.md). The API
cannot delete one yet: revoke its keys and AccessBindings to remove its access.
Deleting the Namespace does not revoke them, so revoke its keys first.
Lists exclude Installation bootstrap policy but include existing broad and
Group bindings in the Namespace, which deletion can revoke by exact ID. The
narrower subject and target requirements below apply to creation.

The targetless form binds an existing non-Agent ServicePrincipal in this
Namespace to a Role declared in the Installation's `iam.roles` configuration.
It does not create identities or keys, or bind human or Agent identities.

Every operation requires Installation `administer` and exact Namespace `read`,
checked by the selected IAM Driver against applicable Restrictions. Exact-target
binding creation requires target `read`. A binding to a deleted Agent skips
target `read` and accepts only Agent audit permissions.

`create` is checked on the Namespace collection. Namespace Roles and exact-
target bindings cannot grant it. The targetless form grants configured `create`
actions to its non-Agent ServicePrincipal for matching resource kinds in this
Namespace. Exact-target creation rejects a Role without a Permission for its
target kind at `/roleId`. Without transactional Driver support, OCC returns `503 DEPENDENCY_UNAVAILABLE`.

The [HTTP schemas](../../packages/contracts/src/api/common.ts) require both
target fields or neither. OCC assigns the binding ID and uses the path Namespace.

```ts
import type { ManagedIAMResourceKind, PermissionAction } from "@openclaw-enterprise/contracts";

interface CreateRoleRequest {
  name?: string;
  permissions: {
    action: PermissionAction;
    resourceKind: ManagedIAMResourceKind;
  }[];
}

interface CreateAccessBindingRequest {
  subjectKind: "identity";
  subjectId: string;
  roleId: string;
  resourceKind?: ManagedIAMResourceKind;
  resourceId?: string;
}
```

Namespace Roles require 1–64 unique supported permissions and reject `create`.

To let an Agent use one model Source, POST this Role body to
`/namespaces/:namespaceId/iam/roles`:

```json
{
  "name": "Use a model Source",
  "permissions": [{ "action": "operate", "resourceKind": "credential_source" }]
}
```

Then POST this AccessBinding body to
`/namespaces/:namespaceId/iam/access-bindings` in the same Namespace, replacing
placeholders with the returned Role's `id`, the Agent's immutable
`servicePrincipalId`, and the Source ID:

```json
{
  "subjectKind": "identity",
  "subjectId": "<agent-service-principal-id>",
  "roleId": "<role-id>",
  "resourceKind": "credential_source",
  "resourceId": "<source-id>"
}
```

The Role permits Source use. The binding limits that permission to one Source.
With managed transactional Native IAM, OCC can
[grant access at deployment](authorization/default-users.md#grant-an-agent-its-credentials-at-deployment).
Otherwise the selected IAM policy must already allow the Agent to use that Source.
For the CLI procedure, see [Let an Agent use a Source](../guides/topics/iam.md#let-an-agent-use-a-source).

To grant a Namespace ServicePrincipal `configuration:create` through an
Installation-configured Role, send the following AccessBinding body:

```json
{
  "subjectKind": "identity",
  "subjectId": "<namespace-service-principal-id>",
  "roleId": "role_config_configuration_creator"
}
```

For an exact target, the subject must be an existing human Principal or a ServicePrincipal in the
path Namespace, by its ID: an email address is refused with a message that says
to use the person's `principalId`. A human does not need a separate Namespace
ServicePrincipal.
The Role and target must exist in the path Namespace. Namespace Roles can grant
`read` or `publish_plugins` on that Namespace's exact `resourceId`.
An exact Agent binding also covers that Agent's revisions and sandbox policy. A
ServiceAccount resource is not an IAM identity. Caller IDs, scope, wildcard
targets, Groups, and unknown permissions are rejected. An invalid Permission,
or a subject, Role or target that is not usable in the path Namespace (including an Agent being
deleted), returns `400 INVALID_REQUEST` with the offending field as the detail
path. Later requests on other replicas see committed Native IAM policy without a
restart. PostgreSQL queues [audit delivery](../flows/audit-ledger.md) after confirming the commit.

For human discovery, grant exact Namespace `read` and separately grant the
required actions on each exact Agent. Human enrollment and grants are separate.

Roles and bindings cannot be updated. Create replacements and explicitly
remove old bindings. A referenced Role cannot be deleted (`409`), and deleting
one binding preserves equivalent and unrelated bindings. Deleting a
Configuration, Preset, Credential Source, or ServiceAccount removes the
bindings that target it in the same transaction, and its delete audit event lists
them (`removedAccessBindings`). Agent deletion completes asynchronously and then
removes the bindings that target the Agent or its AgentRevisions or name its
ServicePrincipal as subject; its accepted delete event lists all of them in
`accessBindingsRemovedOnCompletion`. A deleting Agent admits no new binding of
those kinds. Completion also removes the deny Restrictions on the Agent or its
AgentRevisions, at Installation or Namespace scope; the same event lists them in
`restrictionsRemovedOnCompletion`. Each of these three audit lists appears only
when it is nonempty.
Namespace teardown removes the Namespace's bindings and Roles with the tombstone
and records them in the lifecycle event. After an unknown
creation outcome, list and inspect policy before retrying; equivalent bindings
may coexist. Names are labels: inspect permissions before reusing a Role.

Deleting a binding does not establish effective denial: other bindings and
Restrictions still apply. Revocation blocks later admission but cannot retract
already delivered bytes. Stop the Agent and revoke upstream credentials when
immediate containment is necessary; IAM changes do neither automatically.

## Restrictions

A Restriction narrows permissions that would otherwise be granted. It can deny
an exact action for a resource kind, a Namespace, or an exact resource:

```json
{
  "id": "restriction-support-deploy",
  "namespaceId": "ns_45b6dbdb-2fc2-4c2c-9cc4-a94cf26cc6c2",
  "action": "deploy",
  "resourceKind": "agent",
  "effect": "deny"
}
```

A matching Restriction overrides direct identity grants and Group grants. A
Restriction never grants access, expands scope, or selects a different
authorization provider.

## Authorization decisions

For each protected operation, the controller:

1. Verifies the user session or service key and resolves its existing
   Principal or non-Agent ServicePrincipal through the selected IAM Driver.
2. Uses the server-configured IAM Driver for the requested resource.
3. Loads current policy, including principal bindings and direct Group memberships.
4. Requires a Role Permission matching the exact action and resource kind.
5. Verifies the exact Installation, Namespace, or resource scope.
6. Rejects matching Restrictions equally for human and service principals.
7. Records attributable authorization evidence without exposing credentials.

Lists are also authorized per resource. Permission to deploy an Agent does not
automatically grant permission to read it, and permission to read one Agent
does not expose every Agent in the Namespace. First deployment additionally
checks Agent `read` and `operate` if Compute must generate missing transport
credentials.

[Agent runtime reads](../guides/topics/agent-logs.md#who-can-see-what) use two
tiers on the exact Agent and version: Pod status and Events need Agent
`operate` and `read` plus Agent revision `read`; container log text needs Agent
`read_logs` or `administer` and Agent `read`, which cover every version of that
Agent, including later deployments. A matching
`read_logs` Restriction denies log text even to a holder of `administer`.
OCC checks access on each follow poll. Removing a binding blocks the next poll
only if the caller loses the required access.

The selected IAM Driver loads current authoritative policy for each identity
lookup and decision, so account and permission changes reach every controller
instance without restarting or replacing the Driver.

An unavailable IAM Driver, invalid policy, missing grant, mismatched scope, or
ambiguous identity fails closed.

## Denials and failures

- `401`: The session cookie or service key is missing, invalid, expired, or revoked.
- `403`: The principal lacks an exact grant, belongs to another Namespace, or
  matches a deny Restriction. The message names the grant; see
  [denial messages](cheatsheets/permissions.md#denial-messages).
- `404`: The resource does not exist under its exact parent, and your grants
  cover its ID. Others get the same `403` as for a resource they cannot read.
- `503 DEPENDENCY_UNAVAILABLE`: The selected IAM or audit dependency is
  unavailable; no fallback authorization provider is used.
- A resource is absent from a list: your identity may lack `read` on that
  specific resource.
- `400` creating a Role or binding: the detail path names the invalid field.
- `409` deleting a Role: the Role is referenced by AccessBindings; remove them
  explicitly first.

## Evidence and related references

The current policy implementation is
[the IAM package](../../packages/iam/src/index.ts).

For a working authenticated request, see the
[quickstart](../guides/quickstart.md#read-the-installation-with-the-bootstrap-service-key).

- [IAM overview](../guides/topics/iam.md)
- [Authorization tests](../testing/local.md#authentication-and-authorization-coverage)
- [Controller configuration](settings.md)
- [Platform architecture](../design.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-10-06 15:40: Agent-targeting bindings are removed on deletion completion; the audit lists appear only when nonempty. (dogfood-r37)

- 2026-10-03 16:45: The Agent delete event lists the Restrictions its completion removes. (deletion-audit-restrictions)

- 2026-09-19 20:53: Document Namespace Role and exact identity AccessBinding management. (codex/01a0bce5-9f29-7110-85fd-6b140674d362 - 06c23b9cf60915ba58baa38b23cf304562e674a1)

- 2026-08-31 17:43: Document fresh human/service administrator bootstrap, private key delivery, and operator recovery. (codex/01a05a69-3fbe-7441-9e6d-20394758cf94 - 0797098646028ac00cb26cd4afcbc9b2cf8bcb24)

- [2026-08-28 17:54]: Reorganize as a current feature reference; move procedural setup to the shared guides. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 4270aa29b7015562049f46c6027962fd85b584a9)
