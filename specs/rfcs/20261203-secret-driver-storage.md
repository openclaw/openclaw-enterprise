---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Use one Secret Driver storage interface

**RFC-20261203-secret-driver-storage** · Created 2026-12-03

## Decision

Retire the public Namespace Secret resource. Users select or create Credential
Sources in OCC. Administrators manage Credential Clients through OCC. Agents
bind Sources. No separate Secret inventory, API, IAM grants or direct Secret
bindings remain.

OCC TokenService still needs storage for the values it owns. The
[original proposal](20261126-credential-source-consolidation.md#driver-contracts)
kept a nested `privateSecrets` store. This amendment puts those operations
on `SecretDriver` and removes the duplicate interface.

**This RFC changes no runtime behavior.** The [current contract](../../packages/contracts/src/drivers/secret/index.ts)
still serves public Namespace Secrets and has the nested store. Implementation
follows legacy egress retirement in [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413).

## Final Driver contract

OCC TokenService calls five internal operations. Only `withValue` reads a value.

| Operation        | Required behavior                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `create`         | Store a new value at the reserved address. Refuse to overwrite an existing value.                          |
| `withValue`      | Verify ownership and pass the value to the trusted caller.                                                 |
| `update`         | Replace the owned value.                                                                                   |
| `compareAndSwap` | Replace the expected current value atomically. A stale OAuth refresh cannot overwrite a newer grant.       |
| `delete`         | Remove only the owned value. Confirm absence before completing cleanup. An absent value completes a retry. |

Keep the Installation's store identity marker and existing addresses.
TokenService derives each address from the Installation, its TokenService
instance and the exact Source or Client. Include the owner's Namespace when
present. Preserve Client purpose and authority. Refuse cleanup if ownership
is uncertain, including after a lost create response.

OpenShell keeps its Provider material. Compute still stages and retires
revision copies. Neither needs a public Namespace Secret.

## What must happen before removal

The RFC can land before any caller changes. Remove each obsolete operation
in the implementation once its last caller switches.

| Remove                                                       | Prerequisite                                                                                                                                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `readCredentialInput`                                        | [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) retires the legacy sender that needs a value and backend version together. Then remove the method, adapter code, registration checks and obsolete conformance fixtures. |
| Public `withValue` input                                     | [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486) moves authenticated channel egress to Sources. Then use the top-level callback for internal addresses only.                                                             |
| `resolve`                                                    | Configuration and Harness admission still verify Kubernetes object identity for direct projection. Move those callers to Sources. Settle the deferred Strands preview inputs before retiring their projection path.                        |
| Public create, update and delete inputs and creation receipt | Switch remaining callers, settle queued work and retire revisions with old bindings. Keep cleanup available until each original Driver confirms deletion.                                                                                  |

Users recreate legacy credentials as Sources. Do not import old values.
Keep ordinary Slack user and channel IDs in Configuration. Check redeployment
before an upgrade stops an affected Agent.

## Interface changes

### Driver contracts

Move Source and Client storage to the five operations above. Remove
`privateSecrets` and `PrivateSecretStore`. Keep any still-used public forms
only until their prerequisites are met.

### API

Switch Console, provisioning, import and repair callers. Stop new public
Secret writes and bindings. Retire the legacy inventory, CRUD and permission
routes, direct bindings and corresponding generated clients.

### IAM

Remove Secret permissions and grants. Keep exact Source, Client and target
authorization.

### Database entities

Discard each old public value through its original Driver using the recorded
backend identity. If deletion is uncertain, retain the record for retry and
block schema removal. After cleanup, drop public Secret rows, dependent
references and constraints. Preserve audit history and internal material.

## Simplifications

Once legacy egress and projection retire, TokenService already knows the
owner and logical credential version. One trusted read suffices. No second
store or visibility flag is needed.

## Acceptance Criteria

- Reopen existing Source and Client material after restart. Refuse a wrong
  owner and stale rotation. Retry interrupted cleanup without deleting a
  replacement. An unconfirmed deletion must block schema removal.
- Verify Source creation and binding through the Console and API. Exercise
  Namespace teardown and revision cleanup. Preserve independent delivery copies
  until their owning component retires them.
- Verify that only the five internal operations remain. No public Namespace
  Secret route, grant, stored binding, Driver input or creation receipt remains.
