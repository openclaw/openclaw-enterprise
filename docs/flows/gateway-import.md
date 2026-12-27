---
created: "2026-12-27"
updated: "2026-12-27"
last_updated_session: authoring-run/5c36c466-54a6-4747-9937-fc84ca816112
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
Drivers. If `openclaw.sandboxDriverUnavailable` is true, the CLI asks the
operator to restore the selected Sandbox before retrying. When Dedicated
OpenClaw is missing, the CLI shows the printable, single-line reason from
`openclaw.settingRefusals.dedicated`, if present. Otherwise it asks the
operator to check both Drivers. A read denial stops
the command. The check does not establish permission to create resources.

### 2. Verify without uploading

`internal/occcli/agent_import_archive.go:verifyImportSnapshot` copies the
archive to a private directory. `internal/occcli/agent_import.go:verifyGatewayBackupIn`
runs OpenClaw there without an OCC service key. It discards diagnostics and
limits the JSON report to 1 MiB. It rejects a missing inventory, a checkpoint,
symbolic links or an unrecognized version. A verified SQLite inventory can be
empty. The CLI checks `options.onlyConfig` in the same copy's manifest and
requires `false`. Failure to remove the private directory stops the command.

In check mode, `internal/occcli/output.go:printItems` prints the selected Namespace, backup
version, verification and placement results. The Installation response does
not establish the runtime image's OpenClaw version. Version matching remains
unchecked. No provisioning request follows.

### 3. Validate an unsaved Agent

In preview mode, the same check reads the configuration declared in the verified manifest before it removes the private copy.

`internal/occcli/agent_import_settings.go:projectGatewaySettings` copies
the effective verbosity and thinking preferences into a new document. Each setting in `agents.entries.main` overrides only its own default. A fallback list alone does not replace the default primary. The draft uses the operator's model and
the native OpenClaw Harness. No archived endpoint or credential is a draft input.

`internal/occclient/client.go:ValidateAgentCreate` posts the draft to the
Namespace's `agents/validate` route. In `packages/occ/src/agent-drafts.ts:validateAgentCreate`,
OCC checks Agent create access, the name, Configuration and topology. With a
Source ID, OCC also checks operate access and Source readiness. Only an empty
HTTP 204 response permits the CLI to print the report. `sourceAccessChecked` does not establish model compatibility. No deployment follows.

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

- 2026-12-27 06:57: Show the Installation’s Dedicated OpenClaw refusal (authoring-run/5c36c466-54a6-4747-9937-fc84ca816112 - 6bb297a634908d807b8c26f6f6d2a091e439bc3b)

- 2026-12-27 05:55: Resolve main preferences and report Source access separately (authoring-run/499a3e1c-103d-436f-a733-1d7ec464e3d0 - 17d97477e9097849fae65b36581b0c6fda8dcecf)
- 2026-12-27 05:49: Reject configuration-only archives and distinguish a Sandbox outage (authoring-run/3f5db25d-4e24-4e7e-adfc-c3f97bc442e3 - 177f4eccfdc2f2b3e069bd11aa0c04dd6e1852db)
- 2026-12-27 05:16: Explain the same recovery for missing and hidden Sources (authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 04:59: Trace settings projection and draft validation (authoring-run/f5a1d0ec-6fe7-43ca-9a89-9bdc91f63863 - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
