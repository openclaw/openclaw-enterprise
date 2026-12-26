---
rfc: ../rfcs/20261124-credential-design-1-0/index.md
---

# Implement the Credential Proxy contract amendment

- **ID:** RFC-20261124-credential-design-1-0
- **Delivery status:** In progress
- **Owner:** @stevenlee-oai
- **Authority:** [Credential Proxy amendment](../rfcs/20261124-credential-design-1-0/credential-proxy-contract.md)
- **Source baseline:** `3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9`

## Implementation and verification

[#8834](https://github.com/openclaw/openclaw-enterprise/pull/8834) updates the
[delivery flow](../../docs/flows/credential-source-lifecycle.md) and
[Driver contract](../../docs/reference/drivers/credential-proxy.md).

1. Validate admission and [PostgreSQL constraints](../../migrations/0153_credential_deployment_bindings.sql)
   on current objects. Reject incompatible credential revisions without rewriting them.
2. Exercise withdrawal and retry with the [OpenShell](../../tests/integration/postgres-staged-agent-credential-binding.test.ts)
   and [Box](../../tests/integration/postgres-staged-strands-credential-binding.test.ts) Worker suites.
3. Verify loss of authority, replacement and retirement with the Worker and Driver checks.

The API, PostgreSQL and simulated transport suites cover the handoff. Live injection
on OpenShell and Box still requires authorized credentials.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 00:25 UTC: Record the binding and retirement implementation and remaining runtime checks (3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9; authoring-run/90742a0c-83ff-45c0-bf50-0488906ae75c).
