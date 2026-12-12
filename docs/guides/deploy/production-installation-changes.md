# Apply other Installation changes

Use this procedure for Installation changes that an
[image upgrade](production-upgrade.md) does not apply.

**Guarded Strands Box on EKS.** The stock Box installer creates immutable
startup Secrets when binding or unbinding the tenant. The retirement checks
below still apply. **Do not run the in-place Secret patch or Helm commands on
this page.** Keep both admission guards and the writer fence in place. Use
[tenant recovery](strands-box-installation.md#6-retire-or-recover) to match the
Secret and release to the live tenant.

- To resume a bound release, verify the Secret UID, contents and recorded
  Driver selections. Follow the [staged upgrade](strands-box-installation.md#5-create-the-successor-and-upgrade-twice)
  to verify the API before starting the Worker.
- To abandon an API-only bind, keep the Worker stopped.

Keep the Credential Proxy ID and implementation while any affected Agent
revision exists, including stopped history. To remove or replace the selector,
use the original selection to stop and delete the affected Agents. Confirm
retirement of their bindings and copies at the original placement. Plan for
control-plane downtime. Stop the API and Worker processes that use the old
selector before starting any with the new one. Restore the recorded selection
if startup logs `CREDENTIAL_PROXY_SELECTION_CONFLICT`. The settings-only
preflight checks startup settings. The operator confirms retirement.
See [Credential Proxy selection](../../reference/drivers/selection.md#select-a-credential-proxy)
and the [OpenShell Backend limits](../../reference/backends.md#openshell-gateway).

If you remove only the OpenShell Proxy, the Sandbox still owns
[Workspace cleanup](../../reference/credential-sources/openshell.md#workspace-cleanup).
Keep the Sandbox, Gateway store and placement until you confirm Workspace removal.

An image upgrade accepts only [specific changes](production-upgrade.md#include-reviewed-settings),
including [equivalent Gateway conversion](gateway-routing-upgrade.md).
For example, new Gateway or Harness memory recommendations apply only if
you adopt them and deploy the affected Agents. Diff `deploy/examples/production/installation.yaml`
and `scripts/render-installation-profile.ts` between the deployed and candidate
source. If the deployed release predates the TypeScript renderer, compare its
`scripts/render-installation-profile.mjs` implementation with the candidate
TypeScript file. Decide which changes to adopt and apply them as a separate
change, not during an image upgrade. Run these commands from a checkout of the installed
controller's source commit, not the release checkout, and keep the image
references in `values.yaml` unchanged.

This procedure requires a mutable Installation Secret. Arrange exclusive access
with the release owner. Prevent other writes to the release, Secret and
protected files through verification or recovery.

Before backup, use Bash with tracing off. Set the reviewed context in the
apply block below. Run only its opening commands through the second `fi`
to verify the Helm store and deployed release. Stop before
`OCC_INSTALLATION_SECRET`.

In the same shell, use only the [baseline inputs](upgrade-baseline.md#set-the-inputs)
for `umask`, a fresh private `BASELINE` directory, `kube` and `helm_args`.
Use the same kubeconfig and reviewed context in both arrays. Run the
[release configuration comparison](upgrade-baseline.md#record-the-release-and-its-configuration)
from the installed checkout. It compares `/secure/occ/values.yaml` with live
Helm values, then `/secure/occ/installation.yaml` with the Secret and key
selected by those live values. Require exit 0 and two `Configurations match.`
messages. Stop and reconcile any failure, drift or incomplete comparison
with the release owner. Keep this baseline private and unchanged.

Run the backup block once for each reviewed change. Use Bash with GNU `dd`. If
`/secure/occ/installation.yaml.before` already exists, preserve it and reconcile
the previous change before continuing.

```bash
set -euo pipefail
(
  umask 077
  dd if=/secure/occ/installation.yaml of=/secure/occ/installation.yaml.before conv=excl
)
```

If backup creation fails, stop before editing or applying the change. A failed
copy can leave an incomplete backup. Before editing, verify that the backup
matches the original file byte for byte. Keep it protected and unchanged.

Edit `/secure/occ/installation.yaml` and review the diff. Set `OCC_CONTEXT` to
the reviewed Kubernetes context and run the entire apply block in Bash.
Coordinate with the release owner to avoid concurrent changes to the release.

The apply block unsets Helm connection overrides so Helm and kubectl use the
same kubeconfig. Leave `HELM_DRIVER` unset or set it to `secret`. The block
checks that Helm finds `oce` deployed in `openclaw-system` in the Secret store
before changing the Installation Secret or checksum. If either check fails,
stop and contact the release owner. The same checks apply when you undo a change.

```bash
set -euo pipefail
cd /secure/src/openclaw-enterprise-installed # checkout of the deployed source revision
OCC_CONTEXT='<reviewed-context>'
unset HELM_KUBEAPISERVER HELM_KUBECAFILE HELM_KUBETLS_SERVER_NAME \
  HELM_KUBEINSECURE_SKIP_TLS_VERIFY HELM_KUBETOKEN HELM_KUBEASUSER HELM_KUBEASGROUPS
if [[ "${HELM_DRIVER-secret}" != secret ]]; then
  printf '%s\n' 'Stop. Unset HELM_DRIVER or set it to secret.' >&2
  exit 1
fi
if ! helm status oce --kubeconfig /secure/occ/kubeconfig --kube-context "$OCC_CONTEXT" \
  --namespace openclaw-system --output json |
  jq -es 'length == 1 and (.[0] | .name == "oce" and
    .namespace == "openclaw-system" and .info.status == "deployed")' >/dev/null; then
  printf '%s\n' 'Stop. Could not confirm that oce is deployed in openclaw-system. Contact the release owner.' >&2
  exit 1
fi
OCC_INSTALLATION_SECRET="$(yq -er '.installation.secretName // "occ-installation-startup"' /secure/occ/values.yaml)"
OCC_INSTALLATION_KEY="$(yq -er '.installation.key // "installation.yaml"' /secure/occ/values.yaml)"
OCC_CHECKSUM="$(sha256sum /secure/occ/installation.yaml | cut -d ' ' -f 1)"
jq -n --arg key "$OCC_INSTALLATION_KEY" --rawfile document /secure/occ/installation.yaml \
  '{data: {($key): ($document | @base64)}}' |
  kubectl --kubeconfig /secure/occ/kubeconfig --context "$OCC_CONTEXT" \
    --namespace openclaw-system patch secret "$OCC_INSTALLATION_SECRET" \
    --type merge --patch-file /dev/stdin
OCC_CHECKSUM="$OCC_CHECKSUM" \
  yq -i '.controlPlane.installationChecksum = strenv(OCC_CHECKSUM)' /secure/occ/values.yaml
helm upgrade oce deploy/helm/openclaw-enterprise \
  --kubeconfig /secure/occ/kubeconfig --kube-context "$OCC_CONTEXT" \
  --namespace openclaw-system -f /secure/occ/values.yaml --wait --timeout 5m
```

The new checksum restarts the API and worker so they read the new Installation.
First, the `installation-check` container of the pre-upgrade initialization Job
loads the new Installation in the release's controller image, as API startup
does. It reads the Preset files, Driver packages and repository registry
that the Installation names.

If the Job rejects the configuration, the upgrade stops before migration.
Check the running Pods. Read the Job log to see what failed.
In a new shell, set `OCC_CONTEXT` to the same reviewed context first.

```bash
kubectl --kubeconfig /secure/occ/kubeconfig --context "$OCC_CONTEXT" \
  --namespace openclaw-system logs job/oce-initialization --container installation-check
```

If the check prints `installation-startup-ready`, the Job loaded the
configuration. The API can still fail later when it seeds a Preset in a
Namespace.

For a template error that names a field but omits the path, check that field
in each file listed in `presets.files`. When a file is missing, the log
includes its path.

```text
installation-check: API and worker startup would refuse the Installation (PRESET_FILE_INVALID): presets.files: Preset file /etc/openclaw/installation/team.json is unavailable.
```

A replacement API Pod can read the changed Secret before the upgrade completes.
The initialization check skips Kubernetes Compute preflight, database checks
and the ChatGPT admin-key file.

If any apply step fails or is interrupted, stop. Also stop if the latest release
is failed or pending, or if you cannot confirm it is deployed. Preserve the
original backup and leave the Installation Secret and checksum as they are.
Contact the release owner promptly to check Helm history and reconcile any
writes from the upgrade before undoing the change. Check the latest release
status even when the previous API and worker Pods are still running.

If the new API logs `startup-error` after a successful upgrade, confirm that
your change is the one to undo. Before replacing any local file, repeat the
Helm store and status checks and both comparisons above. Use the same target,
a fresh private baseline directory and the files you just applied, including
the updated checksum in `values.yaml`. Stop and reconcile any intervening
change or incomplete check. Only after all checks pass, copy
`/secure/occ/installation.yaml.before` back to `/secure/occ/installation.yaml`.
If the copy fails or the restored file differs from the backup, stop. The
local YAML may be incomplete. Preserve both files and reconcile with the
release owner before applying anything.
After verifying the copy, run the entire apply block with the same reviewed context.
The block repeats both checks before patching the Secret or writing the checksum.
If either repeated check fails, the local Installation YAML has already changed.
Stop and reconcile it with the Secret, values and release before retrying.
Do not repeat the backup or edit.

The patch replaces only the Installation key and keeps the Secret's
`openclaw.dev/installation-id` annotation. Do not re-create the Secret with
`kubectl apply`. If the last applied configuration carries that annotation,
the command deletes it and the next upgrade refuses the Secret. Settings that
shape Agent Pods, such as Gateway resources, apply only to Pods created
afterward. Deploy an Agent to apply them to it. The edited files are the
baseline for the next upgrade.
