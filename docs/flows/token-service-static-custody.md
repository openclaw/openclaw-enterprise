---
created: "2026-11-20"
updated: 2026-12-18
last_updated_session: authoring-run/a772afce-cca4-457f-8b3c-20bcccecc035
---

# Managed static credential source custody flow

## Overview

A caller enrolls a credential through the authenticated Namespace Source API. The selected TokenService creates and owns the CredentialSource and its credential. OpenClaw Control Plane (OCC) authorizes requests and governs IAM, Agent bindings, destination policy, and audit. This flow covers Source custody; the [credential lifecycle flow](credential-source-lifecycle.md#3-bind-and-admit-an-agent-revision) owns staged Agent admission and delivery.

## Entry Points

- Trigger: Source POST with write-only `secret`, exact GET or PATCH, Namespace list, or exact DELETE.
- Source: `apps/controller/src/http/credential-sources.ts:credentialSourceHandlers`
- Source: `packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`
- Source: `apps/controller/src/drivers/token-service/occ/driver.ts:createSource`
- Permissions: collection `credential_source:create`; exact Source `read`, `update`, or `delete`. Listing requires Namespace `read` and filters by exact Source `read`.
- Context: a ready Namespace for enrollment and a selected TokenService instance for credential operations. Metadata reads do not require TokenService availability.

## Flow

```mermaid
graph TD
  A["<b>Source API</b><br/>Write-only credential"] --> B["<b>OCC</b><br/>Authorize and audit request"]
  B --> C["<b>TokenService</b><br/>Create Source and credential"]
  C -->|commit ready Source| D["<b>OCC</b><br/>Grant creator and audit separately"]
  C -->|uncertain custody write| E["<b>Partial outcome</b><br/>Source or orphaned material remains"]
  D --> F["<b>Source API</b><br/>Sanitized metadata"]
  D -->|completion fails| E
  F -->|GET, list, policy PATCH| J["<b>OCC</b><br/>Read metadata or update unbound policy"]
  F -->|credential PATCH| G["<b>TokenService</b><br/>Commit new credential"]
  G -->|repository token| R["<b>Worker</b><br/>Renew per-revision Provider"]
  G -->|other Source, Proxy selected| L["<b>Credential Proxy</b><br/>Handle Source update"]
  L -->|delivery fails| M["<b>Delivery failure</b><br/>New credential remains"]
  F -->|DELETE, unreferenced| K["<b>OCC</b><br/>Commit deleting and intent"]
  K -->|other Source, Proxy selected| N["<b>Credential Proxy</b><br/>Retire delivery copy"]
  K -->|Git copies retired or no Proxy selected| H
  N -->|success| H["<b>TokenService</b><br/>Remove Source and material"]
  N -->|failure, custody remains| I["<b>Retirement unconfirmed</b><br/>Retry if Source remains"]
  H -->|uncertain removal| I
```

## Execution Trace

### 1. Select the owner

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`

At startup, OCC binds the selected TokenService instance to its store and
the PostgreSQL Source catalog. OCC reads the owning TokenService instance
from each Source record. No Namespace Secret lookup is needed. Changing the
selected Driver does not transfer credentials.

- OCC TokenService uses the selected [Secret Driver](../reference/drivers/secret.md#source-and-client-storage)
  directly. The API and Worker check the same store identity marker. TokenService
  passes the Installation ID and the Source address to `create`, `withValue`,
  `update` and `delete`. The address includes the owning Namespace.
- OpenShell TokenService uses its own Provider store. It binds the native
  resolver only when the matching Sandbox and Credential Proxy are present.

[Installation configuration](../../apps/controller/src/composition/installation-config.ts)
selects [VaultSecretDriver](../../apps/controller/src/drivers/secret/vault.ts)
for `vault-kv-v2`. When API and Worker access the store identity marker at
startup, the Driver authenticates with the projected Kubernetes token and
checks the KV v2 mount settings.

For OpenShell, [Namespace reconciliation](../../packages/occ/src/namespace-lifecycle.ts)
records the cleanup owner before [Workspace setup](../../apps/controller/src/backends/openshell/workspace.ts).
The Sandbox runs that step when selected. Otherwise TokenService runs it.
Teardown checks the saved owner even after the last credential retires.

### 2. Create the Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `apps/controller/src/drivers/token-service/occ/driver.ts:createSource`

Both Drivers use [`buildStaticSource`](../../apps/controller/src/drivers/token-service/source-metadata.ts)
to record the same nonsecret fields. Each Driver sets the creation time when it
saves the Source and stores the credential in its own backend.

The OCC Source manager authorizes the collection request, then checks the ready Namespace and approved provider preset. It commits registration intent and releases its locks before calling TokenService. TokenService assigns the Source ID, creates the canonical ready record and private credential in its own operation, commits its PostgreSQL transaction, and returns the Source. OCC uses the returned Source to commit creator IAM and completion audit separately. An operation admitted before IAM revocation may finish after revocation. The credential never enters public metadata, Namespace Secret references, logs, or audit details.

An uncertain private-store write can leave material without a Source record. A failure after TokenService commits can leave a Source without its creator grant or completion audit. POST reports failure; the committed request intent remains. The private store has no inventory operation.

PostgreSQL cannot roll back a write to Vault or Kubernetes. For an orphaned
Vault key, follow [manual recovery](../guides/vault-private-store.md#investigate-refused-or-uncertain-operations).

### 3. Read or update the Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `apps/controller/src/drivers/token-service/occ/driver.ts:updateSource`

After exact IAM authorization, OCC reads Source metadata directly from the shared PostgreSQL catalog. Namespace listing filters catalog records by exact Source read authority. These reads work when TokenService is unavailable; they do not resolve credentials or prove live credential readiness. Any request for a usable credential goes through TokenService. OCC separately validates `config.provider_preset`; a Source without an approved preset supplies no destination authority. An effective preset change requires an unbound Source and a separate request from credential replacement. OCC commits policy-only changes with the unbound check and audit in its own transaction.

For a credential change, OCC commits intent and releases its locks before it calls TokenService, including when an active staged Agent revision uses the Source. TokenService commits the new credential, then notifies the selected Credential Proxy with the exact Source reference and version. The notification contains no credential. The Proxy can resolve that Source through the same TokenService instance when it needs the value. The native Proxy updates an existing Provider; if no Provider exists, it returns without resolving or creating one. OCC records completion after the owner returns. If delivery fails, OCC audits the committed Source update and the `CREDENTIAL_DELIVERY_FAILED` outcome separately. The new credential remains in custody. Driver failures are sanitized before responses, logs, or audit.

For OCC-owned Sources on OpenShell, `notifyCredentialUpdated` calls
`listProviders` before it updates delivery copies. An invalid page token
stops that update after TokenService has committed the new credential.

The Vault Driver verifies the exact owner and reads the current key version.
Vault accepts the update only if that version is still current. If PostgreSQL
rolls back after Vault accepts the write, the next read can return the new value.

### 4. Retire the Source

`packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`, `apps/controller/src/drivers/token-service/occ/driver.ts:removeSource`

OCC authorizes exact DELETE, refuses blocking references, and commits `deleting` and retirement intent. It releases its locks before Driver calls. If a Proxy is selected, OCC asks it to retire the owned delivery copy and profile first. If that call fails, the Source stays `deleting` and TokenService keeps custody for a retry. After retirement succeeds, or when no Proxy is selected, TokenService locks the Namespace and Source in its own transaction, rechecks references, erases private material, and deletes the Source and its IAM bindings. TokenService returns the actual removed AccessBindings, and OCC records them in completion audit separately. An uncertain removal can leave `deleting` for retry. If TokenService commits before completion audit fails, the Source and its exact IAM bindings are gone. A retry can return `403` if the caller lost delete authority, or `404` if still authorized. Retirement intent remains.

For an OCC-owned Source with an existing OpenShell Workspace,
`apps/controller/src/drivers/credential-proxy/openshell/driver.ts:retireSource`
awaits `listProviders` and `listProviderProfiles` before deleting delivery copies.
`apps/controller/src/backends/openshell/gateway-client.ts:inventoryPageToken`
ends each list on an empty, null or omitted `next_page_token`. It rejects
repeated, whitespace-padded or other non-string tokens with `OpenShellGatewayFailure`.
The Source stays `deleting` for retry.

TokenService calls the selected Driver’s `delete` method once per static Source retirement attempt.
The Kubernetes Driver erases the value before the API requests deletion.
Vault replaces the credential with a marker that identifies its owner.
The Driver verifies that no older value remains. A retry can confirm the same
marker without another write.

### 5. Stop at the Agent delivery boundary

`packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`

A draft can bind a ready Source in its Namespace with the exact grants. For
native delivery, the Worker provisions the Sandbox and the Proxy attaches the
Provider before the Harness starts. For an [Embedded model](../reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw),
the [Worker](../../apps/controller/src/worker.ts) checks the revision, grants
and static Source around an operator read. Compute stages the value in the
revision Secret. The Provider stays in OpenShell when Compute removes the copy.

### 6. Loan and retire repository tokens

`apps/controller/src/drivers/credential-proxy/openshell/driver.ts:pushRepositoryToken`

Admission derives Git grants from the saved Agent selection and records one
copy for its revision in PostgreSQL. The Worker checks the current selection,
registry, Source and IAM before requesting a loan. The Proxy creates an inert
Provider before it obtains a token. It records the write before sending the
conditional update. OpenShell attaches the endpointless Provider to that
revision and supplies a placeholder to the Sandbox.

The renewal deadline comes from the authority check. Routine replacement commits
in TokenService and the next Worker renewal reads the new value. When the result
of a Provider write is unknown, the copy record blocks further writes and Source
replacement or deletion. During retirement, the Proxy confirms the Provider is
absent before it clears the record. TokenService removes custody after the
registry reference and all delivery copies are gone.

## Debugging and Verification

Run `node --test tests/integration/postgres-staged-agent-credential-binding.test.ts` with the [PostgreSQL test environment](../testing/postgresql.md#postgresql-test-environment). It exercises real Fastify routes, PostgreSQL application-role persistence, Native IAM, concrete TokenService custody, sanitized reads, updates, denial audit, retirement, and Agent draft binding. Source DELETE coverage uses the selected OpenShell Proxy and production gRPC client against a controlled loopback service. The Secret Driver's Kubernetes API transport is also controlled. This does not establish live Kubernetes storage, native OpenShell deletion, runtime delivery, or model execution.

See [Vault verification](../testing/vault.md) for custody, Gateway and Proxy checks.

## Related docs

- [Managed static Source reference](../reference/credential-sources/managed-static.md)
- [Credential source lifecycle](credential-source-lifecycle.md)
- [Agent draft admission](native-service-account-credential-delivery.md)
- [Driver selection](../reference/drivers/selection.md#supported-selections)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-18 11:49: Trace native OpenShell Git token custody and Provider writes. (authoring-run/a772afce-cca4-457f-8b3c-20bcccecc035 - a448eac9fd)
- 2026-12-16 11:45: Trace failed OpenShell inventory during Source updates and retirement. (authoring-run/0559520f-ae4e-4d23-9b0f-0dce8dc1c045 - e8b43e25c284bffb9fd7d8e2f4d9d970a4cca667)

- 2026-12-09 14:22: Trace native Vault version checks and the effect of a PostgreSQL rollback. (authoring-run/ed18f596-5f3e-40bf-aef6-6754e98a71cb - ca44c8f9f7b8a25e1d7696d0f6031f2d328222de)

- 2026-12-08 17:45: Trace the Vault Secret Driver and its receipt checks. (authoring-run/86d44b1e-e8eb-4c0c-806f-0b5e801ad8a0 - 77476ac691a0059d03f5fec824488fc5c2903ba1)

- 2026-12-07 08:51: Record that a repeated or padded provider inventory page fails Source retirement and leaves the Source deleting. (authoring-run/bd56724b-121c-488a-86fc-8683b73eaf14 - c16a93bb176db03cbc3d80a7cb6683330414e045)

- 2026-12-04 20:08: Trace Workspace ownership and Embedded startup without native attachment. (authoring-run/90646dab-8bfe-44f0-8ec0-f724552ef1ec - 3419b61ba44a048995c3f51d9510e5757dfc9bc4)

- 2026-12-04 18:33: Explain how OCC finds the Source owner after removing obsolete Namespace Secret links. (authoring-run/09e2669e-000c-4e54-bf93-a5adec2a067c - 5627ba0d5c251b992ccb77f853b3b4f49f9faac3)

- 2026-12-04 09:18: Trace the selected storage owner and the address OCC TokenService uses. (authoring-run/7da68317-7aca-421d-850a-0f9a8927ba74 - 327ce796f7ba2302759f79bed8789ee3392217b2)

- 2026-11-30 21:38: Add independent Vault custody and transaction-bound receipts. (authoring-run/0030610b-5a2d-4921-a07a-c3ca2a6ba52e - 3d50a534da03c0d897a935d193bba692583693f8)

- 2026-11-22 12:28: Retire the selected Proxy delivery copy before TokenService removes Source custody. (authoring-run/81ce6a62-aa40-44d2-8f4f-48c6b97428fc - 802c9adb9)

- 2026-11-22 12:16: Combine staged deployment with Source updates through the selected native Proxy. (authoring-run/c68f6f42-f163-4903-80e4-815e23cd470d - 403ad1bbacb79d2c504026c696a343d29bfa948a)

- 2026-11-21 21:55: Link staged Agent admission to its lifecycle owner. (01a1ec21-b384-7472-887f-945ae0ab16fc - 91de87598)

- 2026-11-21 21:33: Authorize Source creation in the manager and clarify DELETE retry authority. (authoring-run/7d36e4b0-9d69-4099-8f8b-50144697a78a - 930293d2b18205276dcd78aec52414e0c9fdc616)

- 2026-11-21 21:26: Finalize creator IAM and audit directly from the returned Source. (authoring-run/bcb909b1-f021-43ea-95b6-2a657e3d0ea4 - 5f52a10691de0b183726bb34698cd82a705f2254)

- 2026-11-21 21:14: Separate TokenService transactions from OCC admission, IAM, policy, and audit. (authoring-run/e9a8f5b4-f521-4f22-ab7b-1639413a47a4 - f7a5c4b60d7902f6d13a41faaf13386931648795)

- 2026-11-21 20:56: Read authorized Source metadata from the shared catalog and keep credential operations with TokenService. (authoring-run/d087964b-7e67-4a03-9579-11901c232afe - 5beb75a4bb840120f4676cfb26b41a51a0f84d7a)

- 2026-11-21 20:34: Describe TokenService-owned Source creation, observation, update, and retirement without an OCC reservation. (authoring-run/8bfb022d-2367-4ffc-b161-e5ea19cb7a80 - 55c444f3735a372e9f76a8f7e85a8ec4396ef7c7)

- 2026-11-21 11:54: Derive the managed dispatch and retirement fence from the TokenService timeout and focus the diagram on managed custody. (authoring-run/22722819-a3e4-4a6e-ae08-9e23bde479dd - 15794c3860bcf982b500774d8c700fbcd19aaf71)

- 2026-11-21 11:45: Point the public static Source lifecycle to its extracted Manager and Driver modules. (authoring-run/16cfa409-7c14-4f52-9167-3e897f919125 - 7533013d1061c433e27883818cf69f955239c43f)

- 2026-11-21 08:07: Focus the flow on the static custody lifecycle. (authoring-run/e7385b8d-4142-4c92-a621-97ae799ade24 - bd0cc5d3436f0882fbea9d1e0d647ac49ecf4a56)

- 2026-11-20 16:50: Correct PATCH lock ownership and return not found before owner selection on a DELETE retry after retirement. (authoring-run/9bb61048-2680-4355-9169-bd7a6dd316af - 00881f668ea8c2857f4e20ae562be7aa2d18a4da)

- 2026-11-20 16:18: Connect public enrollment, observation, update, and retirement to the selected Source owner; describe staged proof limits. (authoring-run/9bb61048-2680-4355-9169-bd7a6dd316af - 27b47ccbf7223c303b844af151c9712082380919)

- 2026-11-20 15:57: Require separate preset and custody changes to prevent partial authority updates. (authoring-run/3d03cbe0-452f-4e38-baa5-5098e9a89002 - 8094be8535ce7ac130fe9d5f766bb9309bded408)

- 2026-11-20 15:45: Describe OCC-owned provider preset approval and atomic metadata updates. (authoring-run/e2439242-c252-46cd-a0c0-40604e02ddc5 - 8f5b739756f9236e7ada9238a31a2b8ed6164667)

- 2026-11-20 15:38: Distinguish Agent draft admission from unavailable TokenService delivery. (authoring-run/922d4131-eefa-4719-8498-697c4e791e10 - fbbcd30f4a327a476e2135757713c06ebd921bac)

- 2026-11-20 07:27: Clarify source and material ownership, normal lifecycle, failure recovery, and staged caller limits. (authoring-run/8c4ffb5f-88b8-465b-8e80-8b9fe00ece27 - 37424ee93acd777b7358f8b09674a3bfe4e6e5c2)

- 2026-11-20 06:40: Describe generic static custody without provider or consumption metadata. (authoring-run/14d74b53-196d-48d9-acc2-99f736399ebd - 03953946b50d68a6f2fc69d41936db039d8bff2e)

- 2026-11-20 04:20: Document internal static custody and its serving boundary. (authoring-run/1a7c3a53-041d-40fe-bdea-664eca7f6d97 - edd728580)
