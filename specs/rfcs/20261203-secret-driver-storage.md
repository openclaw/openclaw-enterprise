---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Use one Secret Driver storage interface

**RFC-20261203-secret-driver-storage** · Created 2026-12-03

## Decision

When Alice replaces a Credential Source, OCC checks her permission on that
Source. OCC TokenService then writes the value through the selected Secret
Driver. Alice never needs a separate Secret resource or grant for that value.

Keep the value private and remove the second storage interface. Today the Driver
implements similar operations twice, once on the Driver and once under
`privateSecrets`. This amends the [Source consolidation decision](20261126-credential-source-consolidation.md#driver-contracts)
that would have kept the nested interface.

## Interface changes

### Driver contracts

OCC TokenService calls five operations on `SecretDriver` directly.

| Operation        | Required result                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `create`         | Store a new value at the reserved address without overwriting another value.                              |
| `withValue`      | Check ownership and pass the value to the trusted caller for this operation.                              |
| `update`         | Replace the owned value.                                                                                  |
| `compareAndSwap` | Replace only the expected current value atomically. A stale OAuth refresh cannot overwrite a newer grant. |
| `delete`         | Remove only the owned value. An absent value completes a retry.                                           |

Keep existing addresses, including the Installation's store identity marker.
TokenService derives each address from the Installation, its TokenService
instance and the exact Source or Client. Include the Namespace when the owner
has one. Preserve Client authority and purpose. The storage namespace does
not determine who can use the credential.

The Driver must verify ownership even if a create response was lost. If it
cannot establish ownership, it must refuse cleanup. Changing the selected
backend does not transfer existing credentials. Other TokenService owners
such as OpenShell keep their own storage. Compute still owns revision copies.

[Channel proxy delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
moves the last public Namespace Secret callback to a Source. Limit
`withValue` and `compareAndSwap` to TokenService addresses. No public caller
uses conditional replacement.

Two older callers still need different results from public Namespace Secrets.

- Deployment and Harness admission use `resolve` to verify a projection identity.
- Legacy egress uses `readCredentialInput` for an authoritative value and version.

Keep each read until its caller retires. Keep the Namespace Secret inputs to
`create`, `update` and `delete`, including the creation receipt. Neither read applies to Source
or Client addresses.

### API

No changes. Source and Client operations keep their existing authorization
and metadata responses. Public Namespace Secret retirement is a separate step.

### IAM

No changes.

### Database entities

No changes.

## Simplifications

Deleting the public inputs now would break active callers. Keeping the nested
store would require every new backend to implement a second interface for the
same operations. Use the existing owner identities to distinguish the inputs.
No visibility setting, new inventory or data copy is needed.

## Acceptance Criteria

- Start OCC against existing storage. Exercise Source use and Client rotation
  through TokenService. The same owner can read its values after restart.
- Reject stale replacement and access to another owner's material. Verify
  cleanup after an interrupted create without deleting a different object.
- Exercise a public Namespace Secret through its existing caller. Its API
  cannot list or read a Source or Client value.
