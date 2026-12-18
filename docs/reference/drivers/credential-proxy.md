---
kind: reference/driver
---

# Credential Proxy Driver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`implementation`](#property-implementation)
  - [`capability`](#property-capability)
  - [`requiresRuntimeRetirementForWithdrawal`](#property-requires-runtime-retirement-for-withdrawal)
  - [`requiresRuntimeRetirementForStaticUpdate`](#property-requires-runtime-retirement-for-static-update)
- [Methods](#methods)
  - [`deployProxy`](#method-deployproxy)
  - [`configureDeployment`](#method-configuredeployment)
  - [`getDeploymentStatus`](#method-getdeploymentstatus)
  - [`removeDeployment`](#method-removedeployment)
  - [`retireSource`](#method-retiresource)
  - [`notifyCredentialUpdated`](#method-notifycredentialupdated)

## Overview

Use `CredentialProxyDriver` with TokenService for managed Agent credentials.
TokenService owns credential custody and lifecycle. Credential Proxy prepares
credential delivery and enables injection only for bindings and requests admitted
in the Agent revision. `SandboxDriver` enforces network policy and routing;
it does not delegate network authorization to the Proxy.

See [Credential Proxy architecture](../../design/credential-proxy-architecture.md)
for the policy decisions and [Driver development](../../contributing/credential-proxy-driver.md)
to trace a change from admission to enforcement.

## Interface

The public [contracts entry point](../../../packages/contracts/src/index.ts)
exports `CredentialProxyDriver`. The [Driver source](../../../packages/contracts/src/drivers/credential-proxy/index.ts)
defines the canonical `CredentialProxyDriver` contract, which extends `Driver`.

### Properties

| Property                                                                                                      | Requirement | Value and meaning                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="property-id"></a>`id`, <a id="property-implementation"></a>`implementation`                            | Required    | Identify the selected Driver and its implementation.                                                                                                                                                                                                                                |
| <a id="property-capability"></a>`capability`                                                                  | Required    | `credential_proxy`; native managed delivery.                                                                                                                                                                                                                                        |
| <a id="property-requires-runtime-retirement-for-withdrawal"></a>`requiresRuntimeRetirementForWithdrawal`      | Optional    | Set `true` when staged bindings drop only at runtime stop. Withdrawals wait for retirement, maintenance reads `observeCredentialDeployment` behind a pending non-model withdrawal, and terminal credential failures retire the Pod.                                                 |
| <a id="property-requires-runtime-retirement-for-static-update"></a>`requiresRuntimeRetirementForStaticUpdate` | Optional    | Set `true` when static credentials are immutable for a running execution. Operator retries with `sources: "all"` skip static Sources (explicit static IDs still report `delivery_failed`), and TokenService skips post-commit static push notifications after verifying retirement. |

Each staged [request match](../../../packages/contracts/src/deployment-request-match.ts)
requires `binary`. Use `/**` for every process in the Sandbox. A request to
inject a credential needs an independent network grant for that selector
and request. OCC and PostgreSQL reject missing selectors and network `subject`
fields.

OCC checks the [complete policy](../../../packages/contracts/src/deployment-policy.ts)
with the Sandbox's `supportsNetworkPolicy` and each binding with the Proxy's
`supportsBindingRequest`. A Proxy that cannot distinguish executables
(`distinguishesExecutable: false`), such as [Box](strands-box.md#use-a-managed-openai-source),
must refuse an executable-specific binding.

For each binding, `bindings[].injectionPolicy.allowedRequests` pairs a request with
`presentation.header`. The model preset, Plugin Driver or Repository integration
chooses that header. OCC saves its lowercase name. The caller, destination,
operation and header must match the same rule. Compare header names without
regard to case. Network grants carry no permission to substitute a credential.

Refuse overlapping rules for the same binding if they name different headers.
Substitute a credential only when the request matches its own binding. A
different binding cannot authorize substitution. Refuse deployment if the
runtime cannot enforce this distinction. Strands Box accepts only `authorization`.
OpenShell uses `x-api-key` for the [Anthropic preset](../credential-sources/managed-static.md#anthropic-api-key)
and `authorization` for other bindings. It checks the Provider profile and
refuses to bind one native Source twice in a Sandbox.

The client formats the value. For example, Git uses Basic and the GitHub CLI
uses a token prefix in the same header. A destination must protect the entire
value, including a decoded Basic username. A header rule alone cannot guarantee
an exact scheme or username.

### Methods

| Method                                                               | Requirement | Caller and behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <a id="method-deployproxy"></a>`deployProxy`                         | Required    | Compute passes the Namespace and revision before Sandbox creation. The Proxy reads the admitted policies and returns any required routing.                                                                                                                                                                                                                                                                                                                                                                                                       |
| <a id="method-configuredeployment"></a>`configureDeployment`         | Required    | The Worker supplies the target, active binding IDs and a Source resolver for each ID. The Proxy reads the rules from the revision and returns projections.                                                                                                                                                                                                                                                                                                                                                                                       |
| <a id="method-getdeploymentstatus"></a>`getDeploymentStatus`         | Required    | Compute checks the target's expected configuration, policy, serving copies, and versions without reloading or repairing them.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| <a id="method-removedeployment"></a>`removeDeployment`               | Required    | Compute removes only the named target's bindings or unbound resources left by failed staging.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| <a id="method-retiresource"></a>`retireSource`                       | Required    | After detachment, the recorded Proxy must remove delivery copies or confirm their absence at the Namespace placement verified by Compute. A replacement cannot confirm cleanup. Failure leaves cleanup pending. Only TokenService deletes the authoritative Source.                                                                                                                                                                                                                                                                              |
| <a id="method-notifycredentialupdated"></a>`notifyCredentialUpdated` | Optional    | TokenService or an Agent retry notifies the Proxy of an update for one Source. Omitted `recipient` targets every serving copy; provided `recipient` (`{ agentId, revisionId }`) narrows per-revision copy proxies to that exact revision while OCC-custody shared-Provider proxies still authorize every attached Sandbox and native OpenShell custody checks the authoritative Provider read-only. With no matching delivery resource, the Proxy does nothing. Otherwise, it resolves only when transfer is needed and confirms serving copies. |

OpenShell prepares admitted HTTP and managed MCP projections with one Provider
per projection. See [current support and limits](../credential-sources.md#implementation-status).

### Startup write dispatch

The Worker supplies `dispatchStagedWrite` to Credential Proxy through
`CredentialDeploymentContext`. Compute passes the callback from
`ComputeRevisionContext` to Sandbox activation. Box requires it to create
the initial material Secret or the first release ConfigMap. If the callback
is absent, Box refuses the write.

During staged deployment, OpenShell uses the Worker callback after Gateway
authentication to start each conditional Provider attachment and the Harness
activation RPC. A refusal prevents that request. A Provider copy can already
exist. The check cannot recall an RPC or prevent a same-name Sandbox
replacement at the Gateway.

#### Box startup writes

The Worker waits for the enclosing handoff transaction to commit before either
checkpoint. Credential configuration also waits for its configuration transaction.
A rollback prevents the write.

1. Before Kubernetes SDK discovery or authentication, call `dispatchStagedWrite`
   with a no-op and wait for the Worker transaction to commit. If it fails,
   do not start the SDK request.
2. After authentication, call it again. The Worker locks and rechecks authority
   for the claim, Namespace, Agent, revision and prepared Sources. Start the POST
   synchronously inside the supplied function and return its promise. Deferring
   the send would release the locks before the write starts. The Worker waits
   for the response after leaving the transaction.

Propagate authority and transaction failures. If the SDK loses a reply, read
and verify the exact owned object before adopting it. Adoption does not send
a new CREATE. The callback cannot cancel a POST that has already started.

<a id="legacy-protected-egress"></a>
<a id="delivery-profiles"></a>
<a id="registration-and-execution-release"></a>
<a id="request-time-exchange"></a>
<a id="installed-material"></a>
<a id="cancellation-retries-and-uncertainty"></a>
<a id="request-time-capacity"></a>

### Historical protected egress

The `LegacyEgressProxyDriver` contract and its protected exchanges were removed.
See the [former Driver contract](https://github.com/openclaw/openclaw-enterprise/blob/691409b2130052b4403d396dd91c7f20b468cd47/docs/reference/drivers/credential-proxy.md#legacy-protected-egress)
for their behavior before removal.

## IAM

OCC authorizes the deployer and Agent's exact Source access before admission and
checks again before release. Each resolver supplied to `configureDeployment` is
authorized for its binding's Source only. Keep credentials out of public status,
logs, and receipts. Resolving a value for delivery does not authorize an upstream
request.

## Lifecycle

```mermaid
sequenceDiagram
    participant W as Worker
    participant C as Compute
    participant P as Credential Proxy
    W->>C: Prepare the admitted Agent revision
    C->>P: deployProxy
    C->>W: Report the actual target
    W->>P: configureDeployment with Source resolvers
    P-->>W: Credential projections
    W-->>C: Credential projections
    C->>P: getDeploymentStatus
    P-->>C: Bindings and injection policy are ready
    C-->>W: Preparation succeeded
    W->>C: Activate after authorization recheck
```

Before Sandbox creation, an integrated Proxy can return `{}`. A separate Proxy
can return `proxyRouting` with its endpoint, required destinations and optional
public trust bundle. Routing grants no network access. Kubernetes Compute
rejects separate routing.

Compute reports the idle Sandbox and configuration ID to the Worker. Before
resolving credentials, the Proxy verifies the target and rejects unknown or
duplicate binding IDs. OpenShell can omit withdrawn bindings. Box requires the
complete set. The Worker checks the returned binding IDs, environment names
and placeholders and adds trusted account metadata. Compute checks
`getDeploymentStatus` before the Worker releases the Agent.

For OCC custody, the Proxy resolves the Source to create or update delivery
copies. For native OpenShell custody, it attaches the authoritative Provider.
TokenService saves a replacement before it notifies the Proxy. Retrying
delivery uses the current stored credential without requesting another rotation.

Update notifications support three custody and topology modes:

- **Per-revision copy proxies** (Strands Box, where each revision Pod owns an
  isolated `-refresh` Secret): omitted `recipient` updates every serving Box
  independently; provided `recipient` (`{ agentId, revisionId }`) from
  `POST /namespaces/:namespaceId/agents/:agentId/credentials/push` scopes
  delivery and recipient authorization to that exact revision without touching
  sibling Boxes sharing the Source. Because static credentials are immutable in
  Box (`requiresRuntimeRetirementForStaticUpdate: true`), `sources: "all"`
  retries only rotating bindings, while explicit static Source IDs still report
  `delivery_failed`.
- **Shared-Provider proxies under OCC custody** (`OpenShellCredentialProxyDriver`
  with `nativeSourceOwner === false`): a single shared Provider serves every
  attached Sandbox, so even when `recipient` is provided, the Proxy still
  authorizes every Sandbox with active configuration attached to that Provider
  before mutating it.
- **Native OpenShell custody** (`nativeSourceOwner === true`): the Proxy reads
  the authoritative native Provider (and checks `resourceVersion` when `version`
  is supplied) without mutating Provider copies or running OCC's recipient loop.

For [withdrawal](../credential-sources/withdrawal.md), OpenShell can detach a
binding in place. Stock Strands Box requires retirement to remove a running
Agent's copies. TokenService retains custody until Source deletion.

OpenShell pushes Source updates to revisions deployed before a Sandbox Driver
configuration change when the Driver identity and implementation match. If a new
Sandbox attaches to an existing OpenShell copy with an older Source version,
activation stays pending until the next rotation or repair rewrites that copy.

## Configuration

[OpenShell TokenService](../credential-sources/openshell.md) can store credentials
without a Sandbox or Proxy.

For native delivery, select TokenService and a compatible Sandbox. Set
`id` and `implementation` in [`drivers.credential_proxy`](selection.md#select-a-credential-proxy).
OpenShell can use one registration or two. Both configurations share the
same Sandbox and Gateway.

## Limits

Before you grant access, check [Source support](../credential-sources.md#implementation-status)
and the native checks of the selected Sandbox and Proxy. OCC checks the
approved binding, destination, operation and header. It does not require
all Proxies to enforce HTTPS or reject every stale or misplaced placeholder.

- [OpenShell 0.1.11](openshell-sandbox.md#configuration) can substitute a
  credential on a matching plaintext HTTP request, including on port 443
  or a custom model port. Any process with access to that route can send
  such a request. If you require encryption, prevent plaintext requests
  from reaching the route or avoid this configuration.
  See [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138).
- [Stock Strands Box 0.3.3](strands-box.md#use-a-managed-openai-source)
  requires HTTPS for credential substitution on a bound route. On other
  allowed requests, [Box can forward an opaque placeholder unchanged](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/docs/design/egress.md#L332-L354).
  The recipient can see the placeholder. Box supplies no key on that route.

OpenShell also permits a bodyless legacy SSE GET and an unsolicited JSON-RPC
response POST to reach substitution without an admitted MCP method or tool
match. A successful delivery push or Provider metadata check cannot establish
that a running Harness consumed the credential.

## Troubleshooting

| Symptom                                   | Check                                                                                  | Recovery and expected result                                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment stays unready                  | Compare the target, policy, bindings and credential versions with the expected values. | Correct the mismatch. Confirm readiness with `getDeploymentStatus`.                                                                      |
| Delivery failed after OCC saved an update | Check each Source result and the Agent’s access.                                       | Fix the cause and [retry delivery to the Agent](../credential-sources.md#retry-credential-delivery). Expect `succeeded` for each Source. |

A delivery retry uses the current stored credential. On shared-Provider proxies
(such as OpenShell), retrying one Agent can affect sibling Agents attached to
that Provider; on per-revision copy proxies (such as Strands Box), the retry is
scoped to the target Agent's active revision. Check each result even when the
API returns HTTP 200.

## Implementations

- [OpenShell](openshell-sandbox.md) attaches Providers for admitted HTTP and
  managed MCP requests. See the [Source lifecycle](../../flows/credential-source-lifecycle.md).
- [Stock Strands Box](strands-box.md#use-a-managed-openai-source) uses OCC
  TokenService and whole-Agent grants. See [launcher startup and renewal](../../flows/strands-box-companion.md#managed-source-startup).

## Related

- [Historical protected egress](#historical-protected-egress)
- [Credential design](../../design/credential-proxy.md)
- [Credential Sources](../credential-sources.md)
- [Sandbox Driver](sandbox.md)
