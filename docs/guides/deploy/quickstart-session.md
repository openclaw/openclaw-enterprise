# Use the quickstart operator session

Each installation setup page creates a private `RUN_DIR`, stages the shared helpers and saves `session.sh` before its first Installation update. [Deploy your first Agent](deploy-first-agent.md) updates that session after onboarding. Continue in that shell or source the printed file in Bash. Select the platform once during setup; Add Git, Add Plugin and Delete Agent use this same session.

The operator needs Pod read and `pods/exec` access in `PLATFORM_NS` for the API and worker helpers. REST calls still authenticate with the service key and require the corresponding OCC permissions.

## Resume a Kubernetes or EKS installation

These steps apply to the walkthroughs that install OCC and the OpenShell Gateway in `oce-system`.
For a [separately managed Gateway](deploy-first-agent.md#prepare-an-existing-openshell-gateway), keep its verified namespace and use that procedure instead.

Keep the current setup shell if it holds newer values. Otherwise, open a fresh Bash shell and source the trusted `session.sh` from the run directory. Verify the kubeconfig, context and OCE Namespace ID against your records. Confirm separately that this installation owns the Gateway in `oce-system`. Stop if you cannot verify the installation. Identify the last completed operation. Do not repeat installation, bindings or a submitted deployment to reconstruct session values.

If Argo CD manages OCC directly, check progress against [Bind the Installation and start the worker](argocd-control-plane.md#bind-the-installation-and-start-the-worker). Stop if the sync outcome is unclear. Resume only unfinished steps. After a clean sync, skip the Helm steps and [select the tenant](#select-the-tenant).

### Check the Helm upgrade

Check the OCE release against its [installation receipt](production-handoff.md#resume-an-installation-in-progress). Step 3 saves the session before `upgrade_installation` starts the worker. If the upgrade was interrupted or its status is unclear, preserve that attempt’s evidence directory and [check the Secret and Helm status](#update-and-recover-the-installation). Stop while the outcome is unknown.

- If the upgrade succeeded, [check the rollouts and select the tenant](#select-the-tenant). Do not submit it again.
- If it never started, check the prepared files before the first submission.
- After a confirmed undo of the first upgrade, the restored bootstrap settings specify zero workers. Reopening the session restores the proposal paths and leaves those files unchanged. If you still need the change, prepare the proposals again.

If none of these cases applies, stop and resolve the attempt with the installation owner. Before a new submission, exclude other writers. To rebuild the proposals, set `assets="$RUN_DIR/kubernetes"` in the resumed shell and use only the peer and worker preparation commands in step 3. Preserve other intended edits. Verify that `$INSTALLATION_FILE` and `$RUN_DIR/trusted-peers.json` specify the current trusted Envoy peers and that `$VALUES_FILE` requests one worker. Stop if you cannot verify the inputs or the need for the change. Only then submit it once with `upgrade_installation`.

### Select the tenant

Confirm the API and worker rollouts. Wait for Compute to create the backing namespace before looking it up.

```bash
tenant=$(kube get ns -l "openclaw.dev/namespace=${namespace:?}" -o json |
  jq -er '.items|select(length==1)|first.metadata.name') || exit 1
printf 'Backing namespace: %s\n' "$tenant"
```

Match the result to the tenant records and any saved `TENANT_NAMESPACE`. Stop on disagreement. Keep this selection and restore the two local ServiceAccount variables in the same shell.

```bash
TENANT_NAMESPACE="$tenant"
worker_sa="$PLATFORM_NS:openclaw-enterprise-worker"
api_sa="$PLATFORM_NS:openclaw-enterprise-api"
```

For unfinished tenant preparation, confirm that `kubectl` uses the verified cluster and context. Check restricted Pod Security and inspect the three RoleBindings in step 3. Stop on a mismatch or an uncertain result. Skip the second lookup in step 3 and all completed operations. Create only the resources you confirmed are missing. Grant the ordinary worker role last.

If you change shells before saving, reload the session and repeat the lookup above. Stop unless the result matches the previous selection. Restore all three variables and check progress again.

### Refresh fixed Gateway helpers

Older sessions can omit the Gateway namespace or retain an earlier value. A checkout update leaves staged files and loaded functions unchanged. From the corrected checkout for the installed release, refresh each verified run directory before continuing.

```bash
source docs/snippets/openshell-quickstart/stage-fixed-gateway.sh || exit 1
install -m 600 docs/snippets/openshell-quickstart/kubernetes/service-policies.py \
  "$RUN_DIR/kubernetes/service-policies.py" || exit 1
save_session
```

If refresh fails, stop and complete it before proceeding. Reopen the saved session in a fresh shell. Confirm the same tenant and check that `openshell_gateway_namespace` prints `oce-system`. Before preparing deployment or repository policies, the helper rechecks `PLATFORM_NS` and `OPENSHELL_NAMESPACE` in the session. It does not query Kubernetes to verify Gateway ownership.

Ask the installation owner to compare previously applied policies with the retained manifests and current requirements. Keep those records. Regenerate the policies for the verified Agent with `deployment_network` or for repository access with `repository_network` when that step is required. Both helpers apply the regenerated policies. Reconcile any obsolete grants individually with their owners.

## Save a separately managed Gateway

Use these commands only after you [verify the separately managed Gateway](deploy-first-agent.md#prepare-an-existing-openshell-gateway). In the same Bash shell, set `OPENSHELL_NAMESPACE` to its verified namespace. OCE stays in `oce-system`.

Resolve any pending Installation upgrade or Argo CD sync first. [Select the tenant](#select-the-tenant) and complete only missing tenant bindings. Return here before the fixed Gateway refresh; retain your custom `OPENSHELL_NAMESPACE`.

From the matching checkout, stage the general helper and save both verified namespaces for future sessions.

```bash
: "${TENANT_NAMESPACE:?Select and verify the tenant namespace}"
: "${OPENSHELL_NAMESPACE:?Set the verified Gateway namespace}"
install -m 600 docs/snippets/openshell-quickstart/platform-kubernetes.sh "$RUN_DIR/platform.sh" || exit 1
source "$RUN_DIR/platform.sh" || exit 1
save_session
```

Return to [the Gateway checks](deploy-first-agent.md#prepare-an-existing-openshell-gateway) and continue with step 2.

## Session values

| Value                                   | Meaning                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RUN_DIR`                               | Absolute, owner-only directory for this installation's operator session.                                                                                     |
| `PLATFORM`                              | `local-k3d`, `kubernetes`, or `eks`; identifies the installation cleanup path.                                                                               |
| `KUBECONFIG`, `CONTEXT`                 | Private kubeconfig file and exact context for this installation. Commands do not change the default kubeconfig.                                              |
| `PLATFORM_NS`                           | Kubernetes namespace containing OCC, distinct from the OCE Namespace ID.                                                                                     |
| `RELEASE`, `OCE_CHART`                  | Existing OCE Helm release and matching chart directory or archive.                                                                                           |
| `INSTALLATION_FILE`, `VALUES_FILE`      | Proposed Installation configuration (`RUN_DIR/installation.yaml`) and proposed OCE Helm values (`RUN_DIR/values.json`). Edit these files when enrolling Git. |
| `OCC_SERVICE_KEY_FILE`                  | Protected JSON service-key file at `RUN_DIR/service-key.json`. Never store the raw key in shell variables or command arguments.                              |
| `CONSOLE_ORIGIN`, `NATIVE_ADMIN_DOMAIN` | HTTPS Console origin and the configured Agent browser domain.                                                                                                |
| `namespace`, `base`                     | OCE Namespace ID and relative REST path `/namespaces/<id>`.                                                                                                  |
| `agent`, `principal`, `name`            | Agent ID, service principal ID and Agent name (`fred` in the walkthrough).                                                                                   |
| `modelSource`                           | Credential Source ID for this Agent. The Agent uses this Source for authenticated Codex requests.                                                            |
| `MODEL`, `role`                         | The API creation path also records the chosen model ID and the role that grants access to its source.                                                        |
| `TENANT_NAMESPACE`                      | Backing Kubernetes namespace, needed by existing-cluster network preparation.                                                                                |

Platform-only inputs remain in setup: local `OCC_DEVELOPMENT_STATE_DIRECTORY`; cluster `CLUSTER_DOMAIN` and `ENVOY_IMAGE`; and EKS `EKS_CLUSTER` and `AWS_REGION`. `CLUSTER_DOMAIN` is the verified Kubernetes DNS suffix used by the OpenShell certificate and private Gateway route, not the cluster name. Git adds `BOT_NAME`, `BOT_EMAIL`, `repo`, `repo_id`, `ref`, `READ_REGISTRY`, `WRITE_REGISTRY`, `branch` and `first_sha`. Run `save_session` after changing retained values.

## Files and helpers

`stage-session.sh` copies the Codex configuration template, REST client, WebSocket client, transcript reader, Git audit and common shell helpers into `RUN_DIR`. Existing-cluster setup also stages its network and browser assets in `RUN_DIR/kubernetes`. The `platform.sh` file supplies deployment preflight and network preparation for the selected cluster.

| Helper                                                  | Contract                                                                                                                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kube ...`                                              | Run kubectl against the saved kubeconfig and context.                                                                                                                       |
| `request METHOD PATH [--data JSON or --data-binary @-]` | Authenticate through the selected API Pod. Accept relative API paths; return JSON on success and fail on HTTP or transport errors. Do not pass an origin.                   |
| `request_status METHOD PATH`                            | Return only the HTTP status, for example `404` after Agent deletion. Transport errors still fail.                                                                           |
| `deploy_and_wait`                                       | Run platform preflight, submit one deployment, save its ID, prepare the required network rules, and wait for that revision to become active.                                |
| `wait_deployment ID`                                    | Prepare network rules and wait for an already submitted Console deployment. It does not submit another deployment.                                                          |
| `turn PROMPT_FILE`                                      | Send one OpenClaw WebSocket turn from the API Pod. Each call creates a new conversation; browser onboarding proves continuity separately.                                   |
| `upgrade_installation`                                  | Verify the selected Installation, patch its existing Secret, set the rollout checksum, upgrade the recorded Helm release, and wait for API/worker rollout.                  |
| `git_audit REVISION`                                    | Read scoped Git attempt custody and request receipts through the worker's database connection. It does not read keys or change records.                                     |
| `stop_and_retire REVISION`                              | Stop a finite Git grant and wait for recorded revocation/expiry with no retained sealed material. This is for permission changes, not a prerequisite for deleting an Agent. |
| `select_registry CONFIGMAP read\|write`                 | Check the exact repository/Namespace/permission map, upgrade the existing release, and verify the worker mount.                                                             |
| `save_session`                                          | Save nonsecret IDs, paths and helper loading to the private `session.sh`.                                                                                                   |

Use the same matching release checkout when running source-dependent setup commands. Retain service-key files, chart files and the private session directory; moving or deleting them breaks the saved session. A timed-out mutation has an unknown outcome. Read the existing resource or saved deployment ID before submitting it again.

## Update and recover the Installation

This procedure applies only to Helm releases. If Argo CD manages OCC directly, use the [Argo CD procedure](argocd-control-plane.md#bind-the-installation-and-start-the-worker).

The operator needs Secret read/patch access and permission to upgrade this release. Exclude other Installation, Helm install/upgrade/rollback and initialization Job writers from preparation through rollout. This includes other operator sessions. The helper's status checks detect observed overlap; they do not lock out another writer.

`upgrade_installation` requires a deployed Helm release and checks its revision again before patching. Saved values, live values and the verified API Pod must select the same Secret and key. The helper reads the Installation ID through that Pod. It initializes a missing `openclaw.dev/installation-id` annotation; an existing annotation must match. The patch preserves other data and metadata and rejects a concurrent Secret change.

`INSTALLATION_FILE` and `VALUES_FILE` are **proposals**, including edits made by Git enrollment. The printed private evidence directory saves the original Secret and live values separately. A failed or interrupted patch or Helm upgrade may have changed the Secret. Inspect the saved evidence and Helm status before another mutation.

To undo a refused change, keep other writers excluded. In a fresh Bash shell, load the saved session and use the printed evidence directory below. Confirm that no later upgrade or intended edit superseded this attempt and that Helm has no operation in progress. If the attempt's outcome is unknown, resolve it before recovery. These commands do not require a ready API:

```bash
set -euo pipefail
source /absolute/path/to/run-directory/session.sh
change=/absolute/path/to/printed/installation-upgrade.directory
helm --kubeconfig "$KUBECONFIG" --kube-context "$CONTEXT" -n "$PLATFORM_NS" status "$RELEASE"
secret=$(jq -er '.installation.secretName' "$change/live-values.json")
key=$(jq -er '.installation.key' "$change/live-values.json")
kube -n "$PLATFORM_NS" get secret "$secret" -o json > "$change/recovery-current.json"
# Refuse replacement or a different document; retain current unrelated keys and metadata.
jq -e --arg key "$key" --slurpfile before "$change/secret-before.json" \
  --slurpfile proposed "$change/patch.json" '
  .metadata.uid == $before[0].metadata.uid and
  (.data[$key] == $before[0].data[$key] or .data[$key] == $proposed[0].data[$key])' \
  "$change/recovery-current.json" >/dev/null
jq --arg key "$key" --slurpfile before "$change/secret-before.json" '
  {metadata: {uid: .metadata.uid, resourceVersion: .metadata.resourceVersion},
   data: {($key): $before[0].data[$key]}}' "$change/recovery-current.json" \
  > "$change/recovery-patch.json"
kube -n "$PLATFORM_NS" patch secret "$secret" --type merge --patch-file "$change/recovery-patch.json"
jq -jr --arg key "$key" '.data[$key] | @base64d' "$change/secret-before.json" > "$INSTALLATION_FILE"
cp "$change/live-values.json" "$VALUES_FILE"
helm --kubeconfig "$KUBECONFIG" --kube-context "$CONTEXT" -n "$PLATFORM_NS" \
  upgrade "$RELEASE" "$OCE_CHART" -f "$VALUES_FILE" --wait
# Restart even if the restored Helm checksum already matched the Pod template.
kube -n "$PLATFORM_NS" rollout restart deployment/openclaw-enterprise-api deployment/openclaw-enterprise-worker
kube -n "$PLATFORM_NS" rollout status deployment/openclaw-enterprise-api
kube -n "$PLATFORM_NS" rollout status deployment/openclaw-enterprise-worker
```

The explicit restart replaces Pods that may have loaded the candidate before Helm changed the template. Wait for both fresh rollouts; pre-existing ready Pods do not prove recovery. Stop on any failed check. The UID/resourceVersion patch rejects a change after the recovery read. Preserve the evidence if recovery fails and inspect before retrying. See [Installation startup rejection](production-installation-changes.md) for the startup-check limits and logs.

## Where setup supplies the session

| Required input                                             | Local k3d                                         | Kubernetes and EKS                                                                      | Consumer                                                        |
| ---------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `RUN_DIR` and staged files                                 | Step 1                                            | Step 1                                                                                  | All later commands; files remain private                        |
| `KUBECONFIG`, `CONTEXT`, `PLATFORM_NS`                     | Step 3, from launcher state                       | Step 1, from the selected cluster                                                       | `kube`, REST, transcript reader and Helm                        |
| `RELEASE`, `OCE_CHART`, `INSTALLATION_FILE`, `VALUES_FILE` | Step 4; release `openclaw-enterprise`             | Steps 1–3; release `oce`                                                                | Git enrollment and read-only restoration                        |
| `OCC_SERVICE_KEY_FILE`                                     | Step 4, from launcher bootstrap                   | Step 2's browser preparation                                                            | `request` and `request_status`                                  |
| `namespace`, `base`, `TENANT_NAMESPACE`                    | Step 4                                            | Step 3                                                                                  | Both capabilities; OCE IDs are not Kubernetes names             |
| `CONSOLE_ORIGIN`, `NATIVE_ADMIN_DOMAIN`                    | Step 4                                            | Steps 2–3                                                                               | Agent origin and browser onboarding                             |
| `modelSource`, `MODEL`                                     | Model and source selected during Agent deployment | Same as local k3d                                                                       | Agent authentication and Linear catalog                         |
| `agent`, `principal`, `name`, `role`                       | Deploy your first Agent                           | Deploy your first Agent                                                                 | Update and redeploy the same Agent                              |
| `platform.sh`                                              | Step 4; launcher owns network preparation         | Step 3 stages the fixed wrapper and `platform-kubernetes.sh` after step 1 copies assets | Deployment preflight, Gateway Service wait and network policies |
| `session.sh`                                               | Before first update; after Agent onboarding       | Before first update, after tenant preparation and after Agent onboarding                | Resume in a fresh Bash shell                                    |

Both capability guides load `session.sh` before using these inputs. Add Git supplies its own App, repository, registry and commit inputs. Add Plugin discovers its plugin ID and creates its prompt marker and result files. Neither requires the other capability's files or identifiers.
