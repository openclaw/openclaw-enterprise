# Build complete capabilities behind small interfaces

**Minimize what a caller must understand. Make what an owner must guarantee
obvious.** Even for a narrow fix, follow the caller's task to its observable
result. Use the [platform design](../design.md#implementation-status) to find
the owner and the current reference for supported behavior. Compare the flow,
code and tests with that contract. Check relevant RFC decisions and amendments
when the reason for a limit is unclear.

## Define behavior before choosing an interface

Try an ordinary change the contract already allows. If an operator changes a
destination, adds a second binding or retries after partial failure, what should
change and what must stay fixed? Trace who supplies each input, who can authorize
it, what is saved and what can change before use. Follow the consequences through
replacement or cleanup where relevant. Can the operator tell what took effect
and how to recover?

Keep each decision with the component that has the authority and information
to make it. Pass its result to consumers. If an operator must enter the same
setting twice or a maintainer must update several lists, look for a decision
they could share. Replace the superseded branches in scope. Keep independent
decisions distinct. For example, two administrators can name the same host
when one permits network access and the other approves sending a key there.

When restricting behavior, explain why. A
[Credential Proxy](../design/credential-proxy-architecture.md) that cannot
identify the calling executable must refuse a grant limited to that executable.
If only one destination has been tested, report that verification limit.
To restrict the product to that destination, identify the policy or runtime
constraint that requires it. Check the approved scope before changing a limit.
If it is temporary, say what would let us remove it.

## Put complete tasks behind small, deep interfaces

A deep interface provides useful behavior through a small set of concepts. Let
callers ask for a complete task without assembling its internal protocol. Keep
queues, counters, transport details, and intermediate states private unless
consumers need them to make a decision.

Small does not mean incomplete. Retain the identities, deadlines, operations, and
outcomes needed to use the capability correctly. Make ownership transfer and
cleanup obligations visible. Expose intended public types through the package's
curated entry point. When returning a smaller public result, construct it
explicitly: a narrower type annotation does not remove runtime fields.

## Reuse mechanisms that satisfy the contract

Before building a subsystem, compare the existing owner's capabilities and
reusable implementations against the required behavior. Include integration,
operational dependencies, authority, failure, and cleanup costs. Similar names
or method signatures do not establish equivalent guarantees.

Prefer a delegated tool's native configuration and extension points when they
meet the contract. Integration glue should avoid maintaining a second parser for
that tool's arguments, aliases, or configuration grammar. A normal hook still
needs to see enough information, at the right time, to perform its responsibility.
Explain any gap before proposing narrower support.

Keep routing and authorization separate: routing chooses a destination;
authorization decides whether the effective operation is allowed. State whether a
guarantee applies to each request or to a whole command. A command may issue
several requests; authorizing each request does not guarantee that no earlier
request takes effect before a later one fails.

## Make dependencies, values, and state owners explicit

Choose concrete collaborators at startup or session construction. Pass each
operation the capabilities it needs and its changing inputs. Avoid mutable global
lookups and broad context objects forwarded through unrelated helpers.

Separate decisions from effects. A decision function derives a value from
explicit inputs; named effectful operations perform I/O; orchestration connects
them in execution order. Prefer stable bindings, derived values, and composition.
Use early guards for terminal cases and exhaustive handling when distinct
outcomes require different behavior. Extract functions around coherent purposes,
not a line limit. Short comments can explain an invariant or orient readers to a
group of related operations.

Give necessary mutation one owner with named transitions and a clear lifetime.
A class or closure may express that ownership; neither makes captured clocks,
state, or I/O pure. Derive configuration variants and observations as values.
Preserve the identity and ownership contract of live sockets, leases, and
ownership handles; copying their fields does not create an independent resource. The practical
[readable-code guide](readable-code.md) develops these choices with examples.

## Match precision to consequences

Validate external data at the responsible trust boundary. A database constraint
can reject an invalid write, but it does not own the business rule. For a
fixed model catalog, OCC checks that the selected default is listed so it
can tell the caller which field to correct.

Reuse a decision only while its inputs and authority remain valid.
For example, an administrator can revoke access while an operation waits in
the queue. The [Worker](../flows/controller-worker.md) needs a fresh authorization
decision even though the API already checked permission. Both use the same IAM
rules.

At parsing and validation boundaries, return expected absence or rejection as
values. Use an optional value when absence leads to one ordinary caller action;
use distinct outcomes when callers must react differently to rejection, work
that never started, uncertain completion, or success. Preserve the information
needed for that decision without exposing every internal state.

Let exceptional failures reach the layer that decides whether execution can
continue. A full disk or exhausted memory does not become ordinary missing
input; termination may be the correct response. Recover only under an explicit
strategy, and preserve cleanup during propagation. The
[catalog example](readable-code.md#return-expected-outcomes-as-values) shows
validation results alongside I/O failures that propagate. Avoid speculative
schemas for opaque data that the component does not interpret.

## Preserve invariants when simplifying control flow

Write down the semantic obligations before rearranging code: who owns the state,
when effects may occur, what counts as completion, and who still owes cleanup.
Judge the change against those obligations before judging its syntax.

A timeout may end the caller's wait while work remains in flight. Closing an
owner may stop new work before existing work settles. Keep the resources and
cleanup duties required by that outstanding work. Retry uncertain operations only
under an established idempotency or reconciliation contract. Flattening branches,
removing mutation, or extracting callbacks is useful when it makes these rules
easier to see and preserves their behavior.

## Prove the behavior through supported callers

Choose evidence that would distinguish the intended behavior from a fix that
works only for the reported input. Where a limit matters, check a permitted
variation and the nearby case that must fail. Reuse existing coverage. New
platform functionality needs integration coverage through the supported
Agent workflow and relevant dependencies. A fixture that recreates application
policy proves its own answers.

Match the claim to what ran. Source review, composed behavior, installed runtime,
and live external-service behavior answer different questions. When delivery is
part of the claim, exercise the emitted entry point with its actual dependencies
and inputs. Confirm that the intended verification selected the required cases;
name skips and missing prerequisites. Passing checks cannot establish behavior
they never exercised.

During [design review](../../.agents/skills/design-review/SKILL.md), read the
resulting path in order, including unchanged code. Can a maintainer find the
decision, see why it is safe and change it in one place? Simplify within scope
even when all checks pass.
