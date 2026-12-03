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

OCC TokenService can store Source and Client material in Vault KV v2 while public Secrets remain in Kubernetes. Existing Agent authorization, Credential Proxy delivery, and dedicated Gateway delivery retain their owners. The RFC defines retention, receipts, conditional retirement, and manual recovery.

## Implementation

1. Add the bundled private store under the Secret Driver directory. Validate closed configuration, TLS, projected Kubernetes authentication, retention, owner identity, CAS, and retirement markers.
2. Persist private storage receipts through the active PostgreSQL transaction. Move OAuth enrollment custody into its owner transaction and preserve retirement retry evidence.
3. Configure private custody on the Kubernetes Secret Driver and expose it through `privateSecrets` before TokenService installation. Keep TokenService storage selection unchanged.
4. Update the owning references, operator guide, flows, configuration inspection, and packaging.
5. Extend integration coverage through existing Source, Client, and Agent workflows. Register real-dependency checks in CI.

## Verification

| Required outcome                         | Check and prerequisites                                                                      | Result                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration and default store          | Startup and configuration integration                                                        | Pass: public Kubernetes selection, default private store, and redaction.                                                                                                                                                                              |
| Committed receipt, CAS, retirement       | Vault 1.21.0, Kubernetes 1.35.0 authentication, PostgreSQL 18.6                              | Pass: native CAS, rejected database acknowledgment, lost replies, conditional retirement, ownership, policy, TLS, retention, and re-login.                                                                                                            |
| Source, Client, and issuer refresh       | Supported API lifecycle, real Keycloak, PostgreSQL, and Vault                                | Pass: real consent, private Client and Source custody, issuer refresh, retirement, and cleanup. This Vault variant is a manual opt-in.                                                                                                                |
| Protected Proxy and two-Agent withdrawal | Real Agent, OpenShell, Vault, approved model credential, and controlled HTTPS MCP origin     | Pass: admitted and off-route requests, replacement observed at the origin after failed delivery and authorized retry, unchanged Vault version, two-Agent withdrawal, retirement, and leak checks. These Vault variants are manual opt-ins.            |
| Dedicated Gateway                        | Hosted Kubernetes QA with approved Codex service-account identity                            | Hosted scenario passes on PR head `24458fc4` and tested merge `894ae518`. The implementation PR records final-commit grant-loss verification. Local QA stopped at the DevBox Codex sandbox probe before scenario execution.                           |
| Vault outage and failover                | Three persistent Raft voters, active-only TLS endpoint, real OCC Source API and TokenService | Pass on `24458fc4`: leader change, read and write through the same endpoint, refusal without quorum, unchanged receipt, and recovery of the committed value. This does not qualify a specific production load balancer, backup, or replication setup. |
| Types, formatting, docs                  | Workspace, lint, typecheck, formatting, docs, and flow checks                                | Pass on the qualification changes.                                                                                                                                                                                                                    |

## Delivery record

The [Vault reference](../../docs/reference/drivers/vault-private-store.md) and [operator guide](../../docs/guides/vault-private-store.md) describe the implementation. The [testing guide](../../docs/testing/vault.md) separates custody proof from Agent execution. Helm rendering verifies that only API and Worker containers mount Vault authentication. The reviewed migration runner accepts both a fresh database and upgrade from the prior canonical schema.

Keep issue #6511 open through implementation PR review. Record the final Gateway grant-loss result and tested commit in that PR. The manual issuer and Proxy variants do not run in normal hosted CI without an external Vault configuration. The failover result applies to the tested Raft and routing setup.

## Manual Notes

## Changelog

- 2026-12-02: Record real issuer, Proxy, hosted Gateway, and Raft failover qualification; track final Gateway proof in the implementation PR and retain environment limits.

- 2026-12-01: Preserve OAuth renewal publication after caller cancellation and qualify restored migration catalogs.

- 2026-11-30: Plan created from the submitted RFC and source baseline.
