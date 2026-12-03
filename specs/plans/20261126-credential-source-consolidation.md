---
rfc: ../rfcs/20261126-credential-source-consolidation.md
---

# Replace public Namespace Secrets with Credential Sources

[Gateway and proxy delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
moves authenticated channel egress to Sources. This removes the last
Namespace Secret caller of `withValue`.
[Shared storage](https://github.com/openclaw/openclaw-enterprise/pull/7939)
then removes the nested store. Both steps leave public Namespace Secrets
available to callers that still need them.

## Remaining retirement work

As part of Credential Source consolidation, remove each obsolete Driver
operation when its last caller switches. The [storage amendment](../rfcs/20261203-secret-driver-storage.md)
defines the five operations that remain. The first two tasks can proceed
independently.

1. **Legacy egress.** [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413)
   retires the sender. After it lands, remove `readCredentialInput` from the
   contract, Kubernetes adapter, registration checks and conformance suite.
   Drop unused versioned read types and fixtures with it.
2. **Configuration and Harness.** Replace direct Secret bindings in admission,
   Presets, provisioning, import and repair. Keep Slack IDs in Configuration.
   The Strands preview still needs a separate delivery decision. Once no
   supported caller projects a public Secret, remove `resolve` and retire the
   old projection path when its revisions stop.
3. **Cleanup.** Check redeployment before upgrade stops an Agent. Block new
   public writes and bindings, settle queued work and retire affected revisions.
   Users recreate credentials as Sources. Delete each old value through its
   original Driver using the recorded backend identity. Verify that uncertain
   cleanup keeps the record for retry and blocks schema removal. Check each
   selected backend before removing its cleanup path.
4. **Public removal.** Drop the public Driver inputs and receipt, Console
   inventory, CRUD and permission routes, IAM grants, generated contracts and
   dependent database records and schema. Verify that the Console offers one
   Source inventory and creation flow, and that the old routes are gone.
   Exercise Namespace teardown, Source and Client rotation, and Compute copy
   cleanup. Preserve internal material and audit history.

## Qualify OpenShell-owned Gateway credentials

Follow the [operator authority decision](../rfcs/20261126-credential-source-consolidation.md#openshell-owned-gateway-credentials)
within the development preview with Kubernetes Compute and the paired
OpenShell Sandbox and Credential Proxy.

1. In controller composition, qualify the selected OpenShell owner for Gateway
   bindings and Slack only when its Backend configures `operatorTls`. Worker
   uses that same installed owner. Keep owner maintenance separate. The shared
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
