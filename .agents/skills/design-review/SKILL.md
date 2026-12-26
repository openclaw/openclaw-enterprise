---
name: design-review
description: Assess designs, public interfaces, state ownership, readability, and refactor proposals when the task calls for design review or structural simplification; not for unrelated routine edits.
dependencies: [enterprise-testing, test-audit]
---

# Review design through a real caller

Use this skill to explain a design's consequences and identify the smallest
coherent improvement. Preserve the user's chosen task, technologies, and scope.
Read applicable repository instructions and the relevant architecture or feature
contract; distinguish implemented behavior from target design. A review-only
request stays read-only. This skill grants no implementation or publication
authority beyond the user's request.

Read relevant sections of the
[design philosophy](../../../docs/contributing/design-philosophy.md) for the
reasoning behind a design decision, and
[readable code](../../../docs/contributing/readable-code.md) for practical choices
about functions, values, branching, composition, and ownership. Read selectively;
examples illustrate options, while repository policies supply requirements.

## Follow the behavior before changing the structure

Scale the assessment to the question. A local readability issue may need one
source trace and a short paragraph; a lifecycle or interface change needs its
callers and failure paths. The following prompts guide the work, not a mandatory
report template.

1. **Trace a supported caller.** Follow one real task through the affected
   operation to its observable result. Identify the responsibility owner,
   concrete dependencies, mutable state, and effects. For a proposal, distinguish
   existing calls from proposed steps. If a caller or implementation is missing,
   record the gap instead of inventing integration.
2. **Record the invariants that constrain the change.** Name the behavior to
   preserve: relevant inputs and outcomes, authority, identity, ordering,
   lifetimes, and cleanup. Follow consequential failure paths. Where asynchronous
   work outlives its caller, identify who owns settlement and disposal. Keep
   uncertain outcomes distinct when they require different caller behavior.
   Check that expected validation failures and absence are explicit outcomes,
   while exceptional failures reach the owner that decides whether to continue.
3. **Audit the interface against its consumers.** Find actual uses of exported
   operations, types, inputs and outputs. Ask which decisions callers need to
   make and which mechanics belong inside the owner. Check runtime values when
   narrowing a response; a narrower type alone does not remove fields. Bound
   claims about unused surface to the consumers searched.
4. **Try an ordinary change.** Vary a supported input or follow an operator
   recovering from failure. Can you see where the decision changes, which
   effects follow and what the operator can do next? Trace repeated checks
   to the fact or trust boundary each protects. For a restriction, identify
   the requirement it serves or failure it prevents. Check which cases it excludes.
   Compare simpler ways to preserve the same guarantees, including effect
   order, shared state and cleanup.
5. **Choose a scoped action.** Recommend the smallest coherent change that
   addresses a demonstrated problem and preserves the recorded invariants.
   Prefer the existing responsibility owner; check available capabilities before
   introducing an abstraction. Similar syntax alone does not justify shared
   machinery. Keep unrelated improvements outside the assignment. Implement
   only when the user's task authorizes it, following repository development
   guidance.
6. **Match the claim to proof.** Identify the supported caller and observable
   outcomes that would establish the result, including relevant failures. Inspect
   existing evidence and state its limits. When assessing or changing tests, use
   $test-audit; when selecting executable verification,
   use $enterprise-testing. Follow repository
   requirements for the kind of change. Source inspection, composed behavior,
   installed runtime, and live-provider results establish different claims;
   missing proof remains a gap.

## Return findings someone can act on

For a defect, show how the caller reaches it and what goes wrong. For a design
finding, show a concrete cost, such as two places that must change together.
Point to the source, explain the guarantee to preserve and compare a simpler
alternative within scope. Include the evidence or the proof still needed. Prioritize
correctness and ownership problems over optional polish. Distinguish what the
source establishes, what you propose, and what remains unknown; do not present
an unrun check as a result.

Use the user's requested format. Otherwise, short paragraphs or a few bullets
are enough. State when no actionable findings remain; do not manufacture a
refactor to satisfy the procedure.

Example invocation:

> Use $design-review to assess the public interface in this diff. Trace a supported
> caller and recommend scoped improvements that preserve its behavior. Keep the
> review read-only.
