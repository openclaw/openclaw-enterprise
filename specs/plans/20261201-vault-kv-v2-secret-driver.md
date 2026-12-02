---
rfc: ../rfcs/20261201-vault-kv-v2-secret-driver/index.md
---

# Implementation plan: Vault private credential custody

- **ID:** RFC-20261201-vault-kv-v2-secret-driver
- **Delivery status:** In progress (implementation complete; Agent qualification pending)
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

| Required outcome                   | Check and prerequisites                                              | Result                                                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Configuration and default store    | Startup and configuration integration                                | Two focused startup cases pass; public Kubernetes selection and redaction verified.                                                                                                                                |
| Committed receipt, CAS, retirement | Real Vault 1.21.0, Kubernetes 1.35.0 authentication, PostgreSQL 18.6 | Pass: native CAS, rejected database acknowledgment, lost create/update/delete replies, conditional retirement, owner substitution, policy/TLS/retention refusal, re-login.                                         |
| Source and Client custody          | Supported API lifecycle and trusted OAuth post-exchange caller       | Real Vault custody and departing-waiter renewal publication pass; default PostgreSQL lifecycle and 29 conformance cases pass. The renewal case simulates issuer rotation. Real issuer refresh remains unqualified. |
| Agent delivery and denial          | Kubernetes Compute, real Agent, approved images and model identity   | QA scenario registered; execution stops at missing `OCC_TEST_QA_CODEX_TOKEN_FILE`. Protected Proxy and two-Agent withdrawal qualification remain open.                                                             |
| Types, formatting, docs            | Workspace checks, lint, typecheck, docs and flow validation          | Typecheck, lint, workspace boundary, CI registration, docs links/length, and flow validation pass. Repository-pinned Bun formatting passes.                                                                        |

## Delivery record

The [Vault reference](../../docs/reference/drivers/vault-private-store.md) and [operator guide](../../docs/guides/vault-private-store.md) describe the implementation. The [testing guide](../../docs/testing/vault.md) separates custody proof from Agent execution. Helm rendering verifies that only API and Worker containers mount Vault authentication. The reviewed migration runner accepts both a fresh database and upgrade from the prior canonical schema.

Do not mark the RFC or issue #6511 fully qualified until the missing real Agent, Credential Proxy, and issuer-refresh outcomes pass. This implementation does not waive those requirements.

## Manual Notes

## Changelog

- 2026-12-01: Preserve OAuth renewal publication after caller cancellation and qualify restored migration catalogs.

- 2026-11-30: Plan created from the submitted RFC and source baseline.
