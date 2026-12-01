---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Store OCC credentials in HashiCorp Vault KV v2

**RFC-20261201-vault-kv-v2-secret-driver** · [Issue #6511](https://github.com/openclaw/openclaw-enterprise/issues/6511)

## Decision for review

Let an Installation select a bundled Vault KV v2 Secret Driver for the private store of the OpenClaw Control Plane (OCC) TokenService. An administrator enrolls a Credential Source, an authorized Agent uses it, and its owner can replace or retire it through the existing OCE APIs. Vault stores the authoritative bytes. TokenService still owns their meaning, including provider issuance and renewal. Credential Proxy and Compute still own their respective delivery copies.

This revises one acceptance criterion in #6511. The issue requested create, bind, update and delete through **Namespace Secrets**. Since then, [Credential Source consolidation](../20261126-credential-source-consolidation.md) proposed retiring that API, and [Slack switched to Sources](https://github.com/openclaw/openclaw-enterprise/pull/7478). We propose demonstrating the same user task through **Credential Sources**. The [retirement PR](https://github.com/openclaw/openclaw-enterprise/pull/7486) is open. On current main, public Secret CRUD, its Kubernetes storage references and some consumers still exist. Enable the Vault selection only once those consumers and their cleanup have retired. Until then Kubernetes continues serving them. Maintainers should confirm this scope change before counting the RFC toward #6511.

## Where Vault fits

```mermaid
flowchart TB
  Admin["Administrator"] -->|enroll or replace| OCC["OCC API and TokenService"]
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

Use the existing trusted Installation `drivers.secret` slot. Add a bundled `secret-vault-kv-v2` selection with a closed configuration for the HTTPS origin, trusted CA, optional Vault Enterprise namespace, KV v2 mount, Installation prefix, Kubernetes auth mount, role and projected ServiceAccount token audience/file. Operators provision Vault and its policies. API and Worker must resolve the same physical store using their own authorized Pod identities. Re-read the projected JWT and log in again before the Vault token expires. Use bounded requests, verified TLS and same-origin endpoints. Refuse redirects, ambiguous or escaping path segments, inline tokens, incompatible TokenService selection and unsupported configuration. The current default stays Kubernetes in trusted Installation YAML. Vault failure must not switch stores.

API and Worker read from the active Vault primary. A dedicated mount enforces version checks and single-version retention. OCC reserves an allocation before the first external write. After an uncertain write, it holds new resolutions until it confirms which operation won. Retirement destroys the live material and retains a value-free fence against late writers. See the [storage protocol](storage.md) for Vault policy, recovery and rollback.

## Interface changes

### APIs

No changes. Existing Source and Client endpoints accept write-only material and return safe metadata. Keep Vault allocation, path, versions and auth details private.

### IAM

No changes. OCC checks exact Source or Client permissions, target operation, same-Namespace scope where required, and the Agent’s delegated access. Audit the actor, operation, resource and outcome. An authenticated controller talking to Vault does not establish end-user authority.

### Database entities

Keep allocation and key-birth receipts for the lifetime of each private record, including the bootstrap marker. Retain pending operation receipts until the outcome is confirmed. Persist only nonsecret identity, birth evidence, operation ID and state. Keep KV storage versions distinct from TokenService credential versions, Proxy serving receipts and Kubernetes revision identities. No Vault locator enters an Agent revision or public Secret row.

### Driver contracts

Add the bundled selection to API and Worker composition. Extend the [private storage call boundary](../../../packages/contracts/src/drivers/secret/index.ts) to carry bounded operation lifetime and the allocation/receipt needed for safe retries. Preserve `create`, `update`, `withValue`, exact-value `compareAndSwap` and idempotent `delete` for Source strings, OAuth account grants, private Client keys and the store marker. OCC TokenService interprets its own serialized data. The current Namespace `resolve` and `readCredentialInput` methods belong to the legacy path. Retiring that path is the activation gate. Fabricating Kubernetes UIDs or claiming these methods work against Vault would break admission and dispatch ownership checks.

## Simplifications

Syncing all Vault values to Kubernetes would create another authoritative-looking copy, including for credentials that only TokenService needs. Adding Vault to the public Secret API now would also require changing stored Kubernetes identities, legacy dispatch and projection cleanup immediately before their planned removal. Neither is required for a Source-backed Agent. If maintainers retain public Secrets as a supported long-term resource, reopen that contract and its delivery requirements before enabling Vault for it.

## Acceptance Criteria

Qualify with a real Vault, Kubernetes authentication, PostgreSQL, the API and Worker. Use the supported Kubernetes Compute and Credential Proxy path with a real Agent and a controlled upstream. These are implementation gates.

1. **Select and isolate.** Boot API and Worker against the same store. Prove first-start ordering, restart continuity, token re-login, failover with a lagging replica and refusal on wrong audience, invalid TLS, policy denial, outage or store substitution. Cross-Namespace callers and an Agent missing its exact Source grant cannot use the value. Observe no unauthorized delivery or origin request.
2. **Use a protected Source.** Enroll a static Source, bind, deploy, and have the Agent complete an admitted request. An off-route request must receive no injected credential. Replace the value, fail the first Proxy push, then retry the committed version and observe its use at the origin. Withdraw one of two Agents, prove the other still works, remove references and retire the Source. Inspect public metadata, logs, audit, revision and Harness for material leakage.
3. **Deliver to a Gateway.** Bind a ready static Source for a dedicated Gateway. Verify recipient isolation and the same revision’s behavior across restart. Replace the Source, verify the running Gateway retains its startup value, then redeploy and observe the replacement. Deny a later managed start after grant loss and verify Pod-before-copy cleanup.
4. **Fence concurrent and interrupted writes.** Race two OAuth grant replacements against the same expected value. Exactly one succeeds. Exercise private OAuth Client storage and TokenService refresh through their real callers. Delay a create past cleanup, lose update/delete replies and interrupt PostgreSQL commits. Restart both processes. Verify that pending writes cannot release uncommitted bytes, a late create cannot restore retired material, and a retention override blocks retirement until destruction is proved. Substitute a record or recreate its key and prove that no value is released and no successor is erased.
5. **Release evidence.** Document operator setup, policy, custody, retention, troubleshooting and withdrawal limits in the Driver reference, setup guide, affected flows, configuration cheat sheets and navigation. Record tested versions and proof per delivery path before advertising support. Keep #6511 open for implementation and qualification.
