# Agent Gateway channel proxy

An Agent can select one upstream HTTP or HTTPS proxy for its permitted Gateway
channel connections. The Gateway still uses its assigned managed Envoy listener.
The selection does not change OCC, Harness, model, tool, or OpenShell routes.
Two Agents can use different accounts at the same approved proxy.

## Agent operations

Agent create, guided provisioning, update, read, and revision reads use
`networkProxy: { url, credentialSourceId? }`. Omit the field on update to keep
the draft selection. Set it to `null` to clear the selection for a future
deployment. A revision retains the selection admitted for that deployment;
editing or clearing the draft does not change a serving revision.

The URL must identify an Installation-configured HTTP or HTTPS endpoint. Do not
include URL user information, a path other than `/`, a query, or a fragment.
For Basic authentication, select a ready static Credential Source in the
Agent's Namespace. Store the complete `Basic <base64(username:password)>`
header. The API returns the endpoint and Source ID. Use HTTPS to protect the
header on the connection to the proxy.

The caller needs the Agent permission for the operation and
`credential_source:operate` on the exact Source. Deployment also requires
[access for the Agent service principal](../credential-sources.md#bind-a-source-to-an-agent).
The revision records the Source, its TokenService instance and the approved
route.

Use OCC TokenService or [OpenShell TokenService](../credential-sources/openshell.md#supply-the-gateway-credentials).
For OpenShell, configure operator access so the Worker can read the Provider.
Secret reveal can stay off.

Deploy a new revision after rotating the credential. The Worker checks access
before delivery, reuse and managed Gateway startup. An existing route can keep
using the previous value. [Withdraw access](../credential-sources/withdrawal.md)
and stop or retire the revision to remove that copy.

An unsupported endpoint or topology is an invalid request. Select an endpoint
installed for the current Compute topology. If enforcement is unavailable, retry.
If the failure continues, ask an Installation administrator to check the Envoy
fleet, trust bundle, and DNS. Error responses do not include the submitted URL
or credential value.

### Recover after a proxy configuration failure

On Kubernetes, the Worker can stop a dedicated Agent's Gateway before Compute
checks the new Basic header. An invalid header can leave the Agent without
workspace access even though Compute reserves no new listener. The Agent's
[`activeRevisionId`](deployment.md#the-selected-version-after-a-failed-deployment)
can still identify the stopped version.

1. [Check the replacement](../../guides/topics/agent-revisions.md#update-and-deploy)
   with `occ agent deployment-status AGENT_ID REVISION_ID --output json`.
   Wait for a final status. If it is `failed`, inspect `error`.
   `DEPENDENCY_UNAVAILABLE` has several causes. Ask an Installation administrator
   to check the Worker log for `worker.compute-prepare-failed` with this revision ID.
   For an invalid header, the message says the Source must contain a valid Basic
   authorization value.
2. If the log confirms this error, compare the Source on the failed revision
   with the draft. Save the correct proxy Source in the draft. If the value
   needs correction, ask the owner to check other consumers before
   [updating the Source](../credential-sources/managed-static.md#update-a-source).
   If policy allows channels without this proxy, you can instead select
   **Clear proxy for next deployment**.
3. Select **Deploy new version**. Wait for `succeeded` on the new revision.
   Check that the Agent now selects that revision.
4. [Read a known workspace file](workspace-files.md#live-file-access) again.
   Check a permitted channel connection separately.

## Compute and trust boundary

The route requires dedicated execution, single-cluster Kubernetes Compute
with managed channel egress and an Installation-configured endpoint.
An Agent without enabled channels receives no
listener binding or additional proxy egress grant.

Compute checks the Basic header and writes it to the Kubernetes Secret for
the assigned Envoy listener. Workload managers in the OCC release namespace
can mount this Secret. The Gateway receives the listener URL. Only Envoy
uses this binding to authenticate to the upstream proxy.

Envoy authorizes the final CONNECT host and port before connecting to the
selected proxy. The proxy owns final destination resolution and address
enforcement; Envoy cannot prove the proxy chose a public last-hop address.
Provider TLS remains end-to-end. Proxy failure or authentication refusal has no
direct fallback.

See [Kubernetes channel egress](../drivers/kubernetes-compute/channel-egress.md)
for enforcement and Installation inputs, and [configure channel egress](../../guides/deploy/channel-egress.md)
for the operator and Console procedure.

## Existing Namespace Secret selections

The upgrade check stops if a draft, retained revision or pending provisioning
request still uses `credentialSecretId`. Clear those draft selections and
settle pending requests on the installed release. Stop preserves revisions.
Removing a retained revision requires [deleting the Agent](../agents.md#deletion),
which also deletes its workspace and history. Back up the data you need first.

Recreate the credential as a Source and select it on the Agent. OCC does
not transfer the old Secret or its grants.
