---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Store OCC credentials in HashiCorp Vault KV v2

**RFC-20261201-vault-kv-v2-secret-driver** · [Issue #6511](https://github.com/openclaw/openclaw-enterprise/issues/6511)

## Decision for review

Let an Installation select Vault KV v2 as the private credential store used by the OpenClaw Control Plane (OCC) TokenService. The same Installation can continue to use the Kubernetes Secret Driver for public Namespace Secrets. An administrator enrolls a Credential Source, an authorized Agent uses it, and its owner can replace or retire it through the existing OCE APIs. Vault stores the authoritative bytes. TokenService still owns their meaning, including provider issuance and renewal. Credential Proxy and Compute still own their respective delivery copies.

This changes the user workflow proposed in [#6511](https://github.com/openclaw/openclaw-enterprise/issues/6511) to use Credential Sources. Current public Secrets, including direct model authentication, Configuration environment bindings, Network Proxy credentials and legacy protected credential reads, continue through their selected Kubernetes Secret Driver. Vault can be implemented and enabled while those callers still exist. Steven’s [Source consolidation](../20261126-credential-source-consolidation.md) and [retirement PR](https://github.com/openclaw/openclaw-enterprise/pull/7486) can proceed independently.

## Where Vault fits

```mermaid
flowchart TB
  Admin["Administrator"] -->|enroll or replace| OCC["OCC API and TokenService"]
  Legacy["Public Secret callers"] -->|existing operations| K8s["Kubernetes Secret Driver"]
  OCC -.->|private material| Vault["Vault KV v2"]
  OCC -->|notify committed Source version| Proxy["Credential Proxy"]
  Proxy -->|update admitted delivery copy| Provider["OpenShell Provider"]
  Worker["OCC Worker"] -->|resolve authorized Gateway binding| OCCOwner["OCC TokenService in Worker"]
  OCCOwner -.->|read private material| Vault
  Worker -->|authorized startup value| Compute["Kubernetes Compute"]
  Compute -->|revision copy| Gateway["Dedicated Gateway"]
```

Dashed lines show the proposed Vault access. The two delivery paths have different recipients and different revocation guarantees.

- **Protected requests.** With OCC custody, Proxy obtains material through a resolver scoped to the admitted Source and updates the delivery Provider. The Harness uses a placeholder. Sandbox network rules and Proxy destination, route and presentation checks still apply. A failed push leaves the committed Source version in custody. Authorized retry delivers that version without issuing or replacing it again. Withdrawal detaches the Agent and preserves other authorized consumers. Vault access grants no permission to send a model, Plugin or Git request. [Credential cutover](https://github.com/openclaw/openclaw-enterprise/pull/7224) · [Source lifecycle](../../../docs/flows/credential-source-lifecycle.md)
- **Gateway startup.** For an explicit ready static Source binding, Worker rechecks the claim, caller, Agent ServicePrincipal and Source owner. Compute reauthorizes before a managed start or reuse and stages a Kubernetes Secret for that revision’s dedicated Gateway. The Harness cannot read that copy. A running Gateway retains its value until redeployment. Withdrawal prevents future authorized starts, and Compute removes a retired copy after its Pods stop. Namespace workload managers with mount rights are inside this custody boundary. [Gateway delivery](../20261125-gateway-startup-credentials.md) · [Worker and Compute implementation](https://github.com/openclaw/openclaw-enterprise/pull/7444)
- **Other owners.** OpenShell TokenService keeps its own authoritative Provider. Credential Client registrations identify signing keys and their owners. Connection Templates specify approved provider policy. Repository grants, GitHub App minting, OAuth endpoints and hosted Plugin routes keep their current owners. Vault supplies neither a Proxy credential presentation nor a new delivery mode. The open [Driver retirement](https://github.com/openclaw/openclaw-enterprise/pull/7413), [presentation](https://github.com/openclaw/openclaw-enterprise/pull/7385) and [CredentialService rename](https://github.com/openclaw/openclaw-enterprise/pull/7498) proposals do not need to land to decide storage. [Credential Design 1.0](../20261124-credential-design-1-0/index.md) · [OpenShell static custody](https://github.com/openclaw/openclaw-enterprise/pull/7349)

## Select and operate the store

Keep `drivers.secret` selected as Kubernetes for public Secret operations. Add an optional `privateStore` setting to the OCC TokenService’s closed Installation configuration. When omitted, composition passes the selected Secret Driver’s existing `privateSecrets` store to TokenService. When set to `vault-kv-v2`, composition constructs the bundled Vault implementation of `PrivateSecretStore` and passes it to TokenService in both API and Worker.

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: inCluster
  token_service:
    id: occ
    configuration:
      privateStore:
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
```

The proposed Vault schema also accepts an optional Vault Enterprise namespace. Operators provision Vault and its policies. API and Worker must select the same custody domain, including Vault namespace, mount and prefix, using their own authorized Pod identities. Startup rejects inconsistent store selection, unsupported settings, invalid TLS or authentication, inline tokens and use of the OCC private-store setting with OpenShell TokenService. Redact sensitive authentication and filesystem details from configuration inspection and errors. Re-read the projected JWT and log in again before the Vault token expires. Use request deadlines, verified TLS and same-origin endpoints. Refuse redirects and path traversal. A Vault failure refuses the affected private operation. It never redirects custody to Kubernetes.

API and Worker read from the active Vault primary. A dedicated mount enforces version checks and single-version retention. OCC reserves an allocation before the first external write. After an uncertain write, it holds new resolutions until it confirms which operation won. Retirement destroys the live material and retains a value-free fence against late writers. See the [storage protocol](storage.md) for Vault policy, recovery and rollback.

## Interface changes

### APIs

No changes. Existing Source and Client endpoints accept write-only material and return safe metadata. Keep Vault allocation, path, versions and auth details private.

### IAM

No changes. OCC checks exact Source or Client permissions, target operation, same-Namespace scope where required, and the Agent’s delegated access. Audit the actor, operation, resource and outcome. An authenticated controller talking to Vault does not establish end-user authority.

### Database entities

Keep the active private custody domain with the TokenService instance in PostgreSQL. The API establishes that selection from trusted Installation configuration and uses the existing TokenService instance replacement checks. Keep allocation and key-birth receipts for the lifetime of each private record, including the bootstrap marker. Retain pending operation receipts until the outcome is confirmed. Persist only nonsecret identity, birth evidence, operation ID and state. Keep KV storage versions distinct from TokenService credential versions, Proxy serving receipts and Kubernetes revision identities. No Vault locator enters an Agent revision or public Secret row.

### Driver contracts

Extend the OCC TokenService configuration contract and API/Worker composition to select its private store independently of `drivers.secret`. The Vault implementation satisfies `PrivateSecretStore` and needs no public Namespace Secret Driver methods or separate platform Driver registration. Extend the [private storage call boundary](../../../packages/contracts/src/drivers/secret/index.ts) to carry operation lifetime and allocation receipts for safe retries. Preserve `create`, `update`, `withValue`, exact-value `compareAndSwap` and idempotent `delete` for Source strings, OAuth account grants, private Client keys and the store marker. OCC TokenService interprets its own serialized data. Public Secret `create`, `update`, `delete`, `resolve`, `withValue` and `readCredentialInput` continue to use Kubernetes and its existing ownership checks.

## Simplifications

Independent private-store selection reuses the existing TokenService storage interface and current Source delivery paths. It requires one configuration choice and composition change. Selecting Vault as the entire public Secret Driver would also require implementing Kubernetes projection and legacy protected-read contracts. Waiting for public Secret retirement would delay Source support. If public Secrets retire later, the private-store selection remains usable.

## Acceptance Criteria

Qualify with Vault, Kubernetes authentication, PostgreSQL, API, Worker, Kubernetes Compute, Credential Proxy, a real Agent and a controlled upstream.

1. **Select and isolate.** With public Secrets enabled and Kubernetes selected, boot API and Worker with Vault private custody. Create, bind, use and delete a public Kubernetes Secret through an existing supported caller while a separate Source uses Vault. Verify omitted private-store configuration still uses Kubernetes private custody. Verify OpenShell rejects the OCC-only setting. On a fresh Installation and after an operator manually deletes existing registrations, start API replicas and Workers with conflicting Kubernetes and Vault configurations before enrolling any Source. Only the API can establish the domain, and every mismatched process must refuse startup without replacing it. Prove first-start ordering, restart continuity, token re-login, failover with a lagging replica and refusal on wrong audience, invalid TLS, policy denial, outage or store substitution. Cross-Namespace callers and an Agent missing its exact Source grant cannot use the value. Observe no unauthorized delivery or origin request.
2. **Use a protected Source.** Enroll a static Source, bind, deploy, and have the Agent complete an admitted request. An off-route request must receive no injected credential. Replace the value, fail the first Proxy push, then retry the committed version and observe its use at the origin. Withdraw one of two Agents, prove the other still works, remove references and retire the Source. Inspect public metadata, logs, audit, revision and Harness for material leakage.
3. **Deliver to a Gateway.** Bind a ready static Source for a dedicated Gateway. Verify recipient isolation and the same revision’s behavior across restart. Replace the Source, verify the running Gateway retains its startup value, then redeploy and observe the replacement. Deny a later managed start after grant loss and verify Pod-before-copy cleanup.
4. **Fence concurrent and interrupted writes.** Race two OAuth grant replacements against the same expected value. Exactly one succeeds. Exercise private OAuth Client storage and TokenService refresh through their real callers. Delay a create past cleanup, lose update/delete replies and interrupt PostgreSQL commits. Restart both processes. Verify that pending writes cannot release uncommitted bytes, a late create cannot restore retired material, and a retention override blocks retirement until destruction is proved. Substitute a record or recreate its key and prove that no value is released and no successor is erased.
5. **Release evidence.** Document operator setup, policy, custody, retention, troubleshooting and withdrawal limits in the Driver reference, setup guide, affected flows, configuration cheat sheets and navigation. Record tested versions and proof per delivery path before advertising support. Keep #6511 open for implementation and qualification.
