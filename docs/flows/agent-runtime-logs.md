---
created: 2026-09-30
updated: "2026-12-26"
last_updated_session: "authoring-run/a1030ef2-e2e8-4cc8-a6a4-18ee1e1cda51"
---

# Agent runtime logs flow

## Overview

Authorized runtime status and log reads return size-limited, redacted records. Downloads stay local.

## Entry Points

- `GET /namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId/runtime`
  and `GET .../runtime/logs` (`download=true` for attachments) from Console,
  `occ agent runtime|logs` (`internal/occcli/agent_runtime.go`) or API. See
  [CLI reference](../reference/cli.md#runtime-status-and-logs).
- Source: `apps/controller/src/index.ts:createFastifyApp`,
  `packages/occ/src/agent-runtime-observations.ts:AgentRuntimeObservations.describeAgentRuntime` and
  `readAgentRuntimeLogs`, `packages/occ/src/runtime-logs/`, and
  `apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.describeAgentRuntime`
  and `readAgentRuntimeLogs`.
- Assumptions: `deploymentId` identifies this Agent's saved version. Grants:
  [runtime log reads](../reference/security.md#console-and-api-runtime-log-reads);
  `authorizeRuntimeLogRead` checks `read_logs` first.

## Flow

```mermaid
graph TD
  %%{init: {"theme":"base","htmlLabels":true,"themeVariables":{"fontSize":"14px","primaryTextColor":"#25364A","lineColor":"#8B949E","edgeLabelBackground":"#EDF2F7"},"flowchart":{"curve":"linear","nodeSpacing":24,"rankSpacing":30,"padding":12,"diagramPadding":10}}}%%
  A(["<b>Agent revision</b><br/>Authorize and admit"])
  A -->|Status| C["<b>List Pods and Events</b><br/>Validate, redact, return"]
  A -->|Container logs| E["<b>List Pods, skip Events</b><br/>Check cursor and Pod"]
  A -->|Sandbox logs| F["<b>Check cursor</b><br/>Reject pod or previous=true"]
  E -->|Pod selected| G{"New view?"}
  E -->|No Pod| N
  F --> G
  G -->|New or download| H[Attempt access audit]
  G -->|Continuing poll| I{"Log source?"}
  H --> I
  I -->|Container| K["<b>Recheck Pod</b><br/>Read logs, re-read Pod"]
  I -->|Sandbox| L["<b>Resolve placement</b><br/>Sandbox Driver reads logs"]
  K --> M[Sanitize records]
  L --> M
  M --> N([Page or download])

  classDef api fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class A,N api
  class C,E,F,H,K,L,M operation
  class G,I gate
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Execution Trace

### 1. Admit and authorize

`internal/occcli/cli.go:validateOptions` checks explicit `--output` before
requests; default: `text`.

`internal/occcli/agent_runtime.go:agentRevision` honors `--revision` or, without
`activeRevisionId`, selects the latest readable Agent revision. Otherwise
`newerRevisionWithRuntime` reuses status and selects an Agent revision with Pods
unless `Client.GetAgentRevision` proves it older. Without Pods, selection needs
concrete Harness status and proof it is newer. Otherwise `activeRevisionId` applies.

`packages/contracts/src/api/routes.ts:occApiRoutes` closes GET schemas. Disabled
`agentRuntimeLogs` returns `501` (`apps/controller/src/index.ts:perform`).
`AgentRuntimeObservations.describeAgentRuntime` requires revision `read` and Agent
`operate`. `readAgentRuntimeLogs` requires its log grant. Both resolve revisions,
require Agent `read` and reject unavailable Compute or Driver-owned logs.
`apps/controller/src/http/runtime-logs.ts:RuntimeLogLimiter` admits reads.
Audited denials bypass tokens. Buckets ignore clock changes. OCC aborts runtime read
signals on disconnect, including during identity lookup.

### 2. Describe the runtime

`KubernetesComputeDriver.describeAgentRuntime` lists owned-Namespace Pods by
Agent, revision ID and role. Single-cluster profiles use tenant namespaces.
Two-cluster Gateways use control and Harnesses use execution. See
[cluster `403`](../reference/drivers/compute.md#optional-runtime-status-and-logs)
and [termination](../guides/topics/agent-logs.md#open-the-logs-tab). Runtime status
includes each Pod's 100 newest eligible Events, excluding settled
`FailedScheduling` PVC retries. `container` comes from `involvedObject.fieldPath`
(`null` for Pod Events). OCC observes Harness status separately. Sandbox logs require Compute
placement lookup and the provisioning Driver’s `readSandboxLogs`.

Container log reads set `{ source, events: false }`. Kubernetes `runtimeLogStep`
gives Pod and Event operations five-second deadlines.
`runtime-logs/description.ts:validRuntimeDescription` checks names, UIDs, counts
and RFC 3339 UTC timestamps. Invalid timestamps fail status.
`runtime-logs/redact.ts:maskRuntimeEventText` masks node, image and Secret names.
OCC redacts reasons and Event messages.

### 3. Read one page

`runtime-logs/read.ts:readRuntimeLogPage` verifies the cursor HMAC and bindings
(principal, Agent, Agent revision, source) before expiry. Invalid cursors return
`400 RUNTIME_LOGS_CURSOR_INVALID`. Unlisted Pods or containers return `400`.
No selectable Pod yields an empty page (`cursor: null`) or header-only download
before audit or log read.

Absent/expired cursors (1h) or changed Pod names, containers or `previous`
start views. UID/restart changes, even mid-read, signal `stream_replaced`
and reset position and bound.
OCC records admission in `openclaw.agents.runtime_logs.view`.
Polls repeat authorization, admission and Pod checks without re-auditing.
Authorized reads continue if [audit delivery](audit-ledger.md) fails. Compute rechecks revision labels, Pod UID and container,
calls `readNamespacedPodLog` with `tailLines`, `sinceSeconds`,
`previous`, a 1 MiB `limitBytes` and timestamps, then re-reads the Pod. A never-started
container's exact kubelet `400` waiting-to-start Status (`PodInitializing`,
`ContainerCreating`) yields an empty page; logs are read first, so stale
status cannot hide output. Other failures keep their mapping.
`kubernetesRuntimeLogLine` preserves RFC3339 fractions in UTC. Unknown or
malformed offsets leave raw text untimed.
Outward-rounded 2-second overlaps can miss older appends.
Empty views resume at the last read. Unverified full/cut tails signal `window_exceeded`.

1 MiB cuts narrow reads only. Partial reads retain signed remainders.
OCC rechecks mismatches once, even after widening. Eight hidden hashes
suppress uncertain rows. Stalls advance once all timestamps (including
partials) exceed 3 seconds.
PEM masking persists.

Cursors use keyed hashes, not encryption. Verified `v1` restarts with audit.
Optional `mt` locates prefixes for verification even on full tails.
Rolls (1–8 rows) require full suffixes (2+ rows). Shorter matches warn.
Retry cuts on identical starts. Empty uncut polls retain position.
Empty final retries restore overlap.

Earlier timestamps or short uncut pages establish `frontierComplete` for
ordered rows. Matching groups skip `frontierCount` occurrences. Full tails
stepping backward require unique frontier matches or gaps. Hash fallback
clears counts. New text requires full history; extra copies require
completeness. Skipping uncertain rows reports loss.

`cursor.ts` trims 16 hashes for 1,900-character payloads.
Compacted `v2` counts give older readers lower bounds. Rollbacks can
miss clock steps or reject `null` counts. Reopen **Follow** to reset.

`runtimeLogEvidence` checks every complete row before filtering or paging.
Only `runtime-logs/sanitize.ts:sanitizeRuntimeLogChunk` produces `SanitizedRuntimeLogRecord`.
`page-budget.ts` caps responses (including cursors and HTTP metadata)
at 512 KiB without extra reads or audits. Only delivery advances state.

Signed `pemOpen`/`pemAfterTime` describe delivered boundaries, never fetched overlap.
Timestamp order is validated through the last delivered line; each line is
compared with the prior cursor's reliable boundary, not earlier same-page lines. Only a line strictly
newer than that prior frontier can close a carried open block. Thus an ordered
same-page BEGIN and END at the same newer timestamp can close it. Times at or
before the prior frontier and evicted line hashes do not establish forward
progress; replayed overlap cannot erase a carried later BEGIN. Ordinary non-PEM
text remains visible while ambiguous context stays open.

Missing, invalid or reordered times make the frontier uncertain (`null`); later
timestamped pages alone cannot repair it. Empty polls preserve it,
and lines beyond the page or byte cut do not advance it. A new view, expiry,
instance/Pod change or replacement during the read discards the old context.
The paired fields share the cursor MAC; malformed
or inconsistent pairs fail as `cursor_invalid` before a Driver read. Legacy
cursors and initial tails without observed PEM boundaries remain unknown and
best-effort.

`source=sandbox` skips Compute description. `runtime-logs/driver-read.ts:readSandboxLogs`
selects the provisioning Driver. `runtime-logs/sandbox.ts:readSandboxLogPage`
validates cursor and source and rejects `pod` or `previous=true`. Expiry starts a
new view. After validation and any audit attempt, the read callback calls
Compute's `resolveSandboxNamespace`, then the Sandbox Driver's `readSandboxLogs`.
`OpenShellSandboxDriver.readSandboxLogs` derives the Sandbox name from the
version and calls `GetSandboxLogs` through `openShellSandboxLogReader`, which
exposes nothing else. The client rejects impossible `since_time` dates before gRPC. OpenShell batches
timestamped supervisor lines and filters by those timestamps. Resume overlaps
`SANDBOX_LOG_OVERLAP_MS`; the cursor's delivered line hashes are consumed on reread
([limits](../guides/topics/agent-logs.md#sandbox-source)). First pages retain the requested window start.
Signed checkpoints retain prefix digest/count, query floor and baseline.
Sandbox pins short/unordered windows, untimed rows and overflowing groups.
Full timed groups use counted overlap; cuts retain a rollover witness.
Uncertain context resets with a gap and replay.
After container checkpoint loss, only proven short overlap between uncut
reads avoids `window_exceeded`. Prior cuts warn even if the partial row
returns. All-untimed cuts retain progress. Mixed cuts can replay untimed
rows after a time reset. Matching checkpoints drain overflowing groups.
Identical replacements remain undetectable. Full checkpoints, missing
anchors and overflowing timestamp groups report gaps. gRPC `NOT_FOUND` (absent
Sandbox, or concealed from a non-member) maps to
`RUNTIME_LOGS_SANDBOX_NOT_FOUND`, never to an empty page. Lines naming two
Sandbox IDs are refused; a new Sandbox ID emits `stream_replaced`.
The OpenShell Driver adds decision fields; OCC removes sensitive values. See [policy evidence](agent-sandbox-policy.md).

`download=true` rejects cursors with `400 INVALID_REQUEST` before the log reader
and sets `tailLines=1000`. `apps/controller/src/index.ts:auditAction` names the
download audit and denials `openclaw.agents.runtime_logs.download`.

### 4. Return

In `console/agents/logs.mts`, Follow appends new lines without scrolling while
the reader selects text at the bottom of the pane. After the reader releases
the mouse, the next poll in the visible tab scrolls to the newest line unless
the reader scrolled away. If a refresh of the same stream fails temporarily,
the Console keeps the rows and the pending scroll during the retry delay.
Replacing the rows cancels the pending scroll.

`apps/controller/src/http/runtime-logs.ts:runtimeLogPageBody` and `runtimeLogDownloadBody`
reject reserved `content`. Container headers label `instance` without Pods. Console and `runtimeLogDownloadFileName`
take `-previous.log` from the request.
Console saves a file only for HTTP 200 plain text; other successful formats show retry feedback without saving a file, and JSON error envelopes retain applicable guidance.
`runtimeLogPageAtLevel` filters after signing, preserving unknown levels, gaps and withheld counts.

`console/agents/logs.mts` clears output on source, Pod or instance changes;
only readable replacements start fresh tails. Status denial preserves log access;
cached `403` avoids repeat denials. Unreadable versions and denied status reads
stop status polling. Polls and every tab's refocus reread only the Agent (3000,
3005, 3010). Without a running Pod, `detail.mts:runningVersion` links another
running version's Logs. Running Agents without selected versions also poll
revision lists for newer deployment failures, at most once per minute while
Agent state stays unchanged. Unchanged lists preserve the chooser. Newer Agent
state, including Stop, invalidates outstanding rereads (2998).

`deployment-recovery.mts:show` repeats the recovery failure without its code
until deployment succeeds. For unreadable versions, `detail.mts:servingChange`
reports requested stops or removal from service selection in place (3012).
Follow preserves rows and unchanged statuses; its first line replaces empty-tail
status. Refresh prepares and validates all rows before replacing output. Failed
reads or preparation retain rows and cursor, report the error, and append nothing.
Selection changes or lost log access clear output. Pod cards show state and exit;
Gateway links Harness output or Deployment activity.

`internal/occcli/agent_runtime_output.go:printRuntimeLogPage` compacts indented
API records into single NDJSON lines, preserving fields, string escapes and
number representations.

See the [CLI reference](../reference/cli.md#runtime-status-and-logs) for flags,
polling and `Retry-After` (`internal/occclient/transport.go:apiError`).
A cursor poll keeps the initial `tailLines`; timing stays cursor-owned, so the
poll does not send `sinceSeconds` again or widen the tail.
If OCC rejects a cursor, `runAgentLogs` writes a notice to stderr before
it clears the cursor. A failed write stops both text and JSON output before
a new view can repeat earlier lines.
Cancellation succeeds only for `runAgentLogs --follow`.

When an Agent has no active revision, a failed fallback notice stops
`agentRevision` before the CLI reads status or logs. `runAgentLogs` and `printRuntimeLogPage` return
text-mode stderr errors for no-Pod, gap or withheld notices.
`cmd/occ/main.go:main` exits nonzero on these errors.

`cmd/occ/main.go:main` restores default signal handling after cancellation.
Another Ctrl-C or `SIGTERM` can terminate a command blocked on local I/O or
cleanup without guaranteeing completed cleanup.
Driver failures use fixed `RUNTIME_LOGS_*` codes; requests have ten-second deadlines.

## Debugging and Verification

- `go test ./internal/occcli -run '^TestResourceRequestStopsWhenCommandContextIsCanceled$'`
  proves loopback CLI cancellation, not deployed OCC behavior.

- `503 RUNTIME_LOGS_CLUSTER_RBAC`: API ServiceAccount lacks namespace
  `pods/log`, `events` or execution-cluster `pods` reads.
- Verify content and cursors with `runtime-logs-content.test.ts`, HTTP pages and downloads with
  `runtime-logs-container-wire.test.ts`, and authorization with `occ-runtime-logs-security.test.ts`.
  `kubernetes-runtime-logs.test.ts` uses Kubernetes API fixtures. Sandbox tests use protocol fixtures.

## Related docs

- [Agent logs guide](../guides/topics/agent-logs.md)
- [Console and API runtime log reads](../reference/security.md#console-and-api-runtime-log-reads)
- [Compute Driver runtime status and logs](../reference/drivers/compute.md#optional-runtime-status-and-logs)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-26 03:16: Verify full tails. (authoring-run/a1030ef2-e2e8-4cc8-a6a4-18ee1e1cda51 - ef2fde0d9959798f8d0ea3b79d9c7cf7dc985313)

- 2026-12-26 02:41: Anchor prefixes. (authoring-run/cfef9bfe-d812-409b-9cb5-3f668ea681b6 - 50f52367680cef9207e8a4d2d3c4072985ed4ae4)

- 2026-12-26 02:15: Verify delayed overlap. (authoring-run/07ef84a9-bda5-45b3-a9a2-6c8d88914334 - 7461d173d5c7328c794d6350dc770805cf14ce5e)

- 2026-12-26 01:50: Restore overlap. (authoring-run/dbd29485-8bb4-4a8b-b999-3d2b3f8e22ec - f2a33e1521166cd9da8ae02924630f772ebfed20)

- 2026-12-25 17:36: Preserve remainders. (authoring-run/b870fbc8-6d47-4163-8d00-d276f88d271b - bb904d5d6c28cf79e0864cd32cf3de7ad360973e)

- 2026-12-25 17:12: Recheck prefixes. (authoring-run/b767d7bb-091b-4e77-9dfe-96cb5284ac71 - f6e6346ac54aedc57936cfb71efb261b93db480b)

- 2026-12-25 16:54: Verify order. (authoring-run/d3e0ca1a-e2e4-4320-8404-18870add1980 - b6cdfc9f7f01aece877052161e6c75a6a063296d)

- 2026-12-25 16:28: Check remainders. (authoring-run/ac913ea6-c5d8-4b18-82c9-6dca593fa662 - b8c2f0a1e5fc1dd0738b99e8d774c65fb36a9220)

- 2026-12-25 16:06: Preserve delayed tails. (authoring-run/eacfd967-92be-433e-a46f-e87752906800 - 8a921f4ef49a5770b1a781e0a37f258ca18db131)

- 2026-12-25 15:35: Compare pending bounds. (authoring-run/eb210982-7d30-41f3-a93d-b35fa0ec9d63 - 0b540bab7411bdac768e70aeab5d318d83b7f7b7)

- 2026-12-25 15:17: Verify coverage. (authoring-run/eb210982-7d30-41f3-a93d-b35fa0ec9d63 - 66c41948c5a991b1c13af1f0748382af6aca0fb3)

- 2026-12-25 14:54: Recheck unread rows. (authoring-run/5dd608d3-44ca-41e6-8722-cae6e1648707 - 8f2532b10ada7c4807dd388aa61efdb4380e40c4)

- 2026-12-25 14:16: Verify shorter reads. (authoring-run/b2e0a4b3-415c-48c9-b494-94a0b65d2a7b - c7162789ab1ebcb329c2fa9bfefb1ba2a672d62a)

- 2026-12-25 13:41: Retry short prefixes. (authoring-run/bb4546b3-8f56-4591-b6e5-6f2be23963aa - e3b3a0abe1cfcd6e7481ee1ea8e90f9f4486fb91)

- 2026-12-25 13:25: Detect drained pages. (authoring-run/9eebbb97-5b64-44be-995a-a45f55c3d138 - a1487fd07258425751101bbe5c18a4a11c8224b8)

- 2026-12-25 13:00: Separate response progress. (authoring-run/4dbd19c5-5fef-41b4-b171-6d2dc5a5c289 - 727582b8fbe412a7267b55f1dcde841484a6aa60)

- 2026-12-25 12:37: Preserve recovery pages. (authoring-run/a7a8f17b-d294-4f55-b2a2-9a83ddd4c7e6 - d6b0fd6cab6e855148151618e2c1e7c5b08ce043)

- 2026-12-25 12:07: Verify trailing groups. (authoring-run/42f73330-5503-488a-a7e3-7de38bbe191c - cc655e66bafcc6d9711723d892a6eeccb3b4ab41)

- 2026-12-25 11:38: Preserve Follow checkpoints. (authoring-run/eb8a490d-d0a4-44bf-a90d-20c58857efaf - f2436d883b3d71f13a94538b4909eb216326fb36)

- 2026-12-25 11:01: Refetch pending rows. (authoring-run/dfd6f362-5f99-464b-8eaf-146d4a9159bb - 55c5cc7f8197b6641ec5f9144f259b696c1f44a5)

- 2026-12-25 10:42: Preserve bounded Follow after cuts. (authoring-run/8f5e3f2d-4678-4f18-96df-a9ed386e6595 - 47bd55881a4bd4c57518eb46dbd8970e48d0f882)

- 2026-12-16 18:58: Clarify Follow bounds. (authoring-run/a133ee97-0763-4070-a32f-f171faeeabf7 - ea14fc9300a4bf2bd07a70d45513de6612f8b531)

- 2026-12-16 03:27: Clarify prior cuts. (authoring-run/0a0e26b3-6852-4124-b986-47b6230a4758 - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 03:08: Clarify shorter overlaps. (authoring-run/24ccf11f-2461-45e2-a79b-d48488fbcc66 - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 02:55: Warn on ambiguous rolls. (authoring-run/099e80b8-39e5-494f-8c1e-0d27ebef8222 - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 02:36: Explain moving overlap and rollback. (authoring-run/f3f876af-4dc9-4753-acd0-dedacb7df27d - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 01:59: Explain fetched evidence, empty polls and cursor rollback. (authoring-run/05f52aa6-7eaf-4bbb-bdc8-444e704fc92d - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 01:34: Clarify time bounds, quiet rolls and cursor size after cuts. (authoring-run/357a8544-bb56-434f-a0db-cbed9306fd08 - 9e2bf9c7e1e160a033d976bd96873933ac678019)

- 2026-12-16 00:57: Preserve container cursor progress when timestamps go backward. (authoring-run/0ab24b4d-ba12-40d2-8bd8-498dfd719e45 - 0169974da6eda40d0518caca1c1d45633e8e9013)

- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-11-29 02:15: Explain how Follow scrolls during text selection. (authoring-run/cb397d4b-8f7b-4840-ab13-d0dd640f6e0d - bec40fef3fe06b08a984fe21905f32af76c287ee)

- 2026-11-22 16:53: Distinguish runtime paths. (authoring-run/780fdd65-c36c-4e49-96d0-82230c495d93 - 3eedffbaae63cdc1b006e51d49b88504462d2a5c)

- 2026-11-20 16:29: Update source pointers for runtime observation and fleet inventory. (authoring-run/c41017eb-dc85-4c43-90e8-3040fbace6ac - c6acc7271f7753f74d3657251f23a036c08e671c)

- 2026-11-15 10:15: Condense Console and CLI return descriptions. (authoring-run/bfa808f8-e7f0-4a19-ba6d-00a3972ac541 - 0c8d829040492a70031f4b4e3b1581945884c231)

- 2026-11-15 10:05: Keep CLI NDJSON records on one line in the accompanying serialization fix. (authoring-run/9146809c-6569-4bd2-9252-4aaed7391146 - c1ece768d5d104dfd26b66ed2afeae0b059adaf8)

- 2026-11-12 23:26: Honor disconnects. (authoring-run/424005d3-ef73-4fd2-82c5-0237e640ba5a - 0dc9387e2521098fa1648d47f6350f1fd52fb46f)

- 2026-11-10: CLI cursor polls keep the initial tailLines; timing stays cursor-owned.

- 2026-11-09 02:46: Propagate fallback notice errors. (authoring-run/f0458286-baf0-414b-845d-eb460e02a598 - 23136d13b45ab43688ea14e771971bfc66378edf)

- 2026-11-08 03:13: Document CLI exits on text notice write errors. (authoring-run/8719abbf-9776-4ebb-970d-9575222fe52b - 143419c5a957dfacc399e72fccceeb9f3ebfa403)

- 2026-11-04 22:52: Restore signal termination after initial CLI cancellation. (PR #4640 - f9c0fb4398a33099bdbeec7a83d18b99b0861933)

- 2026-11-04 18:33: Keep loaded Console output when a log page cannot be prepared. (authoring-run/dcd46e24-f282-428e-8b71-91a98d9290a6 - d59eff6dc3b51e87eac86bb47eb4df3fd55846bb)

- 2026-10-31 18:30: Mask values after literal escapes and percent-encoded separators. (3053, 3055)
- 2026-10-31 17:30: Mask values after spacing controls and quoted keys. (3051, 3052)
- 2026-10-31 16:00: Show a line break inside a message as one space, not joined words. (3048)
- 2026-10-30 21:30: Say a stop in Logs of an unreadable version; keep the view in place. (3012)
- 2026-10-30 20:30: Reread the Agent in Logs after a fresh status refusal. (3010)
- 2026-10-30 20:00: Reread the Agent in Logs whose status denial is remembered. (3005)
- 2026-10-30 18:15: Reread the Agent on refocus and in Logs of an unreadable version. (3000)
- 2026-10-30 17:20: Drop a Logs serving reread that a newer Agent state overtook (2998). (bughunt-1030h - 93acaf8ac6)
- 2026-10-30: Repeat a failed deployment's line in the Logs view. (2993)
- 2026-10-30: Bound the version list reread; show a redeploy after a failed one. (2988)
- 2026-10-30 16:00: Show a newer deployment's failure when the Agent runs with no selected version. (fix-dogfood-r60)
- 2026-10-29 18:00: Skip status reads of unreadable versions. (D794)
- 2026-10-29: Report frontier lines that de-duplication withheld once time advances.

- 2026-10-26: Follow polls no longer rewrite loaded rows or unchanged statuses (port of #2502).

- 2026-10-24 13:19: Validate output. (authoring-run/3954aa04-12f8-4a8e-bb62-a4d9a8603edd - 1b59554add06e9f7be0b0a730202f558c939a661)

- 2026-10-19 09:48: Preserve main and policy traces; condense prose. (authoring-run/545665b0-3aef-44dc-beb8-492b753b1a13 - bc3ba215dd9927692bc2882ffaf06a35c27fed4a)

- 2026-10-17 22:06: Align log output with status-driven selection changes. (authoring-run/77795960-6a71-4c2d-95a7-3c0c0558e489 - ee93918670368e1f34ae39b7a5f32744d8fae78e)

- 2026-10-17 18:04: Use monotonic request-bucket time. (authoring-run/5775742a-69b2-4b9b-947e-198df50d9f40 - 4c15e69650b440b8b4bbd995bb61669f69d1d049)

- 2026-10-16 19:09: Retain Pods unless proven older. (codex/01a10a81-070c-7aa3-97d0-fbce8f285d4d - 646709121b8ad092df151d16cd4ca6a6c523e34d)

- 2026-10-16 13:46: Require Pod candidate recency. (authoring-run/75d1c4b0-a13f-4188-9aec-3adb7fa43164 - 591feb34bdbaaf7f316607347a02f7335ee816c0)

- 2026-10-15 20:56: Label container exports. (authoring-run/5d925828-f306-4469-bedb-9c60bc9c6def - 7041b4c11a1bc9109fbb150beac2f8bc430474a6)

- 2026-10-15 22:11: Merge main; preserve both flows. (authoring-run/8e4e2c2d-907a-411c-96f0-f882c1118e6d - 20d9edc976cc)

- 2026-10-15 10:38: Verify Podless Harness recency; unknown ordering retains active. (authoring-run/7163351c-af75-410f-bd45-a2809e178c9e - c1a15e2e953c)

- 2026-10-15 09:08: Select newer provider Harness status before version Pods exist. (authoring-run/7163351c-af75-410f-bd45-a2809e178c9e - 422cb3fe407204d4add49ea8494f0fd0ce49be52)

- 2026-10-15 09:25: Honor HTTP-date Retry-After in CLI follow. (authoring-run/613fa018-dc4e-4c4d-b05b-f2f8f79e3244 - 422cb3fe407204d4add49ea8494f0fd0ce49be52)
- 2026-10-15 16:14: Move OpenShell decision parsing into its Driver; redact shared metadata. (authoring-run/43cb74b9-e1fe-4fc2-adde-9d932b061d7c - a28596ab8)

- 2026-10-13: Key cursor hashes; `v1` cursors expire. (#2274)

- 2026-10-12 11:55: Advertise and select actual main and init container streams with container-bound audit views. (authoring-run/adccd418-cf61-4fbb-b3ba-0fcad194d907 - 040e7498ecd89e0e565af71f234776ecfaad2186)

- 2026-10-11: Reject impossible OpenShell timestampMessage values before gRPC. (#2146)

- 2026-10-11 09:48: Refuse impossible or offset Kubernetes Pod and Event times. (fix-1096 - 839b0c90cb1c54d7ed70eb23229bd117f25278be)

- 2026-10-11 15:20: Reject malformed or impossible Compute Driver timestamps at the runtime-description boundary. (authoring-run/b5dc3ace-2767-4645-9b89-e30d18fa3184 - 2a1eae472d6a820a574cdbcb75dd7d31e3619a68)

- 2026-10-11 09:10: Reject sub-second runtime-log `--since` before any API request. (issue-2114 - 724b37bd1630f0b066bb2cbc23e3e965d172f9a7)

- 2026-10-11 08:15: Distinguish an omitted runtime-log `--since` from an explicit zero and refuse the latter before any API request. (issue-2109 - 731db98bbbc8e5296571e64130ac62482413520e)

[Agent runtime logs documentation history](agent-runtime-logs/history.md) preserves the earlier dated entries.
