# Apply other Installation changes

Use this procedure for Installation changes that an
[image upgrade](production-upgrade.md) does not apply.

An upgrade keeps your Installation YAML. A release that changes recommended
Installation values, such as the Gateway and Harness memory requests and limits
in the [installation profiles](installation-profiles.md) and production example,
does not change an existing Installation; adopted resource values apply to each
Agent at its next deployment. A candidate that changes any setting other
than the Plugin Driver selection stops the helper with `candidate Installation
changes a protected setting`. Diff `deploy/examples/production/installation.yaml`
and `scripts/render-installation-profile.ts` between the deployed and candidate
source. If the deployed release predates the TypeScript renderer, compare its
`scripts/render-installation-profile.mjs` implementation with the candidate
TypeScript file. Decide which changes to adopt and apply them as a separate
change, not during an image upgrade. Run these commands from a checkout of the installed
controller's source commit, not the release checkout, and keep the image
references in `values.yaml` unchanged:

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
jq -n --arg key "$OCC_INSTALLATION_KEY" --rawfile document /secure/occ/installation.yaml \
  '{data: {($key): ($document | @base64)}}' |
  kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
    --namespace openclaw-system patch secret "$OCC_INSTALLATION_SECRET" \
    --type merge --patch-file /dev/stdin
OCC_CHECKSUM="$OCC_CHECKSUM" \
  yq -i '.controlPlane.installationChecksum = strenv(OCC_CHECKSUM)' /secure/occ/values.yaml
helm upgrade oce deploy/helm/openclaw-enterprise \
  --kubeconfig /secure/occ/kubeconfig --kube-context '<reviewed-context>' \
  --namespace openclaw-system -f /secure/occ/values.yaml --wait --timeout 5m
```

The new checksum restarts the API and worker so they read the new Installation.
First, the `installation-check` container of the pre-upgrade initialization Job
loads the new Installation in the release's controller image, as API startup
does. It reads the Preset files, Driver packages and repository registry
that the Installation names.
If startup would refuse it, the upgrade fails before migration and the old API
and worker keep serving. The log names the setting and file:

```bash
kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
  --namespace openclaw-system logs job/oce-initialization --container installation-check
# installation-check: API and worker startup would refuse the Installation
# (PRESET_FILE_INVALID): presets.files: Preset file /etc/openclaw/installation/team.json is unavailable.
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
file, recompute its checksum, then rerun the Secret patch, values update and
`helm upgrade` commands. The
edited files are the baseline for the next upgrade.

## Name the API audit queue StorageClass

Releases with the [HTTP chat audit queue](../../reference/agent-http-chat.md#queue-storage)
add the 1 Gi ReadWriteOnce claim `openclaw-enterprise-http-chat-audit` to the API Pod,
with Control Plane audit on or off. The API Deployment uses `Recreate`: if the
claim cannot bind, no API Pod runs after the upgrade. If the volume ignores `fsGroup`,
every HTTP chat request returns `503`.

Before the image upgrade, confirm that the cluster has a default StorageClass
that honours `fsGroup`. Otherwise, add `api.httpChatAuditStorageClassName` to
`/secure/occ/values.yaml` and run the `helm upgrade` command above with the
installed chart; earlier charts ignore the key. The image upgrade helper then
keeps it as part of the baseline. After the claim binds, Kubernetes refuses a
different class: keep the value equal to the bound claim's class.
