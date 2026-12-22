# Prepare the private Secret Namespace

Before the [system Secrets dry run](production-installation.md#provision-system-secrets-and-install),
prepare the private Namespace if it appears in the reviewed Helm render.
A server dry run does not persist a Namespace. On a fresh cluster, the Roles
and RoleBindings in that Namespace therefore fail with `NotFound`.

Use the same validated `OCC_RENDERED_MANIFEST`, `OCC_INPUT_DIRECTORY`,
`KUBECONFIG_FILE` and `CONTEXT` as the installation. Exclude concurrent installers.
Use yq v4. Do not modify the full render or create credentials during this step.

## Identify the rendered Namespace

Inspect the Namespace documents:

```bash
yq e 'select(.apiVersion == "v1" and .kind == "Namespace")' "$OCC_RENDERED_MANIFEST"
```

The chart renders one private Namespace when `installation.provisionSecretStore`
is enabled. Verify its name and `helm.sh/resource-policy: keep` annotation
against the reviewed render. Stop if there is more than one Namespace or the
annotation is missing. Use the rendered name; do not construct a different name.

If there is no Namespace document, skip only this preparation and continue with
the full server dry run. For example, a [Vault configuration](../../reference/drivers/kubernetes-secret.md#tokenservice-private-custody)
can disable this private store. The ordinary control-plane Namespace
(`openclaw-system` in this guide) must still be prepared through
[workspace access setup](production-installation-preparation.md#prepare-workspace-access).
It is separate from this retained private Namespace.

## Create only on confirmed absence

Set the exact rendered name below. Match the release name and release Namespace
to the reviewed `helm template` invocation and intended install. The production
guide uses `oce` and `openclaw-system`.

```bash
export OCC_PRIVATE_NAMESPACE='<name from the reviewed Namespace document>'
export OCC_HELM_RELEASE=oce
export OCC_HELM_NAMESPACE=openclaw-system
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  get namespace "$OCC_PRIVATE_NAMESPACE" --ignore-not-found -o name
```

Proceed only if the lookup exits successfully with no output. A lookup error
is not proof of absence. If the Namespace exists, stop and
[reconcile the previous attempt](#reconcile-an-interrupted-attempt); do not patch
or adopt an unknown Namespace.

Extract the exact Namespace document and add Helm ownership metadata to this
separate copy. Preserve the `keep` annotation and all other rendered fields.
The subshell refuses an existing destination. Stop if extraction fails.

```bash
OCC_PRIVATE_NAMESPACE_DOCUMENT="$OCC_INPUT_DIRECTORY/private-secret-namespace.yaml"
(
  set -o noclobber
  yq e 'select(.apiVersion == "v1" and .kind == "Namespace") |
    .metadata.labels."app.kubernetes.io/managed-by" = "Helm" |
    .metadata.annotations."meta.helm.sh/release-name" = strenv(OCC_HELM_RELEASE) |
    .metadata.annotations."meta.helm.sh/release-namespace" = strenv(OCC_HELM_NAMESPACE)' \
    "$OCC_RENDERED_MANIFEST" >"$OCC_PRIVATE_NAMESPACE_DOCUMENT"
)
```

Review the copy. Require exactly that one Namespace, the selected name, the
`keep` annotation and the three ownership fields above. Then create it once:

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  create -f "$OCC_PRIVATE_NAMESPACE_DOCUMENT"
```

Stop on any error or uncertain response. Never replace this command with
`apply`, `patch` or a delete-and-recreate operation.

## Verify before creating credentials

Read the Namespace back. Require `Active`, no deletion timestamp and the expected
ownership metadata. Record its UID in a fresh private file:

```bash
(
  set -o noclobber
  umask 077
  kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
    get namespace "$OCC_PRIVATE_NAMESPACE" -o json \
    >"$OCC_INPUT_DIRECTORY/private-secret-namespace.json"
)
```

Verify that the Namespace is empty of operator-created resources: no workloads,
Secrets, Roles or RoleBindings. Kubernetes can automatically create the default
ServiceAccount and `kube-root-ca.crt` ConfigMap. Enumerate namespaced resource
types with `kubectl api-resources --verbs=list --namespaced -o name`, using the
same kubeconfig and context. List each type in this Namespace; `kubectl get all`
is insufficient. Stop on unexpected objects or incomplete inspection.

Before using the [private custody store](../../reference/drivers/kubernetes-secret.md#tokenservice-private-custody),
review all effective Secret `get`, `list` and `watch` permissions, including
cluster-scoped bindings for add-on controllers. An empty Namespace does not
restrict those grants. Resolve unintended access before storing credentials;
do not infer isolation from the Namespace's own Roles and RoleBindings.

Return to [Provision system Secrets and install](production-installation.md#provision-system-secrets-and-install).
Run its **full, unchanged** manifest through `apply --dry-run=server`. All
resources must pass before its system Secret creates and before the installer
generates bootstrap credentials. Do not omit the private Namespace or its RBAC
documents from that dry run.

A bootstrap Secret deliberately supplied during [workspace preparation](production-installation-preparation.md#prepare-workspace-access)
can already exist. Preserve it and select `--bootstrap-credentials=existing` for
the CLI install; direct Helm also uses the supplied Secret. Do not recreate it
or move the system Secret creates ahead of the full dry run.

After Helm installation, compare the live Namespace UID with the saved
`.metadata.uid`. Require the same UID, `Active` status and unchanged Helm ownership
and `keep` metadata. Stop and investigate a mismatch before using the private store.

## Reconcile an interrupted attempt

Keep the retained Namespace after a failed dry run, Secret creation or Helm install.
Preserve its original document and UID record. Reconcile the live name, UID,
release ownership and contents with those records and the
[installation receipt](production-handoff.md#resume-an-installation-in-progress).
If creation succeeded but recording failed, establish the original ownership and
UID before continuing; do not treat another absence check as permission to restart.

Never automatically delete the Namespace, overwrite its records, recopy credentials
or adopt an unknown existing Namespace. Correct the failed prerequisite, repeat
the full server dry run, and use the installation guide's recovery instructions
for any Secret creates already attempted. Verify that Helm preserves the recorded
Namespace UID when the installation completes.
