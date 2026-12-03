---
rfc: index.md
---

# Vault storage and manual recovery

## Operator configuration

Use an operator-controlled OCE KV v2 mount. Multiple Installations can share the mount when each has a separate prefix and Vault policy. Require CAS, one retained version and no automatic expiry for OCE keys. Check the mount at startup and the effective key settings before writes. Refuse an operation if retention settings have changed.

Grant controllers only the required settings and metadata reads and data read/create/update permissions under their Installation prefix. Agents, Gateway, Harness and Credential Proxy receive no Vault credentials. Vault administrators and backup operators remain trusted. They own administrative changes and backup retention.

Operators provide an endpoint that serves consistent reads across API and Worker. An active-node endpoint or correctly configured Vault forwarding can satisfy this requirement. Fail an operation when consistency cannot be established. [Vault consistency](https://developer.hashicorp.com/vault/docs/enterprise/consistency) · [KV v2 API](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2)

## Private storage

Implement the existing [PrivateSecretStore](../../../packages/contracts/src/drivers/secret/index.ts). Derive a key beneath the Installation prefix from a canonical hash of the existing `PrivateSecretRef`, which includes the Installation and the TokenService owner address. Source and Client IDs already identify distinct enrollments. Store the owner reference with the value and verify it before use.

For each credential record, retain a private Vault receipt containing the key's creation time from the metadata endpoint and the last committed KV version. When TokenService changes owner state inside a PostgreSQL unit of work, bind the Vault adapter's receipt repository to that same unit of work. Standalone private operations use a short receipt transaction. Never commit a receipt separately ahead of the owner transaction it belongs to. Read material only when its live owner, key creation time and KV version match the receipt visible to that operation. This prevents an external write whose database acknowledgment failed from becoming available through TokenService. Kubernetes private storage continues to use its existing contract.

| Operation                 | Behavior                                                                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Create                    | Use `cas=0`. Save the returned KV version and key creation time with the owner. A conflict or uncertain result requires recovery.                                                                                                                                                                |
| Read                      | Verify the receipt and owner, then use the value transiently through the existing callback.                                                                                                                                                                                                      |
| Update / compare-and-swap | Write against the committed KV version. For compare-and-swap, first compare the expected bytes. Advance the receipt with the owner transaction. A concurrent replacement loses the CAS.                                                                                                          |
| Delete                    | During authorized owner retirement, CAS-write a value-free marker. Confirm that earlier material versions are destroyed or pruned under the effective retention settings. A matching marker is an idempotent deletion result. Retain Vault metadata so stale CAS writes cannot restore material. |

Use existing Source and Client registration, OAuth refresh, withdrawal and retirement logic. Vault uses request deadlines and the available operation cancellation context. A mismatched receipt or unknown write outcome refuses new material reads and replacement until an operator resolves it. Existing Proxy or Compute copies continue under their own lifecycle. An uncertain write is never replayed as a new OAuth exchange.

Keep the receipt until backend retirement is confirmed. Where an existing owner deletes its row before best-effort private cleanup, perform the Vault retirement before removing the row or retain the receipt through cleanup. A retry after a lost delete reply can accept the exact owner's marker at the same key creation time and the next expected KV version. A mismatch preserves the receipt for investigation.

## Manual recovery

A Vault write can succeed while its response or the PostgreSQL commit is lost. Initial Source, Client or OAuth registration can then leave a Vault record without an OCC registration. OCE reports the failure through the existing operation and does not automatically adopt or delete an orphan.

An authorized operator investigates the exact record using Vault audit evidence, its owner reference and OCC database state. Before destructive cleanup, the operator stops or fences the affected writers, waits for outstanding writes to settle, and confirms that no committed registration owns the record. The operator then removes the proven orphan with a separately authorized Vault administrative identity and enrolls the credential again through OCE. If the database commit outcome remains unknown, preserve the record until it is resolved. Never delete by a guessed path or log credential bytes.

For an existing record whose Vault version differs from its committed receipt, preserve both states and require operator investigation. Repair a receipt only with independent evidence that the exact write belongs to the owner and was intended. Otherwise recover or retire the affected credential before re-enrollment. No journal, automatic reconciliation worker, or orphan cleanup API is required.

## Store selection

Reuse the [TokenService store identity marker and instance selection](../../../apps/controller/src/composition/token-service.ts) without a Vault-specific TokenService branch. TokenService derives the marker reference from the selected Secret Driver ID and passes it to that Driver's private store. API creates the marker when needed and Worker reads it. The Vault implementation recognizes this bootstrap record; it is not a Source or Client credential and does not require a per-credential receipt. Existing instance replacement checks protect registrations from being adopted by a different store.

Operators manually remove bindings and delete Sources and Clients through the running OCE APIs, then allow existing cleanup to finish. They stop all old API and Worker replicas, change the configuration, restart with the same selection, and enroll credentials again. Public Kubernetes Secrets remain under their original Driver. An empty Installation with conflicting replica configurations is an operator configuration error. This proposal adds no store-switch or drain coordinator.
