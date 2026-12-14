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
change, not during an image upgrade.

## Check the live release

Use the installed controller's source commit. Preserve all chart-managed
image references. Use the same kubeconfig, context, namespace and release
throughout. Save values, manifests and hook output in an owner-only directory.

1. Run `helm history oce` with the connection flags from the upgrade command
   below. Record the revision number of the deployed release. Stop if you
   cannot identify it or if a newer attempt exists. Reconcile any failed or
   pending upgrade before continuing.
2. Use that number for `N` in `helm get values oce --revision N --output yaml`,
   `helm get manifest oce --revision N` and `helm get hooks oce --revision N`.
   Save the results separately from your local files. Without the revision,
   Helm can return a newer attempt.
3. Compare the saved image references with the corresponding live resources.
   Check every container and init container in the API and Worker Deployment
   templates and any optional components. A dry run can miss live changes
   that Helm would undo.

## Check the proposed images

Before patching the Secret or submitting the upgrade, render the installed
chart with `helm template oce deploy/helm/openclaw-enterprise --is-upgrade`.
Use the upgrade's namespace and exact candidate values file with `-f`.
Even if the live and saved images agree, an older local file can change them.

Compare every rendered image reference with the deployed manifest and
hooks. For resources that remain installed, also compare the live images.
Include the API, Worker and any enabled components, such as the Collector
DaemonSet and an explicit Envoy image in the EnvoyProxy. For the initialization
Job, compare the check, migration and bootstrap images with the saved hook
even if Kubernetes already removed the Job.

Stop on any image difference or missing evidence. Recheck the release
revision and live images before applying. Afterward, verify the live images
and rollout status.

## Apply the Installation change

Run the setup once for each reviewed change. If
`/secure/occ/installation.yaml.before` already exists, preserve it and reconcile
the previous change before continuing. During recovery, use that original backup;
do not repeat the backup command after editing `installation.yaml`.

```bash
set -euo pipefail
cd /secure/src/openclaw-enterprise-installed # checkout of the deployed source revision
cp /secure/occ/installation.yaml /secure/occ/installation.yaml.before
# Edit /secure/occ/installation.yaml and review the diff, then:
OCC_INSTALLATION_SECRET="$(yq -er '.installation.secretName // "occ-installation-startup"' /secure/occ/values.yaml)"
OCC_INSTALLATION_KEY="$(yq -er '.installation.key // "installation.yaml"' /secure/occ/values.yaml)"
OCC_CHECKSUM="$(sha256sum /secure/occ/installation.yaml | cut -d ' ' -f 1)"
OCC_CHECKSUM="$OCC_CHECKSUM" \
  yq -i '.controlPlane.installationChecksum = strenv(OCC_CHECKSUM)' /secure/occ/values.yaml
```

[Check the proposed images](#check-the-proposed-images) with
`/secure/occ/values.yaml`. If they match, continue in the same shell.

```bash
jq -n --arg key "$OCC_INSTALLATION_KEY" --rawfile document /secure/occ/installation.yaml \
  '{data: {($key): ($document | @base64)}}' |
  kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
    --namespace openclaw-system patch secret "$OCC_INSTALLATION_SECRET" \
    --type merge --patch-file /dev/stdin
helm upgrade oce deploy/helm/openclaw-enterprise \
  --kubeconfig /secure/occ/kubeconfig --kube-context '<reviewed-context>' \
  --namespace openclaw-system -f /secure/occ/values.yaml --wait --timeout 5m
```

The new checksum restarts the API and worker so they read the new Installation.
First, the `installation-check` container of the pre-upgrade initialization Job
loads the new Installation in the release's controller image, as API startup
does. It reads the Preset files, Driver packages and repository registry
that the Installation names.

If the Job rejects the configuration, the upgrade stops before migration and
the old API and worker keep serving. Read the Job log to see what failed.

```bash
kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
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

Undo a refused change right away, since a restarted API Pod reads the Secret.
The check skips Kubernetes Compute preflight, database checks and the ChatGPT
admin-key file; if the new API logs `startup-error`, undo the change too.

The patch replaces only the Installation key and keeps the Secret's
`openclaw.dev/installation-id` annotation. Do not re-create the Secret with
`kubectl apply`: if its last applied configuration carries that annotation,
apply deletes it and the next upgrade refuses the Secret. Settings that
shape Agent Pods, such as Gateway resources, apply only to Pods created
afterward; deploy an Agent to apply them to it. To undo, restore the `.before`
file and recompute its checksum. Update the values, check the images, then
repeat the Secret patch and `helm upgrade`. The
edited files are the baseline for the next upgrade.
