---
rfc: ../rfcs/20261202-platform-driver.md
---

# Deploy Platform Drivers on Kubernetes

- **ID** RFC-20261202-platform-driver
- **Delivery status** Implemented
- **Owner** kevinlin-openai
- **Authority** [Submitted RFC](https://github.com/openclaw/openclaw-enterprise/pull/8521)
- **Source baseline** `01cf4118cbabe03edf2aed3c19c16bfa93d4e3a2`

## Outcome and scope

An operator registers manifests. A dedicated Codex Agent selects them through
ordinary deployment. The [reference](../../docs/reference/drivers/platform.md)
owns the supported inputs, security boundaries and execution limits.

## Implementation

1. Bind one Driver per file and track Namespace readiness.
2. Store private import reservations separately from Agent reads. Compare
   versions and selections under the Agent lock. Freeze inputs before replacement.
3. Prepare the Harness Pod, enforce the execution deadline and route only the
   selected revision. Stop consumers before deleting copies or retired imports.
4. Exercise the real API, Worker, PostgreSQL, Kubernetes and Codex in the
   [QA matrix](../../docs/testing/ci.md#qa-matrix).

## Verification

[Implementation PR #8536](https://github.com/openclaw/openclaw-enterprise/pull/8536)
records the final checks. The exclusive QA scenario passed AC-1 through AC-7 at
`1155915a1d53d8974357c9f6aeb9745676d5359b` on Kubernetes 1.35.9 with
PostgreSQL 18.6 and Codex 0.164.0. The run had no skips. Plain Kubernetes
Codex still requires development mode for its readable model credential.
Kerberos and customer brokers require separate qualification. Native Kubernetes
cannot enforce the example DNS destinations.

## Manual Notes

[keep this for the user to add notes. do not change between edits]
