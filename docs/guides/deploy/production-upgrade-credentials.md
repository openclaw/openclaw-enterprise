# Upgrade retired credential delivery

Before stopping Agents for an upgrade from Credential Gateway, Credential
Refresh, or the legacy Credential Proxy, inventory each affected Namespace,
Source type and ID, Agent binding, active revision, retained Agent revisions with
Repository credentials, and pending operation. Omit credential values. A retained standalone v8 Agent
revision blocks migration if it has Repository credentials without Source-backed
authorization, even after Stop. Legacy Gateway OAuth client-credentials tool
Sources are dropped and have no CredentialService
successor. Obtain an approved disposition for retained revisions and a replacement
workflow for those tools before starting the cutover. Keep the inventory for
the OpenShell operator. Existing OAuth grant or confidential Client custody
also requires an approved transfer or confirmed reset; Stop does not resolve it.

Stop affected Agents and settle outstanding delivery on the installed release.
This includes protected Git tokens that the issuer still needs to retire.
[Upgrade preflight](../../flows/coordinated-production-upgrade.md#1-prepare-the-candidate)
checks for unsettled legacy Proxy work before shutdown. The migration checks again.

If OpenShell registered both the legacy Proxy and CredentialService, stop all Agents
on that registration, including those that used only CredentialService. Removing
the legacy settings changes the registration. Keep the Sandbox Driver ID and
implementation for cleanup, then deploy new revisions after the upgrade.

Complete, cancel, or let pending Codex device logins expire. Revoke older
ServiceAccount-issued PATs through their original release before migration.

Remove `credential_gateway` and `credential_refresh` from the Installation and
OpenShell Backend configuration. Remove the retired `drivers.credential_proxy`
setting from the Installation. The image upgrade helper rejects these Driver
changes. Review and rehearse a coordinated upgrade with the target chart,
controller, and Installation settings. Use the [Installation-change guide](production-installation-changes.md)
for Secret and checksum handling only; do not apply its old-controller upgrade
unchanged. Follow the [controller upgrade safeguards](production-upgrade.md#upgrade-the-control-plane).
Select [CredentialService and a Sandbox that provides Credential Proxy](../../reference/drivers/selection.md#supported-selections),
such as OpenShell or Strands Box. OCC registers the paired proxy automatically.
Include the required model provider endpoints (such as `api.openai.com:443`) for each
exact Harness binary (for example, the architecture-specific Codex binary or
`/usr/local/bin/node` for OpenClaw) in [`sandboxNetworkPolicyCeiling`](../../reference/sandbox-policies.md);
otherwise Agent deployments using CredentialService and the native Credential Proxy fail
with `409`. For Codex, automatic first-deploy admission requires exactly one
ceiling-qualified Codex executable for the preset requests; if a mixed-architecture
ceiling permits both stock Codex binaries, save an exact Agent grant for the
executable on the selected runtime (see [native model requests](../../reference/credential-sources/managed-static.md#native-model-requests)).
The upgrade removes Gateway and settled legacy Proxy Source records and their
draft assignments. It transfers no credentials and leaves external Providers in place.
Keep the OpenShell gateway service and unrelated credential material. After
upgrade, enroll replacement Sources, grant Agent access, deploy, and verify a
model turn and each required allowed and denied Git operation. Issue fresh ServiceAccount PATs as needed.
Remove only the old Providers and profiles identified by the inventory and
verified ownership. A controller rollback does not restore their state or
authority. Restore a database only with a matching schema and release under an
explicit recovery decision.
