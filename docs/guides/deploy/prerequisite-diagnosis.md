# Diagnose Kubernetes installation prerequisites

Before installing OCE, run the read-only prerequisite check from a matching
checkout on a host with Unix sockets, Node.js satisfying `engines.node` in the
release checkout's `package.json`, `kubectl`, and your trusted kubeconfig. Prepare the target
namespace and prerequisite controllers through your infrastructure workflow first.
The command does not create resources, update policies, change your current
context, or run commands inside Pods.

## Keep the credential plugin policy in force

Run `node scripts/diagnose-kubernetes-prerequisites.ts --help` to see both commands.
A read-only cluster check can still run a login program on your machine. For
example, your kubeconfig may ask kubectl to run `aws` to get an EKS token.

`KUBERC` selects the policy. `--require-kuberc` makes the command stop if it
cannot use that policy. Use the flag in automation.

Human-readable diagnosis prints the selected policy mode on stderr. With
`--json` or `--inventory-eks`, stdout carries only the JSON result. The policy
notice appears only if stderr is a terminal, even when you save stdout to a file.

| Environment                               | Diagnosis                                                    | EKS address inventory             |
| ----------------------------------------- | ------------------------------------------------------------ | --------------------------------- |
| `KUBERC` names an approved policy         | Honors the policy, including when inherited                  | Same                              |
| Both variables and the flag unset         | Accepts a token or client certificate. Refuses exec plugins. | Stops before collecting addresses |
| Policy is required but missing or invalid | Stops before authentication                                  | Same                              |

Set `KUBERC` to the absolute path of the policy-only JSON file approved by
the credential owner. Leave `KUBECTL_KUBERC` unset or set it to `true`.
An empty path or conflicting opt-out stops the run.

```bash
KUBERC=/secure/occ/operator-policy.json TMPDIR="$RUN_DIR" \
  node scripts/diagnose-kubernetes-prerequisites.ts --require-kuberc \
  --config "$RUN_DIR/prerequisites.json"
```

Use the stock Linux amd64 build of kubectl v1.35.0, v1.36.2, or v1.36.4.
This mode rejects other builds based on the version and platform the client
reports. Verify the binary yourself and use a trusted kubeconfig, PATH, and
credential program.

The policy must be a regular file of at most 64 KiB, without a final symlink.
It must contain a single `kubectl.config.k8s.io/v1beta1` `Preference`. Only
`DenyAll` or `Allowlist` with a nonempty list of executable names or absolute
paths is supported. Each allowlist entry must use the `name` field. This
mode rejects the `command` field because v1.35.0 does not support it.
Use unescaped ASCII letters, digits, dots, underscores,
plus signs or hyphens in each path component. Do not use `.` or `..` as
components. Do not set aliases, command defaults or other options.

This example permits only the `aws` plugin.

```json
{
  "apiVersion": "kubectl.config.k8s.io/v1beta1",
  "kind": "Preference",
  "credentialPluginPolicy": "Allowlist",
  "credentialPluginAllowlist": [{ "name": "aws" }]
}
```

A plugin policy controls which program kubectl runs. It does not approve the
program’s arguments or restrict other programs such as direct AWS CLI calls.

The command rechecks the original policy and its private copy during the run.
If either changes, stop and verify the policy before starting again. A change
cannot revoke a request already in progress. `DenyAll` blocks credential plugins.
A context using only a token or client certificate can still authenticate.
A context combining an exec plugin and another credential is rejected.
If the result is unknown, check with the policy owner that the selected plugin
is allowed. A connection failure can produce the same result.

If your policy needs other settings, a managed YAML file or immediate revocation,
use the infrastructure owner's inventory. Never convert managed YAML, drop
rules or disable a required policy to work around a refusal.

## Collect EKS addresses

Use the cluster ARN from your infrastructure outputs and the intended kubeconfig
and context. This works before the OCE namespace and prerequisite controllers
exist. You need AWS CLI access to call `sts get-caller-identity`,
`eks describe-cluster`, and `ec2 describe-network-interfaces`. The Kubernetes
identity needs to read the `default/kubernetes` Service and list its EndpointSlices.

Address collection pins the verified server and CA in a private kubeconfig.
Set `RUN_DIR` to an existing private directory. Save each collection to a new
file so that a failed refresh cannot overwrite a reviewed inventory. Supply the
[approved policy](#keep-the-credential-plugin-policy-in-force).

```bash
INVENTORY="$RUN_DIR/eks-addresses-$(date -u +%Y%m%dT%H%M%SZ).json"
(
  set -o noclobber
  KUBERC=/secure/occ/operator-policy.json TMPDIR="$RUN_DIR" \
    node scripts/diagnose-kubernetes-prerequisites.ts --require-kuberc \
    --inventory-eks "$EKS_CLUSTER_ARN" --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
    > "$INVENTORY"
)
```

The subshell refuses an existing destination before starting collection. If collection
fails, do not use its file; select a fresh filename before retrying.

Inventory requires a policy or an explicit opt-out, even for static credentials.
Only with the credential owner's approval, unset `KUBERC`, omit
`--require-kuberc` and set `KUBECTL_KUBERC=false` for this command.

Success prints JSON with `apiCidrs` for API egress and `eks.webhookCidrs` for
webhook ingress. Each address is IPv4 with a `/32` prefix. API address
collection omits IPv6 and requires an IPv4 Service address and at least one
IPv4 endpoint. The command collects both address lists twice. If either list
changes or a read fails or is incomplete, it exits with status 2, leaves stdout
empty and gives the reason on stderr. If the addresses changed, run the command
again.

The reads are sequential. They can miss a temporary change, and addresses can
change after the last read. Review the addresses against the infrastructure
policies and use the reviewed values in the plan below. Repeat collection if
the infrastructure changes.

## Select the resources and expected addresses

Save a JSON plan outside the checkout. Use the names of your installed controller
Deployments, the intended GatewayClass owner, and the exact IPv4 `/32` addresses
in your reviewed network configuration. If the plan has an unknown field at the
top level or in `serviceDependency`, the command stops before it reads Kubernetes
or AWS resources.

```json
{
  "kubeconfig": "/path/to/private/kubeconfig",
  "context": "selected-cluster",
  "namespace": "oce-system",
  "peakAdditional": { "jobs": 1, "replicaSets": 2 },
  "gatewayClass": {
    "name": "eg",
    "controllerName": "gateway.envoyproxy.io/gatewayclass-controller"
  },
  "controllers": [
    { "namespace": "cert-manager", "name": "cert-manager" },
    { "namespace": "cert-manager", "name": "cert-manager-webhook" },
    { "namespace": "cert-manager", "name": "cert-manager-cainjector" },
    { "namespace": "envoy-gateway-system", "name": "envoy-gateway" }
  ],
  "crds": [
    { "name": "gatewayclasses.gateway.networking.k8s.io", "version": "v1" },
    { "name": "gateways.gateway.networking.k8s.io", "version": "v1" },
    { "name": "httproutes.gateway.networking.k8s.io", "version": "v1" },
    { "name": "certificates.cert-manager.io", "version": "v1" }
  ],
  "apiCidrs": ["10.100.0.1/32", "10.0.1.10/32"]
}
```

Select every Deployment and CRD your installation needs, including its Agent Sandbox
controller, Sandbox CRDs, and Envoy security policies. Use your installed names.
For `apiCidrs`, supply the reviewed policy addresses for the IPv4 Kubernetes
Service IP and all IPv4 API EndpointSlice addresses.

Run a plan for each namespace that will receive Jobs or ReplicaSets. Replace the
example `peakAdditional` counts with the largest number of **additional** Jobs
and ReplicaSets that can coexist there. Include retained Jobs and concurrent
rollouts. Use zero when the candidate creates none of that object. See
[Job and ReplicaSet capacity](upgrade-checklist.md#check-job-object-capacity).
If you omit these counts, a matching quota yields `unknown`.

To check one Service dependency, add a `serviceDependency` object to the plan:

```json
{
  "service": { "namespace": "middleware", "name": "gateway", "port": 443 },
  "policy": { "namespace": "oce-system", "name": "gateway-egress" }
}
```

The command reads the named Service and the source NetworkPolicy. It checks for
two TCP grants in that policy. One must pair the current IPv4 ClusterIP `/32`
with the selected Service port. The other must pair one peer containing both the
Service namespace and its Pod labels with the target port, including a named
target port. A broad address grant or split selectors do not establish those
exact grants. Verify that the policy's source `spec.podSelector` selects the
intended calling Pods in the policy's namespace. The check observes destination
grants in the named policy. It does not check for obsolete or additional grants.
The report records the observed resource UIDs and resource versions.

This check does not read Kubernetes Secrets. Verify policy enforcement from the
caller's network. If the Service uses TLS, verify the certificate it serves
and the trust chain from that network.

For EKS, add `eks` with the intended cluster ARN and expected webhook caller
addresses. AWS CLI must already have authorized credentials:

```json
{
  "clusterArn": "arn:aws:eks:us-west-2:123456789012:cluster/selected-cluster",
  "webhookCidrs": ["10.0.1.10/32", "10.0.2.10/32"]
}
```

Use this object as the value of the plan's `eks` field if you enter the addresses
in the plan. Compare the authenticated
account and the cluster named by the ARN with your intended target. Use the
[reviewed EKS address inventory](eks-openshell-setup.md#refresh-api-network-policies-after-the-node-groups-join)
for webhook ingress. The adapter reads STS caller identity, EKS cluster details,
and EC2 network interfaces filtered by VPC, cluster security group and cluster description.

To reuse the saved inventory across namespaces, first review both address lists
in `$INVENTORY` against your policies. Keep it set to that reviewed file. Keep the intended `context` and `eks.clusterArn` in each
plan, omit `apiCidrs` and `eks.webhookCidrs`, and run:

```bash
KUBERC=/secure/occ/operator-policy.json TMPDIR="$RUN_DIR" \
  node scripts/diagnose-kubernetes-prerequisites.ts --require-kuberc \
  --config "$RUN_DIR/prerequisites.json" --eks-inventory "$INVENTORY"
```

The command rejects a different context or cluster ARN before contacting AWS
or Kubernetes. It reads the current addresses and compares them with the file.
The timestamp records when you collected the inventory. It does not prove that
the addresses are current or that your policies use them.

Select the exact EKS HTTPS endpoint or a tunnel at `127.0.0.1` or `[::1]`
with an explicit port from 1 through 65535 and the EKS hostname in
`tls-server-name`. You can copy the hostname as AWS returns it, including
uppercase letters. Omit the tunnel path or use `/`. Both require the EKS CA.

Use a kubeconfig with an explicit `https://` server URL, server verification
and a configured credential.
The tool resolves the selected context into a private temporary copy before
its first Kubernetes request. Each read uses a short-lived kubectl proxy on a
private Unix socket. Only `ENOENT` or `ECONNREFUSED` while connecting to that
socket can trigger a retry. The command never replays a GET and reports
redirects as unknown without following them. For EKS, the tool also
verifies the copy's endpoint, TLS name and CA against the intended
cluster. The copy includes any configured CA and file-backed client certificate
and key. Without a configured CA, ordinary HTTPS uses system trust.
Keep referenced token files and credential plugins available. They can supply
refreshed credentials for the verified endpoint.
Use an exec plugin, token or client certificate in place of a built-in
kubeconfig `auth-provider`. The command refuses built-in providers before
making requests because their refresh can replace credentials in a kubeconfig.

With `KUBERC` and `KUBECTL_KUBERC` unset and no `--require-kuberc`, diagnosis
accepts tokens and client certificates but refuses exec plugins. Neither command
loads `~/.kube/kuberc` implicitly. When no policy is selected or required,
`KUBECTL_KUBERC=false` or `KUBERC=off` permits unrestricted exec during diagnosis.
Check for inherited opt-outs and use them only with the credential owner's approval.

The operator needs named reads of the GatewayClass, Deployments,
CRDs, namespace and `default/kubernetes` Service, and list access to that
Service's EndpointSlices and the namespace's ResourceQuotas. The tool uses your
configured credential plugin when applicable. The optional Service dependency
check needs `get` access to the named Service and NetworkPolicy.

## Run and interpret the checks

Set `RUN_DIR` to an existing private directory that contains `prerequisites.json`.
For an exec plugin, [supply the approved policy](#keep-the-credential-plugin-policy-in-force).

```bash
RUN_DIR=/secure/occ/prerequisite-run
TMPDIR="$RUN_DIR" node scripts/diagnose-kubernetes-prerequisites.ts \
  --config "$RUN_DIR/prerequisites.json"
```

To save a machine-readable report, add `--json` to the command and redirect
its stdout to `"$RUN_DIR/prerequisite-result.json"`.

For both modes, use a private `TMPDIR` with a path short enough for Unix sockets.
Linux with procfs also supports longer paths. The command creates a private
`oce-prerequisites-*` child directory under `TMPDIR` and removes it before
writing its result. After a forced termination or cleanup error, check `TMPDIR`
for that run's child directory. It can contain a credential-bearing
`kubeconfig.json`. Once the process has stopped, remove that exact directory
and keep its contents private during removal.

If the report says it could not connect to the local kubectl proxy, check that
`kubectl` can start and create a Unix socket under the selected `TMPDIR`.
That read sent no GET and tells you nothing about cluster reachability.
A timeout after connecting to the proxy does not establish whether the API
received the GET.

Each result is `passed`, `failed`, or `unknown`, with a next action for failed or
unknown checks. Exit status is `0` when all requested checks passed, `1` when any
failed, and `2` when none failed but evidence is incomplete, or the plan is invalid.
A failed check can coexist with unknown checks; inspect the complete report.
A check reports a resource absent when Kubernetes returns `NotFound` with
HTTP `404`. Invalid responses leave the check unknown.

| Check                              | What it establishes                                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kubernetes API                     | The operator can read the selected Kubernetes API Service with its configured TLS and credentials.                                                         |
| GatewayClass                       | Its owner matches and `Accepted=True` refers to its current generation.                                                                                    |
| Required CRDs                      | Each selected CRD is Established, has NamesAccepted, and serves the requested API version.                                                                 |
| Controllers                        | Every selected Deployment has its intended nonzero replica count updated and available for its observed generation.                                        |
| API addresses                      | The expected `/32` set matches the current Service and IPv4 EndpointSlice inventory.                                                                       |
| ResourceQuotas                     | Each Job and ReplicaSet object limit fits reported usage plus the planned peak. A complete list can establish that neither limit exists.                   |
| Service dependency                 | The NetworkPolicy contains TCP grants for the Service address and for the Pods that the Service selects.                                                   |
| EKS identity and webhook addresses | The account, ARN, TLS endpoint and CA identify the intended EKS cluster, and expected webhook `/32`s match the filtered control-plane interface inventory. |

For `api-addresses` and `webhook-addresses`, `missing` lists observed `/32` addresses
absent from the expected address set. `stale` lists expected `/32` addresses absent
from the current inventory. An incomplete or unreadable inventory yields `unknown`.

For `service-egress`, `missing` lists required grants absent from the named
NetworkPolicy. An `ExternalName` Service is a DNS alias without a ClusterIP.
The check reports `failed` for that Service even when it declares ports.
For a missing or unreadable dependency, verify the selected resource and
read access before changing a NetworkPolicy.

Reconcile address drift and missing grants through your infrastructure workflow.
Review the deployed policies before changing the expected addresses or grants.

The report is a sequence of observations, not an atomic snapshot or an installation
approval. API access from the operator does not establish access from Pods.
Address equality does not verify NetworkPolicy enforcement, certificate admission,
or webhook connectivity. A missing namespace, unreadable list, scoped object
limit, or missing or inconsistent quota status leaves capacity unknown. A known
shortfall still fails the check. Quota usage can lag and other admission limits apply. Node capacity,
storage, images, credentials, database connectivity, and actual allowed/denied
network paths require their existing deployment checks.

Collection has a 120-second deadline. Kubernetes reads have up to 15 seconds
and other commands up to 20 seconds, with a 2 MiB output limit. A timeout, denial, unreadable response, or missing tool yields unknown
without copying provider error output into the report. Recheck the selected
identity and prerequisite resources directly, then rerun after resolving the
cause. Continue with [production installation](production-installation.md) only
after the report and the remaining deployment checks are understood.
