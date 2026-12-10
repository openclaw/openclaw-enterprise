---
rfc: index.md
---

# Vault storage and manual recovery

## Operator configuration

Use an operator-controlled OCE KV v2 mount. Multiple Installations can share the mount when each has a separate prefix and Vault policy. Require CAS, one retained version and no automatic expiry for OCE keys. Check the mount at startup and the effective key settings before writes. Refuse an operation if retention settings have changed.

Grant controllers only the required settings and metadata reads and data read/create/update permissions under their Installation prefix. Agents, Gateway, Harness and Credential Proxy receive no Vault credentials. Vault administrators and backup operators remain trusted. They own administrative changes and backup retention.

Operators provide an endpoint that serves consistent reads across API and Worker. An active-node endpoint or correctly configured Vault forwarding can satisfy this requirement. Fail an operation when consistency cannot be established. [Vault consistency](https://developer.hashicorp.com/vault/docs/enterprise/consistency) · [KV v2 API](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2)

## Private storage

Implement the existing [SecretDriver](../../../packages/contracts/src/drivers/secret/index.ts). Derive a key beneath the Installation prefix from a canonical hash of the existing `PrivateSecretRef`, which includes the Installation and the TokenService owner address. Source and Client IDs already identify distinct enrollments. Store the owner reference with the value and verify it before use.

Use the current Vault KV version as the write precondition. Each write affects one key. PostgreSQL stores the Source or Client registration. It does not track the Vault version.

| Operation        | Behavior                                                                                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create           | Use `cas=0` so an existing key cannot be overwritten.                                                                                                                                                                                                                   |
| Read             | Verify the exact owner and pass the current live value to the server-side callback. Refuse retired credentials.                                                                                                                                                         |
| Update           | Read the owned value and its version. Write with `cas` set to that version. A concurrent write invalidates the precondition.                                                                                                                                            |
| Compare-and-swap | First compare the stored value with the expected bytes. If they match, use the same conditional write as an update. Return `false` on an expected-value mismatch or an explicit Vault CAS conflict. Report other backend failures as errors.                            |
| Delete           | Replace the owned value with a marker using the observed version. Confirm that earlier values are destroyed or absent. A matching retirement marker lets a retry confirm deletion without another write. Keep the key metadata so stale writes cannot restore material. |

Use existing Source and Client registration, OAuth refresh, withdrawal and retirement logic. Vault uses request deadlines and the available operation cancellation context. Do not replay an uncertain write as a new OAuth exchange. Existing Proxy and Compute copies follow their own delivery and retirement rules.

## Manual recovery

A lost response or PostgreSQL rollback does not undo a Vault write. For an existing registration, the next authorized read can return the replacement even if OCC reported failure. Confirm which credential is active before retrying an update. If the value is uncertain, rotate or retire the credential through its owner.

A failed enrollment can leave a Vault record without an OCC registration. OCE does not automatically adopt or delete an orphan.

An authorized operator investigates the exact record using Vault audit evidence, its owner reference and OCC database state. Before destructive cleanup, the operator stops or fences the affected writers, waits for outstanding writes to settle, and confirms that no committed registration owns the record. The operator then removes the proven orphan with a separately authorized Vault administrative identity and enrolls the credential again through OCE. If the database commit outcome remains unknown, preserve the record until it is resolved. Never delete by a guessed path or log credential bytes.

## Store selection

Reuse the [TokenService store identity marker and instance selection](../../../apps/controller/src/composition/token-service.ts) without a Vault-specific TokenService branch. TokenService derives the marker reference from the selected Secret Driver ID and passes it to that Driver. API creates the marker when needed and Worker reads it. Existing instance replacement checks protect registrations from being adopted by a different store.

Operators manually remove bindings and delete Sources and Clients through the running OCE APIs, then allow existing cleanup to finish. They stop all old API and Worker replicas, change the configuration, restart with the same selection, and enroll credentials again. An empty Installation with conflicting replica configurations is an operator configuration error. This proposal adds no store-switch or drain coordinator.
