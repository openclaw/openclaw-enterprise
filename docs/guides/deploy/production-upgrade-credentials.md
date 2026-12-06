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

Stop affected Agents and settle outstanding delivery on the installed release.
This includes protected Git tokens that the issuer still needs to retire.
[Upgrade preflight](../../flows/coordinated-production-upgrade.md#1-prepare-the-candidate)
checks for unsettled legacy Proxy work before shutdown. The migration checks again.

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

For the bundled Strands Box Sandbox with an existing managed Agent grant,
bundled Kubernetes Compute and OCC TokenService, you can name the same Proxy
during a [controller upgrade](production-upgrade.md). Keep the deployed
Installation file for recovery. Add this selection under `drivers` in
`--candidate-installation` only. The incumbent controller rejects it.

```yaml
credential_proxy:
  id: strands-box-sandbox
  implementation: strands-box
```

Keep the Namespace, Agent grant, Source, network settings and storage unchanged.
You can combine this selection with
[equivalent Gateway conversion](gateway-routing-upgrade.md). Make other Driver
changes separately. For separate Gateway and companion images, omit
`--runtime-image`.

Run `pnpm install --frozen-lockfile` in the reviewed candidate checkout before
planning this conversion. Keep those dependencies for resume. The commands
use the controller’s YAML decoder to check that the upgrade comparison preserves
the settings the controller will load. Quote ambiguous labels, including numeric
keys and values. If the deployed file is ambiguous, reconcile it with the
original controller before upgrading.

Before replacing or rolling back controller software,
[retire running managed revisions](../integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair).
Keep the original API, Worker, companion and grants available until Stop
succeeds, the active revision clears, and the Pods and managed copies are gone.
Check outstanding cleanup even for stopped Agents.

Review the plan and run preflight. Before shutdown, including on resume, both
candidate connections check the Installation identity and the recorded Proxy
ID and implementation on retained revisions with credential delivery. This
includes stopped history. Verify placement, authority and retirement separately.
If a check fails, preserve the evidence and reconcile history and database
access before proceeding. To return to the old controller, restore its implicit
settings and verify [database compatibility](production-upgrade-recovery.md).

Other implicit selections require separate planning. Before changing owners,
keep the original controller and settings together until the recorded owner
confirms retirement of bindings and copies at their original placement.
