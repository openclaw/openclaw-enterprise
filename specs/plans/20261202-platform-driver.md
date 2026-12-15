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

An operator registers manifests. A dedicated Agent selects them for its Gateway
through ordinary deployment. The [reference](../../docs/reference/drivers/platform.md)
owns the supported inputs, security boundaries and execution limits.

## Implementation

1. Bind one Driver per file and track Namespace readiness.
2. Freeze selected manifests, ConfigMap identities and routes before
   replacement. Reject conflicts with Gateway inputs and protected labels.
3. Prepare the Gateway Pod, check authority and route only the selected
   revision. Stop consumers before deleting copies and grants.

4. Exercise the real API, Worker, PostgreSQL, Kubernetes and Codex in the
   [QA matrix](../../docs/testing/ci.md#qa-matrix).

## Verification

[Implementation PR #8536](https://github.com/openclaw/openclaw-enterprise/pull/8536)
records Kubernetes evidence for AC-1 through AC-8. Run the native case
with development mode for its readable model credential. Run the OpenShell
case with a protected Harness. Verify Gateway-only consumption and isolation.
Kerberos, file delivery to the Harness and mesh qualification remain separate.

## Manual Notes

[keep this for the user to add notes. do not change between edits]
