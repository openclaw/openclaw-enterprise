---
rfc: ../rfcs/20261201-vault-kv-v2-secret-driver/index.md
---

# Implementation plan: Vault private credential custody

- **ID:** RFC-20261201-vault-kv-v2-secret-driver
- **Delivery status:** In progress (implementation PR review; final evidence tracked in PR)
- **Owner:** Kevin
- **Authority:** [Submitted RFC](../rfcs/20261201-vault-kv-v2-secret-driver/index.md), PR #7743 at `68d8dd6`.
- **Source baseline:** `b5a27a6`

## Outcome and scope

OCC TokenService uses the selected [Secret Driver](../../docs/reference/drivers/secret.md) directly for Source and Client storage. Vault KV v2 implements the [five storage operations](../rfcs/20261203-secret-driver-storage.md). Existing Agent authorization, Credential Proxy delivery, and dedicated Gateway delivery retain their owners. The RFC defines native Vault concurrency checks, retention, retirement, and manual recovery.

## Implementation

1. Implement the bundled Vault Secret Driver. Validate closed configuration, TLS, projected Kubernetes authentication, retention, owner identity, CAS, and retirement markers.
2. Use `cas=0` for creation and the observed Vault version for replacements and retirement. Compare the expected value before a conditional replacement. Verify that a retry recognizes an existing retirement marker.
3. Select `drivers.secret.id: vault-kv-v2` and pass `drivers.secret.configuration` to the Driver. Keep Vault selection and version checks out of TokenService. Reuse the existing store identity check in API and Worker.
4. Update the owning references, operator guide, flows, configuration inspection, and packaging.
5. Extend integration coverage through existing Source, Client, and Agent workflows. Register real-dependency checks in CI.

## Verification

The results below cover the earlier implementation. Repeat the configuration, custody, issuer, Gateway, Proxy and failover checks with native Vault CAS. Verify that only one writer can replace the same version, a lost update reply can leave the replacement readable, and an operator can remove a proven orphan. Include a dedicated OpenClaw model turn and a real Slack MCP read. Record the tested commit and any missing proof in [PR #7756](https://github.com/openclaw/openclaw-enterprise/pull/7756).

### Earlier results

| Required outcome                         | Check and prerequisites                                                                      | Result                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration and default store          | Startup and configuration integration                                                        | Pass: earlier Kubernetes selection and redaction.                                                                                                                                                                                                     |
| Committed receipt, CAS, retirement       | Vault 1.21.0, Kubernetes 1.35.0 authentication, PostgreSQL 18.6                              | Pass: native CAS, rejected database acknowledgment, lost replies, conditional retirement, ownership, policy, TLS, retention, and re-login.                                                                                                            |
| Source, Client, and issuer refresh       | Supported API lifecycle, real Keycloak, PostgreSQL, and Vault                                | Pass: real consent, private Client and Source custody, issuer refresh, retirement, and cleanup. This Vault variant is a manual opt-in.                                                                                                                |
| Protected Proxy and two-Agent withdrawal | Real Agent, OpenShell, Vault, approved model credential, and controlled HTTPS MCP origin     | Pass: admitted and off-route requests, replacement observed at the origin after failed delivery and authorized retry, unchanged Vault version, two-Agent withdrawal, retirement, and leak checks. These Vault variants are manual opt-ins.            |
| Dedicated Gateway                        | Hosted Kubernetes QA with approved Codex service-account identity                            | Hosted scenario passes on PR head `24458fc4` and tested merge `894ae518`. The implementation PR records final-commit grant-loss verification. Local QA stopped at the DevBox Codex sandbox probe before scenario execution.                           |
| Vault outage and failover                | Three persistent Raft voters, active-only TLS endpoint, real OCC Source API and TokenService | Pass on `24458fc4`: leader change, read and write through the same endpoint, refusal without quorum, unchanged receipt, and recovery of the committed value. This does not qualify a specific production load balancer, backup, or replication setup. |
| Types, formatting, docs                  | Workspace, lint, typecheck, formatting, docs, and flow checks                                | Pass on the qualification changes.                                                                                                                                                                                                                    |

## Delivery record

The [Vault reference](../../docs/reference/drivers/vault-private-store.md) and [operator guide](../../docs/guides/vault-private-store.md) describe the implementation. The [testing guide](../../docs/testing/vault.md) separates custody proof from Agent execution. Helm rendering verifies that only API and Worker containers mount Vault authentication.

Keep issue #6511 open through implementation PR review. Record the final Gateway grant-loss result and tested commit in that PR. The manual issuer and Proxy variants do not run in normal hosted CI without an external Vault configuration. The failover result applies to the tested Raft and routing setup.

## Manual Notes

## Changelog

- 2026-12-09: Use Vault KV v2 check-and-set for each write and keep the existing PostgreSQL schema. Repeat qualification on this revision.

- 2026-12-08: Apply the single Secret Driver interface from `01cf4118cb` to the Vault implementation at `77476ac691`. Repeat qualification on the merged code. (authoring-run/86d44b1e-e8eb-4c0c-806f-0b5e801ad8a0)

- 2026-12-02: Record real issuer, Proxy, hosted Gateway, and Raft failover qualification; track final Gateway proof in the implementation PR and retain environment limits.

- 2026-12-01: Preserve OAuth renewal publication after caller cancellation and qualify restored migration catalogs.

- 2026-11-30: Plan created from the submitted RFC and source baseline.
