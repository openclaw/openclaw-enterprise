# Agent access tokens

An Agent can authenticate to the OpenClaw Control Plane (OCC) as its own
ServicePrincipal. This experimental feature is off by default. It allows
one operation, `GET /namespaces/{namespaceId}/agents/{agentId}`. The IDs
must match the calling Agent. The response is the usual Agent resource,
including `data.activeRevisionId`.

Grant the Agent's `servicePrincipalId` a Role with `read` on that Agent.
Enrollment grants no permissions. OCC checks current grants and Restrictions
on each read and attributes allowed and denied operations to the authenticated
Agent. Agent principals cannot use service API keys.

## What the runtime must provide

The selected [Sandbox](../drivers/sandbox.md) or [Compute](../drivers/compute.md)
Driver implements [`workloadIdentity.verifyExecution`](../../../packages/contracts/src/drivers/workload-identity.ts).
It checks the admitted revision against trusted runtime records. It returns
the immutable instance ID, the workload's SPIFFE ID and a new UUIDv4 for
each assignment. The runtime makes that UUID available to the token requester.
The worker enrolls active revisions only. A Backend can supply a provider
client but cannot enroll itself.

| Path     | Who requests the token    | Who sends the API request |
| -------- | ------------------------- | ------------------------- |
| Direct   | Workload                  | Workload                  |
| Proxied  | Assigned Credential Proxy | Same proxy                |
| Brokered | Assigned broker           | Assigned Credential Proxy |

Proxy assignments also identify the runtime provider allowed to retire them.
The proxy must authenticate the workload, select its assignment, enforce the
HTTP rules and add the token only to the permitted OCC request. Never select
a token from a guest header, pass it to the harness or follow a redirect
with it. OCC trusts the proxy to act for the Agent. It cannot distinguish
the proxy from processes in the Agent that can ask it to make a call.

### Kubernetes Compute

For a dedicated harness without a Sandbox Driver, Compute verifies the ready
Agent Pod, its ServiceAccount and the chain of controller UIDs through the
ReplicaSet to the revision's Deployment. Its instance and assignment IDs are
the Pod UID. Run a trusted SPIRE registrar that issues
`spiffe://<trustDomain>/occ/<installationId>/pod/<podUID>` only to the
`agent` container of that Pod. Use the Pod UID as an issuance selector.
The Gateway has no claim to this identity. An unsandboxed Codex deployment
requires an explicit `development: true` acknowledgment.

Operators must supply the Workload API socket, the Pod UID, a client that
performs the exchange, and a permitted HTTPS route to the private listener.
The worker and API need read access to the deployment and its ReplicaSet
and permission to list Pods in the execution namespace. OCC grants no
cluster permissions or network access. Projected ServiceAccount tokens cannot
replace a JWT-SVID. If a Pod is replaced outside OCC, stop and redeploy the
Agent to retire the previous assignment.

### Stock Strands Box

The [stock launcher](../drivers/strands-box.md#stock-launcher-preview) runs
the harness and the OCE companion in one dedicated Pod. The Sandbox Driver
verifies the original ready Pod and its Deployment through the ReplicaSet
and the pinned listener receipt. The Pod UID identifies the assignment.
The companion is part of that workload, so it exchanges and uses the token
without a separate proxy identity or broker.

Before deploying the Agent:

1. [Build the companion with the Workload API client](../../guides/integrations/build-strands-box-companion.md#optional-agent-identity)
   and pin the image digest. The companion must trust the listener's HTTPS
   certificate and be allowed to reach its origin.
2. Install the SPIFFE CSI driver. Configure SPIRE to issue the Pod identity
   described above only to the `agent` container in the registered tenant.
   Require the Pod UID and container name in the registration selectors.
3. Set `OCE_STOCK_WORKLOAD_API=enabled` when rendering the stock admission
   policy. The extra read-only CSI mount is restricted to `/run/spiffe` in
   the companion. Give the worker and API permission to read the listener
   ConfigMap, Deployment, ReplicaSet and Pods in the tenant namespace.

After enrollment, the harness can read its Agent record through the socket
in `OCE_AGENT_METADATA_SOCKET`. Box permits this exact shell command even
when the Agent has no other curl grant.

```sh
/usr/bin/curl -q -si --noproxy localhost --unix-socket /run/strands-metadata/agent.sock http://localhost/agent
```

The companion chooses the OCC destination and path from the deployment.
It forwards no guest headers and returns no credentials. It reuses the
token until expiry and does not retry a denied read. If a Pod disappears
outside OCE, stop and redeploy the Agent to retire the assignment.

The default Box receiver and bundled OpenShell Driver cannot enroll Agents
for this feature. A sandboxed revision never falls back to Compute.

## Enable the listener

Set `OCC_AGENT_WORKLOAD` on the production API and worker. For example, the
following JSON enables certificate binding and permits one broker to attest a
proxy's TLS handshake.

```json
{
  "origin": "https://workloads.example.org",
  "trustDomain": "agents.example.org",
  "listenPort": 8443,
  "tlsDirectory": "/run/occ/workload",
  "requireBinding": true,
  "trustedBrokers": ["spiffe://agents.example.org/brokers/primary"],
  "tokenLifetimeSeconds": 300
}
```

Use a distinct HTTPS origin and trust bundle for each Installation. Enable
control-plane auditing. The worker needs only the origin and trust domain.
The API also needs the port and absolute directory. Deliver TLS directly to
OCC with the configured Host header. Use full TLS 1.3 handshakes and disable
session resumption. Reusing an open connection is supported.

Mount these files privately on each API replica.

- `tls.crt` and `tls.key` identify the HTTPS server.
- `bundle.json` is the SPIFFE bundle for this trust domain, with public
  `jwt-svid` keys and self-signed `x509-svid` trust roots.
- `access.key` is a separate P-256 private signing key shared by the
  Installation's API replicas. Keep it out of workers and providers.

OCC reloads the directory every five seconds. A failed reload blocks requests
until recovery. Changing the signing key invalidates outstanding tokens as each
replica reloads. Removing a CA also affects bound tokens on open connections.

## Request and use a token

Request a JWT-SVID for the workload with this **single signed audience**.

```text
<origin>/oauth/token?assignment_id=<UUID>
```

The assignment ID prevents reuse of an old proof after a transfer, even if
the workload keeps the same SPIFFE ID. The workload can use the SPIFFE
Workload API. An authorized delegate can use the SPIFFE Broker API.
OCC does not depend on either client library.

Send a [token exchange](https://www.rfc-editor.org/rfc/rfc8693.html#section-2)
to `POST /oauth/token` with no query string. Encode the following fields as
`application/x-www-form-urlencoded`.

| Field                | Value                                             |
| -------------------- | ------------------------------------------------- |
| `grant_type`         | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token_type` | `urn:ietf:params:oauth:token-type:jwt`            |
| `subject_token`      | Workload JWT-SVID                                 |

OCC verifies the proof, rechecks the execution with the Driver and returns
`access_token`, `token_type`, `issued_token_type` and `expires_in`. Send
`Authorization: Bearer <access_token>` on the Agent GET. The token expires
within `tokenLifetimeSeconds` (1–300, default 300) or sooner if the JWT-SVID
or bound certificate expires. The JWT-SVID itself cannot authorize a read.

### Certificate binding

Binding is on by default. OCC then requires a trusted client certificate
during the TLS handshake. Without one, the connection fails before OCC can
return an HTTP status. The API caller uses its own SPIRE X.509-SVID and
private key for mutual TLS. OCC signs the caller certificate's
[SHA-256 thumbprint](https://www.rfc-editor.org/rfc/rfc8705.html#section-3.1)
in `cnf["x5t#S256"]`. Each read must present the same leaf certificate on
OCC's TLS connection. Get a new token after certificate rotation.

A broker authenticates to OCC with its own certificate. For a bound exchange
it must also be in `trustedBrokers` (empty by default). It verifies the
proxy's mTLS handshake, discards inbound certificate headers and sends the
verified public leaf in [`Client-Cert`](https://www.rfc-editor.org/rfc/rfc9440.html#section-2.1).
This path accepts only a leaf signed directly by a trusted root. Keep the
proxy key out of the broker's SPIRE registrations. A certificate header on
a GET cannot satisfy a binding.

With `requireBinding: false`, OCC issues bearer tokens. A proxy or broker
still authenticates over mTLS at exchange. Anyone who obtains a bearer token
can present it over HTTPS without a client certificate until it expires or
OCC retires the assignment. If the caller presents an invalid certificate,
OCC closes the connection.

## Retire before changing proxies

Use the provider's X.509-SVID to `POST /workload-assignments/{id}/retire`.
Wait for `204` before moving the Agent. If OCC is down or the reply is lost,
pause and retry the same ID. After confirmation, publish the successor with
a fresh assignment UUID. Reusing the workload SPIFFE ID is allowed for the
same instance and Agent.

A Stop or change of active revision also retires the assignment. After
commit, every replica rejects the old token on the next read, even over an
open connection. An already authorized request can finish. An unreported
runtime failure does not retire the assignment. Until retirement or expiry,
an issued token may still work.

See the [execution trace](../../flows/agent-workload-identity.md) for diagnosis.
