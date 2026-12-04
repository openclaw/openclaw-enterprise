---
kind: reference/driver
---

# ServiceAccountDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`capability`](#property-capability)
  - [`implementation`](#property-implementation)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
- [Methods](#methods)
  - [`create`](#method-create)
  - [`createCredential`](#method-create-credential)
  - [`delete`](#method-delete)

## Overview

OpenClaw Control Plane (OCC) calls the optional ServiceAccount Driver to manage an upstream account.
When an operator requests a token, the Driver enrolls it with TokenService.
OCC returns the Credential Source ID. A Dedicated Codex Agent can
[use that Source](../credential-sources.md#use-a-codex-pat-source).

Without this Driver, OCC can create a local account but cannot issue a token.

## Interface

[OCC account operations](../../../packages/occ/src/service-account-operations.ts)
call the [ServiceAccountDriver interface](../../../packages/contracts/src/drivers/service-account/index.ts).
Its properties come from the [shared Driver contract](../../../packages/contracts/src/drivers/index.ts).

### Properties

| Property                                                                 | Requirement | Value and meaning                                       |
| ------------------------------------------------------------------------ | ----------- | ------------------------------------------------------- |
| <a id="property-id"></a>`id`                                             | Required    | Selected Driver ID. It must match the Backend member.   |
| <a id="property-capability"></a>`capability`                             | Required    | `service_account`                                       |
| <a id="property-implementation"></a>`implementation`                     | Required    | Implementation name. The bundled Driver uses `chatgpt`. |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`     | Optional    | Compute callbacks. The bundled Driver omits them.       |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks` | Optional    | Namespace callbacks. The bundled Driver omits them.     |

### Methods

<a id="operations-and-credential-boundary"></a>

| Method                                                           | Requirement | Caller and behavior                                                                                  |
| ---------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| <a id="method-create"></a>`create(account)`                      | Required    | OCC requests an upstream account. The Driver records its private identity without issuing a token.   |
| <a id="method-create-credential"></a>`createCredential(account)` | Required    | OCC requests a token for that account. The Driver returns the enrolled Source ID as a string.        |
| <a id="method-delete"></a>`delete(account)`                      | Required    | OCC requests removal. The Driver revokes the issued token and deletes the matching upstream account. |

## IAM

OCC checks [account permissions](../service-accounts.md#account-ownership-and-authorization)
before the Driver contacts the issuer. Issuance requires `update` on the exact
account and permission to create Sources in its Namespace. A caller needs
`operate` on the Source to use it. The ordinary account response excludes
provider IDs and token values.

## Lifecycle

```mermaid
sequenceDiagram
    participant OCC
    participant D as Account Driver
    participant I as Issuer
    participant T as TokenService
    OCC->>D: Issue for an existing account
    D->>I: Request token
    I-->>D: Token and private issuer ID
    D->>T: Enroll static codex-pat Source
    T-->>D: Source ID
    D-->>OCC: Source ID
    OCC->>OCC: Check Source, grant access and save ID
```

OCC checks that the selected TokenService owns the ready Source in the same
Namespace. On confirmed enrollment or finalization failure, the Driver tries
to revoke the token before it removes any new Source. If the issuer refuses,
OCC keeps the issuer ID and any enrolled Source so account deletion can retry
revocation.

Direct account references in Agent drafts, active revisions, pending deployments
or provisioning requests can block deletion. An Agent that uses the Source
can lose access when the operator deletes the account. The operator retires
the Source separately. See the [account flow](../../flows/service-account-driver-credential-delivery.md).

## Configuration

At startup OCC checks the Installation's [Driver selection](selection.md)
against its [Backend settings](../backends.md#installation-configuration).
The API initializes the issuer client. The Worker receives only Backend metadata.
There are no shared settings beyond Driver selection.

## Limits

Each account can issue one token. The interface has no refresh, rotation
or independent token deletion method. Agents do not switch to another key
when a token expires. The Installation cannot load an arbitrary Driver package.

## Troubleshooting

| Symptom                      | Check                                                      | Recovery and expected result                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account has no Source ID     | Did the operator request issuance after creation?          | [Issue a token](../../guides/integrations/chatgpt.md). Success returns `credentialSourceId`.                                                                                                          |
| Issuance fails               | Check the grants, Backend, issuer access and TokenService. | Check [issuance status](../service-accounts.md#failures-and-current-limitations) before retrying. Reuse an existing Source if issuance succeeded.                                                     |
| Deletion fails               | Check direct account references and the original Backend.  | Clear references or let provisioning finish. Restore the Backend for revocation. Without a Backend, [forced deletion](../service-accounts.md#force-delete-when-the-backend-is-gone) skips revocation. |
| Token expired or was revoked | Identify Agents that use its Source.                       | Issue a token for a new account, bind the new Source and redeploy.                                                                                                                                    |

## Implementations

### Bundled ChatGPT implementation

The [ChatGPT Driver](../../../apps/controller/src/drivers/service-account/chatgpt.ts)
requires a matching `type: chatgpt` Backend and an empty Driver configuration.
It records the private account mapping in PostgreSQL. Issuance and deletion
check the Backend, Driver and workspace against that mapping.

## Related

- [Service accounts](../service-accounts.md)
- [Configure the ChatGPT Backend](../../guides/integrations/chatgpt.md)
