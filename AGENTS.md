# OpenClaw Enterprise repository instructions

## Active workspace boundary

Stay within approved implementation milestones: the active TypeScript/pnpm
workspace, selected controller and Drivers, reviewed PostgreSQL persistence, and
production Kubernetes packaging. Do not add platform resources or deployment
behavior outside those milestones.

Keep the development API accessible only locally. Follow the
[development settings](docs/reference/settings/development.md) for each mode:
bind host processes to loopback. In Compose, publish only on host loopback
and require an explicit trusted bridge CIDR for the container listener.
Reject nondevelopment configuration and admit only explicitly provisioned
development identities. Authorize each exact resource operation through the
selected IAM Driver. Emit attributable audit evidence for bootstrap,
successful mutations and authorization denials.

## Development style

Trace the caller's task through source, flows and tests. Read the
[platform design and implementation status](docs/design.md#implementation-status)
and the owning reference. Choose the [simplest complete design](docs/contributing/design-philosophy.md)
for the approved behavior and its ordinary variations. Then minimize the diff.

Before imposing a restriction or declaring a blocker, identify which operation
needs it and what would break without it. Guards and examples alone don't
establish requirements. Say when the reason is unclear.

Keep each decision with its owner. Recheck facts that can change or cross a
trust boundary. Preserve authorization and reject rules the implementation
cannot enforce. See [credential policy and enforcement](docs/design/credential-proxy-architecture.md).

Choose actions by the authoritative discriminator or capability. Don't infer
a variant from a missing field or by excluding another. Handle distinct
cases explicitly and exhaustively.

Deliver capabilities through their platform primitive, including composition,
lifecycle and a real caller in the regular Agent workflow. Extend the existing
contract when needed. Introduce a primitive only if none fits and the approved
architecture and milestones permit it. Defer speculative work.

Keep implementation-specific behavior in Drivers or Backends. If a developer
or agent proposes or introduces a bypass, stop implementation and follow the
[design correction and user approval rule](.agents/skills/local-dev/SKILL.md#required-boundaries).

Do not maintain forks or patched builds of core dependencies in OCE. Report bugs
and submit fixes upstream only after human approval (record locally).

### Submit an RFC before changing a Driver contract

Changes to a Driver contract require an RFC submitted for human review before
implementation. This includes adding, removing, or changing interface members,
configuration contracts, or required behavior, even when signatures stay the same.

If no submitted RFC covers the change, stop coding. Ask the human to pause
implementation and [submit the proposal for review](docs/contributing/rfcs.md),
updating the existing RFC if it owns this decision. Once submitted, code and
RFC review can proceed in parallel unless a specific decision or hold says to wait.

## Repository layout

Follow the [repository layout](docs/layout.md) before adding or moving files.
Preserve ownership and package boundaries. Update the guide and navigation
when they change. Expose public APIs through the package's curated top-level
index. Separate entry points require a deliberate platform or runtime boundary.

## Keep agents in their lane

"Our PRs" and "my PRs" mean PRs authored by the requesting user's GitHub
account unless the user explicitly selects a broader scope. Verify identity
and filter by author before making changes; ask if unclear.

Keep other authors' PRs, branches, and worktrees read-only unless explicitly
assigned. Repository permissions and dependencies do not expand scope.
Subagents inherit these limits.

Maintainers retain their review, merge, and approved bypass permissions.
When assigned to update an existing PR, preserve its head repository and branch.
Follow the [PR workflow](CONTRIBUTING.md#prepare-a-pull-request);
verify repository URLs and ownership rather than inferring them from remote names.
Preserve existing remotes.

"Refresh against main" does not authorize force pushes. Preserve published
history by default. Rewrite history only with explicit authorization for the
selected branches, using `--force-with-lease` against a freshly verified head;
never use `--force`.
Before each push, verify the PR author, destination ref, and remote head;
stop on unexpected changes.

Follow the [contribution and review policy](CONTRIBUTING.md#prepare-a-pull-request)
through merge. New contributors wait for maintainer feedback before merging.
Core team authors may use an authorized bypass on their own PRs only after
applicable review, CI and specific holds are satisfied. Record the reason.
Request human feedback on architectural RFCs early.

## Developer skills

Use [local-dev](.agents/skills/local-dev/SKILL.md) for development and complete
its [PR readiness checklist](.agents/skills/local-dev/references/pr-readiness.md)
before handoff. Keep private context out of this public repository and PRs.
Default image-version changes require [image verification](.agents/skills/local-dev/references/image-version-verification.md)
before merge. Track authorized publication from main separately.

Use [design-review](.agents/skills/design-review/SKILL.md) for design and
maintainability. For requested diff cleanup, use [deslop](.agents/skills/deslop/SKILL.md)
before independent review. When the user or workflow requests independent code
review, use [autoreview](.agents/skills/autoreview/SKILL.md) and the
[review guide](docs/testing/autoreview.md). Keep only the entrypoint here.
Shared fixes belong in `openclaw/agent-skills`.

## Production and compatibility boundary

Use one canonical implementation. Do not keep obsolete development helpers,
formats, fixture shapes, migration shims or silent fallbacks solely for backward
compatibility. Honor supported upgrade, recovery and saved-state contracts.
Fail explicitly when an operation depends on unsupported state. Keep
independent valid work available.

## Validation boundary

Define each platform business rule once in OCC, not in SQL. OCC enforces the
selected IAM Driver's authorization decisions. PostgreSQL protects structural
and relational integrity, uniqueness, immutability and transactional consistency.
Keep existing enforcement until you verify equivalent protection on every
affected path.

## Deferred implementation

Mark temporary code with a nearby `TODO` that names the missing capability
and removal condition. Remove it when implemented. Do not label intentional
architecture or permanent security boundaries as temporary.

## TypeScript style and verification

Follow [code conventions](docs/layout.md#code-conventions) and
[readable code](docs/contributing/readable-code.md). For JavaScript and
TypeScript changes, run `pnpm lint`. Do not expand `eslint-suppressions.json`;
prune fixed entries. Follow [linting and formatting](docs/testing/local.md#linting-and-formatting).
With matching installed dependencies, run `pnpm format:fix` and
`pnpm format:check`. Run `pnpm check:workspace`. Never run `npm run precommit`.

## Test integrity

Use [test-audit](.agents/skills/test-audit/SKILL.md) when writing or reviewing
tests. Exercise real callers, resource scopes, permissions and reachable
lifecycle states. Assert observable outcomes. Rewrite or remove tests that
prove only their own fixtures or mocks. Avoid duplicate coverage and tests
that restate implementation details or framework guarantees.

Explain non-obvious outcomes and, in integration tests, the purpose of
non-obvious setup, transitions and checks. Build synthetic credential-bearing
URLs at runtime with [the fixture helper](tests/fixtures/synthetic-credential-url.mjs).
Never commit complete credential-bearing URL literals.

## Running integration tests

**New platform functionality requires integration tests.** Only a human can
explicitly waive this requirement. Record the approved scope and reason in
the PR. Missing infrastructure or passing unit tests do not grant a waiver.

Extend the existing end-to-end Agent workflow through the real caller and
relevant dependencies, including consequential failures. If no test covers
the workflow, add one at its boundary. Unit tests and mocks of the behavior
under test cannot replace this proof.

Follow [enterprise-testing](.agents/skills/enterprise-testing/SKILL.md) for proof
selection, CI diagnosis, [integration requirements](.agents/skills/enterprise-testing/SKILL.md#running-integration-tests)
and [runtime safeguards](.agents/skills/enterprise-testing/SKILL.md#real-runtime-boundaries).
Use authorized credentials and isolated, disposable resources. Never substitute
a fake for requested runtime proof or skip it. Report missing prerequisites
and what remains unverified. Distinguish fixture, runtime and production evidence.

## Console Storybook

For Console UI changes, follow [console-ui](.agents/skills/console-ui/SKILL.md)
and its [evidence requirements](.agents/skills/console-ui/SKILL.md#verify-and-share-console-changes).
Update affected stories and inspect rebuilt previews. Provide screenshots and
a short interaction video of the final UI. Label simulated evidence. Keep
captures outside the checkout and exclude credentials and private data.
Missing or stale native GitHub attachments block merging even when CI passes.
Use headless Playwright on a devbox without an X server.

## User-facing documentation

Use [technical-writing](.agents/skills/technical-writing/SKILL.md) before
creating, editing or reviewing documentation or specifications. Follow
[documentation placement](docs/layout.md#documentation-placement) and the
[writing guide](docs/contributing/documentation.md). Use OpenClaw Enterprise
(OCE) for the product and OpenClaw Control Plane (OCC) for its control plane.

Document each new component's purpose, setup, limits, verification and
troubleshooting. Update affected references, guides, flows, navigation and
[cheat sheets](docs/reference/README.md#cheat-sheets) in the same change.
Non-trivial runtime changes require a [source-backed flow](.agents/skills/local-dev/SKILL.md#when-a-flow-doc-is-required).
Keep test-only details out of feature references. Use [mermaid-diagrams](.agents/skills/mermaid-diagrams/SKILL.md)
when a diagram clarifies the behavior. Add migration documentation, including
rollout or database preparation instructions, only on explicit request.

Update the [authoritative architecture](docs/design.md) only when a claim
about primitives, ownership, trust, major interactions or implementation
status becomes materially inaccurate or incomplete. Identify that claim and
explain why a reference, guide or flow alone cannot correct it. Do not create
a competing architecture specification.

For documentation changes, including docs-site presentation, **do not add
or run tests**. Use builds, formatting, link checks and visual inspection.
Run `pnpm docs:check` and `pnpm docs:check-length` before publication.

## Documentation length budget

Review pages over 1,500 visible words. Remove repetition first. Keep a longer
page together only for one coherent task or topic and record why in review.
The hard limit is 2,500 words. Exceed it only when there is no logical split
and a human explicitly approves. Record the scope and reason before adding
[`nolimit`](.agents/skills/technical-writing/references/frontmatter-and-tags.md#supported-tags).
Existing exemptions do not authorize new ones.

## Implementation specifications

Use [spec](.agents/skills/spec/SKILL.md) and the [specification process](docs/contributing/specifications.md)
for RFCs and plans. Preserve historical decisions, Manual Notes and the archive.
Completed specs do not override current references or prove release status.

When you implement an RFC, update its `implementation_status`, the matching
[RFC index](specs/README.md) row and the totals in the same PR. Link the
implementation and current reference. Even if the status stays partial,
name the missing behavior and update the active plan or link the follow-up PR.
Record verification gaps separately. Preserve the RFC's decision `status`
unless the decision itself changes.
