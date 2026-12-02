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

The Vault Pod is a test-only in-memory server. QA cluster cleanup removes it and its test identities. It does not qualify durable production Vault storage or high availability.

## Real issuer refresh

The issuer and Proxy Vault variants are manual qualification cases. Hosted lanes do not provision or supply their external Vault configuration.

Set `OCC_TEST_VAULT_CONFIGURATION_FILE` to the private Vault configuration file and select `tests/integration/postgres-saved-oauth-connections.test.ts` in lane `keycloak-oidc`. Follow the [PostgreSQL prepare and cleanup workflow](postgresql.md). The lane starts real Keycloak and PostgreSQL fixtures. The consent test stores the OAuth Client and Source in Vault, completes consent, refreshes the issuer token through the TokenService, and retires the Source. Without the variable, the test uses the existing private store.

## Protected Proxy delivery

Set `OCC_TEST_VAULT_CONFIGURATION_FILE` and select `tests/integration/openshell-withdrawal-real.test.ts` in lane `openshell`. Follow the [OpenShell prerequisites and cleanup workflow](openshell.md), including an approved OpenAI API key, model, runtime images, Helm, and disposable k3d cluster. The selected test uses Vault for private custody. It checks a real protected model request, credential replacement, and withdrawal from one Agent while another Agent can still use the shared Source. Without the variable, the test uses the existing private store.

## Controlled origin and route denial

With the same Vault configuration and [OpenShell prerequisites](openshell.md), select `tests/integration/openshell-optional-plugin-withdrawal-real.test.ts` in lane `openshell`. The case imports a Plugin, binds a static bearer Source through a Connection Template, and deploys a real OpenClaw Agent. Its disposable HTTPS MCP origin records request paths and credential digests. The case checks an admitted request at that origin, denies an off-route request without an origin receipt, fails the first Proxy delivery after replacement, retries the committed Vault version, and checks the replacement digest at the origin. It does not use a production Plugin service.

## Real Slack MCP

To add a real Slack MCP call to the same optional Plugin case, set `OCC_TEST_SLACK_MCP_TOKEN_FILE` to a mode `0600` file containing an approved Slack MCP OAuth user token, and set `OCC_TEST_SLACK_CHANNEL_ID` to an approved test channel. Keep `OCC_TEST_VAULT_CONFIGURATION_FILE` set; the test refuses Slack enrollment without it. The dedicated OpenClaw Agent calls `slack_read_channel` with a future timestamp and checks for an empty response. The test verifies Vault custody for the model and Slack Sources. Remove the private token file after cleanup.

## Qualification limits

These selected cases require a separately prepared Vault endpoint with real Kubernetes authentication. They do not create an HA Vault service. For a production-like failover check, use three Vault voters with separate durable volumes and one TLS endpoint that routes to the active node. Keep the OCC configuration on that endpoint throughout the check:

1. Create a static Source through the OCC API and resolve it through the TokenService.
2. Stop the active Vault node. Wait for a different active node, then resolve the existing Source and replace its credential through OCC.
3. Stop the new active node to remove quorum. Check that OCC refuses reads and writes and does not advance the PostgreSQL receipt.
4. Restore quorum and resolve the last committed value through the same OCC endpoint. Restore all voters and check their membership.

Record the storage, routing, consistency settings, tested commit, and result. This procedure does not qualify backup recovery, cross-region replication, or a specific production load balancer.
