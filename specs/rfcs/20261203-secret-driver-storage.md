---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Use one Secret Driver storage interface

**RFC-20261203-secret-driver-storage** · Created 2026-12-03

## Decision

Retire the public Namespace Secret resource. Users manage Credential Sources
and administrators manage Credential Clients through OCC. The Console has one
Source inventory. Agents bind Sources. No separate Secret API, grants or
direct Secret bindings remain.

The final `SecretDriver` has **five internal operations**. OCC TokenService
calls them directly. This replaces the [original proposal](20261126-credential-source-consolidation.md#driver-contracts)
to keep `privateSecrets`. The final Driver also drops `resolve`,
`readCredentialInput`, all public Secret inputs and the public creation receipt.

| Operation        | What the Driver does                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `create`         | Store a new value at the reserved address. Refuse to overwrite an existing value.                            |
| `withValue`      | Verify ownership and give the value to the trusted caller. This is the only value read.                      |
| `update`         | Replace the owned value.                                                                                     |
| `compareAndSwap` | Replace only the expected current value atomically, so a stale OAuth refresh cannot overwrite a newer grant. |
| `delete`         | Remove only the owned value. An absent value completes a retry.                                              |

Keep the Installation's store identity marker and existing addresses.
TokenService derives each address from the Installation, its TokenService
instance and the exact Source or Client. Include the owner's Namespace when
present. Preserve Client purpose and authority. Refuse cleanup if ownership
is uncertain, including after a lost create response.

OpenShell keeps its Provider material. Compute still stages and retires
revision copies. Neither needs a public Namespace Secret.

## What changes now

[Gateway and proxy delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
moves the last public `withValue` caller, authenticated channel egress, to a
Source. [This implementation](https://github.com/openclaw/openclaw-enterprise/pull/7939)
then removes `privateSecrets` and the duplicate store interface. Only internal
addresses can use `withValue` and `compareAndSwap`. Public Namespace Secrets
still work for the callers below.

## What must happen before removal

The [consolidation plan](../plans/20261126-credential-source-consolidation.md#remaining-retirement-work) tracks each removal.

| Remove                                                        | Prerequisite                                                                                                                                                                                                                |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readCredentialInput`                                         | Retire legacy egress in [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413). The legacy sender still needs the value and backend version together.                                                           |
| `resolve`                                                     | Move Configuration and Harness model credentials to Sources. Admission still verifies the Kubernetes object for direct Secret projection. Settle the deferred Strands preview inputs before removing their projection path. |
| Public inputs, creation receipt and Namespace Secret resource | Switch the remaining Console, API, provisioning and import callers. Settle queued work and retire revisions that use old bindings. Confirm cleanup before dropping records.                                                 |

Users recreate old credentials as Sources. Keep ordinary Slack user and
channel IDs in Configuration. Do not import old values. Use each public
record's original Driver and exact backend identity to discard its value.
If removal is uncertain, retain the record and block schema removal.

## Interface changes

### Driver contracts

The five operations above are the complete target. See the
[current contract](../../docs/reference/drivers/secret.md) for the temporary public inputs and reads.

### API

Unchanged in this step. At retirement, remove Namespace Secret CRUD, permission
routes, direct bindings, generated clients for those routes and the legacy Console inventory.

### IAM

Unchanged in this step. At retirement, remove Secret permissions and grants.
Keep exact Source and Client authorization.

### Database entities

Unchanged in this step. After cleanup, remove public Secret rows, dependent
references and constraints. Preserve historical audit and internal custody.

## Simplifications

One read suffices once projection and legacy egress retire. TokenService
already knows the owner and logical credential version. A second store,
visibility flag or inventory would duplicate that state.

## Acceptance Criteria

- **This step.** Reopen existing Source and Client material. Reject a wrong
  owner and stale rotation. Retry interrupted cleanup safely. Verify public
  projection and legacy egress still work without exposing internal material.
- **Final removal.** Verify the Console and API support Source creation and
  binding without public Secrets. Check that no Namespace Secret route, grant,
  stored binding, Driver input or receipt remains. Remove both extra reads. Exercise rotation and
  revision cleanup. An unconfirmed deletion must block removal.
