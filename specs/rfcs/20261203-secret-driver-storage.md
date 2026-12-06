---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Use one Secret Driver storage interface

**RFC-20261203-secret-driver-storage** · Created 2026-12-03

[#8190](https://github.com/openclaw/openclaw-enterprise/pull/8190) moves Source and Client
storage to the [Secret Driver](../../docs/reference/drivers/secret.md) and removes
`privateSecrets` and `readCredentialInput`.
With [Channel proxy accounts](https://github.com/openclaw/openclaw-enterprise/pull/8150)
using Sources, `withValue` now accepts only internal TokenService addresses.
The [remaining callers](../plans/20261126-credential-source-consolidation.md#remaining-work)
still need public Namespace Secrets and `resolve`.

## Decision

The [earlier RFC](20261126-credential-source-consolidation.md#driver-contracts)
already proposes replacing user-managed Namespace Secrets with Credential
Sources. It keeps a separate storage interface for TokenService.

**Use the five existing `SecretDriver` methods for Source and Client
storage.** Adapt them to accept the internal addresses TokenService already
uses. Then remove the duplicate `SecretDriver.privateSecrets` interface.
Keep the marker that identifies the Installation’s store.

For example, an operator saves an OpenAI key as a Source and selects it for
a dedicated Agent. The Console shows the Source. With the Kubernetes Secret
Driver, OCC TokenService stores the key in a Kubernetes Secret. To read it,
TokenService switches from `driver.privateSecrets.withValue` to
`driver.withValue`. The Source, key and storage address stay the same.

Today, the operator still needs a **public Namespace Secret** for upstream
proxy authentication. “Public” means authorized users can manage it as a
separate Console and API resource. They can read only its metadata there.
OCC can still deliver the value to authorized recipients.

OpenShell keeps the values in its Providers. Kubernetes Compute still creates
a separate Kubernetes Secret for each Agent revision that needs Gateway
credentials. Compute removes that copy after the revision’s Pods stop.

## What changes for users

- Keep existing Sources and continue to manage Credential Clients through OCC.
- Recreate old Namespace Secret credentials as Sources and update their
  bindings. OCC does not import old values.
- Keep Slack user and channel IDs directly in Configuration.

## Interface changes

<a id="final-driver-contract"></a>

### Driver contracts

The [current contract](../../packages/contracts/src/drivers/secret/index.ts)
declares these methods on both `SecretDriver` and `PrivateSecretStore`.
Keep them on `SecretDriver` and delete `PrivateSecretStore`.

| Operation        | What the Driver does                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `create`         | Store a value at the reserved address. Refuse to overwrite an existing value.                     |
| `withValue`      | Pass the value to a trusted server callback.                                                      |
| `update`         | Replace the value.                                                                                |
| `compareAndSwap` | Replace only the expected value, atomically. A late OAuth refresh cannot overwrite a newer grant. |
| `delete`         | Remove the value and confirm absence. A retry succeeds if it is already gone.                     |

Check ownership on every operation. For example, TokenService locates the
OpenAI key by Installation, TokenService instance, Namespace and
Source ID. A request for another Namespace cannot access it.

For a Client, use its existing address, including the Client ID and its
Namespace when present. Check the
Client’s purpose and its OAuth issuer or GitHub App ID.

### API

Move Console, provisioning, import and repair callers to Sources. Remove the
Secret inventory, management and permission routes, direct Secret bindings
and corresponding generated clients.

### IAM

Remove Secret permissions and grants. Keep authorization for each specific
Source, Client and target.

### Database entities

After [cleanup](#clean-up-old-values), drop public Secret
records, references and constraints. Preserve audit history and internal values.

## What must happen before removal

This RFC changes no runtime behavior. Each read can change when its last
caller moves.

- **Remove `readCredentialInput`.** [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413)
  removed the legacy egress sender, the last caller that needed a value and
  its backend version together. We can now delete the method, adapter code,
  registration checks and obsolete conformance cases.
- **Narrow `withValue`.** OCC still reads a public Namespace Secret for
  upstream Channel proxy authentication. Once [#8150](https://github.com/openclaw/openclaw-enterprise/pull/8150)
  moves that caller to Sources, accept only internal TokenService addresses.
- **Remove `resolve`.** OCC uses it to verify the exact Kubernetes Secret a
  Pod will reference by name. It returns the reference without the value.
  Wait until Configuration and Harness callers use Sources and the deferred
  Strands preview no longer needs this path.

### Clean up old values

1. Switch remaining callers. Stop new public Secret writes and bindings.
   Before an upgrade stops an Agent, check that it can deploy again. Finish
   queued work and retire revisions that use old bindings.
2. Ask each original Driver to delete its old values. Match the backend
   identity recorded at creation. Never delete a replacement.
3. If ownership or deletion is uncertain, keep the record for retry and
   block schema removal. A lost create response alone does not prove ownership.
4. After confirmed cleanup, remove the public create, update and delete
   inputs and the backend reference returned by public creation.

## Simplifications

TokenService stores the OpenAI key and its credential version together.
One `withValue` call can read both. There is no need for a separate read
of the storage backend’s version or a flag that marks each value as public
or private.

## Acceptance Criteria

- **Storage.** Exercise the five operations through TokenService. Reopen
  Source and Client values after restart. Reject a wrong owner and stale rotation.
- **User workflow.** Create and bind a Source through the Console and API.
  Verify that public Namespace Secret routes, grants and bindings are gone.
  The Driver must no longer accept public Secret inputs or return a backend
  reference for public Secret creation.
- **Cleanup.** Retire a Namespace and an Agent revision. Retry an interrupted
  deletion. Check that an unconfirmed deletion blocks schema removal.
  Replacements and copies still in use must survive.
