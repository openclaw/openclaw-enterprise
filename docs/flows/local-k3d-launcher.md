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
`OCC_K3D_CONTAINER_ENGINE` selects `docker`, `podman` or `podman-rootful`
explicitly; `OCC_K3D_PODMAN_SOCKET` names one exact socket, and an exported
`DOCKER_HOST=unix://…` socket is honored instead of being reset to the
discovered rootless socket. The default state directory is
`$XDG_STATE_HOME/openclaw-enterprise/k3d-<engine>-<harness>`, where
`XDG_STATE_HOME` defaults to `~/.local/state`. Both Podman settings use
`podman` for `<engine>`. `OCC_K3D_STATE_DIR` replaces the full path.
Before discovery, the launcher requires an absolute UTF-8 state path without
`..` components. The shell and CI helpers then resolve a stable path to the same
journal. Replacing a symlink or directory during cleanup can still change the target.

On Linux, the launcher exports `DOCKER_SOCK` for the k3d tools node and
`CONTAINER_HOST` for the Podman CLI, alongside `DOCKER_HOST`. It clears an
inherited `CONTAINER_CONNECTION` so the CLI and preflight use the same socket.

On macOS, a native Unix `CONTAINER_HOST` selects a local Podman service even
when the default Machine is stopped. For Podman, the launcher resolves each
explicit selector (`CONTAINER_HOST`, `DOCKER_HOST`, `OCC_K3D_PODMAN_SOCKET`)
and requires them to select the same socket. Without a socket override,
`podman-rootful` specifies `/run/podman/podman.sock`. Unset named connections
so they cannot redirect the CLI.

The launcher checks each input before resolving it, including the default
Machine path, and checks the resolved target. Both must be absolute UTF-8
paths without ASCII control characters, trailing whitespace, `?`, `#`, or
`%`. These restrictions keep the socket address intact when clients parse
the URL. The launcher refuses ambiguous paths without trying another engine.
It exports the resolved path to both clients and checks an explicitly selected
service with `podman info`.

`scripts/ci/prepare.ts:baseState` records `OCC_K3D_CONTAINER_ENDPOINT` in the
journal. When a journal exists, `scripts/k3d:require_state_endpoint` checks
its endpoint before the launcher displays, reuses, resets, or removes state.
The `demo`, `test`, `reset`, and per-Harness `down` operations hold the lifecycle
lock. A mismatch leaves the journal and demo markers in place.
The same check protects a shared default state directory
and an explicit directory. Use a separate state directory for each VM. The
[launcher guide](../testing/kubernetes.md#develop-with-local-containers-and-k3d)
shows a rootful Lima example. Expect `Engine: Podman` from `./scripts/k3d info`.

With an explicit macOS Podman socket, `down` refuses to clean a Harness if
`demo.json`, `env`, `ready`, or `reset` remains without a journal. This applies
with or without `--harness`. A dangling marker symlink also counts.
Restore the journal only if you can verify that it matches the environment
and endpoint. Otherwise, keep the directory and set `OCC_K3D_STATE_DIR` to
a new directory for the next environment.

With other selections, a missing journal still lets `info` show a live demo,
`copy` copy its password, and `down` remove a stale demo marker. If a journal
exists but is unreadable or lacks an endpoint, those other selections let
`info` report incomplete state without reading demo details or inspecting
containers. Only an absent journal qualifies as missing. A directory or a
dangling symlink at `state.json` counts as an unreadable journal and prevents
copy and cleanup. A recorded endpoint mismatch always stops the command.

A bare `down` selects one engine and endpoint for all Harnesses. On Linux,
each child inherits the selected Podman socket, including one discovered
through a named connection. On macOS, each child repeats the caller’s selection,
including default Machine discovery when used. If a socket alias or the default
Machine resolves to a different endpoint, the child stops before cleanup.
Earlier Harnesses may already have been removed.

If a Podman Machine created the journal before the launcher recorded endpoints,
set that Machine as the default, clear socket overrides, and run `./scripts/k3d down`.
If an older journal records a mutable socket alias, its current target cannot
establish the original VM.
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
removes temporary rootless delegation. These Linux host checks do not run
on macOS. The Lima procedure requires a rootful VM. A successful socket
lookup and API probe establish connectivity but cannot verify that the
service runs rootful or that k3d can start its nodes.

For `copy`, `scripts/k3d` reads each candidate demo file once. With no explicit
selection, it requires one running demo that has the requested password.
`--harness` or `OCC_K3D_STATE_DIR` selects one file directly. The launcher
checks the journal beside the selected demo when it exists. An explicit
macOS Podman socket also requires the journal to exist. Use a trusted local
directory that stays in place during the copy. A symlink to the whole directory
works. The launcher refuses a symbolic or hard link at `demo.json` or at the
selected `state.json` so it does not pair one demo’s password with another
demo’s journal. If a check or demo selection fails, the launcher exits before
starting the clipboard command.
Otherwise, it sends the password through standard input and checks the
command’s exit status.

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

- 2026-12-03 23:27: Explain which links copy refuses and when state paths must stay stable. (authoring-run/1f7a2394-6305-4fd9-a417-fb84301be92a - bcb01634067c)
- 2026-12-03 23:14: Explain state path validation and the Podman directory name. (authoring-run/1b31367f-9353-4707-b741-3ee5eb6a4253 - 79d08140e11c)
- 2026-12-03 23:02: Document how cleanup handles markers left without a journal. (authoring-run/f71ea707-c1a3-4b63-a3ff-f524be050f1c - 79d08140e11c)
- 2026-12-03 22:52: Check every macOS Podman socket selector and its resolved target before use. (authoring-run/8d65951e-c211-46e8-92e0-5a0ad14d26f2 - 79d08140e11c)
- 2026-12-03 22:35: Describe socket selection across recursive cleanup, unreadable journals, and the limits of the macOS probe. (authoring-run/933a5b69-6ce6-4c5d-956e-283cbe5bbc00 - 79d08140e11c)
- 2026-12-03 22:08: Check the selected demo journal before copying and keep the selected engine during cleanup. (authoring-run/9a6140de-897b-47d6-bed9-8734e3a05f64 - 79d08140e11c)
- 2026-12-03 06:15: Describe demo selection before copying a password. (authoring-run/33ceeffc-4f01-49a0-a635-55fa5b21a600 - 62072de9d4)
- 2026-12-03 05:16: Trace foreground Codex demo shutdown and cleanup failures. (authoring-run/dc24cde5-70e1-4030-baa1-4b25bc74c56e - dc734b875d)
- 2026-12-03 02:37: Locate legacy Machine and socket-alias recovery beside the endpoint check. (authoring-run/40fda307-64b7-4f40-9402-00799ffa1b03 - d95502f415d21f5ec08c615e0ea65e9349253fa1)

- 2026-12-03 02:36: Trace native macOS socket selection and journal ownership checks. (authoring-run/40fda307-64b7-4f40-9402-00799ffa1b03 - 3a5c0c849fcb0ee2b6e4dcebe76fe13434275d3f)

- 2026-11-30 09:05: Record socket pinning and state endpoint binding. (authoring-run/c3f1a2d4-5e67-48b0-9a41-2c7d8e5f6a90 - f832fc7a23)
- 2026-11-27 10:41: Trace the local launcher's engine selection, preflight and socket exports. (authoring-run/b502b841-6891-4eca-b62b-853a9d1f4b9c - 8b893b445)
