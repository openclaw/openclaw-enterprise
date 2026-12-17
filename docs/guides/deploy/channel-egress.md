# Set up managed channel egress

**Check controller security before running the installer.** This helper requires
Envoy Gateway 1.6.7, which is affected by a
[privilege escalation advisory](https://github.com/envoyproxy/gateway/security/advisories/GHSA-gmx8-fhfh-mgjx).
In `ControllerNamespace` mode, anyone who can create both `Gateway` and
`EnvoyProxy` objects can gain cluster-wide Secret access. Do not run this
installer on a cluster where untrusted users can obtain those permissions.
The helper cannot validate a patched controller. For the Argo CD example,
leave channels disabled and follow the [routing requirements](workspace-routing.md#requirements).

Prepare Envoy dependencies before installing the OCE chart with channels enabled.
Install Bash, Python 3, Helm, kubectl, jq, and **yq v4** on the operator host before running
the setup command. Use the [local tools procedure](local-kubernetes-tools.md)
for a Linux development host.
Use the protected values from the [installation profile](installation-profiles.md)
and the same explicit kubeconfig and context as the controller release.
Set `channelEgress.enabled: false` when channels are disabled. The runtime and
chart settings must match the [channel reference](../../reference/drivers/kubernetes-compute/channel-egress.md).

The production chart does not own the Envoy controller or its CRDs. The following
command installs the checksum-pinned Envoy Gateway v1.6.7 manifest when the
controller namespace is absent, enables patch policies, and creates the selected
GatewayClass if absent. Existing Gateway API CRDs retain their owner. Existing
Envoy resources are checked; the command does not adopt or alter them. A partial
installation or incompatible existing controller needs its owner's repair.

```sh
scripts/setup-channel-egress install \
  --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$NAMESPACE" \
  --values "$INPUT_DIRECTORY/values.yaml"
```

Use `check` instead of `install` to require preexisting dependencies. Both check that supplied exclusions cover discovered Pod, Service and node ranges.
If discovery is unavailable or incomplete, the operator must verify the explicit
list independently. Both verify CRD establishment, controller readiness and version, patch-policy configuration,
GatewayClass acceptance, and actual Envoy patch delivery. The temporary probe
uses a unique namespace and private ClusterIP routing. Cleanup deletes only the
probe resources with their observed UIDs. Retain the reported probe name if
cleanup fails. Disabled channel candidates exit without dependency changes.

## Enable channels in the Kubernetes and EKS quickstarts

The [Kubernetes](kubernetes-setup.md) and [Amazon EKS](eks-openshell-setup.md)
quickstart templates explicitly set `channelEgress.enabled: false`. After
generating `$RUN_DIR/values.json` and `$RUN_DIR/installation.json`, and before
installing OCC, choose the procedure for your inputs.

**Custom settings.** If either file has custom channel settings, skip the staging block below.
Use the [channel configuration](../../reference/drivers/kubernetes-compute/channel-egress.md#configuration)
to enable channels in `values.json` and match the names, ports and exclusions in
`installation.json`. Set Compute's `gatewayNamespace` to the value of
`$PLATFORM_NS`. Include every Pod, Service and node range from your inventory.
If Compute sets `network.excludedCidrs`, both channel lists must match it.
If you use
[upstream proxies](../../reference/drivers/kubernetes-compute/channel-egress.md#upstream-proxy-configuration),
match `upstreamProxies` and any `proxyTrust` in both files.

Run this check from the matching release checkout.

```bash
scripts/setup-channel-egress check \
  --kubeconfig "$KUBECONFIG" --context "$CONTEXT" \
  --namespace "$PLATFORM_NS" --values "$RUN_DIR/values.json"
```

The command checks `values.json` and probes the Envoy dependencies. It
does not compare `installation.json`. Correct input errors or ask the
dependency owner to repair the dependencies, then rerun the check.
Continue the quickstart only after the two inputs agree and the check passes.

**Original disabled settings.** Use the staging block below.
Make sure no other person or process edits either file until both copies finish.

Reuse the quickstart's `CHANNEL_EXCLUDED_CIDRS`. Check the JSON array against
your operator's network inventory. Include every Pod and Service range and
every node address (as `/32`), including public ones. Do not copy example ranges. In the same
protected Bash session, run this from the matching release checkout:

```bash
set -euo pipefail
: "${CHANNEL_EXCLUDED_CIDRS:?Set the actual Pod, Service, and node CIDRs as a JSON array}"
channel_stage=$(mktemp -d "$RUN_DIR/channel-egress.XXXXXXXX")
yq -o=json '.channelEgress' deploy/helm/openclaw-enterprise/values.yaml \
  > "$channel_stage/defaults.json"
jq -es '
  length == 3 and
  .[0].channelEgress == {enabled:false} and
  (.[1].drivers.compute.configuration.runtime |
    type == "object" and (has("channelEgress") | not)) and
  .[2].upstreamProxies == [] and
  .[2].proxyTrust == {caSecretName:"", caKey:"ca.pem"}
' "$RUN_DIR/values.json" "$RUN_DIR/installation.json" "$channel_stage/defaults.json" >/dev/null || {
  echo "Expected fresh quickstart inputs. Check both files and chart defaults before continuing." >&2
  exit 1
}
jq --slurpfile defaults "$channel_stage/defaults.json" \
  --argjson cidrs "$CHANNEL_EXCLUDED_CIDRS" '
  if ($cidrs | type == "array" and length > 0 and length <= 128 and
      all(.[]; type == "string") and length == (unique | length))
  then .channelEgress = ($defaults[0] * (.channelEgress // {}) *
    {enabled:true, gatewayClassName:"eg", excludedCidrs:$cidrs})
  else error("Supply 1 to 128 unique CIDRs") end
' "$RUN_DIR/values.json" > "$channel_stage/values.json"
jq --slurpfile values "$channel_stage/values.json" --arg namespace "$PLATFORM_NS" '
  .drivers.compute.configuration.network as $network |
  if ($network | has("excludedCidrs")) and
     (($network.excludedCidrs | sort) != ($values[0].channelEgress.excludedCidrs | sort))
  then error("Reconcile the channel and Compute network exclusions with the cluster inventory.")
  else . end |
  .drivers.compute.configuration.runtime.channelEgress =
    ($values[0].channelEgress | {
      gatewayName, envoyNamespace, serviceName, listenerPortStart,
      listenerPortEnd, occListenerPort, inspectionPort, excludedCidrs
    } + {gatewayNamespace:$namespace})
' "$RUN_DIR/installation.json" > "$channel_stage/installation.json"
printf 'Staged channel inputs: %s\n' "$channel_stage"
scripts/setup-channel-egress check \
  --kubeconfig "$KUBECONFIG" --context "$CONTEXT" \
  --namespace "$PLATFORM_NS" --values "$channel_stage/values.json"
# Replace the inputs only after both render and the dependency check succeeds.
install -m 600 "$channel_stage/values.json" "$RUN_DIR/values.json"
install -m 600 "$channel_stage/installation.json" "$RUN_DIR/installation.json"
```

The example preserves unrelated fields and enables the fleet with the selected
class and exclusions. Compute receives the same names, ports and exclusions.
The chart's channel image stays separate from `ENVOY_IMAGE`, which selects
workspace ingress.

The check probes Envoy with the staged Helm values. It does not compare the
Installation file. On failure, retain the staged files and resolve the error
before retrying. If either copy is interrupted,
stop before installing OCC. Check for intervening edits and reconcile them
before repeating both copies from the same checked directory. Use `cmp -s`
to verify each destination matches its staged file before continuing.

The quickstarts already require an Envoy controller for workspace routing. If
the check reports disabled patch policies or incompatible dependencies, have
that controller's owner repair them before continuing. This command does not
alter existing dependencies. Continue installation only after the check passes.

For a Kubernetes Compute installation that predates channel egress, check the
[Envoy one-off upgrade](one-off-upgrades.md#envoy-channel-egress) before
changing either file. Enabled legacy channels require the matching chart-managed
Slack proxy. With channels disabled and no active proxy settings, the one-off
removes obsolete settings without provisioning Envoy or redeploying Agents.
The target chart rejects `slackProxy` even when disabled. For installations
already using `channelEgress`, follow the
[installation change procedure](production-installation-changes.md). Saving an
Agent's Slack settings cannot enable installation-level egress.

## Configure upstream proxy endpoints

An Installation administrator must configure each reachable proxy before an
Agent can select it. Use the existing Installation change procedure. For a
managed profile, set `channels.upstreamProxies` to the endpoint URL and its
actual IPv4 `/32` addresses. For a private CA, set `channels.proxyTrust` to a
public CA Secret and key in the Envoy namespace. The bundle must include every
public and private root that Envoy must trust. The renderer writes matching
Helm and Compute inputs. For manual inputs, use the
[upstream proxy configuration reference](../../reference/drivers/kubernetes-compute/channel-egress.md#upstream-proxy-configuration).

Keep Pod, Service, node, metadata, and other private exclusions in place.
Grant only the configured endpoint addresses and port. If DNS returns an
address outside that scope, admission fails. Repair the Installation input;
do not widen global egress to make deployment pass.

## Select an Agent proxy

1. Open the Agent's **Configuration** draft. You need permission to update
   the Agent. Check the [Source permissions and proxy access](../../reference/agents/network-proxy.md#agent-operations)
   before you use Basic authentication.
2. Under **Gateway channel proxy**, enter **Network proxy URL** without
   credentials. For Basic authentication, select a ready static Source in the
   same Namespace under **Proxy credential**. Leave this field empty for a
   proxy without authentication.
   If you have `credential_source:create` in the Namespace, you can select
   **Add new credential…** and store the complete
   `Basic <base64(username:password)>` header.
3. Select **Save Network proxy for next deployment**, then **Deploy new version**.
   Inspect the new revision summary and verify a permitted channel connection.
   Deploy again after rotating the credential.
4. To remove the route, select **Clear proxy for next deployment** and deploy
   again.

Proxy outage, certificate failure, or authentication refusal has no direct
fallback. OCC uses a separate route for Slack validation and directory lookup.
Check the Agent's channel connection to diagnose its proxy.
An Agent without enabled channels creates no proxy binding or egress grant.

## Local development

When `OCC_DEVELOPMENT_CHANNEL_EGRESS=1` is set (off by default), the local Kubernetes
launcher uses the pinned controller setup and enables patch policies before it creates
channel resources. It discovers node Pod CIDRs, cluster Service CIDRs and node addresses,
including public addresses, and writes the same channel settings into Helm and the
external Installation. Incomplete discovery fails setup. Production operators provide the
complete exclusions explicitly; the worker does not need cluster-wide discovery permissions.
