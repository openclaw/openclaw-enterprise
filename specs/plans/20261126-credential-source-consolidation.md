---
rfc: ../rfcs/20261126-credential-source-consolidation.md
---

# Gateway delivery, guided provisioning and Channel proxy accounts

[Gateway delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
extends the existing dedicated Gateway path. Public Namespace Secrets still
serve other callers. The [storage amendment](https://github.com/openclaw/openclaw-enterprise/pull/7939)
proposes a separate change to the Secret Driver contract.

## Deliver static Sources to embedded OpenClaw

Apply the [embedded exception](../rfcs/20261126-credential-source-consolidation.md#embedded-openclaw-delivery)
to Kubernetes Compute. Keep the model selection on the Agent. Show the
direct access warning during setup. Refuse renewable Sources at admission.
Verify the actual Worker stages the key, keeps the running revision pinned
on rotation and retires its copy. Check a native turn separately.

## Qualify OpenShell-owned Gateway credentials

Follow the [operator authority decision](../rfcs/20261126-credential-source-consolidation.md#openshell-owned-gateway-credentials)
with Kubernetes Compute and the paired
OpenShell Sandbox and Credential Proxy.

1. Use the installed TokenService in both processes. For OpenShell, mount the
   existing `operatorSecretName` in the API and Worker and use the same
   `operatorTls` paths. Verify the chart keeps this Secret separate from
   management and out of Agent Pods. Explain the expanded Worker access on
   upgrade. The Channel proxy change follows separately.
2. Keep the existing IAM checks. Saving requires Configuration create or update
   and `operate` on each exact same-Namespace Source. Directory lookup requires
   bot Source `operate` and Agent create, Agent update or Configuration update
   for the requested context. Deploy requires Agent deploy, Configuration read
   and Source `operate` for the caller. The Agent principal also needs Source
   `operate`. Only managed transactional Native IAM can add a missing grant.
3. Reuse `resolveCredential` on the pinned TokenService instance. Before and
   after export, the management identity needs `GetGatewayInfo`, `GetWorkspace`,
   `GetProviderProfile` and `GetProvider` to verify the store and saved identities.
   Export requires operator authentication on the fixed HTTPS endpoint and a
   trusted client certificate with `OU=operator`. Request only the bound key
   with `GetProviderCredentials`. The RPC selects by name. Keep exclusive
   Workspace control and never reuse its name. Worker passes the value and
   checked Provider version to Compute in memory.

Extend the existing OpenShell and Gateway integration workflows.

- With management access alone, native attachment still works. Missing
  operator configuration, a denied read, or a mismatched Provider must prevent
  new staging and Slack calls. Check exact IAM denial before export.
- With operator access, exercise Slack bot validation and directory lookup.
  Check Socket Mode app-token validation and HTTP omission. Keep user and
  channel IDs in Configuration.
- Use a real Gateway feature with a test credential. Replace the Source value
  and restart the Pod on the same revision. Verify the feature still uses the
  staged value. Managed redeploy must use the replacement. Check that the
  dedicated Harness receives neither value and no workload gets the operator
  key. Verify withdrawal blocks managed reuse. After the Pods exit, verify
  retirement or Stop removes their copy and leaves the Provider usable.

## Guided provisioning

Submit the Slack team Preset with its fixed model Source. Verify that OCC
accepts the guided request and Worker admits a revision. If access or model
policy changes before execution, verify that resumed work refuses the write.

## Per-Agent Channel proxy accounts

Follow the [proxy decision](../rfcs/20261126-credential-source-consolidation.md#per-agent-channel-proxy-accounts).
Switch the Console, API and stored selection together. Refuse incompatible
Agent drafts, retained revisions or pending work before upgrade stops Agents.
Users must retire those selections and recreate credentials as Sources.

- With OCC and OpenShell, exercise authorized delivery to Envoy and denial
  after grant loss. Check the pinned owner and the route. Confirm the proxy
  binding puts no credential in Gateway or Harness.
- Exercise the real authenticated forwarding path. Verify a denied destination
  stays blocked and the credential cannot reach the destination.
- Check rotation on redeploy, failed preparation, withdrawal with and without
  a staged route, and cleanup after drain.
