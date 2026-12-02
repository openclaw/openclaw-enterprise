---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Store OCC credentials in HashiCorp Vault KV v2

**RFC-20261201-vault-kv-v2-secret-driver** · [Issue #6511](https://github.com/openclaw/openclaw-enterprise/issues/6511)

## Decision for review

Let the selected Secret Driver expose Vault KV v2 through its existing `privateSecrets` property. The Kubernetes Secret Driver continues to handle public Namespace Secrets, while the OpenClaw Control Plane (OCC) TokenService uses the private store without knowing which implementation it receives. An administrator enrolls a Credential Source, an authorized Agent uses it, and its owner can replace or retire it through the existing OCE APIs. Vault stores the authoritative bytes. TokenService still owns their meaning, including provider issuance and renewal. Credential Proxy and Compute still own their respective delivery copies.

This changes the user workflow proposed in [#6511](https://github.com/openclaw/openclaw-enterprise/issues/6511) to use Credential Sources. Current public Secrets, including direct model authentication, Configuration environment bindings, Network Proxy credentials and legacy protected credential reads, continue through their selected Kubernetes Secret Driver. Vault can be implemented and enabled while those callers still exist. Steven’s [Source consolidation](../20261126-credential-source-consolidation.md) and [retirement PR](https://github.com/openclaw/openclaw-enterprise/pull/7486) can proceed independently.

## Where Vault fits

```mermaid
flowchart TB
  Admin["Administrator"] -->|enroll or replace| OCC["OCC API and TokenService"]
  Legacy["Public Secret callers"] -->|existing operations| K8s["Kubernetes Secret Driver"]
  OCC -->|privateSecrets| K8s
  K8s -.->|private material| Vault["Vault KV v2"]
  OCC -->|notify committed Source version| Proxy["Credential Proxy"]
  Proxy -->|update admitted delivery copy| Provider["OpenShell Provider"]
  Worker["OCC Worker"] -->|resolve authorized Gateway binding| OCCOwner["OCC TokenService in Worker"]
  OCCOwner -->|privateSecrets| K8s
  Worker -->|authorized startup value| Compute["Kubernetes Compute"]
  Compute -->|revision copy| Gateway["Dedicated Gateway"]
```

Dashed lines show the proposed Vault access. The two delivery paths have different recipients and different revocation guarantees.

- **Protected requests.** With OCC custody, Proxy obtains material through a resolver scoped to the admitted Source and updates the delivery Provider. The Harness uses a placeholder. Sandbox network rules and Proxy destination, route and presentation checks still apply. A failed push leaves the committed Source version in custody. Authorized retry delivers that version without issuing or replacing it again. Withdrawal detaches the Agent and preserves other authorized consumers. Vault access grants no permission to send a model, Plugin or Git request. [Credential cutover](https://github.com/openclaw/openclaw-enterprise/pull/7224) · [Source lifecycle](../../../docs/flows/credential-source-lifecycle.md)
- **Gateway startup.** For an explicit ready static Source binding, Worker rechecks the claim, caller, Agent ServicePrincipal and Source owner. Compute reauthorizes before a managed start or reuse and stages a Kubernetes Secret for that revision’s dedicated Gateway. The Harness cannot read that copy. A running Gateway retains its value until redeployment. Withdrawal prevents future authorized starts, and Compute removes a retired copy after its Pods stop. Namespace workload managers with mount rights are inside this custody boundary. [Gateway delivery](../20261125-gateway-startup-credentials.md) · [Worker and Compute implementation](https://github.com/openclaw/openclaw-enterprise/pull/7444)
- **Other owners.** OpenShell TokenService keeps its own authoritative Provider. Credential Client registrations identify signing keys and their owners. Connection Templates specify approved provider policy. Repository grants, GitHub App minting, OAuth endpoints and hosted Plugin routes keep their current owners. Vault supplies neither a Proxy credential presentation nor a new delivery mode. The open [Driver retirement](https://github.com/openclaw/openclaw-enterprise/pull/7413), [presentation](https://github.com/openclaw/openclaw-enterprise/pull/7385) and [CredentialService rename](https://github.com/openclaw/openclaw-enterprise/pull/7498) proposals do not need to land to decide storage. [Credential Design 1.0](../20261124-credential-design-1-0/index.md) · [OpenShell static custody](https://github.com/openclaw/openclaw-enterprise/pull/7349)

## Select and operate the store

Keep `drivers.secret` selected as Kubernetes for public Secret operations. Add an optional `privateSecrets` setting to that Driver's closed Installation configuration. The Secret Driver initializes its private store and exposes it through the existing readonly `SecretDriver.privateSecrets: PrivateSecretStore` property before TokenService installation. When the setting is omitted, the Driver uses its existing Kubernetes private store. When the setting selects `vault-kv-v2`, the Driver exposes the bundled Vault implementation instead. API and Worker pass `drivers.secretDriver.privateSecrets` to TokenService as they do today. TokenService has no Vault configuration, import, or selection branch.

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: inCluster
      privateSecrets:
        id: vault-kv-v2
        configuration:
          origin: https://vault.example.com
          caFile: /etc/oce/vault-ca.pem
          mount: oce-kv
          prefix: installation-a
          authentication:
            mount: kubernetes
            role: oce-controller
            audience: vault
            jwtFile: /var/run/secrets/vault/token
  token_service:
    id: occ
```

The proposed Vault schema also accepts an optional Vault Enterprise namespace. Operators provision Vault and its policies. API and Worker must select the same custody domain, including Vault namespace, mount and prefix, using their own authorized Pod identities. The Secret Driver validates the selected store, TLS, authentication and closed configuration at startup. OpenShell TokenService keeps its own Provider and does not use this private store. Redact sensitive authentication and filesystem details from configuration inspection and errors. Re-read the projected JWT and log in again before the Vault token expires. Use request deadlines, verified TLS and same-origin endpoints. Refuse redirects and path traversal. A Vault failure refuses the affected private operation. It never redirects custody to Kubernetes.

Operators provide a Vault endpoint with consistent reads. Vault CAS protects concurrent replacement, and a private receipt prevents new reads of an uncommitted version. Existing TokenService lifecycle operations handle credentials. Orphaned Vault records require manual operator recovery. See [storage and manual recovery](storage.md).

## Interface changes

### APIs

No changes. Existing Source and Client endpoints accept write-only material and return safe metadata. Keep Vault paths, storage receipts and authentication details private.

### IAM

No changes. OCC checks exact Source or Client permissions, target operation, same-Namespace scope where required, and the Agent’s delegated access. Audit the actor, operation, resource and outcome. An authenticated controller talking to Vault does not establish end-user authority.

### Database entities

Reuse existing TokenService instance and ownership records. Add only a Vault-specific credential receipt for the owned key's creation time and committed KV version. Save it with the owner's state. Keep Vault storage versions separate from TokenService credential versions and delivery receipts. Public Namespace Secret records retain their Kubernetes identities.

### Driver contracts

Extend the Kubernetes Secret Driver configuration to select the store exposed by its existing `privateSecrets` property. Implement the existing [PrivateSecretStore](../../../packages/contracts/src/drivers/secret/index.ts) methods without changing the TypeScript interface. TokenService continues to consume the property without selecting or importing Vault. Keep Vault receipts inside the custody implementation, and use existing operation cancellation context and Vault HTTP deadlines. Extend a call boundary only if a required caller cannot propagate cancellation through the existing context. Public Secret operations continue through Kubernetes.

## Simplifications

Reuse private owner addresses, TokenService instance selection, Source and Client lifecycle operations, OAuth refresh fencing, Credential Proxy delivery and Compute delivery. Vault adds storage operations, a private version receipt and configuration. Operators handle store switching and orphan recovery. A general write journal, dispatch suspension mechanism or automated recovery service would add separate lifecycle state.

## Acceptance Criteria

Qualify with Vault, Kubernetes authentication, PostgreSQL, API, Worker, Kubernetes Compute, Credential Proxy, a real Agent and a controlled upstream.

1. **Select and isolate.** Boot API and Worker with Vault private custody and public Kubernetes Secrets enabled. Use a public Secret through an existing caller while a separate Source uses Vault. Verify the default Kubernetes private store, unchanged TokenService composition, marker continuity, existing instance replacement checks, token re-login and failure on invalid TLS, policy denial, inconsistent reads or outage. Deny cross-Namespace and missing-grant access.
2. **Use a protected Source.** Enroll, bind and deploy a static Source through the supported Proxy path. Complete an admitted request and deny an off-route request. Replace the value, fail the first Proxy push, retry the committed version and observe it at the origin. Withdraw one of two Agents, verify the other still works, then retire the Source. Check metadata, audit, logs and Harness for leaked material.
3. **Deliver to a Gateway.** Bind a ready static Source for a dedicated Gateway. Verify recipient isolation, restart behavior, replacement on redeploy, denial after grant loss and Pod-before-copy cleanup.
4. **Handle failed storage operations.** Race two OAuth grant replacements and require one CAS winner. Exercise private OAuth Client storage and refresh through their real callers. Lose Vault create, update and delete replies or a PostgreSQL commit. Verify that mismatched material is refused and deletion retains its receipt until confirmed. Demonstrate manual orphan identification and cleanup without deleting a committed owner's record. Verify ownership substitution refusal and actual destruction of retired material under the configured retention policy.
5. **Release evidence.** Document Vault setup, custody, policy, manual recovery, troubleshooting and delivery limits in the affected reference, guide, flows and navigation. Record tested versions and actual Agent proof. Keep #6511 open for implementation and qualification.
