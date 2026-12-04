---
rfc: ../rfcs/20261126-credential-source-consolidation.md
---

# Gateway and channel proxy delivery

[Gateway and proxy delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
extends the existing dedicated Gateway path. Public Namespace Secrets still
serve other callers. The [storage amendment](https://github.com/openclaw/openclaw-enterprise/pull/7939)
proposes a separate change to the Secret Driver contract.

## Qualify OpenShell-owned Gateway credentials

Follow the [operator authority decision](../rfcs/20261126-credential-source-consolidation.md#openshell-owned-gateway-credentials)
with Kubernetes Compute and the paired
OpenShell Sandbox and Credential Proxy.

1. In controller composition, qualify the selected OpenShell owner for Gateway
   bindings and Slack only when its Backend configures `operatorTls`. Worker
   uses that same installed owner. In Helm, require its separate operator mount
   before accepting deployment or provisioning. API directory lookup can use
   its own certificate independently. Keep owner maintenance separate. The shared
   qualification check must not extend export to Envoy or change model support.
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

## Authenticated channel proxy

Bind the upstream Basic credential by Source ID. Pin the selected OCC
TokenService instance in the revision. Recheck permission before managed
launch, including reuse of the Envoy slot. Reject incompatible proxy settings
before upgrade stops an affected Agent.

Verify denied Deploy creates no revision. Exercise replacement on redeploy.
When withdrawal finds a staged copy, verify the route drains and the slot
clears before withdrawal completes. A Gateway startup check alone cannot
prove Envoy used the credential.

## Guided provisioning

Submit the Slack team Preset with its fixed model Source. Verify that OCC
accepts the guided request and Worker admits a revision. If access or model
policy changes before execution, verify that resumed work refuses the write.
