---
status: Proposed
implementation_status: Implemented
author: freeqaz-openai
---

# Proposal: Admit deployment network grants through the Sandbox contract

- **Created:** 2026-12-07
- **RFC PR:** [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304)
- **Related:** [Actions download proposal #7301](https://github.com/openclaw/openclaw-enterprise/pull/7301)

## Summary

OCC submits integration-owned deployment grants through `SandboxDriver.admitNetworkPolicy`. Reuse `SandboxNetworkGrant` for the ID, executable, host and ports, and the existing typed deployment request policy for HTTP restrictions. Keep these grants separate from ordinary Agent network additions. The selected Sandbox validates and compiles them. OCC saves the approved grants and request constraints in the immutable Agent revision.

This proposal addresses the [review request](https://github.com/openclaw/openclaw-enterprise/pull/7304#issuecomment-7147216734). It does not decide Stock Strands Box network defaults or expand the separate known-job reader and discovery proposals.

## Motivation

The current Sandbox grant carries Layer 4 destinations. It cannot express GET-only access or distinguish a verified integration grant from an Agent addition. The earlier download implementation instead adds requests directly to credential deployment and makes OpenShell recognize a GitHub host inventory. That puts integration eligibility and lifecycle ownership in the Sandbox compiler.

## Goals

1. Keep integration policy with its owner and native translation with the selected Sandbox.
2. Preserve the 32-grant Agent limit, protected execution restrictions and GET-only storage access.
3. Save exact approved policy and remove binding-owned routes when their authority ends.

## Proposal

The repository integration declares the versioned storage inventory as generic network grants with HTTP GET constraints. It owns GitHub eligibility, configured opt-outs and the executable or whole-Agent subject. No Sandbox imports that inventory to decide whether a route is authorized.

Add an optional deployment-grant input to `admitNetworkPolicy` and a corresponding approved result in the Sandbox snapshot. A deployment grant reuses the existing grant fields and typed HTTP restriction and identifies its owning credential binding. Ordinary additions stay in their current parameter and schema. Validate deployment grants separately with at most 256 grants to exact hosts, unique IDs and mandatory request constraints. OCC alone supplies this input after verified integration admission. The SandboxPolicy API cannot supply it.

The selected Driver explicitly validates the subject, host, ports and HTTP constraint. OCC refuses missing support, ignored inputs and expanded results. Protected execution still refuses ordinary Agent additions. An explicit deployment grant must also satisfy the selected execution mode's qualification; its presence does not bypass that check.

OCC stores the detached result in `AgentRevision.sandboxPolicy` and the corresponding request matches in `credentialDeployment.networkAccessPolicy`. These storage destinations receive no credential injection rule. Admission refuses overlap with any injected host, port and path, including direct credential bindings admitted in the same transaction. Saved revisions retain their subject, destinations and constraints. Recovery rechecks continuing authority without adding newly eligible operations.

OpenShell groups equivalent generic HTTP rules and explicitly denies HEAD when its native GET rule would otherwise allow HEAD. Binding-owned routes stay absent while idle and are removed before credential detachment, including Stop on a retained Sandbox. Withdrawing an unrelated binding preserves them. Strands Box compiles the same admitted requests into GET-only Cedar rules without credential blocks when its configured network mode supports the destinations. Keep its endpoint pinning, address exclusions and adoption checks.

## Interface changes

### APIs

No new HTTP operation or Agent-editable deployment field. Ordinary SandboxPolicy additions retain their current schema and maximum of 32.

### IAM

No new IAM action. Existing Agent, Source and repository authorization remains required.

### Database entities

No new entity. Store the approved generic deployment grants in the immutable revision snapshot. Enforce any new persisted shape through database constraints. Do not reinterpret a saved executable grant as whole-Agent access.

### Driver contracts

Extend the optional input and result of `SandboxDriver.admitNetworkPolicy` for integration-owned deployment grants. Reuse `SandboxNetworkGrant` and the existing typed HTTP request restrictions. Drivers without explicit support refuse these grants. Keep ordinary additions and their restrictions unchanged.

## Simplifications

Replace the parallel GitHub-specific egress bundle model with generic grants and request restrictions. Do not raise the Agent limit or submit Agent input in batches to evade it. Do not infer route ownership from a hostname. A broad Layer 4 storage allowance would lose GET-only enforcement and is not an alternative.

## Acceptance Criteria

- **AC-1:** Through the supported deployment API and real PostgreSQL, admit all 141 repository-authorized storage destinations and preserve the exact policy across restart. Refuse unapproved repositories, a changed subject and unsupported Drivers.
- **AC-2:** Verify 32 ordinary additions remain valid where supported, 33 are refused, and protected execution still rejects ordinary additions. Supplying deployment grants cannot hide or replace those additions.
- **AC-3:** On each selected native runtime, prove GET success, HEAD/POST/PUT denial and absence of injected credentials. Policy-rendering tests alone do not establish native enforcement.
- **AC-4:** Exercise Source withdrawal, unrelated binding withdrawal, Stop and recovery. Remove only the routes whose authority ended. Refuse credential overlap regardless of method or executable.

## Delivery and verification

The subsequent [network policy capacity change](20261111-network-policy-capacity.md)
sets ordinary Agent approvals to 16,384 entries. This implementation inherits that
current limit; the 32-entry criterion above records the original proposal.
Integration-owned deployment grants retain their separate 256-entry bound.

GitHub eligibility and request assembly now share one admission function. Driver
helpers retain subject selection, endpoint availability, egress restrictions and
opt-outs. Deployment, live policy, Worker recovery and token delivery use this path.

The proposal was submitted in [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304) before the contract implementation. OCC now submits generic grants through the selected Sandbox, records them in the immutable revision, and rechecks authority during recovery. See the [current contract](../../docs/reference/drivers/sandbox.md#optional-network-policy-operations) and [policy flow](../../docs/flows/agent-sandbox-policy.md).

Verification covers 167 OpenShell and Box conformance checks, five isolated PostgreSQL API/Worker admission scenarios, and 63 PostgreSQL restore checks, without skips. The API cases use signed synthetic GitHub issuance. Their Worker check stubs Compute and proves saved-policy authorization, not provisioning or model execution. Existing driver references and the policy flow remain together as coherent configuration and lifecycle topics; documentation length checks pass.

**Remaining verification:** AC-3's live native request enforcement and a real retained-cluster upgrade were not rerun for this revision. Policy rendering and simulated provider tests do not establish those outcomes. The separate Box network-default decision remains under the Actions proposal.
