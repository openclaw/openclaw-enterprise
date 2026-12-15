# Upgrade retired credential delivery

Before stopping Agents for an upgrade from Credential Gateway, Credential
Refresh, or the legacy Credential Proxy, inventory each affected Namespace,
Source type and ID, Agent binding, active revision, retained Agent revisions with
Repository credentials, and pending operation. Omit credential values. A retained standalone v8 Agent
revision blocks migration if it has Repository credentials without Source-backed
authorization, even after Stop. Legacy Gateway OAuth client-credentials tool
Sources are dropped and have no TokenService
successor. Obtain an approved disposition for retained revisions and a replacement
workflow for those tools before starting the cutover. Keep the inventory for
the OpenShell operator. Existing OAuth grant or confidential Client custody
also requires an approved transfer or confirmed reset; Stop does not resolve it.

[Upgrade preflight](../../flows/coordinated-production-upgrade.md#1-prepare-the-candidate)
blocks cleanup with `MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING` if work
remains or a saved repository policy cannot be reset.
Check the upgrade message or `preflight-migration.log`. Each
`Legacy Proxy cleanup` line identifies an Agent whose retired settings the
upgrade will remove automatically. Only `Legacy Proxy blocker` lines require
action before cleanup. Each lists the Namespace ID, Agent ID and action.
A dash means the ID is unavailable. Use your inventory if the report lacks IDs.
Stop affected Agents and settle pending work on the installed controller.
If protected Git tokens remain after Stop, ask the credential
owner to retire them with the original Driver registration and issuer.
If either is unavailable, preserve the database and defer the upgrade.
Do not edit database rows to bypass this check.

If preflight reports `Clear saved repository selections`, record the required
access, clear the repositories in the Agent draft and save it before retrying.
For an Agent with a `protected` revision, the upgrade automatically withdraws
and resets any separately saved `repositoryNetworkPolicy`, including an empty
list. The Agent must be stopped with no selected revision, saved repository
selections or pending work. Wait for any requested Stop to succeed.

Cleanup preserves ordinary network additions and evidence of applied rules.
It neither changes live policy nor grants access. After upgrade, reselect
approved access in the draft and deploy a new version.

The upgrade removes settings from retired `protected` revisions and preserves
[revision history and permissions](../../reference/agents.md#unreadable-saved-settings).
This cleanup leaves drafts and current v2 and v8 revisions unchanged.

If OpenShell registered both the legacy Proxy and TokenService, stop all Agents
on that registration, including those that used only TokenService. Removing
the legacy settings changes the registration. Keep the Sandbox Driver ID and
implementation for cleanup, then deploy new revisions after the upgrade.

Complete, cancel, or let pending Codex device logins expire. Revoke older
ServiceAccount-issued PATs through their original release before migration.

Remove `credential_gateway` and `credential_refresh` from the Installation and
OpenShell Backend configuration. Remove the retired protected sender
configuration under `drivers.credential_proxy`. The image upgrade helper rejects these Driver
changes. Review and rehearse a coordinated upgrade with the target chart,
controller, and Installation settings. Use the [Installation-change guide](production-installation-changes.md)
for Secret and checksum handling only; do not apply its old-controller upgrade
unchanged. Follow the [controller upgrade safeguards](production-upgrade.md#upgrade-the-control-plane).
Select TokenService, Sandbox, and a
[compatible Credential Proxy implementation](../../reference/drivers/selection.md#select-a-credential-proxy),
such as OpenShell or Strands Box.
Model provider endpoints need no entry in
[`sandboxNetworkPolicyCeiling`](../../reference/sandbox-policies.md): the preset or
Template approves them, and every process in the Sandbox can use them, so no Agent
grant is needed either (see [native model requests](../../reference/credential-sources/managed-static.md#native-model-requests)).
The upgrade removes Gateway and settled legacy Proxy Source records and their
draft assignments. It transfers no credentials and leaves external Providers in place.
Keep the OpenShell gateway service and unrelated credential material. After
upgrade, enroll replacement Sources, grant Agent access, deploy, and verify a
model turn and each required allowed and denied Git operation. Issue fresh ServiceAccount PATs as needed.
Remove only the old Providers and profiles identified by the inventory and
verified ownership. A controller rollback does not restore their state or
authority. Restore a database only with a matching schema and release under an
explicit recovery decision.

Before you roll the controller back to a release that does not render credential
routes for every process (`binary: "/**"`), stop the OpenShell Agents deployed
after the upgrade, and redeploy them once the rollback completes. An older
controller refuses to deliver credentials to such a revision or withdraw them from it.

## Installations with implicit Credential Proxy delivery

The controller requires an explicit Credential Proxy for staged delivery. It
rejects startup if the selected Drivers require a Proxy and
`drivers.credential_proxy` is absent. On new Installations, follow the
[Credential Proxy selection reference](../../reference/drivers/selection.md#select-a-credential-proxy)
to configure staged delivery.

The incumbent controller rejects the explicit selector at startup. The
production upgrade commands also reject adding it to an existing implicit
configuration. Keep the incumbent controller and settings together while the
original owner has bindings or copies to retire. The original owner must
confirm their retirement at the original placement before any owner change.
