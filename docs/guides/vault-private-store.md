# Configure the Vault KV v2 Secret Driver

Use Vault KV v2 to store credentials for OCC-managed Sources and Clients. Configure PostgreSQL for OCC before you start. Provision Vault separately. API and Worker need network access to its HTTPS endpoint and Kubernetes service accounts accepted by its authentication role.

## 1. Prepare the mount and policy

With an authorized Vault administrator, create a dedicated mount and require CAS with one retained version:

```sh
vault secrets enable -path=oce-kv kv-v2
vault write oce-kv/config cas_required=true max_versions=1 delete_version_after=0s
```

Grant the controller role these permissions for one Installation prefix:

```hcl
path "oce-kv/config" { capabilities = ["read"] }
path "oce-kv/metadata/installation-a/*" { capabilities = ["read"] }
path "oce-kv/data/installation-a/*" { capabilities = ["read", "create", "update"] }
```

Controllers do not need metadata deletion, listing, or administrative destroy permissions. Bind the Kubernetes auth role to the exact API and Worker service account names and namespace, with audience `vault`. Configure Vault's Kubernetes TokenReview access and CA trust. Use a consistent-read endpoint. Use the active node or configure forwarding at the endpoint. Cross-region performance replication needs a separately configured consistency guarantee.

## 2. Mount the controller identity

For the OCE Helm chart, set:

```yaml
installation:
  provisionSecretStore: false
vaultPrivateStore:
  enabled: true
  audience: vault
  caConfigMapName: oce-vault-ca
```

Setting `provisionSecretStore` to `false` skips the private Kubernetes namespace and its access grants. Kubernetes Compute still creates workload copies.

Create `oce-vault-ca` in the control-plane namespace with the public CA certificate in `ca.crt`. Omit `caConfigMapName` when system trust is sufficient. The chart mounts the projected JWT at `/var/run/secrets/vault/token` and the optional CA at `/etc/openclaw/vault/ca.crt` in API and Worker only. Keep these identities out of Agents, Gateway, Harness, and Credential Proxy.

## 3. Select custody in the Installation

Select Vault and OCC TokenService in the trusted Installation YAML.

```yaml
drivers:
  secret:
    id: vault-kv-v2
    configuration:
      origin: https://vault.example.com
      caFile: /etc/openclaw/vault/ca.crt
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

Omit `caFile` when system trust is sufficient. Use the same custody domain in every API and Worker replica. Start API before Worker so API can create the store identity marker. Startup refuses invalid TLS, authentication, configuration, or retention settings. There is no fallback to Kubernetes.

Enroll credentials through the existing [Source workflow](../reference/credential-sources/managed-static.md) or Client API. Verify an authorized Agent request through the selected delivery path. Public metadata reads do not prove Vault availability. After credential replacement, redeploy dedicated Gateways to use the new startup value.

## Switch stores manually

Remove Agent bindings, then delete Sources and Clients through the running OCE APIs. Wait for their cleanup to finish. Stop all API and Worker replicas before changing custody configuration. Restart them with the same new selection and enroll credentials again. Do not switch configuration while registrations remain or run replicas with conflicting selections.

## Investigate refused or uncertain operations

For authentication failures, check the projected audience, Vault role bindings, TokenReview authorization, token expiry, and TLS trust. For retention refusals, restore the mount and key settings from the [storage reference](../reference/drivers/vault-private-store.md#storage-and-retirement). Do not log JWTs, Vault tokens, or credential bytes.

An unknown Vault response or database commit can leave an orphan or a version mismatch. For example, GitHub can revoke an App token before the database records that result. Do not assume that the provider token still works. Preserve the record. Stop or fence affected writers, wait for outstanding operations to settle, and compare Vault audit evidence, the exact owner reference, PostgreSQL owner state, and `private_secret_receipts`. The receipt's creation time identifies the original key. Its version identifies the acknowledged write.

Only a separately authorized administrator may delete a proven orphan. Confirm that no committed registration owns it, then remove that exact Vault metadata record and enroll the credential again through OCE. Never infer the path from a display name. If commit status is unknown, preserve both states until resolved. Repair a receipt only with independent evidence that the exact write belongs to the owner and was intended. Otherwise recover or retire the credential before re-enrollment. OCE supplies no automatic orphan cleanup or store-switch coordinator.
