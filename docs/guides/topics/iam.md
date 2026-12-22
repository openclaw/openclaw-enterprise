# IAM overview

Identity and access management (IAM) controls who can read, create, change, or
operate OpenClaw Enterprise resources. Signing in identifies a caller; it does
not grant access. OpenClaw Control Plane (OCC) checks each action against the
caller’s current permissions and the exact Installation, Namespace, or resource.
Without a matching grant, OCC denies the request. A matching Restriction also
overrides a grant.

## Choose an identity

- **People** sign in with an administrator-provisioned email and password. See
  [Authentication](../../reference/authentication.md) for sign-in and account
  provisioning, and [external sign-in](../../reference/authentication/external-sign-in.md)
  for Google or OIDC sign-in. Optional [OIDC enrollment](../../reference/authentication/team-enrollment.md)
  creates admitted accounts with configured initial access. Public signup is not supported.
- **Non-Agent automation** authenticates as an existing ServicePrincipal with a
  [service API key](../../reference/authentication/service-api-keys.md). Issuing
  a key does not give that identity new permissions.
- **Agents** have their own Namespace-scoped ServicePrincipal. That identity is
  separate from the user who creates or deploys the Agent. Agent-owned
  principals cannot use service API keys. See
  [Agent permissions](../../reference/authorization.md#principals).

[Service accounts](../../reference/service-accounts.md) are a separate feature:
Agents can use them for upstream credentials, such as a Backend-issued model
credential. A service account is not an IAM ServicePrincipal.

## Grant and check access

Permissions are assigned through Roles and AccessBindings. Installation
administrators create human accounts through the
[HTTP API](../../reference/authentication.md#account-provisioning) only, and
manage Namespace Roles and AccessBindings through the
[HTTP API or CLI](../../reference/authorization.md#manage-namespace-policy).
Apart from the Groups that the
[Installation configuration](#let-people-create-agents) declares, Groups and
Restrictions remain managed by the selected IAM authority. See
[Authorization](../../reference/authorization.md) for available actions, scope,
and how denials work.

If a request returns `401`, check the session or service key. A `403` means the
current identity, scope, grant, or a Restriction did not permit the operation.
Review the exact resource and action with whoever manages IAM. Access to a
Namespace does not give access to every resource in it.

## Add a person

New accounts join configured default Groups. As a human Installation administrator:

1. [Sign in](../../reference/authentication/service-api-keys.md#sign-in-as-a-human-administrator)
   so `OCC_SESSION_COOKIE_JAR` holds your session, and set `OCC_ORIGIN` to the
   console origin. Under `recovery-only` password sign-in, only the recovery
   account signs in this way.
2. Create the account from a private file with a generated password, and keep
   the returned `id` and `principalId`:

   ```bash
   umask 077
   printf '{"email":"%s","password":"%s"}' 'person@example.com' \
     "$(openssl rand -base64 24)" > account.json
   curl --fail-with-body --silent --show-error \
     --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
     -H 'Content-Type: application/json' --data-binary @account.json \
     "$OCC_URL/api/auth/accounts" > created.json
   USER_ID="$(jq -r .data.id created.json)"
   PRINCIPAL_ID="$(jq -r .data.principalId created.json)"
   ```

   If creation returns `503` with an unknown outcome, confirm whether the original
   request committed before sending another request or changing grants. See
   [account provisioning](../../reference/authentication.md#account-provisioning).

   No API lists accounts. With Google or OIDC sign-in enabled,
   `GET /api/auth/accounts/$USER_ID` returns `principalId` again; a signed-in
   person finds their `USER_ID` as `user.id` in `GET /api/auth/session`.

3. If the person signs in only through Google or OIDC (always, under
   `recovery-only`), explicitly attach their identity to `USER_ID`: see
   [Google](../deploy/google-sign-in.md#attach-and-detach) or
   [OIDC](../deploy/oidc-sign-in.md#attach-and-detach). Then delete
   `account.json`; never hand the password over.
4. Grant access in each Namespace the person needs. With `OCC_NAMESPACE` set,
   create a Role, then bind it to the Namespace for discovery and to each
   exact resource, such as an Agent:

   ```bash
   echo '{"name":"Read Namespace and Agent","permissions":[{"action":"read","resourceKind":"namespace"},{"action":"read","resourceKind":"agent"}]}' > role.json
   ROLE_ID="$(occ iam role create --file role.json -o json | jq -r .id)"
   for target in "namespace:$OCC_NAMESPACE" "agent:<agent-id>"; do
     jq -n --arg p "$PRINCIPAL_ID" --arg r "$ROLE_ID" \
       --arg k "${target%%:*}" --arg i "${target#*:}" \
       '{subjectKind:"identity",subjectId:$p,roleId:$r,resourceKind:$k,resourceId:$i}' > binding.json
     occ iam access-binding create --file binding.json
   done
   ```

   `occ` has no human sign-in: it uses the service key in `OCC_SERVICE_KEY_FILE`
   (see [service API keys](../../reference/authentication/service-api-keys.md#use-a-service-key)),
   so these grants run as, and are audited to, that key's ServicePrincipal. To
   record them under your own account, `POST` the same JSON to
   `$OCC_URL/namespaces/$OCC_NAMESPACE/iam/roles` and `.../iam/access-bindings`
   with your session cookie and `Origin: $OCC_ORIGIN`; read the Role ID from
   `.data.id`.

5. For a person who signs in with a password, give them the password from
   `account.json` through your own secure channel, then delete the file.

Manual account creation requires a password, so a manually created SSO-only
account keeps one that nobody uses. It is still a credential:

- Under `auth.passwordSignIn: all`, the default even with a provider enabled, it
  signs in. Switch to
  [`recovery-only`](../../reference/authentication/external-sign-in.md#recovery-only-password-sign-in)
  once everyone has an identity.
- Under `recovery-only` it is refused, but it works again if the setting returns
  to `all` or [deactivation](../deploy/auth-maintenance.md#deactivate-external-sign-in)
  restores password-only sign-in.
- No API resets or removes it, and detach refuses password methods with `409`.
  Of the account controls, only disabling stops it, and that also stops the
  person's SSO sign-in.
- You cannot delete a locally managed account. If an attach fails with `409`
  because another account already holds the subject, correct the subject and
  attach again. An account you abandon keeps its email, which creation will
  not reuse, so disable it. Account controls need Google or OIDC
  sign-in. On a password-only Installation they return `409`, so an abandoned
  account there cannot be disabled.

Add actions such as `update` or `deploy` to the Role for more access. See
[Authorization](../../reference/authorization.md) for actions and scope. The
Namespace policy API refuses Roles with `create` Permissions and bindings to
Roles with no permission for the target's kind. Use exact Namespace bindings for
access to existing resources. Use
[Installation-configured Roles and Group bindings](#let-people-create-agents)
for collection-level create permissions.

## Appoint an administrator

Pass the Installation administrator `roleId` in the account creation body (step
2 of [Add a person](#add-a-person)). The binding is scoped to the exact
Installation, while the bootstrap administrator's binding is unscoped. The
direct binding grants only `installation:administer` and `installation:read`.
An appointed account can have other grants through configured Groups.

- It can create accounts, read the Installation, Backends and the observability
  link, and
  [issue service keys](../../reference/authentication/service-api-keys.md#issuance)
  for principals whose grants it already holds.
- With only that binding, its Namespace list is empty. It cannot create or read Namespaces, create
  Credential Sources or Agents, start a device login, read the
  deployment inventory, or change Namespace IAM. Each refusal is a `403`
  audited as an authorization denial. For a refused create, review the required
  permission with whoever manages IAM.
- To let it manage IAM in one Namespace, the bootstrap administrator binds it
  there to a Role with `namespace:read`, as in step 4 of
  [Add a person](#add-a-person). Namespace IAM writes then work in that
  Namespace; Namespace creation stays refused.
- Like every account created through the API, it joins the configured
  [default Groups](#let-people-create-agents). With them, it can create Agents
  in `default`.

Appoint one only for account and service-key administration. The draft
[RFC in PR #889](https://github.com/openclaw/openclaw-enterprise/pull/889)
proposes a change to this behavior.

## Let people create Agents

Use the sample Roles, Group, and bindings to let people create and deploy
their own Agents in the shared `default` Namespace. The sample gives other
members no access to those resources. A separate binding can grant access
directly, through another Group, or through the same `default-user` Group.
A matching Restriction denies the action.
[Default users and configured Roles](../../reference/authorization/default-users.md)
defines each field and its limits.

1. Add the `iam` block from the
   [reference example](../../reference/authorization/default-users.md#installation-iam-configuration)
   to the
   [Installation startup configuration](../../reference/configuration.md#installation-startup-configuration)
   of both the API and the worker. Omit the `namespace_creator` binding unless
   members can also create and own Namespaces. OCC sets no limit on how many
   Namespaces or Agents a member creates.
2. Restart the API and the worker. At startup, OCC writes the Roles, the Group,
   and the bindings. A configuration error stops startup and names the field.
3. Follow [Add a person](#add-a-person) for each new account. Skip step 4 if the
   default Group grants all the access the person needs.
   The account joins `default-user` as it is created. Applying the configuration
   does not add existing accounts to the Group. An admitted
   [OIDC enrollment](../../reference/authentication/team-enrollment.md) login can
   add memberships selected by the enrollment policy, including default Groups
   when `groupIds` is omitted. Its `groupMappings` rules can also remove
   memberships in mapped Groups. There is no API, CLI, or console support to add
   members directly.

To withdraw the Group's create grant, remove its binding from the
configuration and restart the API and worker. Members with another effective
`agent:create` grant can still create Agents. To stop one person from signing
in, [disable their account](#remove-a-person).

To remove one person's Owner grant and keep the resource, an authorized
administrator can delete `binding_owner_<resource-id>` with
`occ iam access-binding delete` in that Namespace. Check the person's other
direct and Group grants. The Agent's own grants are separate. See
[Manage Namespace policy](../../reference/authorization.md#manage-namespace-policy)
for revocation and containment.

## Remove a person

For a **SCIM-managed account**, ask the directory operator to
[set the User's `active` field to `false`](../deploy/scim-users.md#user-provisioning-and-sign-in).
Local disable and enable requests return `409`. A successful sync alone does
not confirm deactivation. After pending updates finish, have the operator
[check the same SCIM ID](../deploy/scim-users.md#recover-from-a-lost-response)
with `GET /scim/v2/Users/{id}` and confirm `active: false`.

Verify that an earlier session no longer works. Deactivation ends sessions
and blocks sign-in but preserves memberships, grants and ownership.
Reactivation requires a fresh sign-in.

For a **locally managed account**, sign in as a human Installation
administrator who holds all the person's IAM grants. You need Google or OIDC
sign-in enabled. A password-only Installation returns `409`. You cannot disable
the recovery account.

Use the session in `OCC_SESSION_COOKIE_JAR` from step 1 of [Add a person](#add-a-person).
Set `USER_ID` to the account's `id` from creation. If you lack the ID, use
approved database access to run
`SELECT id FROM occ."user" WHERE email = 'person@example.com'`.
Read the account version, then disable the account.

```bash
VERSION="$(curl --fail-with-body --silent --show-error \
  --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
  "$OCC_URL/api/auth/accounts/$USER_ID" | jq -er .data.version)" &&
jq -n --argjson version "$VERSION" '{expectedVersion: $version}' |
  curl --fail-with-body --silent --show-error \
    --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$OCC_URL/api/auth/accounts/$USER_ID/disable"
```

On success, the POST returns `data.userId`. Repeat the GET without the `jq`
filter to verify `data.disabled: true` and read the new `data.version`. If the
response was lost, [resolve the outcome](../../reference/authentication/external-sign-in.md#session-and-recovery-controls)
before retrying. The GET shows only the current state.

Disabling ends every session and blocks password, Google and OIDC sign-in.
External sign-in tells the person the account is disabled. IAM grants remain.
To enable the account again, use the latest `data.version` as `expectedVersion`
in the body of `POST .../enable`.

**For either account type, revoke service keys separately.** Keys belong to
ServicePrincipals. OCE does not record whom a key was issued for, so find
the person's keys by the name given at issuance
(name them after the person, as in [CLI access](../cli.md#give-a-member-or-automation-cli-access)).
Issuance and revocation are audited with the key's ID and name; this query lists keys
issued with a name prefix and not yet revoked:

```sql
SELECT issued.occurred_at, issued.details ->> 'serviceKeyId' AS key_id,
       issued.details ->> 'serviceKeyName' AS name,
       issued.details ->> 'servicePrincipalId' AS service_principal_id
FROM occ.audit_events issued
WHERE issued.action = 'openclaw.auth.service-keys.create'
  AND issued.outcome = 'success'
  AND issued.details ->> 'serviceKeyName' LIKE 'nora-%'
  AND NOT EXISTS (
    SELECT 1 FROM occ.audit_events revoked
    WHERE revoked.action = 'openclaw.auth.service-keys.revoke'
      AND revoked.outcome = 'success'
      AND revoked.details ->> 'serviceKeyId' = issued.details ->> 'serviceKeyId')
ORDER BY issued.occurred_at;
```

Revoke each with `occ service-key revoke <key-id>` or
[the HTTP request](../../reference/authentication/service-api-keys.md#revoke-or-rotate-a-service-key).
Keys past their expiry are already refused. If a ServicePrincipal served only this
person, also delete its AccessBindings in each Namespace: find them with
`occ iam access-binding list` and remove each with `occ iam access-binding delete <id>`.
If the person uses an external identity provider, disable their access there too.

## Grant chat on one Agent

For a person, [share the Agent](../console/agent-sharing.md) with **Chat**.
This adds `agent:interact` for native and HTTP chat and the read permissions
for Console discovery. The person can read shared conversations and permitted
workspace files. Tools can act with the Agent's permissions.

For an HTTP client, bind just `agent:interact` to a non-Agent ServicePrincipal.
Export `OCC_NAMESPACE` with the Agent's Namespace ID. Use a
[CLI service key](../../reference/authentication/service-api-keys.md#use-a-service-key)
with Installation `administer` and `read` on the Namespace and Agent. Set
`SERVICE_PRINCIPAL_ID` to the client's ID and `AGENT_ID` to the target Agent.
In a private working directory, run the following commands.

```bash
set -euo pipefail
echo '{"name":"HTTP chat","permissions":[{"action":"interact","resourceKind":"agent"}]}' > role.json
ROLE_ID="$(occ iam role create --file role.json -o json | jq -er .id)"
jq -n --arg p "$SERVICE_PRINCIPAL_ID" --arg r "$ROLE_ID" --arg a "$AGENT_ID" \
  '{subjectKind:"identity",subjectId:$p,roleId:$r,resourceKind:"agent",resourceId:$a}' > binding.json
occ iam access-binding create --file binding.json
```

[Issue a key](../../reference/authentication/service-api-keys.md#issue-a-service-key)
for that principal and [send a turn](../agent-http-chat.md). The key carries
all current grants of the principal. Check for wider bindings before use.
A key cannot launch browser chat.

To remove chat from an existing Namespace Role that also grants `operate`,
[create a replacement](../../reference/authorization.md#manage-namespace-policy)
with the permissions you want to keep. Bind it to the same subject and target,
then remove the old binding. Review inherited grants and Restrictions as well.

## Let a person run an existing Agent

Exact Namespace bindings cannot grant collection-level `create`. For a person
who will run an existing Agent, have someone with the required create
permissions prepare the Agent, Configuration, and Credential Sources. To let the person
edit, deploy, stop, and inspect it, keep the Namespace `read` binding from
[Add a person](#add-a-person). Create one Role with the permissions below and
bind it to each target in the first column.

| Target                             | Permissions                                                  |
| ---------------------------------- | ------------------------------------------------------------ |
| The Agent                          | `read`, `update`, `deploy`, `operate`, `read_logs`, `delete` |
| Its Configuration                  | `read`, `update`                                             |
| Each Source it binds               | `read`, `operate`                                            |
| Each Preset the Configuration uses | `read`                                                       |

Include `read` for `agent_revision` in the same Role. With Native IAM, the
exact Agent binding then covers deployment status and
[version history](agent-revisions.md) for existing and future revisions.
Agent `read` alone does not grant revision access. To share only one revision,
omit `agent_revision` from this Role and bind a separate Role with
`agent_revision` `read` to that revision's ID.

`occ agent policy get AGENT_ID` and
`occ agent policy recommendations AGENT_ID --revision REVISION_ID` require
`read` on both the Agent and its SandboxPolicy. With Native IAM, the Role
bound to the exact Agent covers its policy if it includes `sandbox_policy` `read`.

If your version of the console skips the policy or its suggestions, use the
CLI commands above. When revoking access, check for separate bindings to the
policy ID (`sbp_` followed by the UUID part of the Agent ID). Removing the
Agent binding leaves those grants in place.

Omit `delete` if the person should not remove the Agent. Source reads return
metadata. Deploying needs `operate` on each bound Source even if the person
cannot update it.

Use the CLI or HTTP API as in [Add a person](#add-a-person) for these grants.
[Share Agent](../console/agent-sharing.md) offers chat or native administration.

These exact-resource grants do not let the person create Agents, Sources, or
Configurations. Separate configured Group or Owner bindings may grant create.
Codex device login on the Agent needs Agent `update` and `read`, plus
credential-source `create` in the Namespace, which exact-resource grants cannot
give. See
[Use a personal Codex login](../deploy/credential-lifecycle.md#use-a-personal-codex-login).
To enable chat, also [grant `agent:interact`](#grant-chat-on-one-agent).
`agent:operate` alone leaves chat disabled. Native administration requires
`administer` and includes browser chat. [Native access](../../reference/agent-native-admin.md#who-can-open-it)
supports password and OIDC sessions. A configured channel has its own rules.

<a id="let-an-agent-use-a-secret"></a>

## Let an Agent use a Source

The deployer and the Agent's ServicePrincipal each need `operate` on every
bound Credential Source. With managed transactional Native IAM, OCC can
[grant the Agent access at deployment](../../reference/authorization/default-users.md#grant-an-agent-its-credentials-at-deployment).
Otherwise, grant access in the selected IAM policy before deployment.

To create the binding, you need Installation `administer` and `read` on the
Namespace and the exact Source. Reuse a Role that grants only Source `operate`.
Set `AGENT_SP` to the Agent's ServicePrincipal ID.

```sh
ROLE_ID="$(occ iam role list -o json | jq -r 'map(select(.permissions == [{"action":"operate","resourceKind":"credential_source"}]))[0].id // empty')"
if [ -z "$ROLE_ID" ]; then
  echo '{"name":"Agent Source operate","permissions":[{"action":"operate","resourceKind":"credential_source"}]}' > role.json
  ROLE_ID="$(occ iam role create --file role.json -o json | jq -r .id)"
fi
jq -n --arg p "$AGENT_SP" --arg r "$ROLE_ID" --arg s '<source-id>' \
  '{subjectKind:"identity",subjectId:$p,roleId:$r,resourceKind:"credential_source",resourceId:$s}' > binding.json
occ iam access-binding create --file binding.json
```

Repeat the last two commands for each Source. Run `occ iam access-binding list`
and check the grants with `SUBJECT` equal to `$AGENT_SP`.
