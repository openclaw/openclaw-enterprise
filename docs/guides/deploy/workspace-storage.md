# Prepare and troubleshoot workspace storage

Use this guide when preparing dedicated Agent storage or diagnosing a Harness
Pod that stays Pending. A persistent volume claim (PVC) requests storage; a
persistent volume (PV) is the storage bound to that claim. Volume topology
restricts which zones or nodes can use a PV.

## Prepare workspace storage

Choose storage for the Harness separately from Gateway storage:

| Workspace owner             | StorageClass selection                                                                                                                                                                                                     | Placement to check                                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| OpenShell                   | Set `server.workspaceStorageClass` in OpenShell Helm values. If unset, Kubernetes uses the cluster default. The installation template takes `OPENSHELL_WORKSPACE_STORAGE_CLASS`.                                           | Check the provider-created Harness Pod in its OpenShell-managed namespace. OCE does not forward `runtime.nodeSelector` to OpenShell. |
| Ordinary Kubernetes Compute | Compute creates a `40Gi` ReadWriteOnce workspace claim without an explicit StorageClass, so Kubernetes uses the cluster default. Support the configured Pod identity. Review other workloads before changing that default. | Check the Compute-owned Harness Pod, including `runtime.nodeSelector` and any cluster admission changes.                             |

For dynamically provisioned ordinary Compute workspaces, configure a default
StorageClass that supports the workspace claim. Without a default, a classless
claim needs a matching pre-provisioned PV; otherwise it remains Pending.

See [OpenShell configuration](../../reference/drivers/kubernetes-openshell-compute.md#configure-managed-execution),
[Compute placement](../../reference/drivers/kubernetes-compute/configuration.md#runtime)
and the [Harness storage contract](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage).
Keep the selected runtime's filesystem ownership and permissions requirements.
Compute-owned Pods default to UID/GID 1000. With
[admission-assigned identity](openshift.md#let-openshift-assign-pod-identity),
use permissions compatible with the admitted UID/GID instead.

For topology-constrained storage, use
[`WaitForFirstConsumer`](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode)
where the storage driver supports it. This delays provisioning or binding until
the scheduler can consider the consuming Pod's placement requirements. Check
StorageClass `allowedTopologies`, Pod node selectors and required affinity,
taints and tolerations, and eligible node capacity before deployment. A class
that binds immediately can select a zone without an eligible Harness node.

Configure placement through the owning Compute or Sandbox provider and cluster
infrastructure workflow. OpenShell Gateway placement does not establish Harness
placement. For Amazon EBS, retain eligible Harness capacity in each bound
volume's availability zone, including after node replacement. Delayed binding
helps initial placement; it does not move an existing volume.

## Diagnose a pending workspace

Ask the infrastructure operator to select the intended cluster context and
identify the actual Harness Pod, its namespace, and the workspace claim from
its volume references. With OpenShell, inspect the provider-managed namespace,
not just the OCE tenant namespace. Use authorized read access to Pods, events,
PVCs, PVs, StorageClasses and nodes. Keep diagnostic output in protected records.

Set `CONTEXT`, `NS`, `POD` and `PVC` to those verified names. Inspect the claim
settings and events before looking up its StorageClass:

```bash
kubectl --context "$CONTEXT" -n "$NS" describe pod "$POD"
kubectl --context "$CONTEXT" -n "$NS" describe pvc "$PVC"
kubectl --context "$CONTEXT" -n "$NS" get pvc "$PVC" -o yaml
kubectl --context "$CONTEXT" get nodes -L oce-role,topology.kubernetes.io/zone,topology.ebs.csi.aws.com/zone
```

If `spec.storageClassName` contains a nonempty name, set `STORAGE_CLASS` to that
name and inspect the class:

```bash
kubectl --context "$CONTEXT" get storageclass "$STORAGE_CLASS" -o yaml
```

If the field is absent or empty, skip that lookup. Check whether a compatible
default class exists or the claim requires a matching classless PV. An explicit
empty string disables default-class assignment.

If the claim has `spec.volumeName`, set `PV` to that name and inspect its
[`spec.nodeAffinity`](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#node-affinity):

```bash
kubectl --context "$CONTEXT" get pv "$PV" -o yaml
```

Compare the Pod's node selector, required affinity and tolerations with the PV's
node affinity and the eligible nodes. Check each consuming Pod and claim if the
workspace has more than one.

| Observation                                                                 | Meaning and next check                                                                                                                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PVC Pending, no StorageClass or bound PV                                    | Check PVC events, the cluster default StorageClass and matching classless PVs before diagnosing topology.                                                                                                                |
| PVC Pending, no bound PV, events say it is waiting for a first consumer     | This can be expected with `WaitForFirstConsumer`. Confirm that the provider created a consuming Pod. Inspect its scheduling events, placement constraints, and storage-driver provisioning events if it remains Pending. |
| PVC Bound, Pod unschedulable, events report a volume node-affinity conflict | Binding succeeded, but the PV's topology and eligible Harness nodes may not overlap. For example, a PV in zone A cannot serve a Harness restricted to zone B. Compare the actual affinity rules and node labels.         |
| Pod assigned to a node, volume attach or mount fails                        | Check storage-driver events, attachment status, permissions and previous writers. A Bound claim alone does not prove attachment or a usable filesystem.                                                                  |

`REVISION_UNSCHEDULABLE` reports an observed scheduling failure; it does not
identify a storage cause by itself. Provider preparation may require inspection
through the provider's own diagnostics. An absent OCE reason does not establish
that the Harness Pod can schedule.

## Recover without deleting workspace data

For a bound volume, restore eligible node capacity within its existing topology
through the infrastructure owner. Preserve the intended separation between
Gateway and Harness nodes. If that topology cannot be restored, arrange a
reviewed storage-provider backup and restore to a compatible replacement
workspace. Verify restored files before retiring the original.

Changing a StorageClass, selecting another class in OpenShell, or changing the
cluster default does not move an existing bound volume. Do not delete the PVC,
PV, Sandbox or Agent to force rebinding; these resources can contain retained
tenant data. Do not edit PV affinity to claim that a zonal disk is elsewhere,
broaden Harness placement, or grant security exemptions to bypass the conflict.
Keep previous writers stopped or fenced during recovery; never force-detach a
volume whose writer may still run.

After repairing storage, check [deployment status](../../reference/agents.md#deployment-status).
A revision already marked `failed`, for example with
`CONVERGENCE_DEADLINE_EXCEEDED`, does not resume. [Deploy a new version](../topics/agent-revisions.md)
and retain the required Harness provider overrides. If the Agent still has a
selected revision, follow the [managed-credential replacement guidance](../topics/agent-revisions.md#update-and-deploy)
to determine whether Stop is required. A failed first deployment with no selected
revision does not require Stop for credential replacement.

Once deployment succeeds, confirm that the intended Pod schedules and mounts the expected
workspace, then [verify a model response](../operate/model-verification.md) and
read retained workspace files. The synthetic two-zone example above illustrates
the diagnosis; it is not a reproduced OCE runtime result.
