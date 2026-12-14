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

[Channel proxy accounts](../../docs/reference/agents/network-proxy.md) also use
Sources from either owner ([#8150](https://github.com/openclaw/openclaw-enterprise/pull/8150)).
Only Envoy receives the value for this binding.

OCC TokenService uses the [Secret Driver](../../docs/reference/drivers/secret.md)
directly for Source and Client values ([#8190](https://github.com/openclaw/openclaw-enterprise/pull/8190)).
OpenShell keeps custody of its own Sources. OCC reads the owning TokenService
from the [Source record](../../docs/flows/token-service-static-custody.md#1-select-the-owner).
The database no longer links Sources to public Namespace Secrets.

[Embedded OpenClaw](../../docs/reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw)
uses a static model Source ([#8193](https://github.com/openclaw/openclaw-enterprise/pull/8193)).
The shared test Pod can read the key. Verify a native model turn and restart separately.

[Gateway Configuration bindings](../../docs/reference/configuration/secrets.md#secret-bindings)
now select Sources in the [API contract](https://github.com/openclaw/openclaw-enterprise/pull/8194)
and [Console, provisioning and deployment](https://github.com/openclaw/openclaw-enterprise/pull/8195).
Keep ordinary Slack user and channel IDs in Configuration.

[ServiceAccounts](../../docs/reference/service-accounts.md) now store the issued Source ID.
[#7347](https://github.com/openclaw/openclaw-enterprise/pull/7347) removed manual Secret attachments.

## Development mode

[#8460](https://github.com/openclaw/openclaw-enterprise/pull/8460) adds
[per-deployment consent](../rfcs/20261205-development-mode.md). The
[deployment reference](../../docs/reference/agents/deployment.md#development-mode)
lists the three conditions.
[#8233](https://github.com/openclaw/openclaw-enterprise/pull/8233) lets plain
Kubernetes Codex and the default Strands receiver use a static Source with
consent. A separate Gateway never receives that Harness binding.

- **Admission.** The SSH deployment test refuses a credential-free Embedded
  Agent until the deployer opts in. The Console test does the same for Codex
  without a Sandbox. PostgreSQL cases cover a shared webhook, the copyable Git
  broker token and an isolated Gateway that needs no opt-in.
- **Retries and changes.** First deployment and guided creation reject a changed
  choice on replay. The Worker refuses a queued interceptor revision if the
  Installation switches to the direct receiver. The original owner can finish
  cleanup. Revoking Source access also blocks launch. Opting in cannot authorize
  a renewable credential for direct delivery.
- **Limits.** The Worker cases use real PostgreSQL and controlled runtime
  services. Verify isolation in a confined Box before relying on the stock
  interceptor. A failed Proxy request must never select direct delivery.

## Public Secret retirement

- [x] [Model bindings](https://github.com/openclaw/openclaw-enterprise/pull/8235)
      select a Credential Source. Direct startup accepts only static Sources.
      If Agent tools can read the value, the deployer must select
      [development mode](../../docs/reference/agents/deployment.md#development-mode)
      for that deployment.
      Plain Kubernetes Codex receives its key in the Harness. A separate Gateway
      never receives that binding. A Proxy refusal cannot switch to direct delivery.
- [x] [Remove the public resource](https://github.com/openclaw/openclaw-enterprise/pull/8237).
      The Console, CLI, API, IAM and database no longer expose Namespace Secrets.
      The [storage amendment](../rfcs/20261203-secret-driver-storage.md) leaves five
      internal Driver operations. No caller needs `resolve`. Device login has its
      own identifier schema and keeps existing session IDs.

Users must recreate old credentials as Sources and update bindings. OCC does
not import values or translate grants.

**Cleanup still belongs to the preceding release.** Stop new writes, settle
queued work and retire affected revisions. Delete each obsolete value through
the original Driver while its record still identifies the owner. If ownership
or deletion is uncertain, retain the record and retry. The retirement migration
refuses to run while records remain. It preserves internal Source and Client
storage. Compute owns each delivery copy until the workload retires.

## Remaining work

PostgreSQL checks cover a populated upgrade, use of a retained Source and
Namespace deletion after cleanup. Separate runtime checks remain.

- Verify native startup, denial and renewal for
  [managed stock Strands Box](https://github.com/openclaw/openclaw-enterprise/pull/8191).
  The older interceptor supplies a placeholder to the child. Confirm its
  supported static input before release.
- Verify the combined deployment as described below. A staged copy alone
  does not establish a provider turn.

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
   upgrade.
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
