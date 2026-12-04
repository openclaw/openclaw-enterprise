---
rfc: ../rfcs/20261126-credential-source-consolidation.md
---

# Replace public Namespace Secrets with Credential Sources

<a id="gateway-delivery-and-guided-provisioning"></a>

[Slack Channels](https://github.com/openclaw/openclaw-enterprise/pull/7478)
use Credential Sources. [Dedicated Gateway startup](../../docs/reference/drivers/kubernetes-compute/gateway-credentials.md)
supports static Sources from both OCC and OpenShell. The Worker authorizes the
read and Compute stages a copy for one revision. A managed redeploy picks up a
replacement value.

## Remaining work

At [`0cfe064cb`](https://github.com/openclaw/openclaw-enterprise/commit/0cfe064cb7dfe28d83d4c6c2c1737021cc1a827a),
the following work remains. Retire the public resource after the last caller moves.

- [ ] **Channel proxy accounts.** [#8150](https://github.com/openclaw/openclaw-enterprise/pull/8150)
  lets an Agent use a proxy account from either TokenService. Only Envoy
  should receive the value for this binding. Verify denial, replacement on
  redeploy and cleanup.
- [ ] **Internal storage.** After the Channel proxy change, [#8190](https://github.com/openclaw/openclaw-enterprise/pull/8190)
  moves TokenService to the top-level Secret Driver methods. Keep `resolve`
  while workloads still project public Secrets. The
  [storage RFC](../rfcs/20261203-secret-driver-storage.md) also requires the
  final cleanup below.
- [ ] **Models.** [#8193](https://github.com/openclaw/openclaw-enterprise/pull/8193)
  covers direct delivery of static keys to Embedded OpenClaw. Require a
  Credential Proxy for production Dedicated models. [#8191](https://github.com/openclaw/openclaw-enterprise/pull/8191)
  covers the managed stock Strands Box launcher. The [Strands plan](20261118-strands-box.md)
  tracks the proposed development receiver exception, dedicated-key mode and
  live checks. Reject unsupported placements before deployment.
- [ ] **Configuration and provisioning.** Move remaining environment bindings
  and their Console, CLI, Preset and Worker callers to Sources. Check saved
  drafts and resumed provisioning. Track
  [ServiceAccount references](https://github.com/openclaw/openclaw-enterprise/pull/7347)
  separately.
- [ ] **Retirement.** Once no caller needs a public Secret, settle affected
  revisions and remove obsolete values through their original Driver. Confirm
  deletion before dropping ownership records. Retain enough state to retry if
  deletion is uncertain. Remove public Secret controls, routes, permissions,
  storage references, schema and `resolve`. Verify Namespace deletion and
  Source management. Preserve private Source and Client values and any
  revision copies still in use.

## Gateway verification

[#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486) checked
OpenShell export and Worker staging with a Kubernetes fixture. An earlier live
Gateway run checked replacement on redeploy and cleanup. Workspace DNS blocked
full Agent readiness. Verify the combined Helm installation with a real Gateway
and an OpenShell-owned Source.

### Qualify OpenShell-owned Gateway credentials

Follow the [operator authority decision](../rfcs/20261126-credential-source-consolidation.md#openshell-owned-gateway-credentials)
with Kubernetes Compute and the paired
OpenShell Sandbox and Credential Proxy.

1. Use the installed TokenService in both processes. For OpenShell, mount the
   existing `operatorSecretName` in the API and Worker and use the same
   `operatorTls` paths. Verify the chart keeps this Secret separate from
   management and out of Agent Pods. Explain the expanded Worker access on
   upgrade. Leave upstream proxy authorization unchanged.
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

### Guided provisioning

Submit the Slack team Preset with its fixed model Source. Verify that OCC
accepts the guided request and Worker admits a revision. If access or model
policy changes before execution, verify that resumed work refuses the write.
