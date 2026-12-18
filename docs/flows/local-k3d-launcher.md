---
created: 2026-11-27
updated: "2026-12-18"
last_updated_session: "authoring-run/afaad9e2-cd18-4846-b8c4-37516057fa1a"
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
  E -->|Docker| C["Export the socket environment"]
  E -->|Podman| Q["Check the socket and Podman API"]
  Q -->|refused| F["Name the socket and stop"]
  Q -->|macOS| C
  Q -->|Linux| P{"Host preflight for demo and test"}
  P -->|refused| H["Print the host remediation"]
  P -->|passed or not required| C
  C -->|copy| COPY{"One eligible demo with the requested password?"}
  COPY -->|no| COPYERR["Report failure"]
  COPY -->|yes| CLIP["Send the password to the clipboard command"]
  CLIP -->|failed| COPYERR
  C -->|demo or test| R["scripts/ci/prepare.ts"]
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
explicitly. In automatic mode, a nonempty `DOCKER_HOST` that does not name a
Podman socket selects Docker before these Podman rules run. The rules below
apply only after Podman selection.

`OCC_K3D_PODMAN_SOCKET` names one exact socket. An exported
`DOCKER_HOST=unix://…` socket is used instead of discovery. On macOS, when
that value is not a unix socket and `CONTAINER_CONNECTION` is unset, an
exported `CONTAINER_HOST=unix://…` socket is used the same way, including when
the default Podman Machine socket is absent. A unix `DOCKER_HOST` wins when
both are set. After selection, the launcher sets `CONTAINER_HOST` to the
selected socket and clears `CONTAINER_CONNECTION`, so later Podman commands
use that socket. A named connection would otherwise win over `CONTAINER_HOST`.
The launcher checks the selected socket before `info` and commands that use
the engine, and stops, naming the path, when it is missing or not answering.
`get` and `copy` do not require the socket to be listening, and they still
need a selected socket path. Linux selection does not read `CONTAINER_HOST`
as an input, so a stale value still lets automatic selection try Docker after
Podman discovery fails. Discovery, including macOS `podman machine inspect`,
runs only when no socket is already selected.

The state directory is
`k3d-<engine>-<harness>` under `OCC_K3D_STATE_DIR`.

On Linux the selection also exports `DOCKER_SOCK`, the socket k3d mounts into
its tools node, beside `DOCKER_HOST`. The Podman CLI ignores `DOCKER_HOST`
and uses `CONTAINER_HOST`, which both platforms set from the selected socket.
macOS does not export `DOCKER_SOCK`.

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

### 2. Check the selected Podman socket

`scripts/k3d:preflight_podman_engine` runs for a Podman selection before any
cluster, database, or image work. On macOS it checks that the selected socket
is present and that `podman info` answers within 5 seconds. A missing or
stalled socket stops `info` and commands that use the engine, and names that
path. `get` and `copy` read saved files and skip this check. On Linux it
checks, in order: the socket directory (a missing directory is the first-run
state and receives the service-start remediation), socket access (an ACL grant
remediation), socket presence, and a Podman API answer within 5 seconds. When
the probe expires, an explicit socket stops. Automatic discovery can then try
Docker. The `cpuset` cgroup chain and
the session `oom_score_adj` apply only to Linux `demo` and `test` actions,
which build the k3d node containers; `down`, `info`, `get`, `copy` and
`reset` keep the socket checks only, so cleanup still runs after a reboot
removes temporary rootless delegation. macOS does not run those host checks.

For `copy`, `scripts/k3d` reads each candidate demo file once. With no explicit
selection, it requires one running demo that has the requested password.
`--harness` or `OCC_K3D_STATE_DIR` selects one file directly. If selection
fails, the launcher exits before starting the clipboard command. Otherwise, it
sends the password through standard input and checks the command’s exit status.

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

- 2026-12-12 20:06: Clear a named Podman connection after socket selection on macOS, and limit socket precedence to the Podman branch. (authoring-run/afaad9e2-cd18-4846-b8c4-37516057fa1a - 75e360f2e07446e79d0579d848c027870b0a48cb)
- 2026-12-12 18:21: Point macOS Podman commands at the selected socket and let saved-state reads skip a stopped socket. (authoring-run/cea09466-4e9a-4e1e-97c7-a8d631e76aba - 27acf4322d03bfbbf2858bad2df02b4a1d27aefe)
- 2026-12-12 17:38: Carry the selected engine into bare down and record the macOS socket check. (authoring-run/a37b9be3-3446-4c3c-9607-eb713bde658b - 4fe87a4efd7a95b74005e5ba2f99c446d8667cdf)
- 2026-12-12 17:03: Keep macOS `CONTAINER_HOST` selection off Linux and reject a missing macOS socket. (authoring-run/86824a11-514e-4f10-a377-8c6804721041 - b1fec13bb1cbe8b65ce39d1d09c05be085b92020)
- 2026-12-12 16:28: Use an explicit macOS Podman `CONTAINER_HOST` when Machine discovery is unavailable. (authoring-run/16d5824c-4809-4401-923c-f9bbb5c2e5f6 - 01fb35f3b80ad8547facf92b15ad95f548519d77)
- 2026-12-03 06:15: Describe demo selection before copying a password. (authoring-run/33ceeffc-4f01-49a0-a635-55fa5b21a600 - 62072de9d4)
- 2026-12-03 05:16: Trace foreground Codex demo shutdown and cleanup failures. (authoring-run/dc24cde5-70e1-4030-baa1-4b25bc74c56e - dc734b875d)
- 2026-11-30 09:05: Record socket pinning and state endpoint binding. (authoring-run/c3f1a2d4-5e67-48b0-9a41-2c7d8e5f6a90 - f832fc7a23)
- 2026-11-27 10:41: Trace the local launcher's engine selection, preflight and socket exports. (authoring-run/b502b841-6891-4eca-b62b-853a9d1f4b9c - 8b893b445)
