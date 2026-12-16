---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Share sandbox network policy across OpenShell and Strands Box

- **ID** RFC-20261215-shared-sandbox-network-policy
- **Created** 2026-12-15
- **Review and implementation** [#8805](https://github.com/openclaw/openclaw-enterprise/pull/8805)
- **Implementation plan** [TASK-0057](../plans/0057-shared-sandbox-network-policy.md)

## Summary

An Installation administrator should be able to use one network policy with
OpenShell and Strands Box. Use `binary: "/**"` for all processes in one Agent's
sandbox. Require each selected Driver to enforce the complete request.
Keep permission to reach a destination separate from permission to send credentials.

## Motivation

Today an administrator must repeat managed destinations in Box settings.
The [Box contract](20261208-strands-deployment-policy.md#driver-contracts)
and [deployment grants](20261207-sandbox-deployment-network-grants.md)
also use a separate Agent selector. A repository user can get a different
result for the same metadata request depending on the executable and Sandbox.
This proposal replaces those decisions. It keeps the existing owners of
[Agent policy](../../docs/reference/sandbox-policies.md) and credential approval.

## Goals

1. Give editors a consistent preview, save and deployment result.
2. Enforce each request and destination with the selected Sandbox and Credential Proxy.
3. Preserve authority across deployment, renewal, withdrawal and restart.

Box live updates, arbitrary TCP and TLS passthrough are outside this proposal.
OpenShell retains its transport and eligible live updates.

## Proposal

The dashed arrows show how the proposed checks combine at deployment.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Access["<b>Ordinary access</b><br/>Defaults and allowed<br/>Agent additions"]
  Managed["<b>Managed requests</b><br/>Source and repository<br/>permissions"]
  Check["<b>OCC admission</b><br/>Narrow protected ports<br/>Reject conflicts"]
  Revision["<b>Agent revision</b><br/>Freeze allowed requests"]
  Sandbox["<b>Sandbox</b><br/>Enforce destinations"]
  Proxy["<b>Credential Proxy</b><br/>Check each request"]
  Access -.-> Check
  Managed -.-> Check
  Check -.->|both Drivers can enforce| Revision
  Revision -.-> Sandbox
  Revision -.-> Proxy
  classDef input fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef runtime fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Access,Managed input
  class Check gate
  class Revision state
  class Sandbox,Proxy runtime
```

### Authorize requests before combining them

OpenClaw Control Plane (OCC) checks ordinary additions against the Installation
ceiling. Defaults grant access independently. A ceiling for curl cannot grant
whole-Agent access. A whole-Agent rule overlaps a curl rule.

For a model preset or direct API Connection Template, check both Agent and
deployer access to the Source. Require no ordinary grant or endpoint entry.
Remove the protected port from every matching exact addition in the compiled
policy, in either edit order. Keep other ports, unrelated defaults and the
saved additions intact. For example, a Responses binding can restrict 443 to
`POST /v1/responses` and leave 8443 unchanged. Reject covering wildcards,
ambiguous defaults and combinations the Drivers cannot enforce.
Inject a credential only when the binding, host, port, method, path and
header match. Keep the native transport and placement checks of each Proxy.
This proposal does not require every Proxy to enforce HTTPS or reject every
stale or misplaced placeholder. A placeholder alone grants no authority.
Withdrawal must still stop substitution of the withdrawn credential.

Use shared repository admission for OpenShell and managed stock Box with its
Credential Proxy. Omission enables anonymous Git clone and fetch unless a rule
conflicts. An explicit `[github-public-git]` rejects a conflict. An empty list
disables the default. Only managed Git can share that route. Check the App,
Source and Installation, Namespace and Agent limits for each managed operation,
even when anonymous Git is off.

Read or Write access permits the exact credential-free metadata request
`GET https://api.github.com/repos/{owner}/{repo}` from any executable without
a ceiling entry. That exception cannot authorize additions. Keep Actions storage
downloads GET-only, without token injection, for `/usr/local/bin/gh` on OpenShell
and `/**` on Box. Honor the deployment grant opt-out for new grants.

### Enforce destinations at each connection

Permit an exact name to resolve to a private address, including after a DNS
change. A literal permits only its canonical address. A wildcard matches one DNS
label and public addresses only. Always deny metadata, loopback, link-local and
protected infrastructure. Check both the requested name and the address used
for the connection.

An exact addition cannot extend a wildcard ceiling to private addresses. OCC
checks each port against the exact host and executable in the ceiling. It
records the remaining ports under `publicOnlyAdditions` in the approved
snapshot, by grant ID. A Sandbox must retain and enforce that restriction.
A later broader ceiling cannot remove it during recovery. If the ceiling
removes private authority, refuse the handoff. Refuse policies that need more
than 262,144 public-only subranges before allocating the excess.

Kubernetes Compute owns the protected cluster ranges. Expose them through
`drivers.compute.configuration.network.excludedCidrs` independently of channel
enablement. Use the [existing cluster inventory](../../docs/reference/drivers/kubernetes-compute/channel-egress.md#configuration)
for Pod, Service and node addresses, including public node addresses. Preserve
channel exclusions. Do not accept a second inventory in Box policy. Compute
records a digest of the sorted ranges at admission. A change prevents execution
even if the Worker has not created the first Pod. Cleanup remains available.

Derive Box Pod egress from admitted routes. Permit public ranges on hostname
ports and specific address and port pairs for literals and private answers to
exact names. Keep DNS, control-plane and Gateway access and ingress isolation.
Box must still check each connection when Pod rules overlap. If a provider
cannot enforce a required check, refuse the affected policy.

### Share private addresses on a Box Pod

The original [Box implementation](https://github.com/openclaw/openclaw-enterprise/pull/8805)
required every eligible exact name on a port to resolve to each private
address on that port. This prevented a stock Box Agent from using a private
HTTPS service and the public model endpoint together on port 443.

Allow distinct DNS answers. Kubernetes grants each private IP address and
port to the whole Pod. If another approved exact name on that port starts
resolving to the address, Box can connect before the next Worker refresh.
This also applies to an address permitted by a literal. Operators must trust
the DNS for each name approved for private access on that port.

New private address and port pairs require a policy refresh. Remove a pair
when no eligible DNS answer or literal still requires it. Wildcards and
exact additions authorized only by a wildcard remain public-only. Keep
protected destinations blocked and check the hostname, TLS and credential
binding on each applicable request. OpenShell does not change.

## Interface changes

### APIs

Keep the [existing operations](../../docs/flows/agent-sandbox-policy.md).
Accept an omitted binary only in Agent addition inputs and Installation YAML.
Expand omission before preview, authorization and storage. Return explicit
selectors, executable support and preview restrictions. Reject stale versions
without changing saved or running policy.

### IAM

No changes. Keep SandboxPolicy permissions and identity subjects.

### Database entities

Require explicit binary selectors in ceilings, saved policies, generated grants
and executable revisions. Reject network `subject`, even alongside `binary`.
Keep immutable history. Do not convert old records.

### Driver contracts

- Both Sandbox Drivers accept `policy.networkPolicies`. Expand each named
  rule into grants for each binary and destination. An empty rule list grants
  no custom defaults. Reject empty binary lists, null selectors and legacy
  `policy.network` settings, including egress modes.
- OpenShell retains executable paths and patterns. Box accepts only `/**`.
  Generate `net:connect` and `http:request` checks for credential-free HTTP and
  HTTPS independently of port, from 1 through 65535. Box terminates HTTPS.
- Remove `supportsAgentSubject`. Check `distinguishesExecutable`,
  `supportsNetworkPolicy` and `supportsBindingRequest` where applicable.
  A selector alone identifies neither a Driver nor permission to use a credential.
- Remove the blanket credential transport refusal and the
  `rejectsStaleAndMisplacedPlaceholders` capability requirement. A Proxy must
  still qualify each request and prevent substitution outside its binding.
- Compute must check the frozen policy before publication. Recheck continuing
  authority on recovery and renewal. Withdrawal must never restore unrestricted
  access on a running revision.

## Simplifications

Translating a second selector at the Box boundary would retain two storage
formats and two sets of overlap rules. One selector removes that translation.
Deriving Pod rules from admitted routes also removes the operator's choice
between two egress modes. A single Pod allowlist cannot enforce per-request
credential permissions or distinguish two names that resolve to one address.

## Acceptance Criteria

Use the [verification matrix](../plans/0057-shared-sandbox-network-policy.md#verification)
with disposable PostgreSQL, Kubernetes with enforced NetworkPolicies, both real
Sandbox Drivers, controlled destinations and test credentials.

- **AC-1 (goal 1)** An authorized editor previews and saves omitted and explicit
  selectors through the API and Console. Compare reads, stored policy and the
  deployed revision. Verify stale, unsupported and over-ceiling edits change nothing.
- **AC-2 (goal 2)** From each Agent, verify HTTP and HTTPS on standard and
  alternate ports, exact names, literals, wildcards and changed DNS answers.
  Deny prohibited addresses, unlisted ports and deeper names. Verify Pod isolation.
  On stock Box, deploy a private HTTPS service alongside the public model
  endpoint on 443. Verify reuse of an allowed address after a DNS change,
  refresh for a new address and removal of obsolete addresses. Deny private
  access through a wildcard and an exact addition under a wildcard-only ceiling.
- **AC-3 (goal 2)** Exercise both credential edit orders, other ports, missing
  Source access, anonymous and managed Git, metadata from curl and Node, and the
  Actions opt-out. Observe allowed and denied requests and absence of unintended
  injection at controlled destinations.
- **AC-4 (goal 3)** Compare applied policy after live apply, redeployment,
  renewal, withdrawal and restart. Verify preflight refuses incompatible work
  until the original Worker retires it.

## Delivery and verification

Release the changes together. Preflight must flag old selectors, Box endpoint
settings and changes to private DNS access, anonymous Git defaults and metadata
access. Block activation while incompatible work needs execution or cleanup.
Use the original Worker to retire it and deploy fresh revisions from reviewed
settings. A restart must never widen a grant.

The [implementation](https://github.com/openclaw/openclaw-enterprise/pull/8805)
connects the shared selector to [Agent policy](../../docs/reference/sandbox-policies.md),
the selected Drivers and PostgreSQL. The decision remains under review.
The [Box amendment](https://github.com/openclaw/openclaw-enterprise/pull/8867)
allows [private addresses on shared ports](../../docs/reference/drivers/strands-box.md#private-addresses-on-shared-ports).
The [Agent workflow check](../../tests/integration/postgres-staged-strands-credential-binding.test.ts)
uses PostgreSQL, controlled DNS answers and a Kubernetes fixture to verify
deployment, reuse and withdrawal. It does not send HTTPS traffic.

The revised contract permits managed delivery, recovery and renewal with
the following [provider limits](../../docs/reference/drivers/credential-proxy.md#limits).
An operator who needs a transport guarantee must prevent plaintext requests
from reaching the credential route or avoid that configuration. Port 443
alone does not guarantee encryption.

- OpenShell 0.1.11 substituted a synthetic credential on both plaintext HTTP
  and HTTPS for an approved request to port 443. The receiver recorded no
  request for the denied path.
- Strands Box 0.3.3 refused plaintext injection on the bound route. Its native
  gateway forwarded opaque placeholders unchanged on other allowed routes.
  The request policy cannot inspect headers to reject them.

### Verification results

The [required checks on `2a7d1ba08`](https://github.com/openclaw/openclaw-enterprise/actions/runs/49670792419/job/152998686651)
passed under the revised contract. The next push superseded First Agent Smoke.
Review then added checks for Plugin authority at handoff, credential renewal
after a change to cluster exclusions, and withdrawal under the original
address limits. OpenShell admission at `3330e6c36` checks the combined
serialized policy, including the Workspace route and filesystem settings.
Both Harnesses accepted 262,144 bytes and refused 262,145 bytes in controlled
serialization checks. The Gateway checks the actual policy again at delivery.

[Earlier CI at `15dd6a5c6`](https://github.com/openclaw/openclaw-enterprise/actions/runs/49443510503)
tested merge commit `8cbe03147`. Static checks, PostgreSQL migrations, four
k3d fixture lanes, First Agent Smoke and Images and Packaging passed. All 175
startup preflight cases passed. Seven test lanes and the required aggregate
failed. Managed success cases and checks that expect later errors stop at the
provider refusals. First Agent Smoke used a simulated model.

- **AC-1.** The installed OpenShell API and Console at `1f91cb88b` stored
  explicit selectors, refused stale saves and retained the same PostgreSQL
  version across controller restart. These checks preceded the transport refusal.
- **AC-2.** A native OpenShell Sandbox enforced distinct public and private port
  ranges on one name. Both native gateways reached controlled HTTP and HTTPS
  listeners. The Box DNS refresh test used real DNS with a simulated Kubernetes
  client. Before the [Box amendment](#share-private-addresses-on-a-box-pod),
  it denied an unrefreshed name at another route's private pin.
- **AC-3.** Anonymous Git clone and fetch passed on OpenShell with the default
  and failed with `[]`. The control plane verified a read-only GitHub App
  assignment. The earlier scope blocked managed requests before deployment.
  Repeat the managed cases against the revised contract.
- **AC-4.** PostgreSQL checks covered retirement with the previous Worker and
  preserved history. A changed cluster inventory refused first execution of a
  queued Box revision. Live OpenShell updates retained public-only ports.

#### Stock Box qualification

The dedicated-key installation ran controller `85f5f48f4` on an isolated
Kubernetes 1.35.9 guest with PostgreSQL. The installed API rejected a
curl-only scope and an over-ceiling rule. The Console saved whole-Agent
access and rejected a stale second tab. Both the API and PostgreSQL returned
the explicit selector. Restarting the API and Worker preserved the version 7
grant and the ceiling. Removing the test grant left version 8 empty.

A separate Box process followed an exact hostname to two private addresses
on port 8080. At each address, the wildcard, an unlisted port and an excluded
alias failed. This check did not exercise Worker refresh of Pod egress.

The process inside Box and its child passed the filesystem and identity
comparison with AppArmor and seccomp enforced. They saw placeholders and
could not read the disposable key held by the launcher. Only the approved
HTTPS request delivered the synthetic marker to the test receiver. Plain HTTP and a different path returned 403.
A separate stock process verified TLS to the model service without credentials
and received 401.

The installed admission guard matched the exact tenant, image and ReplicaSet
creator. The RBAC and NetworkPolicy controls passed. With the RuntimeClass
exemption off, Restricted admission denied the unmasked Pod.

On native Kubernetes at `479a336a4`, two synthetic revisions reached the
expected model authentication failure. A dedicated-key stock Box Agent then
activated on its first attempt and completed a real model turn. Both Pods
became ready within 28 seconds with the default timeouts and no restarts.
The operator retired the workload and restored Restricted admission.

Managed stock Box at `353351650` served a fresh real model challenge
without operator endpoint entries. The [network scenario](../../docs/testing/sandbox-network-policy.md)
passed at `353351650` and `d57b28941`. Saving the expanded policy left the
running revision unchanged. The additional requests reached the controlled
listeners only after Stop and redeployment. Neither listener received a credential.

See [PR evidence](https://github.com/openclaw/openclaw-enterprise/pull/8805)
for the tested controllers and remaining [verification matrix](../plans/0057-shared-sandbox-network-policy.md#verification).
Managed repository delivery requires its own live qualification.
