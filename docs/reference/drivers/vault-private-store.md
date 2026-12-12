---
kind: reference/driver/impl
---

# Vault KV v2 Secret Driver

**Contents**

- [Overview](#overview)
- [Lifecycle](#lifecycle)
- [Configuration](#configuration)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Overview

Select `vault-kv-v2` as the [Secret Driver](secret.md) to store Credential Source and Client values for OCC TokenService. It does not import existing Vault paths, issue credentials, or change Agent permissions.

[Configure Vault](../../guides/vault-private-store.md) for setup and recovery. [TokenService custody](../../flows/token-service-static-custody.md) explains execution. Real Agent qualification is a separate [QA scenario](../../testing/vault.md); passing custody tests alone does not establish runtime delivery.

## Lifecycle

The API creates or reads the store identity marker. The Worker reads it at startup. A different store cannot adopt existing registrations. To switch stores, [delete and re-enroll credentials](../../guides/vault-private-store.md#switch-stores-manually).

### Storage and retirement

Vault keys use a SHA-256 hash of the JSON array `[ref.installationId, ref.id]`. The stored owner reference must match the requested owner. The mount requires `cas_required=true`, `max_versions=1`, and `delete_version_after=0s`. The Driver checks the mount at startup and before writes. Before replacing or retiring an existing key, it also checks the key’s retention settings.

The Driver creates keys with `cas=0` and reads the current value only after checking its owner. Updates use Vault check-and-set (CAS) with the version read from the key. A competing write changes the version and prevents the stale replacement. The `compareAndSwap` method returns `false` if the expected bytes differ or Vault reports a CAS conflict. Other backend failures raise an error.

Like a Kubernetes Secret write, a Vault write is independent of the PostgreSQL transaction. If the transaction rolls back after an update, a later read can return the new value. A failed enrollment can leave a key without a registration. See [manual recovery](../../guides/vault-private-store.md#investigate-refused-or-uncertain-operations).

An absent key counts as deleted. For an existing credential, the Driver writes an owner marker using the observed version. It verifies that earlier versions are destroyed or absent from retained metadata. The marker contains no credential. Keeping the marker and metadata prevents stale writes and lets a retry confirm retirement after a lost reply.

## Configuration

Set `drivers.token_service.id` to `occ` and `drivers.secret.id` to `vault-kv-v2` in the [Installation YAML](selection.md). Restart API and Worker with the same settings. The Driver accepts these fields in `drivers.secret.configuration` and rejects unknown fields.

| Setting                   | Type     | Requirement | Value, default, and constraints                                                       |
| ------------------------- | -------- | ----------- | ------------------------------------------------------------------------------------- |
| `origin`                  | `string` | Required    | HTTPS origin without credentials, path, query, or fragment. Maximum 2,048 characters. |
| `mount`                   | `string` | Required    | Operator-provisioned KV v2 mount.                                                     |
| `prefix`                  | `string` | Required    | Installation-specific key prefix within the mount.                                    |
| `authentication.mount`    | `string` | Required    | Kubernetes authentication mount.                                                      |
| `authentication.role`     | `string` | Required    | Vault role bound to the controller service accounts.                                  |
| `authentication.audience` | `string` | Required    | Audience expected in the projected JWT and Vault role, 1–256 characters.              |
| `authentication.jwtFile`  | `string` | Required    | Absolute path to the projected JWT.                                                   |
| `caFile`                  | `string` | Optional    | Absolute CA bundle path. Omit to use system trust.                                    |
| `namespace`               | `string` | Optional    | Vault Enterprise namespace. Omit to send no namespace header.                         |

Mounts, roles, prefixes, and Vault namespaces accept 1–512 characters in slash-separated segments. Each segment contains letters, digits, underscores or hyphens. File paths accept 2–4,096 characters. Configuration inspection hides authentication settings and the CA file path. The Driver loads the CA bundle at startup, reads the projected JWT at each login and reuses tokens for at most 80% of their lease.

```yaml
drivers:
  secret:
    id: vault-kv-v2
    configuration:
      origin: https://vault.example.com
      mount: oce-kv
      prefix: installation-a
      authentication:
        mount: kubernetes
        role: oce-controller
        audience: vault
        jwtFile: /var/run/secrets/vault/token
  token_service:
    id: occ
    configuration: {}
```

## Limits

Vault credentials belong only to API and Worker. Credential Proxy receives authorized delivery material. Kubernetes Compute stages a separate copy for a dedicated Gateway revision. A running Gateway retains its startup value until redeployment. A dedicated Harness receives neither Vault authentication nor Gateway-only copies. In embedded mode the Harness shares the Gateway process. See [Gateway Source bindings](../configuration/secrets.md#secret-bindings).

HTTP calls have a 15-second deadline combined with the caller's cancellation signal, reject redirects, and cap responses at 1 MiB. Errors omit backend response text and authentication details. Vault failure never falls back to Kubernetes custody. Operators must provide consistent reads. The Driver checks the version returned by each write. Vault administrators and backup operators remain trusted, including for retention changes and backup deletion.

## Troubleshooting

| Symptom                         | Check                                                                | Recovery and expected result                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup fails at login.         | Check the Vault role, token audience and TLS trust.                  | [Correct the controller identity](../../guides/vault-private-store.md#2-mount-the-controller-identity) and restart. Both processes must read the same store marker. |
| Vault refuses a write.          | Check the mount and key retention settings.                          | Restore [required retention](#storage-and-retirement) before retrying a confirmed rejection.                                                                        |
| A write has an unknown outcome. | Compare the Vault audit log and key owner with the OCC registration. | Follow [manual recovery](../../guides/vault-private-store.md#investigate-refused-or-uncertain-operations). Verify the active credential through OCC.                |
