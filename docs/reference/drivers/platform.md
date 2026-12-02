# Platform Drivers and Kerberos authorization

An Installation selects trusted integrations in `drivers.platform`. The API and
worker load the same list. An Agent selects IDs in `platformDrivers`. Omit this
field on create for no integrations. Omit it on update to keep the selection.
An empty list clears the draft. Each list has at most eight distinct IDs.

## Admission and ownership

An installed Platform Driver is privileged. It can resolve Secrets without
a Secret `operate` grant for the deploying actor or Agent ServicePrincipal.
Only install Drivers that you trust with Secret access. This privilege belongs
to the Driver. It gives the Agent no direct read access to the Secret. Ordinary
Agent Secret bindings still require the usual IAM grants.
The Kerberos Driver checks a signed operator binding for the Namespace ID,
Agent ID, principal, Secret ID, and SHA-256 of the binary keytab. A missing
binding or a changed version prevents deployment. The snapshot includes realm,
KDC address, service address and port, image digest, Secret backend UID and
resource version. The revision response exposes only the selected IDs.

The [Driver contract](../../../packages/contracts/src/drivers/platform/index.ts)
uses idempotent Namespace setup for new Namespaces and repeats it before
preparation. The Driver checks the current approval, prepares revision effects,
and releases effects in reverse order. Kubernetes Compute owns the Pod,
revision Secrets, and network rules. The Driver supplies typed volumes, mounts,
environment, a companion command, a freshness condition, and destinations.

## Execution limits

The first implementation supports one Kerberos integration on a dedicated,
single-cluster Kubernetes Codex Harness. Two Kerberos selections conflict on
`KRB5_CONFIG` and `KRB5CCNAME`. Embedded, OpenShell, other provider-owned
workloads, and missing node-local Codex seccomp profiles are unsupported.
The operator must verify that NetworkPolicies take effect and the Codex
sandbox works on eligible nodes. Kubernetes policy applies to the Pod. It
cannot distinguish two processes in that Pod.

Only the companion mounts the binary keytab and the private ticket-granting
ticket (TGT) cache. A TGT can request tickets for other services. The companion
exports just the approved HTTP service ticket and checks its principal and
ticket count before publishing it. The Harness mounts the service cache and
realm configuration read-only. The Gateway receives neither. Compute adds the
approved service address and
read-only cache directory to the Codex tool profile. It excludes the keytab
and status directories. An explicit service deny, a disabled proxy, or
`danger-full-access` prevents admission.
The companion requests a five-minute renewable TGT and obtains an HTTP
service ticket. Every 30 seconds it tries TGT renewal, then acquisition if
renewal fails. It publishes each complete service cache by atomic rename. If the cache is missing
or unusable, it retries acquisition. The Harness supervisor waits for a fresh
condition and an unexpired worker lease. It stops execution if the condition
is more than eight seconds old or the lease expires.

The worker schedules checks every 20 seconds under healthy operation. It
checks ordinary IAM permissions, the signed binding, Secret identity, and
version. A verified mismatch withdraws the revision. An unavailable verifier
blocks new starts and lease renewals until a retry succeeds. Known IAM binding
removal and Secret changes accelerate queued checks. Kubernetes can
delay projection of operator file updates. The 150-second workload lease
limits execution when the worker stops refreshing it. This lease is separate
from the healthy check interval. Revocation stops the affected workload and
releases revision-owned material. A failed candidate also releases its
companion and keytab when OCC records terminal failure. Stopping a Pod cannot
invalidate a service ticket copied outside it. Restrict service access and ticket lifetime at the KDC.

Before removing a Driver, stop or replace its dependent Agents. If a worker
restarts after Kerberos has already been removed, it can still retire saved
Kerberos revisions. Compute owns their Pod, Secret copies, and cache. A
cleanup-only handler checks the saved owner and cannot start a workload.
An unknown implementation still requires its own cleanup handler. An
[uninstall API and lifecycle hook](https://github.com/openclaw/openclaw-enterprise/issues/7811)
for all dependent Agents and Namespaces remain follow-up work.

See [Kerberos setup](../../guides/integrations/kerberos.md) and the
[worker flow](../../flows/controller-worker.md).
