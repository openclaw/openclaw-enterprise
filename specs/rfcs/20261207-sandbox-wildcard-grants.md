---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Proposal: Let Sandbox Drivers admit supported hostname wildcards

## Summary

Allow ordinary and integration-owned network grants to express hostname patterns
that the selected Sandbox Driver can enforce. Remove the platform's exact-host
and whole-label-only restrictions. Drivers must reject unsupported or ambiguous
patterns. Keep the existing admission operation, immutable revision and recovery
path from [deployment grants](20261207-sandbox-deployment-network-grants.md).

## Motivation

GitHub Actions downloads currently require an inventory of 141 storage hosts.
New eligible deployments should instead receive
`results-receiver.actions.githubusercontent.com` and
`productionresultssa*.blob.core.windows.net`. The prefix also matches accounts
outside the old inventory. Exclusive GitHub ownership of that namespace is
unverified; this proposal explicitly accepts that broader destination set.
Storage still authorizes each download. This allowance does not bind a signed URL
to a particular run, repository or preceding redirect.

## Proposal

The regular Agent policy and deployment workflows continue to call
`SandboxDriver.admitNetworkPolicy`. Structural validation accepts hostname
patterns; the selected Driver owns supported syntax and native translation.
OpenShell uses native DNS-label-aware globs. Strands Box uses equivalent Cedar
predicates. A `*` within a label must not match a dot. Do not add syntax that
cannot preserve that boundary. Existing Driver limits on executable subjects,
ordinary additions, network modes and live updates remain applicable.

Policy ceilings and credential-overlap checks must evaluate every possible host
in a pattern, not a sampled expansion. Unsupported comparisons fail closed.
Persist admitted patterns with database shape constraints. Recovery revalidates
the saved rules against current authority without replacing exact grants from
old revisions with wildcard access. Withdrawal removes binding-owned routes.
No versioned grant-set abstraction is introduced.

GitHub eligibility, request assembly and route ownership remain with the shared
repository integration. New storage grants retain GET-only HTTPS on 443,
existing executable or whole-Agent scope, opt-outs and no credential injection.
Authorization, protected execution restrictions, the 16,384 ordinary-grant limit
and the separate 256 deployment-grant limit remain unchanged.

## Interface changes

### APIs

Existing SandboxPolicy host fields accept Driver-supported patterns. No new
operation or Agent-editable integration-grant field.

### IAM

No changes.

### Database entities

Update network/request shape constraints to store the admitted patterns. Existing
exact grants retain their meaning; no new entity or column is needed.

### Driver contracts

Expand accepted host inputs to the existing `admitNetworkPolicy` operation.
Drivers validate enforceable syntax and reject unsupported inputs. Drivers that
refuse ordinary Agent additions continue to refuse them.

## Simplifications

Replace the GitHub storage inventory for new deployments with two grants. Reuse
existing typed HTTP restrictions, lifecycle and persistence. Keep native policy
translation in each Driver. Retaining the inventory avoids broader access but
requires updates for new storage accounts and is not the requested behavior.

## Acceptance Criteria

- **AC-1:** Through regular Agent policy/deployment callers, admit supported
  patterns and refuse unsupported syntax, ceiling escapes, unauthorized changes
  and credential overlap. Exercise both Driver configurations.
- **AC-2:** Verify actual native matching for allowed hosts, cross-label hosts,
  adjacent prefixes and suffix lookalikes. Require GET success, other-method
  refusal and no injected credentials for storage routes. Report unavailable
  live log/artifact download evidence separately.
- **AC-3:** With real PostgreSQL, preserve patterns through admission and recovery,
  retain old exact grants, refuse malformed stored state, and remove only
  withdrawn binding routes. Keep existing opt-out and authority checks.
- **AC-4:** Pass focused behavioral tests, repository static/documentation checks
  and selected CI at the final follow-up PR head. Do not merge this PR.

## Delivery and verification

Submit this proposal before implementation. First verify native wildcard
semantics, then update admission, ceilings, overlap checks, persistence and the
GitHub declarations together. Update the owning Sandbox reference and flows.
Record actual proof and unresolved runtime prerequisites here before handoff.

### Implementation evidence

Submitted in [#8456](https://github.com/openclaw/openclaw-enterprise/pull/8456)
before code. The [Sandbox reference](../../docs/reference/drivers/sandbox.md#optional-network-policy-operations)
and [policy flow](../../docs/flows/agent-sandbox-policy.md) describe the implementation.
Both Drivers support a single star per DNS label and refuse recursive or other
unsupported syntax. Existing exact revision grants remain unchanged.

The pinned OpenShell v0.1.11 host matcher and Rego engine, and Box's pinned Cedar
4.11.0 engine, passed prefix, zero-character, cross-label, suffix-lookalike and
method predicate probes. PostgreSQL proof passed seven download cases, including
both historical 141-host revisions, 21 ordinary policy cases and 65 migration
restore checks. These tests use synthetic GitHub issuance; Worker Compute is
stubbed for recovery qualification.

The initial standalone Box probe stopped at `setgroups: Permission denied`.
Subsequent supported Kubernetes installations ran real Agents on both OpenShell
and stock Strands Box in public-HTTPS mode without disabling containment.
Normal OCE chat drove managed GitHub API requests and followed redirects. The
observer compared downloaded job-log, artifact ZIP and extracted-entry bytes
with independent GitHub references; both Drivers matched all lengths and hashes.
No observer credential or pre-signed URL was supplied to either Agent.

The shared integration now admits the three scoped read-only Actions API
families needed for discovery and downloads. Source scope, approval loss,
withdrawal and stored-policy checks have PostgreSQL regression coverage.
OpenShell development setup supplies the private Gateway CA to the supervisor
without disabling TLS inspection. Main's Box IPv6 repair passed native
Kubernetes admission and private IPv4/mapped-IPv4 denial checks.

The [real-Agent suite](../../docs/testing/sandbox-github-actions.md) records the
repeatable procedure and proof limits. [The PR](https://github.com/openclaw/openclaw-enterprise/pull/8456)
tracks the exact runtime commits, refreshed-main qualification and final CI.
