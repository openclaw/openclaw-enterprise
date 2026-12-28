---
created: "2026-12-27"
updated: "2026-12-28"
last_updated_session: authoring-run/ce96587d-c283-4269-9cd0-8b36e86c8415
---

# Gateway backup check flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. The local check makes two OCC reads. Settings
preview submits an unsaved draft to OCC. Source preparation checks an existing
OpenAI Source or registers a fresh project key with TokenService. No mode uploads the archive,
imports an Agent or approves a restore.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires an archive,
  a selected mode, the OCC connection, an authorized key and a Namespace ID.

## Flow

```mermaid
graph TD
  Start{"Fresh enrollment?"} -->|Yes| Pre["Reject existing receipt and check Source create access"]
  Pre --> A
  Start -->|No| A
  A["Read selected Namespace"] --> B{"Ready?"}
  B -->|No| C["Stop before reading the archive"]
  B -->|Yes| Mode{"Settings preview?"}
  Mode -->|Yes| D["Read Namespace Agent capabilities"]
  Mode -->|No| Installation["Read Installation capabilities"]
  Installation --> E
  D --> E{"Dedicated OpenClaw and provisioning?"}
  E -->|No| C
  E -->|Yes| F["Run local backup verification"]
  F --> G{"Full SQLite-only backup?"}
  G -->|No| H["Refuse without printing archive details"]
  G -->|Yes| I{"Preview settings?"}
  I -->|No| S{"Source preparation?"}
  S -->|Existing ID| R["Check ready OpenAI Source metadata"]
  S -->|Fresh key| T["Read the key without echo"]
  T -->|Valid key| Confirm["Display a fresh enrollment phrase; keep echo off"]
  Confirm -->|Cancel or mismatch| Stop
  T -->|Cancel or invalid input| Stop["No receipt or registration"]
  Confirm -->|Exact phrase| P["Save attempt receipt before the single registration request"]
  P --> Outcome["Record confirmed result or reconcile unknown custody"]
  S -->|No| J["Print backup version and check results"]
  I -->|Yes| K["Select preferences and construct a new draft"]
  K --> L{"OCC accepts draft?"}
  L -->|Yes| M["Report settings decisions without values"]
  L -->|No| N["Return refusal without creating resources"]
```

## Execution Trace

### 1. Check the destination

On Windows, `agentImportCommand` refuses `--enroll-openai` before client setup,
the key prompt or receipt creation. The CLI cannot sync the receipt directory
there. This check does not block `--openai-source`.
Fresh enrollment rejects an existing receipt.
`internal/occcli/agent_import_source.go:preflightImportEnrollment` lists usable Connection Templates to check Source create access before prompting. No Template from that response selects the destination.

`internal/occclient/client.go:GetNamespace` reads the requested Namespace.
The CLI checks its ID and status. For preview, `internal/occclient/client.go:GetNamespaceAgentCapabilities`
uses Agent create access in the selected Namespace. The backup check and Source preparation use
`internal/occclient/client.go:GetInstallation` instead. Both `openclaw` and `agentProvisioning` must advertise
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

`internal/occcli/agent_import_archive.go:verifyImportSnapshot` copies the
archive to a private directory. It resolves a relative temporary root from the
operator's working directory before setting verifier paths. Each scan counts
every tar entry, including directories, before filtering. Above 16,384 entries,
the CLI stops before OpenClaw can index the inventory. The 4 GiB expanded-byte
limit includes data after the tar terminator.
It does not interpret the manifest until verification succeeds.
`internal/occcli/agent_import.go:verifyGatewayBackupIn`
runs OpenClaw there without an OCC service key. It discards diagnostics and
limits the JSON report to 1 MiB. It rejects a missing inventory, a checkpoint,
symbolic links or an unrecognized version. A verified SQLite inventory can be
empty. The CLI checks `options.onlyConfig` in the same copy's manifest and
requires `false`. It also requires an explicit empty `postgresSnapshots` array.
The stock verifier can verify both engines. Legacy manifests can omit this array
even when the archive contains PostgreSQL captures. Failure to remove the
private directory stops the command.

In check mode, `internal/occcli/output.go:printItems` prints the selected Namespace, backup
version, verification and placement results. The Installation response does
not establish the runtime image's OpenClaw version. Version matching remains
unchecked. No provisioning request follows.

### 3. Validate an unsaved Agent

Preview reads the primary configuration declared in the verified manifest.
For `$include`, `internal/occcli/agent_import_includes.go:readArchivedIncludes`
scans the same copy once more. It selects explicit configuration assets and
config files explicitly declared under state, workspace or the sole main Agent
payload. An enclosing covered Agent or workspace directory must match its
manifest scope and the file's owner. If workspace and the sole main Agent
share a canonical directory, stock records only the workspace role. A different
configured spelling does not locate files: preview requires one canonical workspace
row matching the sole main root and never resolves a link on the host.
Overlapping asset roots, conflicting skipped declarations and tar members
that alias a selected file are refused. Other payload files are not configuration. Resolution uses archived POSIX names
only. Missing, ambiguous, cyclic, non-JSON or unsupported references stop
preview before draft validation. No source path or value appears in the refusal.

Include graphs allow 64 files, 10 include levels, 128 nested JSON levels and
256 file visits including the root. Captured bytes, expansion bytes counting
repeat visits, and the final encoded object each have a 4 MiB limit.

`internal/occcli/agent_import_settings.go:projectGatewaySettings` copies
the effective verbosity and thinking preferences into a new document. It accepts
a native `agents.entries` roster with one key normalized to `main`, or an implicit main.
Legacy `agents.list` stops before draft validation: normalize a copy and recapture. Each setting overrides only its own default. A fallback list alone does not replace the default primary. The draft uses the operator's model and
the native OpenClaw Harness. No archived endpoint or credential is a draft input.
Preview refuses an ACP main Agent before it sends a native draft. It compares
literal OpenAI model IDs. It marks aliases and other indirect model references
as unresolved without loading source plugins or looking up a provider.
It reports each scope with a configured per-model `agentRuntime.id`: defaults,
main or both. Without either, it reports `agentRuntime.id` without a source path.
It does not print model keys, resolve routing precedence or copy runtime IDs.
The draft always uses `openclaw` for the selected model.
The report marks each configured workspace and the main Agent directory as
replaced. Neither the report nor the draft contains the source paths.

`internal/occclient/client.go:ValidateAgentCreate` posts the draft to the
Namespace's `agents/validate` route. In `packages/occ/src/agent-drafts.ts:validateAgentCreate`,
OCC checks Agent create access, the name, Configuration and topology. With a
Source ID, OCC also checks operate access and Source readiness. Only an empty
HTTP 204 response permits the CLI to print the report. `sourceAccessChecked` does not establish model compatibility. No deployment follows.

### 4. Prepare credentials without restoring old settings

`internal/occcli/agent_import_source.go:importOpenAISource` requires an explicit
OCC origin and Namespace, Dedicated Proxy model delivery and the OpenAI preset.
Enrollment refuses an existing readable Source name. The Source API checks
create permission again on the write.

The CLI uses the same private snapshot as settings preview but reads only the
manifest, not configuration or archived sign-ins. Cleanup must finish before
the CLI prompts for a key or returns a Source ID.

`internal/occcli/agent_import_source.go:enrollImportOpenAI` takes input from a
terminal with echo disabled. The CLI reads the raw line without editing or
trimming it. It rejects control characters such as tabs, invalid UTF-8 and
oversized input. Completing the key line does not authorize transfer. Only a
valid key triggers a fresh one-time confirmation phrase. Echo stays disabled
while the operator types the exact phrase. Empty input, a nonmatching phrase
or interruption cancels without a receipt or Source. The CLI restores the
terminal before writing a receipt or sending
a key through
`internal/occclient/client.go:CreateCredentialSource`, with the built-in OpenAI
preset and no Connection Template. The client does not follow redirects.
Before the POST, it creates the private attempt receipt without replacing a file.
It syncs both the receipt and its parent directory. A later invocation cannot
overwrite the receipt. A confirmed response must identify a ready static OpenAI Source with the
requested name in the selected Namespace.
`packages/occ/src/managed-credential-sources.ts:enrollManagedCredentialSource`
checks Create before it calls TokenService. If OCC returns the named denial for
that grant and Namespace, the CLI records `denied` and asks for IAM review.
For the service key refusal from `apps/controller/src/http/errors.ts:requestFailure`,
`internal/occcli/agent_import_source.go:importSourceRefusal` recognizes the exact
OCC HTTP 401 response. The CLI records `unauthenticated` and requests a new
service key. Other failures, including unrecognized 401 and 403 responses, do not establish whether
custody began. The CLI keeps the attempt receipt and does not retry.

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

- 2026-12-28 17:57: Separate hidden key entry from explicit consent to transfer it. (authoring-run/ce96587d-c283-4269-9cd0-8b36e86c8415 - 5b23c2ffd395fca598aa462110b0f3c771202925)
- 2026-12-28 17:03: Refuse Windows enrollment before the key prompt. (authoring-run/8c6d67dc-f94a-4a88-851a-08f704da2755 - 9aa759ac0bd61bf4222e020acbed4eaf209ef77a)

- 2026-12-28 08:47: Refuse mixed backups and invalid hidden input before enrollment (authoring-run/dc06869a-32a2-4ce0-a0f5-1bac8e6c4116 - b62edf5e59fbdb97a855d916637f8313f5c79edc)

- 2026-12-28 06:23: Trace fresh Source enrollment and read-only reuse (authoring-run/8bc2dc12-39a4-4e4d-b89c-268586a79161 - 052f7dc5ccbe95f18606122094fa2f373a6044a7)

- 2026-12-28 06:01: Use canonical workspace evidence without resolving aliases (authoring-run/b04cec08-9629-46cc-b663-664d7786362e - 27a1fc338ac9e5823029e9d2675c08f98516515b)

- 2026-12-28 04:42: Match shared workspace ownership and explain legacy roster refusal (authoring-run/0003fcf0-c77b-4efd-aab8-210fbf9a564f - 4aa2ad464a8b7bb19fc021586803b7d4bfd0e21e)

- 2026-12-28 03:50: Verify main Agent covers for explicit config fragments (authoring-run/d0573e4b-81fc-4d2c-acb1-9a8f68e01994 - 541a928cb37be8a8f50c93282f7f47f553eb5fff)

- 2026-12-28 02:50: Recognize stock workspace ownership for declared config fragments (authoring-run/56fba6e9-de14-45fd-80fc-3bc03fa73a4d - e21d4ee9eaf736040018cb2525b86d4b02455e4d)

- 2026-12-28 01:34: Reject overlapping config claims and aliased members before projection (authoring-run/bb6d2f91-ee83-42ae-acf0-d25d3723327b - 9d0740372edc38bd38a74adda4e529ef465f0bc5)

- 2026-12-28 01:18: Resolve declared JSON fragments from the verified backup (authoring-run/461d4a1f-d96b-4cf2-a9f1-02410d46e304 - c871a103a73e751767d726fc2a46ef61d4a47137)

- 2026-12-27 18:33: Preserve archive preflight limits and absolute paths for settings preview (authoring-run/28cb12b4-2118-442f-ad11-bd2b89d15087 - e2264ffe27ef8e100e44248258262c6800f76507)

- 2026-12-27 18:01: Report the configured Harness routing scopes without model keys (authoring-run/9e9b9121-774b-4470-a0f9-b12a95e4b023 - 647260192d29fd34778152c2281eaa80fc27026c)

- 2026-12-27 09:23: Distinguish a retained model ID from replaced Harness routing (authoring-run/706d0a60-d7f4-4342-9879-9473efa95969 - a7dd856fa61816702c64ab0d8b7ecb9e01d63ca0)

- 2026-12-27 08:38: Report unresolved model references and reject ACP before validation (authoring-run/0ecddc0f-37f4-4096-b5d1-9ffa98f724ff - 871134fb4eb44f16c918aebca3216d2772531f63)

- 2026-12-27 08:37: Name the denied Namespace read before checking Installation access (authoring-run/56897526-c5f9-4979-ab05-c4efb285c108 - 4534ced35d11ce175506b1cd1b1600e19f0741e5)

- 2026-12-27 08:33: Identify replaced main Agent paths without their values (authoring-run/0be7c84b-5596-412a-b014-0441144a4def - 0708a311d1ea7ac0593c0e62038c72867faea7e7)

- 2026-12-27 07:43: Use Namespace capabilities and normalize the main Agent ID in preview (authoring-run/f8195301-d519-490f-acfc-b6b9d56cc97d - 87e6371531ea25aab7d682c199a265720969e046)

- 2026-12-27 07:41: Preserve the Installation refusal and scan the expanded archive before verification (authoring-run/f8195301-d519-490f-acfc-b6b9d56cc97d - 394dd88e96f30a3d645bde9af2537573c2787d8b)

- 2026-12-27 06:57: Show the Installation’s Dedicated OpenClaw refusal (authoring-run/5c36c466-54a6-4747-9937-fc84ca816112 - 6bb297a634908d807b8c26f6f6d2a091e439bc3b)

- 2026-12-27 05:55: Resolve main preferences and report Source access separately (authoring-run/499a3e1c-103d-436f-a733-1d7ec464e3d0 - 17d97477e9097849fae65b36581b0c6fda8dcecf)
- 2026-12-27 05:49: Reject configuration-only archives and distinguish a Sandbox outage (authoring-run/3f5db25d-4e24-4e7e-adfc-c3f97bc442e3 - 177f4eccfdc2f2b3e069bd11aa0c04dd6e1852db)
- 2026-12-27 05:16: Explain the same recovery for missing and hidden Sources (authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 04:59: Trace settings projection and draft validation (authoring-run/f5a1d0ec-6fe7-43ca-9a89-9bdc91f63863 - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
