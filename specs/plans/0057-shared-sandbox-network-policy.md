---
rfc: ../rfcs/20261215-shared-sandbox-network-policy.md
---

# Share network policies across OpenShell and Strands Box

- **ID** TASK-0057
- **Delivery status** In progress. See [implementation and verification](../rfcs/20261215-shared-sandbox-network-policy.md#delivery-and-verification).
- **Owner** OpenClaw Control Plane (OCC), Sandbox and Credential Proxy Drivers
- **Source baseline** [`1e6edef875`](https://github.com/openclaw/openclaw-enterprise/tree/1e6edef875094278f2e2ad7dc068fefe2d8d31f9)

## Problem and decision

Use OpenShell's `networkPolicies` YAML and one set of authorization rules for both Sandbox Drivers in OpenClaw Enterprise (OCE).
Replace `subject: "agent"` with `binary: "/**"` in [request matching](../../packages/contracts/src/deployment-request-match.ts) and [deployment grants](../../packages/contracts/src/sandbox-deployment-network.ts).
This selector covers every process in one Agent's sandbox. Strands Box cannot distinguish executables and must reject a curl-only rule.

## Scope

Remove `subject` from network policy throughout OCE. Preserve identity and access management subjects, [SandboxPolicy](../../docs/reference/sandbox-policies.md) permissions and immutable Agent revisions.
Keep OpenShell's transport and live updates. Defer arbitrary TCP, TLS passthrough and live updates on Strands Box.

This replaces the [Strands subject requirement](../rfcs/20261208-strands-deployment-policy.md#driver-contracts) and changes the [deployment grant contract](../rfcs/20261207-sandbox-deployment-network-grants.md).
Submit these [Driver contract changes for RFC review](../../docs/contributing/rfcs.md) before coding.

## Contract

### One selector for each grant

An Installation administrator supplies this fragment under `drivers.sandbox.configuration`. Each named rule grants ordinary network access by default.

```yaml
policy:
  networkPolicies:
    - name: documentation
      binaries: [{ path: "/**" }]
      endpoints:
        - host: docs.example.com
          ports: [443, 8443]
    - name: status
      endpoints:
        - host: status.example.com
          ports: [80]
```

Omitted `binaries` means one entry with `path: "/**"`. Expand each binary and destination into one grant. Preserve specific OpenShell paths and patterns.
Box accepts only `/**`. Reject empty lists of binaries, null selectors and conflicting input. An empty `networkPolicies: []` grants no custom defaults.

An authorized editor replaces the Agent's additions at the reviewed version with `PUT /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/networking`.

```json
{
  "expectedVersion": 3,
  "additions": [
    { "id": "catalog", "host": "catalog.example.com", "ports": [{ "from": 8080, "to": 8080 }] }
  ]
}
```

Only YAML and Agent addition inputs allow omission. OCC supplies `/**` before preview, ceiling checks and save. Store and return the explicit selector.
Require selectors in ceilings, generated grants and revision snapshots. Reject `subject`, even alongside `binary`, and malformed or missing stored selectors.
Do not add a legacy reader or convert records.

### Keep access and credential approval separate

Installation defaults grant access. `sandboxNetworkPolicyCeiling` limits ordinary Agent additions and grants nothing by itself. Check each grant against its own authority before merging.
For the catalog example, a ceiling for `/usr/bin/curl` cannot authorize `/**`. For overlap checks, `/**` includes curl.

Remove the [Box endpoint check](../../apps/controller/src/drivers/sandbox/strands-box/model.ts) for managed Sources. Do not move the list to the Proxy or copy it into ordinary defaults.
As on [OpenShell](../../docs/reference/sandbox-policies.md#authority-and-admission), a preset or Connection Template approves the model or direct API request.
Require Agent and deployer permissions on the Source. No ordinary grant or ceiling entry is necessary. Inject only when the binding, host, port, method, path and header match. Retain each Proxy’s native transport checks.

Reuse `replaceSavedL4Port` and `stripPortFromRanges` in [OCC admission](../../packages/occ/src/agent-deployment-admission.ts) for both Drivers, regardless of edit order.
For model and direct API bindings, remove the protected port from every exact saved addition for that host in the compiled policy. Retain only approved requests on that port.
For a saved `api.openai.com` rule on 443 and 8443, a Responses-only binding restricts 443 to `POST /v1/responses`. Keep 8443 and the saved rule unchanged. Show the restriction in preview.
Retain [OpenShell's conflict checks](../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts). Reject covering wildcards, ambiguous overlaps and unenforceable combinations. Preserve unrelated Installation defaults.

### Derive GitHub routes from repository policy

Use [shared GitHub admission](../../apps/controller/src/composition/github-repository-admission.ts) on OpenShell and managed stock Box with its Credential Proxy. Neither requires GitHub endpoint entries.

- **Public Git.** Omit `sandboxNetworkPolicyDefaults` for [anonymous clone and fetch](../../docs/reference/repository-credentials/public-git-reads.md) unless an operator rule conflicts. `[]` disables optional defaults. `[github-public-git]` rejects conflicts. Only managed Git may share `github.com:443`. This default grants no push or API access. Changes apply at deployment.
- **Managed Git and API.** For selected repositories, enforce App, Source, [Installation, Namespace and Agent limits](../../docs/reference/sandbox-policies.md#repository-network-policy) per operation. These grants work with public Git off. An ordinary host rule cannot authorize token use.
- **[Public repository metadata](../../docs/reference/repository-credentials/access-levels.md#public-repository-metadata).** On both Drivers, each repository's Read or Write grant permits the exact `GET /repos/{owner}/{repo}` on `api.github.com:443` for `binary: "/**"`. No network ceiling entry is required. OCC injects no credential.
- **Actions.** Keep [GET-only downloads](../../docs/reference/repository-credentials/access-levels.md#github-actions-download-egress) scoped to `/usr/local/bin/gh` on OpenShell and `/**` on Box. Never send the GitHub token to storage. Honor `policy.deploymentNetworkGrants: false` for new grants.

### Enforce the same destination limits

As in [OpenShell](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-supervisor-network/src/proxy/destination.rs#L140-L160), an approved exact hostname may resolve to a private IP, including after a DNS change. An exact IP grant permits only that canonical address.
This intentionally relaxes Box's public mode. No separate private range approval is required. [DNS wildcards](../rfcs/20261207-sandbox-wildcard-grants.md) authorize public addresses only and never match IP literals.
Always deny outbound grants to cloud metadata, loopback, link-local addresses and protected infrastructure, even through an exact rule.

On Box, permit credential-free HTTP and HTTPS on specified ports from 1 through 65535. Check the port independently of the protocol.
Generate `net:connect` and `http:request` permissions. Check the hostname and [resolved address before dialing](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/docs/design/egress.md#L94-L105).
Box still [terminates HTTPS](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/docs/design/decisions.md#L740-L751). Reject unsupported settings such as `tls: skip` or `protocol: tcp`.

Replace both `egressMode` values with Kubernetes NetworkPolicies derived from admitted routes. For hostname rules, allow public ranges on the specified ports.
For IP literals and private answers to exact names, allow only the specific addresses and ports. Refresh DNS pins before permitting a new private address.
Retain cluster exclusions, DNS, control-plane and Gateway access, and ingress isolation. Box must check each connection even when Pod allowances overlap.

## Implementation

1. **Unify the contract.** Extract the [OpenShell schema](../../apps/controller/src/drivers/sandbox/openshell/driver.ts) into [contracts](../../packages/contracts/src/sandbox-policy.ts).
   Replace [Strands options](../../apps/controller/src/drivers/sandbox/strands-box/options.ts) and update the [profile renderer](../../scripts/render-installation-profile.ts), examples and fixtures.
   Reject `policy.network` and its former fields. Remove mode-specific hashes and adoption exceptions.
2. **Remove the second selector.** Use `ANY_EXECUTABLE` in [deployment matches](../../packages/contracts/src/credential-deployment.ts), defaults, injection rules and integration grants.
   Remove `supportsAgentSubject`. Require the [Sandbox and Proxy](../../packages/contracts/src/deployment-policy.ts) to accept the full rule through `supportsNetworkPolicy` and `supportsBindingRequest` where applicable.
   Keep `distinguishesExecutable` and prevent credential substitution outside approved bindings. Universal rejection of stale or misplaced placeholders is outside this plan. Never infer the Driver or a credential exemption from `/**`.
   Update [OCC admission](../../packages/occ/src/agent-deployment-admission.ts), [Plugins](../../packages/occ/src/plugin-credential-bindings.ts), [GitHub](../../apps/controller/src/drivers/repo/github/access/registry.ts), Actions downloads and Compute's publication check.
   Replace the curl selector in [OpenShell admission](https://github.com/openclaw/openclaw-enterprise/blob/0b9b1f0b6e94bb97ee81663ea174a555a0870bed/apps/controller/src/drivers/sandbox/openshell/repository-admission.ts) and [staging](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts). Exempt only the derived metadata GET from `sandboxNetworkPolicyCeiling`.
   Update [PostgreSQL constraints](../../migrations/0133_sandbox_wildcard_grants.sql) in a new migration. Enforce the same selector rules when reading executable revisions.
3. **Compile and enforce.** Update [Box admission](../../apps/controller/src/drivers/sandbox/strands-box/model.ts), [route generation](../../apps/controller/src/drivers/sandbox/strands-box/config.ts) and [Pod policies](../../apps/controller/src/drivers/sandbox/strands-box/provisioning.ts).
   Remove endpoint and mode checks from [startup](../../apps/controller/src/composition/installation-config.ts), [public Git defaults](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts), [repository access](https://github.com/openclaw/openclaw-enterprise/blob/0b9b1f0b6e94bb97ee81663ea174a555a0870bed/apps/controller/src/drivers/sandbox/strands-box/repository-admission.ts) and [renewal](../../apps/controller/src/composition/token-service.ts).
   Recheck permissions on renewal and recovery. Never expand a frozen grant. Withdrawal must not restore a broad rule on a running revision.
4. **Connect the API and Console.** Reuse [preview, save and deploy](../../packages/occ/src/sandbox-policy.ts). Show “Whole Agent” by default in the [editor](../../apps/controller/src/console/agents/sandbox-policy.mts).
   Offer executable selection only where supported. Preserve edit permissions and version checks. A stale save leaves the policy unchanged.
   Replace blanket refusals for protected additions with the combined policy check at preview, save and deploy. Box applies saved changes at the next deployment.
   Recheck authority at deployment and recovery. Freeze the approved rules in the revision. Update OpenAPI, both Driver references and the [policy flow](../../docs/flows/agent-sandbox-policy.md).

Release together. Preflight must flag incompatible state and changes to private DNS access, Box endpoints, public Git defaults and whole-Agent metadata access.
Retire affected workloads with the original Worker. Preserve history. Block activation while incompatible state needs execution or cleanup. Deploy fresh revisions from reviewed settings. Never widen an old policy during restart.

## Verification

The [RFC verification results](../rfcs/20261215-shared-sandbox-network-policy.md#verification-results)
record the completed checks and identify the tested revisions. The API,
Console, PostgreSQL, native networking and retirement checks cover parts of
the matrix below. Seven test lanes and the required aggregate failed on
[implementation head `15dd6a5c6`](https://github.com/openclaw/openclaw-enterprise/actions/runs/49443510503).

A dedicated-key Box Agent completed a real model turn on native Kubernetes
at `479a336a4`. Repeat the managed deployment, renewal, withdrawal, GitHub
and Plugin checks against the revised scope with disposable Kubernetes,
enforcing NetworkPolicies, PostgreSQL, controlled destinations and test
credentials. Review the [provider limits](../../docs/reference/drivers/credential-proxy.md#limits)
before assigning a real credential.

| Required outcome           | Proof through the supported workflow                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One selector               | Save omitted and explicit `/**` inputs. Compare preview, API readback, database, deployment and restart. Check model, Plugin and GitHub grants and injection rules.                                                      |
| No unintended access       | Try a curl-only ceiling with the request above, a stale version and a specific binary on Box. Confirm each refusal leaves saved and running policy unchanged.                                                            |
| Matching destination rules | Deploy shared rules on both Drivers. Verify HTTP on 80 and 8080, HTTPS on 443 and 8443, a literal IP and a wildcard. Deny an unlisted port, a deeper DNS label and a prohibited DNS answer.                              |
| Private destinations       | Resolve an exact name and a wildcard match to the same private IP and port. Only the exact rule works. Change DNS, verify refresh and deny protected addresses for both.                                                 |
| Credential scope           | Deploy without endpoint entries. Try both edit orders. Verify the restricted port, other ports, unchanged saved rule, wildcard refusal, denied Source and no public credential injection.                                |
| GitHub                     | With no other grant, public clone succeeds by default and fails with `[]`. With `[]`, verify managed Git and API scope, the Actions opt-out, renewal and withdrawal.                                                     |
| Repository metadata        | With an empty ceiling, curl and Node can GET the approved public repository’s metadata without token injection. Verify this grant excludes HEAD, subpaths, other repositories and ordinary additions.                    |
| Deployment and recovery    | Verify Box changes only after redeploy, eligible OpenShell live updates and Pod isolation. With outstanding work using the old selector, verify that preflight blocks replacement and the original Worker can retire it. |

## Cluster exclusions

[Kubernetes Compute](../../docs/reference/drivers/kubernetes-compute/configuration.md#network)
owns the Pod, Service and node ranges, including public node addresses.
Use `drivers.compute.configuration.network.excludedCidrs` independently of
channel enablement. OpenShell can use the existing channel inventory when
that field is absent. If both are set, the inventories must agree.
Do not configure a separate Box list. The [Driver proposal](../rfcs/20261215-shared-sandbox-network-policy.md#enforce-destinations-at-each-connection)
requires the Worker to refuse changed protection before execution or live
application and to preserve cleanup.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-15 — Retained native transport and placeholder checks without requiring universal enforcement. Recorded the dedicated-key Box result.
- 2026-12-15 — Linked results for `15dd6a5c6` and recorded the Kubernetes exclusion owner.
- 2026-12-14 16:18 — Removed the network ceiling requirement for repository metadata.
- 2026-12-14 16:13 — Adopted exact private destinations, shared credential narrowing and GitHub policy without the Box endpoint list.
- 2026-12-14 15:52 — Planned shared network rules and removal of the Agent subject selector.
