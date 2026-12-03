---
kind: reference/driver
---

# SecretDriver contract

## Overview

`SecretDriver` is the storage backend for OCC TokenService and existing
Namespace Secrets. OpenClaw Control Plane (OCC) owns the resource IDs,
authorization, and metadata that the API returns. The Driver verifies that
stored material belongs to the exact owner before it allows access. Compute
owns the separate workload delivery copies.

Trusted Installation YAML requires the bundled Kubernetes implementation,
including when Compute is SSH; delivery to SSH hosts is unsupported. Default
Compose without Installation YAML selects no Secret Driver. See
[Driver selection](selection.md) and the [Kubernetes implementation](kubernetes-secret.md).

## Interface

The [shared interface](../../../packages/contracts/src/drivers/secret/index.ts)
serves OCC TokenService and Namespace Secret bindings. TokenService uses
`create`, `withValue`, `update`, `compareAndSwap` and `delete` directly.
Only TokenService addresses support the value callback and conditional
replacement. Only Namespace Secrets support projection and the legacy
versioned read.

| Method                                    | Contract                                                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `create(identity, value)`                 | Store the value at the supplied owner address. A Namespace Secret registration also returns a backend reference.                    |
| `update(secret, value)`                   | Replace the value at the stored, owned backend identity. Returns no value and does not report delivery.                             |
| `delete(secret)`                          | Remove only the backend object belonging to this Secret. Returns no value.                                                          |
| `resolve(secret)`                         | Check live ownership and return only the reference safe to use for projection. Never return the value or substitute another object. |
| `compareAndSwap(secret, expected, value)` | Atomically replace a matching value. Return false if it differs or a concurrent write wins.                                         |
| `withValue(secret, use)`                  | Verify ownership, pass the current value to the trusted callback, and return its result.                                            |
| `readCredentialInput(input)`              | Optional. Legacy egress requires the authoritative Namespace Secret value and its version.                                          |

The current `SecretBackendRef` contains `namespaceName`, `name`, `key`, and
`uid`; these are internal metadata, never caller-selected locations. The public
`SecretMetadata` contains only `id`, `namespaceId`, `name`, and a platform `ref`.
OCC rejects empty values, NUL, invalid text, and values above 65,536 UTF-8 bytes.

For `readCredentialInput`, [`CredentialInputRead`](../../../packages/contracts/src/drivers/credential-proxy/index.ts)
supplies the stored `secret`, `retention: "none"`, and a `lifetime`. Honor its
`signal` and absolute `deadlineAt` across backend calls and retries. Return a
`VersionedSecretValue` with `value`, `version`, `authoritativeObservedAt`, and
optional `expiresAt`. Read each value from the authoritative store without
caching it. Kubernetes verifies the stored UID and returns the object's
`resourceVersion` as the version.

### Source and Client storage

OCC TokenService supplies an Installation ID and a stable address for each
[Source](../credential-sources.md) or [Client](../connection-templates.md).
The address identifies the TokenService instance and the exact owner, including
its Namespace when it has one. Kubernetes keeps these values in the
[Installation storage namespace](kubernetes-secret.md#tokenservice-private-custody).
This placement gives no Namespace Secret caller access to them.

The API creates or reads the store identity marker. The Worker reads it at
startup. Keep this marker and the existing addresses when updating the Driver.
Compare-and-swap protects OAuth rotation. On cleanup, verify ownership even
when a create response was lost. An absent value completes a deletion retry.

## Namespace Secret IAM

OCC authorizes creation on the Namespace's Secret collection.
`GET /namespaces/:namespaceId/secrets` requires Namespace `read` and returns
only Secrets on which the caller also has exact-resource `read`. An empty list
means no readable Secrets. Exact Secret reads, updates, and deletion require
`read`, `update`, and `delete`, respectively. Reads return metadata from OCC;
they do not call the Driver or return a value. Binding or assigning a Secret
also requires the caller to have `operate` on it. Deployment requires both the
deploying actor and the consuming Agent's ServicePrincipal to have `operate` on
each Secret. The worker rechecks access before delivery. Namespace membership,
possession of a reference, and backend permissions grant no OCC authority.
Secret references must belong to the target Namespace. Keep values out of
responses, Configuration, audit, and logs. A running version can still use an
older projected value.
For Slack directory lookup, the request names `sourceId` for a ready static
Credential Source in the same Namespace. OCC checks the target create or update
permission and exact Source `operate`, then rechecks permissions and Source
readiness before giving the token to the Channel Driver. The result never
contains the token. See [Agent channel directory lookup](../../flows/agent-channel-directory.md).

Backend permissions and encryption remain the operator's responsibility. See
[Secret binding permissions](../configuration/secrets.md) and [authorization](../authorization.md).

## Namespace Secret lifecycle

Startup constructs the selected Driver from trusted configuration. The shared
interface has no initializer or destructor; process shutdown does not delete
Secrets. OCC requires a ready Namespace for creation and updates; the current
projection path also requires the tenant infrastructure to be ready.

On creation, the Driver writes the value and OCC stores the returned identity.
OCC registers backend deletion for a known failed transaction; it does not do
so when the commit outcome is unknown. Updates overwrite the backend value: OCC
keeps no prior value for rollback, and success means stored, not delivered.
Deletion is refused with `409` while a Configuration, credential source, Agent
draft, selected version, pending deployment, or queued or running Agent
provisioning request still references the Secret. The message names each
referencing resource the caller may read, by kind and ID, as many as fit the
256-character message, and only counts the others. The exact Secret read lists
the same references as `consumers`; see
[Find a Secret's consumers](kubernetes-secret.md#find-a-secrets-consumers).
A failed provisioning request does not block
deletion; reading or retrying it then names the deleted Secret. Otherwise OCC calls the
Driver before removing its own record.

After the Installation selects another Secret Driver, Secrets stored through the
previous one keep their metadata, and exact reads still work. Updating or
deleting one fails with `503` and a message naming the fix, only after the grant,
lookup, and reference checks: create a new Secret through the selected driver and
bind it instead, or delete the old Secret once the Installation selects its
Driver again. OCC never calls a Driver that does not own the Secret.

Hosted Codex Plugin discovery uses a ready TokenService account Source.
Curated catalogs can support discovery without a credential. See
[Plugin discovery](plugin.md#selection-and-catalogs).

To admit a protected static source, OCC checks the caller's `operate` grant on
the exact Secret and uses the selected provider to validate the value returned
by `readCredentialInput`. For a protected request, OCC checks the Agent
ServicePrincipal's `operate` grant on the Credential Source. Before calling
the Secret Driver, OCC verifies the stored Driver ID and checks that the
selected provider is still current. The sender needs separate authorization
from OCC before it can dispatch the request. See the
[protected request flow](../../flows/credential-source-egress.md).

During deployment admission, the API asks `resolve` to verify that the current
backend identity still matches OCC's record. The Agent revision pins the Driver ID
and normalized binding, not the backend locator or secret bytes. The worker
later rechecks permissions and loads current OCC metadata; it does not call the
Secret Driver. Compute receives a temporary delivery reference. In the current
Kubernetes implementation, gateway bindings go only to the selected gateways;
model API keys go only to the Harness that executes the model.

## Limits

- No public value reads, version history, rollback, credential issuance, or general
  per-access broker. Workload delivery uses environment projection. Protected
  static requests keep credential material out of the workload.
- Updating a Secret does not restart workloads. Redeploy only intended running
  consumers through OCE to refresh projections for the Agent revision.
- Kubernetes is the only selectable implementation. Arbitrary installed Secret
  packages and SSH delivery are unsupported; selection alone does not enable them.

## Troubleshooting

| Symptom                                 | What to check                                                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Creation or update fails before storage | Confirm the Namespace is ready and the input meets the size and text rules.                                                                                             |
| Binding or deployment is denied         | Check the caller's exact Secret grant and, for deployment, the Agent ServicePrincipal's `operate` grant. Backend RBAC cannot replace either.                            |
| A Secret cannot be resolved             | Check the selected Driver, backend availability, and whether the original owned object still matches OCC's identity. Do not point OCC to a replacement object manually. |
| Updated credentials are not visible     | Revoke exposed credentials immediately. Follow the [delivery steps](kubernetes-secret.md#update-and-redeploy) and verify use of the replacement.                        |
| Deletion is rejected                    | For a `409` reference conflict, [clear blockers](kubernetes-secret.md#find-a-secrets-consumers). For a Driver mismatch (`503`), retry when its Driver is selected.      |

## Implementations

- [Kubernetes Secret Driver](kubernetes-secret.md): backend configuration,
  Kubernetes permissions, operator procedures, and diagnostics.

## Related

- [Agent Harness authentication](../agents.md#harness-authentication) and [Configuration Secret bindings](../configuration/secrets.md)
- [Secret storage and delivery flow](../../flows/secret-storage-and-delivery.md)
- [OCC Secret operations](../../../packages/occ/src/secret-operations.ts) and [worker delivery](../../../apps/controller/src/worker.ts)
