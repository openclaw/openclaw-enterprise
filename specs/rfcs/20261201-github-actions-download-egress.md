---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Sandbox-agnostic GitHub Actions download egress

- **ID:** RFC-20261201-github-actions-download-egress
- **Created:** 2026-12-01
- **Last updated:** 2026-12-07
- **RFC PR:** [#7301](https://github.com/openclaw/openclaw-enterprise/pull/7301)
- **Related:** [Known job #8268](https://github.com/openclaw/openclaw-enterprise/pull/8268) · [Earlier proposal #7304](https://github.com/openclaw/openclaw-enterprise/pull/7304) · [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [Strands Box](20261118-strands-box/index.md) · [Box managed Source](20261130-box-managed-source.md) · [Native GitHub PR publication](20261126-native-github-pr-publication.md) · [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745) · [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [#7768](https://github.com/openclaw/openclaw-enterprise/pull/7768) · [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) · [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486)

<a id="problem-and-decision"></a>

## Summary

Start with a known GitHub Actions job on OpenShell. Given a verified repository and a job ID, an Agent can ask GitHub for the log. GitHub returns a signed storage URL. The reader must make a fresh HTTPS request to that URL without sending the GitHub credential or a referrer.

This RFC proposes one versioned list of storage hosts. OCC saves the allowed destinations with the Agent revision. The Sandbox permits inspected GET requests to those hosts while the repository grant remains active. An operator who also wants to find a failed job from a pull request can opt in to two more reads on a new revision. Neither change enables the separate Stock Strands Box network proposal.

## Motivation

GitHub authorizes the API request on the selected repository. The storage service authorizes the download with the signature in the URL. A GitHub API grant alone cannot fetch the bytes. A general storage allowance could also permit writes or send an unrelated credential.

A redirect can disclose the signature even when the client drops the Authorization header. In a controlled HTTPS test, `gh api` 2.103.2 followed a second redirect and sent the first synthetic signed URL in `Referer`. Both storage hosts were on the proposed list. The first reader must control each request.

<a id="scope"></a>

## Goals

- Add storage access when OCC admits job log reads for a new Agent revision. Git-only and pull-request-only grants add no storage access.
- Let every process in that authenticated, dedicated revision use its approved operations. Reject other revisions and traffic that the runtime cannot attribute.
- Keep repository identity, credentials, transport and saved limits under their existing owners. A host list grants no API permission.

## Non-goals

Ship the known-job operation independently. Neither it nor discovery includes run archives, artifact downloads, a general GitHub CLI grant or a Box network expansion.

<a id="design"></a>

## Proposal

### Architecture

Dashed arrows show the proposed policy flow. `UncredentialedEgressBundle` names the storage rules that carry no injected credential. Only the OpenShell branch applies to the first change. The Box default shown below is a separate, undecided proposal.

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
    nodeSpacing: 24
    rankSpacing: 32
    padding: 12
---
flowchart LR
  Repo["<b>GitHub Repo Driver</b><br/>UncredentialedEgressBundle<br/>141 hosts · GET /**"]
  OCC["<b>OCC Admission</b><br/>Qualify & check disjoint<br/>Freeze in AgentRevision"]
  OS["<b>OpenShell</b><br/>Agent revision scope<br/>grouped GET-only rule"]
  Box["<b>Strands Box (Stock)</b><br/>subject: agent · Cedar GET<br/>default public-https-443"]
  Pod["<b>Pod Targets (#7486)</b><br/>subject: agent routes"]

  Repo -.->|"actions: read"| OCC
  OCC -.->|agent| OS
  OCC -.->|agent| Box
  OCC -.->|agent| Pod

  classDef config fill:#EEF4FB,stroke:#7A9CC6,color:#23395B,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef runtime fill:#EBF5F3,stroke:#6EA89E,color:#1F4E46,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4

  class Repo config
  class OCC gate
  class OS,Box runtime
  class Pod pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### 1. One job and one redirect

1. Bind the GitHub host, App installation, owner and numeric repository ID to the approved Agent revision. Verify the Source, Installation, Namespace and Agent limits for that same repository. Require effective Actions read access. An upstream write permission can satisfy the read prerequisite. Request only read for Actions. Start with one repository per token.
2. Admit HTTPS `GET /repositories/{id}/actions/jobs/{job_id}/logs` for a positive decimal job ID. The numeric URL is observed GitHub.com behavior. Verify support per host. Refuse an identity mismatch or an unsupported host without falling back to a repository name. Keep the App credential outside the workload.
3. Verify the GitHub origin and TLS certificate. Accept a single 302 response with a valid HTTPS destination on the exact storage list, port 443. Reject user information and ambiguous destinations.
4. Open a fresh verified HTTPS GET to that destination. Preserve the signed request target. Do not copy headers from the first request. Omit Authorization, cookies, proxy credentials and `Referer`. Refuse a further redirect before sending any request to its target.
5. Bound the transfer size, duration and displayed excerpt. Report the failing step without returning a signed URL in output, errors, traces or logs. Treat log text as untrusted input.

The client checks redirects. The Sandbox permits any path on an allowed storage host. It cannot require a preceding GitHub response or identify the repository behind a signature. A process with a signed URL for a different repository could read that object. An issued URL can remain valid until expiry, even after withdrawal. Keep it private.

### 2. Save the grant and enforce it in the Sandbox

The GitHub Repo Driver owns `github-actions-downloads-v1`. Share its exact list with the packaged reader. It covers one receiver, `results-receiver.actions.githubusercontent.com`, and 140 Azure accounts, `productionresultssaN.blob.core.windows.net`. Expand N into individual decimal hostnames for 0–19, 30–49 and 100–199.

OCC must check the current repository policy owner, including the built-in GitHub Backend. Reject any credential injection rule that overlaps a storage destination on its host, port and path. Save the expanded GET matches in `AgentRevision.credentialDeployment`, separately from injection rules. Keep each version immutable. Add a new version to change the list. Retain support for saved versions during recovery.

Only a newly admitted revision can gain operations. Reject unsupported Sandbox and Proxy combinations. Recovery, restart and renewal must check continuing authority and preserve the saved hosts and subject. Operators can disable future download admission without changing existing revisions. Withdraw an existing grant to remove access.

#### OpenShell

Group all 141 destinations in one inspected rule for the dedicated revision. Permit `GET /**` on port 443. Deny HEAD explicitly because OpenShell also matches HEAD on GET. Attach no Provider to storage. Do not install the rule in the idle policy. Remove it with repository access before detaching the Provider, including on a retained stopped Sandbox. Withdrawing a different Source must preserve valid repository access. Keep the existing [repository set withdrawal rules](20261119-repository-network-policy.md).

Use verified HTTPS on both requests. OpenShell 0.1.11 cannot require HTTPS for every client on inspected port 443. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks that separate limitation. Normal HTTPS delivery can proceed while it remains open.

#### Separate Stock Strands Box proposal

The [Box Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) currently resolves endpoint addresses and pins Kubernetes peers to individual `/32` and `/128` addresses. Storage addresses can rotate. Requiring fixed addresses for 141 hosts makes that approach unreliable.

**Separate upgrade decision.** Keep existing Box defaults. The following alternative requires separate approval. For Stock Box with `kubernetes.stockLauncher`, the proposal changes the default to `public-https-443`. An installation that omits `policy.network.egressMode` would use broader network peers after upgrade. This changes network containment even when no Agent gains a download grant. To keep static IP pinning, set `policy.network.egressMode` to `pinned-endpoints` before upgrading. That mode disables dynamic downloads and rejects `excludedCidrs`. It remains the proposed default for the non-stock receiver.

With public egress, Kubernetes would permit TCP 443 to IPv4 and IPv6 addresses outside the excluded ranges. The in-Pod Cedar proxy must enforce exact hosts and methods. Project the bundle to `subject: "agent"` in [the stock route compiler](../../apps/controller/src/drivers/sandbox/strands-box/config.ts). Require intercepted HTTPS and GET on the listed hosts. Use one multi-host permit and no storage credential blocks.

Exclude these ranges with `ipBlock.except`.


- **IPv4 built-in:** RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`), CGNAT (`100.64.0.0/10`), link-local / cloud metadata (`169.254.0.0/16`), and unspecified/documentation/benchmark/multicast/reserved (`0.0.0.0/8`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`).
- **IPv6 built-in:** loopback (`::1/128`), unspecified (`::/128`), ULA (`fc00::/7`), link-local (`fe80::/10`), multicast (`ff00::/8`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), IPv4-mapped (`::ffff:0:0/96`), discard-only (`100::/64`), and documentation (`2001:db8::/32`).

Add public or other uncovered Pod, Service and Node ranges to `policy.network.excludedCidrs`. A port restriction alone cannot enforce HTTPS or distinguish GET from writes.

Today [GitHub-only withdrawal on Box](../../docs/reference/drivers/strands-box.md#rotation-and-retirement-limits) keeps chat available. Model withdrawal blocks new OCC chats. Withdrawal stops refresh, but cached tokens can remain usable until expiry or provider revocation. Stop retires the Pod. Verify when new redirects and storage access actually stop before promising immediate cutoff. A previously issued signed URL has its own lifetime.

#### Future Pod targets

A dedicated Pod could use the same saved destinations if its Credential Proxy can enforce the revision, origin, method and withdrawal requirements. [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486) tracks that design.

### 3. Find a job from a pull request

A pull request link rarely identifies one failed job. To find it, opt in separately on a new revision with pull request and job log reads for one verified repository. Check the GitHub App installation, owner, repository ID and effective Source, Namespace and Agent limits at admission, activation and renewal. Withdraw access when authority ends.

Add only these HTTPS GET operations on `api.github.com:443` for the admitted repository ID.

| Path | Purpose |
| --- | --- |
| `/repositories/{repository_id}/actions/runs` | List runs for this repository. |
| `/repositories/{repository_id}/actions/runs/{run_id}/jobs` | List jobs in one run. |

Every process in the dedicated revision can choose its own SHA filter across the repository. Reuse the existing GitHub permissions.

#### Enforce one run segment

The Repo Driver declares both operations. Match one to nineteen ASCII digits for the run ID, with no leading zero. Keep the prefix and `/jobs` suffix literal. Save both operations on the revision. The Sandbox and Credential Proxy must narrow any stored upper bound to the exact method, origin and path before injection or forwarding. A broad runs rule would also permit requests for run log archives and artifact listings.

Reject HEAD, method overrides, aliases, extra segments, ambiguous encodings and any overlap that would expand access. Allow filters and pagination only within the selected operation. Reject query parameters that change it. The discovery client must refuse metadata redirects. If either Driver cannot enforce both operations, omit discovery, explain the limitation and preserve other eligible access. For example, allow `/repositories/76/actions/runs/42/jobs` and refuse `/repositories/76/actions/runs/42/attempts/1/jobs`.

[The OpenShell Proxy in the reader proposal](https://github.com/openclaw/openclaw-enterprise/blob/bd07035eb8da7db5c95ea7ac3605ba4f64484fd2/apps/controller/src/drivers/credential-proxy/openshell/repository-policy.ts#L225-L235) compiles one bounded numeric segment into nineteen fixed-length patterns for log requests. Qualify discovery separately. Box Cedar’s `*` can cross slashes. Keep discovery unavailable there until an exact matcher passes the same tests.

#### Select a result

1. Start with an open, same-repository pull request. Preserve IDs exactly or reject them. Build pages on the approved origin and path using validated parameters. Stop on incomplete or conflicting results.
2. Match the run’s SHA to the current head. Also accept GitHub’s current test merge when the pull request is mergeable. Check the repository, association, workflow, run and latest attempt. Verify the failed job against that attempt’s complete jobs list. If several results fit, stop until the caller chooses one.
3. Give the existing reader only the verified repository and job IDs. Recheck the pull request, run, attempt and job before reporting diagnostics. Discard the result on drift. Report the run SHA separately from any independently verified checkout.

`gh run view --log-failed` also reads workflow metadata and can download a run archive. Keep these and artifact routes outside discovery.

## Interface changes

### APIs

Reuse deployment, revision and withdrawal operations. Admit the numeric job log route separately from storage. Related REST proposals include [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745), [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) and [#7768](https://github.com/openclaw/openclaw-enterprise/pull/7768).

### IAM

No new OCE IAM action is proposed. Existing Agent and Source authorization still applies. GitHub must grant the separate Actions permission, and OCC must approve the repository and operation before issuance.

### Database entities

Preserve the exact saved subject and destinations. Existing validators, including [0101](../../migrations/0101_agent_deployment_subjects.sql) and [0103](../../migrations/0103_strands_box_agent_github_pr.sql), constrain subject combinations. Verify the actual representation in PostgreSQL. A new combination may require a migration. Never reinterpret an executable-specific grant as revision-wide.

### Driver contracts

The [Repo Driver](../../packages/contracts/src/drivers/repo/index.ts) supplies the repository operations. Preserve the fixed prefix, decimal segment and fixed suffix through admission, persistence, policy compilation, injection and recovery. A Driver that only enforces a descendant prefix must decline that operation. Keep the ordinary 32-grant limit and protected execution restrictions intact.

Job log access requires explicit approval and includes the storage destinations. Discovery defaults off. Restart, renewal and upgrade must never expand an existing revision’s approved operations. The earlier [two-Sandbox proposal](https://github.com/openclaw/openclaw-enterprise/pull/7304) describes separate default-on controls for storage.

## Acceptance Criteria

- **AC-1. Admission.** Prove the selected repository and installation identity through issuance. Exercise a second process in the same dedicated revision. Deny unapproved repositories, other revisions, unattributed callers, unrelated hosts and non-GET storage requests. Verify denied requests never reach their target. Keep provider credentials outside the workload.
- **AC-2. Installed OpenShell.** Given a known job, retrieve actual failed log text. Verify both TLS origins, the storage request headers, refusal of a second redirect and absence of signatures in output and diagnostics. Exercise loss of repository access, unrelated withdrawal and Stop. Report discovery, automatic CLI downloads, archive fallback and artifacts separately.
- **AC-3. Box.** Prove existing defaults stay unchanged. For the separate upgrade proposal, also test its proposed default and opt-out, including existing revisions, address exclusions, exact GET enforcement, absence of forwarded credentials and referrers, cached token behavior, withdrawal timing and retirement. Keep this decision separate from OpenShell.
- **AC-4. Recovery.** Test old and new grants through real persistence, restart and renewal. A host-list update, policy edit or new executable scope must leave the older revision within its original limits.
- **AC-5. Discovery.** Exercise both routes through the installed proxy, including a second process, opt-out, withdrawal and a denied peer. Prove wrong repositories, nested paths, encoded separators, repeated slashes, invalid IDs, alternate methods and attempts to change the operation never reach the origin. Refuse metadata redirects. Verify a real log selected across pages. Withhold results on incomplete pages, ambiguous failures, changed heads, stale merges or reruns.

## Delivery and verification

Verify [the OpenShell reader](https://github.com/openclaw/openclaw-enterprise/pull/8268) through issuance, both requests and withdrawal. Qualify each discovery matcher separately. Stock Box currently limits configured endpoints to 32. Its GitHub client uses a different placeholder. Prove execution, exact matching, storage connectivity and withdrawal before enabling job reads there.

<a id="alternatives-and-open-decisions"></a>

## Simplifications

One versioned list keeps the reader and proxy consistent. A wildcard would admit unrelated Azure accounts. TLS passthrough would prevent method checks and could permit writes with a write-capable signature.

Static Box peers limit reachable addresses independently of Cedar. The proposed public default accommodates rotating addresses but relies on Cedar for destination and method checks.

## References

- [GitHub job-log download API](https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run) · [GitHub Meta API (`domains.actions`)](https://api.github.com/meta)
- [Deployment policy (`deployment-policy.ts`)](../../packages/contracts/src/deployment-policy.ts) · [OCC admission (`agent-deployment-admission.ts`)](../../packages/occ/src/agent-deployment-admission.ts)
- [OpenShell staged policy (`openshell/staged-credential-policy.ts`)](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts) · [Strands Box (`strands-box/config.ts`)](../../apps/controller/src/drivers/sandbox/strands-box/config.ts)
