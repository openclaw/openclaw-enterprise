---
created: "2026-12-27"
updated: "2026-12-27"
last_updated_session: authoring-run/dd7982c2-7a0e-439b-98f9-3a31a9d6b1dd
---

# Gateway backup check flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. OCC receives two reads and no archive data. The
command ends at a local report. It cannot import a backup or approve a future
restore.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires `--check` and
  `--archive`, the OCC connection, an authorized key and a Namespace ID.

## Flow

```mermaid
graph TD
  A["Read selected Namespace"] --> B{"Ready?"}
  B -->|No| C["Stop before reading the archive"]
  B -->|Yes| D["Read Installation capabilities"]
  D --> E{"Dedicated OpenClaw and provisioning?"}
  E -->|No| C
  E -->|Yes| F["Run local backup verification"]
  F --> G{"Supported report?"}
  G -->|No| H["Refuse without printing archive details"]
  G -->|Yes| I["Print backup version and check results"]
```

## Execution Trace

### 1. Check the destination

`internal/occclient/client.go:GetNamespace` reads the requested Namespace.
The CLI checks its ID and status. `internal/occclient/client.go:GetInstallation`
reads the Installation. Both `openclaw` and `agentProvisioning` must advertise
`dedicated` in `executionModes`. The server derives those lists from the selected
Drivers. If `openclaw.sandboxDriverUnavailable` is true, the CLI asks the
operator to restore the selected Sandbox before retrying. When Dedicated
OpenClaw is missing, the CLI shows the printable, single-line reason from
`openclaw.settingRefusals.dedicated`, if present. Otherwise it asks the
operator to check both Drivers. A denied read stops the command.
`internal/occcli/refusals.go:withRefusalHint` names the denied read. A missing
Namespace read grant stops the check before it reads the Installation. Changing
the selected Namespace cannot fix an Installation scope refusal.
The check does not establish permission to create resources.

### 2. Verify without uploading

`internal/occcli/agent_import_archive.go:verifyLocalGatewayBackup` copies the
archive to a private directory under the absolute temporary root. The archive
argument, verifier working directory, home and scratch paths remain absolute
even with a relative `TMPDIR`. Before starting OpenClaw, the CLI counts every
tar member, including directories and nonmatching entries. It refuses more
than 16,384: a single-Agent backup can include thousands of workspace files,
but the verifier [retains each entry](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L323-L372)
and [indexes its path](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify.ts#L493-L505)
even when the file is empty.
The 4 GiB expanded-byte limit also covers data after the tar terminator.
It does not interpret the manifest until verification succeeds.
`internal/occcli/agent_import.go:verifyGatewayBackupIn`
runs OpenClaw there without an OCC service key. It discards diagnostics and
limits the JSON report to 1 MiB. It rejects a missing inventory, a checkpoint,
symbolic links or an unrecognized version. A verified SQLite inventory can be
empty. The CLI checks `options.onlyConfig` in the same copy's manifest and
requires `false`. Failure to remove the private directory stops the command.

`internal/occcli/output.go:printItems` prints the selected Namespace, backup
version, verification and placement results. The Installation response does
not establish the runtime image's OpenClaw version. Version matching remains
unchecked. No provisioning request follows.

## Debugging and Verification

- Inspect `occ installation get -o json` if the target lacks Dedicated support.
- Run `openclaw backup verify` privately for archive diagnostics. Do not publish
  raw output. A successful check does not prove a complete workspace or usable
  sessions.
- Use the [OpenShell integration](../testing/openshell.md) for a real verifier
  and the plain k3d profile for refusal before local file access.

## Related docs

- [Check a Gateway backup](../guides/cli.md#check-a-gateway-backup)
- [Agent provisioning](agent-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27 17:59: Resolve private staging paths and bound the verifier inventory (authoring-run/dd7982c2-7a0e-439b-98f9-3a31a9d6b1dd - f1c909903aff82957016feaef1fcd562eca0d60e)

- 2026-12-27 08:37: Name the denied Namespace read before checking Installation access (authoring-run/56897526-c5f9-4979-ab05-c4efb285c108 - 4534ced35d11ce175506b1cd1b1600e19f0741e5)

- 2026-12-27 07:41: Preserve the Installation refusal and scan the expanded archive before verification (authoring-run/f8195301-d519-490f-acfc-b6b9d56cc97d - 394dd88e96f30a3d645bde9af2537573c2787d8b)

- 2026-12-27 06:57: Show the Installation’s Dedicated OpenClaw refusal (authoring-run/5c36c466-54a6-4747-9937-fc84ca816112 - 6bb297a634908d807b8c26f6f6d2a091e439bc3b)

- 2026-12-27 05:49: Reject configuration-only archives and distinguish a Sandbox outage (authoring-run/3f5db25d-4e24-4e7e-adfc-c3f97bc442e3 - 177f4eccfdc2f2b3e069bd11aa0c04dd6e1852db)

- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
