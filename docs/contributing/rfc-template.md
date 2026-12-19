# RFC template

Start `specs/rfcs/<yyyymmdd>-<title>.md` with the YAML frontmatter below, without
the code fences, followed by the proposal scaffold. Replace the prompts with
the actual decision. Choose the date and title using the
[specification process](specifications.md#files-and-numbering).
If the RFC needs companion files, use `<yyyymmdd>-<title>/index.md` instead.
Replace `github-login` with the original RFC PR author's GitHub login (without `@`).
The author is required and is treated as the RFC owner. The index uses this
frontmatter value; do not repeat it in the body or add a separate owner field.
Describe team responsibilities in the proposal where relevant.
Keep Interface changes, Simplifications, and Acceptance Criteria. Keep each
Interface changes subsection and write “No changes” when it does not apply.
Adapt the other headings to the change and remove sections that do not apply. See the
[RFC process](rfcs.md) for review, length, and diagram guidance.

Adapted from the [OpenClaw RFC template](https://github.com/openclaw/rfcs/blob/main/rfcs/0000-template.md).
Use OCE's naming, decision statuses, and separate implementation plans as
defined in the specification process.

---

```yaml
---
status: Proposed
implementation_status: Not implemented
author: github-login
---
```

# Proposal: [Decision or capability]

- **ID:** RFC-[yyyymmdd-title]
- **Created:** [YYYY-MM-DD]
- **Last updated:** [YYYY-MM-DD]
- **RFC PR:** [Review URL when available]
- **Implementation plan:** [Relative link when a separate plan exists]
- **Related:** [Relevant issue, implementation PR, and existing contracts]

<a id="problem-and-decision"></a>

## Summary

[Explain the proposed decision and the result a caller can observe in one
paragraph.]

## Motivation

[Who needs to do what? Describe the current behavior, the gap, and the proposed
change's value. Link evidence from current source or contracts.]

<a id="scope"></a>

## Goals

[List the outcomes this proposal must achieve and how a reviewer can recognize
success. Identify material dependencies and assumptions.]

## Non-goals

[Name adjacent work intentionally excluded from this decision. Omit this
section if there are no meaningful scope boundaries to clarify.]

<a id="design"></a>

## Proposal

[Name the owners of decisions, state, effects, and cleanup. Describe the actual
entry point, the changed interfaces, what is reused, and the request through its
result. State relevant permissions, defaults, trust boundaries, failure behavior,
and recovery where they constrain an operation. Link existing contracts.]

### Architecture

The diagram below is an illustrative shape, not a platform architecture. Replace
every node and edge with the actual design. Dashed arrows represent proposed or
unconnected paths; use solid arrows only for implemented connections.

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
  Caller["<b>Caller</b><br/>Starts the task"]
  Owner["<b>Decision owner</b><br/>Admits the request"]
  Effect["<b>Effect owner</b><br/>Performs the work"]
  Result["<b>Result</b><br/>Observed outcome"]
  Caller -.->|request| Owner
  Owner -.->|admit| Effect
  Effect -.->|report| Result
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Caller actor
  class Owner gate
  class Effect,Result pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Request lifecycle

Replace this illustrative sequence with the actual owners, request, result, and
material failure or recovery. Sequence arrows show request and reply direction;
state whether the illustrated flow is implemented or proposed in the caption.

```mermaid
sequenceDiagram
  participant Caller
  participant Owner
  participant Dependency
  Caller->>Owner: Request the task
  Owner->>Dependency: Perform admitted work
  alt Work succeeds
    Dependency-->>Owner: Result
    Owner-->>Caller: Observable outcome
  else Work cannot complete
    Dependency-->>Owner: Failure or unknown result
    Owner-->>Caller: Refusal or recovery status
  end
```

## Interface changes

[Describe additions, changes, and removals to existing contracts. For each
unchanged category, replace its table or list with “No changes.” Link current
source or contracts and distinguish proposed behavior from existing behavior.]

### APIs

| Change                      | Operation                      | Behavior and contract change                 |
| --------------------------- | ------------------------------ | -------------------------------------------- |
| [Added / changed / removed] | [Method and path or signature] | [Inputs, outputs, side effects; source link] |

### IAM

| Operation or capability | Required permission and scope | What changes                            |
| ----------------------- | ----------------------------- | --------------------------------------- |
| [Operation]             | [Action, resource, and scope] | [New or reused permission; source link] |

### Database entities

| Entity            | Change                                   | Persistence semantics                            |
| ----------------- | ---------------------------------------- | ------------------------------------------------ |
| [Table or entity] | [Columns, constraints, or relationships] | [Lifecycle or concurrency behavior; source link] |

### Driver contracts

[Document each addition, change, or removal using the
[Driver contract requirements](rfcs.md#document-driver-contract-changes).
Include exact signatures and complete input/output declarations in this RFC or
a linked companion; link authoritative definitions for unchanged types.]

## Simplifications

[Can this RFC be radically simplified while meeting its goals? Describe the
simpler approach and any tradeoffs, or explain why no further simplification is
practical. Does this proposal simplify other parts of OpenClaw Enterprise (OCE)
infrastructure? Name the existing components, contracts, or operational steps
that it simplifies or removes, or state “No infrastructure simplifications.”]

## Acceptance Criteria

[Define how the implementation will be verified end to end. Give each criterion
a stable ID and connect it to a goal above. For each criterion, specify:

- The caller, starting state, permissions, required environment, and real
  dependencies.
- The actions through the supported user or operator workflow, from entry point
  to final result.
- The observable pass condition and the evidence that will establish it, such as
  an integration test or a reproducible manual check.

Cover success and consequential denial, failure, or recovery. Exercise the real
implementation and dependencies for the behavior being proved; mocks and source
inspection alone do not establish end-to-end success. Name missing prerequisites
and the criteria they leave unverified. Keep detailed commands and results in
the implementation plan when one exists, linked by criterion ID.]

- **AC-1 — [Goal]:** Given [caller, starting state, and prerequisites], when
  [supported workflow], then [observable result]. Verify with [test or manual
  procedure and required evidence].

## Delivery and verification

[For a bigger feature, link its implementation plan and keep only delivery
boundaries and required outcomes here. Put detailed steps, progress, and results
in the plan. A small change may keep delivery here with a separate delivery
status. Planning or implementing the RFC does not change its decision status.]

1. [Describe a small step and its real prerequisite.]
2. [Connect the capability to its supported caller.]
3. [Name any remaining selected work and qualification.]

[Map verification results to the Acceptance Criteria by ID. State what has run
and what remains unverified; link the implementation plan's results when present.]

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

[Explain why this approach is preferred. Compare meaningful alternatives,
including retaining current behavior when relevant, and their tradeoffs.]

## Unresolved questions

[For each open decision, name the deciding owner, consequence, and any invariant
that remains binding. Omit this section when no material questions remain.]

## References

[Link current behavior, contracts, related proposals, and implementation.]
