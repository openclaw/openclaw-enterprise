---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Implement the HolmesGPT Harness in checkpoints

- **ID:** RFC-20261218-holmesgpt-harness
- **Delivery status:** Planned
- **Owner:** cooktheryan
- **Authority:** [Proposed RFC](../../rfcs/20261218-holmesgpt-harness.md)
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`

Start with task 00. Submit the RFC for human review before Driver contract
implementation. This package defines work and evidence; it does not establish
that HolmesGPT can deploy today. Follow local-dev, test-audit, and
enterprise-testing. UI work also follows console-ui and pr-walkthrough.

## Outcome and scope

Deliver the [RFC acceptance criteria](../../rfcs/20261218-holmesgpt-harness.md#acceptance-criteria)
in two milestones: a development investigation on the existing AWS demo cluster,
then a managed investigation inside OpenShell. Use OpenAI API-key authentication,
the existing Harness dropdown, Dedicated execution, and normal Agent deployment
and chat. Preserve Codex's default and existing OpenClaw/Codex behavior.

The proposal excludes external clusters, background investigations, remediation,
other providers, and arbitrary HolmesGPT integrations. The gateway owns browser
access and conversation persistence. HolmesGPT owns inference and tools. Compute
and Sandbox retain their existing lifecycle ownership. Do not create a Harness
Driver or a HolmesGPT platform resource.

## Baselines and source trace

| Component | Required source identity and qualification                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| OCE       | `d34106e374bead748d7afc2f0b09d0c41699e1eb`; local and existing AWS checkouts matched on 2026-12-18                          |
| OpenClaw  | `bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca`, from `deploy/runtime/openclaw-source.json`; published Harness SDK only          |
| HolmesGPT | Release `0.49.0`, commit `9b3654e2c05f10637bf9bb7cee6883762ed59b8d`; image provenance and digest remain unqualified         |
| OpenShell | Record the selected installed version and immutable artifact identity before managed qualification; do not silently upgrade |

The actual Console control is `select#agent-harness` in
`apps/controller/src/console/agents/create.mts`. Its choices are Codex and
OpenClaw. Configuration selection runs through
`packages/occ/src/configured-harness.ts`; topology admission uses
`packages/occ/src/agent-harness-topology.ts`; the bundled resolver is
`apps/controller/src/composition/production-harness.ts`. It delegates supported
programs to Compute. Harness settings in
`packages/contracts/src/api/common.ts` are nonsecret and Compute-owned.

Read the [Harness reference](../../../docs/reference/harness-execution.md),
[topology flow](../../../docs/flows/harness-execution-topology.md),
[chat flow](../../../docs/flows/agent-http-chat.md), and
[Credential Proxy contract](../../../docs/reference/drivers/credential-proxy.md)
before integrating. Keep backend-specific behavior inside its Driver.

## Dependency graph and task status

| Task                                                            | Dependency                                          | Output and checkpoint                               | Status                                                                                                        |
| --------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [00 Contracts and RFC](00-contracts-and-rfc.md)                 | Baseline inspection                                 | Submitted RFC and frozen interfaces; C0             | In progress; RFC submitted in draft PR #8923, protocol mapped; live cancellation and image provenance pending |
| [01 Gateway Adapter](01-gateway-adapter.md)                     | C0                                                  | SDK plugin and protocol/history proof               | Planned                                                                                                       |
| [02 Runtime Packaging](02-runtime-packaging.md)                 | C0; parallel with 01                                | Immutable runtime and joint C1                      | Planned                                                                                                       |
| [03 OCE Deployment](03-oce-deployment.md)                       | C1                                                  | Agent lifecycle, Source delivery, diagnostic RBAC   | Planned                                                                                                       |
| [04 Console Selection](04-console-selection.md)                 | C0 to start; 03 to integrate                        | Exact dropdown and final UI evidence                | Planned                                                                                                       |
| [05 AWS Qualification](05-aws-qualification.md)                 | 03 and 04                                           | Real development investigation; C2                  | Planned                                                                                                       |
| [06 Managed Credential Policy](06-managed-credential-policy.md) | C2; additional contracts submitted first            | Protected OpenAI and Kubernetes policies            | Planned                                                                                                       |
| [07 OpenShell Execution](07-openshell-execution.md)             | C2 and managed contracts frozen; coordinate with 06 | Sandbox-owned Harness and protected delivery        | Planned                                                                                                       |
| [08 Managed Qualification](08-managed-qualification.md)         | 06 and 07                                           | Live managed investigation and credential proof; C3 | Planned                                                                                                       |

## Coordinator instructions and writable boundaries

The coordinator owns this index throughout. Each task's writable list is
exclusive. Tasks may read shared files but must send concrete integration changes
to the coordinator. Before expanding a task's paths, update its list and check
other active lists. Serialize shared changes. No delegation grants publication,
merge, upstream modification, or unrelated AWS authority.

Coordinator-owned shared paths include:

- `packages/contracts/src/` for shared contracts and curated exports;
  `packages/occ/src/` for generic admission, revisions, and lifecycle composition.
- `apps/controller/src/composition/` and existing shared Compute, Sandbox,
  TokenService, and Credential Proxy modules outside task-owned directories.
- `deploy/runtime/Dockerfile`, existing image/build metadata and build scripts.
- `tests/integration/qa-matrix-real.test.mjs`, `tests/helpers/qa-selection.mjs`,
  `scripts/ci/`, and existing shared test/Console fixtures and browser scenarios.
- `docs/` except task 05's assigned testing page; `specs/README.md`; generated API
  and cheat-sheet updates; task 05 hands the testing page back after C2.

Own all other cross-cutting changes explicitly before editing. New directories
must retain repository ownership and workspace isolation. Keep the root
TypeScript/pnpm workspace unchanged unless an approved boundary requires it.

## Decisions and open interfaces

The [RFC](../../rfcs/20261218-holmesgpt-harness.md#proposal) owns the proposed
behavior. Task 00 must close these implementation questions with source evidence:

| Interface           | Producer → consumer                                           | Required decision/evidence                                                   |
| ------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Harness selection   | Configuration → admission → revision → Compute                | `holmesgpt`, Dedicated only; API-key restrictions and unsupported placements |
| Diagnostic settings | Console/API → Compute validation → saved revision             | Exact namespace and Kubernetes Source binding schema; no credential values   |
| Model binding       | Agent `harnessAuth` and `credentialSources` → worker delivery | Existing Source selection; deployer and Agent authority; no runtime fallback |
| Private transport   | Compute/Sandbox → SDK plugin → HolmesGPT                      | Endpoint, authentication, CA, readiness, cancellation and failure protocol   |
| Stream events       | HolmesGPT → plugin → gateway/browser                          | Answer/tool correlation, terminal outcome and interrupted-turn mapping       |
| History             | Gateway persistence → SDK turn → HolmesGPT continuation       | Completed context after reload/replacement; interrupted turns never replay   |
| Managed policies    | Independent Source authority → Proxy and Sandbox              | Exact destinations/requests, credential custody, withdrawal and recovery     |

No interface is frozen merely because this package names it. C0 records exact
schema and source-backed protocol decisions before dependent implementation.
If the pinned SDK or unmodified upstream cannot meet a requirement, record the
blocker and obtain human approval before upstream work. Never patch a core
dependency or implement a private persistence substitute.

## Checkpoints and verification

| Gate | Required evidence                                                                                                                                                                        | Current result                                                                                                |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| C0   | RFC review URL, frozen interfaces, source/protocol mapping, exclusive task ownership, specific holds                                                                                     | Open; RFC submitted for review in draft PR #8923; source protocol mapped, live cancellation not yet qualified |
| C1   | Real gateway/server integration: streaming, tool correlation, history, auth failure, malformed responses, cancellation, truncated streams                                                | Not run                                                                                                       |
| C2   | Normal Console deployment on AWS; trusted-HTTPS chat; real diagnosis and follow-up; actual RBAC denials; failure/stop/replacement/interruption; final screenshots/video; CI registration | Not run                                                                                                       |
| C3   | Repeat inside OpenShell; no usable credentials in workload-readable surfaces; independent permitted/denied requests, withdrawal and recovery; lifecycle and final media                  | Not run                                                                                                       |

Use real dependencies through the supported Agent workflow. Protocol fixtures
are not live model proof. Storybook is simulated UI proof. Missing infrastructure
or upstream capability leaves the affected gate incomplete. Development-mode
consent remains required until the complete credential and containment boundary
qualifies. Never count skipped required cases as passed.

## Documentation and review

Update behavior-owning references, operator guides, source-backed flows, and
applicable cheat sheets in each implementation task. The coordinator integrates
shared pages with the code. Do not promote proposed behavior into current
reference pages. `docs/design.md` needs no edit for this planning package: its
current architectural claims remain accurate. Reassess only when an implemented
change meets the repository's architectural-impact threshold.

Before handoff run the local-dev PR readiness checklist. For this prose package,
run `pnpm docs:check`, `pnpm docs:check-length`, `pnpm check:workspace`, scoped
Markdown formatting, and `git diff --check`; do not run product tests. For runtime
changes, add real workflow integration and required native image verification.
Register new coverage in the existing CI lanes. Do not expand CI credentials or
selectors without a concrete supported requirement.

Keep screenshots, video, and PR evidence outside the checkout. Provide story
names, tested commit, environment, and proof limits. Verify native GitHub media
attachments open and show the final UI before merging. Do not merge or publish
images as part of merely completing a task file.

## Delivery record

- 2026-12-18: Created the RFC and work-package files at the approved baseline and
  submitted them for human review in draft [PR #8923](https://github.com/openclaw/openclaw-enterprise/pull/8923).
  The configured AWS host is reachable through its managed SSH command. Its OCE
  checkout matched the approved baseline; existing demo and forwarding tmux
  sessions and demo containers were present. This proves host availability only.
  It does not prove browser chat, model execution, RBAC, or protected credentials.
- No product code, runtime image, cluster resource, or deployment behavior has
  changed. C0–C3 remain open. Documentation and workspace checks passed (see below).

### Package verification

- `pnpm docs:check` passed with dependency verification explicitly disabled:
  415 site pages, 8,431 site links, 249 specification documents, and 2,280
  specification link targets. No unapproved page exceeds the length limit.
- `pnpm check:workspace`, scoped Prettier checks for the new files, and
  `git diff --check` passed. Product tests were not run for this prose change.
- The default pnpm invocation rejects the pre-existing installed dependency
  override mismatch. Checks ran with `--config.verify-deps-before-run=false`
  and Node 24.18.0. pnpm warns that this Node version is below the manifest's
  supported range. No dependencies, lockfiles, or version requirements changed.
- New files are below the 1,500-word review threshold. The RFC index retains its
  existing formatting; its row and total are the only intended index changes.
- Scope, documentation, publication-safety, and handoff checks were completed
  for this package. Runtime integration, Driver comparison, image verification,
  and Console media are not applicable to this prose diff; they remain required
  in the implementation tasks. No independent review or CI run is claimed.

## Manual Notes

## Changelog

- 2026-12-18: Created the checkpointed implementation package from the approved
  plan at source commit `d34106e374bead748d7afc2f0b09d0c41699e1eb`.
