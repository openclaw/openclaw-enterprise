---
created: "2026-12-27"
updated: "2026-12-27"
last_updated_session: authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39
---

# Gateway backup check and credential preparation flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. The CLI can also validate an unsaved Agent draft,
enroll a fresh key or check a Source. It never uploads the backup, binds a
Source or creates an Agent.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires an archive,
  a selected mode, the OCC connection, an authorized key and a Namespace ID.

## Flow

```mermaid
graph TD
  Enroll{"Fresh enrollment?"} -->|Yes| Access["Refuse a used receipt and check Source create access"]
  Enroll -->|No| A["Read selected Namespace"]
  Access -->|Allowed| A
  Access -->|Refused| C
  A --> B{"Ready?"}
  B -->|No| C["Stop before reading the archive"]
  B -->|Yes| D["Read Installation capabilities"]
  D --> E{"Dedicated OpenClaw and provisioning?"}
  E -->|No| C
  E -->|Yes| Prepare{"Credential preparation?"}
  Prepare -->|No| F["Run local backup verification"]
  Prepare -->|Yes| P["Check model delivery and OpenAI preset"]
  P --> S["Verify private archive snapshot and remove it"]
  S --> Fresh{"Fresh key?"}
  Fresh -->|No| R["Read and check Source metadata"]
  Fresh -->|Yes| T["Show destination and request a fresh key"]
  T -->|Consent| Receipt["Save exclusive attempt receipt"]
  Receipt -->|Saved| U["Register Source with TokenService"]
  Receipt -->|Failed| H
  T -->|Cancel| H
  U -->|Confirmed| Y["Report Source ID without binding it"]
  R -->|Ready OpenAI Source| Y
  U -->|Unknown outcome| X["Stop and reconcile custody"]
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

Fresh enrollment first calls `internal/occcli/agent_import_source.go:preflightImportEnrollment`.
It rejects a used receipt, then checks Source create permission by listing usable
Connection Templates. It does not use any Template from the response.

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

`internal/occcli/agent_import_archive.go:verifyImportSnapshot` stages a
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

### 4. Prepare credentials without restoring old settings

`internal/occcli/agent_import_source.go:importOpenAISource` requires an explicit
OCC origin and Namespace, Dedicated Proxy model delivery and the OpenAI preset.
Enrollment refuses an existing readable Source name. The Source API checks
create permission again on the write.

The CLI uses the same private snapshot as settings preview but reads only the
manifest, not configuration or archived sign-ins. Cleanup must finish before
the CLI prompts for a key or returns a Source ID.

`internal/occcli/agent_import_source.go:enrollImportOpenAI` takes input from a
terminal with echo disabled. It sends one fresh key through
`internal/occclient/client.go:CreateCredentialSource`, with the built-in OpenAI
preset and no Connection Template. The client does not follow redirects.
Before the POST, it creates the private attempt receipt without replacing a file.
It syncs both the receipt and its parent directory. A later invocation cannot
overwrite the receipt. A confirmed response must identify a ready static OpenAI Source with the
requested name in the selected Namespace. A failed or unexpected response
does not establish whether custody began. The CLI does not retry.

For an existing ID, `internal/occclient/client.go:GetCredentialSource` reads
metadata without requesting key material. Neither path authorizes binding,
checks provider-side validity or compares runtime image versions.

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
- 2026-12-27 05:11: Integrate Source preparation with the shared archive check (authoring-run/69d666a6-983a-42d9-8184-4754ec0510f1 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 05:09: Trace fresh OpenAI Source enrollment and metadata checks (authoring-run/81714a9d-04f4-49a8-8ad6-466769e9957f - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:59: Trace settings projection and draft validation (authoring-run/f5a1d0ec-6fe7-43ca-9a89-9bdc91f63863 - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
