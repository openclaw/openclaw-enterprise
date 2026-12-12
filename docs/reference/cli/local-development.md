# Local development commands

Run these `occ dev` commands from a repository checkout — or standalone without a
checkout for the Kubernetes-only profile — to start and stop a local stack. They use
local development configuration, not the remote connection or
output options in the [CLI command reference](../cli.md). Kubernetes is the supported
local setup for deploying an Agent; follow [Local Setup](../../guides/quickstart.md).

The CLI uses the nearest enclosing checkout identified by its OCE `go.mod` and
`compose.yaml`. The Compose marker must be a regular file or a symlink to one.
An absent marker allows the search to continue; an invalid or unresolvable marker
stops these commands with the exact path to fix. If `go.mod` contains CRLF line
endings, convert the file to LF and retry. These errors do not fall through to
an outer checkout that could own a different stack.

| Command                                         | What it does                                                                                                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `occ dev up`                                    | Starts the selected profile; with no selection, the Kubernetes-only profile. `OCC_DEVELOPMENT_COMPUTE_DRIVER=docker` selects a control-plane preview that cannot deploy Agents.    |
| `occ dev up --open`                             | Opens the local Console URL in the default browser after Kubernetes startup completes (prints a note and skips in headless Linux sessions; unsupported with Docker Compute).       |
| `occ dev up --key-output PATH`                  | Writes the bootstrap service-key file to an absent absolute path in a private directory.                                                                                           |
| `occ dev up --sandbox-network-policy-file FILE` | Selects built-in defaults and adds custom rules for local OpenShell. See [startup network policy](../../guides/deploy/local-sandbox-network-policy.md).                            |
| `occ dev check`                                 | Checks the recorded managed Kubernetes stack’s Agent Sandbox controller before deployment.                                                                                         |
| `occ dev down`                                  | Stops the selected profile, else the recorded one (below). Docker keeps Compose volumes and copied service keys. Kubernetes removes its owned k3d cluster and any Compose volumes. |
| `occ dev down --volumes`                        | Also removes Compose volumes. Docker Compute Namespace networks and local key files remain. Kubernetes cleanup already removes its volumes.                                        |

`occ dev check` uses the current checkout's recorded state and loopback kubeconfig.
If the directory is absent, check the path and its parent before starting a new
stack. If the directory exists but its state is incomplete, check
`OCC_DEVELOPMENT_STATE_DIRECTORY` and inspect the directory before retrying.
It requires an available Agent Sandbox controller replica and prints bounded
rollout diagnostics on failure. A serving controller remains sufficient while
its replacement starts. It does not
change workloads or prove Agent, model, or external-service readiness. Docker
Compute is unsupported; a recorded stack with no Sandbox Driver reports that
no OpenShell dependency was checked. The first-Agent helper runs this check
before creating credentials or Agents.

In the Go Kubernetes helpers, a failed exclusive write removes its newly created
output, including a partial key file. Existing targets stay unchanged. If removal
also fails, the returned error includes both failures.

The Kubernetes image importer pulls directly when the configured development
registry recognizes a digest-pinned reference. For other images, including
local tags from that registry, it exports by ID or digest to a private
directory and assigns the import name inside a single-image Docker archive.
It does not create or remove staging tags in the host container engine.
The importer requires one Docker manifest entry and checks that its config
and layer files exist in the archive. After import, it resolves the name to
the digest reported by the node and registers the digest-qualified reference.

The importer removes the archive paths it acquired, then tries to remove the directory.
If unexpected files remain, it leaves the directory in place, prints a warning
with the path, and reports a cleanup failure. Separately, rollback after a failed
startup can recursively remove the enclosing development state directory.

Compose global options, when needed, must follow `--`. Keep the cleanup command
printed by startup so it selects the same profile and state directory.
`occ dev down` validates `OCC_DEVELOPMENT_CONTROL_PLANE` (along with the Sandbox
and Compute Driver selectors) before teardown, stopping nothing on invalid values.
An explicit Compute Driver selection takes precedence. Otherwise, selecting the
Kubernetes control plane, OpenShell, or `OCC_DEVELOPMENT_STATE_DIRECTORY`
selects Kubernetes cleanup. If none is selected, Compose options after `--`
select Docker (rejected standalone). Otherwise, the default state directory
determines the stack. Inside a source checkout, an absent default directory
selects Docker; outside a checkout, `occ dev down` targets Kubernetes and
reports missing state. Missing or unusable state on the selected Kubernetes
path returns an error without falling back to Docker.

When the state directory alone selects Kubernetes cleanup, whether explicitly
or by default, `occ dev down` refuses a stack recorded by another checkout and
names the owning checkout. Run the command there, or deliberately set
`OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes` to stop that recorded stack from
another checkout. In either case, keep the original state directory setting.
The final line says which stack was stopped.
Kubernetes cleanup rejects Compose options (it uses the recorded state snapshot);
on `occ dev up`, the Kubernetes-only profile rejects Compose options. Use
`scripts/dev-up` and `scripts/dev-down` as the common entry points for every
profile; both resolve the same defaults.
When `scripts/dev-up` fails on the Docker profile, `occ dev up` exits with the
script's status (`2` for a usage or configuration error) and prints nothing
beyond the script's own message.

The Go Local Setup commands write `[occ-dev-timing]` records to the progress output for
image builds, pulls, exports/imports, cluster creation, Compose startup, Helm
installation, and Kubernetes readiness waits. Each record contains a fixed stage,
elapsed milliseconds, and whether the command failed. It excludes arguments,
environment values, and subprocess output. Concurrent commands overlap, so their
durations must not be added as total startup time. These records do not change
command cancellation, readiness checks, or failure handling.

When Kubernetes-only startup returns an error, `[occ-dev-startup]` reports the
selected error's `primary_stage`, or `unknown` when no stage is identified.
`cleanup_failed` records failures in tracked image archive cleanup, network-probe
cleanup, registry detachment, or startup rollback, including canceled sibling
steps. The flag does not cover every resource cleanup.
`parent_context_done` says whether the parent context had ended when the CLI
reported the result. It does not establish that cancellation initiated failure.
Original errors and exit behavior are preserved. The record contains no raw
errors, paths or subprocess output.

`primary_stage=codex-sandbox-preparation` identifies a failure preparing the
dedicated Codex sandbox before private routing setup.

`primary_stage=controller-image-import` identifies a failure while preparing or
importing the development controller image. Inspect the original CLI build or
import error first. For an explicitly selected image, check the selected engine
or configured registry digest as applicable. Check a local registry's current
published binding from the host. Node-side checks require the cluster and registry
attachment to still exist; normal rollback removes them. The stage identifies
the failed operation, not its underlying cause.

For `primary_stage=routing`, optional `routing_operation` identifies the selected
failed step: `manifest-download`, `gateway-api-readiness`, `manifest-filter`,
`manifest-write`, `manifest-apply`, `controller-crd-readiness`,
`controller-rollout`, `gateway-class-apply`, `gateway-class-readiness`, or
`node-pod-cidr`. When known, `routing_controller` is `cert-manager` or
`envoy-gateway`; it is absent for the node Pod CIDR lookup. These fields use fixed
labels, not error text. A canceled sibling or failed cleanup does not replace
the selected failure's routing details. Records from older CLI versions can
omit both fields.

## Select a profile

Export the selection in the shell that runs startup. Unset
`OCC_DEVELOPMENT_COMPUTE_DRIVER` selects Kubernetes Compute. An unset
`OCC_DEVELOPMENT_CONTROL_PLANE` follows the Compute Driver: `kubernetes` on
Kubernetes Compute and `compose` on Docker Compute. So
`OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell`
alone starts the Kubernetes-only OpenShell profile, not the Compose control plane.

| Profile                             | `OCC_DEVELOPMENT_COMPUTE_DRIVER` | `OCC_DEVELOPMENT_CONTROL_PLANE` | `OCC_DEVELOPMENT_SANDBOX_DRIVER` |
| ----------------------------------- | -------------------------------- | ------------------------------- | -------------------------------- |
| Kubernetes-only (default)           | unset or `kubernetes`            | unset or `kubernetes`           | unset or `none`                  |
| Kubernetes-only with OpenShell      | unset or `kubernetes`            | unset or `kubernetes`           | `openshell`                      |
| Compose OCC with Kubernetes compute | unset or `kubernetes`            | `compose`                       | unset, `none`, or `openshell`    |
| Docker Compute preview              | `docker`                         | unset or `compose`              | unset or `none`                  |

The Docker Compute preview runs OCC in Compose and cannot deploy Agents. Its
ready text prints `Compute Driver: Docker`, and its service key is in a
temporary directory outside the state directory. Stop it with
`OCC_DEVELOPMENT_COMPUTE_DRIVER=docker ./bin/occ dev down`.

## Standalone mode (no checkout)

Outside an OpenClaw Enterprise checkout, `occ dev up`, `occ dev check`, and `occ dev down`
manage a Kubernetes-only stack without requiring `git` or host `node`, storing state in
`${XDG_STATE_HOME}/openclaw-enterprise/dev` (or `$HOME/.local/state/openclaw-enterprise/dev`)
when `OCC_DEVELOPMENT_STATE_DIRECTORY` is unset. Coordinated **Release OCE**
binaries auto-pull their stamped `@sha256:` controller/runtime images and
install the stamped OCI Helm chart (verifying `org.opencontainers.image.revision`
against clean embedded VCS metadata; inspect embedded defaults with
`occ version -o json`). CLI-only **Release OCC CLI** binaries omit embedded
image digests, and source builds omit both image and chart defaults; outside a
checkout, set `OCC_DEVELOPMENT_CONTROLLER_IMAGE`, `OCC_KUBERNETES_RUNTIME_IMAGE`,
and `OCC_DEVELOPMENT_CHART_REF` (plus optional `OCC_DEVELOPMENT_CHART_VERSION`
for an `oci://` chart) to supply explicit overrides. With `OCC_DEVELOPMENT_SANDBOX_DRIVER=none`, unset
`OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE` defaults to `workspace-write` and runs the
in-process Go Codex seccomp preparer (explicit `danger-full-access` skips probing while
workloads keep `RuntimeDefault`). Checkout-only options
(`OCC_DEVELOPMENT_COMPUTE_DRIVER=docker`, `OCC_DEVELOPMENT_CONTROL_PLANE=compose`,
`OCC_DEVELOPMENT_SIGN_IN=keycloak`, `OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY`,
`--sandbox-network-policy-file`, and `--sandbox-network-policy-ceiling-file`) refuse
startup before creating state or a cluster.
