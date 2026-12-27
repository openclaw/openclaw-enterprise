---
created: "2026-12-27"
updated: "2026-12-27"
last_updated_session: authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39
---

# Gateway backup check flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. The local check makes two OCC reads. Settings
preview also submits an unsaved draft to OCC. Neither uploads the archive,
imports an Agent or approves a restore.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires an archive,
  a selected mode, the OCC connection, an authorized key and a Namespace ID.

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
  G -->|Yes| I{"Preview settings?"}
  I -->|No| J["Print backup version and check results"]
  I -->|Yes| K["Select preferences and construct a new draft"]
  K --> L{"OCC accepts draft?"}
  L -->|Yes| M["Report settings decisions without values"]
  L -->|No| N["Return refusal without creating resources"]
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

In check mode, `internal/occcli/output.go:printItems` prints the selected Namespace, backup
version, verification and placement results. The Installation response does
not establish the runtime image's OpenClaw version. Version matching remains
unchecked. No provisioning request follows.

### 3. Validate an unsaved Agent

`internal/occcli/agent_import_archive.go:readVerifiedGatewayConfig` stages a
private copy. It checks the expanded stream limit, verifies the copy with
scratch in the same directory and reads the declared configuration. It removes
the directory before returning. A cleanup error stops validation.

`internal/occcli/agent_import_settings.go:projectGatewaySettings` copies
supported preferences into a new document. It uses the operator's model and
the native OpenClaw Harness. No archived endpoint or credential is a draft input.

`internal/occclient/client.go:ValidateAgentCreate` posts the draft to the
Namespace's `agents/validate` route. In `packages/occ/src/agent-drafts.ts:validateAgentCreate`,
OCC checks Agent create access, the name, Configuration and topology. With a
Source ID, OCC also checks operate access and Source readiness. Only an empty
HTTP 204 response permits the CLI to print the report. No deployment follows.

## Debugging and Verification

- Inspect `occ installation get -o json` if the target lacks Dedicated support.
- On `404 NOT_FOUND` with `--source-id`, check the Namespace, Source ID and
  operate access. OCC does not distinguish a hidden resource from a missing one.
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

- 2026-12-27 05:16: Explain the same recovery for missing and hidden Sources (authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 04:59: Trace settings projection and draft validation (authoring-run/f5a1d0ec-6fe7-43ca-9a89-9bdc91f63863 - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
