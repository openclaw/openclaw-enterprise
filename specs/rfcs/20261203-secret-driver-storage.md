---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Use one Secret Driver storage interface

**RFC-20261203-secret-driver-storage** · Created 2026-12-03

## Decision

An operator saves an OpenAI key as a Credential Source and selects it for a
dedicated Agent. The Console shows the Source. With the Kubernetes Secret
Driver, OCC TokenService stores the key in a Kubernetes Secret.

Today, the same operator must create a **public Namespace Secret** to
authenticate an upstream proxy. “Public” means authorized users can manage
the Secret separately in the Console and API. They can read its metadata,
but the value stays private.

**Retire the public Namespace Secret.** Operators can then select Sources
for both tasks. Administrators still manage Credential Clients through OCC.

The [original proposal](20261126-credential-source-consolidation.md#driver-contracts)
kept a separate storage interface for TokenService. Once the public resource
goes away, TokenService is the only caller. Give it one interface.
For the OpenAI key, the call changes from `driver.privateSecrets.withValue`
to `driver.withValue`. The Source, key and storage address stay the same.

OpenShell keeps the values in its Providers. Kubernetes Compute still creates
a separate Kubernetes Secret for each Agent revision that needs Gateway
credentials. Compute removes that copy after the revision’s Pods stop.

## What changes for users

- Keep existing Sources and Clients.
- Recreate old Namespace Secret credentials as Sources and update their
  bindings. OCC does not import old values.
- Keep Slack user and channel IDs directly in Configuration.

## Interface changes

<a id="final-driver-contract"></a>

### Driver contracts

Remove `privateSecrets` and `PrivateSecretStore` from the
[current contract](../../packages/contracts/src/drivers/secret/index.ts).
Keep five internal operations on `SecretDriver`.

| Operation        | What the Driver does                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `create`         | Store a value at the reserved address. Refuse to overwrite an existing value.                     |
| `withValue`      | Pass the value to a trusted server callback.                                                      |
| `update`         | Replace the value.                                                                                |
| `compareAndSwap` | Replace only the expected value, atomically. A late OAuth refresh cannot overwrite a newer grant. |
| `delete`         | Remove the value and confirm absence. A retry succeeds if it is already gone.                     |

Check ownership on every operation. For example, TokenService locates the
Support team’s key by Installation, TokenService instance, Namespace and
Source ID. A request for another Namespace cannot access it.

Keep the Installation’s store identity marker and existing addresses.
For a Client, use its ID and include its Namespace when present. Check the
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

The RFC can land now. Implementation follows [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413).
Each existing read has a different caller.

- **Remove `readCredentialInput`.** The legacy egress sender needs the value
  and its backend version together. Once #7413 removes that sender, delete
  the method, adapter code, registration checks and obsolete conformance cases.
- **Narrow `withValue`.** OCC uses this callback to read a public Secret for
  upstream proxy authentication. Once [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486)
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

TokenService already tracks the credential owner and version. It needs
only the value, so one read (`withValue`) suffices. The Driver needs no
visibility flag.

## Acceptance Criteria

- **Storage.** Exercise the five operations through TokenService. Reopen
  Source and Client values after restart. Reject a wrong owner and stale rotation.
- **User workflow.** Create and bind a Source through the Console and API.
  Verify that public Secret routes, grants, bindings, Driver inputs and
  creation results are gone.
- **Cleanup.** Retire a Namespace and an Agent revision. Retry an interrupted
  deletion. Check that an unconfirmed deletion blocks schema removal.
  Replacements and copies still in use must survive.
