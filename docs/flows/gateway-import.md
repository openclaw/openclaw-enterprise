---
created: "2026-12-27"
updated: "2026-12-28"
last_updated_session: authoring-run/af714123-16fa-41eb-ba85-ce97aba37084
---

# Gateway backup check and credential preparation flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. The CLI can review workspace files locally, validate
an unsaved Agent draft, enroll a fresh key or check a Source. The worker refuses
new target version checks because it cannot verify admission commissioning.
The CLI does not upload the backup, bind a Source or create an Agent.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires an archive
  and a selected mode. Only workspace review works without an OCC connection,
  an authorized key and a Namespace ID.

## Flow

```mermaid
graph TD
  Version{"Check target package?"} -->|Yes| Local["Verify archive locally"]
  Version -->|No| Review
  Local --> Metadata["POST version and request ID"]
  Metadata --> Grants{"Agent and Configuration create?"}
  Grants -->|Denied| C
  Grants -->|Allowed| Queue["Queue actor-scoped work under Namespace lock"]
  Queue --> Started{"Prior dispatch intent?"}
  Started -->|No| Recheck{"Worker confirms both grants?"}
  Recheck -->|No| Deny["Report denial or dependency failure"]
  Recheck -->|Yes| Refuse["Record non-creation and commissioning refusal"]
  Refuse --> Read["Release slot and return refusal on owner lookup"]
  Started -->|Yes| Cleanup["Withhold unpublished result and reconcile cleanup"]
  Cleanup --> Pending{"Cleanup verified?"}
  Pending -->|No| Retry["Defer cleanup without another dispatch"]
  Pending -->|Yes| Failed["Record failure without a version"]
  Review{"Review workspace?"} -->|No| Enroll{"Fresh enrollment?"}
  Enroll -->|Yes| Access["Refuse a used receipt and check Source create access"]
  Enroll -->|No| A["Read selected Namespace"]
  Access -->|Allowed| A
  Access -->|Refused| C
  A --> B{"Ready?"}
  B -->|No| C["Stop before reading the archive"]
  B -->|Yes| Mode{"Settings preview?"}
  Mode -->|Yes| D["Read Namespace Agent capabilities"]
  Mode -->|No| Installation["Read Installation capabilities"]
  Installation --> E
  D --> E{"Dedicated OpenClaw and provisioning?"}
  E -->|No| C
  E -->|Yes| Prepare{"Credential preparation?"}
  Review -->|Yes| Bound["Check archive limits and index paths"]
  Bound -->|Allowed| Verify["Verify copy, workspace ownership and main configuration"]
  Verify -->|Valid| Inventory["Hash candidates, remove copy and print private inventory"]
  Bound -->|Refused| H
  Verify -->|Refused| H
  Prepare -->|No| F["Run local backup verification"]
  Prepare -->|Yes| P["Check model delivery and OpenAI preset"]
  P --> S["Verify private archive snapshot and remove it"]
  S --> Fresh{"Fresh key?"}
  Fresh -->|No| R["Read and check Source metadata"]
  Fresh -->|Yes| T["Show destination and request a fresh key"]
  T -->|Consent| Receipt["Save exclusive attempt receipt"]
  Receipt -->|Saved| Acl{"OCC permits Source create?"}
  Acl -->|Yes| U["Register Source with TokenService"]
  Acl -->|Named denial| Denied["Record denial and request IAM review"]
  Acl -->|Service key rejected| Auth["Record refusal and request a new service key"]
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

Workspace review goes directly to [local review](#5-review-captured-workspace-files).
Fresh enrollment checks the Source name against the OCC plain text rule before
it calls `internal/occcli/agent_import_source.go:preflightImportEnrollment`.
It rejects a used receipt, then checks Source create permission by listing usable
Connection Templates. It does not use any Template from the response.

`internal/occclient/client.go:GetNamespace` reads the requested Namespace.
The CLI checks its ID and status. For preview, `internal/occclient/client.go:GetNamespaceAgentCapabilities`
uses Agent create access in the selected Namespace. Check and Source modes use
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

`internal/occcli/agent_import_archive.go:withImportSnapshot` resolves `TMPDIR`
against OCC's working directory before creating the private copy. The verifier
gets absolute archive, working and scratch paths. `scanGatewayArchive` caps
each scan at 16,384 logical members before any visitor, bounding verifier path
indexes. The 4 GiB expanded limit includes trailing data; workspace review
rejects bytes after the tar terminator.

`internal/occcli/agent_import.go:verifyGatewayBackupIn` runs OpenClaw without
an OCC key, discards diagnostics and caps reports at 1 MiB. Reject missing
SQLite inventory, checkpoints, symlinks and unrecognized versions. Verified
inventory may be empty. Only after verification, require `options.onlyConfig:
false` in the same manifest. Cleanup failure stops the command.

`internal/occcli/output.go:printItems` reports Namespace, backup version,
verification and placement. Installation capabilities cannot prove package
version: `--check` leaves it unchecked and never provisions.

### 3. Validate an unsaved Agent

`readArchivedIncludes` resolves explicit configs in state, workspace or sole main Agent payloads. Scopes must match the owner; workspace wins an exact sole-main directory tie.
Missing, ambiguous, non-JSON or cyclic inputs fail privately.
Limits: 64 files, 10 include levels, 128 JSON levels, 256 visits; 4 MiB each for
captured bytes, expansion counting repeats, and output. Workspace review refuses includes.

`internal/occcli/agent_import_settings.go:projectGatewaySettings` accepts implicit
main or one native `agents.entries` key normalized to `main`. For legacy
`agents.list`, normalize a copy and recapture. ACP stops before draft submission.
Main verbosity and thinking override their respective defaults; fallbacks alone
retain the inherited primary. The draft selects the operator's model and native
OpenClaw Harness, never archived credentials or endpoints. Literal OpenAI IDs
can match; aliases remain unresolved without provider or plugin lookup.
Wildcard paths report replaced routing by scope, never source model keys or
runtime IDs. Without configured routing, report only `agentRuntime.id`.
Workspace and main Agent directory decisions disclose no source paths.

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
terminal with echo disabled. If the command receives SIGTERM at the prompt, it
stops reading, restores the terminal and exits without a receipt or POST. With
consent, it sends one fresh key through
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

### 5. Review captured workspace files

`internal/occcli/agent_import_workspace.go:reviewGatewayWorkspace` checks the
archive index before verification. After verification, it reads the manifest
and declared configuration from the same copy. The default workspace must
belong to the state asset for one main Agent. Entry and size limits include
omitted files and directories. A directory with a document suffix is not a
file candidate. The CLI checks the workspace and Agent paths before review.

`classifyWorkspaceFile` separates inactive bootstrap files from ordinary
[document candidates](../guides/cli.md#review-workspace-files-locally).
The CLI checks text and destination collisions, then reports relative paths,
sizes and digests. Other files contribute only to the omission count.
Cleanup precedes output. Review does not select or restore any file.

- Review accepts up to 16,384 archive entries and 4 MiB of path names. Each
  printable ASCII path can have up to 1,024 bytes, 32 components and 255 bytes
  per component. Links and ambiguous or conflicting paths stop review.
- The workspace limit is 1,024 entries and 16 MiB total, including omissions.
  Each file must fit in 1 MiB. Candidates require UTF-8 without NUL. The root
  files `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` have a 16 KiB limit
  each. They remain inactive.
- Under `docs/` and `memory/`, review considers regular Markdown and text files,
  including numeric data. Names
  must start with a letter or digit. Use letters, digits, spaces, underscores
  or hyphens before the `.md` or `.txt` suffix. Review excludes nested
  instructions, executable files, markup with angle brackets, fenced code and
  terminal controls. It does not infer sensitivity from file names.
  For `docs/notes/week 1.md` it proposes `imported/notes/week 1.md`. A second
  file at `memory/notes/week 1.md` would cause a conflict.

### 6. Measure the target without uploading

`internal/occcli/agent_import_version.go:checkGatewayTargetVersion` verifies locally.
POST sends version and request ID. Generated IDs require a complete stderr notice.
`checkGatewayImportVersion` checks both create grants, Namespace readiness and
Compute support. Namespace locking serializes replay; changed input conflicts.
Competing requests never learn the holder’s ID. [0166](../../migrations/0166_gateway_version_checks.sql)
bounds active checks without changing ordinary writes. GET rechecks actor,
grants and 15-minute expiry. Fixed remedies omit Driver diagnostics.
The installer supplies no manifest bytes. Offline evidence awaits commissioning;
the registry reader verifies the pinned platform manifest.

`apps/controller/src/worker.ts:processGatewayVersion` renews the claim and
rechecks both Namespace create grants at dispatch, immediately before CREATE,
and before settlement. When IAM denies a grant, the worker records the original
actor, denied action, resource and decision evidence in the transaction that
fails the work. GET and replay distinguish `authorization` from `dependency`.
Restore an unavailable dependency and start a new check; no denial is audited.
Unknown failures remain `measurement`.

**Current release:** `gateway-version-commissioning.ts` refuses new execution
because no trusted source verifies independent security-administrator commissioning.
After authorization, the worker atomically records non-creation and failure under
the live never-started claim. No registry lookup, workload discovery, Job or
package comparison occurs. GET and exact replay return `commissioning`. This
releases the execution slot. A second request gets its own refusal, not a busy
error. No grant, image manifest, label or configuration flag substitutes for
[commissioning evidence](https://github.com/openclaw/openclaw-enterprise/blob/ecea518e83a9ef2e864b402af723e148a79f0991/specs/rfcs/20261227-gateway-import.md#driver-contracts).

**Existing custody:** Do not mark an earlier uncertain CREATE absent. Retain
its [original placement](../../migrations/0167_gateway_version_placements.sql),
Job and Pod UIDs and cleanup obligation. Reauthorize before continuing a
[private handoff](../../migrations/0168_gateway_version_continuations.sql).
Missing commissioning withholds any unpublished version, permits no gate patch,
and leaves cleanup pending until absence is verified. Cleanup itself does not
require commissioning. Historical terminal receipts retain their actor, image
and expiry checks; they are not authority for a new measurement or import.

The pre-gate fork qualification exercised version comparison and unrelated Stop
progress. It did not verify independent commissioning. Those positive assertions
remain separate obligations; a stock refusal proves neither.

## Debugging and Verification

For a refused target check, inspect `worker.completed` for `agent.import_version`.
The `GATEWAY_VERSION_` code distinguishes Pod phase, exit, image identity,
termination message, Job completion, cleanup, authorization and dependency outages. The event
contains neither the raw error nor the termination message. A cleanup retry
retains the initial refusal in `reasonCode` if measurement failed.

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

- 2026-12-28 05:20: Defer offline manifest input until commissioning (authoring-run/af714123-16fa-41eb-ba85-ce97aba37084 - 002a7eb474885fe86ee75077925bbda762a97248)

- 2026-12-28 04:43: Match shared workspace ownership and explain legacy roster refusal (authoring-run/317bb558-e357-49b0-82e1-ed3fbdae7670 - d0cf890e6d588b9a03a91bcf90cbc80f9b5659eb)

- 2026-12-28 03:50: Verify main Agent covers for explicit config fragments (authoring-run/27d33b83-d97f-4814-ab36-22aec1b297c1 - c621b4a72ac93bf4979b5c9d8f5b9f63a96cface)

- 2026-12-28 02:56: Require delivery of generated recovery IDs before version requests (authoring-run/d2edec95-f0c5-4e77-a9bd-8ff294eda71f - 1d524616df8452632c9cf3fa8e9933af7825d4ce)

- 2026-12-28 02:53: Recognize stock workspace ownership for declared config fragments (authoring-run/7388cb75-373d-465c-8a0f-b9a3e49c13a3 - f618c52741ae301b27822f70dfdf5aff22378cea)

- 2026-12-28 02:35: Show commissioning refusal and cleanup of earlier work (authoring-run/bf905ecd-f4fa-4d6e-9b8d-0b3f5ace1a34 - f869f64d82a44e6f2c72f04478e54a8b563c281e)

- 2026-12-28 01:31: Resolve declared archive includes for unsaved settings only (authoring-run/3fe6024d-ea6d-4727-9068-03a609869f02 - bc62168627c28d7c639ca34f8a6573b6c611c8a6)

- 2026-12-27 23:50: Require independent commissioning before inspection (authoring-run/98243c94-f507-4f1d-b687-df229a7eebb4 - f338a9dec1bb5337578d6000b2323a3f646e53a7)

- 2026-12-27 23:41: Retain gate recheck decisions before cleanup (authoring-run/e8e8fc98-7cc5-4b4e-b495-ce217ebddaad - 2201dd57e6a5e82091220ffb160dcf798c18173a)

- 2026-12-27 23:33: Bound the pre-gate wait (authoring-run/c9f66838-36e9-4dd0-a501-8857d40ada84 - 4b6bf601dfcaba0b8a6793f3caab106fbb4a013d)

- 2026-12-27 21:17: Trace single-use post-release observations and deferred result cleanup (authoring-run/6f447aa4-ab91-417e-a418-a9cf9b75f2c6 - 668d5153c24191a8b3e42ceadfecd9ab3388f3f9)

- 2026-12-27 21:01: Trace deferred recovery cleanup on the original placement (authoring-run/97cb2984-00fb-4956-8abc-188e877031f5 - fac1cbeda726c0ba6ebc51894e28eda063f35b03)

- 2026-12-27 20:49: Separate version-check outages from denials (authoring-run/5a93c89f-cb89-4915-9c62-629802a13060 - 2b3149127eb1c704e292f8397b12097525bd0610)

- 2026-12-27 18:59: Bound all snapshot modes before inspection and report configured Harness scopes (authoring-run/9342c263-b8a0-4104-a1ea-b84b237f2789 - 700054b3775da2305509e9dd0aa0dbe5c5a418be)

- 2026-12-27 18:13: Trace version-check IAM denials through worker settlement (authoring-run/fdc2e1cc-9976-44f8-b66b-621e7c44a956 - eea0d82962ec6c51c0974369538a6edc81d733e1)

- 2026-12-27 14:03: Report version failures and occupied checks without disclosing other requests (authoring-run/f202d197-68bc-455e-938c-bb2d5b3389ed - 169d6af58a90b80eb23f62b03dbdacac6699d905)

- 2026-12-27 13:54: Isolate version work from ordinary queue writes (authoring-run/3d70ad52-a827-4bc0-89ce-08637a74c2df - 002ce9c5c047b2162553dc1421469d49095c2b54)

- 2026-12-27 13:29: Wait for Pod and Job completion (authoring-run/db7e4497-50da-4cd6-bd39-e769ddd395e6 - 9fc973d7de46cd0adf8c01cd3366ee5e69ac580c)

- 2026-12-27 13:06: Distinguish target measurement and settlement refusals (authoring-run/dbe71132-1c37-4fed-9ce9-bf3ef2746d4e - 605eecef23f0bc878805a1beadb522f21e2e65b7)

- 2026-12-27 12:32: Trace the verified Gateway version queue migration (authoring-run/2cb3aa00-8345-4609-b7f7-d9a5d52cc050 - ddd32df8452c3747059ebc31fbe03d06de24ced7)

- 2026-12-27 11:28: Verify the local k3d manifest before dispatch (authoring-run/38b218b2-1e1d-411b-91b3-6dc3f2837507 - 2bcdce527aad57ef8714c278c0e675f4d3e629d0)

- 2026-12-27 11:23: Distinguish Kubernetes rejection from uncertain Job creation (authoring-run/9759cc83-2306-4e64-9b70-29cbbfc39592 - 70daada9eb059092abd688e625b751787f77c737)

- 2026-12-27 10:42: Trace the metadata-only target package check and lease-owned cleanup (authoring-run/569585d4-3df7-4e43-ad84-e1b26f4b8d7b - 31cbf1e39404383f3b8c61638feae375cc49020e)

- 2026-12-27 09:54: Check document eligibility on regular files and admit numeric text (authoring-run/bf52316d-35bd-43bf-810a-69d7afe3c606 - 5e0beff06ca600d9d90f8277af8953d831afa66c)

- 2026-12-27 09:25: Record confirmed admission failures and list candidate names without guessing sensitivity (authoring-run/aa25e290-7b85-4b18-8727-a58b8f5ec525 - a3a8979de0ea1c6eff2a9ae815d7e468ef99d643)

- 2026-12-27 09:23: Distinguish a retained model ID from replaced Harness routing (authoring-run/706d0a60-d7f4-4342-9879-9473efa95969 - a7dd856fa61816702c64ab0d8b7ecb9e01d63ca0)

- 2026-12-27 08:40: Review files offline and validate Source names before enrollment (authoring-run/53f650d7-f33b-4649-99ac-a89e0f641a57 - ec3f2b94c7da1a42ca5fff7d48025cfcbcf4ada0)

- 2026-12-27 08:38: Report unresolved model references and reject ACP before validation (authoring-run/0ecddc0f-37f4-4096-b5d1-9ffa98f724ff - 871134fb4eb44f16c918aebca3216d2772531f63)

- 2026-12-27 08:37: Name the denied Namespace read before checking Installation access (authoring-run/56897526-c5f9-4979-ab05-c4efb285c108 - 4534ced35d11ce175506b1cd1b1600e19f0741e5)

- 2026-12-27 08:33: Identify replaced main Agent paths without their values (authoring-run/0be7c84b-5596-412a-b014-0441144a4def - 0708a311d1ea7ac0593c0e62038c72867faea7e7)

- 2026-12-27 07:43: Use Namespace capabilities and normalize the main Agent ID in preview (authoring-run/f8195301-d519-490f-acfc-b6b9d56cc97d - 87e6371531ea25aab7d682c199a265720969e046)

- 2026-12-27 07:41: Preserve the Installation refusal and scan the expanded archive before verification (authoring-run/f8195301-d519-490f-acfc-b6b9d56cc97d - 394dd88e96f30a3d645bde9af2537573c2787d8b)

- 2026-12-27 06:57: Show the Installation’s Dedicated OpenClaw refusal (authoring-run/5c36c466-54a6-4747-9937-fc84ca816112 - 6bb297a634908d807b8c26f6f6d2a091e439bc3b)

- 2026-12-27 06:53: Trace local review of nested workspace files and inactive instructions (authoring-run/3e755559-7f28-4e3a-919d-d09c3197fe5f - 67527f103332175ddffebbd4a3e11cc9fe115061)

- 2026-12-27 06:13: Trace prompt cancellation and confirmed Source create denial (authoring-run/f2a06dc3-ca1a-4d01-8c5d-4660a2682bcf - 57a03bced06ba890243cbe319eef9be854a8051b)
- 2026-12-27 05:55: Resolve main preferences and report Source access separately (authoring-run/499a3e1c-103d-436f-a733-1d7ec464e3d0 - 17d97477e9097849fae65b36581b0c6fda8dcecf)
- 2026-12-27 05:49: Reject configuration-only archives and distinguish a Sandbox outage (authoring-run/3f5db25d-4e24-4e7e-adfc-c3f97bc442e3 - 177f4eccfdc2f2b3e069bd11aa0c04dd6e1852db)
- 2026-12-27 05:16: Explain the same recovery for missing and hidden Sources (authoring-run/fadae319-462a-4a05-8da0-3d9d7f315f39 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 05:11: Integrate Source preparation with the shared archive check (authoring-run/69d666a6-983a-42d9-8184-4754ec0510f1 - 49e7f44df091f1e77f3f26cf1de8b7599c0e76f0)
- 2026-12-27 05:09: Trace fresh OpenAI Source enrollment and metadata checks (authoring-run/81714a9d-04f4-49a8-8ad6-466769e9957f - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:59: Trace settings projection and draft validation (authoring-run/f5a1d0ec-6fe7-43ca-9a89-9bdc91f63863 - d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84)
- 2026-12-27 04:19: Trace the local backup check and target reads (authoring-run/05ee6c42-c6be-4c19-975c-8b8b0ce542d8 - 2d705977258a58e11b8347e8bdc7e875e94e936a)
