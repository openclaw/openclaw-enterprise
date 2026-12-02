---
created: 2026-11-27
updated: "2026-12-03 02:37"
last_updated_session: "authoring-run/40fda307-64b7-4f40-9402-00799ffa1b03"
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
  E --> P{"Linux Podman preflight"}
  P -->|refused| F["Print the host remediation"]
  P -->|passed| C["Export the socket environment"]
  C --> V{"Existing journal belongs to selected endpoint?"}
  V -->|mismatch| F
  V -->|matched or new| R["scripts/ci/prepare.ts"]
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
`$XDG_STATE_HOME/openclaw-enterprise/k3d-<engine>-<harness>`, where
`XDG_STATE_HOME` defaults to `~/.local/state`. `OCC_K3D_STATE_DIR` overrides it.

On Linux, the launcher exports `DOCKER_SOCK` for the k3d tools node and
`CONTAINER_HOST` for the Podman CLI, alongside `DOCKER_HOST`. It clears an
inherited `CONTAINER_CONNECTION` so the CLI and preflight use the same socket.

On macOS, a native Unix `CONTAINER_HOST` selects a local Podman service even
when the default Machine is stopped. Explicit socket selectors must agree.
The launcher resolves the socket to its target path, exports it to both
clients, and checks an explicitly selected service with `podman info`.
A named connection must be unset so it cannot redirect the CLI.

`scripts/ci/prepare.ts:baseState` records `OCC_K3D_CONTAINER_ENDPOINT` in the
journal. `scripts/k3d:require_state_endpoint` checks that identity before
displaying, reusing, resetting, or removing existing state. Mutations hold
the lifecycle lock. A mismatched selection leaves the journal and demo
markers in place. The same check protects a shared default state directory
and an explicit directory. Use a separate state directory for each VM. The
[launcher guide](../testing/kubernetes.md#develop-with-local-containers-and-k3d)
shows a rootful Lima example. Expect `Engine: Podman` from `./scripts/k3d info`.

For a journal that predates endpoint recording, clear socket overrides and run
`./scripts/k3d down` on the original Podman Machine. If an older journal records
a mutable socket alias, its current target cannot establish the original VM.
Verify the original VM and resources before using the previous launcher there
for cleanup. If you cannot verify them, retain the old directory and use a new one.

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

## Debugging and Verification

Each preflight refusal prints the host command that fixes it. Host setup
and teardown for both routes are documented in
[Podman-only Linux hosts](../guides/deploy/local-kubernetes-podman.md).

## Related docs

- [CI resource preparation](github-actions-testing/preparation.md) owns the preparation the launcher enters.
- [GitHub Actions testing](github-actions-testing.md) is the parent flow.

## Manual Notes

## Changelog

- 2026-12-03 02:37: Locate legacy Machine and socket-alias recovery beside the endpoint check. (authoring-run/40fda307-64b7-4f40-9402-00799ffa1b03 - d95502f415d21f5ec08c615e0ea65e9349253fa1)

- 2026-12-03 02:36: Trace native macOS socket selection and journal ownership checks. (authoring-run/40fda307-64b7-4f40-9402-00799ffa1b03 - 3a5c0c849fcb0ee2b6e4dcebe76fe13434275d3f)

- 2026-11-30 09:05: Record socket pinning and state endpoint binding. (authoring-run/c3f1a2d4-5e67-48b0-9a41-2c7d8e5f6a90 - f832fc7a23)
- 2026-11-27 10:41: Trace the local launcher's engine selection, preflight and socket exports. (authoring-run/b502b841-6891-4eca-b62b-853a9d1f4b9c - 8b893b445)
