---
rfc: index.md
---

# Use OpenShell TokenService without a Sandbox

An operator wants OpenShell to hold an Embedded OpenClaw model key. The Worker
can read a static Provider for Kubernetes Compute. Let the operator use that
path without running a Sandbox or selecting a Credential Proxy.

## Proposed Driver change

Let the [OpenShell Backend](../../../docs/reference/backends.md#openshell-gateway)
serve the Sandbox, TokenService, or both. Each listed Driver must match the
Installation selection. Keep one fixed, authenticated TLS Gateway and Kubernetes
Compute for OpenShell custody. Selecting custody alone grants no network access
and enables no Proxy.

| Task | What the Installation needs |
| --- | --- |
| Store a Source | OpenShell TokenService and management access to its Backend |
| Start Embedded OpenClaw with a static model key | The same Backend and operator access for the Worker |
| Attach the original Provider to a Dedicated Sandbox | The matching OpenShell Sandbox and native Credential Proxy on the same Backend and Gateway |

For native delivery, [select the Proxy explicitly](worker-credential-configuration.md#amendment-configure-credential-proxy-explicitly).
Keep Dedicated isolation and Proxy policy checks. If native delivery is
unavailable, reject that binding. Never substitute a startup copy. A change of
TokenService cannot transfer an existing Source or authorize a different owner.

## One Workspace per Namespace

The Backend owns Workspace setup and removal. Register this work once in the
Namespace lifecycle. The Sandbox runs it when selected. Otherwise TokenService
runs it. A separate Proxy registration never owns the Workspace. After Compute
selects placement, prepare the Workspace before the Namespace becomes ready.
This must work before the first Agent exists. Only Sandbox installations need
Sandbox runtime setup.

Keep [exclusive Workspace ownership](client-custody-receipts.md#who-can-write-to-an-openshell-workspace),
empty membership and the existing identity checks. OCC checks membership
before Client Secret access and renewal setup.
On retry or restart, verify the existing Workspace before using it. Refuse
conflicting ownership. Retire bindings, Sources, Clients and any remaining
Sandbox resources before removing the Workspace. Confirm removal before
releasing Compute placement. Retry incomplete cleanup.

### Remember where to clean up

After the last Source and Client are gone, a Workspace can still exist. A
Worker that restarts with a different Backend must not mistake an empty
Gateway for proof of deletion.

Extend the [Namespace lifecycle](../0035-namespace-driver-lifecycle.md) with
an optional cleanup identity on participant hooks. Before calling participants,
save a private fingerprint with the existing Namespace checkpoint. For
OpenShell custody, identify the Backend, Gateway store, Workspace placement
and responsible participant. A Sandbox-only Gateway can start during setup,
so use its endpoint there. This cannot detect store replacement at the same
address. Exclude credentials so certificate rotation does not change the
owner. Keep this information out of the public Namespace.

On retry and deletion, compare the current identity with the saved one.
If the owner is missing or different, keep cleanup pending. Restore the
original configuration and retry. Never release Compute on the strength
of a different Gateway's response.

Configure the Backend before creating Namespaces. Keep the original store,
Workspace Driver and Compute placement until cleanup finishes. Changing
selection cannot provision a Namespace that is already ready.

**Upgrade limit.** Migration 0124 cannot recover a fingerprint for setup that
already ran. Finish or retire interrupted setup on the installed release.
For older Namespaces, operators must retain the original Sandbox through
[Workspace cleanup](../../../docs/reference/credential-sources/openshell.md#workspace-cleanup),
including deletions already in progress. Removing it too soon can leave a
Workspace behind even if the Gateway never changes. Retiring Proxy copies
alone does not satisfy this requirement. Never infer an owner from new settings.

## Who can read the model key

Reuse [Embedded delivery](../20261126-credential-source-consolidation.md#embedded-openclaw-delivery).
Check the exact Source grants, Namespace, selected owner and static type.
The Worker reads the registered Provider with operator mTLS and
`GetProviderCredentials`. This works with Workspace Secret reveal disabled.
Give the operator key only to control plane processes that need it. The key
can read other Providers across the Gateway. Let Helm mount it in the Worker
alone for model delivery. API operations that read values need separate access.
Never mount the key in the Agent.

Compute stages the bound value in a Kubernetes Secret for the revision.
**Use Embedded only for testing.** The Gateway, Harness and tools share a Pod
and can read the value. A Proxy cannot constrain its use there. Reject renewable
credentials. If authorization, identity or the read fails, stop delivery.

## Verification

- Use a real OpenShell Gateway with reveal off, no Sandbox Driver and no Proxy.
  Create a Namespace and Source, start an Embedded Agent and complete a model turn.
- Replace the Pod and verify the running revision still uses its staged value.
  Rotate the Source and redeploy. Verify the new value, retire the revision and
  confirm the original Provider remains until Source deletion.
- Exercise denied grants, unavailable operator access, restart and Namespace
  teardown. Change the selection after the last Source is gone, confirm cleanup
  waits, restore the owner and retry. Refuse to delete a foreign Workspace.
- With both Drivers selected, verify a single Workspace and native Dedicated
  delivery. Reject mismatched attachment and keep Sandbox-only setup working.
