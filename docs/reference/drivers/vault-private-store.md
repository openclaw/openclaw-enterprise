---
kind: reference/driver/impl
---

# Store private credentials in Vault KV v2

## Overview

Select `vault-kv-v2` as the Kubernetes Secret Driver private store to keep Credential Source and Client material in Vault. Vault custody requires PostgreSQL-backed controller State; in-memory composition is unsupported. The same Secret Driver continues to keep public Namespace Secrets in Kubernetes. Vault does not add a public Secret API, import existing paths, issue credentials, or change Agent permissions.

[Configure Vault](../../guides/vault-private-store.md) for setup and recovery. [TokenService custody](../../flows/token-service-static-custody.md) explains execution. Real Agent qualification is a separate [QA scenario](../../testing/vault.md); passing custody tests alone does not establish runtime delivery.

## Configuration

Set `drivers.token_service.id: occ`. The Kubernetes Secret Driver's optional `drivers.secret.configuration.privateSecrets` contains `id: vault-kv-v2` and the following closed `configuration` object:

| Field                     | Meaning                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `origin`                  | HTTPS origin without credentials, path, query, or fragment.                           |
| `caFile`                  | Optional absolute CA bundle path. Otherwise use system trust. Hidden from inspection. |
| `mount`                   | Operator-provisioned KV v2 mount.                                                     |
| `prefix`                  | Installation-specific key prefix within the mount.                                    |
| `namespace`               | Optional Vault Enterprise namespace.                                                  |
| `authentication.mount`    | Kubernetes authentication mount.                                                      |
| `authentication.role`     | Vault role bound to the controller service accounts.                                  |
| `authentication.audience` | Audience expected in the projected JWT and Vault role.                                |
| `authentication.jwtFile`  | Absolute path to the projected JWT.                                                   |

Mounts, prefixes, and Vault namespaces use slash-separated alphanumeric, underscore, or hyphen segments. Authentication settings are hidden from configuration inspection. API and Worker must select the same origin, Vault namespace, mount, and prefix. The optional CA bundle is loaded at startup. JWT files are read again for each login. Tokens are reused for at most 80% of their lease.

Omitting `privateSecrets` keeps the Kubernetes private store. The Secret Driver exposes the selected store through its existing `privateSecrets` property. TokenService uses the same store identity marker reference with either store, and its existing instance checks reject adoption by another store.

## Storage and retirement

Vault keys use a SHA-256 hash of the JSON array `[installationId, privateOwnerId]`. The stored owner reference must match the requested owner. The mount requires `cas_required=true`, `max_versions=1`, and `delete_version_after=0s`. The Driver checks mount configuration at startup and effective key retention before and after writes.

A private PostgreSQL receipt records the key creation time and committed KV version. Its key also identifies the configured store and owner. Source and Client operations share the receipt's owner transaction. Standalone private operations open a short receipt transaction. The bootstrap identity marker has no credential receipt.

Reads require matching owner identity, key creation time, and committed version. Updates use Vault CAS against that version. Compare-and-swap also compares the expected bytes. A failed database acknowledgment cannot expose a newer Vault value through TokenService. An unknown write outcome blocks reads and replacement until operator investigation; OCE does not automatically adopt or delete an orphan.

Deletion CAS-writes an owner-tagged, value-free marker. It confirms that earlier versions are destroyed or absent from retained metadata. Vault metadata and the marker receipt remain so stale writers cannot recreate material and repeated retirement can confirm the same result. A lost retirement acknowledgment accepts only the same key creation time and the expected marker version or its immediate successor. Receipt fields, Vault paths, and stored values are absent from public Source and Client responses.

## Delivery and failure limits

Vault credentials belong only to API and Worker. Credential Proxy receives authorized delivery material; Kubernetes Compute stages an authorized dedicated Gateway revision copy. A running Gateway retains its startup value until redeployment. Harnesses receive neither Vault authentication nor Gateway-only copies. See [Gateway Source bindings](../configuration/secrets.md#secret-bindings).

HTTP calls have a 15-second deadline combined with the caller's cancellation signal, reject redirects, and cap responses at 1 MiB. Errors omit backend response text and authentication details. Vault failure never falls back to Kubernetes custody. Operators must provide consistent reads; the Driver rejects observed version mismatches. Vault administrators and backup operators remain trusted, including for retention changes and backup deletion.
