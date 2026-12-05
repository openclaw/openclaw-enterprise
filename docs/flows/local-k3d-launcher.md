---
created: 2026-11-27
updated: "2026-12-03 23:27"
last_updated_session: "authoring-run/1f7a2394-6305-4fd9-a417-fb84301be92a"
---

# Local k3d launcher

## Overview

The local launcher prepares a developer's Kubernetes environment through the
same preparation path CI uses. It then runs the selected tests or starts a
foreground demo.

## Entry Points

- `scripts/k3d` (action dispatch)
- `scripts/ci/prepare.ts:prepareFile` (preparation handoff)
- `scripts/k3d-demo.ts:main` (foreground Codex demo and teardown)

## Flow

```mermaid
graph TD
  A["Developer action"] --> E["Select the container engine and socket"]
  E --> P{"Linux Podman preflight"}
  P -->|refused| F["Print the host remediation"]
  P -->|passed| C["Export the socket environment"]
  C -->|copy| COPY{"One eligible demo with the requested password?"}
  COPY -->|no| COPYERR["Report failure"]
  COPY -->|yes| OWN{"Journal beside the selected demo?"}
  OWN -->|present| MATCH{"Recorded endpoint matches?"}
  MATCH -->|no| COPYERR
  MATCH -->|yes| CLIP["Send the password to the clipboard command"]
  OWN -->|missing| FORWARD{"Explicit macOS Podman socket?"}
  FORWARD -->|yes| COPYERR
  FORWARD -->|no| CLIP
  CLIP -->|failed| COPYERR
  C -->|demo or test| V{"Existing journal belongs to selected endpoint?"}
  V -->|mismatch| F
  V -->|matched or new| R["scripts/ci/prepare.ts"]
  R --> I["Image admission"]
  I -->|test or native OpenClaw demo| T["Run the selected test files"]
  I -->|Codex demo| DEMO["Run the foreground demo"]
  DEMO -->|signal or failure| CLEAN["Try state removal and each registered cleanup"]
  CLEAN -->|any failure| ERR["Report failures and exit nonzero"]
  CLEAN -->|success| OK["Report that the demo stopped"]
```

## Execution Trace

### 1. Select the engine

`scripts/k3d:select_engine` discovers a running Docker daemon or Podman API socket.
`OCC_K3D_CONTAINER_ENGINE` selects `docker`, `podman`, or `podman-rootful`
explicitly; `OCC_K3D_PODMAN_SOCKET` names one exact socket, and an exported
`DOCKER_HOST=unix://…` socket is honored instead of being reset to the
discovered rootless socket. The default state directory is
`$XDG_STATE_HOME/openclaw-enterprise/k3d-<engine>-<harness>` (`podman` for both
Podman settings); `OCC_K3D_STATE_DIR` replaces the full path. Before discovery,
the launcher requires an absolute UTF-8 state path without `..` components so
shell and CI helpers resolve to the same journal.

On Linux, the launcher exports `DOCKER_SOCK`, `CONTAINER_HOST`, and
`DOCKER_HOST`, and clears any inherited `CONTAINER_CONNECTION` so the Podman CLI
and k3d share one socket.

On macOS, a native Unix `CONTAINER_HOST` selects a local Podman service even
when the default Machine is stopped. `scripts/k3d:select_macos_podman_socket`
resolves every explicit selector (`CONTAINER_HOST`, `DOCKER_HOST`,
`OCC_K3D_PODMAN_SOCKET`, or `/run/podman/podman.sock` for `podman-rootful`),
requires them to match the same socket, and rejects any non-UTF-8, relative, or
URL-ambiguous path (control characters, trailing whitespace, `?`, `#`, `%`)
before or after canonicalization without falling back to another engine. It
requires `CONTAINER_CONNECTION` to be unset, exports the resolved path to both
clients, and verifies an explicit socket with `podman info`.

`scripts/ci/prepare.ts:baseState` records `OCC_K3D_CONTAINER_ENDPOINT` in the
journal. Under the lifecycle lock for mutating actions,
`scripts/k3d:require_state_endpoint` verifies the recorded endpoint before
displaying, reusing, resetting, or cleaning state; a mismatch fails closed and
leaves journals and markers intact. Use a separate `OCC_K3D_STATE_DIR` per VM
(see the [launcher guide](../testing/kubernetes.md#develop-with-local-containers-and-k3d)).

- **Explicit macOS Podman sockets:** `down` refuses to clean a Harness if
  `demo.json`, `env`, `ready`, or `reset` exists without a verified journal
  (including dangling symlinks). Restore a verified journal or start in a new
  `OCC_K3D_STATE_DIR`.
- **Other selections:** An absent journal still lets `info` show a live demo,
  `copy` copy its password, and `down` remove a stale `demo.json`. An unreadable
  or endpoint-less journal (including a directory or dangling symlink at
  `state.json`) makes `info` report incomplete state without inspecting
  containers and blocks `copy` and `down`; a pre-journal default Podman Machine
  state remains cleanable via default discovery.
- **Bare `down`:** Selects one engine and endpoint for all Harnesses. On Linux,
  children inherit the selected socket; on macOS, children repeat the caller's
  selection and stop if the resolved endpoint changes between Harnesses. If an
  older journal recorded a mutable socket alias, verify the original VM before
  cleaning it with the previous launcher or move to a new state directory.

### 2. Run the Linux Podman preflight

`scripts/k3d:preflight_podman_engine` runs for Podman selections on Linux, before any
cluster, database or image work. It checks, in order: the socket directory
(a missing directory is the first-run state and receives the
service-start remediation), socket access (an ACL grant remediation),
socket presence, and the Podman API answer. The `cpuset` cgroup chain and
the session `oom_score_adj` apply only to the `demo` and `test` actions,
which build the k3d node containers; `down`, `info`, `get`, `copy` and
`reset` keep the socket checks only, so cleanup still runs after a reboot
removes temporary rootless delegation. macOS skips these Linux host checks;
Lima requires a rootful VM, which the socket probe alone cannot verify.

For `copy`, `scripts/k3d` reads each candidate `demo.json` once (requiring one
running demo unless `--harness` or `OCC_K3D_STATE_DIR` selects one) and checks
the adjacent `state.json` before starting the clipboard command. Explicit macOS
Podman sockets require that journal to exist. `copy` rejects symbolic or hard
links at `demo.json` or `state.json` (a symlink to the directory itself works)
so one demo's password cannot be paired with another demo's journal.

### 3. Hand off to preparation and image admission

The launcher invokes `scripts/ci/prepare.ts` with `OCC_DOCKER_BIN` bound
to the selected engine. `scripts/ci/k3d-image-admission.ts:selectNativeSourceImage` treats a local
image-inspect failure as a cache miss only for the exact Docker and
Podman diagnostics, including Podman 6's
`Error: unable to inspect "<reference>": …: image not known` with exit
code 125; every other failure stays loud.

### 4. Stop the foreground Codex demo

For the Codex demo, `scripts/k3d` writes a provisional process ID to the state
file and starts `scripts/k3d-demo.ts:main`. The demo registers topology cleanup
callbacks, checks a model turn, writes the connection details, and waits for
SIGINT or SIGTERM.

On a stop signal or failure, `main` removes its signal listeners, attempts to
remove the state file, and awaits each registered cleanup in order. A failed
removal or callback does not stop later callbacks. The command reports any
demo and cleanup failures and exits nonzero. It reports successful shutdown
only when the demo and teardown both succeed.

## Debugging and Verification

Each preflight refusal prints the host command that fixes it. Host setup
and teardown for both routes are documented in
[Podman-only Linux hosts](../guides/deploy/local-kubernetes-podman.md).

## Related docs

- [CI resource preparation](github-actions-testing/preparation.md) owns the preparation the launcher enters.
- [GitHub Actions testing](github-actions-testing.md) is the parent flow.

## Manual Notes

## Changelog

- 2026-12-03 23:27: Trace macOS Podman socket selection, path validation, and journal ownership checks across info, copy, and cleanup. (authoring-run/1f7a2394-6305-4fd9-a417-fb84301be92a - bcb01634067c)
- 2026-12-03 06:15: Describe demo selection before copying a password. (authoring-run/33ceeffc-4f01-49a0-a635-55fa5b21a600 - 62072de9d4)
- 2026-12-03 05:16: Trace foreground Codex demo shutdown and cleanup failures. (authoring-run/dc24cde5-70e1-4030-baa1-4b25bc74c56e - dc734b875d)
- 2026-11-30 09:05: Record socket pinning and state endpoint binding. (authoring-run/c3f1a2d4-5e67-48b0-9a41-2c7d8e5f6a90 - f832fc7a23)
- 2026-11-27 10:41: Trace the local launcher's engine selection, preflight and socket exports. (authoring-run/b502b841-6891-4eca-b62b-853a9d1f4b9c - 8b893b445)
