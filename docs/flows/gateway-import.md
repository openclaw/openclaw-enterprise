---
created: "2026-12-27"
updated: "2026-12-31"
last_updated_session: authoring-run/6864fb7c-e061-4bd6-8e33-f9245624a441
---

# Gateway backup check flow

## Overview

`occ agent import` prepares or transfers backups.

## Entry Points

- `internal/occcli/agent_import.go:agentImportCommand` requires archives for preparation, upload and activation; Apply reads the owned preview, resume the receipt. Only [offline review](#4-review-captured-workspace-files) works without Namespace access.

## Flow

```mermaid
graph TD
  Start{"Import mode?"} -->|Offline review| Review["Verify workspace; report metadata after cleanup"]
  Start -->|Local preparation| Access["Check Namespace and Dedicated capabilities"]
  Access -->|Denied| Stop["Stop before reading archive"]
  Access -->|Allowed| Verify["Verify full SQLite-only backup"]
  Verify -->|Check| Report["Report version and placement"]
  Verify -->|Settings| Validate["Validate unsaved draft"]
  Verify -->|Existing Source| Reuse["Check ready Source"]
  Verify -->|Enrollment| Enroll["Confirm key; save receipt; register"]
  Enroll --> Recovery
  Start -->|Upload| Upload["Verify copy; end preparation timeout"]
  Upload --> Consent["Confirm target and digest"]
  Start -->|Apply| Apply["Review omissions and activations; save receipt"]
  Start -->|Resume| Replay["Use original receipt"]
  Apply --> Submit["Submit bound request"]
  Replay --> Submit
  Consent -->|Upload limit| Limit["Inspect destination limit"]
  Consent --> Recovery["Report ID or recovery route"]
  Submit --> Recovery

```

## Execution Trace

### 1. Check the destination

Windows cannot sync receipt directories: refuse enrollment before client setup, not existing Source checks. `internal/occcli/agent_import_source.go:preflightImportEnrollment` rejects existing receipts; listing usable Connection Templates checks Source create access without selecting one.

`internal/occclient/client.go:GetNamespace` requires the requested ready Namespace. Check Installation capabilities for preparation or `GetNamespaceAgentCapabilities` for settings preview (Agent create access). Require `dedicated` in `openclaw` and `agentProvisioning` execution modes.

`internal/occcli/refusals.go:withRefusalHint` identifies denied reads before archive access. Installation denial spans Namespaces.

### 2. Verify without uploading

`internal/occcli/agent_import_archive.go:stageGatewayArchive` verifies regular-file identity before copying. On Linux/macOS, final opens neither block nor follow links. Only preparation permits linked parents. Resolve relative scratch from the working directory. Limits: 16,384 entries including directories; 4 GiB expanded including trailing data.

`internal/occcli/agent_import.go:verifyGatewayBackupIn` withholds the OCC key, discards diagnostics and caps verifier JSON at 1 MiB. Reject missing inventories, checkpoints, symlinks and unknown versions; allow verified empty SQLite inventories. Require `options.onlyConfig: false` and `postgresSnapshots: []`; older manifests can omit captures. After cleanup, check cancellation before reporting or draft validation. Verification, inspection and cleanup errors take precedence.

`internal/occcli/output.go:printItems` reports verification and placement, not compatibility or provisioning.

### 3. Validate an unsaved Agent

`internal/occcli/agent_import_includes.go:readArchivedIncludes` resolves primary-config `$include` from declared config assets or state, workspace or sole-main-Agent files. A shared main/workspace root needs one matching canonical workspace row. Configured aliases cannot locate files.

Require archived POSIX paths; reject overlaps, conflicting declarations, aliases, missing files, cycles and unsupported references without exposing paths or values. Limits: 64 files, 10 include levels, 128 JSON levels, 256 visits including root; 4 MiB each captured, expanded (including repeats) and encoded.

`internal/occcli/agent_import_settings.go:projectGatewaySettings` accepts implicit main or one native `agents.entries` key normalized to `main`. Normalize legacy `agents.list` on a copy and recapture. An ACP main stops preview before validation.

Main verbosity and thinking override their defaults; fallbacks cannot replace the default primary model. Compare literal OpenAI model IDs, not aliases, indirect references, plugins or providers. Use the operator’s model and native `openclaw` Harness, not archived endpoints or credentials.

Report per-model `agentRuntime.id` scopes (defaults, main, both; bare field: neither), without keys, precedence resolution or copied runtime IDs. Report replacement of configured workspaces and main Agent directory without paths.

`internal/occclient/client.go:ValidateAgentCreate` posts to Namespace `agents/validate`. `packages/occ/src/agent-drafts.ts:validateAgentCreate` checks create permission, name, Configuration and topology. A Source ID adds operate/readiness checks, not model compatibility (`sourceAccessChecked`). Require empty HTTP 204; never deploy.

### 4. Review captured workspace files

`internal/occcli/agent_import_workspace.go:reviewGatewayWorkspace` indexes before verification. Require two terminators, manifest, include-free JSON, default workspace and one main.

`env.shellEnv`: require `enabled: false`; optional `timeoutMs`: nonnegative safe integer. Reject shadowed layout overrides. Never execute shell settings.

- **Archive:** 16,384 entries; 4 MiB of names. Printable ASCII paths: 1,024 bytes, 32 components, 255 bytes/component. Reject links, ambiguity and conflicts.
- **Offline:** 1,024 entries including directories; 16 MiB including omissions; 1 MiB/file. Root `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` stay inactive (16 KiB each).
- **Text:** Reject invalid UTF-8/NUL. Omit C0 except tab/CR/LF, DEL, C1 and Unicode format characters.
- **Names:** Regular `.md`/`.txt` under `docs/` or `memory/`: alphanumeric first, then letters, digits, spaces, underscores or hyphens (96-character stems). Exclude reserved stems/directories case-insensitively, including `claude` and `gemini`.
- **Content:** Omit nested instructions, executables, fenced code, tags (including Boolean and punctuated attributes), declarations, comments, processing instructions and angle-bracket autolinks.
- **Comparisons:** Allow units, paired bounds (`&&`/`||`, `>`/`>=`), digit-leading names, signed decimals (`-.12_50E+3`), spaced calls and attached factors. Paragraphs, headings and quote depth bound groups. Blanks preserve list indentation. Underlines allow three columns. Exclude code, ordered markers and definitions as operands. Wrapped labels (999 characters) retain noninterrupting `2)`. Wrapped captions allow numeric prose, not standalone numbers or dangling arithmetic. Notes allow paired stars until `<`.
- **Tables:** Match header/divider widths and quote depths; allow trailing cells. Borders end cells before grouping. Outside rows, grouped leading pipes require another unpaired delimiter. Preserve indentation and OR after `<name`; decode escapes only within rows. Prefer borders, operator/argument breaks, `<` fields, then incomplete bounds (rightmost wins ties). Otherwise split unpaired pipes. Scan and hash original bytes.

`classifyWorkspaceFile`: [documents](../guides/cli.md#review-workspace-files-locally) or instructions. Reject collisions. After cleanup report metadata and omissions without selection.

### 5. Prepare credentials without restoring old settings

`internal/occcli/agent_import_source.go:importOpenAISource` requires explicit origin and Namespace, Dedicated Proxy delivery and the OpenAI preset. Refuse readable same-name Sources; after reading the verified manifest, clean up before prompting or returning an ID.

`internal/occcli/agent_import_source.go:enrollImportOpenAI` reads an untrimmed fresh project key without echo or editing. Controls (including tabs), invalid UTF-8 and oversized input stop confirmation. Blank input, mismatch or cancellation creates neither receipt nor Source.

After hidden confirmation, restore terminal, exclusively create private receipt, sync file and directory. `internal/occclient/client.go:CreateCredentialSource` posts once without redirects, using the built-in OpenAI preset and no Template. Before TokenService custody, `packages/occ/src/managed-credential-sources.ts:enrollManagedCredentialSource` rechecks Create. Verify Source name, Namespace and ready static preset; sync its ID to the receipt. If stdout fails, stderr gives that ID. Keep the receipt; do not enroll again.

`internal/occcli/agent_import_source.go:importSourceRefusal` recognizes exact OCC responses: named grant/Namespace denial (`denied`: review IAM) or service-key HTTP 401 (`unauthenticated`: obtain a new key). Other failures leave custody unknown; retain the receipt without retrying.

`internal/occclient/client.go:GetCredentialSource` reads metadata, not the key. Neither path authorizes binding, validates keys or compares images.

### 6. Consent to preview, Apply or resume

Only default-workspace NFC omissions admit non-ASCII. Their archive names and ancestors can exceed 1,024 bytes: ≤1,024 workspace-relative code points, 4 MiB of full names. Check ownership, exact parents and case aliases before stock verification. Upload and activation skip offline budgets. Confirm target and digest with fresh `UPLOAD`. Only HTTP 103 with one `x-occ-import-ready: reserved` releases bytes (`internal/occclient/gateway_import.go:gatewayImportHTTP`).

`internal/occcli/agent_import_remote.go:remoteGatewayImport` retains the ID after matching the 201 envelope, inventory, Namespace, target and archive digest. Inventory digests cover original NFC paths. On stdout or cleanup failure (nonzero), follow stderr’s GET route as initiator; do not reupload.

Only a fixed, detail-free 413 `PAYLOAD_TOO_LARGE` identifies an upload limit (`internal/occclient/gateway_import.go:previewSizeRefusal`).

Apply shows inventory and history omissions; Enter omits. `internal/occcli/agent_import_apply.go:verifiedImportInstructions` checks archive digest, [includes](#3-validate-an-unsaved-agent), ownership and selected instruction metadata, bytes and digests. Review quoted text; confirm each `ACTIVATE`, then `APPLY`. Cancellation or expiry stops submission. Restore terminal and save receipt before posting.

Apply/resume conflicts (`internal/occcli/agent_import_receipt.go:sendGatewayReceipt`):

- **Duplicate name (including preview):** preview an unused Agent name.
- **Preview unavailable:** use a fresh preview and request ID.
- **Choices refused:** reconfirm choices with a new receipt.
- **Inventory mismatch:** recheck owned inventory; never edit receipts or reuse mismatched evidence.
- **Request ID bound:** reconcile original work without another Apply.

Resume unconfirmed requests with the original receipt. After a matching 202, failed work or stdout exits nonzero. The initiator’s GET uses validated Namespace/work IDs, never response URLs.

## Debugging and Verification

Full stock SQLite backup (absolute path), verifier on `PATH`:

```sh
go test -tags=stockbackup ./internal/occcli -run '^TestImportSnapshotStockCancellation$' -count=1 -args -stock-backup "$archive"
```

Cancellation leaves staging empty; removal continues.

- Missing Dedicated support: inspect `occ installation get -o json`.
- `404 NOT_FOUND` with `--source-id`: check Namespace, ID and operate access. Missing and inaccessible Sources look alike.
- Run `openclaw backup verify` privately. Protect diagnostics; verification proves neither workspace completeness nor session usability.
- [OpenShell](../testing/openshell.md) checks enrollment, not preview. Preview refusals distinguish missing durable storage, unsupported managed mode and unavailable protected staging or restore.

## Related docs

- [Check a Gateway backup](../guides/cli.md#check-a-gateway-backup)
- [Agent provisioning](agent-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-31 15:37: Preserve numeric captions. (authoring-run/6864fb7c-e061-4bd6-8e33-f9245624a441 - 68856a5f)

- 2026-12-31 02:42: Preserve paragraph boundaries through Apply. (authoring-run/2b6170b9-b7b6-4273-a9ad-00cf704c4131 - 7ebd35f5)

- 2026-12-31 02:38: Keep folded captions and labels in their paragraph. (authoring-run/38f7391c-0ad1-4afe-8af3-bbc6af2290f7 - 094ce6a3)

- 2026-12-31 01:37: Check captions and wrapped references before Apply. (authoring-run/0790ef6b-76c9-4e35-b785-6f1a2f48cca0 - 221dac27)

- 2026-12-31 01:35: Bound quantity captions and wrapped definitions. (authoring-run/75832da3-581b-4de3-a6d9-029c66401bf1 - 6ac29587)

- 2026-12-31 00:24: Separate percentage lists and continued link definitions from comparison operands. (authoring-run/19c959b2-2708-459e-ba70-a4ef3f14ca28 - 5997546277)

- 2026-12-30 23:19: Track list indentation across blanks and isolate single-line link definitions. (authoring-run/1cfe030d-46cb-44a4-9d5d-767d4abfdd4f - 1259486cc4)

- 2026-12-30 22:28: Integrate underlined headings with Apply. (authoring-run/e5e2859d-5bff-4e13-9dc7-33c53de508d2 - c96a836b08)

- 2026-12-30 22:23: Recognize short underlined headings and keep operands within their block. (authoring-run/05e03579-1b2a-4b2d-9191-03c0a984f502 - abbbdf9815)

- 2026-12-30 22:19: Integrate workspace block boundaries with Apply and resume. (authoring-run/aff70d2f-656b-46c6-8517-17cbf1edf841 - 9b07e86d1f)

- 2026-12-30 21:27: Bound comparisons in plain paragraphs and quotes. (authoring-run/dc6b71cf-3f35-4ff2-96b1-6106c3d733c5 - 3d1ad8389f)

- 2026-12-30 20:37: Keep ordered list markers out of comparison operands. (authoring-run/c0566b90-a3d5-4f4f-be8d-7b9b407bc893 - 611a36166f)

- 2026-12-30 18:04: Recognize row borders before inherited groups. (authoring-run/b70e531a-adaf-4c76-b2da-18fa4acb95e1 - 6333cfae14)

- 2026-12-30 16:59: Keep grouped pipes in comparison continuations. (authoring-run/b91fbf97-3f84-47a2-af4b-44c1c4279458 - 0d93776786)

- 2026-12-30 16:02: Keep quoted continuations at their table depth. (authoring-run/de8ecc68-75f5-4cb3-99a7-49885ac2be83 - 019001cc89)

- 2026-12-30 14:49: Bound borrowed arithmetic to its paragraph. (authoring-run/06c9a68d-663a-47eb-b214-9cad26f8e67b - 38817e8a53)

- 2026-12-30 09:11: End borrowed arithmetic before a sibling marker. (authoring-run/dd9dfb63-18fb-41d2-a996-a37c32db364b - 39f0b9ba4a)

- 2026-12-30 08:10: Check the full borrowed list item. (authoring-run/d9defc69-d9d0-4683-94ad-b5b258024501 - 504ff16189)

- 2026-12-30 07:12: Require arithmetic throughout a borrowed bullet. (authoring-run/851aa357-d678-4d17-aecd-506f3e7e96d1 - d457b9b114)

- 2026-12-30 06:44: Distinguish active table rows from pending comparisons during offline review. (authoring-run/6ddeb625-d409-4fe5-bef8-4c628e093a1e - 8745287e12ac265b5a51f73d147ad9c459f7bc1a)

- 2026-12-30 06:25: Bound comparisons at row borders and list items. (authoring-run/ea384ea9-8f17-4ab7-a386-9ef18dce90a7 - 701c92737c)

- 2026-12-30 05:57: Identify preview upload limit refusals. (authoring-run/42b8757a-95f0-4dc3-9734-8ced1078581e - a58fb93dba1d1cdc780175423a592e40624f30bf)

- 2026-12-30 05:30: Bound continued comparisons outside table rows. (authoring-run/7d833701-cec4-462b-a66f-59bbaafb2ba5 - 86de15b6f3)

- 2026-12-30 04:25: Bound the final cell at a block after blank lines. (authoring-run/be8585f3-348e-42b1-91f6-57ca03cf0c67 - 2e38b59367)

- 2026-12-30 03:59: Bound workspace-relative omission paths. (authoring-run/1ecc7980-e372-4e42-a89d-0471ae6f89bd - 03df1068f60b6d863bfbcb50f1476cdf0c0fed1c)

- 2026-12-30 02:35: Apply workspace budgets only to offline review. (authoring-run/5c9398d3-7853-4706-ae9a-1f31b3d0db8b - 9b703649c924c2809a7dbf2e66efcc6b56fb2711)

- 2026-12-30 02:15: Bound cells at block markers and inspect archived flat environment keys. (authoring-run/c0180a60-ca30-4315-bf34-a7e2f0d4a502 - bf5c359698)

- 2026-12-30 01:20: Scope non-ASCII members to workspace omissions. (authoring-run/fa16dcc1-391c-4e44-baa0-1481311724e3 - 4290c7d51e71b33f63ad7b8a0dffc24d40b0f58a)

- 2026-12-30 00:46: Keep short table rows in scope; isolate backup-only runner inputs. (authoring-run/f6c29d31-28d4-4812-b5ad-8800ae15a6ac - 11dac70258)

- 2026-12-30 00:27: Recover confirmed Source output; count preview path code points. (authoring-run/165aaa23-d594-4845-bdc8-7c820e0e8283 - 0e315e8e73173c80eb3d57a4301c855643e45536)

- 2026-12-29 22:11: Read escaped pipes as operators only in confirmed table cells. (authoring-run/e7dd05a4-6900-47b7-92a1-d7860deff253 - 5773be6de8)

- 2026-12-29 19:14: Combine local cancellation and mixed table review with confirmed work recovery. (authoring-run/2d3a2911-51b7-4134-a3a3-cc1f556f183b - 11a6d612e1da65f03dd45c94c4e8321446220117)

- 2026-12-29 18:58: Resolve mixed pipe runs by width and test cancellation with the stock verifier. (authoring-run/18502b08-8f3c-4c5c-8742-f8d6193e458c - e8c3e90a)

- 2026-12-29 18:57: Recover confirmed provisioning work after stdout failure. (authoring-run/53916f81-070e-45ee-b4f1-ce30b0f1f339 - f76bea77d5feb6fa102540a8cab38d8330f094c0)

- 2026-12-29 17:51: Describe local archive opening. (authoring-run/4026f0f8-bc22-4837-a249-eb0e0df79b22 - eb731a20f5f4bcbb5474021e30ad7209901b19ab)

- 2026-12-29 13:21: Combine CLI recovery with empty and quoted table-cell review. (authoring-run/626f13e6-8b27-458f-82e8-39176c25a0fe - c427fa0438246490c3e15abffe1a35cf1614c503)

- 2026-12-29 13:10: Distinguish empty cells and logical OR in plain and quoted tables. (authoring-run/fbf22b2c-0a22-4d1f-9171-565eae3e2245 - d0eb245fe0f658e6c52aef32962c5371fbf2854a)

- 2026-12-29 12:16: Combine CLI recovery and workspace table review. (authoring-run/c4864cdc-3c15-4baa-9d3c-6bfe2cb68d2f - c427fa0438246490c3e15abffe1a35cf1614c503)

- 2026-12-29 11:56: Recover confirmed output, review archived includes before activation and distinguish duplicate names. (authoring-run/d80a7851-a948-485a-8bf8-1a3bd7031d6a - b12b25f90ca36222b86f95a82025b457cae17d06)

- 2026-12-29 11:45: Keep comparisons within Markdown table cells during workspace review. (authoring-run/a7cae906-ba03-449e-b5b4-e5a96bb3bc2c - 8a0f0da76d4d37c0783716269726d6859e07fd60)

- 2026-12-29 09:51: Clarify quantity emphasis. (authoring-run/9d16ee68-ed32-45fe-a42f-1d2034df1dd3 - d404e63da5bb6ee6acf3eff1da46dab34bb1b6d8)

- 2026-12-29 09:37: Distinguish marked quantities from arithmetic in detached text. (authoring-run/60bc7afb-2ca8-45e0-a4f2-4b5589a40370 - f7df7069a24e55cc1743f2ac701936cfe2a7d10d)

- 2026-12-29 09:32: Retain confirmed previews on cleanup failure. (authoring-run/cfd2148f-9e83-4249-b397-a4a7092c9e31 - 09a2ca78670d612c1076d1ed8e819a9b49ba9bf7)

- 2026-12-29 08:05: Combine protected import consent with Markdown workspace review. (authoring-run/d0581133-d33a-4cda-964a-722f80326466 - 5bddff6926bba1e6a40c6d50a4da9cc20304ba3e)

- 2026-12-29 07:40: Distinguish marked words in notes and list items from arithmetic. (authoring-run/b70ef148-3c7c-4451-93aa-af5462a9dd25 - 82bcb952ca7cdc6690ea89282a2161891c729732)

- 2026-12-29 06:55: Combine workspace comparison and Apply recovery guidance. (authoring-run/2997b460-1e15-4d13-a374-679ce2364d96 - 7d7b04120658d8190853b3e055e7f1363d520a69)

- 2026-12-29 06:51: Distinguish correctable choices, unavailable previews and conflicting work. (authoring-run/cb79b6c5-cd2b-426c-83f8-e889649f6077 - 8258a3d85c55a26b4ab90fd1b9dab229c4827141)

- 2026-12-29 06:43: Distinguish expression continuations from nested notes and quoted list items. (authoring-run/887bc13a-15da-4c09-a4a0-0d2837f5ebfa - 23e0e26bef2143eb9d59ce9e2b6e375d19cc4af5)

- 2026-12-29 06:06: Document detached notes and lists. (authoring-run/185427b5-0881-4414-ac91-b18a87e34f31 - c9976339822a51ee6dcb4071f755942da71c25fa)

- 2026-12-29 05:57: Separate Source qualification from protected preview and distinguish destination prerequisites. (authoring-run/56afd4fe-7bac-4668-bbc4-a221d4d4955a - e3d4ca1b009e485931bded8b028961c725d0d894)

- 2026-12-29 05:20: Separate parenthetical notes and Markdown list items from complete bounds. (authoring-run/44d5a8dc-640f-4e78-a80d-4c89b150ee3b - 5bafacac25c987834be8974d9e9e1e1a0914e64e)

- 2026-12-29 04:21: Combine transfer consent with two-sided workspace review. (authoring-run/74ceefa7-507f-4ee7-b3f3-6150dffb8b27 - e143d90e561ec8ec296a8399d2ec96bd00ab9c8a)

- 2026-12-29 04:14: Separate interactive consent, request timeouts and failed-work recovery. (authoring-run/3e03b331-c001-44c3-8d30-eb7cb4724d59 - 040ff4a025b89af071761985bda2ea62838f3c49)

- 2026-12-29 03:44: Read both sides of a paired comparison before offering a document copy. (authoring-run/c5175ef4-210d-43d0-b760-5a13278c8573 - cc7bb3f1ea75703cf0cc4d6266f41afad2151fc1)

- 2026-12-29 03:26: Condense preparation, file review and transfer consent. (authoring-run/41f534b2-5371-4e4c-9912-8bab1f932217 - 0b9f410e4a8b3d6c38dc65c4b2dd350f433b264b)

- 2026-12-29 03:19: Combine grouped workspace comparisons with consented preview, Apply and receipt replay. (authoring-run/49b7d097-400a-4b3c-aadd-8aa85857dc0e - c04cdd78f5c954534411d206db426b6080c9f057)

- 2026-12-29 03:18: Combine grouped workspace comparisons with Gateway import preparation. (authoring-run/17337de2-1171-46ab-9429-61119cf73607 - f8b7fb824a8125f4f59183d3e7791c85a972088a)

- 2026-12-29 02:38: Read the entire bound inside a grouped comparison. (authoring-run/63209f77-6b54-43b2-a0b9-ff9d850c1dee - b5c65be0081f38f654c5d1ba837907d053e1652d)

- 2026-12-29 01:47: Combine workspace operator review with Gateway import preparation. (authoring-run/51dede9e-f117-448a-bf88-07156ad5f1be - 2ac30a88a10ce30a74f552d4a08b678eb2cfbbe4)

- 2026-12-29 01:47: Combine workspace operator review with Gateway import preparation. (authoring-run/51dede9e-f117-448a-bf88-07156ad5f1be - 4f85cb6a6f7581200e98fe29fb929979c5e67ee3)

- 2026-12-29 01:18: Trace protected upload, omission consent and exact provisioning replay. (authoring-run/0da73242-89b0-4c56-9ae6-7b127e281f0e - 2ac30a88a10ce30a74f552d4a08b678eb2cfbbe4)

- 2026-12-29 01:13: Read operator runs between complete operands in parenthesized bounds. (authoring-run/4e4b73b0-1411-459f-a712-0db0f7f5d5de - 2770d4c64ec823148e4a5adcbd7be7dbe06a08dd)

- 2026-12-29 00:48: Combine Source preparation and offline workspace review behind one verified archive guard. (authoring-run/c63f41ad-1359-4bd9-abe2-37e0f6dd857b - 2770d4c64ec823148e4a5adcbd7be7dbe06a08dd)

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
