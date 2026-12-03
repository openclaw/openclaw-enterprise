---
tags: [human_verified]
last_verified: "2026-11-18"
---

# Repository layout and conventions

Use this guide to choose where a change belongs in OpenClaw Enterprise (OCE).
The repository contains the OpenClaw Control Plane (OCC), its Go CLI, deployment
packaging, and documentation. Read [AGENTS.md](../AGENTS.md) for agent instructions
and [Contributing](../CONTRIBUTING.md) for setup and contribution workflow.

## Workspace boundaries

The root [pnpm workspace](../pnpm-workspace.yaml) explicitly selects
`apps/controller` and five packages: `utils`,
`contracts`, `occ`, `iam`, and `audit`. [TypeScript project references](../tsconfig.json) select the same
projects. Adding a directory does not enroll it in the workspace: intentional
workspace changes must also update these declarations and the
[workspace boundary check](../scripts/verify-workspace-boundary.ts).
The configuration excludes `legacy/`; do not import archived implementations.

The Go CLI uses the root [Go module](../go.mod). The documentation renderer in
`scripts/docs-site/` has its own package manifest, pnpm workspace, and lockfile;
keep its dependency installation separate from the root workspace.
API example metadata and export enrichment live in `scripts/api-examples.ts`
and `scripts/document-api-examples.ts`; `scripts/docs-site/` owns the explorer
and OpenAPI lint configuration. The controller route schemas remain the source
of truth for HTTP behavior.

The console Storybook in `scripts/console-storybook/` is also an isolated tool
with its own manifest and lockfile. See [Console Storybook](contributing/console-storybook.md).
Use the standalone [interface sketch renderer](../scripts/interface-sketches/README.md) to describe architecture in TypeScript and generate shareable diagrams.

Within `internal/occcli/`, `cli.go` assembles the command tree and resource
commands. `iam.go` owns IAM policy, ServicePrincipal, and service-key commands.
`agent_runtime.go` owns runtime inspection, version selection for runtime reads,
and log polling. `agent_runtime_output.go` owns runtime log text, notices, and Pod
diagnostics. `output.go` owns resource tables, structured output, and shared
formatting helpers.

Within `internal/occdev/`, `openshell_assets.go` owns local OpenShell chart and
manifest selection, verified downloads, and source extraction. `openshell.go`
owns their deployment, workspace resource rendering, and image import.

## Source ownership

| Path                                                      | Responsibility                                                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `apps/controller/plugins/`                                | Checked-in managed plugin marketplace, portable packages, skills and OCE deployment rules.                                         |
| `apps/controller/src/`                                    | HTTP API, console serving, and process wiring. `server.mjs` and `worker.mjs` launch `api-startup.ts` and `worker-startup.ts`.      |
| `apps/controller/src/admission/`                          | Request admission, resource validation and write deadlines at the API boundary.                                                    |
| `apps/controller/src/http/`                               | Resource HTTP handlers and response projection, grouped by platform primitive.                                                     |
| `apps/controller/src/auth/`                               | Authentication integrations.                                                                                                       |
| `apps/controller/src/composition/`                        | Runtime assembly and wiring of selected implementations.                                                                           |
| `apps/controller/src/drivers/`                            | Bundled infrastructure Driver implementations, organized by capability.                                                            |
| `apps/controller/src/drivers/credential-proxy/`           | [Credential Proxy Drivers](../apps/controller/src/drivers/credential-proxy/README.md) for OpenShell and Strands Box.               |
| `apps/controller/src/drivers/plugin/google-workspace/`    | Google Workspace operation loading and request authorization for the shared plugin guard.                                          |
| `apps/controller/src/drivers/sandbox/`                    | [Sandbox Drivers](../apps/controller/src/drivers/sandbox/README.md) in `openshell/` and `strands-box/`, each with its own helpers. |
| `apps/controller/src/drivers/token-service/`              | [TokenService Drivers](../apps/controller/src/drivers/token-service/README.md) in `occ/` and `openshell/`, with shared helpers.    |
| `apps/controller/src/backends/`                           | Backend implementations.                                                                                                           |
| `apps/controller/src/backends/openshell/`                 | [OpenShell Backend](../apps/controller/src/backends/openshell/README.md), shared Gateway client and supervisor middleware.         |
| `apps/controller/src/gateway/`                            | Agent gateway transport and workspace access.                                                                                      |
| `apps/controller/src/console/`                            | Browser console modules, styles, and assets.                                                                                       |
| `apps/controller/src/drivers/repo/access/`                | Private repository credential contracts, sessions, custody, lifecycle, listeners, and transport.                                   |
| `apps/controller/src/drivers/repo/github/access/`         | GitHub credential backend, grant policy, authentication, provider transport, and Git/gh clients.                                   |
| `apps/controller/src/composition/repository-credentials/` | Protected file loading, key/TLS assembly, configuration checking, and separate service startup.                                    |
| `packages/contracts/src/`                                 | Shared resource models, Driver contracts under `drivers/`, and API schemas under `api/`.                                           |
| `packages/occ/src/`                                       | Platform lifecycle and resource ownership, persistence ports and state implementations, and controller work.                       |
| `packages/iam/src/`                                       | Native identity lookup and authorization.                                                                                          |
| `packages/audit/src/`                                     | Audit event construction and sensitive-value sanitization.                                                                         |
| `packages/utils/src/`                                     | Shared, focused utilities used across packages.                                                                                    |
| `cmd/occ/`                                                | Go CLI executable entrypoint.                                                                                                      |
| `internal/occcli/`                                        | CLI commands and terminal interface.                                                                                               |
| `internal/occclient/`                                     | Go HTTP client for OCC.                                                                                                            |
| `internal/bootstrapcredentials/`                          | Private bootstrap input generation shared by installation and development tools.                                                   |
| `internal/occdev/`                                        | CLI development-stack lifecycle commands.                                                                                          |

Start from the existing primitive that owns a capability. Keep platform core
behavior dependent on contracts; put implementation-specific behavior in the
owning Driver or Backend and wire it through composition. See
[platform architecture](design.md) for component interactions, implementation
status, and remaining design requirements.

Within `packages/contracts/src/`, `runtime-logs.ts` owns runtime inspection and
container/Sandbox log types. `drivers/index.ts` owns the shared base `Driver` and
registry types. Each Driver capability has its own directory with an `index.ts`,
such as `drivers/compute/index.ts` or `drivers/iam/index.ts`, containing that
Driver's interface, request, context, and result types. The root `index.ts` retains
shared resource definitions and the public package exports.

`credential-clients.ts` defines Client registrations, `connection-templates.ts`
defines Template versions, and `connections.ts` defines consent sessions. Their
counterparts under `api/` define the HTTP schemas and share OAuth URL and scope
schemas from `api/oauth.ts`.

Within `packages/occ/src/`, `index.ts` defines the package exports and
`controller.ts` implements the public controller methods. `controller-composition.ts`
assembles the operations and shared services for one controller. `ports/` owns
the repository and transaction contracts. `state/` holds the in-memory and
PostgreSQL implementations.
`controller-work.ts` owns queued operation records and keys.
`controller-work-result.ts` validates result data for storage and disclosure.
`deployment-work-status.ts` derives deployment status, progress, and messages from queued operations.

The container release command starts at `scripts/ci/container-release.ts`.
Its modules under `scripts/ci/container-release/` own release admission,
receipt validation, OCI verification, native smoke, and registry publication.

`apps/controller/src/drivers/compute/kubernetes/harness/` owns internal Harness
runtimes and workspace handling for the single Kubernetes Compute Driver.
`drivers/sandbox/openshell/managed.ts` owns managed OpenShell reconciliation;
see the [prototype boundary](reference/drivers/kubernetes-openshell-compute.md).

Within controller composition, `installation-presets.ts` owns Preset file loading
and bundled-version assembly; `installation-config.ts` owns Driver composition.

HTTP error details live in `apps/controller/src/http/error-details.ts`.
It translates schema failures into detail paths and expected values. `http/errors.ts`
owns platform-error mapping, response formatting, and removal of request values
from verbose validation errors after their details are built.

The [repository capability](reference/repository-credentials.md#repo-driver-contract)
uses `RepositoryPolicyDriver` and `NativeRepositorySender` in
`packages/contracts/src/drivers/repo/index.ts`, implemented by `drivers/repo/github/policy.ts`
and `drivers/repo/github/driver.ts`, respectively. Under `apps/controller/src/`, its owners are:

- `drivers/repo/access/`: private common sessions, custody, lifecycle,
  transport and contracts, including the private client-configuration type.
- `drivers/repo/github/access/`: GitHub policy, backend and closed Git/gh client bundle.
- `drivers/repo/github/public-read/`: credential-free public GitHub reader and its Agent skill.
- `backends/repository-credentials/control-client.ts`: configured private-service
  connection and complete response validation.
- `composition/repository-credentials/`: registry and protected-file loading,
  platform wiring and separate-process assembly.

OCC owns immutable Agent bindings and safe session State; worker helpers connect
those records to Compute delivery. Public status omits private cleanup diagnostics.
The common engine's `RepositoryBackend` protocol is separate from these interfaces.
The worker Token Service owns GitHub App signing and provider-token custody.
The native sender consumes prepared material without an App key.
See the [Agent repository flow](flows/agent-repository-credentials.md).

The quickstart’s shared operator-session helpers, Agent onboarding, cluster installation fragments and executable examples live under `docs/snippets/openshell-quickstart/`. Platform setup and cleanup pages remain under `docs/guides/deploy/`; Add Git and Add Plugin each have one guide for all supported quickstart platforms.

## Deployment, tooling, and checks

| Path                                                     | Responsibility                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `deploy/helm/openclaw-enterprise/`                       | Helm chart for Kubernetes installation.                                                          |
| `deploy/helm/openclaw-execution/`                        | Execution-cluster access roles and authenticated Harness routing infrastructure.                 |
| `deploy/helm/openclaw-plugin-request-guard/`             | Shared OpenShell request middleware for managed plugins in an execution cluster.                 |
| `deploy/runtime/`, `deploy/logging/`, `deploy/examples/` | Runtime packaging, logging configuration, and deployment examples.                               |
| `deploy/runtime/managed-runtime-audit/`                  | OCE Gateway plugin that sends runtime observations to the private audit listener.                |
| `deploy/presets/`                                        | Installable Agent Preset requests; see [standard Codex](guides/topics/standard-codex-preset.md). |
| `deploy/docker/`, `deploy/konflux/`                      | Fork-owned Konflux image builds; see [Konflux OCE images](../deploy/konflux/README.md).          |
| `deploy/rhoai/`                                          | OCE deployment manifests for OpenShift; see [README](../deploy/rhoai/README.md).                 |
| `Dockerfile`, `compose*.yaml`                            | Controller image and local stack definitions or overlays.                                        |
| `migrations/`, `drizzle.config.ts`                       | Database migrations and Drizzle tooling configuration.                                           |
| `scripts/`                                               | Build, bootstrap, migration, generation, and maintenance commands.                               |
| `scripts/ci/`, `.github/workflows/`                      | CI execution helpers and workflows; `scripts/ci/test-suites/` owns lane definitions.             |
| `.agents/skills/`                                        | Repository-owned development workflows; see the [skills catalog](testing/developer-skills.md).   |
| `.githooks/`                                             | Managed Git hooks; installation is described in [Contributing](../CONTRIBUTING.md).              |
| `tests/conformance/`                                     | Platform and Driver contract checks.                                                             |
| `tests/integration/`                                     | API, persistence, and infrastructure integrations.                                               |
| `tests/browser/`, `tests/docs/`                          | Browser-console and documentation-tooling suites.                                                |
| `tests/fixtures/`, `tests/helpers/`                      | Suite fixtures and reusable test support.                                                        |

Repository credential Dockerfiles live under
`deploy/runtime/repository-credentials/`, with the standalone Compose example
under `deploy/examples/repository-credentials/`. The build stages only the
selected emitted modules and minimal manifests in
`.build/repository-credentials/service` and `.build/repository-credentials/client`;
the standalone service/client images do not include the controller dependency
graph. The full `deploy/runtime/Dockerfile` uses the repository root as its build
context to include the emitted client router in the Agent image.
`deploy/runtime/openclaw-source.json` owns the OpenClaw source commit, archive
checksum, and fixed build timestamp used by that runtime recipe and its callers.

Helm embeds the startup programs from `deploy/helm/openclaw-enterprise/files/`
in rendered container commands. Edit their TypeScript sources in
`deploy/helm/src/`. Install the workspace dependencies and run the matching
command from the repository root with the pinned Node version.

- API CA programs: `node deploy/helm/src/generate-api-ca.ts`
- Installation check: `node deploy/helm/src/generate-installation-check.ts`
- Channel egress policy: `node deploy/helm/src/generate-channel-egress.ts`; `--check` verifies the packaged policy against current Drivers.

Commit any generated chart updates with their sources. The OIDC CA integration
suite checks the packaged CA programs. The Installation preflight suite checks
that Helm renders the Installation check from its generated chart file.

Select checks using the [testing guide](testing/README.md). Follow AGENTS.md's
integration requirements for runtime changes. For documentation-only changes,
use formatting, builds, and link checks; do not add or run tests solely for prose.

## Code conventions

- Use the existing TypeScript ES module structure and strict settings in
  [tsconfig.base.json](../tsconfig.base.json). Match neighboring import style.
- Expose package APIs through a curated top-level `src/index.ts`; use `export type`
  for public types. Keep implementation helpers private and avoid ad hoc package
  subpath exports. Separate entrypoints require a deliberate runtime or platform
  boundary.
- Place shared utilities in focused modules under `packages/utils/src/` when
  they serve multiple consumers. Keep feature-specific helpers with their owner.
- Use `ts-pattern` for tagged unions and exhaustive multi-case branches; ordinary
  two-way conditions can remain `if` statements or simple ternaries.
- Use the repository's Prettier configuration for authored TypeScript, JavaScript,
  configuration, and Markdown, and `gofmt` for Go. With matching dependencies
  installed, run `pnpm format:fix`, inspect the diff, then `pnpm format:check`.
- Keep generated outputs owned by their generator. Update API schemas and routes,
  then use `pnpm openapi:generate` and `pnpm openapi:check` for
  `packages/contracts/openapi/occ-api.openapi.json`, `docs/reference/api.md`, and
  `docs/reference/cheatsheets/api.md`.

## Documentation placement

| Location                              | Use it for                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Root `README.md` and `docs/README.md` | Project orientation and the documentation map.                                                     |
| `docs/layout.md`                      | Repository organization and file-placement conventions.                                            |
| `docs/design.md` and `docs/design/`   | Authoritative architecture, design requirements, and implementation status.                        |
| `docs/reference/`                     | Living supported-feature specifications and Driver contracts.                                      |
| `docs/guides/`                        | Product user and operator procedures, including console, CLI, and API tasks.                       |
| `docs/contributing/`                  | Onboarding and workflows for people changing the platform source or docs.                          |
| `docs/flows/`                         | Source-backed runtime execution traces.                                                            |
| `docs/testing/`                       | Contributor test setup, environments, fixtures, and proof limits.                                  |
| `docs/release/`                       | Release configuration, publication, promotion, and recovery procedures.                            |
| `specs/README.md`                     | RFC index with linked IDs, names, and implementation statuses.                                     |
| `specs/rfcs/`                         | Architectural proposals and decisions.                                                             |
| `specs/plans/`                        | All implementation plans and historical delivery records; relevant RFCs are linked in frontmatter. |
| `docs/snippets/`                      | Reusable Markdown and code examples embedded with `Snippet`; Markdown uses `published: false`.     |
| `docs/assets/`                        | Documentation images and other shared assets.                                                      |

Use stable feature names for living references. Follow
[RFCs and implementation plans](contributing/specifications.md) for naming,
document ownership, and lifecycle. Prefer one Markdown file per RFC or plan;
documents with supporting material use `<stem>/index.md`, with
companions in the same directory. Keep completed and superseded documents in
place. Preserve historical names and content when grouping companions. This
first phase does not reorganize `specs/.archive/`; removed image assets remain
accessible through links to a preserved Git commit.
Update affected current references, guides, and flows with behavior changes;
shipped specifications remain historical records. Keep Manual Notes unchanged.
Put detailed contracts in their owning reference rather than expanding
architecture pages for every feature.

Keep shared control plane installation steps in `docs/guides/deploy/production-installation.md`.
The [setup overview](guides/deploy/control-plane-setup.md) links cloud and
distribution-specific preparation in sibling pages under `docs/guides/deploy/`.
Register these pages in the **Control Plane Setup** sidebar group.

Put contributor workflows for documentation in `docs/contributing/`, starting
with the [writing guide](contributing/documentation.md). Existing site-tooling
guides and inventories may remain directly under `docs/`; `docs/testing/` owns
code verification and test setup. Per-check coverage pages live in
`docs/testing/ci/` and use the [CI check template](contributing/ci-check-template.md).
The CI index links to those pages; shared configuration and lane procedures have
their own pages in that directory.
The [documentation taxonomy](taxonomy.md) maps page kinds to their templates.

The [documentation map](README.md) has seven menus. **Getting Started**, **Topics**,
**Integrations**, **Deploy & Operate**, and **Reference** serve product users and operators;
**Testing & CI** serves contributors running and interpreting checks;
**Contribute** serves people changing the platform. A menu opens its sidebar.
Register every Markdown page once in [docs/docs.json](docs.json) and link it from
its owning overview. Deep implementation and testing pages can use the owning
tab's `hidden` list when a contributor index links them; they keep their routes
and remain searchable. Cross-link subjects useful to both audiences.

Use relative Markdown links and sentence-case article titles and headings. Keep
sidebar labels short and in Title Case; the navigation can assign a separate
label. Changing a menu or label does not require moving a file: preserve existing
URLs and heading anchors. See the [local preview guide](local-preview.md) for
rendering. Review pages above 1,500 visible words and keep them within the
2,500-word hard limit from AGENTS.md.

When directories, package boundaries, or placement conventions change, update
this guide and affected navigation in the same change.

The optional `deploy/helm/openclaw-observability-demo/` chart owns disposable
telemetry backends. Its `files/dashboard.json` is also the Compose metrics
dashboard; Compose provisioning and scraper configurations remain under
`deploy/metrics/development/`.
