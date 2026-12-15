# Move Gateway routing to Helm or change public domains

When Helm runs OCC, put [Gateway routing](../../reference/gateway-routing.md#routing-configuration)
in Helm values. If the installed files use flat settings such as
`gatewayRouting.apiKeySecretName`, prepare **both** files for a controller
upgrade. The helper checks an equivalent conversion. It refuses new access,
changed peers and unrelated edits outside the
[permitted upgrade changes](production-upgrade.md#include-reviewed-settings).

For a later rename, removal or new purpose, follow the [preparation](#prepare-the-change) and
[domain change](#change-domains-after-conversion) steps.
If OCC runs outside Helm, follow [external routing](#outside-helm).

## Prepare the change

1. Follow the [upgrade checklist](upgrade-checklist.md). Save the installed
   chart, images, values, Installation YAML and recovery evidence privately.
   Record the serving Agent revisions, exact routes, ports and policy owners.
2. Before you withdraw a private route or stop its Agent, disable automatic
   reconnection on an authorized test client. While the Agent revision still
   serves traffic, open a WebSocket through the trusted private route.
   Confirm that the serving revision answers a read request. Keep this
   WebSocket open through the change. Keep the service key in its protected store.
3. Block affected public traffic at every ingress. Close the entire public
   port if necessary. Keep it closed on failure. Before withdrawing a callback,
   disable dependent transports or stop their Agents. Before disabling routing
   entirely, stop routed Agents and verify cleanup while Compute still has
   access to the old Gateway.
4. **Before preflight**, inspect saved Configuration drafts, including shared
   drafts and those of stopped Agents. In the Console
   [Configuration tab](../console/configuration-plugins-and-files.md#configuration-tab),
   select **Edit Configuration**. Under `mcp.apps`, delete explicit copies of
   retiring `sandboxOrigin` and `sandboxPort`. Check overrides that could restore
   them. Keep independent settings and select **Save Configuration**. Leave
   immutable revisions intact. A stale value can block a rename or direct browsers to
   an old origin after removal. Review other pending draft changes before deployment.
5. Check [domain, certificate and peer requirements](../../reference/gateway-routing.md#public-domains).
   Stage DNS and trust without admitting public traffic. Keep private access
   available for verification.

## Convert an installed Helm release

For bundled Kubernetes Compute, compare the installed files first. Stop if
Helm and Compute disagree on routing enablement, Gateway name, namespaces, effective hostname, target or
Agent port, or preview enablement or domain. This includes a disabled chart
Gateway with Installation routing. Choose direct access, Helm routing or
external management outside Helm. Resolve the disagreement separately before
attempting conversion.

Other Compute Drivers can use a release with a private chart Gateway.
If the Installation has no Compute `gatewayRouting` block and previews are
off, move only the Helm settings. Keep the Driver configuration unchanged.
Public domains require bundled Kubernetes Compute.

Keep `--values` and `--installation` as the exact live baseline. Make
[private candidate copies](production-upgrade.md#include-reviewed-settings).
Edit only those copies. If the installed release still uses `slackProxy`,
use the [channel upgrade](one-off-upgrades.md#envoy-channel-egress) instead.
Its preparation step generates both conversions. Review them against the
mapping below.

1. In Helm `gatewayRouting`, move `hostname`, `tlsSecretName`, `apiKeySecretName`,
   `remoteNodeCidrs`, `issuerRef`, `caSecretName` and `caSecretKey` under
   `private` when present. Keep `private.listenerPort` at 443. Helm derives
   Pod port 10443. If either old `envoyHttpsTargetPort` differs from 10443,
   stop and resolve the difference before conversion. Remove the old Helm key.
   Preserve shared settings, including
   `enabled`, Gateway identity, selectors, Service type and `tenantGatewayPort`.
2. Delete the old Helm `sandbox` block. If enabled, move its `listenerPort`,
   `tlsSecretName` and `ingressPeers` to `public`. Convert its bare domain to
   one quoted wildcard. For example, `previews.example.net` becomes

   ```yaml
   public:
     domains:
       - hostname: "*.previews.example.net"
         purpose: sandbox
   ```

   Keep the transferred port, Secret and peers beside `domains`. Omit disabled
   preview settings. Do not add `channels` during conversion.

3. If bundled Kubernetes Compute routes traffic, read
   `drivers.compute.configuration.gatewayRouting`.
   Transfer `endpointPort` to Helm `private.endpointPort`. If previews are
   enabled, transfer `sandbox.publicPort` to `public.externalPort`. Both default
   to 443. **Delete the entire
   `drivers.compute.configuration.gatewayRouting` block** from the candidate
   Installation, including matching or empty values. Preserve Installation
   identity, network settings and independent fields such as
   `executionCluster.harnessRouting`. Keep direct client settings when both
   files already select direct access.
4. Use the [production controller upgrade](production-upgrade.md#upgrade-the-control-plane)
   with the matching chart and image. Include both flags in preflight and apply.

   ```text
   --candidate-values /secure/occ/candidate-values.yaml
   --candidate-installation /secure/occ/candidate-installation.yaml
   ```

   Follow the [immutable Secret procedure](immutable-installation-upgrade.md)
   if applicable. Leave checksum updates to the helper. Resolve refusals
   before stopping writers. Freeze other writers and keep old API and worker
   instances from restarting during the switch. Let the helper replace this
   release's inputs together. Retain the candidates for recovery.

## Change domains after conversion

For a domain-only change, edit `gatewayRouting.public` in the installed
release's protected Helm values. Keep the Installation Secret, checksum,
images and other settings unchanged. Use the installed chart and your normal
Helm upgrade procedure with the reviewed context, namespace and complete
values file. Wait for both OCC Deployments to load the new settings.
[Reconcile and verify](#reconcile-and-verify) before restoring traffic.

Remove one entry to retain the other purpose. Removing the last entry
withdraws public access. Verify stale routes are gone before re-enabling
a domain or reusing its DNS name.

## Outside Helm

Keep the Installation's [external Gateway block](../../reference/drivers/kubernetes-compute/configuration.md#private-routing)
when you manage that Gateway. Replace its `sandbox` object with `public.domains`
using the same wildcard rule. Transfer `sandbox.publicPort` to
`public.externalPort`. Keep the private `https` section. Configure the
`public` section, certificate, peer restrictions, default service-key protection
and preview egress on your external infrastructure. Restart both OCC processes
with matching settings. Direct access omits the entire routing block.

## Reconcile and verify

1. Confirm the API and worker use the new settings.
   [Deploy a new revision](../topics/agent-revisions.md#update-and-deploy)
   for every affected serving Agent, even with unchanged files, unless the
   upgrade already did so. Preserve the intended Harness overrides. Verify
   each deployment succeeds. Leave stopped Agents stopped. If Dedicated
   replacement fails after stopping the predecessor, deploy a valid revision
   to recover. See the [replacement boundary](../../reference/agents/planned-replacement.md).
2. Inspect the Gateway, Envoy Service and each Agent's physical namespace.
   Use the reviewed cluster context. For routed Agents set `GATEWAY_NS`, `GATEWAY`,
   `ENVOY_NS`, `SERVICE` and `AGENT_NS` from the selected deployment.

   ```sh
   kubectl -n "$GATEWAY_NS" get gateway "$GATEWAY" -o yaml
   kubectl -n "$ENVOY_NS" get service "$SERVICE" -o yaml
   kubectl -n "$ENVOY_NS" get networkpolicy
   kubectl -n "$AGENT_NS" get httproute,securitypolicy,service,networkpolicy
   kubectl -n "$AGENT_NS" get httproute,securitypolicy -o yaml
   ```

   If routing is disabled, verify removal instead. Otherwise check Gateway ports,
   `Accepted=True` and `Programmed=True`. Repeat the Agent checks in
   **every namespace allowed to attach routes**, including stopped
   Agents' namespaces. Reserve label, route and policy writes for trusted
   controllers. The worker cannot detect all competing writes across namespaces.
   Reject wildcard or conflicting routes, unspecified listener sections and
   unexpected paths, methods or backends.

   For the current resource generations, require `Accepted=True` and
   `ResolvedRefs=True` under the HTTPRoute's intended `status.parents` entry.
   Check the route SecurityPolicy's `status.ancestors` for the same Gateway and listener.
   Require `Accepted=True` and no `Overridden=True` for that policy.

   Remove stale attachments, including the former `sandbox` section.
   Confirm ownership, revision, UID and resource version before cleanup.
   Wait for obsolete routes to disappear before removing policies.
   If cleanup stalls, check finalizers, reread resources and reconcile again.
   Preserve newer routes.
   With the last domain removed, verify the public listener and peer grant
   are gone. Check for stale Service ports and Agent grants.

   If Compute reports `Gateway Service ports do not match the selected routing`,
   set `AGENT_SERVICE` to the Agent Service name and run
   `kubectl -n "$AGENT_NS" get service "$AGENT_SERVICE" --show-managed-fields -o yaml`.
   Check `metadata.managedFields`. Another manager can retain an obsolete port.
   Have its owner remove that port from the manager's desired settings and
   relinquish the field. Keep ingress closed, retry and verify the live ports.

3. From authorized test peers, verify DNS, Service forwarding and the served
   TLS chain and names. If routing remains enabled, verify [private access](workspace-routing.md#verify-routing-and-file-access).
   If previews remain, [open a file in native chat](native-admin.md#enable-html-previews)
   to start the preview listener. Verify the iframe destination and content.
   Fetch a preview asset through ingress without a service key.
   Check denial from other peers, unknown hosts, wrong methods, retired URLs
   and public requests for private routes.
   Update external registrations. Keep callback delivery disabled because no
   bundled provider accepts public callbacks.

   After withdrawing a private route, verify that the listener no longer
   forwards new connections to the retired Agent revision. Test only if the
   destination is still trusted. Use an authorized test client with valid
   credentials to repeat a previously successful read over a new connection.
   If a replacement uses the same URL, confirm that the expected Agent
   revision answered.

   Separately, record whether the WebSocket you opened during preparation
   closed. If it remains open and the destination is still trusted, repeat
   the read on that same connection. Record whether the retired revision
   still answers. Mark skipped or inconclusive checks as unverified,
   including when you could not establish the original WebSocket.

4. Reopen only verified destinations. On failure keep ingress closed and use
   [upgrade recovery](production-upgrade-recovery.md) to check the installed
   state and database compatibility. For rollback, restore matching chart,
   images, values and Installation, then reconcile and verify again. Never
   reopen revoked access.
