---
status: Proposed
implementation_status: Not implemented
author: HerbertHuerto
---

# Proposal: PR and CI reads for the GitHub catalog

- **ID:** RFC-20261201-github-read-catalog-extension
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **Related:** [RFC #7482](https://github.com/openclaw/openclaw-enterprise/pull/7482), [maintainer feedback](https://github.com/openclaw/openclaw-enterprise/pull/7482#issuecomment-7308687837)

This amendment proposes additions to RFC #7482, not a replacement architecture.
It does not change that RFC's authorship or claim an accepted decision.

## Summary

Extend the proposed GitHub catalog with six read operations. A new deployment
must explicitly opt in and save the catalog ID/version. The authority subject
is the entire dedicated Sandbox attached to one Agent revision. Trusted
coauthors share this authority; chat identity provides no narrower permission
or multi-user isolation.

## Motivation

Native PR creation works; review and CI readback do not. Reuse Repository
admission, TokenService custody, and network/injection policies, without an
intermediary service.

## Proposal

All paths below start with `/repos/{verified-owner}/{verified-repository}`.
Permit `GET` and its `HEAD` equivalent only:

| Path                                    | Additional effective read authority |
| --------------------------------------- | ----------------------------------- |
| `/pulls/{number}`                       | PR                                  |
| `/pulls/{number}/reviews`               | PR                                  |
| `/pulls/{number}/comments`              | PR                                  |
| `/issues/{number}/comments`             | Issues                              |
| `/commits/{admittedHeadSha}/check-runs` | CI and `checks`                     |
| `/commits/{admittedHeadSha}/status`     | CI and `statuses`                   |

Match positive decimal numbers of 1–19 digits without leading zeros. CI opt-in
selects one PR. Repository admission verifies its base repository ID and current
40-hex head SHA with GitHub through the selected Source, then saves
`{repositoryId, pullRequestNumber, headSha}` in the Agent revision. Compile the
two CI paths for that exact SHA, not a 40-hex pattern or caller-supplied value.

This authorizes the head observed at admission, not every commit or a promise
that the PR head stays unchanged. After the head advances, a new admission must
verify and save the new tuple. The caller must report pinned results as stale
when the live head differs, or freshness as unknown if head readback fails.
Neither result proves current-head CI. Renewal cannot replace the tuple. Pagination cannot
change the repository, path, or SHA. Exclude collections, GraphQL, log downloads,
merge, and additional writes.

Admission requires Agent Repository Read/Write, current IAM access to the exact
Source, and matching Namespace and verified Source permissions for each
operation. Agent limits can narrow Namespace limits, not widen them. CI needs
explicit `apiLimits.ci: read`; absence means `none`. CI opt-in also requires
effective PR Read on the selected PR so the caller can check its live head;
deny CI when that authority is absent. An Issues denial cannot
become permission through a PR grant. Git Write alone grants no new reads.

Initially require one verified repository ID per read-capable Source. Prove
that rename/name reuse cannot expose another ID even with wider App access.
A saved slug or renewal-time check alone is insufficient.

The Sandbox/Proxy pair must enforce workload HTTPS, verify upstream TLS, and
inject only for the saved operation and Source. No credential reaches the Agent.
Unsupported pairs omit new reads at admission and refuse saved read policies at
activation, without dropping restrictions.

Worker revalidates the saved catalog, grants, Source, subject, and transport
before activation and delivery. Renewal does not add routes. Withdrawal/Stop
removes authority through the existing lifecycle. Old revisions retain their
saved Git/C6 rules; catalog upgrades require a new deployment.

## Interface changes

### APIs

Add catalog opt-in, a CI PR selection, and `ci: none | read` to Repository
selection/API-limit inputs. Defaults are off/none; GitHub supplies the verified
head tuple. No standalone endpoint or write API is added.

### IAM

No changes to IAM operations. Reuse exact Agent/Source authorization; the
Sandbox shares the Agent revision's authority, not a chat user's identity.

### Database entities

Save catalog ID/version, the verified CI head tuple, and effective CI limits
in the immutable Agent revision.
Old rows remain opted out. Review schema placement within the existing RFC;
introduce no new platform resource.

### Driver contracts

Extend Repository policy and Sandbox/Proxy qualification for the saved catalog,
revision-wide subject, typed number/SHA segments, and mandatory verified TLS.
Freeze matching restrictions in both network and injection policies.

## Simplifications

Retain Git/C6 until enforcement qualifies. Wrappers, copied tokens, broad REST
grants, and instructions to use HTTPS are not substitutes. No infrastructure
simplifications are proposed.

## Acceptance Criteria

- **AC-1:** Through real deployment and stock `gh api`, an opted-in Agent reads
  all six permitted resources and CI for the observed PR head. Preserve evidence
  from the selected Sandbox/Proxy images and an authorized disposable repository.
- **AC-2:** Deny absent opt-in/CI authority, explicit `none`, another repository,
  host or redirect, invalid segments, encoded traversal, and mutation methods.
  Deny CI-only selection without PR Read, and report unknown freshness when
  authorized head readback fails. Reject a valid same-repository SHA other than
  the pinned head, including a new
  PR head before a new admission. Verify identity through rename/name reuse
  and a wider App scope.
- **AC-3:** Native negative tests reject matching plaintext requests and invalid
  upstream certificates. Positive TLS/injection must pass on the same pair.
  Controlled issuer tests or source review alone do not satisfy this criterion.
- **AC-4:** Withdrawal/Stop removes reads without affecting an authorized peer;
  renewal and catalog upgrades do not widen an old revision.

## Delivery and verification

First submit the amendment for human review, then qualify the native transport.
Public OpenShell 0.1.9 has only Auto/Skip TLS modes and a plaintext relay branch
([modes](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/crates/openshell-supervisor-network/src/l7/mod.rs#L103-L113),
[relay](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/crates/openshell-supervisor-network/src/proxy.rs#L3411-L3423)).
The selected pair has not passed AC-3. It needs a demonstrated supported
HTTPS-only mechanism or upstream runtime work before these reads can activate.
This draft promises neither a small OCE patch nor an OpenShell fork.
