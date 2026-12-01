# Platform Drivers and Kerberos authorization

An Installation selects trusted integrations in `drivers.platform`. The API and
worker load the same list. An Agent selects IDs in `platformDrivers`. Omit this
field on create for no integrations. Omit it on update to keep the selection.
An empty list clears the draft. Each list has at most eight distinct IDs.

## Admission and ownership

At deployment, OpenClaw Control Plane (OCC) requires the deploying actor and
the Agent ServicePrincipal to have `operate` on each exact Namespace Secret.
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

Only the companion mounts the binary keytab. The Harness mounts the ticket
cache and realm configuration read-only. The Gateway receives neither. Compute adds the approved service address and
read-only cache directory to the Codex tool profile. It excludes the keytab
and status directories. An explicit service deny, a disabled proxy, or
`danger-full-access` prevents admission.
The companion requests a five-minute renewable ticket and obtains an HTTP
service ticket. Every 30 seconds it tries renewal, then acquisition if renewal
fails. It publishes complete caches by atomic rename. If the cache is missing
or unusable, it retries acquisition. The Harness supervisor waits for a fresh
condition and an unexpired worker lease. It stops execution if the condition
is more than eight seconds old or the lease expires.

The worker schedules checks every 20 seconds under healthy operation. It
checks IAM, the signed binding, Secret identity, and version. Known IAM
binding removal and Secret changes accelerate queued checks. Kubernetes can
delay projection of operator file updates. The 150-second workload lease
limits execution when the worker stops refreshing it. This lease is separate
from the healthy check interval. Revocation stops the affected workload and
releases revision-owned material. A failed candidate also releases its companion and keytab when OCC records terminal failure. It cannot invalidate tickets copied outside
the Pod. Restrict service access and ticket lifetime at the KDC.

See [Kerberos setup](../../guides/integrations/kerberos.md) and the
[worker flow](../../flows/controller-worker.md).
