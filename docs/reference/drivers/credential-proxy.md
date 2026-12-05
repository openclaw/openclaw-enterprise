---
kind: reference/driver
---

# Credential Proxy Driver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`implementation`](#property-implementation)
  - [`capability`](#property-capability)
- [Methods](#methods)
  - [`deployProxy`](#method-deployproxy)
  - [`configureDeployment`](#method-configuredeployment)
  - [`getDeploymentStatus`](#method-getdeploymentstatus)
  - [`removeDeployment`](#method-removedeployment)
  - [`notifyCredentialUpdated`](#method-notifycredentialupdated)

## Overview

Use `CredentialProxyDriver` with TokenService for managed Agent credentials.
TokenService owns credential custody and lifecycle. Credential Proxy prepares
credential delivery and enables injection only for bindings and requests admitted
in the Agent revision. `SandboxDriver` enforces network policy and routing;
it does not delegate network authorization to the Proxy.

The native Driver owns the `credential_proxy` capability. The historical protected
exchanges used a separate Driver that is retired.

## Interface

The public [contracts entry point](../../../packages/contracts/src/index.ts)
exports `CredentialProxyDriver`. The [Driver source](../../../packages/contracts/src/drivers/credential-proxy/index.ts)
defines the canonical `CredentialProxyDriver` contract, which extends `Driver`.

### Properties

| Property                                                                           | Requirement | Value and meaning                                    |
| ---------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------- |
| <a id="property-id"></a>`id`, <a id="property-implementation"></a>`implementation` | Required    | Identify the selected Driver and its implementation. |
| <a id="property-capability"></a>`capability`                                       | Required    | `credential_proxy`; native managed delivery.         |

Each staged [request match](../../../packages/contracts/src/deployment-request-match.ts) selects an executable (`binary`) or every Agent process (`subject: "agent"`). OCC and PostgreSQL reject missing or mixed subject kinds and require network coverage for each injection request with the same subject.

Both Drivers must declare [`supportsAgentSubject: true`](../../../packages/contracts/src/deployment-policy.ts) for Agent grants. Sandbox enforces the full network policy and Proxy enforces each binding's request limits. OpenShell requires a `binary` and renders direct routes with `binary: "/**"`, which every process in the Sandbox matches. The [Strands Box preview](strands-box.md#use-a-managed-openai-source) accepts Agent grants for OpenAI Responses and, when opted in, GitHub repository access.

For each binding, `injectionPolicies[].allowedRequests` pairs a request with
`presentation.header`. The model preset, Plugin Driver or Repository integration
chooses that header. OCC saves its lowercase name. The caller, destination,
operation and header must match the same rule. Compare header names without
regard to case. Network grants carry no permission to substitute a credential.

Refuse overlapping rules for the same binding if they name different headers.
Keep each placeholder within its own rules across bindings. Refuse deployment
if the runtime cannot enforce this. The bundled OpenShell and Strands Box
profiles accept only `authorization`. OpenShell checks the Provider profile
and refuses to bind one native Source twice in a Sandbox.

The client formats the value. For example, Git uses Basic and the GitHub CLI
uses a token prefix in the same header. A destination must protect the entire
value, including a decoded Basic username. A header rule alone cannot guarantee
an exact scheme or username.

### Methods

| Method                                                               | Requirement | Caller and behavior                                                                                                                                                                                    |
| -------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <a id="method-deployproxy"></a>`deployProxy`                         | Required    | Compute prepares Proxy resources for the Namespace, revision, network policy, and injection policies; returns any required routing configuration.                                                      |
| <a id="method-configuredeployment"></a>`configureDeployment`         | Required    | The Worker supplies the target reported by Compute, admitted bindings, exact Source resolvers, and injection policies. The Proxy rejects a mismatched target before resolving and returns projections. |
| <a id="method-getdeploymentstatus"></a>`getDeploymentStatus`         | Required    | Compute checks the target's expected configuration, policy, serving copies, and versions without reloading or repairing them.                                                                          |
| <a id="method-removedeployment"></a>`removeDeployment`               | Required    | Compute removes only the named target's bindings or unbound resources left by failed staging.                                                                                                          |
| <a id="method-notifycredentialupdated"></a>`notifyCredentialUpdated` | Optional    | TokenService notifies the Proxy of an update for one Source. With no delivery resource, the Proxy does nothing. Otherwise, it resolves only when transfer is needed and confirms serving copies.       |

OCC currently registers native delivery with Sandbox; independent composition is
planned. OpenShell prepares admitted HTTP and managed MCP projections with a
Provider per projection. See [current support and limits](../credential-sources.md#implementation-status).

### Startup write dispatch

The Worker supplies `dispatchStagedWrite` to Credential Proxy through
`CredentialDeploymentContext`. Compute passes the callback from
`ComputeRevisionContext` to Sandbox activation. Box requires it to create
the initial material Secret or the first release ConfigMap. If the callback
is absent, Box refuses the write.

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

Compute prepares an idle Sandbox and calls `deployProxy`. It reports the actual
target to the Worker, which binds Source resolvers to the admitted credential
bindings and calls `configureDeployment`. Compute receives only the returned
projections and checks `getDeploymentStatus` before the Worker releases the Agent.
For OCC custody, the Proxy resolves the
Source to initialize or update existing delivery copies. For native OpenShell
custody, it attaches the authoritative Provider. TokenService commits a
replacement before notification; a failed delivery retries the committed value
without minting another token. Removal or withdrawal detaches the exact binding;
TokenService retains Source custody until Source deletion.

OpenShell pushes Source updates to revisions deployed before a Sandbox Driver
configuration change when the Driver identity and implementation match. If a new
Sandbox attaches to an existing OpenShell copy with an older Source version,
activation stays pending until the next rotation or repair rewrites that copy.

## Configuration

Select TokenService and the bundled OpenShell Sandbox. Its registration supplies
`credential_proxy` automatically. Startup rejects the old
`drivers.credential_proxy` setting. See [supported selections](selection.md#supported-selections).

## Limits

Supported models, Git, Plugin paths, and custody modes have separate
[implementation limits](../credential-sources.md#implementation-status).
OpenShell's accepted temporary MCP exceptions allow bodyless legacy SSE GET and
unsolicited JSON-RPC response POST to reach substitution without an admitted RPC
or tool match. A successful delivery push or Provider metadata check does not
prove that a running Harness consumed the credential.

## Troubleshooting

| Symptom                             | Check                                                                      | Recovery and expected result                                                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Deployment remains unready          | Inspect the exact target, policy, binding and expected credential version. | Resolve the mismatch and confirm readiness with `getDeploymentStatus`. Desired configuration alone cannot confirm delivery.   |
| Update delivery failed after commit | Check the current committed version.                                       | Retry that version through the [Source API](../credential-sources.md#retry-credential-delivery) and check each Source result. |

## Implementations

The bundled OpenShell Sandbox supplies native managed delivery. Its
[Sandbox reference](openshell-sandbox.md) and the [Source lifecycle flow](../../flows/credential-source-lifecycle.md)
state the current scope and evidence limits.

## Related

- [Historical protected egress](#historical-protected-egress)
- [Credential design](../../design/credential-proxy.md)
- [Credential Sources](../credential-sources.md)
- [Sandbox Driver](sandbox.md)
