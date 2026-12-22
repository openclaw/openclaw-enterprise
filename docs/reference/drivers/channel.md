---
kind: reference/driver
---

# ChannelDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`implementation`](#property-implementation)
  - [`capability`](#property-capability)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
- [Methods](#methods)
  - [`enableRouting`](#method-enable-routing)
  - [`directoryContextSchema`](#method-directory-context-schema)
  - [`lookupDirectory`](#method-lookup-directory)
  - [`publicCallbackPath`](#method-public-callback-path)
  - [`validateCredentials`](#method-validate-credentials)

## Overview

OpenClaw Control Plane (OCC) uses a Channel Driver to look up people and channels
and to check credentials before provisioning or deployment. Each Driver serves
one provider. It declares the network destinations that the Agent needs.
Compute grants and revokes access. The Gateway sends and receives messages.

[Installation selection](#installation-selection) determines which providers
are available. OCC owns authorization, credential access, and changes to the
Agent or Configuration.

## Interface

[`ChannelDriver`](../../../packages/contracts/src/drivers/channel/index.ts)
extends [`Driver`](../../../packages/contracts/src/drivers/index.ts).
Composition binds a provider ID to a Driver in `ChannelProviderDriver`.

### Properties

| Property                                                                 | Requirement | Value and meaning                                                                                              |
| ------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------- |
| <a id="property-id"></a>`id`                                             | Required    | Identifies the installed Driver.                                                                               |
| <a id="property-implementation"></a>`implementation`                     | Required    | Identifies the implementation that OCC checks at deployment.                                                   |
| <a id="property-capability"></a>`capability`                             | Required    | Must be `"channel"`.                                                                                           |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`     | Optional    | Adds workload operations. If absent, the Driver supplies no workload hooks.                                    |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks` | Optional    | Adds [Namespace setup and cleanup](namespace-lifecycle.md). If absent, the Driver supplies no Namespace hooks. |

### Methods

| Method                                                                            | Requirement | Caller and behavior                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-enable-routing"></a>`enableRouting()`                               | Required    | [Compute routing](../../../apps/controller/src/drivers/channel/routing.ts) reads a deterministic list of TCP destination rules. The method reads no credentials and changes no infrastructure. An empty list adds no destinations. An exception or invalid rule blocks activation. |
| <a id="method-directory-context-schema"></a>`directoryContextSchema()`            | Required    | The [Driver registry](../../../packages/occ/src/driver-registry.ts) requires a closed JSON Schema object for lookup fields. Registration fails if the schema is open or unsupported.                                                                                               |
| <a id="method-lookup-directory"></a>`lookupDirectory(input, signal?)`             | Required    | [OCC discovery](../../../packages/occ/src/setup-discovery.ts) passes the token, lookup fields, and an optional cancellation signal. The Driver authenticates to the provider and returns a page of matches or a lookup error.                                                      |
| <a id="method-public-callback-path"></a>`publicCallbackPath(configuration)`       | Optional    | Declares one authenticated POST handler on the main Gateway port. See [Public callbacks](#public-callbacks).                                                                                                                                                                       |
| <a id="method-validate-credentials"></a>`validateCredentials(values, withSecret)` | Optional    | [OCC admission](../../../packages/occ/src/deployment-channels.ts) calls each installed validator before the write transaction. A failure blocks the request. If the method is absent, OCC skips that provider check. Binding and permission checks still apply.                    |

### Public callbacks

Implement `publicCallbackPath(configuration)` only for a transport that
requires an inbound POST. Read the supplied configuration and return the
fixed handler path, such as `/api/messages`. The Driver must give the same
answer for the same input. Do not change the configuration, read credentials
or make network calls. If an override, account or plugin setting could change
the handler or its authentication, throw `ConfigurationHarnessError`. Name the
setting and omit secret values. Omit the method for outbound-only transports.

Kubernetes Compute checks the declarations when a user saves a Configuration
and when Compute admits and prepares a deployment. All Drivers inspect the
same document. Compute rejects duplicate paths, file includes, runtime debug
overrides and overlapping native hooks. For example, a native hook at
`/api` can intercept `/api/messages` before the plugin receives the request.
Deployment requires a Dedicated Agent, managed mode, channel egress and a
[public callback domain](../gateway-routing.md#public-domains).

The Driver must guarantee exclusive dispatch in the supported runtime.
Its handler must authenticate the signed request for the configured application
and enforce tenant, sender and conversation permissions before starting work.
The current transport preserves the request body, query and Authorization
header and rewrites the path. Do not declare a provider whose signature or
challenge protocol is incompatible. Verify both authorized delivery and
refusal with that provider before enabling it.

### Callback ingress

A `channels` domain reserves one hostname. Only an enabled
[Channel Driver that declares a callback](#public-callbacks)
gets a rule. After activation checks, Compute publishes one HTTPRoute per
Agent on the shared public listener. Each rule matches an exact POST to
`/namespaces/<namespace-id>/agents/<agent-id>/channels/<provider>`. Compute
uses the installed provider ID and replaces the full path with the handler
path. All rules use the main Gateway port on the same revision-specific
Service as private chat. An old route cannot select a replacement revision.

Before Compute keeps or publishes a route, it checks the Service selector and
port. It reads the immutable Gateway snapshot and verifies that the Drivers
return the same paths as they did for the saved revision. A failed candidate
leaves the serving revision in place until replacement starts. During
withdrawal, Compute deletes the route before it removes the service key
exception.

The route exempts these requests from the OCC service key. Envoy removes
cookies, the API key, delegated identity, scopes and untrusted forwarding
headers. The provider handler must authorize each request. Managed mode
blocks native edits. Callback Gateways start from the read-only revision
snapshot even when the native admin UI is enabled.

**Check the raw request at every trusted ingress.** Envoy can normalize
paths before exact matching. Reject upgrades, encoded paths, repeated
slashes and dot segments before any proxy normalizes them. For example,
apply these NGINX rules on the callback host only, in addition to the
[TLS, authority and request limits](../gateway-routing.md#public-domains). Preserve the query and body.

```nginx
if ($request_method != POST) { return 404; }
if ($http_upgrade != "") { return 404; }
if ($request_uri !~ "^/namespaces/[A-Za-z0-9_-]+/agents/[A-Za-z0-9_-]+/channels/[a-z0-9_-]+([?].*)?$") { return 404; }
```

Test an unsigned POST and a signed request for the wrong application.
Both must fail without Agent work. Verify a permitted request. Alternate
paths, upgrades and other methods must fail at ingress.

Before removing a Driver or public access, block the affected traffic at
ingress. Disable the provider and deploy, or stop the Agent. Check that
the route and policy disappear before removing the Driver. If only the
domain changes, reconcile affected revisions and verify the old hostname
no longer works before admitting traffic. Helm cannot delete tenant routes.

### Directory lookup

Supply a `sourceId` and a `kind` of `users` or `channels`. The API defaults
`provider` to `slack` for existing clients. Use `query` and `cursor` to search,
or pass 1 to 20 distinct `ids` without either field to resolve saved IDs.

OCC treats omitted `context` as `{}`. It checks up to eight nonsecret strings
of at most 200 characters each against the provider schema before it reads the
token. A Driver with no fields declares a closed empty object. After resolution,
the Driver can reject input such as a cursor from a different search with
`invalid_request` and field details.

Results include the workspace ID, an optional workspace name, candidates,
`complete`, and an optional `nextCursor`. Save the selected IDs in a separate
edit. Names can change.

### Credential checks

Each validator reads its own section of the native Configuration and skips
absent or disabled settings. It calls `withSecret(binding, path, validate)` for
each credential. OCC authorizes the binding and supplies the value to the
callback. The path identifies the field if validation fails.

## IAM

OCC [authorizes the authenticated caller](../authorization.md) for each request.
For lookup, OCC requires Agent creation permission or update permission on the
exact Agent or Configuration. For admission, it checks the caller's permission
to create or deploy the Agent. Both operations require `operate` on the exact
Credential Source in the same Namespace.

Lookup and validation require a ready static Source and Kubernetes Compute.
Use OCC TokenService or configure [OpenShell operator access](kubernetes-compute/gateway-credentials.md#openshell-operator-access).
Deploy these bindings to a Dedicated Agent. For an
[authenticated upstream proxy](../agents/network-proxy.md), select its Source
separately on the Agent.

OCC checks permissions before reading the Source. Before contacting the
provider, OCC rechecks permissions, Source ownership, readiness, and delivery
eligibility. A failed check stops the request.

The Driver receives the value in process. OCC excludes it from API responses,
audit events, and Console scripts. Provider permissions do not grant OCC access.

## Lifecycle

At startup, composition creates a Driver for each selected provider. The
channel interface has no shutdown method. A caller can retry a read-only
lookup independently of deployment.

For deployment, OCC checks the selected Configuration generation and exact
Source binding before resolution and again before the provider call.

```mermaid
sequenceDiagram
    participant C as Client
    participant O as OCC
    participant D as Channel Driver
    participant P as Provider
    participant K as Kubernetes Compute
    alt Directory lookup
        C->>O: Select edit target, Source, and search
        O->>O: Authorize, check context, resolve token, recheck access
        O->>D: Look up users or channels
        D->>P: Read directory
        D->>O: Return matches or error
        O->>C: Return page or safe error
    else Deploy Agent
        C->>O: Request deployment
        O->>D: Run installed validators with credential reader
        opt Provider requires a remote check
            D->>P: Check credential
        end
        D->>O: Return validation result
        alt Check fails or selection changes
            O->>C: Reject deployment
        else Checks pass
            O->>O: Record Agent revision and queue work
            O->>C: Accept deployment
            K->>D: Read destinations for each enabled provider
            K->>K: Enforce rules or fail activation
        end
    end
```

Admission checks the Configuration and Driver identities again before it
records the revision. It does not pin credential versions. On each attempt,
the worker uses the saved revision and current routing declarations. It stores
no separate rule snapshot and does not repeat API credential validation.
Compute removes grants when the workload no longer needs them.

## Configuration

### Installation selection

Set [Driver selections](selection.md) in the Installation configuration.
[Startup](../../../apps/controller/src/composition/installation-config.ts)
applies the list to directory lookup and admission.

| Setting           | Type  | Requirement | Value, default, and constraints                                                                                                 |
| ----------------- | ----- | ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `drivers.channel` | Array | Optional    | Omit to install all bundled Channel Drivers with defaults. An explicit list selects only its entries. Use `[]` to install none. |

Each list entry has two fields.

| Setting         | Type   | Requirement | Value, default, and constraints                                                                   |
| --------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------- |
| `id`            | String | Required    | Unique bundled Driver ID. Startup rejects unknown or repeated IDs.                                |
| `configuration` | Object | Required    | Must match the implementation's closed schema. Startup rejects unknown fields and invalid values. |

Each enabled provider must resolve to exactly one installed Driver. The API
rejects provisioning and deployment on every Compute if the Driver is missing.
Kubernetes Compute also rejects the Configuration at save.
The bundled [Slack Driver](slack-channel.md#agent-accounts) uses Socket Mode
and declares no callback. Outbound destination rules grant no public access.

## Limits

- [Destination rules](../../../packages/contracts/src/network-destination.ts)
  accept DNS names, canonical IPv4 or IPv6 addresses, and canonical CIDRs.
  Each rule lists distinct integer TCP ports from 1 through 65535. DNS names
  normalize to lowercase ASCII. Use `exact` for the named host and `subdomains`
  for descendants. Wildcards, URLs, paths, and embedded ports are invalid.
  IP literals need an explicit IP or CIDR match.
  [Installation address restrictions](kubernetes-compute/channel-egress.md) still apply.
- `complete` describes pagination. The credential can hide resources, and a
  replacement credential can select a different workspace. Validation and
  lookup cannot establish runtime connectivity or permission to post.

## Troubleshooting

| Symptom                                  | Check                                                                                                           | Recovery and expected result                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Lookup returns `501 NOT_IMPLEMENTED`.    | Check the provider ID and installed list.                                                                       | Select the intended provider or install its Driver and restart. OCC can dispatch the lookup.         |
| Lookup returns `400 INVALID_REQUEST`.    | Check the field path. A missing or malformed field can name `/context/team`. An unknown key reports `/context`. | Match the schema or restart the search without a stale cursor. The next request passes input checks. |
| OCC denies access or refuses the Source. | Check target permissions, Source `operate`, readiness, and owner.                                               | Correct the grant or select a qualified Source. OCC can resolve the token.                           |
| A name is missing or ambiguous.          | Check workspace, visibility, and `nextCursor`.                                                                  | Fetch remaining pages or enter a known ID. An inaccessible ID can remain without a label.            |
| Deployment fails after a change.         | Check the selected Configuration, bindings, and Driver identities.                                              | Submit the current selection again so OCC checks it before it records a revision.                    |

## Implementations

- [Slack Channel Driver](slack-channel.md) is the bundled implementation. It
  checks Slack accounts and uses a bot token for directory reads.
- [Teams Channel Driver](teams-channel.md) checks the app password and reads a
  selected Team's standard channels and member roster.

Both bundled Drivers send provider requests through one shared transport. In
production it uses only the
[managed OCC listener](kubernetes-compute/channel-egress.md). If that listener
is absent, credential validation returns `409` before provider I/O, and lookup
returns `CHANNEL_DIRECTORY_UNAVAILABLE`. Each request has its own eight-second
timeout, which the caller's cancellation can end sooner. The transport refuses
redirects, so a credential never reaches a redirect target. It returns
`rate_limited` for HTTP `429`, cancels the body of other non-success responses,
and reads at most 8,000,000 bytes of a response body before it parses the JSON.
A larger or malformed body returns `invalid_response`.

## Related

- [Credential Sources](../credential-sources.md)
- [Secret Driver contract](secret.md)
- [Channel directory lookup flow](../../flows/agent-channel-directory.md)
- [Channel egress flow](../../flows/channel-egress.md)
