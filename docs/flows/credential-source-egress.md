---
created: "2026-10-14"
updated: "2026-12-16"
last_updated_session: "authoring-run/42d742c8-7ae9-4dbf-92a4-c88e031c4937"
---

# Protected credential request flow

## Overview

Current releases refuse the protected exchanges described below.
For managed credentials, see [Credential delivery](credential-source-lifecycle.md#3-prepare-credential-delivery).
For public metadata, an admitted Sandbox rule permits a GET that returns the upstream response.

### Current execution admission

`packages/occ/src/agent-deployment-admission.ts:admitPreparedDeployment` records
Source snapshots and, for staged delivery, `credentialDeployment` with the approved bindings.

On writes and reads, `packages/occ/src/state/platform-state.ts:revisionCredentialSnapshotIssue`
checks Source types, enabled Plugins, repository authorization and policy format
and identity. For staged repository credentials, the enclosing Sandbox policy
must identify the revision’s Driver. PostgreSQL compares grants and Sandbox policy
versions under lock at insertion.

Once [legacy delivery is settled](../guides/deploy/production-upgrade-credentials.md),
the [upgrade](../../migrations/0147_retire_protected_revision_settings.sql)
clears the network proxy fields of each retired `protected` revision.
It replaces `admitted_spec` with `retired: true`, the Configuration ID and
generation, and the Harness ID, version and mode.
For each such revision, `packages/occ/src/state/postgres-revisions.ts:revisionForBrowsingFromRow`
returns [metadata and a settings error](../reference/agents.md#unreadable-saved-settings).
OCC counts it when numbering new versions. If work targets a retired
revision, the Worker reports `EXECUTION_ADMISSION_UNAVAILABLE` before Compute
prepares a workload.

For staged delivery, `apps/controller/src/worker/revision-inputs.ts:validateExecutionAdmission`
checks that the selected credential delivery Driver matches the saved Driver.

The remaining trace and source pointers describe **earlier releases** of
OpenClaw Control Plane (OCC). See the [historical threat model](../reference/security/credential-proxy.md).

## Entry Points

- Deployment establishes a [source route](../reference/credential-sources.md#bind-a-source-to-an-agent);
  current enforcement evidence is required.
- The supervisor opened `HttpInstallationExchange.Exchange` for credential
  resolution, send authorization and response release. See
  [`openshell-authority.ts:createOpenShellEgressAuthority`](https://github.com/openclaw/openclaw-enterprise/blob/0799a22b596b49dda05ec8fbd99237fff49a997f/apps/controller/src/drivers/sandbox/openshell-middleware/openshell-authority.ts#L158).

## Flow

### Follow the metadata GET

For an admitted `credential-free-repository-metadata` route to repository `12345`,
`acme/widgets`, at `https://api.github.com`:

1. **Match.** The supervisor binds the bodyless `GET /repos/acme/widgets` reply
   to its exchange. The adapter checks method, URL, headers and body against the route.
2. **Resolve.** OCC authorizes the Agent and registered grant. It records `no_material_required` and selects the admitted operation.
3. **Permit.** OCC rechecks access and the same-stream binding. The sender starts the GET without a credential header before the permit deadline.
4. **Release.** The adapter requires complete `200` JSON, at most 64 KiB, matching
   the admitted ID and name (ASCII case may differ). The caller receives `200`,
   `Content-Type: application/json`, `Cache-Control: no-store` and only this body.

```json
{ "id": 12345, "full_name": "acme/widgets" }
```

The sender withholds ID `67890` even if GitHub returns it under the same name.
The [metadata adapter](https://github.com/openclaw/openclaw-enterprise/blob/67865414220f9d67820f165fe932fe23df025322/apps/controller/src/drivers/egress-proxy/github-metadata.ts)
defines the request and response checks.

```mermaid
graph TD
  A["<b>Resolve operation</b><br/>Match route and access"] -->|Denied| X["Refuse before send"]
  A -->|No material required| B["<b>Authorize send</b><br/>Recheck current access"]
  B -->|Denied| X
  B -->|Permit| C["<b>Send GET</b><br/>Hold GitHub's reply"]
  C --> D{"Valid identity<br/>and live caller?"}
  D -->|Yes| G["Release ID and name"]
  D -->|No| H["Withhold reply"]
```

## Execution Trace

### 1. Admit source and install the revision plan

The legacy OpenShell Driver stopped admitting new protected OpenAI Sources
before the exchange was retired. Only the original release could run the
[retained profile](../reference/credential-sources/protected-inference.md#bundled-openshell-admission).

For a qualifying installed sender, OCC checks Source and Secret grants.
Version 3 binds Sandbox and protected Proxy to one Driver. `admitProxyPlan`
pins execution, digest, grant and Source generation. An empty protected plan
denies all. Deployment rechecks the selected provider before provisioning.
`packages/occ/src/credential-egress-authority.ts:createEgressAuthority` rechecks
source ownership before reading material and loads fresh policy before each send.
`apps/controller/src/console/agents/detail.mts:requestedHarnessOverrides` captures
submitted settings for OCC normalization and grant checks.

For credential-free metadata, `packages/occ/src/credential-egress-admission.ts:admitProxyPlan` rejects
a Driver grant that differs from the source. Equivalent grants have the same
digest across property orders. Unprotected revisions remain v2. Only the bundled
Driver recognizes historical protected plans by original capability IDs for stored
release or custody settlement.

Compute's `validateExecutionAdmission` requires pairing only for protected
revisions. Workers recheck before launch. PostgreSQL rejects unknown decisions
and mixed v2/v3 fields.

For each route, `apps/controller/src/drivers/compute/kubernetes/index.ts:preparedEgressReady`
selects the issuer, projects the admitted source and checks readiness. Compute has
observation methods, without token-read or lifecycle authority. Missing or mismatched
owners refuse release; cold sources remain pending.

Deploy returns `409` for missing Git delivery profiles
(`REPOSITORY_GIT_PROFILE_UNSUPPORTED`), bundled `git-write`
(`REPOSITORY_GIT_SENDER_UNQUALIFIED`), unadmitted bindings, and Installation limits.
`packages/occ/src/credential-egress-admission.ts:admitProxyPlan` checks
availability before saving an empty protected plan. Kubernetes uses that plan
for runtime-authenticated Dedicated Codex without inference access.
Preparation repeats both Git refusals.
[Protected repository Git](../reference/drivers/selection.md#select-a-protected-sender)
uses a separate worker binding and requires proof of the recipient before release.

Compute passes the protected Proxy wiring to Sandbox. Retained protected
inference uses its admitted Source and API-key login.
`apps/controller/src/drivers/egress-proxy/openshell.ts:openShellEgressConfiguration`
emits `/**` on retained inference routes. The egress Driver compares the
prepared policy against the admitted plan, including that executable matcher.
Managed model Sources follow the [native delivery flow](credential-source-lifecycle.md#3-prepare-credential-delivery).

Authenticated [V1 evidence](../reference/credential-sources/protected-inference.md#loaded-enforcement)
binds both policies to the Sandbox, instance, policy version, configuration and
environment revisions, and capabilities. The gateway compares unknown fields.
Installation and revalidation accept only the exact name-only rule exception.
Missing, legacy, widened or changed evidence refuses. The local comparison
fingerprint covers both policies and hashes.

Compute sets `OPENCLAW_EGRESS_ENROLLMENT_REVISION_ID` from protected Harness admission.
The helper matches the manifest before opening the authenticated listener.
The provider receives only the verifier; Compute withholds the private status
revision, port, container name and Pod UID.

Before probing the model, Compute verifies the committed installation. The Sandbox Driver checks
the service and challenge. Compute signs the nonce and installation. The Git Worker rechecks
ownership and installation before POST. Failed signing permits retry. Lost acknowledgments
block release. Withdrawal committed after the final ownership read can cross the POST.
The listener closes before Codex starts. Restart invalidates release. Startup times out after 180 seconds.
Reconciliation can repeat readiness checks without resolving material or retrying
business requests. Active revisions require queued work; default Kubernetes has
no periodic maintenance for [Harness-only restarts](../reference/credential-sources/protected-inference.md#installation-configuration).

During held Git enrollment, `openshell-git-runtime.ts:observeHeldPreview` logs
[curl and response failures](../reference/repository-credentials/protected-openshell-git.md#worker-log).
An unconfirmed one-shot probe blocks the route with `bootstrap_failed` before credential delivery or release.

`openshell-git-installation.ts:observeOpenShellGitInstallation` completes a model
OBSERVE per active environment for observed Git routes, including rotations.
`ObservedHookPreview.completedModelReceipt` caches completion per environment revision.
Stale or incomplete model receipts keep the route pending without changing the
original launch witness or startup acknowledgment.

### 2. Capture identity, operation and first authority decision

Each TLS `HttpInstallationExchange.Exchange` authenticates a bearer, then challenges
its supervisor with 32 random bytes. Up to 1,024 openings, 256 per Sandbox, wait
for acceptance, closure or a 30-second deadline. The owner rechecks the bearer,
gateway-signed `exchange_key` and supervisor Ed25519 signature over
`openshell-exchange-v1`, zero byte, challenge and binary opening. Request JSON
cannot supply a key; bearer-only calls refuse. The
[online authorization handler](https://github.com/openclaw/openclaw-enterprise/blob/0799a22b596b49dda05ec8fbd99237fff49a997f/apps/controller/src/drivers/sandbox/openshell-middleware/openshell-online-authority.ts#L225)
used the same capacity limits.

Before awaiting work, the adapter copies the request and binds a private capability
to the stream. Credential Proxy bounds body size, reserves capacity and copies
headers, body and authenticated peer. Send and response require the same sender,
Sandbox, instance, exchange, installation and optional peer key. Any key change
refuses. Peer expiry must remain valid at resolution, send and response lookup.
Bearers and handles cannot transfer custody. Closure cancels the stream; cancellation
or expiry releases material. Pending policy or receipt work retains its slot. No pipelining.

`packages/occ/src/credential-proxy.ts:resolve` assigns the verified Sandbox's share,
loads its persisted installation and pins eligible providers before classification.
Ambiguity refuses. OCC rechecks pins around provider calls and at material access,
send and response release; changes restored between checks escape detection.
Only one exact route match reserves a UUIDv7 ID before capture or policy I/O.
Creation fixes its 30-second replay horizon; [capacity is bounded](../reference/drivers/credential-proxy.md#request-time-capacity).
Unsupported or ambiguous operations refuse before reservation. The authority audits only a unique refusal with a valid rule.
It records execution and exact request ID before capture or credential access.
Persistence failure refuses as authority-unavailable.

Enrollment must start at the authenticated supervisor hello. The supplier must keep
its private key outside the Agent and pin its actual reply sink before queueing. This path remains
unqualified. Required capability `openshell.supervisor-middleware.installation-exchange.v1`
cannot be substituted by an old executable-restricted grant.

Each check requires a fresh platform transaction; enclosing transactions refuse to
prevent IAM snapshot reuse. It verifies current Namespace/Agent state, admitted revision,
installation, source generation, withdrawal and exact Agent source permission.
`packages/occ/src/credential-source-drivers.ts:credentialNamespace` supplies Compute's runtime placement to the Driver; IAM and audit
retain logical Namespace identity. The Driver requeries policy-status evidence against
the stored fence. Replacement, missing evidence or changed configuration refuses even
if the saved installation was valid. Denials record phase and internal request attribution
without material.

### 3. Resolve versioned material and authorize its sole send

For a credential-bearing static request, the Secret Driver verifies ownership and
reads the authoritative UID and resource version. Resolution and dispatch share
one `{ signal, deadlineAt }` lifetime. Child scopes inherit cancellation and the
earliest deadline. A credential-free metadata read skips the material lookup and
records an empty injection digest.

Same-stream authorization echoes the original deadline, evidence and injection digest.
The registry reserves the handle; `packages/occ/src/egress-send-receipts.ts:EgressSendReceipts.begin`
commits possible dispatch before permission. The key includes authenticated sender Ref,
instance, stable request/use ID and attempt ID; the binding includes exact store-qualified
material and original deadline. Existing attempts, failed writes or unknown commits
refuse permission, even after authority restart.

The sender and OCC bind the same Sandbox, instance, configuration, peer key, policy hash,
authority scope and plan to the exchange. The Git recipient has its own delivery evidence.

After reservation, OCC’s `authorizeSend` port verifies the current runtime before opening
the send transaction. The selected `IAMDriver.authorize` method makes the fresh decision for
the exact service principal, `operate` action and Credential Source. For native IAM, the
Namespace lock orders that decision and receipt commit against supported Namespace binding
changes. An external IAM decision occurs before the transaction and cannot share that ordering.
OCC rechecks the selected route, installation, material and rejection fence, then mints the
permit and calls `EgressSendReceipts.authorizeIn` in the same transaction. The receipt binds
the execution, installation fence, exchange, response custody, request and injection digests,
authorization time and send-start deadline. The deadline is at most one second away and cannot
outlive the request, material or identity.

Before returning permission, the registry rechecks cancellation, ownership and the persisted
deadline. A lost acknowledgment, handle or deadline yields no permit. Restart cannot
reauthorize the attempt. Revocation may race an authorized send; an origin write with a
lost reply remains a possible effect and must not be retried.

### 4. Protect response and finish

`packages/occ/src/credential-proxy.ts:protectResponse` binds the complete response to its peer,
request and exchange, removes unlisted headers and withholds bytes until approval. The request
deadline bounds the first byte. On progress, `renewResponse` checks policy at most once every
15 seconds, including during outages. Unavailability preserves the deadline; denial cuts the
stream. Recovery can renew before expiry. A shorter authenticated peer lifetime caps leases
and held responses despite later progress.
Limits: five minutes idle, fifteen minutes total, 4 MiB and 16,384 events.

`openai-responses.ts:isResponsesEvent` validates Responses envelopes, including
response-only null local-tool metadata and the optional effective image policy.
Invalid or unknown fields withhold all bytes. Protection scans SDK snapshots,
joined assistant text and completed/streamed Codex Plans; ambiguous order or indexes
refuse. A reasoning summary part opens only at the next index; an unopened or
skipped summary delta withholds the response. Reasoning text has no part event:
its next content index opens on the first delta, not a completion; a gap still withholds it.
Each index is scanned alone, so material split across one part is withheld when
another part's delta arrives between the halves.
Function arguments parse once as bounded JSON. The
[supported profile](../reference/credential-sources/protected-inference.md#static-source-and-response-policy)
preserves safe bytes. The origin already received the credential.

Only this exchange can claim the response. `EgressSendReceipts.observe` atomically records
the decision and any exact rejection fence without bodies, headers, credentials or handles.
Failure withholds bytes; success still requires checking cancellation and deadline.

Structured OpenAI `invalid_api_key` can establish credential rejection. A bare
`401` is insufficient. The rejection applies to the exact observed version.

Erase material after response handling or at deadline. Only a refusal before
permission can settle as undispatched. After possible permission, inspect the
exact attempt without retrying; returning bytes does not prove delivery.

<a id="5-configure-the-regular-harness-caller"></a>
<a id="5-run-a-retained-protected-inference-caller"></a>

### 5. Historical inference caller

In the retired profile, `apps/controller/src/drivers/compute/plugin-runtime.ts:codexToml`
selected HTTP Responses with local tools. It disabled provider tools,
WebSockets and retries. Startup probes also disabled retries.

`apps/controller/src/drivers/egress-proxy/openai-provider.ts:createOpenAiStaticProvider`
applies the [request policy](../reference/credential-sources/protected-inference.md#static-source-and-response-policy)
through `openai-responses.ts:responsesRequestFailure` before Secret resolution. The
grant selects model and destination. Resumed reasoning input can carry
`content: null`.

### 6. Reduce the live credential policy

OCC commits withdrawal before provider action. Under the Agent lock,
`packages/occ/src/credential-policy-reduction.ts:reduceCredentialPolicy` records the
source or repository compare-and-reduce request in `credential_delivery_reductions`.
Concurrent reductions wait; recovery observes without another capability probe or
mutation. The store separately constrains policy and material reduction receipts.

Only exact-dispatch Git uses reduction v2. Online and observed-hook Git retain v5/v6. Ordinary v3 uses reduction v1 only when the Driver
explicitly declares it; v2 alone does not authorize v1 or multiple static sources.

Policy requires the exact observed operation, stable recipient and retained plan;
the original receipt stays unchanged. Missing identity, stale operations or invalid
configuration/policy evidence keeps withdrawal pending. A confirmed replacement
recipient can require retirement. Remaining grants stay unchanged; the last route leaves deny-all. Settlement and stale
installation cannot restore withdrawn routes. Reference-peer proof does not qualify released
Sandboxes or continued model execution.

### 7. Retain installation custody

`packages/occ/src/state/credential-deliveries.ts:CredentialDeliveries` requires
independent confirmation for registered recipients; snapshots require their reserving
worker, including bootstrap. Neither grants request authority.

`apps/controller/src/drivers/egress-proxy/openshell-git-runtime.ts:reconcile`
cancels definitely unsent writes. Uncertain writes remain blocked.
`release` drops closed routes after Sandbox deletion, preserving refusal.
`prepare` requires a held launch or explicit installation preview and closes
another worker's persisted route before credential access. `verifyExecution`
refuses historical installation-wide renewal. `retireExpiredRepositoryAccess`
settles the original fenced detach.

Earlier senders checked the recipient before issuing Git credentials.
See [historical restart behavior](../reference/repository-credentials/protected-openshell-git.md#route-state-restarts-and-recovery).

Deletion retains custody but stops use.
`apps/controller/src/drivers/egress-proxy/openshell-git-route-store.ts:confirmDetached`
verifies the original fence, recipient, material, policy and request without reapplying.

## Debugging and Verification

On the earlier release, follow the [testing guide](../testing/static-egress.md) to qualify model execution,
response custody and NetworkPolicy; observe origin and caller separately.
`openclaw.egress.authorize` rows describe attempts. Pre-reservation refusals
can reuse `requestId`; correlate actor, source, revision and time.
Responses `classificationRule` maps to
`apps/controller/src/drivers/egress-proxy/openai-responses.ts:responsesRequestFailure`
after route and model eligibility checks. Numbers identify root slots; audit rule 1
hides unknown names. Values are excluded; absent rules identify no slot.
Caller refusals stay generic.

## Related docs

- [Credential Proxy overview](../design/credential-proxy.md)
- [Credential sources and bindings](../reference/credential-sources.md#bind-a-source-to-an-agent)
- [Credential source lifecycle](credential-source-lifecycle.md)
- [Protected static inference](../reference/credential-sources/protected-inference.md)
- [OpenShell Sandbox provisioning](openshell-sandbox-provisioning.md)
- [RFC 0023 proposal](../../specs/rfcs/0023-egress-proxy-credential-lifecycle/index.md)

## Manual Notes

None.

## Changelog

- 2026-12-16 17:48: Identify the snapshot checks that OCC owns. (authoring-run/42d742c8-7ae9-4dbf-92a4-c88e031c4937 - f03d4d65b1f49415461e52a5ddc460e79bc8db10)
- 2026-12-16 04:59: Trace the credential snapshot check before insertion. (authoring-run/3712984b-4a6d-4dcc-982e-2e105e5bca2f - 4afa940e7b4e69dcc613fe4949e6934ae8a049b7)
- 2026-12-16 00:21: Describe current admission without execution modes. (authoring-run/90742a0c-83ff-45c0-bf50-0488906ae75c - 3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9)
- 2026-12-14 13:23: Retain version identity after automatic settings cleanup. (authoring-run/ef12d718-a611-455f-ac60-a0b127205b17 - 16cde93432)

- 2026-12-14 12:50: Keep revision history without decoding protected plans. (authoring-run/8962eef1-7419-4574-a323-f1084dcda107 - 5a0251b9a9)
- 2026-12-14 12:22: Separate current execution admission from the retired protected exchange. (authoring-run/87a4d8e9-0945-4eaa-889e-9e3df9523f2d - 50a8b078fc)
- Removed the remaining legacy protected execution paths. (NOT_IN_SPEC)

- 2026-12-03 16:36: Link the retired exchanges to their implementation before removal. (authoring-run/e811ce1e-6f29-4994-a09e-3de4034d7f62 - 7ec128c324a6908da0f182cba1022a9318cbd559)

- 2026-11-19 10:37: Check admitted provider identity. (authoring-run/8062b878-7f8a-4aa8-a012-826e230839f4 - 6ff25175b)
- 2026-11-19 09:31: Check static source lifecycles. (authoring-run/176872aa-dcf6-4c9b-9f11-31d19a4c5dcf - d3749595bd)
- 2026-11-19 02:07: Fence static material reads. (authoring-run/5de05faa-098d-4671-b34e-4148f7a14d08 - cea7d46c69)

- 2026-11-18 11:53: Require a delta to open a reasoning-text index; consolidate exchange regression coverage. (authoring-run/cd2d6ae9-eb3b-4896-b64b-ae7ecc119b99 - fe38bb0cb)

- 2026-11-12 19:08: Preserve source-free Proxy admission while bypassing it for ordinary Gateway sources. (authoring-run/9928fd4c-05a8-4ce6-b0d6-5322a30b0fe8 - 988124f27)

- 2026-11-12 10:58: Separate Gateway delivery and unprotected admission from Git. (authoring-run/1e8e6ab1-7c1b-4d49-a362-2dc060e32bbb - aea0cb511)

- 2026-11-11 18:22: Shorten the flow without changing its boundaries. (authoring-run/789515e7-d00d-4e5c-bf44-04a1275c340d - 81097025d513c9faac0b0c75c7fda61835369ad6)

- 2026-11-11 11:51: Qualify audit-only diagnostics and model eligibility. (authoring-run/bae8dfee-ecba-461e-ac6d-fe124241f6aa - 6ffb2a4f4b5b4018af06247e6aba5c5061a7066a)

[Protected credential request documentation history](credential-source-egress/history.md) preserves the older dated entries.
