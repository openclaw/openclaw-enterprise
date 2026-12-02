---
created: 2026-11-27
updated: "2026-12-02 17:35"
last_updated_session: "authoring-run/9f39fe33-22e5-4d89-bd40-3b9ed1234f63"
---

# Local k3d launcher

## Overview

The local launcher runs the repository's integration lanes on a developer
host through the same preparation CI uses.

## Entry Points

- `scripts/k3d` (action dispatch)
- `scripts/ci/prepare.ts:prepareFile` (preparation handoff)

## Flow

```mermaid
graph TD
  A["Developer action"] --> E["Select the container engine and socket"]
  E -->|Linux Podman| C["Export the socket environment"]
  C --> P{"Linux Podman preflight"}
  E -->|Docker or macOS| D
  P -->|refused| F["Print the host remediation"]
  P -->|passed| D{"Action"}
  D -->|demo or test| R["scripts/ci/prepare.ts"]
  D -->|bare down with no state override| H["Call down --harness for each matching directory"]
  D -->|down with a Harness or state override| S["Lock the directory and check for demo and state files"]
  H -->|each child| S
  S -->|no state| N["Report already down"]
  S -->|state exists| V{"Recorded endpoint matches?"}
  V -->|mismatch| X["Refuse cleanup"]
  V -->|match or unrecorded| K["Invoke cleanup with the saved state"]
  R --> I["Image admission"]
  I --> T["Run the selected test files"]
```

## Execution Trace

### 1. Select the engine

`scripts/k3d:select_engine` discovers a running Docker daemon or Podman API socket.
`OCC_K3D_CONTAINER_ENGINE` selects `docker`, `podman` or `podman-rootful`
explicitly; `OCC_K3D_PODMAN_SOCKET` names one exact socket, and an exported
`DOCKER_HOST=unix://…` socket is honored instead of being reset to the
discovered rootless socket. The default state directory is
`${XDG_STATE_HOME:-$HOME/.local/state}/openclaw-enterprise/k3d-<engine>-<harness>`;
`OCC_K3D_STATE_DIR` replaces that path with an explicit absolute directory.

On Linux the selection exports `DOCKER_SOCK` (the socket k3d mounts into
its tools node) and `CONTAINER_HOST` (the variable the Podman CLI honors;
it ignores `DOCKER_HOST`) beside `DOCKER_HOST`, so k3d and the Podman CLI
use one socket and one image store. A named Podman connection overrides
`CONTAINER_HOST`, so the selection also clears an inherited
`CONTAINER_CONNECTION`; otherwise the CLI and the preflight probe would
follow the named connection to another service. macOS exports stay
unchanged.

The selection exports `OCC_K3D_CONTAINER_ENDPOINT`, the identity of the
chosen service. `scripts/ci/prepare.ts:baseState` records it in the state
journal; `scripts/k3d:require_state_endpoint` admits the recorded endpoint
before any existing-state preparation (including the reset-resume branch,
which would otherwise recreate the database first) and rejects reuse of a
journal created against a different endpoint, and
`scripts/k3d:verify_prepared_endpoint` rejects cleanup mismatches. The
system and user Podman sockets share one state directory name, and
`OCC_K3D_STATE_DIR` removes the engine-specific name entirely, so the
recorded endpoint is the check that keeps a journal bound to the service
that created it. A journal that predates endpoint recording stays
cleanable; only a recorded mismatch is refused.

### 2. Run the Linux Podman preflight

`scripts/k3d:preflight_podman_engine` runs for Podman selections on Linux, before any
cluster, database or image work. It checks, in order: the socket directory
(a missing directory is the first-run state and receives the
service-start remediation), socket access (an ACL grant remediation),
socket presence, and the Podman API answer. The `cpuset` cgroup chain and
the session `oom_score_adj` apply only to the `demo` and `test` actions,
which build the k3d node containers; `down`, `info`, `get`, `copy` and
`reset` keep the socket checks only, so cleanup still runs after a reboot
removes temporary rootless delegation. macOS skips the preflight because
podman-machine runs a rootful virtual machine.

### 3. Hand off to preparation and image admission

The launcher invokes `scripts/ci/prepare.ts` with `OCC_DOCKER_BIN` bound
to the selected engine. `scripts/ci/k3d-image-admission.ts:selectNativeSourceImage` treats a local
image-inspect failure as a cache miss only for the exact Docker and
Podman diagnostics, including Podman 6's
`Error: unable to inspect "<reference>": …: image not known` with exit
code 125; every other failure stays loud.

### 4. Dispatch cleanup

With no `--harness` or `OCC_K3D_STATE_DIR`, `scripts/k3d down` looks for
`state.json` or `demo.json` in the selected engine’s Codex and OpenClaw
directories. It calls `down --harness` for each match and passes the selected
engine in `OCC_K3D_CONTAINER_ENGINE`. That keeps a Podman socket with a name
like `custom.sock` on Podman when the child reads `DOCKER_HOST`. An explicit
Harness or state directory skips this search.

The per-Harness path takes the lifecycle lock, handles stale demo state,
and reports an absent state file as already down. If a state file exists,
`scripts/k3d:verify_prepared_endpoint` refuses a different recorded
endpoint before the launcher invokes `scripts/ci/cleanup.ts`.

## Debugging and Verification

Each preflight refusal prints the host command that fixes it. Host setup
and teardown for both routes are documented in
[Podman-only Linux hosts](../guides/deploy/local-kubernetes-podman.md).

## Related docs

- [CI resource preparation](github-actions-testing/preparation.md) owns the preparation the launcher enters.
- [GitHub Actions testing](github-actions-testing.md) is the parent flow.

## Manual Notes

## Changelog

- 2026-12-02 17:35: Trace recursive down engine propagation and endpoint refusal. (authoring-run/9f39fe33-22e5-4d89-bd40-3b9ed1234f63 - 8ba8a880)
- 2026-11-30 09:05: Record socket pinning and state endpoint binding. (authoring-run/c3f1a2d4-5e67-48b0-9a41-2c7d8e5f6a90 - f832fc7a23)
- 2026-11-27 10:41: Trace the local launcher's engine selection, preflight and socket exports. (authoring-run/b502b841-6891-4eca-b62b-853a9d1f4b9c - 8b893b445)
