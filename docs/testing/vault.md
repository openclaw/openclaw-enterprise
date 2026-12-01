# Verify Vault private custody

Use a disposable Vault KV v2 mount, real Kubernetes authentication, and PostgreSQL. Custody checks exercise actual Fastify Source and Client operations, Vault CAS and retention, PostgreSQL receipt transactions, the trusted OAuth post-exchange caller, and token re-login. Their Compute and public Secret fixtures do not prove Agent execution.

## Custody lane

Prepare Vault with the [operator configuration](../guides/vault-private-store.md). The test role must have a 10-second token TTL so the re-login assertion crosses expiry. Use a loopback TLS endpoint and a unique prefix. Supply:

| Variable                                | Input                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `OCC_TEST_VAULT_CONFIGURATION_FILE`     | Private JSON file containing the Vault `configuration` object from the Installation setting.                       |
| `OCC_TEST_VAULT_ADMIN_TOKEN_FILE`       | Private file containing a separately authorized token for administrative fault injection in this disposable mount. |
| `OCC_TEST_VAULT_REAL`                   | Set by the lane to `1`; selected tests fail on missing inputs.                                                     |
| `OCC_TEST_VAULT_MIGRATION_DATABASE_URL` | Prepared by the lane for a temporary receipt-rejection constraint.                                                 |

Run the repository's prepare/run/cleanup workflow with lane `vault-token-service`, as described in [PostgreSQL testing](postgresql.md). The lane provisions its own role-separated PostgreSQL server. Do not point it at shared credential data: the test performs an explicit receipt repair with independently observed Vault evidence after a deliberately rejected transaction.

## Real Agent delivery

Select QA scenario `vault-gateway-startup-credentials` with Installation `kubernetes` and Preset `Codex`. Follow the [QA prerequisites](ci.md#qa-matrix), including approved runtime images and existing model credentials. The scenario creates a TLS-enabled disposable Vault in the run-owned cluster, configures real Kubernetes TokenReview authentication, mounts controller identities through Helm, and selects Vault before Source enrollment.

It reuses the supported Gateway workflow: create and bind a Source, deny a deploy without Source permission, deploy a real Agent, inspect the native Gateway process, replace custody, verify the running process retains its value, redeploy to receive the replacement, then stop and verify revision-copy cleanup. The Harness must not receive the Gateway-only variable. Public Kubernetes Secrets still supply the existing Harness credential. The advisory matrix selects this scenario on `main` and eligible `full-qa` PRs.

The Vault Pod is a test-only in-memory server; it does not qualify durable production Vault storage or high availability. QA cluster cleanup removes it and its test identities. The custody lane and Gateway scenario do not establish protected Proxy requests, two-Agent withdrawal, provider outage recovery, OAuth issuer refresh, or production failover. Keep these RFC qualification items open until their real dependency paths pass.
