# Default users and configured Roles

An Installation administrator can let people create Agents without other
grants. The Installation configuration declares ordinary Roles, Groups, and
Group bindings. Each account created through the accounts API joins the
locally managed default Groups. [OIDC enrollment](../authentication/team-enrollment.md)
also uses these Groups unless its policy supplies `groupIds`. A Group binding can let members create Agents,
Configurations, and credential sources in the shared `default`
Namespace, or create Namespaces. When `ownerRole` is set, OCC binds the creator
to that Role on the new resource. This page describes the `iam` configuration,
Owner bindings, and the grants that OCC writes on Plugin save or deployment. See
[Let people create Agents](../../guides/topics/iam.md#let-people-create-agents) for setup.
[Authorization](../authorization.md) defines the general policy model.

## Installation iam configuration

The optional `iam` block of the
[Installation startup configuration](../configuration.md#installation-startup-configuration)
has four fields:

| Field               | Value                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `roles`             | Roles, each an `id` and a nonempty `permissions` list of `resourceKind:action` strings, such as `agent:create`.                         |
| `defaultUserGroups` | Group names. New accounts join these Groups unless SCIM manages their membership.                                                       |
| `ownerRole`         | The ID of a configured Role. OCC binds each creator to it on what it creates.                                                           |
| `roleBindings`      | Entries of `group`, `role`, and `scope`. The scope is `installation`, or `{ namespace: <name> }` for each Namespace that has that name. |

Role IDs and local Group names are 1–63 lowercase letters, digits, `_`, or `-`. A
permission must be one that some operation checks, as the
[permissions cheat sheet](../cheatsheets/permissions.md) lists, and cannot be an
`installation` permission. A binding names a configured Role. Only Groups in
`defaultUserGroups` receive members through account creation in the accounts API.
OIDC enrollment can add members to other Installation Groups by exact Group ID.
Startup refuses a configuration that breaks the ID, permission, or Role rules
above. This example lets Default users create
Agents in `default` and Namespaces of their own, and own what they create:

```yaml
iam:
  roles:
    - id: agent_creator
      permissions:
        - agent:create
        - configuration:create
        - credential_source:create
        - namespace:read
        - preset:read
    - id: namespace_creator
      permissions: [namespace:create]
    - id: owner
      permissions:
        [
          agent:create,
          agent:read,
          agent:update,
          agent:delete,
          agent:deploy,
          agent:operate,
          agent:administer,
          agent:read_logs,
          agent:manage_policy,
          agent_revision:read,
          sandbox_policy:read,
          sandbox_policy:update,
          configuration:create,
          configuration:read,
          configuration:update,
          configuration:delete,
          preset:create,
          preset:read,
          preset:update,
          preset:delete,
          service_account:create,
          service_account:read,
          service_account:update,
          service_account:delete,
          credential_source:create,
          credential_source:read,
          credential_source:update,
          credential_source:delete,
          credential_source:operate,
          namespace:read,
          namespace:delete,
          agent:interact,
        ]
  defaultUserGroups: [default-user]
  ownerRole: owner
  roleBindings:
    - group: default-user
      role: agent_creator
      scope: { namespace: default }
    - group: default-user
      role: namespace_creator
      scope: installation
```

The sample Owner can use [HTTP chat](../agent-http-chat.md) through `agent:interact`.
Its `agent:administer` opens the [native admin UI](../agent-native-admin.md#who-can-open-it),
which also includes chat. For browser chat without native administration,
keep `agent:interact` and remove `agent:administer`. Grant `agent:operate`
separately for operations such as Stop. A custom Owner receives only the
permissions in its Role through the Owner binding.

Do not bind the Owner Role to a Group. A Namespace-wide binding grants every
member the Role's permissions throughout that Namespace, subject to Restrictions.

## How OCC applies the configuration

OCC rejects obsolete Namespace Secret permissions such as `secret:operate` at
startup. Removing stored policy rows does not edit your Installation file.
Remove those permissions from `iam.roles`. If a Role is now empty, remove
its bindings and the Role, and update `ownerRole` if it named that Role.
Grant only the [Source access](#grant-an-agent-its-credentials-at-deployment)
each caller needs. Save the configuration before retrying startup.

For a [Group created under the SCIM allowlist](../../guides/deploy/scim-group-allowlist.md#grant-a-role-to-an-approved-group),
set `group` to `{ scim: <original displayName> }`. The selector accepts up to
200 characters and matches the first name exactly after trimming. Only
`roleBindings` accepts this selector. The binding waits for first sync and
follows the same Group across renames. A new grant requires a live link to
the configured directory, a listed current name and a matching `externalId`
if pinned. Changing the list preserves existing grants. Removing the binding preserves the
Group and its membership.

When SCIM deletes the Group, its members lose the access it granted. OCE
keeps the Group ID reserved. Existing bindings remain until you remove
them. OIDC sign-in cannot enroll anyone into the deleted Group, even
when provisioning is off. [Verify access after removal](../../guides/deploy/scim-group-allowlist.md#verify-access-after-removal).

At startup, and right after Installation bootstrap, OCC writes the configuration
to IAM policy in one transaction:

| Configuration item   | IAM policy row                                            |
| -------------------- | --------------------------------------------------------- |
| Role `<id>`          | Installation Role `role_config_<id>`, named `<id>`.       |
| Local Group `<name>` | Installation Group `group_config_<name>`, named `<name>`. |
| Binding in a scope   | Group binding `binding_config_<digest>` with no resource. |

If the [chat upgrade](../../guides/deploy/one-off-upgrades.md#agent-chat-permissions)
converted configured Roles, the first startup checks all
configured Roles, Groups and bindings against the migrated policy. Preserve the
permission order and append `agent:interact` once to each Role with `agent:operate`.
Use the same reviewed file on the API and worker. A mismatch stops startup and
keeps the check pending. After a successful check you can change chat and
operations independently.

If SCIM adopted and renamed a local Group, keep its original name in
`iam`. That name identifies the Group. Startup preserves its current
directory display name.

OCC adds the rows that are missing and updates a Role's permissions when they
changed. It deletes each `binding_config_` binding that the configuration no
longer lists, then each configured Role or local Group that the configuration no
longer lists. If a binding that OCC did not configure, such as an Owner
binding, still uses a removed Role or Group, startup fails and lists up to
three binding IDs. Restore the Role or Group in the configuration and restart the
API and worker with the same `iam` value. Before retrying removal, verify any
replacement access and delete only the bindings you intend to revoke. Keep the
Role or Group in the configuration if a binding you need still uses it.

When OCC creates a Namespace, it writes the configured bindings whose scope names
that Namespace in the same transaction. Bootstrap creates `default`, so a binding
scoped to `default` exists once the configuration is applied. Deleting a
Namespace deletes its configured bindings with the rest of its policy.

Each change records an audit event with the Installation as actor and
`reason: "installation_configuration"`, or the creator as actor and
`reason: "namespace_create"`: `openclaw.iam.roles.create`, `.update`, or
`.delete`; `openclaw.iam.groups.create` or `.delete`; and
`openclaw.iam.access_bindings.create` or `.delete`.

Database constraints keep a `role_config_` Role at Installation scope without
`installation` permissions. Only configured Roles can change, and only
configured Groups and their memberships can be deleted. The
[Namespace policy API](../authorization.md#manage-namespace-policy) cannot bind
configured Roles because they are not Namespace Roles. It can delete a
configured binding in a Namespace; the next startup writes it again.
[Account provisioning](../authentication.md#account-provisioning) refuses a
configured Role as `roleId`.

## Group membership

`POST /api/auth/accounts` applies `defaultUserGroups` when it creates an account.
It skips Groups that [SCIM](../../guides/deploy/scim-users.md) manages, even
when provisioning is paused. The `openclaw.auth.accounts.create` audit event
lists the Groups the account joined in `groupIds`. It omits `groupIds` if the
account joined none.

With [OIDC enrollment](../authentication/team-enrollment.md#select-admission-and-initial-access)
configured, eligible accounts can join locally managed Groups at sign-in. If the enrollment policy omits `groupIds`, OCC uses
`defaultUserGroups`. An explicit `groupIds` list replaces those defaults for
enrollment, and `[]` disables only fixed assignments. OCC preserves all other memberships,
except those in [mapped Groups](../authentication/team-enrollment.md#map-claim-values-to-groups):
a configured `groupMappings` rule adds a membership at sign-in and removes it
when the claim no longer selects it.
OCC applies an initial Role binding only if enrollment creates the account.

Removing a Group binding and disabling an account have different results:

- **Remove the Group binding from the configuration.** Restart the API and
  worker to apply the change. Members keep their Owner bindings. What they can
  do depends on the configured Role, the resource, other grants, and matching
  Restrictions. With the sample Role, a member who knows an Agent's ID can
  still read their own Agent without Namespace read. Deployment also checks
  the Configuration and credential sources. A Namespace-wide Owner binding
  permits creation only for the kinds whose `create` permission the Role grants.
  Without Namespace read on `default`, members cannot list its resources.
- **Disable the account.** OCC refuses the account's sessions at the next
  request, so all of the person's API access stops. Their Owner bindings stay in
  IAM policy and apply again if the account is enabled.

Neither change deletes resources or stops running Agents. To remove one Owner
grant, delete its AccessBinding by ID. Other direct or Group grants can still
authorize the person. The Agent's ServicePrincipal keeps its own grants. To
remove one, delete the binding that grants it `operate` on that source. An
authorized Plugin save or deployment can grant access again. See
[Manage Namespace policy](../authorization.md#manage-namespace-policy) for
containment when the Agent has already received credentials.

## The default Namespace

Members of `default` share one Kubernetes namespace. Lists return only the
resources that the caller can read. In the sample, Owner bindings grant members
read access to the Agents, Configurations, and credential sources they
create. Additional direct or Group bindings, including bindings to
`default-user`, can grant read access to other resources. A matching Restriction
denies the read. The
[Kubernetes NetworkPolicies](../security.md) stop one Agent from reaching
another in the same namespace. The Namespace's ResourceQuota is shared; OCC has
no per-person limit.

A Namespace name stays reserved after the Namespace is deleted. If an
administrator deletes `default`, Default users can no longer create Agents
except in Namespaces they own.

## Creators own what they create

When `ownerRole` is set and a principal creates a Namespace, Agent,
Configuration, credential source, Preset, or ServiceAccount, OCC binds
that principal to the Owner Role in the same transaction. Guided provisioning
binds the person who requested it to the Agent and Configuration it creates. The
rule covers every creator, including administrators and ServiceAccounts:

- A Namespace gets a Namespace-wide binding. The configured Owner Role defines
  the permissions it grants. Creating the Namespace also requires permission
  to create its default Presets.
- Any other resource gets an exact binding. An Agent's Owner binding also
  covers its revisions and sandbox policy. The caller still needs the
  corresponding permissions to read revisions or deployment status.
- The binding ID is `binding_owner_<resource-id>`. The audit event is
  `openclaw.iam.access_bindings.create` with `reason: "creator"`.

Without `ownerRole`, OCC writes no Owner binding. Deleting a resource deletes its
exact bindings, including the Owner binding. The Namespace policy API can delete
an Owner binding by ID. It cannot transfer or recreate the binding. Use Namespace
Roles for access to individual resources. Verify the new user's access before
deleting the original binding. For a Namespace-wide binding, check the required
Namespace-wide permissions too. Removing an administrator binding leaves that
person's Owner bindings in place.

When a create or deploy writes an Owner binding or a deploy-time grant, OCC
holds the caller's session and the IAM configuration lock through commit.
If a sign-out, account disable, or policy change takes effect first and the
caller loses the required access, OCC refuses the request and writes nothing.

OCC writes no Owner binding when the selected IAM Driver has no
`createOwnerBinding` member. A Driver that has it but does not join the platform
transaction makes every create return `503` and write nothing.

## Grant an Agent its credentials at deployment

The Agent's ServicePrincipal needs `operate` on each Credential Source it uses. With transactional Native IAM, OCC can grant missing access
when you save a Plugin selection or deploy the Agent. Otherwise the selected IAM
policy must already allow access. The Agent permissions response reports
`deployGrantsSources` when deployment can add those grants. Check `deploy`
separately for the caller's permission. Deployment checks the following inputs.

- The Sources in the Configuration's `secretBindings`.
- The Source in the Agent's `harnessAuth`.
- The Source for the
  [Gateway channel proxy](../agents/network-proxy.md), if configured.
- Each entry in the Agent's `credentialSources`.
- The Source for the Agent's saved GitHub App repository access.
- Each Source selected at a Plugin connection, even when it has no entry in `credentialSources`.

When OCC can manage grants, it binds the ServicePrincipal to each exact
resource for which the caller has `operate` and the Agent lacks it. In `default`, the sample Owner bindings
grant members `operate` on the Sources they create.
Additional direct or Group bindings, including bindings to `default-user`, can
grant `operate` on other sources. A matching Restriction denies `operate`. OCC uses
the Role
`role_<namespace-id>_agent_credential_source_operate`, created on first use,
and the binding ID `binding_<agent-id>_<source-id>_operate`. Each created binding
records `openclaw.iam.access_bindings.create` with the source as resource and
`agentId` in details. A grant created when saving a Plugin selection records
`reason: "agent_plugin_selection"` and commits with the Agent save. A grant
created at deployment records `reason: "agent_deploy"` and commits with the
deployment. A refused save or deployment writes no grant.

To create a revision, the caller needs `operate` on each referenced Source even if the Agent already has access. Grant the caller the
missing permission or ask an authorized caller to deploy.
OCC does not remove these grants when the Agent stops using a source. Deleting
the Agent or the source removes them, as
[Manage Namespace policy](../authorization.md#manage-namespace-policy) describes.

## Create Agents in the console

A Default user cannot read the Installation, so the console's Create Agent
reads `GET /namespaces/:namespaceId/agent-capabilities` instead. The caller
needs `agent:create` in that Namespace. The answer holds the Installation
capabilities the form uses, including the supported TokenService provider
presets and `agentProvisioning` when available. Enrollment requires
`credential_source:create`. Saving or deploying with an existing Source
requires `credential_source:operate`.

Guided creation of a supported Dedicated Agent requires a ready Namespace,
Agent and Configuration `create`, and access to the selected Sources. Only an
Installation administrator can set `gatewayManagedMode` to `false`. OCC checks
that permission again for status, retry and worker execution. Only the requester
can read or retry the job.

The worker grants the Agent access to the planned Sources and audits new
grants as `agent_deploy` with the requester as actor. A disabled requester
or a missing permission stops the work with `PROVISIONING_REJECTED`. After
creation the requester needs Agent `read`, `operate` and `deploy` and
Configuration `read` and `update`. Check the Owner Role and other grants
before retrying. Access to resources already created depends on current permissions.

When the Installation enables browser
access, the response includes `nativeAdmin: true`. Deployment writes any
missing grants described above. See [Agent browser access](../agent-native-admin.md).

## Current limits

These parts of the Default users design are not implemented:

- Identity provider group mappings that an administrator changes at runtime,
  mappings for Google sign-in, and an API to add or remove Group members.
  OIDC provider configuration has
  [group mappings](../authentication/team-enrollment.md#map-claim-values-to-groups)
  that add and remove memberships at sign-in.
- Namespace-wide and Group bindings through the Namespace policy API.
- Shared team Namespaces.
- Removal of deploy-time grants when an Agent stops using a source.
- CLI support for Default users.

## Related

- [Namespace IAM policy flow](../../flows/namespace-iam-policy.md#6-default-users-owners-and-deploy-time-grants)
- [Namespaces](../namespaces.md)
- [Permissions cheat sheet](../cheatsheets/permissions.md)
