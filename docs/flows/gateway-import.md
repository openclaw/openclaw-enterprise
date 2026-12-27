---
created: "2026-12-27"
updated: "2026-12-27"
last_updated_session: authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8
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
Drivers. A read denial stops the command. The check does not establish permission
to create resources.

### 2. Verify without uploading

`internal/occcli/agent_import.go:verifyLocalGatewayBackup` gives the absolute
archive path to the local OpenClaw executable. It uses a temporary home and
passes no service key. The CLI discards verifier diagnostics and limits the
JSON report to 1 MiB. It rejects a missing inventory, a checkpoint, symbolic
links or an unrecognized version. It removes the temporary home on return.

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

- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
