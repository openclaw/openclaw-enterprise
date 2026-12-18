---
name: enterprise-testing
description: Select proportional Enterprise validation and diagnose exact CI runs, distinguishing product, harness, infrastructure, and credential failures.
---

# Enterprise Testing

Identify the changed contract and the outcomes that distinguish it from a
partial fix. Choose the least costly checks that show those outcomes through
the real caller, including consequential failures. Complete required checks.
Broaden or repeat for new changes, failures or unresolved risks. Use
[test-audit](../test-audit/SKILL.md) when authoring or reviewing tests.

Read the touched scope's `AGENTS.md` and the selected
[testing guide](../../../docs/testing/README.md). Run commands from the repository
root. Use [supported Node.js and pinned pnpm](../../../package.json) with matching
installed dependencies. Report missing prerequisites; dependency-independent
checks prove only their own scope. Never run `npm run precommit`.

## Select proof

| Changed contract                         | Starting proof and owner                                                                                                                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Domain or Driver behavior                | `node --test tests/conformance/<name>.test.ts` (use `.test.mjs` for an existing JavaScript test); broaden to `pnpm test:conformance` when relevant.                                       |
| API or controller behavior               | `node --test tests/integration/<name>.test.ts` (use `.test.mjs` for an existing JavaScript test); broaden to `pnpm test:integration`. See [local checks](../../../docs/testing/local.md). |
| PostgreSQL persistence                   | `pnpm test:postgres` after the [database prerequisites](../../../docs/testing/postgresql.md); use the actual database for persisted invariants.                                           |
| Docker runtime                           | `pnpm docker:test` with explicit selectors, images, and credentials from [Docker testing](../../../docs/testing/docker.md).                                                               |
| Kubernetes                               | Select the exact fixture or runtime file from [Kubernetes testing](../../../docs/testing/kubernetes.md), with its disposable cluster and database prerequisites.                          |
| Console UI                               | `pnpm test:console-browser` with the prepared browser described in [browser testing](../../../docs/testing/local.md#console-browser-checks).                                              |
| Types, package boundaries, generated API | `pnpm typecheck` (builds packages and checks test types); `pnpm openapi:check` for API changes.                                                                                           |
| Documentation or skills                  | `pnpm docs:check`, relevant links, and `git diff --check`; no runtime tests solely for prose changes.                                                                                     |
| CI or test selection                     | `node scripts/ci/run-tests.ts audit`; inspect [CI ownership](../../../docs/testing/ci.md), and use `actionlint` for workflow edits when available.                                        |

Run `pnpm check:workspace` and applicable `pnpm format:check` with the installed
graph. The root formatter does not include `.agents/skills/**/*.md`; inspect
adapted skill Markdown separately. Keep autoreview implementation and test changes in `openclaw/agent-skills`.
Use the [local checks guide](../../../docs/testing/local.md) for formatting and
generated-artifact procedures. Resolve `<name>` to existing owner/sibling tests;
do not run placeholder commands. When all conformance and integration contracts
need proof, `pnpm test` selects both; browser and credentialed coverage still
depend on their documented selection and prerequisites.

## Running integration tests

Write new integration files as `*.test.ts` with types Node.js can erase.
[Register each file in its CI lane](../../../docs/testing/ci.md#register-a-test-under-a-scenario).
The existing typecheck includes those files. Keep existing JavaScript tests
unless the change calls for migration.

For [PostgreSQL](../../../docs/testing/postgresql.md#other-postgresql-suites),
migrate as the migrator and run the application with its less-privileged role.
Production bootstrap needs a separate migrated disposable database without an
Installation. Omitting `OCC_PRODUCTION_WIREUP_DATABASE_URL` skips only that proof.

### Real-runtime boundaries

Use only owned disposable resources and authorized credentials. Scope selection
variables to the chosen process; preserve shared dependencies, services,
databases, kubeconfig, and unrelated clusters. Do not run untrusted contributor
tooling against a credentialed local environment; use an approved isolated CI
environment. Setup and credentialed execution need their existing authorization.

Follow the [Docker Compose settings](../../../docs/testing/docker.md#docker-compose-development-test-environment)
or [Kubernetes runtime procedure](../../../docs/testing/kubernetes.md#kubernetes-model-turns-and-secrets).
Select images explicitly. For model calls, select an authorized model and use
existing credentials. Never print credentials or put model keys in fixtures,
logs, shell history or controller configuration. Never bypass credential checks
or isolation. Required or requested runtime cases must pass on the real runtime
without skips. Name any missing prerequisite and the check it prevents.
A gap in verification does not establish a product limitation.
A green PR aggregate does not prove manual credentialed lanes ran.

#### Kubernetes

Explicitly select a disposable loopback k3d cluster with enforcing NetworkPolicies.
Preserve the default kubeconfig, active context and unrelated clusters. Delete
only the disposable cluster. For API and Worker tests, have the administrator
create a dedicated `openclaw_k8s_*` database and use the roles above.

For the [HTTP fixture](../../../docs/testing/kubernetes.md#kubernetes-http-fixture),
run all three files sequentially without skips. Verification fails if fixtures,
permissions, network enforcement or a requested cluster are missing. The fixture
covers API, RBAC, workloads, reconciliation and NetworkPolicy. It does not prove
shared-cluster admission controls. Neither fixtures nor in-memory tests prove
real Gateway, Codex WebSocket or model execution, or production deployment.

For [model turns](../../../docs/testing/kubernetes.md#run-the-real-runtime-suite-directly),
use approved digest-pinned Gateway and Codex images. Import local tags into k3d
and register their immutable references in k3s. Preserve exact Agent-owned
transport and model Secrets, projected workload identity, limits on Pod-local
writable state and default-deny networking. Fail closed on missing Agent credentials.

For direct delivery in this suite, use static Credential Sources and opt into
[development mode](../../../docs/reference/agents/deployment.md#development-mode)
on each deployment. [Embedded OpenClaw](../../../docs/reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw)
receives the key in its shared Gateway Pod. For plain Dedicated Codex, only the
Codex Pod receives it. The separate Gateway registers the selected `codex/<model>`
under `models.providers.codex` with `api: "openai-responses"` and a fail-closed
`baseUrl: "http://127.0.0.1:9"`. It uses an authenticated WebSocket to Codex,
which calls the model. For proxied delivery, follow the
[Credential Proxy contract](../../../docs/reference/drivers/credential-proxy.md).

[Routing](../../../docs/testing/kubernetes.md#private-gateway-routing) and
[OTLP](../../../docs/testing/local.md#kubernetes-observability-acceptance) have
separate prerequisites. Before posting real messages, confirm authorization
and follow the [Slack guide](../../../docs/testing/slack.md#slack).

[Production proof](../../../docs/testing/kubernetes.md#production-tui-tests)
also requires Helm-installed controller and PostgreSQL, tenant-local RoleBindings,
model turns before and after revision cutover, and allowed and denied NetworkPolicy
checks. Configure API egress for the actual translated `/32` endpoint and port.

## Diagnose CI

```sh
gh pr view <pr> --json headRefOid,statusCheckRollup
gh run view <run-id> --json status,conclusion,headSha,url,jobs
gh run view <run-id> --job <job-id> --log
```

Bind evidence to the PR head, actual run SHA, run ID, and job ID. A pull-request
run may test a merge commit: record that relation rather than assuming its SHA
equals the branch head. Inspect the latest attempt for that source; confirm
whether a newer run superseded a cancellation. Fetch relevant leaf logs and
result artifacts, not just the rollup status. Use [CI result accounting and
coverage](../../../docs/testing/ci.md) to interpret selected lanes and skips.

- **Product:** supported behavior fails with valid setup; reproduce narrowly,
  repair the owning implementation, and rerun that proof.
- **Harness:** selection, setup, assertions, or result accounting are wrong;
  repair the harness without weakening required outcomes.
- **Infrastructure:** provisioning, image availability, networking, or capacity
  fails; retain evidence and retry the affected job only when justified.
- **Credentials:** approved credentials, access, or protected-environment approval
  is missing; report the gap without exposing values or substituting mock proof.

Do not infer a category solely from a check name. State uncertainty when logs
are unavailable. Route unrelated failures with evidence instead of expanding
the task; never rerun a broad workflow merely to erase a failure. Report commands,
source/run/job identity, pass/fail/skip counts, proof limits, and remaining blockers.

## Provenance

Adapted from OpenClaw; see [source and intentional adaptations](../../../docs/testing/developer-skills.md#provenance-and-updates).
