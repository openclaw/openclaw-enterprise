---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Use Google Cloud Workload Identity Federation for Credential Sources

Teams that use Workload Identity Federation (WIF) to access Vertex AI should
not need a service account key or a user sign-in to deploy an Agent.
**Federate once per Installation. Let each Namespace Credential Source name
the Google service account to impersonate.**

Research and Finance can share a [Model Provider](0034-reusable-model-providers/index.md)
and Connection Template. Each team selects its own Source. Vertex AI sees
the service account for that team.

## Installation setup

The operator grants the OpenClaw Control Plane (OCC) API Pod's Kubernetes
ServiceAccount `roles/iam.workloadIdentityUser` on each approved Google service
account. Grant each target account access to the APIs it needs. Neither
the Worker nor the Agent needs impersonation grants.

OCC TokenService uses [Google's authentication library](https://docs.cloud.google.com/nodejs/docs/reference/google-auth-library/latest).
For each issuance and renewal, OCC selects the Installation’s configured
federation source. It does not search for Application Default Credentials.
If the source fails, OCC must not fall back to another identity.

- **[Google Kubernetes Engine (GKE)](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity):**
  The GKE metadata server exchanges the API Pod's Kubernetes identity for
  a federated token. On Standard clusters, schedule the API Pod only on
  [node pools with the GKE metadata server](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity).
  Set `iam.gke.io/gke-metadata-server-enabled: "true"` under
  `controlPlane.nodeSelector`. Omit that selector on Autopilot.

  In a shared pool, Google IAM can treat [identically named ServiceAccounts](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#identity_sameness)
  in the same namespace on different clusters as one principal. Restrict each
  impersonation grant to the Installation's cluster with an IAM condition or
  use a separate pool. OCC permissions cannot restrict a Google IAM grant.

- **[Self-managed Kubernetes](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-kubernetes):**
  The operator selects a Google workload identity pool provider that trusts
  the cluster's OpenID Connect issuer. To enable WIF, set one Helm value:

  ```yaml
  googleWorkloadIdentity:
    provider: projects/123456/locations/global/workloadIdentityPools/production/providers/kubernetes
  ```

  The [chart](../../deploy/helm/openclaw-enterprise/templates/deployments.yaml)
  projects a Kubernetes ServiceAccount JWT into the API Pod with audience
  `https://iam.googleapis.com/<provider>`. OCC configures the SDK directly
  with the provider name, projected token path and Google Security Token
  Service endpoint. Kubernetes rotates the JWT. OCC never persists it.

## Interface changes

### APIs

Extend the [Connection Template](../../packages/contracts/src/connection-templates.ts)
and [Credential Source](../../docs/reference/credential-sources.md) APIs:

```ts
interface GcpWorkloadIdentityTemplateSettings extends TemplateBase {
  mode: "gcp-workload-identity";
}

interface GcpWorkloadIdentitySource {
  type: "gcp-workload-identity";
  connectionTemplateId: string;
  serviceAccountEmail: string;
}
```

WIF reuses static destination rules, but the mode tells TokenService to mint
and renew tokens instead of storing a supplied key. No Credential Client,
private key, client secret, refresh token or interactive consent is required.

Extend the [saved provider workflow](https://github.com/openclaw/openclaw-enterprise/pull/8908):

1. An administrator links a WIF Template that approves the inference POST
   to the Model Provider. The provider lists the accepted `connectionTemplateIds`.
2. The administrator creates a Source in each team's Namespace with that
   Template and the team's service account email.
3. In **Create Agent**, the user selects the provider and an authorized,
   ready Source from the same Template in the Agent's Namespace.
4. OCC rechecks access and Template approval and records the exact inference
   destination in the Agent revision. Credential Proxy injects the access token
   for that request. The Harness receives a placeholder.
   Existing [Proxy transport limits](../../docs/reference/drivers/credential-proxy.md#limits) still apply.

### IAM

Only Installation administrators may create WIF Sources. Otherwise a user
allowed to create credentials in Research could select Finance's service
account. Existing `credential_source:operate` checks govern use of each Source.

### Database entities

Store the immutable authentication mode on the Template and version its
destinations. The Source fixes the target email and Template reference. Keep tokens in TokenService custody, not
in Source metadata or Agent revisions.

### Driver contracts

Extend [TokenService registration](../../packages/contracts/src/drivers/token-service/index.ts)
with the new Source type. OCC TokenService in the API process calls
[`generateAccessToken`](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)
with the federated token, the Source's target and the `cloud-platform` scope.
Only mark the Source ready after Google issues the first short-lived access
token for that account. The Worker resolves the current token for deployment.

The API renews before expiry and uses [existing delivery and withdrawal](../../docs/flows/credential-source-lifecycle.md).
Retry failed delivery with the committed token. If renewal fails, retry
without switching identities. Do not serve expired credentials. No Google
configuration belongs on the Model Provider, Compute or Harness.

### Amendment: declare which Sources a TokenService can register

Each TokenService Driver lists the Source types it can register in
`sourceRegistrationTypes`, using the types from `SourceRegistrationInput`.
OCC uses that list when it offers enrollment and checks a registration.
The Driver still validates the request. The list does not grant permission
or guarantee that the issuer is available.

For example, an Installation administrator can register a Google service
account with OCC TokenService but not with OpenShell TokenService. Selecting
OpenShell as the Credential Proxy does not change that choice. Agent editors
can still use an existing Source with permission to operate it.

### Amendment: use WIF for API requests and Plugins

A team that calls a reports API as a Google service account should not need
a Model Provider. WIF determines how TokenService gets the token, not which
Agent feature can use it. The administrator enrolls the Source once. The
Agent editor selects an existing Source, not a new sign-in.

- **Direct API:** The editor names a placeholder environment variable.
  OCC grants the requests on the selected Template. For example, a Template
  with only `GET /reports` does not authorize `POST /reports`. Use separate
  Templates when different callers need different access.
- **Plugin:** A Plugin Driver can offer a WIF Source for a Bearer token slot.
  OCC admits only requests that both the Plugin and the Template allow.
  For MCP, check the approved server and method before each discovery request.
  At runtime, the [MCP transport limits](../../docs/reference/drivers/credential-proxy.md#limits) apply.
  WIF cannot stand in for a user's OAuth consent.
- **Model:** Keep the exact inference request. Do not grant the Template's
  other requests to the model binding.

The same Source permissions and Agent access checks apply. OCC records
the selected Template version, network rules and injection rules in the
revision. The Sandbox and Credential Proxy must support the binding and
enforce each credential version's expiry, renewal and withdrawal. Reuse
OpenShell delivery and Strands Box's renewable direct API path. Reject
unsupported combinations rather than treating a token as a static key.
Repository credentials and built-in sign-in flows do not change.

## Simplifications

Reuse [Credential Design 1.0](20261124-credential-design-1-0/index.md) instead
of provisioning an identity per Agent. Defer dynamic provider selection via
Kubernetes TokenRequest, configurable scopes, regional endpoints and AWS or
Azure federation. A separate TokenService deployment can come later: grant its
identity access, verify issuance, then retire the API identity's grants.

## Acceptance Criteria

- **AC-1:** On GKE and self-managed Kubernetes, deploy a Dedicated OpenClaw
  Agent on OpenShell through the Console with an authorized WIF Source.
  Verify Vertex AI inference as the selected account before and after
  renewal on the same running revision.
- **AC-2:** Reject creation by a non-admin, unauthorized Source use and
  impersonation of an ungranted account. With the federation source missing
  or misconfigured, verify that issuance and renewal fail even if the node
  identity could impersonate the target. On GKE, verify that the same
  namespace and ServiceAccount name in another cluster sharing the pool
  cannot impersonate the target.
- **AC-3:** Verify the Harness has neither the workload JWT nor the access
  token. Confirm an unapproved path receives no credential. Withdraw the
  binding and verify further inference fails without restarting the Agent.
- **AC-4:** Deploy a direct API binding without a Model Provider for that
  credential. Verify its approved requests and replacement token. Reject
  a missing grant and exclude a method removed in a later Template version.
- **AC-5:** Select a WIF Source for a compatible Plugin. Verify the approved
  request intersection, reject an unapproved MCP destination before any
  credential leaves OCC, and keep OAuth-only sign-in separate.

## Delivery and verification

[The provider API](https://github.com/openclaw/openclaw-enterprise/pull/8917)
now uses `connectionTemplateIds` instead of a provider-wide `credentialType`.
The selected Source determines the authentication method. The
[Template amendment](20261124-credential-design-1-0/template-destinations.md#next-mode-google-workload-identity-federation)
groups explicit `methods` on each destination for both WIF and static keys.

[#8913](https://github.com/openclaw/openclaw-enterprise/pull/8913) implements
[Source registration](../../docs/reference/credential-sources.md#register-a-source)
and verifies the configured federation source before issuance and renewal.
Agents can use that Source for model, direct API or compatible Plugin bindings.
See the [verification limits](../plans/20261218-gcp-workload-identity.md#verification).
