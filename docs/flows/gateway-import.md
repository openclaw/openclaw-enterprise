---
created: "2026-12-27"
updated: "2026-12-31"
last_updated_session: authoring-run/62b6cacb-441c-4e50-8ad5-e6f7c90afae1
---

# Gateway backup check flow

## Overview

An operator checks a local Gateway archive against the selected Installation's
provisioning prerequisites. The local check makes two OCC reads. Settings
preview also submits an unsaved draft to OCC. Workspace review instead inventories
files locally without an OCC connection. No mode uploads the archive,
imports an Agent or approves a restore.

## Entry Points

- `internal/occcli/cli.go:agentCommand` registers the command.
- `internal/occcli/agent_import.go:agentImportCommand` requires an archive,
  a selected mode and, except for offline workspace review, an OCC connection,
  an authorized key and a Namespace ID.

## Flow

```mermaid
graph TD
  ModeChoice{"Offline workspace review?"} -->|Yes| W["Stage and index private backup"]
  W --> RV["Verify and check default workspace ownership"]
  RV -->|Supported| Ls["Report file metadata after cleanup"]
  RV -->|Refused| No["Clean up without printing the inventory"]
  ModeChoice -->|No| A
  A["Read selected Namespace"] --> B{"Ready?"}
  B -->|No| C["Stop before reading the archive"]
  B -->|Yes| Mode{"Settings preview?"}
  Mode -->|Yes| D["Read Namespace Agent capabilities"]
  Mode -->|No| Installation["Read Installation capabilities"]
  Installation --> E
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

Workspace review skips the destination and proceeds to [local review](#4-review-captured-workspace-files).

`internal/occclient/client.go:GetNamespace` reads the requested Namespace.
The CLI checks its ID and status. For preview, `internal/occclient/client.go:GetNamespaceAgentCapabilities`
uses Agent create access in the selected Namespace. The backup check uses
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
empty. For all three modes, the same verified manifest must declare
`options.onlyConfig: false` and `postgresSnapshots: []`. Missing, null or
nonempty PostgreSQL inventory stops the command before settings or file review. Failure to remove the private directory stops the command.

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

### 4. Review captured workspace files

`internal/occcli/agent_import_workspace.go:reviewGatewayWorkspace` checks the index
before verification and reads the verified copy's manifest and configuration.
Tar must end at its two-block terminator. Require a JSON object without
`$include`; settings preview has separate include rules. The default workspace
belongs to one main Agent's state asset. `checkWorkspaceConfig` accepts absent
or empty `agents.entries` for implicit main, never null. Explicit ownership
requires one keyed main with the same default paths. Authored `env.shellEnv`
requires `enabled: false`; only nonnegative safe integer `timeoutMs` is optional.
Review neither loads a shell nor applies source variables. Stock discovery migrates
flat `env.KEY` strings but archives original config. Flat or nested layout-changing
names refuse even when shadowed. Limits count omissions and directories;
document suffixes never qualify directories.

`classifyWorkspaceFile` separates inactive bootstrap files from ordinary
[document candidates](../guides/cli.md#review-workspace-files-locally).
After text and collision checks, the CLI reports workspace-relative paths,
sizes, digests and an omission count. Local check, preview and review check
cancellation after scratch removal, before success or draft validation.
Earlier errors stand unless removal fails. Review selects and restores nothing.

- Archive limits: 16,384 entries, 4 MiB of names. Each printable ASCII path
  permits 1,024 bytes, 32 components and 255 bytes per component. Links and
  ambiguous or conflicting paths stop review.
- Workspace limits: 1,024 entries, 16 MiB including omissions, 1 MiB per file.
  Invalid UTF-8 or NUL in a candidate stops review. Inactive root files
  `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` allow 16 KiB each.
  NUL-free text permits tab (TAB), carriage return (CR) and line feed (LF).
  Other C0 controls, DEL, C1 controls or Unicode format characters (`Cf`)
  omit the document or bootstrap file.
- Under `docs/` and `memory/`, comparisons (`latency < 20 ms`) and paired bounds
  (`&&` or `||`, then `>` or `>=`) accept arithmetic, spaced calls, nested groups,
  digit-leading names and signed decimals with separators and exponents (`-.12_50E+3`).
  Paragraphs, headings and quote changes bound operands. Nonempty items permit
  paragraph breaks. Four item-relative columns continue prose or start code at
  block boundaries. Hyphen or equals underlines allow three columns.
  Code and definitions cannot supply operands. Definitions start items but cannot
  interrupt prose. Labels (999 characters) and titles wrap within a container,
  never across blanks; noninterrupting `2)` stays literal. Destinations may
  follow on the next line. Quantity captions allow emphasis, links, quotes,
  code and numbers in folded prose. Bare numbers are not prose; dangling arithmetic
  is incomplete. Separated `%` needs an operand.
  Signed numbers wrap; ordered markers aren't operands. Siblings, new blocks
  and outdents after blanks end borrowed expressions.
  Paired stars mark prose; attached factors multiply. Notes close before another `<`.
  Table headers and dividers match width and quote depth; trailing cells are optional.
  Borders end cells before grouping. Outside rows, a leading pipe in an open group
  requires another unpaired row-level delimiter. Same-depth continuations keep
  indentation, grouped pipes and OR. Separators cannot supply operands.
  Only rows decode `\|` and `\|\|`; markup and hashes use original bytes.
  After `<name`, OR stays logical. To match width, prefer borders, then breaks after
  operators or argument separators, before fields containing `<`, then before incomplete
  bounds. Preserve grouped and continued OR where possible. Break ties from the
  right; if none fit, use single pipes.
  Names start with a letter or digit and allow spaces, underscores and hyphens.
  Limit `.md` and `.txt` stems to 96 characters and directory names to 255 bytes.
  Omit reserved stems and directories case-insensitively, including `claude` and
  `gemini`. Review excludes nested instructions, executables, tags, declarations,
  comments, processing instructions, angle-bracket autolinks and fenced code.
  Tags may contain boolean attributes, quoted or unquoted values and punctuation
  in attribute names. Review does not infer sensitivity from names.
  Both `docs/notes/week 1.md` and `memory/notes/week 1.md` would target
  `imported/notes/week 1.md`; review rejects that conflict.

## Debugging and Verification

With the stock verifier on `PATH`, run the portable cancellation check against
a full stock SQLite backup:

```sh
go test -tags=stockbackup ./internal/occcli -run '^TestImportSnapshotStockCancellation$' -count=1 -args -stock-backup "$archive"
```

Supply an absolute archive path. The test cancels after successful inspection
and checks that staging is empty. It does not interrupt a filesystem removal.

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

- 2026-12-31 15:31: Recognize numbers in folded caption prose. (authoring-run/62b6cacb-441c-4e50-8ad5-e6f7c90afae1 - 708804d3)

- 2026-12-31 02:38: Keep folded captions and labels in their paragraph. (authoring-run/38f7391c-0ad1-4afe-8af3-bbc6af2290f7 - 094ce6a3)

- 2026-12-31 01:35: Bound quantity captions and wrapped definitions. (authoring-run/75832da3-581b-4de3-a6d9-029c66401bf1 - 6ac29587)

- 2026-12-31 00:24: Separate percentage lists and continued link definitions from comparison operands. (authoring-run/19c959b2-2708-459e-ba70-a4ef3f14ca28 - 5997546277)

- 2026-12-30 23:19: Track list indentation across blanks and isolate single-line link definitions. (authoring-run/1cfe030d-46cb-44a4-9d5d-767d4abfdd4f - 1259486cc4)

- 2026-12-30 22:23: Recognize short underlined headings and keep operands within their block. (authoring-run/05e03579-1b2a-4b2d-9191-03c0a984f502 - abbbdf9815)

- 2026-12-30 21:27: Bound comparisons in plain paragraphs and quotes. (authoring-run/dc6b71cf-3f35-4ff2-96b1-6106c3d733c5 - 3d1ad8389f)

- 2026-12-30 20:37: Keep ordered list markers out of comparison operands. (authoring-run/c0566b90-a3d5-4f4f-be8d-7b9b407bc893 - 611a36166f)

- 2026-12-30 18:04: Recognize row borders before inherited groups. (authoring-run/b70e531a-adaf-4c76-b2da-18fa4acb95e1 - 6333cfae14)

- 2026-12-30 16:59: Keep grouped pipes in comparison continuations. (authoring-run/b91fbf97-3f84-47a2-af4b-44c1c4279458 - 0d93776786)

- 2026-12-30 16:02: Keep quoted continuations at their table depth. (authoring-run/de8ecc68-75f5-4cb3-99a7-49885ac2be83 - 019001cc89)

- 2026-12-30 14:49: Bound borrowed arithmetic to its paragraph. (authoring-run/06c9a68d-663a-47eb-b214-9cad26f8e67b - 38817e8a53)

- 2026-12-30 09:11: End borrowed arithmetic before a sibling marker. (authoring-run/dd9dfb63-18fb-41d2-a996-a37c32db364b - 39f0b9ba4a)

- 2026-12-30 08:10: Check the full borrowed list item. (authoring-run/d9defc69-d9d0-4683-94ad-b5b258024501 - 504ff16189)

- 2026-12-30 07:12: Require arithmetic throughout a borrowed bullet. (authoring-run/851aa357-d678-4d17-aecd-506f3e7e96d1 - d457b9b114)

- 2026-12-30 06:25: Bound comparisons at row borders and list items. (authoring-run/ea384ea9-8f17-4ab7-a386-9ef18dce90a7 - 701c92737c)

- 2026-12-30 05:30: Bound continued comparisons outside table rows. (authoring-run/7d833701-cec4-462b-a66f-59bbaafb2ba5 - 86de15b6f3)

- 2026-12-30 04:25: Bound the final cell at a block after blank lines. (authoring-run/be8585f3-348e-42b1-91f6-57ca03cf0c67 - 2e38b59367)

- 2026-12-30 02:15: Bound cells at block markers and inspect archived flat environment keys. (authoring-run/c0180a60-ca30-4315-bf34-a7e2f0d4a502 - bf5c359698)

- 2026-12-30 00:46: Keep short table rows in scope; isolate backup-only runner inputs. (authoring-run/f6c29d31-28d4-4812-b5ad-8800ae15a6ac - 11dac70258)

- 2026-12-29 22:11: Read escaped pipes as operators only in confirmed table cells. (authoring-run/e7dd05a4-6900-47b7-92a1-d7860deff253 - 5773be6de8)

- 2026-12-29 18:58: Resolve mixed pipe runs by width and test cancellation with the stock verifier. (authoring-run/18502b08-8f3c-4c5c-8742-f8d6193e458c - e8c3e90a)

- 2026-12-29 13:10: Distinguish empty cells and logical OR in plain and quoted tables. (authoring-run/fbf22b2c-0a22-4d1f-9171-565eae3e2245 - d0eb245fe0f658e6c52aef32962c5371fbf2854a)

- 2026-12-29 11:45: Keep comparisons within Markdown table cells during workspace review. (authoring-run/a7cae906-ba03-449e-b5b4-e5a96bb3bc2c - 8a0f0da76d4d37c0783716269726d6859e07fd60)

- 2026-12-29 09:37: Distinguish marked quantities from arithmetic in detached text. (authoring-run/60bc7afb-2ca8-45e0-a4f2-4b5589a40370 - f7df7069a24e55cc1743f2ac701936cfe2a7d10d)

- 2026-12-29 07:40: Distinguish marked words in notes and list items from arithmetic. (authoring-run/b70ef148-3c7c-4451-93aa-af5462a9dd25 - 82bcb952ca7cdc6690ea89282a2161891c729732)

- 2026-12-29 06:43: Distinguish expression continuations from nested notes and quoted list items. (authoring-run/887bc13a-15da-4c09-a4a0-0d2837f5ebfa - 23e0e26bef2143eb9d59ce9e2b6e375d19cc4af5)

- 2026-12-29 05:20: Separate parenthetical notes and Markdown list items from complete bounds. (authoring-run/44d5a8dc-640f-4e78-a80d-4c89b150ee3b - 5bafacac25c987834be8974d9e9e1e1a0914e64e)

- 2026-12-29 03:44: Read both sides of a paired comparison before offering a document copy. (authoring-run/c5175ef4-210d-43d0-b760-5a13278c8573 - cc7bb3f1ea75703cf0cc4d6266f41afad2151fc1)

- 2026-12-29 02:38: Read the entire bound inside a grouped comparison. (authoring-run/63209f77-6b54-43b2-a0b9-ff9d850c1dee - b5c65be0081f38f654c5d1ba837907d053e1652d)

- 2026-12-29 01:13: Read operator runs between complete operands in parenthesized bounds. (authoring-run/4e4b73b0-1411-459f-a712-0db0f7f5d5de - 2770d4c64ec823148e4a5adcbd7be7dbe06a08dd)

- 2026-12-29 00:14: Distinguish punctuation after a complete bound from syntax inside the comparison. (authoring-run/83d1c9db-d458-4885-b4b9-ac2559a7464a - 2d698fb1ea2650cceb7434ac2c6c5e43143f09e0)

- 2026-12-28 22:51: Recognize digit-leading names and digit separators in workspace comparisons. (authoring-run/fd52bb0d-e391-4b8b-a27a-3b75fa978f82 - 997a6c1d44d2eb1763eb07605834c090789a2fee)

- 2026-12-28 21:31: Recognize scientific bounds and require an explicit SQLite-only backup in every mode. (authoring-run/fdeefce7-258a-4721-8620-b8ff892ce194 - 3cd77b7e9afc56c984e8a73c4676e27195d13fef)

- 2026-12-28 20:19: Recognize fractional bounds and grouped operands during workspace review. (authoring-run/1227be10-5f3a-4750-93c7-08c0b9f331c0 - dc2bf831c64eab73837ded2cd99ded46aaa57962)

- 2026-12-28 18:42: Recognize `>=` in paired comparisons in ordinary documents. (authoring-run/4c1f4ca7-8cf0-43a6-a059-edbf657a6246 - a00f94ca8a985e81478ef2c5e139db3abbd2f5e6)

- 2026-12-28 17:05: Accept explicitly disabled shell imports in workspace review. (authoring-run/e4db990d-b019-4a3c-90af-cb165753d683 - 5ac934f8e78d14defda8519b81c12ddbea018981)

- 2026-12-28 16:23: Describe HTML attribute names in local workspace review. (authoring-run/9ff8333c-44d6-46d7-8915-b486a85f8762 - 7252c0d04aa855ec71cbcf288b1b0680c9f8ab78)

- 2026-12-28 10:32: Preserve paired comparisons and omit regular tags and autolinks (authoring-run/bf0cb402-1fb5-4b80-bb71-d6ea3d0e1e1f - 3bcfbbe28ac51600001a780166029ccab7df3618)

- 2026-12-28 09:22: Distinguish comparison text from markup in workspace review (authoring-run/096345e4-25c5-4b36-ac8d-5e1f295ebfd6 - 35eeae778a2da22a71752206e9e7bc9077c61602)

- 2026-12-28 08:27: Distinguish empty and null authored workspace rosters (authoring-run/04d4c518-333e-4c98-bbc1-731e918f128a - eb10d116aad291fa6e527206e29c244e496c5e72)

- 2026-12-28 06:27: Trace the offline workspace metadata review (authoring-run/23add993-8538-4a3c-bd8e-9c98de8c6985 - 052f7dc5ccbe95f18606122094fa2f373a6044a7)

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
