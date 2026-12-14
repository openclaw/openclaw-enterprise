---
created: "2026-09-17"
updated: "2026-12-12"
last_updated_session: "authoring-run/2fed6949-8189-48f8-a9ee-bf6024e89876"
---

# Repository credential service flow

## Overview

The optional Repository broker gives Dedicated Codex private Git access on
Kubernetes without a Sandbox Driver. It accepts pushes to one approved ref
and can also allow one draft pull request (PR) per grant. This broker is
outside Credential Design 1.0. The Worker prepares GitHub App tokens. The Agent receives a session bearer. This flow follows
the broker from startup through session disposal. The [Agent flow](agent-repository-credentials.md)
covers admission, delivery and withdrawal.

## Entry Points

- `apps/controller/src/repository-credentials.ts:main` delegates protected-path startup to `startCredentialService` in controller composition.
- `apps/controller/src/drivers/repo/github/access/client/operator.ts:callControl` carries operator admission/status/close requests over the private Unix socket.
- `apps/controller/src/drivers/repo/access/server.ts:startListeners` accepts HTTPS client traffic after protected startup succeeds.

The registry can list several repositories under one GitHub App installation.
Each session binds one repository. Only the Worker and trusted operators can
use the control socket. Clients connect over HTTPS.

## Flow

```mermaid
graph TD
  Operator["<b>Open session</b><br/>Worker sends grant"] --> Admission["<b>Broker</b><br/>Check grant and reserve<br/>the original attempt"]
  Admission -->|Uncertain| Recovery["<b>Recover</b><br/>Check original receipt"]
  Admission -->|Created| Files["<b>Compute</b><br/>Deliver client files"]
  Files --> Client["<b>Agent</b><br/>Git or draft helper"]
  Client --> Route["<b>Broker</b><br/>Check session, route<br/>and request body"]
  Route -->|Denied| Denial["<b>Refuse</b><br/>No send to GitHub"]
  Route -->|Allowed| Credential["<b>Worker</b><br/>Check live grant and<br/>prepared token"]
  Credential -->|Unavailable| Denial
  Credential -->|Existing draft result| Result
  Credential -->|One use| Gate["<b>Before first write</b><br/>Check permit, session<br/>and deadline"]
  Gate -->|Refused| Cancel["<b>Cancel</b><br/>No send to GitHub"]
  Gate -->|Allowed| Upstream["<b>GitHub</b><br/>Send over TLS"]
  Upstream --> Result["<b>Return outcome</b><br/>Never replay a write"]
  Admission -->|Close or expire| Closed["<b>End local use</b><br/>Cancel exchanges"]
  Closed --> Cleanup["<b>Broker</b><br/>Drain pending work"]
  Cleanup -->|Resolved| Disposed["<b>Record disposal</b><br/>Keep receipt"]
  Cleanup -->|Unresolved| Pending["<b>Keep session slot</b><br/>Await settlement"]
  Disposed --> Handoff["<b>Worker</b><br/>Check token cleanup<br/>and withdrawal"]
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef blocked fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Operator,Admission,Files,Client,Route,Credential,Gate,Upstream,Result,Closed,Cleanup,Disposed,Handoff operation
  class Recovery,Denial,Cancel,Pending blocked
```

## Execution Trace

### 1. Load protected startup inputs

Both `checkConfiguration` and `startCredentialService` use
[`readProtectedFile`](../../apps/controller/src/composition/repository-credentials/protected-file.ts)
and [validate](../../apps/controller/src/drivers/repo/access/configuration.ts) gateway,
session and capacity settings. The [configuration flow](repository-credential-configuration.md)
covers protected paths and Kubernetes projections. The standalone check needs no listeners or sessions.

`apps/controller/src/composition/repository-credentials/service.ts:runService`
starts the broker with the [prepared factory](../../apps/controller/src/drivers/repo/github/access/warm-registry-factory.ts).
The API, Worker and broker use the same registry. The Worker holds the App
signing key. The broker holds its TLS private key. Startup reclaims a stale
Unix socket only if the broker owns it, the socket is private, its identity
has not changed and a connection attempt fails with a refusal. Neither
listener admits requests until the control socket has mode `0600` and the
broker records its identity.

The [Repo Driver contract](../../packages/contracts/src/drivers/repo/index.ts)
defines policy, grant identity and public status. Only the original private
[admission result](../../apps/controller/src/drivers/repo/access/service-contracts.ts)
includes the bearer.

### 2. Admit and publish a client session

`apps/controller/src/drivers/repo/access/control.ts:handleControl` validates the local
request method, target, content type, and body before invoking the common
service. The body limit is the smaller of 16,384 bytes and `controlBodyBytes`. `apps/controller/src/drivers/repo/access/service.ts:createCredentialService`
reserves capacity through binding resolution and construction. Shutdown cancels unclaimed
selections and drains in-flight work within grace; expiry or shutdown closes unpublished
sessions. The broker accepts `git-write` for the selected repository and
Namespace. It verifies the session binding against the original selection.

`apps/controller/src/drivers/repo/access/server.ts:startListeners` owns the
correlation registry from
`apps/controller/src/drivers/repo/access/control.ts:createControlAdmission`.
The registry holds at most twice the configured `sessions` count.
Admission IDs bind the complete request: platform Namespace, repository reference,
normalized profile, expected grant and absolute deadline. Registry mode requires
this binding and independently resolves its fingerprint. The broker holds one
local session slot and freezes the selected route before the worker-owned private
journal reserves the original attempt. It constructs that route only after the
reservation succeeds, using the original deadline. A capacity or shutdown refusal
before reservation leaves no receipt; a missing or uncertain reservation creates no
session. Recovery durably fences a missing admission. If the broker cannot open or
bind after reservation, it fences its own reservation. An uncommitted fence stays
with its admission for the next open or recovery; past the admission window a sweep
retries it and forgets it once committed, so it stops counting toward capacity.
Known nondelivery closes the session.
Reconciliation cannot recover a bearer, change its binding or replay provider work.
Keep the original admission ID and inspect its owner and any known session after an
uncertain response. Status observes expiry without closing the session or starting
disposal; clock rollback cannot restore use. If a disposal acknowledgement is lost,
status, close and shutdown resend the same status; the journal records it once and
refuses a different one.

[Control](../../apps/controller/src/backends/repository-credentials/control-client.ts)
and [receipt](../../apps/controller/src/drivers/repo/access/receipt-client.ts) use
[`readPrivateJsonResponse`](../../apps/controller/src/drivers/repo/access/private-json-response.ts):
complete `application/json`, 16,384-byte cap, buffer wiping.
Synchronous overflow refusal precedes teardown: receipt reports `RECEIPT_UNAVAILABLE`;
backend control reports retryable `RepositoryCredentialControlError`.
[`callControl`](../../apps/controller/src/drivers/repo/github/access/client/operator.ts)
retains `control-request-failed`, the admission ID, and request teardown.

`apps/controller/src/drivers/repo/github/access/client/config.ts:writeClientConfiguration`
sets files `0600` and directories `0700` despite umask. `operator open` reads
the [bound request](../reference/repository-credentials.md#recover-an-admission)
from `--request-json` after it validates the saved `--admission-id`. It checks
`--output` before admission and again when writing. If publication fails, it requests closure and reports the session ID.

### 3. Authenticate the selected client

`apps/controller/src/drivers/repo/github/access/client/native-git.ts:prepareNativeGitConfiguration`
prepares staged material through
`apps/controller/src/drivers/repo/github/access/client/manifest.ts:readRuntimeRepositoryManifest`
which validates complete-generation public identities, final paths and metadata.
The renderer requires same-origin CA agreement and one gateway origin per
canonical host, then emits deterministic rewrites and origin-scoped credential/TLS
defaults. Exclusive no-follow creation writes staged `gitconfig`; the receiver
rechecks deadlines and publishes atomically. Source does not qualify installed images or receivers.

Stock Git reads the resulting include with its normal semantics. On authentication,
`apps/controller/src/drivers/repo/github/access/client/git-helper.ts`
parses credential protocol input of at most 16 KiB and verifies the embedded generation.
`apps/controller/src/drivers/repo/github/access/client/targets.ts:selectGitCredential`
matches effective HTTPS origin and case-insensitive owner/repository with optional
`.git`. Explicit reference/session pins must match. Ambiguity, stale pins and
expired selections release no bearer. The helper reads only the selected bearer,
clears its buffer after use, and leaves material unchanged for store/erase.

For a draft PR,
`apps/controller/src/drivers/repo/github/access/client/draft-pr.ts:createDraftPull`
uses the selected binding or the only binding in the manifest. It checks
the session and sends the draft request with a fresh operation ID to the
broker. See [client routing](../reference/repository-credentials.md#client-routing-and-limits).

### 4. Reserve, acquire and dispatch

`apps/controller/src/drivers/repo/access/server.ts:startListeners` bounds
sockets per listener, preserving control admission under public saturation.
HTTPS separately bounds handshakes and starts `headerMs` on the `TLSSocket` at
`secureConnection`; Unix control retains its raw-socket timer.
`apps/controller/src/drivers/repo/access/transport/agent.ts:createAgentHandler`
clears the TLS timer after authenticated capacity reservation, before acquisition;
the exchange deadline remains enforced.

`createAgentHandler` checks framing and delegates authentication to the bound
factory. Unauthenticated valid Git routes receive a Basic challenge; authenticated
requests reserve capacity before forwarding bodies. Each refusal of an authenticated
request, and each framing refusal whose credential names an open session, emits one
[`repository-credentials.denied`](../reference/repository-credentials/prepared-native-git.md#read-broker-refusals)
record.

The broker's [Git policy](../../apps/controller/src/drivers/repo/github/access/routes.ts)
admits discovery, fetch and push.
[`classifyGitRoute`](../../apps/controller/src/drivers/repo/github/access/routes/classification.ts)
matches the approved repository without regard to case and allows one
optional `.git` suffix. The broker sends the canonical name upstream. Before
asking the Worker to authorize a push, the broker checks
[every receive-pack command](../../apps/controller/src/drivers/repo/github/access/routes/receive-pack.ts)
against the exact approved ref. An explicit draft grant adds one
[create operation](../../apps/controller/src/drivers/repo/github/access/prepared-draft-pull.ts).
The broker requires the approved head, base and draft flag. It rejects
general REST and GraphQL requests.

`apps/controller/src/drivers/repo/access/lifecycle/exchange.ts:executeExchange`
checks the session and passes the request digest to
`apps/controller/src/drivers/repo/github/access/warm-use.ts:authorizePreparedGitSend`.
The [Worker](../../apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts)
checks the live grant and prepared token. It records possible use before
returning a one-use permit and credential. Missing or uncertain material
blocks the send. The broker cannot mint a token. For a draft, the Worker
records the claim against the grant before dispatch. An existing receipt
can answer the request without a second send.

Handler and sender each capture allowed origins.
`apps/controller/src/drivers/repo/access/transport/request-headers.ts:createUpstreamHeaders`
enforces adapter header byte and count limits, rejects duplicates case-insensitively,
and strips reserved fields such as `Expect` before request construction.
After TLS, `apps/controller/src/drivers/repo/access/transport/upstream.ts:createUpstreamSender`
checks the session, permit, cancellation and deadline before the first
HTTP write. Withdrawal blocks new permits. An issued permit allows one send
before its deadline. Denial or confirmed closure before dispatch prevents
the HTTP request. The response-header timer starts after
upload unless headers arrived. Connection, upload, stall and total deadlines
apply. Upload-pack uses separate response-byte, first-header, stall and total
budgets. By limiting how fast it reads from upstream, the broker can stream
the response without buffering a whole pack.

### 5. Deliver an outcome and release ownership

`apps/controller/src/drivers/repo/access/transport/response-headers.ts:responseHeaders`
checks upstream header bounds and framing. The transport applies
`safeResponseHeaders` before it writes client headers. For a draft,
[`validateDraftProjection`](../../apps/controller/src/drivers/repo/github/access/prepared-draft-pull.ts)
checks the returned PR identity, URL, draft state, branches and repository IDs.
The broker reports the outcome to the Worker for the original receipt. If
it cannot confirm creation, inspect GitHub. Never repeat an uncertain request.

After successful input, failure before upstream headers stops upstream I/O,
then sends fixed `502 exchange-uncertain` after settlement. Cancellation,
deadlines, input failure and post-header failure destroy the incoming connection,
including cancellation during error delivery.

`apps/controller/src/drivers/repo/access/lifecycle/exchange.ts:executeExchange`
joins tracked I/O before releasing capacity. Once dispatch starts, the broker
treats an inconclusive result as possibly sent. It never repeats the write.

### 6. Close locally and finish cleanup

`apps/controller/src/drivers/repo/access/service.ts:createCredentialService` closes
sessions before cancelling exchanges. A session retains its slot while
work drains. The Worker checks token cleanup separately from broker disposal.

`apps/controller/src/composition/repository-credentials/service.ts:runService` stops
admission and gives terminal writes ten seconds beyond shutdown grace. The Helm
worker's restartable init container preserves receipts during broker shutdown.
The private listeners join admitted handlers before Worker pool teardown.

`apps/controller/src/worker/repository-credentials.ts:consumeDisposedReceipt` checks
the claim and receipt under the attempt lock. Committed receipts supply missing
session IDs. Unconfirmed locked reads stay pending. Without an initial terminal
receipt, the original sender handles disposal.

Once finite grant removal commits, the Worker denies new Git permits.
For unprotected Dedicated Codex with prepared Git and no Sandbox Driver,
the [Worker](../../apps/controller/src/worker.ts) checks model authority,
session disposal, token custody and draft outcomes before it calls
`observeRevision` to decide whether the Agent can keep running.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
uses `observePreparedNativeRuntime` to check the connected workspace node
and the same ready Gateway and Harness Pods across status reads. Usable
EndpointSlice endpoints for each Service must target its observed Pod.
Compute checks the Gateway port, the Harness WebSocket port and, if any
plugin is enabled, the Harness status port.

The Harness Service must omit `internalTrafficPolicy` or set it to `Cluster`.
With `Local`, a Gateway on another node cannot reach the Harness even when
the endpoints match. Compute also rejects `ExternalName` because it bypasses
the endpoints.

Uncertain routing keeps withdrawal pending. Restoring `Cluster` lets the
Worker recheck the same Agent revision without restoring Git access.
The Worker rechecks revision ownership and model authority before it records
withdrawal. If the Agent can no longer run safely, it queues retirement.
See [Agent cleanup](agent-repository-credentials.md#6-maintain-recover-and-retire-ownership).

Only committed observations survive restart. The original issuer owns unresolved
custody.

## Emitted packaging

`scripts/build-repository-credentials.ts` packages the controller's emitted credential
entrypoints into separate service/client artifacts.

The service includes startup, configuration validation, Kubernetes projection
and health checks. The client includes the operator CLI, Git helpers, hooks
and the draft helper. The Dockerfiles in `deploy/runtime/repository-credentials/`
use the corresponding contexts under `.build/repository-credentials/`.
The [test guide](../testing/repository-credentials.md#record-each-evidence-boundary)
distinguishes packaging, container, live-provider and platform proof.

## Debugging and Verification

Check emitted startup with `pnpm credentials:build` and
`pnpm credentials:check-config CONFIG_FILE`. Client configuration and package
integration tests cover private files, Git helper behavior and detached loading.
After close, inspect session status for pending or uncertain cleanup.

Helper failures report fixed categories, never credentials. Check HTTPS host/path
and private file ownership. For a draft refusal, check the grant, head and
base and the [broker log](../reference/repository-credentials/prepared-native-git.md#read-broker-refusals).
The [test guide](../testing/repository-credentials.md) covers controlled upstream,
client and alternate-adapter checks; qualify live providers separately.

## Related docs

- [Ordinary Agent admission and runtime delivery](agent-repository-credentials.md)
- [Supported behavior and configuration](../reference/repository-credentials.md)
- [Operator procedures](../guides/repository-credentials.md)
- [Qualification and test setup](../testing/repository-credentials.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-12 22:58: Trace Gateway and Harness routing during finite Git withdrawal. (authoring-run/2fed6949-8189-48f8-a9ee-bf6024e89876 - 01fb35f3b80ad8547facf92b15ad95f548519d77)
- 2026-12-04 22:37: Require the saved admission ID and remove the broker GitHub CLI launcher. (authoring-run/32facce4-0e97-4c9c-b7b6-ac4950680c7c - 0b8e7c19939df7eb55cbeca2acb45f5ee2a384fc)
- 2026-12-04 19:56: Trace broker admission, requests and cleanup through the prepared GitHub App sender. (authoring-run/d27859e2-5586-41e1-afe3-c56623e8bd9b - 8975bbd33f05d4b18a6c6a86b4460a25454ff94a)

- 2026-12-03 17:20: Codex routing. (authoring-run/5ee0e9ca-8976-4a24-bf44-a8ea5e063e8c - c0af8b1dd63350166231feac2accadc4cbc7147e)

- 2026-12-03 13:20: Check native withdrawal endpoints. (authoring-run/85213802-995c-4d54-9338-9a11b3239fc8 - f0252bcf4718fd426064359f261b4a681a001665)

- 2026-11-21 14:36: Document finite native Git withdrawal and continued Agent supervision. (authoring-run/b88f6822-c851-4266-9e3c-475680ad8a40 - 1eee26216501da34515587f597a21fa2fffeaa61)

- 2026-11-15 00:24: Document claimed cleanup from committed native disposal receipts. (authoring-run/b6f44520-bd43-4be4-abf7-ea80e0dd95af - 5d61a52ed35e25b857884f684b5c5892bad5da2e)

- 2026-11-12 15:23: Share bounded response reading. (authoring-run/559c3e53-17e7-4d44-ab91-0be2a2695608 - c67db827363d8457e10e28a77992e804663c47fe)

- 2026-11-12 09:21: Condense shutdown ownership. (authoring-run/e06f9930-fe36-477f-baea-a6dccbf81438 - 2f241650ec0e6bd0eb0a5b2b3be98fd84a9fee87)

- 2026-11-12 09:05: Describe how Worker shutdown drains private repository handlers. (authoring-run/1dda383f-486f-4161-bcd4-fdb427a1adb7 - 8d3352ca6e3be12cbc6729aa95ccd44f02137b94)

- 2026-11-05 13:04: Refresh session construction while preserving current admission and shutdown behavior. (authoring-run/7e95100b-4e77-456d-85a2-e31dc72ccf5e - ec30be0251ac912467c78856edb3a9c989c1ec00)

- 2026-10-30 06:43: Select session construction before startup; retain shared admission and shutdown ownership. (authoring-run/1e62ea7b-b50d-46c8-808e-66f71c8965c7 - f6dd82ffef812be1fb3082bd9c416e23c5da866f)

- 2026-10-30 06:21: Reserve admission capacity and drain shutdown work. (authoring-run/d49a5c43-d13a-4c18-8850-b9e95cca726c - 4a27fe5e2ff5fc4b216040bcf1227bfb6a7e0a88)

- 2026-10-27 17:25: Resend a disposal whose acknowledgement was lost with its original status. (fix-3873-dispose)

- 2026-10-27 16:36: Preserve original receipt recovery and observed expiry with prepared route admission. (authoring-run/2af9e346-e424-4bb7-8b0e-a6e1126f9832 - 759e6312f4e5939c17837132ef51d26c84146517)

- 2026-10-27 16:17: Reconcile selected route admission and disposal observation. (authoring-run/09fabde1-4f6f-46b0-9d37-943815810d11 - cf476a1b8303c5c24a2ec0c6fd7bc82df501115f)

- 2026-10-27 16:03: Preserve the original attempt and selected prepared route during integration. (authoring-run/0a7454c1-6227-4251-b631-3bcfc0621c5a - 00e9ac0c0a6c4cbdf6a4bb7eb4b600e0d3d27322)

- 2026-10-27 14:38: Preserve observed expiry at the first upstream write for owned and prepared exchanges. (authoring-run/dadaaea1-48d6-4917-ab44-18b1cfbeccb8 - b9fe4f8bb5b3321d1c0965297443fa174520c481)

- 2026-10-27 14:12: Enforce observed expiry throughout prepared authorization and dispatch. (authoring-run/d086ce54-15b3-490d-8361-a992c4445d7f - 7e2feb0a3388f35364d943f0de778a5a5af8e944)

- 2026-10-27 14:02: Classify failed authentication after sender drainage. (authoring-run/53fbc611-31df-40b6-b106-b4035812ccb6 - 9d53c40b47afc7915d22a011ba721a880101b5ba)

- 2026-10-27 13:43: Reserve the original attempt before constructing the selected prepared route. (authoring-run/c791ff25-9d48-4b6a-b400-315fa09ba049 - af7b0b904719bc1e1b238985d3db7cda8a3f7515)

- 2026-10-27 13:32: Retain observed session expiry through wall-clock correction. (authoring-run/190e7ec1-f80f-46f3-8a1c-06a9976abbc4 - bc4d77fb896d89b02b561a7e5f213e713ee40d13)

- [Earlier entries](repository-credentials/history.md) are preserved in the documentation history.
