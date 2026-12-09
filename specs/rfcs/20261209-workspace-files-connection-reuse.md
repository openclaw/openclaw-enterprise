---
status: Proposed
implementation_status: Not implemented
author: sjug
---

# Proposal: Bounded Gateway connection reuse for Agent workspace files

- **ID:** RFC-20261209-workspace-files-connection-reuse
- **Created:** 2026-12-09
- **Last updated:** 2026-12-09
- **RFC PR:** [#8542](https://github.com/openclaw/openclaw-enterprise/pull/8542)
- **Related:** [Issue #8505](https://github.com/openclaw/openclaw-enterprise/issues/8505), [Draft PR #8506](https://github.com/openclaw/openclaw-enterprise/pull/8506), [Private Agent Gateway Routing](../.archive/20-private-agent-gateway-routing.md), [Workspace files reference](../../docs/reference/agents/workspace-files.md), [Gateway routing reference](../../docs/reference/gateway-routing.md)

<a id="problem-and-decision"></a>

## Summary

Replace per-operation WebSocket handshakes and key-file opens for Agent
workspace file requests
(`GET` and `PUT /namespaces/:namespaceId/agents/:agentId/workspace/files/:name`)
with bounded per-API-replica reuse (`30 s` admission, `15 s` idle, `64`-slot
least-recently-used (LRU) cap) keyed per `(namespaceId, agentId)` and matched
on `(revisionId, url, apiKey)`, plus a workspace-files-only `stat`-settled
(`2 s`) key cache.

Envoy's `api_key_auth` checks `x-api-key` only on WebSocket upgrade headers and
exposes no immediate tunnel-close API. This RFC amends
[Private Agent Gateway Routing](../.archive/20-private-agent-gateway-routing.md)
for OCC API's pooled client: two-phase rotation switches on the next Agent
request (`0 s` lag), while out-of-band Envoy key removal with an unchanged OCC
file bounds new admission to `<= 30 s` (`<= 15 s` idle) plus in-flight drain
(`30 s` default deadline, `~60 s` max socket open).

## Motivation

Every workspace file `GET` or `PUT` through
[`workspace-files-client.ts`](../../apps/controller/src/gateway/workspace-files-client.ts)
and [`workspace-files.ts`](../../apps/controller/src/composition/workspace-files.ts)
opens the mounted key file, dials a fresh TCP/TLS connection to Envoy, runs an
`api_key_auth`-checked WebSocket upgrade and OpenClaw `hello-ok` handshake,
executes one RPC, and closes the socket.

The first-party caller is the OCC Console Agent detail view
([`workspace.mts`](../../apps/controller/src/console/agents/workspace.mts),
[`detail.mts`](../../apps/controller/src/console/agents/detail.mts)), which
reads four workspace files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`)
concurrently on page open and after version activation (no polling timer), plus
`PUT` on Save. API/automation callers can also burst calls. Reuse collapses
4-file Console loads to one handshake per API replica and cuts OCC API CPU
saturation and Envoy CPU overhead.

Paired A/B benchmark on a routed Kubernetes Installation (`500m / 512Mi` OCC
API pod limit, Envoy Gateway v1.6.7, `4` Dedicated Codex Agents, identical
base, zero DB changes, `100% 200 OK`, measuring WSS reuse + key caching
together; baseline API CPU peaked at `499m` vs Envoy `127m`):

- **Mixed (`c=8` 16 KiB `GET` + `1.0 RPS` chat, 45 s):** `+71.2%` throughput
  (`54.49 -> 93.29 ops/s`), p50 `113 -> 82 ms`, p95 `372 -> 228 ms`.
- **Envoy proxy CPU (45 s mixed):** mean `-61.1%` (`83.6m -> 32.5m`, `4.4x`
  lower mean CPU/op), peak `-64.6%` (`127m -> 45m`).
- **OCC API CPU/op (full suite):** `-40.4%` (`10.45 -> 6.23 CPU-ms/op`).
- **Ladders:** `GET 16 KiB c=16` `47.57 -> 97.56 ops/s` (`2.05x`); `PUT 16 KiB
c=4` `58.61 -> 108.11 ops/s` (`+84.5%`, p50 `80 -> 25 ms`).

Sustained `c=8`/`c=16` load exceeds Console page-open bursts (at `93.29 ops/s`
across `4` Agents, a `5 s` per-Agent lifetime still amortizes `~117`
ops/handshake and collapses all four Console reads per replica), so the
lifetime default is an open question below.

<a id="scope"></a>

## Goals

- **G1 — Amortize handshake and key-file cost:** Reuse authenticated WSS
  connections and settled key metadata without altering human IAM, audit, or
  write non-replay.
- **G2 — Bound OCC client staleness:** Cap OCC API's pooled client at `<= 30 s`
  admission from creation (`<= 15 s` idle), plus in-flight drain up to
  `workspaceFileRequestTimeoutMs` (`30 s` default).
- **G3 — Cut over cleanly:** Retire a slot on the next request for that Agent
  when `apiKey`, `revisionId`, or `url` changes, draining in-flight writes
  without replay.
- **G4 — Scope caching narrowly:** Restrict reuse and key caching to workspace
  files; other OCC API and worker callers keep direct, uncached reads.

## Non-goals

- Changing human IAM, stopping/deleting rules, audit schemas, or `PUT`
  unknown-outcome non-replay.
- Pooling or key caching for `nativeAdminGatewayApiKey`, worker enrollment,
  cron, or chat completions.
- Cross-replica sharing, database state, required Helm/CRD changes, TLS tuning,
  or non-WebSocket RPCs.

<a id="design"></a>

## Proposal

### Owners and boundaries

- **OCC API composition**
  ([`workspace-files.ts`](../../apps/controller/src/composition/workspace-files.ts),
  [`production.ts`](../../apps/controller/src/composition/production.ts),
  [`development-postgres.ts`](../../apps/controller/src/composition/development-postgres.ts)):
  owns the workspace-files-only key reader (`createGatewayApiKeyReader`) and
  closes the pool on shutdown (`closeDriverResources`).
- **Workspace-file connection pool** (proposed
  `apps/controller/src/gateway/workspace-files-connections.ts`): owns one
  in-process slot per `(namespaceId, agentId)` with `CONNECTION_LIFETIME_MS =
30_000` (max admission window; in-flight drain bounded by
  `workspaceFileRequestTimeoutMs`, default `30_000 ms` in
  [`apps/controller/src/index.ts`](../../apps/controller/src/index.ts)),
  `CONNECTION_IDLE_TIMEOUT_MS = 15_000`, `MAX_SHARED_CONNECTIONS = 64` (LRU
  preferring oldest idle slot), and `STOP_TIMEOUT_MS = 1_000`.
- **Workspace-file client**
  ([`workspace-files-client.ts`](../../apps/controller/src/gateway/workspace-files-client.ts)):
  owns `hello-ok` grant checks, sole-roster selection, deadlines, write error
  classification, and once-only dead-socket retry.
- **Envoy Gateway `SecurityPolicy` and machine `HTTPRoute`**
  ([`gateway-routing.yaml`](../../deploy/helm/openclaw-enterprise/templates/gateway-routing.yaml),
  [`index.ts`](../../apps/controller/src/drivers/compute/kubernetes/index.ts)):
  `SecurityPolicy.spec.apiKeyAuth` validates and strips `x-api-key`
  (`sanitize: true`) on upgrade requests; the machine `HTTPRoute` header filter
  sets `x-occ-identity` and `x-openclaw-scopes`.
- **Native OpenClaw Gateway:** owns `trusted-proxy` grants and file I/O.

### Connection lifecycle and failure rules

1. **Key-file reading (proposed `createGatewayApiKeyReader`):** The direct
   helper (`readWorkspaceFilesApiKey`) drops its redundant pre-open `stat(path)`
   while still validating `isFile()`, the 4 KiB cap, and printable non-space
   ASCII on the opened descriptor; non-workspace callers (native admin, worker
   enrollment, startup validation) remain uncached. Workspace-file reads probe
   `stat(path)` before opening and reuse cached bytes or share a pending load
   _only_ when `isFile()` holds, `(dev, ino, size, mtimeNs, ctimeNs)` match,
   and timestamps settled `>= 2_000 ms` before `checkedAt`. Invariant: a
   request never receives key bytes from an older file generation than it
   observed, older loads never overwrite newer cache entries, and errors clear
   the cache and fail closed.
2. **Slot match and supersession:** `acquire(target)` reuses a slot only when
   active, within admission and idle windows, matching `revisionId`, `url`, and
   `apiKey`, and `client.connected` once established. Mismatches retire the
   slot so in-flight calls drain; disconnected established slots are discarded
   immediately.
3. **Connect errors and close:** Connect errors (refused TCP, TLS failure,
   Envoy `401`) reject every waiter and stop the slot immediately so rejected
   upgrades fail fast (`401 -> 503`). Post-`hello-ok` close stops SDK
   reconnection; pre-`hello-ok` close without a connect error withdraws the
   slot while letting the SDK retry within waiters' deadlines.
4. **Retry and write classification:** On transport failure of a _reused_
   socket (excluding `GatewayClientRequestError`, timeouts, and aborts), `read`
   or pre-`onSent` `write` retires the slot without disrupting siblings and
   retries **once** within the deadline. Invariant: a retry re-resolves the
   target and never retires or replaces a slot it did not acquire (using a
   one-shot connection if cutover occurred). Post-`onSent` `write` failures
   return `503 DEPENDENCY_UNAVAILABLE` on `GatewayClientRequestError` and
   `503 UNKNOWN_OUTCOME` (zero replay) on disconnect/timeout. Shift: on `main`,
   a `PUT` to a dead peer fails at connect (`503 DEPENDENCY_UNAVAILABLE`); with
   reuse, writing to a half-open warm socket fires `onSent` via `ws.send()`
   first, so more dead-peer `PUT`s return `503 UNKNOWN_OUTCOME` (non-replay
   still holds).

### Security boundary and revocation analysis

These bounds cover **OCC API's pooled client** only; client-side bounds do not
constrain a non-OCC holder of a leaked key (neither does the status quo).

| Event                                                 | Current (per-op WSS)                                                                | Proposed (OCC pooled client)                                                                                                                                                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal two-phase rotation (OCC file updates first)    | Next op uses new key.                                                               | Next request for that Agent retires old slot and dials new key (`0 s` admission lag).                                                                                                                                                                                                     |
| Out-of-band Envoy key removal (OCC file unchanged)    | Next OCC op fails (`401 -> 503`).                                                   | Existing tunnel admits new calls until retired (`<= 30 s` creation / `<= 15 s` idle) plus drain (`<= 30 s` default, `~60 s` max socket open); next handshake fails fast (`401 -> 503`).                                                                                                   |
| `HTTPRoute` withdrawal on replacement or stop         | Next op fails routed upgrade even if old Pod runs.                                  | Warm tunnel can reach the old Pod (including `PUT` while `activeRevisionId` runs) until Pod exit or slot expiry (`<= 30 s` / `<= 15 s` plus drain).                                                                                                                                       |
| Native `hello-ok` grant/roster change without restart | Next op sees new `hello-ok`.                                                        | Reused tunnel keeps snapshot until retired (`<= 30 s` / `<= 15 s`); Gateway restart drops TCP immediately.                                                                                                                                                                                |
| Active revision, stop/delete, or IAM change           | Per-request checks ([`agent-queries.ts`](../../packages/occ/src/agent-queries.ts)). | Unchanged: IAM runs per HTTP call; new `revisionId` misses slot; `PUT` rejects stopping (`409 RESOURCE_CONFLICT`) and deleting (`409 AGENT_DELETING`) immediately; `GET` rejects missing `activeRevisionId` (`409`) and stays admissible while `activeRevisionId` exists during teardown. |

**Envoy `api_key_auth` nuance:** Envoy's `api_key_auth` runs only in
`decodeHeaders` on upgrade requests and offers no immediate tunnel-close API
(`SecurityPolicy.spec.apiKeyAuth` exposes only `credentialRefs`, `extractFrom`,
`forwardClientIDHeader`, `sanitize`). Standalone Envoy v1.36.6 Listener
Discovery Service (LDS) reloads removing a key leave open tunnels returning
`200 OK` while fresh upgrades fail `401`. Envoy Gateway v1.6.7 seeds the
listener filter from the first keyed route (`api_key_auth.go`) with
`--drain-strategy immediate --drain-time-s 60` (`proxy_args.go`), so Secret
updates may drain at `~60 s`; later releases dropped that seeding, leaving no
portable immediate cutoff.

**Runbook impact:** Rotation step 4 and CA rollover step 3 in
[`workspace-routing.md`](../../docs/guides/deploy/workspace-routing.md#rotate-the-service-key-and-certificates)
must wait at least `30 s` (or finish an API rollout) before verifying a fresh
handshake. To end OCC-owned tunnels earlier after key removal, roll out the
OCC API Deployment and confirm old Pods exit (graceful shutdown drains in-flight
calls; affects OCC tunnels only).

### Architecture

Dashed arrows denote proposed workspace-file caching/pooling; solid arrows
denote implemented paths.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Caller["<b>Human caller</b><br/>GET / PUT workspace file"]
  IAM["<b>OCC API + IAM</b><br/>Exact Agent read/operate<br/>Active revision check"]
  KeyReader["<b>Workspace key reader</b><br/>stat-settled 2 s cache<br/>reloads on change; fails closed on error"]
  Pool["<b>Bounded WSS pool</b><br/>1 slot / Agent, 64 LRU<br/>30 s admission, 15 s idle"]
  Envoy["<b>Envoy Gateway v1.6.7</b><br/>TLS + api_key_auth on<br/>upgrade request"]
  GW["<b>Native OpenClaw Gateway</b><br/>trusted-proxy + file I/O"]
  Caller -->|HTTP request| IAM
  IAM -.->|resolve target| KeyReader
  IAM -.->|acquire slot| Pool
  KeyReader -.->|apiKey| Pool
  Pool -.->|reuse or dial WSS| Envoy
  Envoy -->|HTTPRoute x-occ-identity| GW
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  classDef existing fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class Caller actor
  class IAM,Envoy gate
  class KeyReader,Pool pending
  class GW existing
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Request lifecycle

Proposed reuse, read recovery, and post-dispatch write non-replay after OCC IAM
and active-revision admission succeed.

```mermaid
sequenceDiagram
  participant Caller
  participant OCC as OCC API (pool)
  participant Envoy as Envoy (api_key_auth)
  participant GW as Native Gateway
  Caller->>OCC: GET / PUT workspace file (IAM checked)
  OCC->>OCC: Read settled key; match (ns, agent, rev, url, key)
  alt Cold slot or key/revision/admission miss
    OCC->>Envoy: TLS + WSS upgrade (x-api-key)
    Envoy->>GW: Forward upgrade (HTTPRoute x-occ-identity)
    GW-->>OCC: hello-ok (grants + sole roster)
  end
  OCC->>GW: agents.files.get / agents.files.set
  alt RPC succeeds
    GW-->>OCC: File payload / ack
    OCC-->>Caller: 200 OK
  else Reused socket drops during read (or pre-send write)
    OCC->>OCC: Retire dead slot (preserve siblings)
    OCC->>Envoy: Single fresh WSS upgrade + retry
    Envoy->>GW: Forward upgrade + RPC
    GW-->>OCC: Result
    OCC-->>Caller: 200 OK
  else Transport drops or times out after write onSent
    OCC->>OCC: Retire slot; never replay write
    OCC-->>Caller: 503 UNKNOWN_OUTCOME
  end
```

## Interface changes

### APIs

No schema or status-code changes; dead-peer `PUT`s on warm half-open sockets
surface more often as `503 UNKNOWN_OUTCOME` (see rule 4).

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No changes to `@openclaw-enterprise/contracts` or `ComputeDriver`. The
implementation adds a new internal interface `NativeWorkspaceFilesAccess` in
[`workspace-files-client.ts`](../../apps/controller/src/gateway/workspace-files-client.ts)
extending `ControllerWorkspaceFilesAccess` with `close(): Promise<void>` for
composition-owned shutdown.

## Simplifications

A simpler option is **WSS reuse without the `2 s` key cache**, reading the
`<= 4 KiB` tmpfs key file per call. Because the A/B benchmark did not isolate
the key cache, omitting it is straightforward if reviewers prefer zero
file-cache state. No infrastructure simplifications.

## Acceptance Criteria

HTTP route criteria exercise an authorized OCC caller via `GET` and
`PUT /namespaces/:namespaceId/agents/:agentId/workspace/files/USER.md`; AC-2's
cutover-retry checks and AC-4's open-count/generation checks run at the
pool/reader conformance boundary, and non-workspace callers are verified by
composition inspection.

- **AC-1 — Steady-state reuse (G1):** Behind Envoy v1.36.6 (`api_key_auth`,
  `hide_credentials: true`) and a real OpenClaw Gateway, `1 PUT` + `8`
  concurrent `GET`s return `200 OK` over `1` upgrade (`downstream_rq_1xx === 1`)
  with `0` model calls. _Verify:_ `tests/integration/workspace-files-native.test.ts`
  (Image Runtime Startup CI).
- **AC-2 — In-flight warm-tunnel read recovery (G1):** Dropping an active
  reused tunnel _after_ `GET` RPC dispatch triggers one retry (`downstream_rq_1xx`
  `+1`, `200 OK`); the retry re-resolves rotated keys and never replaces a
  newer pooled slot installed during cutover. _Verify:_
  `tests/conformance/workspace-files.test.ts` and
  `tests/integration/workspace-files-native.test.ts`.
- **AC-3 — Post-dispatch write non-replay (G1):** Resetting a warm tunnel after
  `PUT` dispatch returns `503 UNKNOWN_OUTCOME`, `0` retry upgrades, and intact
  native disk bytes. _Verify:_ `tests/conformance/workspace-files.test.ts` and
  `tests/integration/workspace-files-native.test.ts`.
- **AC-4 — Key rotation and narrow scope (G3, G4):** Rotating OCC's key file to
  a second valid key dials fresh (`200 OK`); a new request during rotation with
  an older load still pending reads the new key without joining or clobbering;
  an unauthorized key fails `401 -> 503`; settled reads issue `0` extra opens;
  non-workspace callers read directly. _Verify:_
  `tests/conformance/workspace-files-configuration.test.ts` (`fsPromises.open`
  spy) and `tests/integration/workspace-files-native.test.ts`.
- **AC-5 — Natural revocation expiry (G2):** With OCC's file unchanged and the
  key removed via Envoy LDS reload, warm `GET` succeeds pre-expiry, and both
  natural `15 s` idle expiry and natural `30 s` continuous-traffic admission
  expiry (no manual close) force a fresh dial that fails `401 -> 503`.
  _Verify:_ `tests/integration/workspace-files-native.test.ts` and conformance
  timer tests; live Envoy Gateway v1.6.7 Secret removal and `HTTPRoute`
  withdrawal remain tracked below.
- **AC-6 — Isolation and bounds (G2, G3):** `tests/conformance/workspace-files.test.ts`
  proves Agent, revision, key, IAM, and shutdown isolation, `64`-slot LRU,
  `15 s` idle, `30 s` admission expiry, and write draining on supersession.

## Delivery and verification

Draft PR [#8506](https://github.com/openclaw/openclaw-enterprise/pull/8506)
holds the reference implementation (Motivation A/B ran on initial commit
`67e60d82`).

- **CI verified on #8506 `ca7f1280`:** `38/38` functional checks passed,
  including `Image Runtime Startup` (`2/2` `workspace-files-native.test.ts`,
  `modelCalls: 0`).
- **Locally verified on updated branch (pending push to #8506):** `43/43`
  conformance (`AC-2`..`AC-4`, `AC-6`), `2/2` `workspace-files-native.test.ts`
  over Node IPC (clearing test-only CodeQL alerts), and standalone Envoy
  `max_stream_duration` verification.
- **Remaining:** Push updated #8506 for green CI (`CodeQL`), run live Envoy
  Gateway v1.6.7 Secret-removal / `HTTPRoute`-withdrawal checks (`AC-5`), and
  resolve the maintainer questions below.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

| Option                                                        | Envoy CPU / latency win                                           | Out-of-band Envoy revocation                                                                                               | Route / operational impact                                                                   |
| ------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Status quo (per-op WSS)                                       | None                                                              | `0 s` (OCC client)                                                                                                         | None                                                                                         |
| **Proposed: client-side bounded WSS reuse (`30 s` / `15 s`)** | **`+71.2%` mixed ops/s, `-61.1%` mean / `-64.6%` peak Envoy CPU** | **`<= 30 s` admission (`~60 s` with drain), OCC client; `0 s` normal rotation**                                            | **Doc runbook note only**                                                                    |
| Server-side Envoy `maxStreamDuration` cap                     | Same                                                              | `<= 30 s` (or `~60 s` to avoid mid-write resets) on capped rule only; must cap all `operator.admin` routes for leaked keys | Named rule (`sectionName`) + per-Agent `BackendTrafficPolicy` and worker RBAC                |
| Per-op keep-alive HTTPS re-admission                          | Lower (extra round trip + `api_key_auth` per op)                  | `0 s` on Envoy key (not native `hello-ok`)                                                                                 | New nonmutating endpoint; replica-mismatch risk                                              |
| Immediate active tunnel close on Secret update                | N/A                                                               | N/A                                                                                                                        | **No contractual API** in Envoy v1.36.6 / Envoy Gateway v1.6.7 (`~60 s` drain is incidental) |

- **Server-side `maxStreamDuration` (optional follow-up):** Standalone Envoy
  v1.36.6 tests confirmed both `route.max_stream_duration.max_stream_duration`
  (`BackendTrafficPolicy.spec.timeout.http.maxStreamDuration`) and HTTP
  Connection Manager `common_http_protocol_options.max_stream_duration`
  (`ClientTrafficPolicy.spec.connection.connectionLimit.maxStreamDuration`)
  terminate upgraded WSS tunnels (`downstream_rq_max_duration_reached`
  increments, forcing a fresh `api_key_auth` upgrade; caps below admission +
  drain can reset in-flight writes). Gateway-scoped `ClientTrafficPolicy`
  resets workspace-node `/node` tunnels. Chat uses a separate per-revision
  `HTTPRoute` ([`index.ts`](../../apps/controller/src/drivers/compute/kubernetes/index.ts)),
  while the operator `HTTPRoute` carries operator, `audit-message`, and
  `native-browser` rules. `BackendTrafficPolicy` `sectionName` caps _that rule
  only_; bounding leaked keys requires capping every `apiKeyAuth` route
  granting `operator.admin` (or restricting file RPCs off uncapped rules),
  plus per-Agent reconciliation, worker RBAC, and bypass verification.
- **Per-op keep-alive HTTPS re-admission:** Adds a nonmutating endpoint,
  per-call latency/CPU, and replica-mismatch risk without refreshing `hello-ok`.
- **Orthogonal work:** ECDSA leaf certs, TLS resumption, or HTTP/2 file RPCs.

## Unresolved questions

1. **Server-side Envoy cap (Owner: Security & Platform maintainers):** Accept
   OCC's client-enforced admission/idle window for the trusted OCC API key, or
   require Envoy-enforced `BackendTrafficPolicy.spec.timeout.http.maxStreamDuration`
   across every `apiKeyAuth`-protected route permitting file RPCs? Invariant:
   human IAM and post-dispatch write non-replay remain binding either way.
2. **Default bounds and key cache (Owner: Platform maintainers):** Keep `30 s`
   admission, `15 s` idle, `64` slots, and the `2 s` stat-settled key cache, or
   tighten admission (e.g., `5 s`–`15 s`, still collapsing Console 4-file loads
   per replica and amortizing `~117` ops/handshake per Agent at peak) or omit
   the key cache?

## References

- [Issue #8505: perf(controller): workspace file requests open a fresh WSS Gateway connection and re-read the mounted key file on every operation](https://github.com/openclaw/openclaw-enterprise/issues/8505)
- [Draft PR #8506](https://github.com/openclaw/openclaw-enterprise/pull/8506)
- [Private Agent Gateway Routing](../.archive/20-private-agent-gateway-routing.md)
- [Workspace files reference](../../docs/reference/agents/workspace-files.md)
- [Workspace files execution flow](../../docs/flows/workspace-files.md)
- [Gateway routing reference](../../docs/reference/gateway-routing.md)
- [Service-key rotation guide](../../docs/guides/deploy/workspace-routing.md#rotate-the-service-key-and-certificates)
