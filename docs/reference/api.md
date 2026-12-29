---
tags: [nolimit]
---

# Development OCC API reference

<!-- Generated from packages/contracts/openapi/occ-api.openapi.json. Do not edit directly. -->

Version `0.1.0`; OpenAPI `3.1.0`.

This reference is generated from the
[checked-in OpenAPI contract](../../packages/contracts/openapi/occ-api.openapi.json).
Run `pnpm openapi:generate` after changing an API route or schema;
`pnpm openapi:check` verifies the generated contract, this reference,
and the [API cheat sheet](cheatsheets/api.md).

The exported contract comes from the development-enabled OCC app, which is
why the generated title is `Development OCC API`. Use
`POST /installation/bootstrap` only for development or bootstrap flows
that create the first Installation; production bootstraps through the
[Helm initialization Job](../guides/deploy/production-installation.md#provision-system-secrets-and-install)
before serving requests.
After bootstrap, production uses the same authenticated controller resource
operations through the selected Drivers and settings described in
[settings](settings.md).

See [authentication](authentication.md) for supported credentials and their scope.

## Table of contents

- [Error responses](#error-responses)
- [Resources](#resources)
- [Operations](#operations)
- [Shared schemas](#shared-schemas)

## Error responses

OCC errors use the following envelope. Agent HTTP chat also passes through
native error responses, including SSE error events after HTTP `200`.
Each operation lists its supported status codes.
A NUL character or an unpaired UTF-16 surrogate in any request body string,
object key or path parameter is refused with `400 INVALID_REQUEST`.
Agent HTTP chat bodies bypass this persisted-text validation because OCC
does not store their content; path parameters still use it.
The depth limit is 24 levels below the JSON body root.
Within its 448 KiB body limit, Agent create preflight skips the `configuration`
wrapper when counting depth under `/configuration/values`, so those values
can reach the same depth as in a Configuration write.
A value beyond its depth limit is refused with `400 INVALID_REQUEST` and a
`TOO_DEEP` detail before JSON parsing.
Operations that take a request body list `413` and `415`. Any request whose
declared body size exceeds the route's limit is refused with
`413 PAYLOAD_TOO_LARGE`, and any POST, PUT, PATCH or DELETE request with a
body that is not JSON with `415 UNSUPPORTED_MEDIA_TYPE`, even on an
operation that takes no body. Gateway import preview is the exception: send
only the raw gzip backup as `application/gzip`, without Content-Encoding.
A query string sent to an operation that lists
no query parameters is refused with `400 INVALID_REQUEST`, except on the
sign-in, sign-out, session and provider operations under `/api/auth`, which
do not refuse one; most operations that take no body refuse a JSON body the
same way.
A detail path longer than 512 characters is cut to its leading whole
segments (or the start of a long first key, keeping whole `~0` and `~1`
escapes). When whole segments were dropped, a contract validation message
says that the cut path contains the offending field. To fit the
256-character message cap, a message cuts long paths (ending them with `…`)
and shows fewer problems before it cuts any problem wording; `details` keeps
the paths.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `error` | `object` | Yes | — |
| `error.code` | `"INVALID_REQUEST" or "UNAUTHENTICATED" or "FORBIDDEN" or "NOT_FOUND" or "METHOD_NOT_ALLOWED" or "INSTALLATION_EXISTS" or "RESOURCE_CONFLICT" or "AGENT_DELETING" or "NAMESPACE_NOT_READY" or "NAMESPACE_NOT_EMPTY" or "PAYLOAD_TOO_LARGE" or "UNSUPPORTED_MEDIA_TYPE" or "RATE_LIMITED" or "UNKNOWN_OUTCOME" or "NOT_IMPLEMENTED" or "INTERNAL_ERROR" or "DEPENDENCY_UNAVAILABLE" or "AUDIT_CAPACITY_EXCEEDED" or "CREDENTIAL_WITHDRAWAL_IN_PROGRESS" or "CREDENTIAL_ISSUANCE_FAILED" or "CREDENTIAL_TOKEN_UNSETTLED" or "REPOSITORY_GIT_SENDER_UNQUALIFIED" or "REPOSITORY_GIT_PROFILE_UNSUPPORTED" or "SERVICE_ACCOUNT_DRIVER_NOT_CONFIGURED" or "REPOSITORY_OPTIONS_UNAVAILABLE" or "MODEL_DISCOVERY_CREDENTIALS_REJECTED" or "MODEL_DISCOVERY_RATE_LIMITED" or "MODEL_DISCOVERY_UNAVAILABLE" or "MODEL_DISCOVERY_INVALID_RESPONSE" or "PLUGIN_DISCOVERY_CREDENTIALS_REJECTED" or "PLUGIN_DISCOVERY_RATE_LIMITED" or "PLUGIN_DISCOVERY_UNAVAILABLE" or "PLUGIN_DISCOVERY_INVALID_RESPONSE" or "CHANNEL_DIRECTORY_CREDENTIALS_REJECTED" or "CHANNEL_DIRECTORY_MISSING_SCOPE" or "CHANNEL_DIRECTORY_RATE_LIMITED" or "CHANNEL_DIRECTORY_INVALID_RESPONSE" or "CHANNEL_DIRECTORY_UNAVAILABLE" or "CHANNEL_CREDENTIAL_ROLE_MISMATCH" or "CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED" or "CHANNEL_CREDENTIAL_UNAVAILABLE" or "CHANNEL_CREDENTIAL_BINDING_REQUIRED" or "RUNTIME_LOGS_CURSOR_INVALID" or "RUNTIME_LOGS_POD_INVALID" or "RUNTIME_LOGS_SOURCE_UNAVAILABLE" or "NATIVE_ADMIN_RETURN_RATE_LIMITED" or "RUNTIME_LOGS_RATE_LIMITED" or "RUNTIME_LOGS_CLUSTER_RBAC" or "RUNTIME_LOGS_SANDBOX_NOT_FOUND" or "RUNTIME_LOGS_UNAVAILABLE" or "RUNTIME_LOGS_AUDIT_UNAVAILABLE" or "RUNTIME_LOGS_TIMEOUT" or "RUNTIME_CREDENTIALS_CLUSTER_RBAC"` | Yes | — |
| `error.details` | `array<object>` | No | max items: 32 |
| `error.details[].code` | `"REQUIRED" or "UNKNOWN_FIELD" or "INVALID_TYPE" or "INVALID_FORMAT" or "INVALID_VALUE" or "TOO_LONG" or "TOO_DEEP" or "INVALID_RANGE" or "OUTSIDE_CEILING"` | Yes | — |
| `error.details[].message` | `string` | No | max length: 512 |
| `error.details[].path` | `string` | Yes | max length: 512; pattern: `^(?:/(?:[^~/]\|~0\|~1)*)*$` |
| `error.message` | `string` | Yes | min length: 1; max length: 256 |
| `error.reason` | `"revision_unavailable" or "message_unavailable"` | No | A 404 on audit message lookup identifies whether the Agent revision or the linked message is unavailable. |
| `error.remainingResources` | `array<object>` | No | max items: 7; Present for NAMESPACE_NOT_EMPTY. Each remaining resource kind reports its total count and up to 20 IDs, only of resources the caller can read. Pending Agent provisioning has no resource IDs. Remove the listed resources and retry to discover any others. |
| `error.remainingResources[].count` | `integer` | Yes | minimum: 0 |
| `error.remainingResources[].ids` | `array<string>` | Yes | max items: 20 |
| `error.remainingResources[].kind` | `string` | Yes | min length: 1; max length: 64 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

[Browse interactive examples in the API explorer](api-explorer.md).

## Resources

| Resource | Operations |
| --- | --- |
| [Authentication](#authentication) | 37 operations |
| [Backends](#backends) | 1 operation |
| [Connections](#connections) | 20 operations |
| [Installation](#installation) | 28 operations |
| [Namespaces](#namespaces) | 15 operations |
| [Agents](#agents) | 69 operations |
| [Agent deployments](#agent-deployments) | 4 operations |
| [Agent revisions](#agent-revisions) | 2 operations |
| [Configurations](#configurations) | 4 operations |
| [Credential sources](#credential-sources) | 6 operations |
| [IAM](#iam) | 11 operations |
| [Presets](#presets) | 5 operations |
| [Service accounts](#service-accounts) | 5 operations |

## Operations

<span id="authentication"></span>

### Authentication

| Operation | Summary |
| --- | --- |
| [`POST /api/auth/accounts`](#post-apiauthaccounts) | Create a local auth account as an Installation administrator |
| [`GET /api/auth/accounts/{userId}`](#get-apiauthaccountsuserid) | Inspect current human account state |
| [`POST /api/auth/accounts/{userId}/disable`](#post-apiauthaccountsuseriddisable) | Disable a human account |
| [`POST /api/auth/accounts/{userId}/enable`](#post-apiauthaccountsuseridenable) | Re-enable a disabled human account |
| [`POST /api/auth/accounts/{userId}/enrol`](#post-apiauthaccountsuseridenrol) | Enrol an existing account that activation skipped |
| [`POST /api/auth/accounts/{userId}/methods/{methodId}/detach`](#post-apiauthaccountsuseridmethodsmethodiddetach) | Detach an external sign-in identity from an account |
| [`POST /api/auth/accounts/{userId}/providers/google`](#post-apiauthaccountsuseridprovidersgoogle) | Attach an exact Google identity to an existing account |
| [`POST /api/auth/accounts/{userId}/providers/oidc`](#post-apiauthaccountsuseridprovidersoidc) | Attach an OIDC identity in single-provider flat mode |
| [`POST /api/auth/accounts/{userId}/providers/oidc/{providerKey}`](#post-apiauthaccountsuseridprovidersoidcproviderkey) | Attach an OIDC identity by provider key, issuer and client ID |
| [`POST /api/auth/accounts/{userId}/revoke`](#post-apiauthaccountsuseridrevoke) | Revoke all sessions for a human account |
| [`GET /api/auth/providers`](#get-apiauthproviders) | List configured browser sign-in methods |
| [`GET /api/auth/providers/google/callback`](#get-apiauthprovidersgooglecallback) | Complete an enrolled Google sign-in |
| [`POST /api/auth/providers/google/result`](#post-apiauthprovidersgoogleresult) | Confirm which session a Google sign-in created |
| [`POST /api/auth/providers/google/start`](#post-apiauthprovidersgooglestart) | Start Google sign-in for an enrolled account |
| [`GET /api/auth/providers/oidc/callback`](#get-apiauthprovidersoidccallback) | Complete an enrolled OIDC sign-in |
| [`POST /api/auth/providers/oidc/result`](#post-apiauthprovidersoidcresult) | Confirm which session an OIDC sign-in created |
| [`POST /api/auth/providers/oidc/start`](#post-apiauthprovidersoidcstart) | Start OIDC sign-in for an enrolled account |
| [`GET /api/auth/providers/oidc/{providerKey}/callback`](#get-apiauthprovidersoidcproviderkeycallback) | Complete an enrolled named OIDC sign-in |
| [`POST /api/auth/providers/oidc/{providerKey}/result`](#post-apiauthprovidersoidcproviderkeyresult) | Confirm which session a named OIDC sign-in created |
| [`POST /api/auth/providers/oidc/{providerKey}/start`](#post-apiauthprovidersoidcproviderkeystart) | Start named OIDC sign-in for an enrolled account |
| [`GET /api/auth/recovery`](#get-apiauthrecovery) | Inspect the recovery account designation |
| [`POST /api/auth/recovery`](#post-apiauthrecovery) | Move the recovery designation to another Installation administrator |
| [`GET /api/auth/scim`](#get-apiauthscim) | Inspect SCIM configuration and prerequisites |
| [`POST /api/auth/scim/disable`](#post-apiauthscimdisable) | Disable SCIM and resume the configured OIDC sign-in enrollment rules |
| [`POST /api/auth/scim/enable`](#post-apiauthscimenable) | Enable SCIM provisioning |
| [`POST /api/auth/scim/groups/disable`](#post-apiauthscimgroupsdisable) | Pause group synchronization and retain memberships |
| [`POST /api/auth/scim/groups/enable`](#post-apiauthscimgroupsenable) | Enable directory group synchronization |
| [`POST /api/auth/scim/token/issue`](#post-apiauthscimtokenissue) | Issue the first SCIM bearer token |
| [`POST /api/auth/scim/token/revoke`](#post-apiauthscimtokenrevoke) | Revoke the SCIM bearer token |
| [`POST /api/auth/scim/token/rotate`](#post-apiauthscimtokenrotate) | Rotate the SCIM bearer token |
| [`GET /api/auth/service-keys`](#get-apiauthservicekeys) | List service API key metadata for a ServicePrincipal |
| [`POST /api/auth/service-keys`](#post-apiauthservicekeys) | Issue a service API key |
| [`DELETE /api/auth/service-keys/{keyId}`](#delete-apiauthservicekeyskeyid) | Revoke a service API key |
| [`GET /api/auth/session`](#get-apiauthsession) | Inspect authentication without revealing session tokens |
| [`POST /api/auth/sign-in/email`](#post-apiauthsigninemail) | Sign in with email and password |
| [`POST /api/auth/sign-out`](#post-apiauthsignout) | Sign out of the current session |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/access-display-names`](#get-namespacesnamespaceidagentsagentidaccessdisplaynames) | Read human account display names for direct bindings to one Agent |

#### `POST /api/auth/accounts`

<span id="post-apiauthaccounts"></span>

Create a local auth account as an Installation administrator

**Operation ID:** `createAuthAccount`

**Permissions:** Requires administer permission on the Installation. Creates a Better Auth account and an explicit IAM Principal in one transaction. Supplying roleId also creates a binding to that existing IAM Role; omitting roleId creates no grants. Public signup remains disabled.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `email` | `string` | Yes | min length: 3; max length: 320 |
| `name` | `string` | No | min length: 1; max length: 200 |
| `password` | `string` | Yes | min length: 12; max length: 128 |
| `roleId` | `string` | No | min length: 1; max length: 200 |

Example request
```json
{
  "email": "admin@example.com",
  "name": "Documentation administrator",
  "password": "replace-with-a-unique-password"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `429` | Too many account creation requests; wait for Retry-After |
| `503` | Service Unavailable |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.email` | `string (email)` | Yes | — |
| `data.id` | `string` | Yes | — |
| `data.name` | `string` | Yes | — |
| `data.principalId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "email": "admin@example.com",
    "id": "user-docs-admin",
    "name": "Documentation administrator",
    "principalId": "principal-administrator"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/accounts/{userId}`

<span id="get-apiauthaccountsuserid"></span>

Inspect current human account state

**Operation ID:** `getAuthAccount`

**Permissions:** Requires a current human Native IAM Installation administrator and either the configured Origin or a same-origin browser fetch to the configured Console host. Returns guarded present state.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.disabled` | `boolean` | Yes | — |
| `data.methods` | `array<object>` | Yes | — |
| `data.methods[].methodId` | `string` | Yes | — |
| `data.methods[].providerId` | `string` | Yes | — |
| `data.methods[].subject` | `string` | Yes | — |
| `data.principalId` | `string` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `data.version` | `integer` | Yes | minimum: 1 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "disabled": false,
    "methods": [
      {
        "methodId": "method-password",
        "providerId": "credential",
        "subject": "user-docs-admin"
      }
    ],
    "principalId": "principal-administrator",
    "userId": "user-docs-admin",
    "version": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/disable`

<span id="post-apiauthaccountsuseriddisable"></span>

Disable a human account

**Operation ID:** `disableAuthAccount`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/enable`

<span id="post-apiauthaccountsuseridenable"></span>

Re-enable a disabled human account

**Operation ID:** `enableAuthAccount`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 2
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/enrol`

<span id="post-apiauthaccountsuseridenrol"></span>

Enrol an existing account that activation skipped

**Operation ID:** `enrolAuthAccount`

**Permissions:** Requires a current human Native IAM Installation administrator and trusted Origin. The account must already have its IAM Principal and exactly one password. Idempotent; enrolment grants no access beyond the account's existing IAM bindings.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.created` | `boolean` | Yes | — |
| `data.principalId` | `string` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `data.version` | `integer` | Yes | minimum: 1 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "created": true,
    "principalId": "principal-administrator",
    "userId": "user-docs-admin",
    "version": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/methods/{methodId}/detach`

<span id="post-apiauthaccountsuseridmethodsmethodiddetach"></span>

Detach an external sign-in identity from an account

**Operation ID:** `detachAuthMethod`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |
| `methodId` | path | `string` | Yes | min length: 1; max length: 200 | "method-password" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/providers/google`

<span id="post-apiauthaccountsuseridprovidersgoogle"></span>

Attach an exact Google identity to an existing account

**Operation ID:** `attachGoogleIdentity`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `subject` | `string` | Yes | pattern: `^[\x21-\x7E]{1,255}$` |

Example request
```json
{
  "expectedVersion": 1,
  "subject": "123456789012345678901"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/providers/oidc`

<span id="post-apiauthaccountsuseridprovidersoidc"></span>

Attach an OIDC identity in single-provider flat mode

**Operation ID:** `attachOidcIdentity`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request. In named mode this request returns 409 after authorization. Use `attachNamedOidcIdentity` with the expected issuer and client ID, even when the browser callback is unchanged.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `subject` | `string` | Yes | pattern: `^[\x21-\x7E]{1,255}$` |

Example request
```json
{
  "expectedVersion": 1,
  "subject": "provider-subject-docs-admin"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/providers/oidc/{providerKey}`

<span id="post-apiauthaccountsuseridprovidersoidcproviderkey"></span>

Attach an OIDC identity by provider key, issuer and client ID

**Operation ID:** `attachNamedOidcIdentity`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |
| `providerKey` | path | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,31}$` | "okta" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedClientId` | `string` | Yes | min length: 1; Exact client ID for this subject. Never send the client secret. |
| `expectedIssuer` | `string` | Yes | min length: 1; Exact issuer for this subject. A provider mismatch returns 409. |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `subject` | `string` | Yes | pattern: `^[\x21-\x7E]{1,255}$` |

Example request
```json
{
  "expectedClientId": "console",
  "expectedIssuer": "https://idp.example.test/",
  "expectedVersion": 1,
  "subject": "provider-subject-docs-admin"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/accounts/{userId}/revoke`

<span id="post-apiauthaccountsuseridrevoke"></span>

Revoke all sessions for a human account

**Operation ID:** `revokeAuthAccountSessions`

**Permissions:** Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `userId` | path | `string` | Yes | min length: 1; max length: 200 | "user-docs-admin" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/providers`

<span id="get-apiauthproviders"></span>

List configured browser sign-in methods

**Operation ID:** `getAuthProviders`

**Permissions:** List configured browser sign-in methods

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.google` | `boolean` | Yes | — |
| `data.oidc` | `boolean` | Yes | True when a provider uses `/api/auth/providers/oidc/start`. Check `oidcProviders` for named providers even when `oidc` is false. |
| `data.oidcProviders` | `array<object>` | No | min items: 1; max items: 8; Present when named OIDC providers are configured. Use this list for all OIDC buttons and each `route` under `/api/auth/providers/` for sign-in. An entry with `route` set to `oidc` describes the same provider as `oidcSignIn`. |
| `data.oidcProviders[].authorizationUrl` | `string (uri)` | Yes | — |
| `data.oidcProviders[].key` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,31}$` |
| `data.oidcProviders[].label` | `string` | Yes | min length: 1; max length: 40 |
| `data.oidcProviders[].route` | `string` | Yes | pattern: `^oidc(?:/[a-z][a-z0-9-]{0,31})?$` |
| `data.oidcSignIn` | `object` | No | Present when `oidc` is true. This object gives the button label and the authorization endpoint that the unkeyed start URL must use. |
| `data.oidcSignIn.authorizationUrl` | `string (uri)` | Yes | — |
| `data.oidcSignIn.label` | `string` | Yes | min length: 1; max length: 40 |
| `data.password` | `boolean` | Yes | False when password sign-in is recovery-only: ordinary accounts sign in with an external provider, and only the recovery account uses a password. |
| `data.sessionBinding` | `boolean` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "google": false,
    "oidc": false,
    "oidcProviders": [
      {
        "authorizationUrl": "https://idp.example.test/authorize",
        "key": "okta",
        "label": "Company SSO",
        "route": "oidc/okta"
      }
    ],
    "password": false,
    "sessionBinding": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/providers/google/callback`

<span id="get-apiauthprovidersgooglecallback"></span>

Complete an enrolled Google sign-in

**Operation ID:** `completeGoogleSignIn`

**Permissions:** Consumes the browser-bound attempt before provider exchange. Redirects to Console after session and audit commit or with a fixed failure classification.

##### Responses

| Status | Meaning |
| --- | --- |
| `302` | Redirect to Console |

#### `POST /api/auth/providers/google/result`

<span id="post-apiauthprovidersgoogleresult"></span>

Confirm which session a Google sign-in created

**Operation ID:** `confirmGoogleSignIn`

**Permissions:** Requires the configured browser Origin, the one-use login receipt cookie set by the callback, the matching attemptId and the session cookie that callback issued. Returns that session's sessionKey; never issues or extends a session.

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |

Example request
```json
{
  "attemptId": "example000000000000000000000000000000000000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.sessionKey` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "sessionKey": "example-session-binding-not-a-credential"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/providers/google/start`

<span id="post-apiauthprovidersgooglestart"></span>

Start Google sign-in for an enrolled account

**Operation ID:** `startGoogleSignIn`

**Permissions:** Requires the exact configured browser Origin and, when Sec-Fetch-Site is present, same-origin. Creates a one-use browser-bound login attempt and returns its public attemptId for the result exchange; does not create an account or grant access.

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `403` | Forbidden |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `data.url` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "attemptId": "example000000000000000000000000000000000000",
    "url": "https://accounts.google.com/o/oauth2/v2/auth?client_id=example&state=example-browser-bound-state"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/providers/oidc/callback`

<span id="get-apiauthprovidersoidccallback"></span>

Complete an enrolled OIDC sign-in

**Operation ID:** `completeOidcSignIn`

**Permissions:** Consumes the browser-bound attempt before provider exchange. Redirects to Console after session and audit commit or with a fixed failure classification.

##### Responses

| Status | Meaning |
| --- | --- |
| `302` | Redirect to Console |

#### `POST /api/auth/providers/oidc/result`

<span id="post-apiauthprovidersoidcresult"></span>

Confirm which session an OIDC sign-in created

**Operation ID:** `confirmOidcSignIn`

**Permissions:** Requires the configured browser Origin, the one-use login receipt cookie set by the callback, the matching attemptId and the session cookie that callback issued. Returns that session's sessionKey; never issues or extends a session.

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |

Example request
```json
{
  "attemptId": "example000000000000000000000000000000000000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.sessionKey` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "sessionKey": "example-session-binding-not-a-credential"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/providers/oidc/start`

<span id="post-apiauthprovidersoidcstart"></span>

Start OIDC sign-in for an enrolled account

**Operation ID:** `startOidcSignIn`

**Permissions:** Requires the exact configured browser Origin and, when Sec-Fetch-Site is present, same-origin. Creates a one-use browser-bound login attempt and returns its public attemptId for the result exchange; does not create an account or grant access.

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `403` | Forbidden |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `data.url` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "attemptId": "example000000000000000000000000000000000000",
    "url": "https://identity.example.com/authorize?client_id=example&state=example-browser-bound-state"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/providers/oidc/{providerKey}/callback`

<span id="get-apiauthprovidersoidcproviderkeycallback"></span>

Complete an enrolled named OIDC sign-in

**Operation ID:** `completeNamedOidcSignIn`

**Permissions:** Consumes the browser-bound attempt for the named OIDC provider before provider exchange. Redirects to Console after session and audit commit or with a fixed failure classification.

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `providerKey` | path | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,31}$` | "okta" |

##### Responses

| Status | Meaning |
| --- | --- |
| `302` | Redirect to Console |
| `400` | Bad Request |

#### `POST /api/auth/providers/oidc/{providerKey}/result`

<span id="post-apiauthprovidersoidcproviderkeyresult"></span>

Confirm which session a named OIDC sign-in created

**Operation ID:** `confirmNamedOidcSignIn`

**Permissions:** Requires the configured browser Origin, the one-use login receipt cookie set by the callback, the matching attemptId and the session cookie that callback issued. Returns that session's sessionKey; never issues or extends a session.

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `providerKey` | path | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,31}$` | "okta" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |

Example request
```json
{
  "attemptId": "example000000000000000000000000000000000000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.sessionKey` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "sessionKey": "example-session-binding-not-a-credential"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/providers/oidc/{providerKey}/start`

<span id="post-apiauthprovidersoidcproviderkeystart"></span>

Start named OIDC sign-in for an enrolled account

**Operation ID:** `startNamedOidcSignIn`

**Permissions:** Requires the exact configured browser Origin and, when Sec-Fetch-Site is present, same-origin. Creates a one-use browser-bound login attempt for the named OIDC provider and returns its public attemptId for the result exchange; does not create an account or grant access.

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `providerKey` | path | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,31}$` | "okta" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `429` | `RATE_LIMITED`. Wait a minute before trying again. |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.attemptId` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `data.url` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "attemptId": "example000000000000000000000000000000000000",
    "url": "https://idp.example.test/authorize?client_id=console&state=example-browser-bound-state"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/recovery`

<span id="get-apiauthrecovery"></span>

Inspect the recovery account designation

**Operation ID:** `getAuthRecovery`

**Permissions:** Requires a current human Native IAM Installation administrator and either the configured Origin or a same-origin browser fetch to the configured Console host. Returns the present designation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.methodId` | `string` | Yes | — |
| `data.principalId` | `string` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "methodId": "method-password",
    "principalId": "principal-administrator",
    "userId": "user-docs-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/recovery`

<span id="post-apiauthrecovery"></span>

Move the recovery designation to another Installation administrator

**Operation ID:** `replaceAuthRecovery`

**Permissions:** Requires a current human Native IAM Installation administrator and trusted Origin who holds every IAM grant of the current holder's Principal (else 403). The target must be an enrolled, enabled account with one password whose Principal administers the Installation. expectedCurrentUserId comes from the recovery read and expectedVersion from the target's account read. Commits state and audit together; an unknown outcome must be inspected without automatic retry.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedCurrentUserId` | `string` | Yes | min length: 1; max length: 200 |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `userId` | `string` | Yes | min length: 1; max length: 200 |

Example request
```json
{
  "expectedCurrentUserId": "user-docs-admin",
  "expectedVersion": 1,
  "userId": "user-recovery-admin"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.changed` | `boolean` | Yes | — |
| `data.methodId` | `string` | Yes | — |
| `data.principalId` | `string` | Yes | — |
| `data.userId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "changed": true,
    "methodId": "method-recovery-password",
    "principalId": "principal-recovery-administrator",
    "userId": "user-recovery-admin"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/scim`

<span id="get-apiauthscim"></span>

Inspect SCIM configuration and prerequisites

**Operation ID:** `getScimConfiguration`

**Permissions:** Requires the native IAM administer permission on the Installation. A human session requires the configured Origin or a same-origin browser fetch to the configured Console host. Also accepts an Installation-scoped key for a non-Agent ServicePrincipal. Returns status and the nonsecret OIDC reference. Never returns a bearer or digest.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `ScimConfigurationStatus` | Yes | — |
| `data.availability` | `object or object` | Yes | — |
| `data.baseUrl` | `string` | Yes | — |
| `data.capabilities` | `object` | Yes | — |
| `data.capabilities.groups` | `boolean` | Yes | — |
| `data.capabilities.users` | `true` | Yes | — |
| `data.configured` | `boolean` | Yes | — |
| `data.enabled` | `boolean` | Yes | — |
| `data.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.oidc` | `object or null` | Yes | — |
| `data.providerId` | `string or null` | Yes | — |
| `data.sourceId` | `string or null` | Yes | — |
| `data.token` | `object` | Yes | — |
| `data.token.active` | `boolean` | Yes | — |
| `data.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "availability": {
      "available": true
    },
    "baseUrl": "https://control.example.com/scim/v2",
    "capabilities": {
      "groups": false,
      "users": true
    },
    "configured": true,
    "enabled": true,
    "lastOperation": "issue",
    "oidc": {
      "clientId": "example-client",
      "displayName": "Example identity provider",
      "enrollment": {
        "assignGroups": true,
        "createAccount": true
      },
      "issuer": "https://identity.example.com"
    },
    "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "sourceId": "directory",
    "token": {
      "active": true,
      "generation": 1
    },
    "version": 2
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/disable`

<span id="post-apiauthscimdisable"></span>

Disable SCIM and resume the configured OIDC sign-in enrollment rules

**Operation ID:** `disableScim`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 3
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": false,
      "lastOperation": "disable",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": false,
        "generation": 3
      },
      "version": 4
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/enable`

<span id="post-apiauthscimenable"></span>

Enable SCIM provisioning

**Operation ID:** `enableScim`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 0
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "enable",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": false,
        "generation": 0
      },
      "version": 1
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/groups/disable`

<span id="post-apiauthscimgroupsdisable"></span>

Pause group synchronization and retain memberships

**Operation ID:** `disableScimGroups`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 3
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "groups.disable",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": true,
        "generation": 1
      },
      "version": 4
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/groups/enable`

<span id="post-apiauthscimgroupsenable"></span>

Enable directory group synchronization

**Operation ID:** `enableScimGroups`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 2
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": true,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "groups.enable",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": true,
        "generation": 1
      },
      "version": 3
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/token/issue`

<span id="post-apiauthscimtokenissue"></span>

Issue the first SCIM bearer token

**Operation ID:** `issueScimToken`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.bearer` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "bearer": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "issue",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": true,
        "generation": 1
      },
      "version": 2
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/token/revoke`

<span id="post-apiauthscimtokenrevoke"></span>

Revoke the SCIM bearer token

**Operation ID:** `revokeScimToken`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 2
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "revoke",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": false,
        "generation": 2
      },
      "version": 3
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/scim/token/rotate`

<span id="post-apiauthscimtokenrotate"></span>

Rotate the SCIM bearer token

**Operation ID:** `rotateScimToken`

**Permissions:** Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 0; maximum: 2147483647 |

Example request
```json
{
  "expectedVersion": 2
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.bearer` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `data.status` | `ScimConfigurationStatus` | Yes | — |
| `data.status.availability` | `object or object` | Yes | — |
| `data.status.baseUrl` | `string` | Yes | — |
| `data.status.capabilities` | `object` | Yes | — |
| `data.status.capabilities.groups` | `boolean` | Yes | — |
| `data.status.capabilities.users` | `true` | Yes | — |
| `data.status.configured` | `boolean` | Yes | — |
| `data.status.enabled` | `boolean` | Yes | — |
| `data.status.lastOperation` | `null or "enable" or "disable" or "issue" or "rotate" or "revoke" or "groups.enable" or "groups.disable"` | Yes | — |
| `data.status.oidc` | `object or null` | Yes | — |
| `data.status.providerId` | `string or null` | Yes | — |
| `data.status.sourceId` | `string or null` | Yes | — |
| `data.status.token` | `object` | Yes | — |
| `data.status.token.active` | `boolean` | Yes | — |
| `data.status.token.generation` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `data.status.version` | `integer` | Yes | minimum: 0; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "bearer": "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    "status": {
      "availability": {
        "available": true
      },
      "baseUrl": "https://control.example.com/scim/v2",
      "capabilities": {
        "groups": false,
        "users": true
      },
      "configured": true,
      "enabled": true,
      "lastOperation": "rotate",
      "oidc": {
        "clientId": "example-client",
        "displayName": "Example identity provider",
        "enrollment": {
          "assignGroups": true,
          "createAccount": true
        },
        "issuer": "https://identity.example.com"
      },
      "providerId": "oidc:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sourceId": "directory",
      "token": {
        "active": true,
        "generation": 2
      },
      "version": 3
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/service-keys`

<span id="get-apiauthservicekeys"></span>

List service API key metadata for a ServicePrincipal

**Operation ID:** `listServiceKeys`

**Permissions:** Requires a session or Installation-scoped service key with administer on the Installation. With no query, reports whether the selected IAM Driver supports service key management. To list stored key metadata, name an existing non-Agent ServicePrincipal and its exact Namespace, if scoped. The caller must hold every IAM grant of that ServicePrincipal. Each page returns up to 50 records with no credential values. Pass nextCursor as cursor with the same ServicePrincipal and Namespace to continue.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `servicePrincipalId` | query | `string` | No | min length: 1; max length: 200 | "principal-docs-agent" |
| `namespaceId` | query | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `cursor` | query | `string` | No | min length: 1; max length: 200 | "key-docs-automation" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.available` | `boolean` | Yes | — |
| `data.keys` | `array<object>` | Yes | — |
| `data.keys[].expiresAt` | `string (date-time)` | Yes | — |
| `data.keys[].id` | `string` | Yes | — |
| `data.keys[].name` | `string` | Yes | — |
| `data.keys[].namespaceId` | `string` | No | — |
| `data.keys[].servicePrincipalId` | `string` | Yes | — |
| `data.nextCursor` | `string` | No | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "available": true,
    "keys": [
      {
        "expiresAt": "2026-10-02T12:00:00.000Z",
        "id": "key-docs-automation",
        "name": "Documentation automation",
        "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
        "servicePrincipalId": "principal-docs-agent"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/service-keys`

<span id="post-apiauthservicekeys"></span>

Issue a service API key

**Operation ID:** `createServiceKey`

**Permissions:** Requires a session or Installation-scoped service key with administer on the Installation. Issues a Better Auth key for an existing non-Agent ServicePrincipal in its exact scope when the caller already holds every IAM grant of that ServicePrincipal at the same or a broader scope; creates no identity or IAM grant. The plaintext key is returned only here.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expiresIn` | `integer` | No | minimum: 86400; maximum: 31536000; Lifetime in seconds; defaults to 30 days. |
| `name` | `string` | Yes | min length: 1; max length: 32; pattern: `\S` |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |

Example request
```json
{
  "expiresIn": 86400,
  "name": "Documentation automation",
  "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
  "servicePrincipalId": "principal-docs-agent"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.expiresAt` | `string (date-time)` | Yes | — |
| `data.id` | `string` | Yes | — |
| `data.key` | `string` | Yes | — |
| `data.name` | `string` | Yes | — |
| `data.namespaceId` | `string` | No | — |
| `data.servicePrincipalId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "expiresAt": "2026-10-02T12:00:00.000Z",
    "id": "key-docs-automation",
    "key": "example-key-not-valid-for-authentication",
    "name": "Documentation automation",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /api/auth/service-keys/{keyId}`

<span id="delete-apiauthservicekeyskeyid"></span>

Revoke a service API key

**Operation ID:** `revokeServiceKey`

**Permissions:** Requires a session or Installation-scoped service key with administer on the Installation, plus every IAM grant of the key's ServicePrincipal, as for issuance. Deletes the stored Better Auth key; subsequent requests cannot authenticate with it.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `keyId` | path | `string` | Yes | min length: 1; max length: 200 | "key-docs-automation" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.id` | `string` | Yes | — |
| `data.revoked` | `true` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "id": "key-docs-automation",
    "revoked": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /api/auth/session`

<span id="get-apiauthsession"></span>

Inspect authentication without revealing session tokens

**Operation ID:** `getAuthSession`

**Permissions:** Returns authenticated status, public account identity, and a noncredential sessionKey that stays stable across reads and changes for a new session, or null without a valid session; session tokens and credentials are never returned.

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `null or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": null,
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/sign-in/email`

<span id="post-apiauthsigninemail"></span>

Sign in with email and password

**Operation ID:** `signInEmail`

**Permissions:** Authenticates a local account and issues a user session cookie. In both profiles, repeated failed attempts for one email, or from one client address behind a trusted proxy, spend the password budget and may return 429 once it is spent. A successful sign-in also sets an HttpOnly known-device cookie; later attempts for that email from the same browser spend the browser's own budget instead of the email's. The cookie never authenticates. An email with a NUL character or an unpaired UTF-16 surrogate is refused with 400 INVALID_REQUEST and spends budget like a rejected password; the password is not checked for either.

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `email` | `string` | Yes | min length: 3; max length: 320 |
| `password` | `string` | Yes | min length: 12; max length: 128 |

Example request
```json
{
  "email": "admin@example.com",
  "password": "replace-with-a-unique-password"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `429` | Too Many Requests |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.authenticated` | `true` | Yes | — |
| `data.sessionKey` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "authenticated": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /api/auth/sign-out`

<span id="post-apiauthsignout"></span>

Sign out of the current session

**Operation ID:** `signOut`

**Permissions:** Revokes the current user session cookie.

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `403` | Forbidden |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {},
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/access-display-names`

<span id="get-namespacesnamespaceidagentsagentidaccessdisplaynames"></span>

Read human account display names for direct bindings to one Agent

**Operation ID:** `listAgentAccountDisplayNames`

**Permissions:** Requires a current human Installation administrator, the trusted Console origin, and read access to the exact Namespace and Agent. Returns only stored display names keyed by Principal ID for human accounts with direct bindings to that Agent. Names are available with guarded human authentication; missing names are omitted.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].displayName` | `string` | Yes | — |
| `data[].principalId` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "displayName": "Morgan Chen",
      "principalId": "principal-administrator"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="backends"></span>

### Backends

| Operation | Summary |
| --- | --- |
| [`GET /backends`](#get-backends) | List configured Backends (experimental) |

#### `GET /backends`

<span id="get-backends"></span>

List configured Backends (experimental)

**Operation ID:** `listBackends`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].type` | `"chatgpt" or "github" or "openshell"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="connections"></span>

### Connections

| Operation | Summary |
| --- | --- |
| [`GET /connection-templates`](#get-connectiontemplates) | List all Installation-wide and Namespace-scoped connection templates |
| [`POST /connection-templates`](#post-connectiontemplates) | Create an Installation-wide or Namespace-scoped connection template |
| [`POST /connection-templates/discover`](#post-connectiontemplatesdiscover) | Read public MCP resource and authorization server metadata |
| [`DELETE /connection-templates/{connectionTemplateId}`](#delete-connectiontemplatesconnectiontemplateid) | Delete a connection template |
| [`GET /connection-templates/{connectionTemplateId}`](#get-connectiontemplatesconnectiontemplateid) | Get one connection template |
| [`PATCH /connection-templates/{connectionTemplateId}`](#patch-connectiontemplatesconnectiontemplateid) | Rename a connection template or create a version with updated settings |
| [`GET /credential-clients`](#get-credentialclients) | List registered credential clients |
| [`POST /credential-clients`](#post-credentialclients) | Register an OAuth or GitHub App credential client |
| [`POST /credential-clients/github-app/preview`](#post-credentialclientsgithubapppreview) | Verify a GitHub App and list installations before storing its key |
| [`DELETE /credential-clients/{credentialClientId}`](#delete-credentialclientscredentialclientid) | Delete an unused credential client |
| [`GET /credential-clients/{credentialClientId}/github-app/installations`](#get-credentialclientscredentialclientidgithubappinstallations) | Review GitHub installations for a registered App |
| [`PUT /credential-clients/{credentialClientId}/github-app/installations`](#put-credentialclientscredentialclientidgithubappinstallations) | Replace approved installations for a GitHub App Client |
| [`GET /credential-clients/{credentialClientId}/github-app/installations/{installationId}/repositories`](#get-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories) | Review available repositories and saved access for a GitHub installation |
| [`PUT /credential-clients/{credentialClientId}/github-app/installations/{installationId}/repositories`](#put-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories) | Edit Namespace grants for a Client or separately restrict repositories across Clients |
| [`POST /credential-clients/{credentialClientId}/rotate`](#post-credentialclientscredentialclientidrotate) | Rotate credential client private material |
| [`GET /namespaces/{namespaceId}/connection-templates`](#get-namespacesnamespaceidconnectiontemplates) | List connection templates available in this Namespace |
| [`POST /namespaces/{namespaceId}/connections`](#post-namespacesnamespaceidconnections) | Start consent for a reusable account in this Namespace |
| [`GET /namespaces/{namespaceId}/connections/oauth-clients`](#get-namespacesnamespaceidconnectionsoauthclients) | List OAuth clients eligible for a connection template in this Namespace |
| [`GET /oauth/callback`](#get-oauthcallback) | Complete a browser connection for the signed-in person who started it |
| [`GET /oauth/callback/{callbackId}`](#get-oauthcallbackcallbackid) | Complete a browser connection for the signed-in person who started it |

#### `GET /connection-templates`

<span id="get-connectiontemplates"></span>

List all Installation-wide and Namespace-scoped connection templates

**Operation ID:** `listConnectionTemplates`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<Connection template>` | Yes | — |
| `data[].createdAt` | `string` | Yes | — |
| `data[].current` | `OAuth connection template version or JWT Bearer template version or Template version (static key or Google workload identity)` | Yes | — |
| **`data[].current`: OAuth connection template version** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1 |
| `data[].current.destinations[].host` | `string` | Yes | — |
| `data[].current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data[].current.destinations[].path` | `string` | Yes | — |
| `data[].current.destinations[].port` | `integer` | Yes | — |
| `data[].current.mode` | `"oauth"` | Yes | — |
| `data[].current.oauthMetadata` | `object` | Yes | — |
| `data[].current.oauthMetadata.authorizationParameters` | `object<string, string>` | Yes | max properties: 32 |
| `data[].current.oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.configured` | `boolean` | Yes | Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent. |
| `data[].current.oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `data[].current.oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcp` | `object` | No | — |
| `data[].current.oauthMetadata.mcp.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcp.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcpServers` | `array<object>` | No | — |
| `data[].current.oauthMetadata.mcpServers[].requestedScopes` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.mcpServers[].resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `data[].current.oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed` | `object` | No | — |
| `data[].current.oauthMetadata.observed.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data[].current.oauthMetadata.observed.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.issuers` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.observed.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.requestedScopes` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.observed.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.resourceScopes` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.supportedScopes` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.redirectUri` | `string` | No | Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin. |
| `data[].current.oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `data[].current.oauthMetadata.setup` | `"manual" or "mcp_discovery"` | Yes | — |
| `data[].current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.useSharedCallback` | `boolean` | Yes | Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss. |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| **`data[].current`: JWT Bearer template version** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1 |
| `data[].current.destinations[].host` | `string` | Yes | — |
| `data[].current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data[].current.destinations[].path` | `string` | Yes | — |
| `data[].current.destinations[].port` | `integer` | Yes | — |
| `data[].current.mode` | `"oauth"` | Yes | — |
| `data[].current.oauthMetadata` | `object` | Yes | — |
| `data[].current.oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `data[].current.oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `data[].current.oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `data[].current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `data[].current.oauthMetadata.setup` | `"manual"` | Yes | — |
| `data[].current.oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `data[].current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| **`data[].current`: Template version (static key or Google workload identity)** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `data[].current.destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `data[].current.destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `data[].current.destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `data[].current.destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data[].current.mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data[].id` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "current": {
        "createdAt": "2026-10-01T12:00:00.000Z",
        "destinations": [
          {
            "host": "api.example.com",
            "path": "/profile",
            "port": 443
          }
        ],
        "mode": "oauth",
        "oauthMetadata": {
          "authorizationParameters": {},
          "authorizationUrl": "https://accounts.example.com/authorize",
          "configured": true,
          "grantType": "authorization_code",
          "issuer": "https://accounts.example.com",
          "redirectUri": "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
          "scopes": [
            "profile.read"
          ],
          "setup": "manual",
          "tokenUrl": "https://accounts.example.com/token",
          "useSharedCallback": false
        },
        "templateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
        "version": 2
      },
      "displayName": "Example account",
      "id": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /connection-templates`

<span id="post-connectiontemplates"></span>

Create an Installation-wide or Namespace-scoped connection template

**Operation ID:** `createConnectionTemplate`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Static key or Google workload identity (required fields: `displayName`, `mode`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

**Manual OAuth (required fields: `displayName`, `mode`, `oauthMetadata`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `destinations[].path` | `string` | No | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | No | minimum: 1; maximum: 65535 |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `mode` | `"oauth"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `oauthMetadata.setup` | `"manual"` | Yes | — |
| `oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.useSharedCallback` | `boolean` | No | default: false; Use /oauth/callback. Every authorization response, including errors, must then include an iss parameter that exactly matches the issuer. By default OCC derives the callback from the issuer, authorization URL and token URL. |

**JWT Bearer (required fields: `displayName`, `mode`, `oauthMetadata`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `destinations[].path` | `string` | No | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | No | minimum: 1; maximum: 65535 |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `mode` | `"oauth"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `oauthMetadata.setup` | `"manual"` | Yes | — |
| `oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |

**OAuth via MCP discovery (required fields: `displayName`, `mode`, `oauthMetadata`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `mode` | `"oauth"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `oauthMetadata.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.setup` | `"mcp_discovery"` | Yes | — |

**OAuth with multiple MCP servers (required fields: `displayName`, `mode`, `oauthMetadata`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `mode` | `"oauth"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.mcpServers` | `array<object>` | Yes | min items: 2; max items: 16; The Installation administrator approves these MCP servers to share an OAuth grant. A selected scope includes every server that lists it. Each selected server can receive the token with all granted scopes. |
| `oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.setup` | `"mcp_discovery"` | Yes | — |

Example request
```json
{
  "destinations": [
    {
      "host": "api.example.com",
      "path": "/profile",
      "port": 443
    }
  ],
  "displayName": "Example account",
  "mode": "oauth",
  "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
  "oauthMetadata": {
    "authorizationUrl": "https://accounts.example.com/authorize",
    "grantType": "authorization_code",
    "issuer": "https://accounts.example.com",
    "scopes": [
      "profile.read"
    ],
    "setup": "manual",
    "tokenUrl": "https://accounts.example.com/token"
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Connection template` | Yes | — |
| `data.createdAt` | `string` | Yes | — |
| `data.current` | `OAuth connection template version or JWT Bearer template version or Template version (static key or Google workload identity)` | Yes | — |
| **`data.current`: OAuth connection template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.authorizationParameters` | `object<string, string>` | Yes | max properties: 32 |
| `data.current.oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.configured` | `boolean` | Yes | Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent. |
| `data.current.oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `data.current.oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp` | `object` | No | — |
| `data.current.oauthMetadata.mcp.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers` | `array<object>` | No | — |
| `data.current.oauthMetadata.mcpServers[].requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.mcpServers[].resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `data.current.oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed` | `object` | No | — |
| `data.current.oauthMetadata.observed.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data.current.oauthMetadata.observed.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuers` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.resourceScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.supportedScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.redirectUri` | `string` | No | Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin. |
| `data.current.oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `data.current.oauthMetadata.setup` | `"manual" or "mcp_discovery"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.useSharedCallback` | `boolean` | Yes | Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss. |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: JWT Bearer template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `data.current.oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `data.current.oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `data.current.oauthMetadata.setup` | `"manual"` | Yes | — |
| `data.current.oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: Template version (static key or Google workload identity)** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `data.current.destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `data.current.destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `data.current.destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `data.current.destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.current.mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "current": {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "destinations": [
        {
          "host": "api.example.com",
          "path": "/profile",
          "port": 443
        }
      ],
      "mode": "oauth",
      "oauthMetadata": {
        "authorizationParameters": {},
        "authorizationUrl": "https://accounts.example.com/authorize",
        "configured": true,
        "grantType": "authorization_code",
        "issuer": "https://accounts.example.com",
        "redirectUri": "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
        "scopes": [
          "profile.read"
        ],
        "setup": "manual",
        "tokenUrl": "https://accounts.example.com/token",
        "useSharedCallback": false
      },
      "templateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "version": 1
    },
    "displayName": "Example account",
    "id": "ctp_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /connection-templates/discover`

<span id="post-connectiontemplatesdiscover"></span>

Read public MCP resource and authorization server metadata

**Operation ID:** `discoverConnectionTemplate`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |

Example request
```json
{
  "serverUrl": "https://tools.example.com/mcp"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.issuers` | `array<string>` | Yes | — |
| `data.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.requestedScopes` | `array<string>` | Yes | — |
| `data.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.resourceScopes` | `array<string>` | No | — |
| `data.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.supportedScopes` | `array<string>` | No | — |
| `data.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "authorizationUrl": "https://accounts.example.com/authorize",
    "issuer": "https://accounts.example.com",
    "issuers": [
      "https://accounts.example.com"
    ],
    "requestedScopes": [
      "profile.read"
    ],
    "resource": "https://tools.example.com/mcp",
    "resourceScopes": [
      "profile.read"
    ],
    "serverUrl": "https://tools.example.com/mcp",
    "tokenEndpointAuthMethods": [
      "client_secret_basic"
    ],
    "tokenUrl": "https://accounts.example.com/token"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /connection-templates/{connectionTemplateId}`

<span id="delete-connectiontemplatesconnectiontemplateid"></span>

Delete a connection template

**Operation ID:** `deleteConnectionTemplate`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `connectionTemplateId` | path | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ctp_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /connection-templates/{connectionTemplateId}`

<span id="get-connectiontemplatesconnectiontemplateid"></span>

Get one connection template

**Operation ID:** `getConnectionTemplate`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `connectionTemplateId` | path | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ctp_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Connection template` | Yes | — |
| `data.createdAt` | `string` | Yes | — |
| `data.current` | `OAuth connection template version or JWT Bearer template version or Template version (static key or Google workload identity)` | Yes | — |
| **`data.current`: OAuth connection template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.authorizationParameters` | `object<string, string>` | Yes | max properties: 32 |
| `data.current.oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.configured` | `boolean` | Yes | Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent. |
| `data.current.oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `data.current.oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp` | `object` | No | — |
| `data.current.oauthMetadata.mcp.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers` | `array<object>` | No | — |
| `data.current.oauthMetadata.mcpServers[].requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.mcpServers[].resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `data.current.oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed` | `object` | No | — |
| `data.current.oauthMetadata.observed.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data.current.oauthMetadata.observed.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuers` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.resourceScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.supportedScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.redirectUri` | `string` | No | Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin. |
| `data.current.oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `data.current.oauthMetadata.setup` | `"manual" or "mcp_discovery"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.useSharedCallback` | `boolean` | Yes | Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss. |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: JWT Bearer template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `data.current.oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `data.current.oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `data.current.oauthMetadata.setup` | `"manual"` | Yes | — |
| `data.current.oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: Template version (static key or Google workload identity)** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `data.current.destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `data.current.destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `data.current.destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `data.current.destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.current.mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "current": {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "destinations": [
        {
          "host": "api.example.com",
          "path": "/profile",
          "port": 443
        }
      ],
      "mode": "oauth",
      "oauthMetadata": {
        "authorizationParameters": {},
        "authorizationUrl": "https://accounts.example.com/authorize",
        "configured": true,
        "grantType": "authorization_code",
        "issuer": "https://accounts.example.com",
        "redirectUri": "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
        "scopes": [
          "profile.read"
        ],
        "setup": "manual",
        "tokenUrl": "https://accounts.example.com/token",
        "useSharedCallback": false
      },
      "templateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "version": 2
    },
    "displayName": "Example account",
    "id": "ctp_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /connection-templates/{connectionTemplateId}`

<span id="patch-connectiontemplatesconnectiontemplateid"></span>

Rename a connection template or create a version with updated settings

**Operation ID:** `updateConnectionTemplate`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `connectionTemplateId` | path | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ctp_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Rename only (required fields: `displayName`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |

**Static key or Google workload identity (required fields: `mode`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `displayName` | `string` | No | min length: 1; max length: 200 |
| `mode` | `"static" or "gcp-workload-identity"` | Yes | — |

**Manual OAuth (required fields: `mode`, `oauthMetadata`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `destinations[].path` | `string` | No | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | No | minimum: 1; maximum: 65535 |
| `displayName` | `string` | No | min length: 1; max length: 200 |
| `expectedVersion` | `integer` | No | minimum: 1 |
| `mode` | `"oauth"` | Yes | — |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `oauthMetadata.setup` | `"manual"` | Yes | — |
| `oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.useSharedCallback` | `boolean` | No | default: false; Use /oauth/callback. Every authorization response, including errors, must then include an iss parameter that exactly matches the issuer. By default OCC derives the callback from the issuer, authorization URL and token URL. |

**JWT Bearer (required fields: `mode`, `oauthMetadata`, `destinations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `destinations` | `array<object>` | Yes | min items: 1 |
| `destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `destinations[].path` | `string` | No | min length: 1; max length: 512; pattern: `^/` |
| `destinations[].port` | `integer` | No | minimum: 1; maximum: 65535 |
| `displayName` | `string` | No | min length: 1; max length: 200 |
| `expectedVersion` | `integer` | No | minimum: 1 |
| `mode` | `"oauth"` | Yes | — |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `oauthMetadata.setup` | `"manual"` | Yes | — |
| `oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |

**OAuth via MCP discovery (required fields: `mode`, `oauthMetadata`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | `string` | No | min length: 1; max length: 200 |
| `expectedVersion` | `integer` | No | minimum: 1 |
| `mode` | `"oauth"` | Yes | — |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `oauthMetadata.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.setup` | `"mcp_discovery"` | Yes | — |

**OAuth with multiple MCP servers (required fields: `mode`, `oauthMetadata`, `expectedVersion`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | `string` | No | min length: 1; max length: 200 |
| `expectedVersion` | `integer` | Yes | minimum: 1 |
| `mode` | `"oauth"` | Yes | — |
| `oauthMetadata` | `object` | Yes | — |
| `oauthMetadata.authorizationParameters` | `object<string, string>` | No | max properties: 32 |
| `oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.mcpServers` | `array<object>` | Yes | min items: 2; max items: 16; The Installation administrator approves these MCP servers to share an OAuth grant. A selected scope includes every server that lists it. Each selected server can receive the token with all granted scopes. |
| `oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `oauthMetadata.setup` | `"mcp_discovery"` | Yes | — |

Example request
```json
{
  "displayName": "Engineering account"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Connection template` | Yes | — |
| `data.createdAt` | `string` | Yes | — |
| `data.current` | `OAuth connection template version or JWT Bearer template version or Template version (static key or Google workload identity)` | Yes | — |
| **`data.current`: OAuth connection template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.authorizationParameters` | `object<string, string>` | Yes | max properties: 32 |
| `data.current.oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.configured` | `boolean` | Yes | Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent. |
| `data.current.oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `data.current.oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp` | `object` | No | — |
| `data.current.oauthMetadata.mcp.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcp.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers` | `array<object>` | No | — |
| `data.current.oauthMetadata.mcpServers[].requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.mcpServers[].resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `data.current.oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed` | `object` | No | — |
| `data.current.oauthMetadata.observed.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data.current.oauthMetadata.observed.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.issuers` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.requestedScopes` | `array<string>` | Yes | — |
| `data.current.oauthMetadata.observed.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.resourceScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.observed.supportedScopes` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data.current.oauthMetadata.observed.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.redirectUri` | `string` | No | Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin. |
| `data.current.oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `data.current.oauthMetadata.setup` | `"manual" or "mcp_discovery"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.oauthMetadata.useSharedCallback` | `boolean` | Yes | Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss. |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: JWT Bearer template version** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1 |
| `data.current.destinations[].host` | `string` | Yes | — |
| `data.current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data.current.destinations[].path` | `string` | Yes | — |
| `data.current.destinations[].port` | `integer` | Yes | — |
| `data.current.mode` | `"oauth"` | Yes | — |
| `data.current.oauthMetadata` | `object` | Yes | — |
| `data.current.oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `data.current.oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `data.current.oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `data.current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `data.current.oauthMetadata.setup` | `"manual"` | Yes | — |
| `data.current.oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `data.current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| **`data.current`: Template version (static key or Google workload identity)** | — | — | Fields below apply to this variant. |
| `data.current.createdAt` | `string` | Yes | — |
| `data.current.destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `data.current.destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `data.current.destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `data.current.destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `data.current.destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.current.mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `data.current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.current.version` | `integer` | Yes | minimum: 1 |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "current": {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "destinations": [
        {
          "host": "api.example.com",
          "path": "/profile",
          "port": 443
        }
      ],
      "mode": "oauth",
      "oauthMetadata": {
        "authorizationParameters": {},
        "authorizationUrl": "https://accounts.example.com/authorize",
        "configured": true,
        "grantType": "authorization_code",
        "issuer": "https://accounts.example.com",
        "redirectUri": "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
        "scopes": [
          "profile.read"
        ],
        "setup": "manual",
        "tokenUrl": "https://accounts.example.com/token",
        "useSharedCallback": false
      },
      "templateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "version": 2
    },
    "displayName": "Engineering account",
    "id": "ctp_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /credential-clients`

<span id="get-credentialclients"></span>

List registered credential clients

**Operation ID:** `listCredentialClients`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object or object>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.githubAppRegistration` | `object` | No | — |
| `meta.githubAppRegistration.appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `meta.githubAppRegistration.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `meta.githubAppScopes` | `array<"namespace" or "installation">` | No | — |
| `meta.githubDiscovery` | `object` | No | — |
| `meta.githubDiscovery.fixedTokenUrlLimit` | `integer` | No | minimum: 1; When present, registration fixes up to this many installation token URLs. A new URL requires a separate Client. |
| `meta.githubDiscovery.requiresSecretReveal` | `boolean` | Yes | Checking GitHub with the saved key requires Gateway-wide Secret reveal. This does not indicate whether the operator has enabled it. |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "allowedTokenUrls": [
        "https://accounts.example.com/token"
      ],
      "clientId": "example-client",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "displayName": "Example provider client",
      "id": "ccr_123e4567-e89b-42d3-a456-426614174000",
      "issuer": "https://accounts.example.com",
      "kind": "oauth2",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "tokenEndpointAuthMethod": "client_secret_basic"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /credential-clients`

<span id="post-credentialclients"></span>

Register an OAuth or GitHub App credential client

**Operation ID:** `createCredentialClient`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**`kind: "oauth2"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `allowedTokenUrls` | `array<string>` | Yes | min items: 1; unique items: true; Exact HTTPS token URLs this Client can use for code exchange and renewal. OCC matches the path and any query. Rotating the Client secret preserves this list. |
| `clientId` | `string` | Yes | min length: 1; max length: 256 |
| `clientSecret` | `string` | No | min length: 1; max length: 4096 |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `kind` | `"oauth2"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `tokenEndpointAuthMethod` | `"none" or "client_secret_basic" or "client_secret_post"` | Yes | — |

**Register the GitHub App configured in the registry file (required fields: `kind`, `displayName`, `appId`, `privateKey`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `expectedTokenUrl` | `string (uri)` | No | Reject registration if the configured installation token URL differs from the one reviewed by the caller. |
| `kind` | `"github-app"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `privateKey` | `string` | Yes | min length: 1; max length: 20000 |

**Register a GitHub App with installations selected in the Console (required fields: `kind`, `displayName`, `appId`, `privateKey`, `registrationId`, `installations`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `installations` | `array<object>` | Yes | min items: 1; Choose at least one installation from the preview. OCC verifies each choice and derives its token URL before storing the key. |
| `installations[].accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `installations[].accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `installations[].accountType` | `"User" or "Organization"` | Yes | — |
| `installations[].installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `installations[].permissions` | `object<string, string>` | Yes | — |
| `installations[].suspended` | `boolean` | Yes | — |
| `installations[].tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `kind` | `"github-app"` | Yes | — |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `privateKey` | `string` | Yes | min length: 1; max length: 20000 |
| `registrationId` | `string (uuid)` | Yes | Generate this ID once per registration. If the reply is lost, look for it in the Client list before retrying. |

Example request
```json
{
  "allowedTokenUrls": [
    "https://accounts.example.com/token"
  ],
  "clientId": "example-client",
  "clientSecret": "example-client-secret",
  "displayName": "Example provider client",
  "issuer": "https://accounts.example.com",
  "kind": "oauth2",
  "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
  "tokenEndpointAuthMethod": "client_secret_basic"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "allowedTokenUrls": [
      "https://accounts.example.com/token"
    ],
    "clientId": "example-client",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "displayName": "Example provider client",
    "id": "ccr_123e4567-e89b-42d3-a456-426614174000",
    "issuer": "https://accounts.example.com",
    "kind": "oauth2",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "tokenEndpointAuthMethod": "client_secret_basic"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /credential-clients/github-app/preview`

<span id="post-credentialclientsgithubapppreview"></span>

Verify a GitHub App and list installations before storing its key

**Operation ID:** `previewGitHubApp`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `privateKey` | `string` | Yes | min length: 1; max length: 20000 |

Example request
```json
{
  "appId": "789",
  "privateKey": "example-app-private-key"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.appName` | `string` | Yes | — |
| `data.installations` | `array<object>` | Yes | — |
| `data.installations[].accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installations[].accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `data.installations[].accountType` | `"User" or "Organization"` | Yes | — |
| `data.installations[].installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installations[].permissions` | `object<string, string>` | Yes | — |
| `data.installations[].suspended` | `boolean` | Yes | — |
| `data.installations[].tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "appId": "789",
    "appName": "Example App",
    "installations": [
      {
        "accountId": "456",
        "accountLogin": "example",
        "accountType": "Organization",
        "installationId": "123",
        "permissions": {
          "contents": "read",
          "metadata": "read"
        },
        "suspended": false,
        "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /credential-clients/{credentialClientId}`

<span id="delete-credentialclientscredentialclientid"></span>

Delete an unused credential client

**Operation ID:** `deleteCredentialClient`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /credential-clients/{credentialClientId}/github-app/installations`

<span id="get-credentialclientscredentialclientidgithubappinstallations"></span>

Review GitHub installations for a registered App

**Operation ID:** `listGitHubAppInstallations`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `savedOnly` | query | `"true"` | No | — | "true" |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.appId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.appName` | `string` | No | — |
| `data.approved` | `array<object>` | Yes | — |
| `data.approved[].accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.approved[].accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `data.approved[].accountType` | `"User" or "Organization"` | Yes | — |
| `data.approved[].installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.approved[].permissions` | `object<string, string>` | Yes | — |
| `data.approved[].suspended` | `boolean` | Yes | — |
| `data.approved[].tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.installations` | `array<object>` | No | GitHub installations found on refresh. An empty list means none were found. With savedOnly=true, OCC skips GitHub and omits installations and appName. If GitHub confirms lost access, OCC withdraws access for affected queued or running revisions. An outage alone does not remove grants. |
| `data.installations[].accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installations[].accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `data.installations[].accountType` | `"User" or "Organization"` | Yes | — |
| `data.installations[].installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installations[].permissions` | `object<string, string>` | Yes | — |
| `data.installations[].suspended` | `boolean` | Yes | — |
| `data.installations[].tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "appId": "789",
    "appName": "Example App",
    "approved": [
      {
        "accountId": "456",
        "accountLogin": "example",
        "accountType": "Organization",
        "installationId": "123",
        "permissions": {
          "contents": "read",
          "metadata": "read"
        },
        "suspended": false,
        "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
      }
    ],
    "installations": [
      {
        "accountId": "456",
        "accountLogin": "example",
        "accountType": "Organization",
        "installationId": "123",
        "permissions": {
          "contents": "read",
          "metadata": "read"
        },
        "suspended": false,
        "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
      }
    ],
    "version": "123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /credential-clients/{credentialClientId}/github-app/installations`

<span id="put-credentialclientscredentialclientidgithubappinstallations"></span>

Replace approved installations for a GitHub App Client

**Operation ID:** `updateGitHubAppInstallations`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `installations` | `array<object>` | Yes | — |
| `installations[].accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `installations[].accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `installations[].accountType` | `"User" or "Organization"` | Yes | — |
| `installations[].installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `installations[].permissions` | `object<string, string>` | Yes | — |
| `installations[].suspended` | `boolean` | Yes | — |
| `installations[].tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |

Example request
```json
{
  "installations": [
    {
      "accountId": "456",
      "accountLogin": "example",
      "accountType": "Organization",
      "installationId": "123",
      "permissions": {
        "contents": "read",
        "metadata": "read"
      },
      "suspended": false,
      "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
    }
  ],
  "version": "123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "allowedTokenUrls": [
      "https://api.github.com/app/installations/123/access_tokens"
    ],
    "appId": "789",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "displayName": "Example App",
    "id": "ccr_423e4567-e89b-42d3-a456-426614174000",
    "installations": [
      {
        "accountId": "456",
        "accountLogin": "example",
        "accountType": "Organization",
        "installationId": "123",
        "permissions": {
          "contents": "read",
          "metadata": "read"
        },
        "suspended": false,
        "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
      }
    ],
    "kind": "github-app",
    "registrationId": "523e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /credential-clients/{credentialClientId}/github-app/installations/{installationId}/repositories`

<span id="get-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories"></span>

Review available repositories and saved access for a GitHub installation

**Operation ID:** `listGitHubAppRepositories`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `savedOnly` | query | `"true"` | No | — | "true" |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |
| `installationId` | path | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` | "123" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.installation` | `object` | Yes | — |
| `data.installation.accountId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installation.accountLogin` | `string` | Yes | min length: 1; max length: 100 |
| `data.installation.accountType` | `"User" or "Organization"` | Yes | — |
| `data.installation.installationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.installation.permissions` | `object<string, string>` | Yes | — |
| `data.installation.suspended` | `boolean` | Yes | — |
| `data.installation.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data.limits` | `array<object>` | Yes | Saved Namespace grants through this Client and GitHub installation. A repository can have an OCE Installation maximum even with no Namespace grants. An absent maximum adds no restriction. An explicit none blocks all grants. |
| `data.limits[].installationLimit` | `"none" or "read" or "write"` | No | — |
| `data.limits[].namespaces` | `array<object>` | Yes | max items: 128 |
| `data.limits[].namespaces[].access` | `"read" or "write"` | Yes | — |
| `data.limits[].namespaces[].apiLimits` | `object` | No | — |
| `data.limits[].namespaces[].apiLimits.pull_requests` | `"write"` | Yes | — |
| `data.limits[].namespaces[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.limits[].repository` | `string` | Yes | min length: 3; max length: 140 |
| `data.limits[].repositoryId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositories` | `array<object>` | No | Repositories found on refresh. An empty list means none were found. With savedOnly=true, OCC skips GitHub and omits repositories. If GitHub confirms lost access, OCC withdraws access for affected queued or running revisions. An outage alone does not remove grants. |
| `data.repositories[].repository` | `string` | Yes | min length: 3; max length: 140 |
| `data.repositories[].repositoryId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `data.version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "installation": {
      "accountId": "456",
      "accountLogin": "example",
      "accountType": "Organization",
      "installationId": "123",
      "permissions": {
        "contents": "read",
        "metadata": "read"
      },
      "suspended": false,
      "tokenUrl": "https://api.github.com/app/installations/123/access_tokens"
    },
    "limits": [
      {
        "namespaces": [
          {
            "access": "read",
            "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
          }
        ],
        "repository": "example/site",
        "repositoryId": "234"
      }
    ],
    "repositories": [
      {
        "repository": "example/site",
        "repositoryId": "234"
      }
    ],
    "version": "123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /credential-clients/{credentialClientId}/github-app/installations/{installationId}/repositories`

<span id="put-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories"></span>

Edit Namespace grants for a Client or separately restrict repositories across Clients

**Operation ID:** `updateGitHubAppRepositories`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |
| `installationId` | path | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` | "123" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Edit Namespace grants through this Client (required fields: `version`, `changes`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `changes` | `array<object>` | Yes | min items: 1; max items: 1000; Replace only these repositories’ Namespace grants through this Client and GitHub installation. An empty namespaces list removes those grants. This never edits an Installation maximum. |
| `changes[].namespaces` | `array<object>` | Yes | max items: 128 |
| `changes[].namespaces[].access` | `"read" or "write"` | Yes | — |
| `changes[].namespaces[].apiLimits` | `object` | No | — |
| `changes[].namespaces[].apiLimits.pull_requests` | `"write"` | Yes | — |
| `changes[].namespaces[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `changes[].repository` | `string` | Yes | min length: 3; max length: 140 |
| `changes[].repositoryId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |

**Set or clear Installation limits across Clients (required fields: `version`, `installationLimits`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `installationLimits` | `array<object>` | Yes | min items: 1; max items: 1000; Separately restrict these repository IDs across all Clients. Use none to deny access or null to clear the maximum. A reduction can withdraw deployed access. Raising or clearing the maximum never grants or restores access. |
| `installationLimits[].access` | `"none" or "read" or "write" or null` | Yes | — |
| `installationLimits[].repository` | `string` | Yes | min length: 3; max length: 140 |
| `installationLimits[].repositoryId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |

Example request
```json
{
  "changes": [
    {
      "namespaces": [
        {
          "access": "read",
          "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
        }
      ],
      "repository": "example/site",
      "repositoryId": "234"
    }
  ],
  "version": "123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.version` | `string (uuid)` | Yes | Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "version": "123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /credential-clients/{credentialClientId}/rotate`

<span id="post-credentialclientscredentialclientidrotate"></span>

Rotate credential client private material

**Operation ID:** `rotateCredentialClient`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `credentialClientId` | path | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**`kind: "oauth2"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `clientSecret` | `string` | Yes | min length: 1; max length: 4096 |
| `kind` | `"oauth2"` | Yes | — |

**`kind: "github-app"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `kind` | `"github-app"` | Yes | — |
| `privateKey` | `string` | Yes | min length: 1; max length: 20000 |

Example request
```json
{
  "clientSecret": "replacement-example-client-secret",
  "kind": "oauth2"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "allowedTokenUrls": [
      "https://accounts.example.com/token"
    ],
    "clientId": "example-client",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "displayName": "Example provider client",
    "id": "ccr_123e4567-e89b-42d3-a456-426614174000",
    "issuer": "https://accounts.example.com",
    "kind": "oauth2",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "tokenEndpointAuthMethod": "client_secret_basic"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/connection-templates`

<span id="get-namespacesnamespaceidconnectiontemplates"></span>

List connection templates available in this Namespace

**Operation ID:** `listUsableConnectionTemplates`

**Permissions:** Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `pluginId` | query | `string` | No | min length: 1; max length: 253 | "occ-plugin:microsoft-graph@1.0.1" |
| `slotId` | query | `string` | No | min length: 1; max length: 253 | "account" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<Connection template>` | Yes | — |
| `data[].createdAt` | `string` | Yes | — |
| `data[].current` | `OAuth connection template version or JWT Bearer template version or Template version (static key or Google workload identity)` | Yes | — |
| **`data[].current`: OAuth connection template version** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1 |
| `data[].current.destinations[].host` | `string` | Yes | — |
| `data[].current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data[].current.destinations[].path` | `string` | Yes | — |
| `data[].current.destinations[].port` | `integer` | Yes | — |
| `data[].current.mode` | `"oauth"` | Yes | — |
| `data[].current.oauthMetadata` | `object` | Yes | — |
| `data[].current.oauthMetadata.authorizationParameters` | `object<string, string>` | Yes | max properties: 32 |
| `data[].current.oauthMetadata.authorizationUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.configured` | `boolean` | Yes | Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent. |
| `data[].current.oauthMetadata.grantType` | `"authorization_code"` | Yes | — |
| `data[].current.oauthMetadata.issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcp` | `object` | No | — |
| `data[].current.oauthMetadata.mcp.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcp.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcpServers` | `array<object>` | No | — |
| `data[].current.oauthMetadata.mcpServers[].requestedScopes` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.mcpServers[].resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.mcpServers[].scopes` | `array<string>` | Yes | min items: 1; unique items: true |
| `data[].current.oauthMetadata.mcpServers[].serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed` | `object` | No | — |
| `data[].current.oauthMetadata.observed.authorizationResponseIssParameterSupported` | `boolean` | No | — |
| `data[].current.oauthMetadata.observed.authorizationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.issuer` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.issuers` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.observed.registrationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.requestedScopes` | `array<string>` | Yes | — |
| `data[].current.oauthMetadata.observed.resource` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.resourceScopes` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.serverUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.observed.supportedScopes` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.tokenEndpointAuthMethods` | `array<string>` | No | — |
| `data[].current.oauthMetadata.observed.tokenUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.redirectUri` | `string` | No | Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin. |
| `data[].current.oauthMetadata.revocationUrl` | `string` | No | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true; Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource. |
| `data[].current.oauthMetadata.setup` | `"manual" or "mcp_discovery"` | Yes | — |
| `data[].current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.oauthMetadata.useSharedCallback` | `boolean` | Yes | Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss. |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| **`data[].current`: JWT Bearer template version** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1 |
| `data[].current.destinations[].host` | `string` | Yes | — |
| `data[].current.destinations[].methods` | `array<"GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD">` | No | min items: 1; max items: 6; unique items: true; Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates. |
| `data[].current.destinations[].path` | `string` | Yes | — |
| `data[].current.destinations[].port` | `integer` | Yes | — |
| `data[].current.mode` | `"oauth"` | Yes | — |
| `data[].current.oauthMetadata` | `object` | Yes | — |
| `data[].current.oauthMetadata.audience` | `string` | Yes | min length: 1; pattern: `\S` |
| `data[].current.oauthMetadata.grantType` | `"jwt_bearer"` | Yes | — |
| `data[].current.oauthMetadata.scopePlacement` | `"form" or "jwt"` | Yes | — |
| `data[].current.oauthMetadata.scopes` | `array<string>` | Yes | unique items: true |
| `data[].current.oauthMetadata.setup` | `"manual"` | Yes | — |
| `data[].current.oauthMetadata.subjectMode` | `"client" or "omit"` | Yes | — |
| `data[].current.oauthMetadata.tokenUrl` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| **`data[].current`: Template version (static key or Google workload identity)** | — | — | Fields below apply to this variant. |
| `data[].current.createdAt` | `string` | Yes | — |
| `data[].current.destinations` | `array<object>` | Yes | min items: 1; max items: 128 |
| `data[].current.destinations[].host` | `string` | Yes | min length: 1; max length: 253 |
| `data[].current.destinations[].methods` | `array<string>` | Yes | min items: 1; max items: 128; unique items: true; Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total. |
| `data[].current.destinations[].path` | `string` | Yes | min length: 1; max length: 512; pattern: `^/` |
| `data[].current.destinations[].port` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data[].current.mode` | `"static" or "gcp-workload-identity"` | Yes | — |
| `data[].current.templateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].current.version` | `integer` | Yes | minimum: 1 |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data[].id` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "current": {
        "createdAt": "2026-10-01T12:00:00.000Z",
        "destinations": [
          {
            "host": "api.example.com",
            "path": "/profile",
            "port": 443
          }
        ],
        "mode": "oauth",
        "oauthMetadata": {
          "authorizationParameters": {},
          "authorizationUrl": "https://accounts.example.com/authorize",
          "configured": true,
          "grantType": "authorization_code",
          "issuer": "https://accounts.example.com",
          "redirectUri": "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
          "scopes": [
            "profile.read"
          ],
          "setup": "manual",
          "tokenUrl": "https://accounts.example.com/token",
          "useSharedCallback": false
        },
        "templateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
        "version": 2
      },
      "displayName": "Example account",
      "id": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/connections`

<span id="post-namespacesnamespaceidconnections"></span>

Start consent for a reusable account in this Namespace

**Operation ID:** `startNamespaceConnection`

**Permissions:** Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `connectionTemplateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `expectedTemplateVersion` | `integer` | No | minimum: 1; Required for shared MCP templates. Use the version reviewed at sign-in to pin the recipients of each scope. |
| `oauthClientId` | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `selectedScopes` | `array<string>` | No | unique items: true |

Example request
```json
{
  "connectionTemplateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
  "oauthClientId": "ccr_123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.authorizationUrl` | `string` | Yes | — |
| `data.expiresAt` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "authorizationUrl": "https://accounts.example.com/authorize?state=example-state",
    "expiresAt": "2026-10-01T12:00:00.000Z"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/connections/oauth-clients`

<span id="get-namespacesnamespaceidconnectionsoauthclients"></span>

List OAuth clients eligible for a connection template in this Namespace

**Operation ID:** `listEligibleOAuthClients`

**Permissions:** Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `connectionTemplateId` | query | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ctp_123e4567-e89b-42d3-a456-426614174000" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].allowedTokenUrls` | `array<string>` | Yes | unique items: true; Exact token URLs for this Client. An empty list prevents code exchange and renewal. |
| `data[].clientId` | `string` | Yes | min length: 1; max length: 256 |
| `data[].createdAt` | `string` | Yes | — |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data[].id` | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].issuer` | `string` | Yes | max length: 2048; pattern: `^https://[^\s/]` |
| `data[].kind` | `"oauth2"` | Yes | — |
| `data[].namespaceId` | `string` | No | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].tokenEndpointAuthMethod` | `"none" or "client_secret_basic" or "client_secret_post"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "allowedTokenUrls": [
        "https://accounts.example.com/token"
      ],
      "clientId": "example-client",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "displayName": "Example provider client",
      "id": "ccr_123e4567-e89b-42d3-a456-426614174000",
      "issuer": "https://accounts.example.com",
      "kind": "oauth2",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "tokenEndpointAuthMethod": "client_secret_basic"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /oauth/callback`

<span id="get-oauthcallback"></span>

Complete a browser connection for the signed-in person who started it

**Operation ID:** `completeNamespaceConnection`

**Permissions:** Requires the browser session that started consent, access to the Template and permission to create a Source in the Namespace. The provider returns `state` with either `code` or `error`. On success, the page confirms the saved Source to the initiating Console tab. Redirects to the Console omit the provider query. Every response, including an error, must include `iss` matching the saved issuer exactly.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `state` | query | `string` | Yes | max length: 512 | "example-browser-bound-state" |
| `code` | query | `string` | No | max length: 4096 | "example-provider-code" |
| `error` | query | `string` | No | max length: 256 | "access_denied" |
| `iss` | query | `string` | Yes | max length: 2048 | "https://accounts.example.com" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | Browser consent completion page |
| `303` | Redirect to the console with the connection outcome |
| `429` | Too many requests; wait for Retry-After |

**`200` response body:** `text/html`

Schema: `string`.

Browser consent completion page
```json
"<!doctype html><html>Account connected</html>"
```

#### `GET /oauth/callback/{callbackId}`

<span id="get-oauthcallbackcallbackid"></span>

Complete a browser connection for the signed-in person who started it

**Operation ID:** `completeNamespaceConnectionAtCallback`

**Permissions:** Requires the browser session that started consent, access to the Template and permission to create a Source in the Namespace. The provider returns `state` with either `code` or `error`. On success, the page confirms the saved Source to the initiating Console tab. Redirects to the Console omit the provider query. If a response includes `iss`, it must match the saved issuer exactly.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `state` | query | `string` | Yes | max length: 512 | "example-browser-bound-state" |
| `code` | query | `string` | No | max length: 4096 | "example-provider-code" |
| `error` | query | `string` | No | max length: 256 | "access_denied" |
| `iss` | query | `string` | No | max length: 2048 | "https://accounts.example.com" |
| `callbackId` | path | `string` | Yes | pattern: `^[A-Za-z0-9_-]{22}$` | "pna_exsFLTf_QoGvUipvvQ" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | Browser consent completion page |
| `303` | Redirect to the console with the connection outcome |
| `429` | Too many requests; wait for Retry-After |

**`200` response body:** `text/html`

Schema: `string`.

Browser consent completion page
```json
"<!doctype html><html>Account connected</html>"
```

<span id="installation"></span>

### Installation

| Operation | Summary |
| --- | --- |
| [`GET /installation`](#get-installation) | Get the singleton Installation |
| [`GET /installation/agent-system-prompt`](#get-installationagentsystemprompt) | Get the effective Agent system prompt template for future deployments |
| [`PUT /installation/agent-system-prompt`](#put-installationagentsystemprompt) | Set the Agent system prompt template for future deployments |
| [`GET /installation/audit-capture-policy`](#get-installationauditcapturepolicy) | Get the Installation audit capture policy |
| [`PUT /installation/audit-capture-policy`](#put-installationauditcapturepolicy) | Set explicit Installation audit capture bounds |
| [`GET /installation/audit-delivery-health`](#get-installationauditdeliveryhealth) | Get this controller process's audit writer and cleanup health |
| [`GET /installation/audit-retention-policy`](#get-installationauditretentionpolicy) | Get configured audit retention without changing evidence |
| [`PUT /installation/audit-retention-policy`](#put-installationauditretentionpolicy) | Set version-checked audit metadata retention |
| [`GET /installation/audit-storage-status`](#get-installationauditstoragestatus) | Get current audit storage usage and effective writer thresholds |
| [`POST /installation/bootstrap`](#post-installationbootstrap) | Bootstrap the singleton Installation |
| [`GET /installation/deployment-inventory`](#get-installationdeploymentinventory) | Get the complete authorized Agent deployment inventory |
| [`GET /installation/driver-configurations`](#get-installationdriverconfigurations) | Inspect selected Driver accepted startup values and configuration schemas |
| [`GET /installation/sandbox-network-policy-ceiling`](#get-installationsandboxnetworkpolicyceiling) | Get the Installation network policy ceiling |
| [`PUT /installation/sandbox-network-policy-ceiling`](#put-installationsandboxnetworkpolicyceiling) | Update the Installation network policy ceiling |
| [`POST /installation/sandbox-network-policy-ceiling/validate`](#post-installationsandboxnetworkpolicyceilingvalidate) | Validate proposed Installation network policy ceiling rules |
| [`GET /model-providers`](#get-modelproviders) | List Installation model providers |
| [`POST /model-providers`](#post-modelproviders) | Create an Installation model provider |
| [`GET /model-providers/{modelProviderId}`](#get-modelprovidersmodelproviderid) | Read a model provider |
| [`PUT /model-providers/{modelProviderId}`](#put-modelprovidersmodelproviderid) | Replace model provider settings if the saved fingerprint matches |
| [`GET /namespaces/{namespaceId}/model-providers`](#get-namespacesnamespaceidmodelproviders) | List the model providers available when creating an Agent |
| [`GET /observability`](#get-observability) | Get the configured external observability destination |
| [`GET /plugin-releases`](#get-pluginreleases) | List bundled plugins and Installation releases |
| [`POST /plugin-releases`](#post-pluginreleases) | Publish a reviewed plugin release for every Namespace |
| [`GET /plugin-releases/details`](#get-pluginreleasesdetails) | Read a published plugin’s artwork, skill instructions and MCP endpoints |
| [`POST /plugin-releases/marketplace`](#post-pluginreleasesmarketplace) | List plugins in an uploaded archive or public GitHub repository |
| [`POST /plugin-releases/preview`](#post-pluginreleasespreview) | Preview an upload, public GitHub plugin or remote MCP URL |
| [`POST /plugin-releases/tools`](#post-pluginreleasestools) | List public MCP tools at a published plugin endpoint without sending credentials |
| [`DELETE /plugin-releases/{digest}`](#delete-pluginreleasesdigest) | Unpublish an Installation plugin release |

#### `GET /installation`

<span id="get-installation"></span>

Get the singleton Installation

**Operation ID:** `getInstallation`

**Permissions:** Requires read permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.capabilities` | `object` | No | — |
| `data.capabilities.agentProvisioning` | `object` | No | — |
| `data.capabilities.agentProvisioning.executionModes` | `array<"embedded" or "dedicated">` | Yes | min items: 1; max items: 2 |
| `data.capabilities.dedicatedModelDelivery` | `"direct" or "interceptor" or "proxy"` | No | — |
| `data.capabilities.deviceAuthorization` | `true` | No | — |
| `data.capabilities.modelCredentialSourcePresets` | `array<"openai" or "codex-pat">` | No | — |
| `data.capabilities.nativeAdmin` | `true` | No | — |
| `data.capabilities.nativeWorkers` | `object` | No | Present only when dedicated native OpenClaw can be admitted, and says where its native worker support comes from. |
| `data.capabilities.nativeWorkers.support` | `"pinned-runtime" or "custom-image"` | Yes | — |
| `data.capabilities.openclaw` | `object` | No | — |
| `data.capabilities.openclaw.embeddedModelSources` | `true` | No | The selected Compute and TokenService can deliver static model Credential Sources to embedded OpenClaw. |
| `data.capabilities.openclaw.executionModes` | `array<"embedded" or "dedicated">` | Yes | max items: 2; unique items: true; The OpenClaw execution modes this Installation's Sandbox Driver and runtime let an Agent deploy. Agent save refuses Embedded with a selected Sandbox Driver, and Dedicated when the Sandbox Driver's settings refuse it (settingRefusals); it saves Dedicated without a Sandbox Driver that can provision it, which deploy refuses. Empty when no mode can deploy: a selected Sandbox Driver refuses Embedded execution, Dedicated needs one that can provision dedicated OpenClaw with settings that allow it, and a selected Sandbox Driver that is unavailable admits neither. |
| `data.capabilities.openclaw.sandboxDriverUnavailable` | `true` | No | Present while the selected Sandbox Driver is unavailable. executionModes is then empty until it returns, and Agent save and deploy answer 503 DEPENDENCY_UNAVAILABLE. |
| `data.capabilities.openclaw.settingRefusals` | `object` | No | Present when the selected Sandbox Driver can provision a mode missing from executionModes but its settings refuse it. Each value is the message Agent save and deploy return for that mode, naming the setting an operator changes. Absent for other reasons a mode is missing. |
| `data.capabilities.openclaw.settingRefusals.dedicated` | `string` | No | min length: 1 |
| `data.capabilities.pluginCatalogs` | `array<object>` | No | — |
| `data.capabilities.pluginCatalogs[].harnessId` | `"openclaw" or "codex"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.catalog` | `"default" or "combined" or "namespace"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.credential` | `"required" or "none"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.agent` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.plugin` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.tools` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver` | `PluginDriverIdentity` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.id` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.implementation` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driverPolicySchema` | `object<string, any>` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp.approval` | `array<"all_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.policyScopeByPlugin` | `object<string, "enablement_only" or "tool_human_approval">` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.savedModelProviders` | `true` | No | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.id` | `string` | Yes | pattern: `^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "ins_123e4567-e89b-42d3-a456-426614174000",
    "name": "Engineering"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/agent-system-prompt`

<span id="get-installationagentsystemprompt"></span>

Get the effective Agent system prompt template for future deployments

**Operation ID:** `getInstallationAgentSystemPrompt`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.template` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "template": "{{#if repository_access}}\nYou have access to these repositories.\n{{repository_access}}\n{{/if}}"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /installation/agent-system-prompt`

<span id="put-installationagentsystemprompt"></span>

Set the Agent system prompt template for future deployments

**Operation ID:** `updateInstallationAgentSystemPrompt`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `template` | `string or null` | Yes | Use {{repository_access}} and optional {{#if repository_access}} blocks. An empty string disables the addition. Null restores the built-in template. The limit is 8192 UTF-8 bytes. |

Example request
```json
{
  "template": "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.template` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "template": "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/audit-capture-policy`

<span id="get-installationauditcapturepolicy"></span>

Get the Installation audit capture policy

**Operation ID:** `getInstallationAuditCapturePolicy`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.policy` | `object or object` | Yes | — |
| `data.updatedAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.updatedBy` | `string` | No | max length: 100 |
| `data.version` | `string` | Yes | min length: 1; max length: 100 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "policy": {
      "allowAuditDeletion": false,
      "allowNamespaceOverride": false,
      "enabled": false
    },
    "version": "off"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /installation/audit-capture-policy`

<span id="put-installationauditcapturepolicy"></span>

Set explicit Installation audit capture bounds

**Operation ID:** `updateInstallationAuditCapturePolicy`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**`enabled: false`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `allowAuditDeletion` | `boolean` | Yes | — |
| `allowNamespaceOverride` | `boolean` | Yes | — |
| `enabled` | `false` | Yes | — |

**`enabled: true`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `allowAuditDeletion` | `boolean` | Yes | — |
| `allowNamespaceOverride` | `boolean` | Yes | — |
| `capacityBytes` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `contentRetentionDays` | `integer` | Yes | minimum: 1; maximum: 3652424 |
| `enabled` | `true` | Yes | — |
| `maxItemBytes` | `integer` | Yes | minimum: 1; maximum: 8388608 |

Example request
```json
{
  "allowAuditDeletion": false,
  "allowNamespaceOverride": true,
  "capacityBytes": 10485760,
  "contentRetentionDays": 7,
  "enabled": true,
  "maxItemBytes": 65536
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.policy` | `object or object` | Yes | — |
| `data.updatedAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.updatedBy` | `string` | No | max length: 100 |
| `data.version` | `string` | Yes | min length: 1; max length: 100 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "policy": {
      "allowAuditDeletion": false,
      "allowNamespaceOverride": true,
      "capacityBytes": 10485760,
      "contentRetentionDays": 7,
      "enabled": true,
      "maxItemBytes": 65536
    },
    "updatedAt": "2026-10-01T12:00:00.000Z",
    "updatedBy": "prn_123e4567-e89b-42d3-a456-426614174000",
    "version": "123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/audit-delivery-health`

<span id="get-installationauditdeliveryhealth"></span>

Get this controller process's audit writer and cleanup health

**Operation ID:** `getInstallationAuditDeliveryHealth`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.cleanup` | `object` | Yes | — |
| `data.cleanup.expiry` | `AuditCleanupBatchHealth` | Yes | — |
| `data.cleanup.expiry.consecutiveFailures` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.cleanup.expiry.lastFailureAt` | `string (date-time) or null` | Yes | — |
| `data.cleanup.expiry.lastSuccessAt` | `string (date-time) or null` | Yes | — |
| `data.cleanup.expiry.removedRows` | `integer or null` | Yes | — |
| `data.cleanup.expiry.state` | `"unknown" or "idle" or "progressing" or "waiting" or "failed"` | Yes | — |
| `data.cleanup.purge` | `AuditCleanupBatchHealth` | Yes | — |
| `data.cleanup.purge.consecutiveFailures` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.cleanup.purge.lastFailureAt` | `string (date-time) or null` | Yes | — |
| `data.cleanup.purge.lastSuccessAt` | `string (date-time) or null` | Yes | — |
| `data.cleanup.purge.removedRows` | `integer or null` | Yes | — |
| `data.cleanup.purge.state` | `"unknown" or "idle" or "progressing" or "waiting" or "failed"` | Yes | — |
| `data.scope` | `"controller_process"` | Yes | — |
| `data.writer` | `object` | Yes | — |
| `data.writer.failedDeliveries` | `integer` | Yes | minimum: 0 |
| `data.writer.firstFailureAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.writer.lastFailureAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.writer.lostContentItems` | `integer` | Yes | minimum: 0 |
| `data.writer.lostEvents` | `integer` | Yes | minimum: 0 |
| `data.writer.oldestQueuedAgeMs` | `integer or null` | Yes | — |
| `data.writer.queuedBytes` | `integer` | Yes | minimum: 0 |
| `data.writer.queuedEvents` | `integer` | Yes | minimum: 0 |
| `data.writer.reasonCode` | `string` | No | max length: 64 |
| `data.writer.state` | `"healthy" or "delayed" or "gap"` | Yes | — |
| `data.writer.unconfirmedContentItems` | `integer` | Yes | minimum: 0 |
| `data.writer.unconfirmedEvents` | `integer` | Yes | minimum: 0 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "cleanup": {
      "expiry": {
        "consecutiveFailures": 0,
        "lastFailureAt": null,
        "lastSuccessAt": "2026-10-01T12:00:00.000Z",
        "removedRows": 0,
        "state": "idle"
      },
      "purge": {
        "consecutiveFailures": 0,
        "lastFailureAt": null,
        "lastSuccessAt": "2026-10-01T12:00:00.000Z",
        "removedRows": 0,
        "state": "idle"
      }
    },
    "scope": "controller_process",
    "writer": {
      "failedDeliveries": 0,
      "lostContentItems": 0,
      "lostEvents": 0,
      "oldestQueuedAgeMs": null,
      "queuedBytes": 0,
      "queuedEvents": 0,
      "state": "healthy",
      "unconfirmedContentItems": 0,
      "unconfirmedEvents": 0
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/audit-retention-policy`

<span id="get-installationauditretentionpolicy"></span>

Get configured audit retention without changing evidence

**Operation ID:** `getInstallationAuditRetentionPolicy`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.metadata` | `object` | Yes | — |
| `data.metadata.retentionDays` | `integer or null` | Yes | — |
| `data.metadata.updatedAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.metadata.updatedBy` | `string` | No | max length: 100 |
| `data.metadata.version` | `string or null` | Yes | — |
| `data.protectedContent` | `object` | Yes | — |
| `data.protectedContent.capturePolicyVersion` | `string` | Yes | min length: 1; max length: 100 |
| `data.protectedContent.newContentRetentionDays` | `integer or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "metadata": {
      "retentionDays": null,
      "version": null
    },
    "protectedContent": {
      "capturePolicyVersion": "off",
      "newContentRetentionDays": null
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /installation/audit-retention-policy`

<span id="put-installationauditretentionpolicy"></span>

Set version-checked audit metadata retention

**Operation ID:** `updateInstallationAuditRetentionPolicy`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `confirmHistoryExpiry` | `boolean` | No | — |
| `expectedVersion` | `string or null` | Yes | — |
| `retentionDays` | `integer or null` | Yes | — |

Example request
```json
{
  "confirmHistoryExpiry": true,
  "expectedVersion": null,
  "retentionDays": 365
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.metadata` | `object` | Yes | — |
| `data.metadata.retentionDays` | `integer or null` | Yes | — |
| `data.metadata.updatedAt` | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.metadata.updatedBy` | `string` | No | max length: 100 |
| `data.metadata.version` | `string or null` | Yes | — |
| `data.protectedContent` | `object` | Yes | — |
| `data.protectedContent.capturePolicyVersion` | `string` | Yes | min length: 1; max length: 100 |
| `data.protectedContent.newContentRetentionDays` | `integer or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "metadata": {
      "retentionDays": 365,
      "updatedAt": "2026-10-01T12:00:00.000Z",
      "updatedBy": "prn_123e4567-e89b-42d3-a456-426614174000",
      "version": "123e4567-e89b-42d3-a456-426614174000"
    },
    "protectedContent": {
      "capturePolicyVersion": "off",
      "newContentRetentionDays": null
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/audit-storage-status`

<span id="get-installationauditstoragestatus"></span>

Get current audit storage usage and effective writer thresholds

**Operation ID:** `getInstallationAuditStorageStatus`

**Permissions:** Requires a human session with administer permission on the Installation. Reports physical PostgreSQL audit-event and descriptor relation sizes including indexes, the controller connection's effective metadata cap and source-specific writer thresholds, and logical encrypted-payload usage against the current capture policy ceiling. Null byte counts mean unknown or unconfigured; disabling capture does not remove retained payloads. This separate database measurement does not run on the process health endpoint.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.measuredAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.metadata` | `object` | Yes | — |
| `data.metadata.auditEventsRelationBytes` | `integer or null` | Yes | — |
| `data.metadata.descriptorsRelationBytes` | `integer or null` | Yes | — |
| `data.metadata.maxBytes` | `integer or null` | Yes | — |
| `data.metadata.maxBytesSource` | `"default" or "configured" or "unknown"` | Yes | — |
| `data.metadata.totalRelationBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdPercent` | `object` | Yes | — |
| `data.metadata.writerThresholdPercent.allEvents` | `100` | Yes | — |
| `data.metadata.writerThresholdPercent.descriptors` | `90` | Yes | — |
| `data.metadata.writerThresholdPercent.gatewayRuntime` | `90` | Yes | — |
| `data.metadata.writerThresholdPercent.openShell` | `75` | Yes | — |
| `data.metadata.writerThresholdPercent.ordinaryEvents` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus` | `object` | Yes | — |
| `data.metadata.writerThresholdStatus.allEvents` | `AuditWriterThreshold` | Yes | — |
| `data.metadata.writerThresholdStatus.allEvents.remainingBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus.allEvents.state` | `"available" or "approaching" or "reached" or "unknown"` | Yes | — |
| `data.metadata.writerThresholdStatus.descriptors` | `AuditWriterThreshold` | Yes | — |
| `data.metadata.writerThresholdStatus.descriptors.remainingBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus.descriptors.state` | `"available" or "approaching" or "reached" or "unknown"` | Yes | — |
| `data.metadata.writerThresholdStatus.gatewayRuntime` | `AuditWriterThreshold` | Yes | — |
| `data.metadata.writerThresholdStatus.gatewayRuntime.remainingBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus.gatewayRuntime.state` | `"available" or "approaching" or "reached" or "unknown"` | Yes | — |
| `data.metadata.writerThresholdStatus.openShell` | `AuditWriterThreshold` | Yes | — |
| `data.metadata.writerThresholdStatus.openShell.remainingBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus.openShell.state` | `"available" or "approaching" or "reached" or "unknown"` | Yes | — |
| `data.metadata.writerThresholdStatus.ordinaryEvents` | `AuditWriterThreshold` | Yes | — |
| `data.metadata.writerThresholdStatus.ordinaryEvents.remainingBytes` | `integer or null` | Yes | — |
| `data.metadata.writerThresholdStatus.ordinaryEvents.state` | `"available" or "approaching" or "reached" or "unknown"` | Yes | — |
| `data.protectedContent` | `object` | Yes | — |
| `data.protectedContent.capacityState` | `"configured" or "disabled"` | Yes | — |
| `data.protectedContent.capturePolicyVersion` | `string` | Yes | min length: 1; max length: 100 |
| `data.protectedContent.policyCapacityBytes` | `integer or null` | Yes | — |
| `data.protectedContent.remainingBytes` | `integer or null` | Yes | — |
| `data.protectedContent.usedBytes` | `integer or null` | Yes | — |
| `data.scope` | `"installation_database"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "measuredAt": "2026-10-01T12:00:00.000Z",
    "metadata": {
      "auditEventsRelationBytes": 1048576,
      "descriptorsRelationBytes": 65536,
      "maxBytes": 1073741824,
      "maxBytesSource": "default",
      "totalRelationBytes": 1114112,
      "writerThresholdPercent": {
        "allEvents": 100,
        "descriptors": 90,
        "gatewayRuntime": 90,
        "openShell": 75,
        "ordinaryEvents": 99
      },
      "writerThresholdStatus": {
        "allEvents": {
          "remainingBytes": 1072627712,
          "state": "available"
        },
        "descriptors": {
          "remainingBytes": 965253529,
          "state": "available"
        },
        "gatewayRuntime": {
          "remainingBytes": 965253529,
          "state": "available"
        },
        "openShell": {
          "remainingBytes": 804192256,
          "state": "available"
        },
        "ordinaryEvents": {
          "remainingBytes": 1061890293,
          "state": "available"
        }
      }
    },
    "protectedContent": {
      "capacityState": "disabled",
      "capturePolicyVersion": "off",
      "policyCapacityBytes": null,
      "remainingBytes": null,
      "usedBytes": 0
    },
    "scope": "installation_database"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /installation/bootstrap`

<span id="post-installationbootstrap"></span>

Bootstrap the singleton Installation

**Operation ID:** `bootstrapInstallation`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |

Example request
```json
{
  "name": "Engineering"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.capabilities` | `object` | No | — |
| `data.capabilities.agentProvisioning` | `object` | No | — |
| `data.capabilities.agentProvisioning.executionModes` | `array<"embedded" or "dedicated">` | Yes | min items: 1; max items: 2 |
| `data.capabilities.dedicatedModelDelivery` | `"direct" or "interceptor" or "proxy"` | No | — |
| `data.capabilities.deviceAuthorization` | `true` | No | — |
| `data.capabilities.modelCredentialSourcePresets` | `array<"openai" or "codex-pat">` | No | — |
| `data.capabilities.nativeAdmin` | `true` | No | — |
| `data.capabilities.nativeWorkers` | `object` | No | Present only when dedicated native OpenClaw can be admitted, and says where its native worker support comes from. |
| `data.capabilities.nativeWorkers.support` | `"pinned-runtime" or "custom-image"` | Yes | — |
| `data.capabilities.openclaw` | `object` | No | — |
| `data.capabilities.openclaw.embeddedModelSources` | `true` | No | The selected Compute and TokenService can deliver static model Credential Sources to embedded OpenClaw. |
| `data.capabilities.openclaw.executionModes` | `array<"embedded" or "dedicated">` | Yes | max items: 2; unique items: true; The OpenClaw execution modes this Installation's Sandbox Driver and runtime let an Agent deploy. Agent save refuses Embedded with a selected Sandbox Driver, and Dedicated when the Sandbox Driver's settings refuse it (settingRefusals); it saves Dedicated without a Sandbox Driver that can provision it, which deploy refuses. Empty when no mode can deploy: a selected Sandbox Driver refuses Embedded execution, Dedicated needs one that can provision dedicated OpenClaw with settings that allow it, and a selected Sandbox Driver that is unavailable admits neither. |
| `data.capabilities.openclaw.sandboxDriverUnavailable` | `true` | No | Present while the selected Sandbox Driver is unavailable. executionModes is then empty until it returns, and Agent save and deploy answer 503 DEPENDENCY_UNAVAILABLE. |
| `data.capabilities.openclaw.settingRefusals` | `object` | No | Present when the selected Sandbox Driver can provision a mode missing from executionModes but its settings refuse it. Each value is the message Agent save and deploy return for that mode, naming the setting an operator changes. Absent for other reasons a mode is missing. |
| `data.capabilities.openclaw.settingRefusals.dedicated` | `string` | No | min length: 1 |
| `data.capabilities.pluginCatalogs` | `array<object>` | No | — |
| `data.capabilities.pluginCatalogs[].harnessId` | `"openclaw" or "codex"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.catalog` | `"default" or "combined" or "namespace"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.credential` | `"required" or "none"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.agent` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.plugin` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.tools` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver` | `PluginDriverIdentity` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.id` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.implementation` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driverPolicySchema` | `object<string, any>` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp.approval` | `array<"all_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.policyScopeByPlugin` | `object<string, "enablement_only" or "tool_human_approval">` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.savedModelProviders` | `true` | No | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.id` | `string` | Yes | pattern: `^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "ins_123e4567-e89b-42d3-a456-426614174000",
    "name": "Engineering"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/deployment-inventory`

<span id="get-installationdeploymentinventory"></span>

Get the complete authorized Agent deployment inventory

**Operation ID:** `getInstallationDeploymentInventory`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.installationId` | `string` | Yes | pattern: `^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaces` | `array<object>` | Yes | — |
| `data.namespaces[].agents` | `array<object>` | Yes | — |
| `data.namespaces[].agents[].activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaces[].agents[].deploymentInProgress` | `boolean` | Yes | — |
| `data.namespaces[].agents[].desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.namespaces[].agents[].executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.namespaces[].agents[].id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaces[].agents[].repositoryWorkerRestart` | `"original-worker-required" or "reverification-supported" or "not-applicable" or "unknown"` | No | — |
| `data.namespaces[].agents[].status` | `"active" or "deleting"` | Yes | — |
| `data.namespaces[].id` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaces[].status` | `"provisioning" or "ready" or "failed" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "installationId": "ins_123e4567-e89b-42d3-a456-426614174000",
    "namespaces": [
      {
        "agents": [
          {
            "deploymentInProgress": false,
            "desiredRuntimeState": "stopped",
            "executionMode": "dedicated",
            "id": "agt_123e4567-e89b-42d3-a456-426614174000",
            "status": "active"
          }
        ],
        "id": "ns_123e4567-e89b-42d3-a456-426614174000",
        "status": "ready"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/driver-configurations`

<span id="get-installationdriverconfigurations"></span>

Inspect selected Driver accepted startup values and configuration schemas

**Operation ID:** `discoverInstallationConfigurations`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.configurations` | `array<object>` | Yes | — |
| `data.configurations[].actions` | `object` | Yes | — |
| `data.configurations[].actions.apply` | `object` | No | — |
| `data.configurations[].actions.apply.available` | `boolean` | Yes | — |
| `data.configurations[].actions.apply.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.apply.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.read` | `object` | No | — |
| `data.configurations[].actions.read.available` | `boolean` | Yes | — |
| `data.configurations[].actions.read.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.read.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.save` | `object` | No | — |
| `data.configurations[].actions.save.available` | `boolean` | Yes | — |
| `data.configurations[].actions.save.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.save.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.validate` | `object` | No | — |
| `data.configurations[].actions.validate.available` | `boolean` | Yes | — |
| `data.configurations[].actions.validate.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.validate.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].binding` | `"installation-startup" or "sandbox-policy"` | Yes | — |
| `data.configurations[].capability` | `string` | Yes | — |
| `data.configurations[].configurationSchema` | `object<string, any>` | Yes | — |
| `data.configurations[].configuredDriverId` | `string` | No | Installation selector ID when it differs from the ID saved in Agent revisions. |
| `data.configurations[].driverId` | `string` | Yes | — |
| `data.configurations[].implementation` | `string` | Yes | — |
| `data.configurations[].key` | `string` | Yes | — |
| `data.configurations[].scope` | `"installation" or "agent"` | Yes | — |
| `data.configurations[].startupConfiguration` | `object<string, SafeJsonValue>` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "configurations": []
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /installation/sandbox-network-policy-ceiling`

<span id="get-installationsandboxnetworkpolicyceiling"></span>

Get the Installation network policy ceiling

**Operation ID:** `getInstallationSandboxNetworkPolicyCeiling`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.installationId` | `string` | Yes | — |
| `data.rules` | `array<object>` | Yes | max items: 16384 |
| `data.rules[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.rules[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.rules[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.rules[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.rules[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.rules[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.updatedAt` | `string` | Yes | — |
| `data.updatedBy` | `string` | Yes | — |
| `data.version` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "installationId": "ins_123e4567-e89b-42d3-a456-426614174000",
    "rules": [],
    "updatedAt": "2026-10-01T12:00:00.000Z",
    "updatedBy": "principal-administrator",
    "version": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /installation/sandbox-network-policy-ceiling`

<span id="put-installationsandboxnetworkpolicyceiling"></span>

Update the Installation network policy ceiling

**Operation ID:** `updateInstallationSandboxNetworkPolicyCeiling`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `rules` | `array<object>` | Yes | max items: 16384 |
| `rules[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `rules[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `rules[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `rules[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `rules[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `rules[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |

Example request
```json
{
  "expectedVersion": 1,
  "rules": [
    {
      "binary": "/**",
      "host": "service.example.com",
      "id": "approved-service",
      "ports": [
        {
          "from": 443,
          "to": 443
        }
      ]
    }
  ]
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.installationId` | `string` | Yes | — |
| `data.rules` | `array<object>` | Yes | max items: 16384 |
| `data.rules[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.rules[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.rules[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.rules[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.rules[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.rules[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.updatedAt` | `string` | Yes | — |
| `data.updatedBy` | `string` | Yes | — |
| `data.version` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "installationId": "ins_123e4567-e89b-42d3-a456-426614174000",
    "rules": [
      {
        "binary": "/**",
        "host": "service.example.com",
        "id": "approved-service",
        "ports": [
          {
            "from": 443,
            "to": 443
          }
        ]
      }
    ],
    "updatedAt": "2026-10-01T12:00:00.000Z",
    "updatedBy": "principal-administrator",
    "version": 2
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /installation/sandbox-network-policy-ceiling/validate`

<span id="post-installationsandboxnetworkpolicyceilingvalidate"></span>

Validate proposed Installation network policy ceiling rules

**Operation ID:** `validateInstallationSandboxNetworkPolicyCeiling`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `rules` | `any` | Yes | — |

Example request
```json
{
  "expectedVersion": 1,
  "rules": [
    {
      "binary": "/**",
      "host": "service.example.com",
      "id": "approved-service",
      "ports": [
        {
          "from": 443,
          "to": 443
        }
      ]
    }
  ]
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "data": {
      "rules": [
        {
          "binary": "/**",
          "host": "service.example.com",
          "id": "approved-service",
          "ports": [
            {
              "from": 443,
              "to": 443
            }
          ]
        }
      ]
    },
    "success": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /model-providers`

<span id="get-modelproviders"></span>

List Installation model providers

**Operation ID:** `listModelProviders`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<Model Provider>` | Yes | — |
| `data[].baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `data[].connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `data[].defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `data[].discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data[].id` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `data[].models[].contextWindow` | `integer` | No | minimum: 1 |
| `data[].models[].cost` | `object` | No | Cost in USD per million tokens. |
| `data[].models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.input` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.output` | `number` | Yes | minimum: 0 |
| `data[].models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `data[].models[].maxTokens` | `integer` | No | minimum: 1 |
| `data[].models[].name` | `string` | No | min length: 1; max length: 200 |
| `data[].protocol` | `"openai-responses" or "openai-completions"` | Yes | — |
| `data[].settingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "baseUrl": "https://inference.example.com/v1",
      "connectionTemplateIds": [
        "ctp_223e4567-e89b-42d3-a456-426614174000"
      ],
      "defaultModelId": "research-model",
      "displayName": "Research inference",
      "id": "mpr_123e4567-e89b-42d3-a456-426614174000",
      "models": [
        {
          "id": "research-model"
        }
      ],
      "protocol": "openai-responses",
      "settingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /model-providers`

<span id="post-modelproviders"></span>

Create an Installation model provider

**Operation ID:** `createModelProvider`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `models[].contextWindow` | `integer` | No | minimum: 1 |
| `models[].cost` | `object` | No | Cost in USD per million tokens. |
| `models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `models[].cost.input` | `number` | Yes | minimum: 0 |
| `models[].cost.output` | `number` | Yes | minimum: 0 |
| `models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `models[].maxTokens` | `integer` | No | minimum: 1 |
| `models[].name` | `string` | No | min length: 1; max length: 200 |
| `protocol` | `"openai-responses" or "openai-completions"` | Yes | — |

Example request
```json
{
  "baseUrl": "https://inference.example.com/v1",
  "connectionTemplateIds": [
    "ctp_223e4567-e89b-42d3-a456-426614174000"
  ],
  "defaultModelId": "research-model",
  "displayName": "Research inference",
  "models": [
    {
      "id": "research-model"
    }
  ],
  "protocol": "openai-responses"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Model Provider` | Yes | — |
| `data.baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `data.connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `data.defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `data.discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `data.models[].contextWindow` | `integer` | No | minimum: 1 |
| `data.models[].cost` | `object` | No | Cost in USD per million tokens. |
| `data.models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `data.models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `data.models[].cost.input` | `number` | Yes | minimum: 0 |
| `data.models[].cost.output` | `number` | Yes | minimum: 0 |
| `data.models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `data.models[].maxTokens` | `integer` | No | minimum: 1 |
| `data.models[].name` | `string` | No | min length: 1; max length: 200 |
| `data.protocol` | `"openai-responses" or "openai-completions"` | Yes | — |
| `data.settingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "baseUrl": "https://inference.example.com/v1",
    "connectionTemplateIds": [
      "ctp_223e4567-e89b-42d3-a456-426614174000"
    ],
    "defaultModelId": "research-model",
    "displayName": "Research inference",
    "id": "mpr_123e4567-e89b-42d3-a456-426614174000",
    "models": [
      {
        "id": "research-model"
      }
    ],
    "protocol": "openai-responses",
    "settingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /model-providers/{modelProviderId}`

<span id="get-modelprovidersmodelproviderid"></span>

Read a model provider

**Operation ID:** `getModelProvider`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `modelProviderId` | path | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "mpr_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Model Provider` | Yes | — |
| `data.baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `data.connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `data.defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `data.discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `data.models[].contextWindow` | `integer` | No | minimum: 1 |
| `data.models[].cost` | `object` | No | Cost in USD per million tokens. |
| `data.models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `data.models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `data.models[].cost.input` | `number` | Yes | minimum: 0 |
| `data.models[].cost.output` | `number` | Yes | minimum: 0 |
| `data.models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `data.models[].maxTokens` | `integer` | No | minimum: 1 |
| `data.models[].name` | `string` | No | min length: 1; max length: 200 |
| `data.protocol` | `"openai-responses" or "openai-completions"` | Yes | — |
| `data.settingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "baseUrl": "https://inference.example.com/v1",
    "connectionTemplateIds": [
      "ctp_223e4567-e89b-42d3-a456-426614174000"
    ],
    "defaultModelId": "research-model",
    "displayName": "Research inference",
    "id": "mpr_123e4567-e89b-42d3-a456-426614174000",
    "models": [
      {
        "id": "research-model"
      }
    ],
    "protocol": "openai-responses",
    "settingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /model-providers/{modelProviderId}`

<span id="put-modelprovidersmodelproviderid"></span>

Replace model provider settings if the saved fingerprint matches

**Operation ID:** `updateModelProvider`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `modelProviderId` | path | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "mpr_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `displayName` | `string` | Yes | min length: 1; max length: 200 |
| `expectedSettingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `models[].contextWindow` | `integer` | No | minimum: 1 |
| `models[].cost` | `object` | No | Cost in USD per million tokens. |
| `models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `models[].cost.input` | `number` | Yes | minimum: 0 |
| `models[].cost.output` | `number` | Yes | minimum: 0 |
| `models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `models[].maxTokens` | `integer` | No | minimum: 1 |
| `models[].name` | `string` | No | min length: 1; max length: 200 |
| `protocol` | `"openai-responses" or "openai-completions"` | Yes | — |

Example request
```json
{
  "baseUrl": "https://inference.example.com/v1",
  "connectionTemplateIds": [
    "ctp_223e4567-e89b-42d3-a456-426614174000"
  ],
  "defaultModelId": "research-model",
  "displayName": "Research inference",
  "expectedSettingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "models": [
    {
      "id": "research-model"
    }
  ],
  "protocol": "openai-responses"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Model Provider` | Yes | — |
| `data.baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `data.connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `data.defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `data.discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `data.displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data.id` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `data.models[].contextWindow` | `integer` | No | minimum: 1 |
| `data.models[].cost` | `object` | No | Cost in USD per million tokens. |
| `data.models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `data.models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `data.models[].cost.input` | `number` | Yes | minimum: 0 |
| `data.models[].cost.output` | `number` | Yes | minimum: 0 |
| `data.models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `data.models[].maxTokens` | `integer` | No | minimum: 1 |
| `data.models[].name` | `string` | No | min length: 1; max length: 200 |
| `data.protocol` | `"openai-responses" or "openai-completions"` | Yes | — |
| `data.settingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "baseUrl": "https://inference.example.com/v1",
    "connectionTemplateIds": [
      "ctp_223e4567-e89b-42d3-a456-426614174000"
    ],
    "defaultModelId": "research-model",
    "displayName": "Research inference",
    "id": "mpr_123e4567-e89b-42d3-a456-426614174000",
    "models": [
      {
        "id": "research-model"
      }
    ],
    "protocol": "openai-responses",
    "settingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/model-providers`

<span id="get-namespacesnamespaceidmodelproviders"></span>

List the model providers available when creating an Agent

**Operation ID:** `listUsableModelProviders`

**Permissions:** Requires create permission for Agent resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<Model Provider>` | Yes | — |
| `data[].baseUrl` | `string` | Yes | max length: 2048; pattern: `^https://`; HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation. |
| `data[].connectionTemplateIds` | `array<string>` | Yes | min items: 1; unique items: true; Installation Connection Templates for inference. The Namespace catalog includes only Templates that approve the inference POST. |
| `data[].defaultModelId` | `string` | No | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$`; Preferred model if available. List this ID unless discovery is set to 'all'. |
| `data[].discovery` | `"all" or "specific"` | No | Show all discovered models or only those in the configured list. Omit to use the list without discovery. |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200 |
| `data[].id` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].models` | `array<Model offered by this provider>` | Yes | max items: 256; List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model. |
| `data[].models[].contextWindow` | `integer` | No | minimum: 1 |
| `data[].models[].cost` | `object` | No | Cost in USD per million tokens. |
| `data[].models[].cost.cacheRead` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.cacheWrite` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.input` | `number` | Yes | minimum: 0 |
| `data[].models[].cost.output` | `number` | Yes | minimum: 0 |
| `data[].models[].id` | `string` | Yes | min length: 1; max length: 256; pattern: `^[^\s\x00-\x1f\x7f]+$` |
| `data[].models[].maxTokens` | `integer` | No | minimum: 1 |
| `data[].models[].name` | `string` | No | min length: 1; max length: 200 |
| `data[].protocol` | `"openai-responses" or "openai-completions"` | Yes | — |
| `data[].settingsFingerprint` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Fingerprint of the saved settings, used for conditional updates. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "baseUrl": "https://inference.example.com/v1",
      "connectionTemplateIds": [
        "ctp_223e4567-e89b-42d3-a456-426614174000"
      ],
      "defaultModelId": "research-model",
      "displayName": "Research inference",
      "id": "mpr_123e4567-e89b-42d3-a456-426614174000",
      "models": [
        {
          "id": "research-model"
        }
      ],
      "protocol": "openai-responses",
      "settingsFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /observability`

<span id="get-observability"></span>

Get the configured external observability destination

**Operation ID:** `getObservability`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.url` | `string (uri) or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "url": null
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /plugin-releases`

<span id="get-pluginreleases"></span>

List bundled plugins and Installation releases

**Operation ID:** `listInstallationPluginReleases`

**Permissions:** Requires read permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `installation` | `requested` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.canPublish` | `boolean` | Yes | — |
| `data.canUnpublish` | `boolean` | Yes | — |
| `data.installation` | `object` | No | — |
| `data.installation.canPublish` | `boolean` | Yes | — |
| `data.installation.canUnpublish` | `boolean` | Yes | — |
| `data.installation.plugins` | `array<object>` | Yes | — |
| `data.installation.plugins[].bundled` | `boolean` | Yes | — |
| `data.installation.plugins[].description` | `string` | No | — |
| `data.installation.plugins[].digest` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.installation.plugins[].id` | `string` | Yes | — |
| `data.installation.plugins[].logo` | `string` | No | — |
| `data.installation.plugins[].mcpServers` | `array<object>` | Yes | — |
| `data.installation.plugins[].mcpServers[].name` | `string` | Yes | — |
| `data.installation.plugins[].mcpServers[].url` | `string` | Yes | — |
| `data.installation.plugins[].name` | `string` | Yes | — |
| `data.installation.plugins[].skillNames` | `array<string>` | Yes | — |
| `data.installation.plugins[].sourceLabel` | `string` | No | — |
| `data.installation.plugins[].version` | `string` | No | — |
| `data.plugins` | `array<object>` | Yes | — |
| `data.plugins[].bundled` | `boolean` | Yes | — |
| `data.plugins[].description` | `string` | No | — |
| `data.plugins[].digest` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.plugins[].id` | `string` | Yes | — |
| `data.plugins[].logo` | `string` | No | — |
| `data.plugins[].mcpServers` | `array<object>` | Yes | — |
| `data.plugins[].mcpServers[].name` | `string` | Yes | — |
| `data.plugins[].mcpServers[].url` | `string` | Yes | — |
| `data.plugins[].name` | `string` | Yes | — |
| `data.plugins[].skillNames` | `array<string>` | Yes | — |
| `data.plugins[].sourceLabel` | `string` | No | — |
| `data.plugins[].version` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "canPublish": true,
    "canUnpublish": true,
    "plugins": [
      {
        "bundled": false,
        "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
        "id": "occ-import:62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
        "mcpServers": [],
        "name": "reporting",
        "skillNames": [
          "report"
        ],
        "version": "1.0.0"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /plugin-releases`

<span id="post-pluginreleases"></span>

Publish a reviewed plugin release for every Namespace

**Operation ID:** `publishInstallationPluginRelease`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object or object or object`.

Example request
```json
{
  "archiveBase64": "H4sIAAAAAAACA+3UzU7EIBQFYNZ9ioa4tPzEjpPwBsbZzROQGdKihRKgLjS+u0wxYzJ7GxPPt6G5t7QL7iFMy2A9e0mzJ79FFI99v67F7Srkbnd9XutSyIc9aQXZwJKyjuX35H/6oHfpNBqnqaJjziEpzvVgfO7COhmJzXHg9ZXEJRNM8NphtbiODr2nXjtTvhFNmGO2fiilNxOTLU1F1330k8Bfk17tNCVej40fn58OB+bOG+df9jf5l/tyJSD/G+i6rrlEV7V1BJqzSadoQy7BVe1xcU5H+25a/d1nzWXHTz2P5tpBmgAAAAAAAAAAAAAAAAAAAAC29wVtDqOTACgAAA==",
  "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
  "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
    "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
    "format": "agent-plugins",
    "id": "occ-plugin:reporting@1.0.0",
    "mcpServers": [],
    "name": "reporting",
    "skills": [
      "report"
    ],
    "unsupported": [],
    "version": "1.0.0"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /plugin-releases/details`

<span id="get-pluginreleasesdetails"></span>

Read a published plugin’s artwork, skill instructions and MCP endpoints

**Operation ID:** `getInstallationPluginReleaseDetails`

**Permissions:** Requires read permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `pluginId` | query | `string` | Yes | min length: 1; max length: 256 | "occ-plugin:microsoft-graph@1.0.1" |
| `scope` | query | `"installation"` | Yes | — | "installation" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.mcpServers` | `array<object>` | Yes | — |
| `data.mcpServers[].name` | `string` | Yes | — |
| `data.mcpServers[].publicDiscovery` | `boolean` | Yes | — |
| `data.mcpServers[].url` | `string` | Yes | — |
| `data.presentation` | `object` | No | — |
| `data.presentation.category` | `string` | No | — |
| `data.presentation.developerName` | `string` | No | — |
| `data.presentation.displayName` | `string` | No | — |
| `data.presentation.license` | `string` | No | — |
| `data.presentation.logo` | `string` | No | — |
| `data.presentation.logoDark` | `string` | No | — |
| `data.presentation.longDescription` | `string` | No | — |
| `data.presentation.prompts` | `array<string>` | No | — |
| `data.presentation.screenshots` | `array<string>` | No | — |
| `data.presentation.shortDescription` | `string` | No | — |
| `data.presentation.skillIcons` | `object<string, string>` | No | — |
| `data.presentation.sourceUrl` | `string` | No | — |
| `data.presentation.websiteUrl` | `string` | No | — |
| `data.skills` | `array<object>` | Yes | — |
| `data.skills[].description` | `string` | No | — |
| `data.skills[].instructions` | `string` | Yes | — |
| `data.skills[].name` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "mcpServers": [],
    "skills": [
      {
        "description": "Work with Microsoft Graph.",
        "instructions": "# Microsoft Graph\n\nUse the configured account.",
        "name": "oce-microsoft-graph"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /plugin-releases/marketplace`

<span id="post-pluginreleasesmarketplace"></span>

List plugins in an uploaded archive or public GitHub repository

**Operation ID:** `listInstallationPluginMarketplace`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object`.

Example request
```json
{
  "ref": "main",
  "repositoryUrl": "https://github.com/example/marketplace"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.commit` | `string` | No | pattern: `^[0-9a-f]{40}$` |
| `data.entries` | `array<object>` | Yes | — |
| `data.entries[].available` | `boolean` | Yes | — |
| `data.entries[].description` | `string` | No | — |
| `data.entries[].name` | `string` | Yes | — |
| `data.entries[].unavailableReason` | `string` | No | — |
| `data.standalone` | `true` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "entries": [
      {
        "available": true,
        "name": "reporting"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /plugin-releases/preview`

<span id="post-pluginreleasespreview"></span>

Preview an upload, public GitHub plugin or remote MCP URL

**Operation ID:** `previewInstallationPluginRelease`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object or object or object or object`.

Example request
```json
{
  "archiveBase64": "H4sIAAAAAAACA+3UzU7EIBQFYNZ9ioa4tPzEjpPwBsbZzROQGdKihRKgLjS+u0wxYzJ7GxPPt6G5t7QL7iFMy2A9e0mzJ79FFI99v67F7Srkbnd9XutSyIc9aQXZwJKyjuX35H/6oHfpNBqnqaJjziEpzvVgfO7COhmJzXHg9ZXEJRNM8NphtbiODr2nXjtTvhFNmGO2fiilNxOTLU1F1330k8Bfk17tNCVej40fn58OB+bOG+df9jf5l/tyJSD/G+i6rrlEV7V1BJqzSadoQy7BVe1xcU5H+25a/d1nzWXHTz2P5tpBmgAAAAAAAAAAAAAAAAAAAAC29wVtDqOTACgAAA=="
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
    "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
    "format": "agent-plugins",
    "id": "occ-plugin:reporting@1.0.0",
    "mcpServers": [],
    "name": "reporting",
    "skills": [
      "report"
    ],
    "unsupported": [],
    "version": "1.0.0"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /plugin-releases/tools`

<span id="post-pluginreleasestools"></span>

List public MCP tools at a published plugin endpoint without sending credentials

**Operation ID:** `discoverInstallationPluginReleaseTools`

**Permissions:** Requires read permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `installation` | `requested` |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `pluginId` | `string` | Yes | min length: 1; max length: 256 |
| `scope` | `"installation"` | Yes | — |
| `slot` | `string` | Yes | min length: 1; max length: 128 |

Example request
```json
{
  "pluginId": "occ-import:62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
  "scope": "installation",
  "slot": "docs"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.tools` | `array<string>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "tools": [
      "search"
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /plugin-releases/{digest}`

<span id="delete-pluginreleasesdigest"></span>

Unpublish an Installation plugin release

**Operation ID:** `unpublishInstallationPluginRelease`

**Permissions:** Requires administer permission on the requested Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `digest` | path | `string` | Yes | pattern: `^[a-f0-9]{64}$` | "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

<span id="namespaces"></span>

### Namespaces

| Operation | Summary |
| --- | --- |
| [`GET /namespaces`](#get-namespaces) | List authorized Namespaces |
| [`POST /namespaces`](#post-namespaces) | Create an Installation-owned Namespace |
| [`DELETE /namespaces/{namespaceId}`](#delete-namespacesnamespaceid) | Begin or retry deletion of an empty Installation-owned Namespace |
| [`GET /namespaces/{namespaceId}`](#get-namespacesnamespaceid) | Get an exact Installation-owned Namespace |
| [`GET /namespaces/{namespaceId}/agent-capabilities`](#get-namespacesnamespaceidagentcapabilities) | Report the Installation capabilities that Agent creation in this Namespace needs, for a caller who may create Agents there |
| [`GET /namespaces/{namespaceId}/audit-capture-policy`](#get-namespacesnamespaceidauditcapturepolicy) | Get the effective Namespace audit capture policy |
| [`PUT /namespaces/{namespaceId}/audit-capture-policy`](#put-namespacesnamespaceidauditcapturepolicy) | Narrow capture in a permitted Namespace |
| [`GET /namespaces/{namespaceId}/permissions`](#get-namespacesnamespaceidpermissions) | Report advisory primary IAM permissions on a readable Namespace, not authorization for a later operation |
| [`GET /namespaces/{namespaceId}/plugin-releases`](#get-namespacesnamespaceidpluginreleases) | List plugin releases published in this Namespace |
| [`POST /namespaces/{namespaceId}/plugin-releases`](#post-namespacesnamespaceidpluginreleases) | Publish a reviewed plugin release in this Namespace |
| [`GET /namespaces/{namespaceId}/plugin-releases/details`](#get-namespacesnamespaceidpluginreleasesdetails) | Read a published plugin’s artwork, skill instructions and MCP endpoints |
| [`POST /namespaces/{namespaceId}/plugin-releases/marketplace`](#post-namespacesnamespaceidpluginreleasesmarketplace) | List plugins in an uploaded archive or public GitHub repository |
| [`POST /namespaces/{namespaceId}/plugin-releases/preview`](#post-namespacesnamespaceidpluginreleasespreview) | Preview an upload, public GitHub plugin or remote MCP URL |
| [`POST /namespaces/{namespaceId}/plugin-releases/tools`](#post-namespacesnamespaceidpluginreleasestools) | List public MCP tools at a published plugin endpoint without sending credentials |
| [`DELETE /namespaces/{namespaceId}/plugin-releases/{digest}`](#delete-namespacesnamespaceidpluginreleasesdigest) | Unpublish a Namespace plugin release |

#### `GET /namespaces`

<span id="get-namespaces"></span>

List authorized Namespaces

**Operation ID:** `listNamespaces`

**Permissions:** Only Namespace resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `each_returned` |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data[].existingNamespace` | `string` | No | min length: 1; max length: 63; pattern: `^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$` |
| `data[].id` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].status` | `"provisioning" or "ready" or "failed" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "id": "ns_123e4567-e89b-42d3-a456-426614174000",
      "name": "engineering",
      "status": "ready"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces`

<span id="post-namespaces"></span>

Create an Installation-owned Namespace

**Operation ID:** `createNamespace`

**Permissions:** Requires create permission for Namespace resources in the Installation. Requires administer permission on the Installation when selecting an existing Kubernetes namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `namespace` | `installation` |
| `administer` | `installation` | `requested` (when selecting an existing namespace) |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `existingNamespace` | `string` | No | min length: 1; max length: 63; pattern: `^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$` |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |

Example request
```json
{
  "name": "engineering"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.existingNamespace` | `string` | No | min length: 1; max length: 63; pattern: `^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$` |
| `data.id` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.status` | `"provisioning" or "ready" or "failed" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "ns_123e4567-e89b-42d3-a456-426614174000",
    "name": "engineering",
    "status": "provisioning"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}`

<span id="delete-namespacesnamespaceid"></span>

Begin or retry deletion of an empty Installation-owned Namespace

**Operation ID:** `deleteNamespace`

**Permissions:** Requires delete permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.existingNamespace` | `string` | No | min length: 1; max length: 63; pattern: `^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$` |
| `data.id` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.status` | `"provisioning" or "ready" or "failed" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "ns_123e4567-e89b-42d3-a456-426614174000",
    "name": "engineering",
    "status": "deleting"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}`

<span id="get-namespacesnamespaceid"></span>

Get an exact Installation-owned Namespace

**Operation ID:** `getNamespace`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.existingNamespace` | `string` | No | min length: 1; max length: 63; pattern: `^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$` |
| `data.id` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.status` | `"provisioning" or "ready" or "failed" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "ns_123e4567-e89b-42d3-a456-426614174000",
    "name": "engineering",
    "status": "ready"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agent-capabilities`

<span id="get-namespacesnamespaceidagentcapabilities"></span>

Report the Installation capabilities that Agent creation in this Namespace needs, for a caller who may create Agents there

**Operation ID:** `getNamespaceAgentCapabilities`

**Permissions:** Requires create permission for Agent resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.capabilities` | `object` | Yes | The Installation capabilities that apply to Agent creation in this Namespace, as GET /installation reports them, including browser-access availability and guided provisioning. |
| `data.capabilities.agentProvisioning` | `object` | No | — |
| `data.capabilities.agentProvisioning.executionModes` | `array<"embedded" or "dedicated">` | Yes | min items: 1; max items: 2 |
| `data.capabilities.dedicatedModelDelivery` | `"direct" or "interceptor" or "proxy"` | No | — |
| `data.capabilities.deviceAuthorization` | `true` | No | — |
| `data.capabilities.modelCredentialSourcePresets` | `array<"openai" or "codex-pat">` | No | — |
| `data.capabilities.nativeAdmin` | `true` | No | — |
| `data.capabilities.nativeWorkers` | `object` | No | Present only when dedicated native OpenClaw can be admitted, and says where its native worker support comes from. |
| `data.capabilities.nativeWorkers.support` | `"pinned-runtime" or "custom-image"` | Yes | — |
| `data.capabilities.openclaw` | `object` | No | — |
| `data.capabilities.openclaw.embeddedModelSources` | `true` | No | The selected Compute and TokenService can deliver static model Credential Sources to embedded OpenClaw. |
| `data.capabilities.openclaw.executionModes` | `array<"embedded" or "dedicated">` | Yes | max items: 2; unique items: true; The OpenClaw execution modes this Installation's Sandbox Driver and runtime let an Agent deploy. Agent save refuses Embedded with a selected Sandbox Driver, and Dedicated when the Sandbox Driver's settings refuse it (settingRefusals); it saves Dedicated without a Sandbox Driver that can provision it, which deploy refuses. Empty when no mode can deploy: a selected Sandbox Driver refuses Embedded execution, Dedicated needs one that can provision dedicated OpenClaw with settings that allow it, and a selected Sandbox Driver that is unavailable admits neither. |
| `data.capabilities.openclaw.sandboxDriverUnavailable` | `true` | No | Present while the selected Sandbox Driver is unavailable. executionModes is then empty until it returns, and Agent save and deploy answer 503 DEPENDENCY_UNAVAILABLE. |
| `data.capabilities.openclaw.settingRefusals` | `object` | No | Present when the selected Sandbox Driver can provision a mode missing from executionModes but its settings refuse it. Each value is the message Agent save and deploy return for that mode, naming the setting an operator changes. Absent for other reasons a mode is missing. |
| `data.capabilities.openclaw.settingRefusals.dedicated` | `string` | No | min length: 1 |
| `data.capabilities.pluginCatalogs` | `array<object>` | No | — |
| `data.capabilities.pluginCatalogs[].harnessId` | `"openclaw" or "codex"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.catalog` | `"default" or "combined" or "namespace"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginDiscovery.credential` | `"required" or "none"` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.agent` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.plugin` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.approvers.tools` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver` | `PluginDriverIdentity` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.id` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driver.implementation` | `string` | Yes | min length: 1 |
| `data.capabilities.pluginCatalogs[].pluginPolicies.driverPolicySchema` | `object<string, any>` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp` | `object` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.managedMcp.approval` | `array<"all_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.policyScopeByPlugin` | `object<string, "enablement_only" or "tool_human_approval">` | No | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.toolDefaults.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools` | `object` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.enabled` | `boolean` | Yes | — |
| `data.capabilities.pluginCatalogs[].pluginPolicies.tools.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.capabilities.savedModelProviders` | `true` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "capabilities": {
      "modelCredentialSourcePresets": [
        "openai",
        "codex-pat"
      ],
      "openclaw": {
        "executionModes": [
          "dedicated"
        ]
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/audit-capture-policy`

<span id="get-namespacesnamespaceidauditcapturepolicy"></span>

Get the effective Namespace audit capture policy

**Operation ID:** `getNamespaceAuditCapturePolicy`

**Permissions:** Requires administer permission for Installation resources in the Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `installation` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.effective` | `object or object` | Yes | — |
| `data.installationVersion` | `string` | Yes | min length: 1; max length: 100 |
| `data.override` | `object or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "effective": {
      "capacityBytes": 10485760,
      "contentRetentionDays": 7,
      "enabled": true,
      "maxItemBytes": 65536,
      "version": "123e4567-e89b-42d3-a456-426614174000"
    },
    "installationVersion": "123e4567-e89b-42d3-a456-426614174000",
    "override": null
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /namespaces/{namespaceId}/audit-capture-policy`

<span id="put-namespacesnamespaceidauditcapturepolicy"></span>

Narrow capture in a permitted Namespace

**Operation ID:** `updateNamespaceAuditCapturePolicy`

**Permissions:** Requires administer permission for Installation resources in the Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `installation` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `enabled` | `boolean` | Yes | — |

Example request
```json
{
  "enabled": false
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.effective` | `object or object` | Yes | — |
| `data.installationVersion` | `string` | Yes | min length: 1; max length: 100 |
| `data.override` | `object or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "effective": {
      "enabled": false,
      "version": "123e4567-e89b-42d3-a456-426614174000.123e4567-e89b-42d3-a456-426614174000"
    },
    "installationVersion": "123e4567-e89b-42d3-a456-426614174000",
    "override": {
      "policy": {
        "enabled": false
      },
      "updatedAt": "2026-10-01T12:00:00.000Z",
      "updatedBy": "prn_123e4567-e89b-42d3-a456-426614174000",
      "version": "123e4567-e89b-42d3-a456-426614174000"
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/permissions`

<span id="get-namespacesnamespaceidpermissions"></span>

Report advisory primary IAM permissions on a readable Namespace, not authorization for a later operation

**Operation ID:** `getNamespaceCallerPermissions`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agents` | `object` | Yes | — |
| `data.agents.create` | `boolean` | Yes | Whether the selected IAM Driver allows Agent creation in this Namespace now. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.delete` | `boolean` | Yes | Whether the selected IAM Driver allows deletion of this exact Namespace now. Advisory only: remaining resources, required Preset deletion permissions, or a later authorization decision can still prevent deletion. |
| `data.installation` | `object` | Yes | — |
| `data.installation.administer` | `boolean` | Yes | Whether the selected IAM Driver allows Installation administer now, which Installation-wide operations such as listing Backends need. The check targets the Installation, not this Namespace. Advisory only: a later authorization decision can still prevent the operation. |
| `data.publishPlugins` | `boolean` | Yes | Whether the caller may publish plugin releases in this Namespace. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agents": {
      "create": true
    },
    "delete": true,
    "installation": {
      "administer": true
    },
    "publishPlugins": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/plugin-releases`

<span id="get-namespacesnamespaceidpluginreleases"></span>

List plugin releases published in this Namespace

**Operation ID:** `listPluginReleases`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.canPublish` | `boolean` | Yes | — |
| `data.canUnpublish` | `boolean` | Yes | — |
| `data.installation` | `object` | No | — |
| `data.installation.canPublish` | `boolean` | Yes | — |
| `data.installation.canUnpublish` | `boolean` | Yes | — |
| `data.installation.plugins` | `array<object>` | Yes | — |
| `data.installation.plugins[].bundled` | `boolean` | Yes | — |
| `data.installation.plugins[].description` | `string` | No | — |
| `data.installation.plugins[].digest` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.installation.plugins[].id` | `string` | Yes | — |
| `data.installation.plugins[].logo` | `string` | No | — |
| `data.installation.plugins[].mcpServers` | `array<object>` | Yes | — |
| `data.installation.plugins[].mcpServers[].name` | `string` | Yes | — |
| `data.installation.plugins[].mcpServers[].url` | `string` | Yes | — |
| `data.installation.plugins[].name` | `string` | Yes | — |
| `data.installation.plugins[].skillNames` | `array<string>` | Yes | — |
| `data.installation.plugins[].sourceLabel` | `string` | No | — |
| `data.installation.plugins[].version` | `string` | No | — |
| `data.plugins` | `array<object>` | Yes | — |
| `data.plugins[].bundled` | `boolean` | Yes | — |
| `data.plugins[].description` | `string` | No | — |
| `data.plugins[].digest` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.plugins[].id` | `string` | Yes | — |
| `data.plugins[].logo` | `string` | No | — |
| `data.plugins[].mcpServers` | `array<object>` | Yes | — |
| `data.plugins[].mcpServers[].name` | `string` | Yes | — |
| `data.plugins[].mcpServers[].url` | `string` | Yes | — |
| `data.plugins[].name` | `string` | Yes | — |
| `data.plugins[].skillNames` | `array<string>` | Yes | — |
| `data.plugins[].sourceLabel` | `string` | No | — |
| `data.plugins[].version` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "canPublish": true,
    "canUnpublish": true,
    "plugins": [
      {
        "bundled": false,
        "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
        "id": "occ-import:62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
        "mcpServers": [],
        "name": "reporting",
        "skillNames": [
          "report"
        ],
        "version": "1.0.0"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/plugin-releases`

<span id="post-namespacesnamespaceidpluginreleases"></span>

Publish a reviewed plugin release in this Namespace

**Operation ID:** `publishPluginRelease`

**Permissions:** Requires publish_plugins permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `publish_plugins` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object or object or object`.

Example request
```json
{
  "archiveBase64": "H4sIAAAAAAACA+3UzU7EIBQFYNZ9ioa4tPzEjpPwBsbZzROQGdKihRKgLjS+u0wxYzJ7GxPPt6G5t7QL7iFMy2A9e0mzJ79FFI99v67F7Srkbnd9XutSyIc9aQXZwJKyjuX35H/6oHfpNBqnqaJjziEpzvVgfO7COhmJzXHg9ZXEJRNM8NphtbiODr2nXjtTvhFNmGO2fiilNxOTLU1F1330k8Bfk17tNCVej40fn58OB+bOG+df9jf5l/tyJSD/G+i6rrlEV7V1BJqzSadoQy7BVe1xcU5H+25a/d1nzWXHTz2P5tpBmgAAAAAAAAAAAAAAAAAAAAC29wVtDqOTACgAAA==",
  "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
  "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
    "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
    "format": "agent-plugins",
    "id": "occ-plugin:reporting@1.0.0",
    "mcpServers": [],
    "name": "reporting",
    "skills": [
      "report"
    ],
    "unsupported": [],
    "version": "1.0.0"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/plugin-releases/details`

<span id="get-namespacesnamespaceidpluginreleasesdetails"></span>

Read a published plugin’s artwork, skill instructions and MCP endpoints

**Operation ID:** `getPluginReleaseDetails`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `pluginId` | query | `string` | Yes | min length: 1; max length: 256 | "occ-plugin:microsoft-graph@1.0.1" |
| `scope` | query | `"installation" or "namespace"` | Yes | — | "installation" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.mcpServers` | `array<object>` | Yes | — |
| `data.mcpServers[].name` | `string` | Yes | — |
| `data.mcpServers[].publicDiscovery` | `boolean` | Yes | — |
| `data.mcpServers[].url` | `string` | Yes | — |
| `data.presentation` | `object` | No | — |
| `data.presentation.category` | `string` | No | — |
| `data.presentation.developerName` | `string` | No | — |
| `data.presentation.displayName` | `string` | No | — |
| `data.presentation.license` | `string` | No | — |
| `data.presentation.logo` | `string` | No | — |
| `data.presentation.logoDark` | `string` | No | — |
| `data.presentation.longDescription` | `string` | No | — |
| `data.presentation.prompts` | `array<string>` | No | — |
| `data.presentation.screenshots` | `array<string>` | No | — |
| `data.presentation.shortDescription` | `string` | No | — |
| `data.presentation.skillIcons` | `object<string, string>` | No | — |
| `data.presentation.sourceUrl` | `string` | No | — |
| `data.presentation.websiteUrl` | `string` | No | — |
| `data.skills` | `array<object>` | Yes | — |
| `data.skills[].description` | `string` | No | — |
| `data.skills[].instructions` | `string` | Yes | — |
| `data.skills[].name` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "mcpServers": [],
    "skills": [
      {
        "description": "Work with Microsoft Graph.",
        "instructions": "# Microsoft Graph\n\nUse the configured account.",
        "name": "oce-microsoft-graph"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/plugin-releases/marketplace`

<span id="post-namespacesnamespaceidpluginreleasesmarketplace"></span>

List plugins in an uploaded archive or public GitHub repository

**Operation ID:** `listPluginMarketplace`

**Permissions:** Requires publish_plugins permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `publish_plugins` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object`.

Example request
```json
{
  "ref": "main",
  "repositoryUrl": "https://github.com/example/marketplace"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.commit` | `string` | No | pattern: `^[0-9a-f]{40}$` |
| `data.entries` | `array<object>` | Yes | — |
| `data.entries[].available` | `boolean` | Yes | — |
| `data.entries[].description` | `string` | No | — |
| `data.entries[].name` | `string` | Yes | — |
| `data.entries[].unavailableReason` | `string` | No | — |
| `data.standalone` | `true` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "entries": [
      {
        "available": true,
        "name": "reporting"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/plugin-releases/preview`

<span id="post-namespacesnamespaceidpluginreleasespreview"></span>

Preview an upload, public GitHub plugin or remote MCP URL

**Operation ID:** `previewPluginRelease`

**Permissions:** Requires publish_plugins permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `publish_plugins` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object or object or object or object`.

Example request
```json
{
  "archiveBase64": "H4sIAAAAAAACA+3UzU7EIBQFYNZ9ioa4tPzEjpPwBsbZzROQGdKihRKgLjS+u0wxYzJ7GxPPt6G5t7QL7iFMy2A9e0mzJ79FFI99v67F7Srkbnd9XutSyIc9aQXZwJKyjuX35H/6oHfpNBqnqaJjziEpzvVgfO7COhmJzXHg9ZXEJRNM8NphtbiODr2nXjtTvhFNmGO2fiilNxOTLU1F1330k8Bfk17tNCVej40fn58OB+bOG+df9jf5l/tyJSD/G+i6rrlEV7V1BJqzSadoQy7BVe1xcU5H+25a/d1nzWXHTz2P5tpBmgAAAAAAAAAAAAAAAAAAAAC29wVtDqOTACgAAA=="
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `422` | The uploaded plugin package cannot be inspected. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "archiveSha256": "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
    "digest": "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
    "format": "agent-plugins",
    "id": "occ-plugin:reporting@1.0.0",
    "mcpServers": [],
    "name": "reporting",
    "skills": [
      "report"
    ],
    "unsupported": [],
    "version": "1.0.0"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/plugin-releases/tools`

<span id="post-namespacesnamespaceidpluginreleasestools"></span>

List public MCP tools at a published plugin endpoint without sending credentials

**Operation ID:** `discoverPluginReleaseTools`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `pluginId` | `string` | Yes | min length: 1; max length: 256 |
| `scope` | `"installation" or "namespace"` | Yes | — |
| `slot` | `string` | Yes | min length: 1; max length: 128 |

Example request
```json
{
  "pluginId": "occ-import:62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
  "scope": "namespace",
  "slot": "docs"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.tools` | `array<string>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "tools": [
      "search"
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/plugin-releases/{digest}`

<span id="delete-namespacesnamespaceidpluginreleasesdigest"></span>

Unpublish a Namespace plugin release

**Operation ID:** `unpublishPluginRelease`

**Permissions:** Requires publish_plugins permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `publish_plugins` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `digest` | path | `string` | Yes | pattern: `^[a-f0-9]{64}$` | "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

<span id="agents"></span>

### Agents

| Operation | Summary |
| --- | --- |
| [`POST /agents/{agentId}/chat`](#post-agentsagentidchat) | Submit an Agent turn and receive native JSON or SSE |
| [`GET /namespaces/{namespaceId}/agents`](#get-namespacesnamespaceidagents) | List authorized Agents in one exact Namespace |
| [`POST /namespaces/{namespaceId}/agents`](#post-namespacesnamespaceidagents) | Create a Namespace-owned Agent |
| [`GET /namespaces/{namespaceId}/agents/configuration-schema`](#get-namespacesnamespaceidagentsconfigurationschema) | Get the configuration JSON Schema and display hints of the pinned OpenClaw runtime, which describe Agent Configuration values |
| [`POST /namespaces/{namespaceId}/agents/device-authorizations`](#post-namespacesnamespaceidagentsdeviceauthorizations) | Experimental: Start a private device login for Agent configuration |
| [`DELETE /namespaces/{namespaceId}/agents/device-authorizations/{sessionId}`](#delete-namespacesnamespaceidagentsdeviceauthorizationssessionid) | Experimental: Discard a local device login without upstream revocation |
| [`POST /namespaces/{namespaceId}/agents/device-authorizations/{sessionId}/poll`](#post-namespacesnamespaceidagentsdeviceauthorizationssessionidpoll) | Experimental: Complete device login without returning credential material |
| [`POST /namespaces/{namespaceId}/agents/import-preview`](#post-namespacesnamespaceidagentsimportpreview) | Stream a gzip backup to protected Compute staging for owner review; create no Agent |
| [`GET /namespaces/{namespaceId}/agents/import-preview/{previewId}`](#get-namespacesnamespaceidagentsimportpreviewpreviewid) | Read the original owner's unexpired verified Gateway import and private workspace inventory |
| [`POST /namespaces/{namespaceId}/agents/models`](#post-namespacesnamespaceidagentsmodels) | List models for Agent creation using a saved provider and Credential Source or a supplied credential |
| [`POST /namespaces/{namespaceId}/agents/plugins`](#post-namespacesnamespaceidagentsplugins) | List or search available plugins for Agent creation using the selected Driver; credential choices include only readable Sources |
| [`POST /namespaces/{namespaceId}/agents/plugins/details`](#post-namespacesnamespaceidagentspluginsdetails) | Read plugin details using the selected Driver; managed MCP discovery requires operate access to the selected Source |
| [`POST /namespaces/{namespaceId}/agents/provision`](#post-namespacesnamespaceidagentsprovision) | Create a new Agent and queue first-time provisioning |
| [`GET /namespaces/{namespaceId}/agents/provision/{workId}`](#get-namespacesnamespaceidagentsprovisionworkid) | Get first-time provisioning status for one exact work item |
| [`POST /namespaces/{namespaceId}/agents/provision/{workId}/retry`](#post-namespacesnamespaceidagentsprovisionworkidretry) | Retry failed first-time provisioning for one exact work item |
| [`GET /namespaces/{namespaceId}/agents/repository-options`](#get-namespacesnamespaceidagentsrepositoryoptions) | List approved repository choices for Agent creation in one Namespace |
| [`POST /namespaces/{namespaceId}/agents/validate`](#post-namespacesnamespaceidagentsvalidate) | Check an unsaved Agent Configuration, plugin selections, initial workspace files and Harness authentication as Configuration and Agent create would, without saving anything |
| [`DELETE /namespaces/{namespaceId}/agents/{agentId}`](#delete-namespacesnamespaceidagentsagentid) | Begin or retry deletion of the requested Agent and its Agent revisions |
| [`GET /namespaces/{namespaceId}/agents/{agentId}`](#get-namespacesnamespaceidagentsagentid) | Get an exact Namespace-owned Agent |
| [`PATCH /namespaces/{namespaceId}/agents/{agentId}`](#patch-namespacesnamespaceidagentsagentid) | Replace an exact Namespace-owned Agent's editable draft |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/audit-deletion`](#get-namespacesnamespaceidagentsagentidauditdeletion) | Read the status of a deleted Agent audit deletion request |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/audit-deletion`](#post-namespacesnamespaceidagentsagentidauditdeletion) | Request deletion of retained audit records for one deleted Agent |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/audit-events`](#get-namespacesnamespaceidagentsagentidauditevents) | List audit metadata for one Agent |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/audit-events/{auditEventId}/content/{ref}`](#get-namespacesnamespaceidagentsagentidauditeventsauditeventidcontentref) | Read protected content for one exact Agent audit event |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/audit-events/{auditEventId}/message`](#get-namespacesnamespaceidagentsagentidauditeventsauditeventidmessage) | Read the message or tool details linked to an Agent audit event |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/automations`](#get-namespacesnamespaceidagentsagentidautomations) | List an Agent's native cron automations |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/automations`](#post-namespacesnamespaceidagentsagentidautomations) | Create a native cron automation for an Agent |
| [`DELETE /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`](#delete-namespacesnamespaceidagentsagentidautomationsautomationid) | Delete a native cron automation |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`](#get-namespacesnamespaceidagentsagentidautomationsautomationid) | Get a native cron automation |
| [`PATCH /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`](#patch-namespacesnamespaceidagentsagentidautomationsautomationid) | Update a native cron automation |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}/runs`](#get-namespacesnamespaceidagentsagentidautomationsautomationidruns) | List native execution history for a cron automation |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/credential-sources/{credentialSourceId}/withdraw`](#post-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdraw) | Revoke one credential source from the selected Agent revision |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/credential-sources/{credentialSourceId}/withdrawal`](#get-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdrawal) | Get the withdrawal state of a credential source for an Agent |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/credentials/push`](#post-namespacesnamespaceidagentsagentidcredentialspush) | Retry delivery for selected deployed Agent credential sources |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/deploy`](#post-namespacesnamespaceidagentsagentiddeploy) | Save an Agent revision from the Agent's saved settings |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/deploy-first`](#post-namespacesnamespaceidagentsagentiddeployfirst) | Admit the first deployment of an exact reviewed Configuration; requires Configuration read |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/deploy-first/{key}/{expectedConfigurationId}/{expectedGeneration}`](#get-namespacesnamespaceidagentsagentiddeployfirstkeyexpectedconfigurationidexpectedgeneration) | Read an exact first-deployment receipt; null does not prove failure; requires Configuration read |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/device-authorizations`](#post-namespacesnamespaceidagentsagentiddeviceauthorizations) | Experimental: Start a private device login for Agent configuration |
| [`DELETE /namespaces/{namespaceId}/agents/{agentId}/device-authorizations/{sessionId}`](#delete-namespacesnamespaceidagentsagentiddeviceauthorizationssessionid) | Experimental: Discard a local device login without upstream revocation |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/device-authorizations/{sessionId}/poll`](#post-namespacesnamespaceidagentsagentiddeviceauthorizationssessionidpoll) | Experimental: Complete device login without returning credential material |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/driver-configurations`](#get-namespacesnamespaceidagentsagentiddriverconfigurations) | Discover authorized Agent Driver configuration contributions |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/harness-status`](#get-namespacesnamespaceidagentsagentidharnessstatus) | Read the Sandbox Driver's record of a running Agent's dedicated Harness Sandbox |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/native-admin`](#get-namespacesnamespaceidagentsagentidnativeadmin) | Resolve native admin UI launch availability for one Agent |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/native-admin/confirm`](#post-namespacesnamespaceidagentsagentidnativeadminconfirm) | Confirm a native Agent browser challenge |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/native-admin/launch`](#post-namespacesnamespaceidagentsagentidnativeadminlaunch) | Create a browser-bound native Agent launch |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/permissions`](#get-namespacesnamespaceidagentsagentidpermissions) | Report advisory primary IAM permissions on a readable Agent, not authorization for a later operation |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/plugins`](#post-namespacesnamespaceidagentsagentidplugins) | List or search plugins for an active Agent; caller needs Agent read/update. Hosted discovery uses the Agent's bound Source with the corresponding caller and Agent operate grants |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/plugins/capabilities`](#get-namespacesnamespaceidagentsagentidpluginscapabilities) | Read selected Plugin Driver policy capabilities for an active Agent with caller Agent read/update permission |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/plugins/details`](#post-namespacesnamespaceidagentsagentidpluginsdetails) | Read plugin details for an active Agent with Agent read/update access. Hosted discovery uses the Agent's bound credential. Managed MCP discovery requires caller Source operate access or a valid saved Plugin binding with the Agent's Source operate grant |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/repository-approval-scopes`](#get-namespacesnamespaceidagentsagentidrepositoryapprovalscopes) | Review resolved repository scope before explicitly approving it |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/repository-approvals`](#get-namespacesnamespaceidagentsagentidrepositoryapprovals) | Read attributable repository approvals and removed generations for one Agent |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/repository-approvals/{approvalId}/remove`](#post-namespacesnamespaceidagentsagentidrepositoryapprovalsapprovalidremove) | Remove repository approval independently of configuration or runtime cleanup |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/repository-options`](#get-namespacesnamespaceidagentsagentidrepositoryoptions) | List approved repository choices for updating one Agent |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/revisions/{revisionId}/sandbox-policy/{facet}/recommendations`](#get-namespacesnamespaceidagentsagentidrevisionsrevisionidsandboxpolicyfacetrecommendations) | Read policy suggestions for the requested Agent revision |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/runtime-credentials`](#get-namespacesnamespaceidagentsagentidruntimecredentials) | Get metadata for one Agent's provisioned runtime credentials |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/runtime-credentials`](#post-namespacesnamespaceidagentsagentidruntimecredentials) | Provision initial runtime credentials for one undeployed Agent |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/runtime-images`](#get-namespacesnamespaceidagentsagentidruntimeimages) | Read observed images and source commits for an Agent's active runtime |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}`](#get-namespacesnamespaceidagentsagentidsandboxpolicyfacet) | Read one Agent sandbox policy and delegation ceiling |
| [`PUT /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}`](#put-namespacesnamespaceidagentsagentidsandboxpolicyfacet) | Replace an Agent's network policy additions |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/apply`](#post-namespacesnamespaceidagentsagentidsandboxpolicyfacetapply) | Queue policy application to the running Agent revision, optionally replacing saved additions |
| [`PATCH /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/editing`](#patch-namespacesnamespaceidagentsagentidsandboxpolicyfacetediting) | Temporarily enable or disable future policy edits for one Agent |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/validate`](#post-namespacesnamespaceidagentsagentidsandboxpolicyfacetvalidate) | Preview Agent network policy admission without saving or applying |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/stop`](#post-namespacesnamespaceidagentsagentidstop) | Stop one Agent and keep its saved Agent revision and persistent state |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/workspace/files/{name}`](#get-namespacesnamespaceidagentsagentidworkspacefilesname) | Read an allowed workspace file from one active Agent |
| [`PUT /namespaces/{namespaceId}/agents/{agentId}/workspace/files/{name}`](#put-namespacesnamespaceidagentsagentidworkspacefilesname) | Create or replace an allowed workspace file for one active Agent |
| [`POST /namespaces/{namespaceId}/channel-directory/lookup`](#post-namespacesnamespaceidchanneldirectorylookup) | Search a channel directory using an authorized Credential Source |
| [`GET /namespaces/{namespaceId}/deleted-agents`](#get-namespacesnamespaceiddeletedagents) | Discover authorized deleted Agents from durable tombstones |
| [`GET /namespaces/{namespaceId}/deleted-agents/{agentId}`](#get-namespacesnamespaceiddeletedagentsagentid) | Read one authorized deleted Agent tombstone |
| [`GET /native-admin/return/{agentKey}`](#get-nativeadminreturnagentkey) | Resolve an authorized Agent from a copied native chat link |

#### `POST /agents/{agentId}/chat`

<span id="post-agentsagentidchat"></span>

Submit an Agent turn and receive native JSON or SSE

**Operation ID:** `chatWithAgent`

**Permissions:** Requires interact permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `interact` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `messages` | `array<any>` | Yes | — |
| `model` | `"openclaw"` | No | — |
| `stream` | `boolean` | No | — |
| `user` | `string` | No | min length: 1; max length: 128 |

Example request
```json
{
  "messages": [
    {
      "content": "Reply with a short greeting.",
      "role": "user"
    }
  ],
  "stream": false
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | Native Chat Completions JSON or SSE, without an OCC envelope. |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `408` | The request body deadline expired. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `502` | The Agent request was interrupted. |
| `503` | A required dependency is unavailable. |
| `504` | The runtime request timed out. |
| `default` | Native application error; status and body pass through unchanged. |

**`200` response body:** `application/json`

Schema: `any`.

Example response
```json
{
  "choices": [
    {
      "finish_reason": "stop",
      "index": 0,
      "message": {
        "content": "Hello.",
        "role": "assistant"
      }
    }
  ],
  "created": 1792411200,
  "id": "chatcmpl-example",
  "model": "openclaw:main",
  "object": "chat.completion"
}
```

**`200` response body:** `text/event-stream`

Schema: `string`.

Native SSE completion
```json
"data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"delta\":{\"content\":\"Hello.\"},\"index\":0}]}\n\ndata: [DONE]\n\n"
```

#### `GET /namespaces/{namespaceId}/agents`

<span id="get-namespacesnamespaceidagents"></span>

List authorized Agents in one exact Namespace

**Operation ID:** `listAgents`

**Permissions:** Requires read permission on the requested Namespace. Only Agent resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |
| `read` | `agent` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object or object>` | Yes | An Agent with readable saved settings, or Agent metadata with configurationReadError (code SAVED_CONFIGURATION_UNREADABLE and the unreadable field). The error variant omits pluginDriver, plugins, pluginApprovers, repositoryAccess, repositoryAssignmentVersion, networkProxy, harnessAuth, and credentialSources. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "backendId": null,
      "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "credentialSources": [
        {
          "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
        }
      ],
      "desiredRuntimeState": "stopped",
      "executionMode": "dedicated",
      "gatewayManagedMode": true,
      "harnessAuth": {
        "method": "credential_source",
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      },
      "id": "agt_123e4567-e89b-42d3-a456-426614174000",
      "name": "Documentation assistant",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "servicePrincipalId": "principal-docs-agent",
      "status": "active"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents`

<span id="post-namespacesnamespaceidagents"></span>

Create a Namespace-owned Agent

**Operation ID:** `createAgent`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires administer permission on the Installation when gatewayManagedMode is set to false. Requires administer permission on the Installation to assign or change the Agent's GitHub App Client. For Console-managed Git, this also applies when assigning or changing the GitHub installation on the same Client or clearing the assignment. Requires read permission on the requested Configuration. Requires operate permission on each Credential Source listed in credentialSources or selected for Harness authentication, a Plugin connection or the network proxy. Requires operate permission on each Credential Source bound by the selected Configuration.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `administer` | `installation` | `installation` (when `gatewayManagedMode` is `false`) |
| `administer` | `installation` | `installation` |
| `read` | `configuration` | `requested` |
| `operate` | `credential_source` | `request_body` (when bound) |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `backendId` | `string or null` | No | — |
| `configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `executionMode` | `"embedded" or "dedicated"` | No | — |
| `expectedConfigurationGeneration` | `integer` | No | minimum: 1; maximum: 9007199254740991 |
| `gatewayManagedMode` | `boolean` | No | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `harnessAuth` | `object or object or object or null` | No | — |
| `initialWorkspaceFiles` | `object` | No | — |
| `initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `nativeAdmin` | `boolean` | No | Enable Agent browser access with server-derived settings. Requires Configuration update permission, expectedConfigurationGeneration, and an unreferenced Configuration. Chat requires Agent interact; full administration requires Agent administer. |
| `networkProxy` | `object` | No | — |
| `networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `platformDrivers` | `array<string>` | No | max items: 32; unique items: true |
| `pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `workspaceDefaultsId` | `string` | No | pattern: `^[a-f0-9]{64}$` |

Example request
```json
{
  "configurationId": "cfg_223e4567-e89b-42d3-a456-426614174000",
  "executionMode": "dedicated",
  "modelProviderId": "mpr_123e4567-e89b-42d3-a456-426614174000",
  "name": "Research assistant"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.gatewayManagedMode` | `boolean` | Yes | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `data.harnessAuth` | `object or object or object or null` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.pluginDriver` | `PluginDriverIdentity` | No | — |
| `data.pluginDriver.id` | `string` | Yes | min length: 1 |
| `data.pluginDriver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `data.repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `data.repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `data.repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data.repositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Opaque version of the GitHub account and repository choices saved on this Agent. |
| `data.sandboxPolicyEditing` | `boolean` | No | — |
| `data.servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |
| `data.status` | `"active" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_223e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_223e4567-e89b-42d3-a456-426614174000",
    "modelProviderId": "mpr_123e4567-e89b-42d3-a456-426614174000",
    "name": "Research assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-research-agent",
    "status": "active"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/configuration-schema`

<span id="get-namespacesnamespaceidagentsconfigurationschema"></span>

Get the configuration JSON Schema and display hints of the pinned OpenClaw runtime, which describe Agent Configuration values

**Operation ID:** `getAgentConfigurationSchema`

**Permissions:** Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.runtime` | `object` | Yes | — |
| `data.runtime.commit` | `string` | Yes | min length: 1; The OpenClaw source commit the schema and hints describe. |
| `data.schema` | `object<string, any>` | Yes | The JSON Schema (draft-07) that `openclaw config schema` prints at that commit. It describes the native configuration document an Agent Configuration holds in `values`. |
| `data.uiHints` | `object<string, object>` | Yes | The display hints of the OpenClaw Control UI at that commit, keyed by dotted setting path. `*` stands for any map key and `[]` for any list entry, as in `agents.entries.*.model`. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "runtime": {
      "commit": "67f29364a94a82f93ca37e28f7e2d980ae05205a"
    },
    "schema": {
      "$schema": "http://json-schema.org/draft-07/schema#",
      "additionalProperties": false,
      "properties": {
        "gateway": {
          "additionalProperties": false,
          "properties": {
            "port": {
              "exclusiveMinimum": 0,
              "maximum": 65535,
              "type": "integer"
            }
          },
          "type": "object"
        }
      },
      "type": "object"
    },
    "uiHints": {
      "gateway": {
        "advanced": true,
        "docsUrl": "https://docs.openclaw.ai/gateway/configuration",
        "label": "Gateway",
        "order": 30
      },
      "gateway.port": {
        "advanced": false,
        "help": "TCP port used by the gateway listener for API, web app, and channel-facing ingress paths.",
        "label": "Gateway Port"
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/device-authorizations`

<span id="post-namespacesnamespaceidagentsdeviceauthorizations"></span>

Experimental: Start a private device login for Agent configuration

**Operation ID:** `startAgentDeviceAuthorization`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `harnessId` | `string` | Yes | min length: 1; max length: 100 |

Example request
```json
{
  "harnessId": "codex"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.expiresAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.intervalSeconds` | `integer` | Yes | minimum: 1 |
| `data.session` | `object` | Yes | Device-login handle for the poll and cancel operations. |
| `data.session.id` | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.session.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source` | `object` | No | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `data.source.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source.kind` | `"credential_source"` | Yes | — |
| `data.source.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"pending" or "ready"` | Yes | — |
| `data.userCode` | `string` | Yes | — |
| `data.verificationUrl` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "expiresAt": "2026-10-01T12:15:00.000Z",
    "intervalSeconds": 5,
    "session": {
      "id": "sec_123e4567-e89b-42d3-a456-426614174001",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "status": "pending",
    "userCode": "ABCD-EFGH",
    "verificationUrl": "https://auth.example.com/device"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/agents/device-authorizations/{sessionId}`

<span id="delete-namespacesnamespaceidagentsdeviceauthorizationssessionid"></span>

Experimental: Discard a local device login without upstream revocation

**Operation ID:** `cancelAgentDeviceAuthorization`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Only the initiating actor can poll or cancel the login.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `sessionId` | path | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sec_123e4567-e89b-42d3-a456-426614174001" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

#### `POST /namespaces/{namespaceId}/agents/device-authorizations/{sessionId}/poll`

<span id="post-namespacesnamespaceidagentsdeviceauthorizationssessionidpoll"></span>

Experimental: Complete device login without returning credential material

**Operation ID:** `pollAgentDeviceAuthorization`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires operate permission on the exact credential source associated with the login. Only the initiating actor can poll or cancel the login.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `operate` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `sessionId` | path | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sec_123e4567-e89b-42d3-a456-426614174001" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.expiresAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.intervalSeconds` | `integer` | Yes | minimum: 1 |
| `data.session` | `object` | Yes | Device-login handle for the poll and cancel operations. |
| `data.session.id` | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.session.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source` | `object` | No | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `data.source.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source.kind` | `"credential_source"` | Yes | — |
| `data.source.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"pending" or "ready"` | Yes | — |
| `data.userCode` | `string` | Yes | — |
| `data.verificationUrl` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "expiresAt": "2026-10-01T12:15:00.000Z",
    "intervalSeconds": 5,
    "session": {
      "id": "sec_123e4567-e89b-42d3-a456-426614174001",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "status": "pending",
    "userCode": "ABCD-EFGH",
    "verificationUrl": "https://auth.example.com/device"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/import-preview`

<span id="post-namespacesnamespaceidagentsimportpreview"></span>

Stream a gzip backup to protected Compute staging for owner review; create no Agent

**Operation ID:** `createGatewayImportPreview`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires create permission for Configuration resources in the requested Namespace. Requires operate permission on the exact model Credential Source bound to the preview.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `configuration` | `namespace` |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `x-occ-import-metadata` | header | `string` | Yes | min length: 1; max length: 4096; pattern: `^[A-Za-z0-9_-]+$` | "eyJuYW1lIjoiSW1wb3J0ZWQgQWdlbnQiLCJtb2RlbCI6Im9wZW5haS9ncHQtNS4xIiwic291cmNlSWQiOiJjc18xMjNlNDU2Ny1lODliLTQyZDMtYTQ1Ni00MjY2MTQxNzQwMDAifQ" |

##### Request body

**Required:** Yes

**Content type:** `application/gzip`

Schema: `string (binary)`.

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.actorId` | `string` | Yes | — |
| `data.archiveDigest` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.expiresAt` | `string (date-time)` | Yes | — |
| `data.imageDigest` | `string` | Yes | pattern: `^sha256:[a-f0-9]{64}$` |
| `data.installationId` | `string` | Yes | pattern: `^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.inventory` | `array<object>` | Yes | max items: 1024 |
| `data.inventory[].options` | `array<object>` | Yes | min items: 1; max items: 8 |
| `data.inventory[].options[].action` | `"omit" or "copy" or "activate"` | Yes | — |
| `data.inventory[].options[].destination` | `string` | No | min length: 1; max length: 1024 |
| `data.inventory[].options[].optionId` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` |
| `data.inventory[].path` | `string` | Yes | min length: 1; max length: 1024 |
| `data.inventory[].sha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.inventory[].size` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.inventoryDigest` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.model` | `string` | Yes | max length: 200; pattern: `^openai/[A-Za-z0-9][A-Za-z0-9._-]*$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.previewId` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` |
| `data.report` | `array<object>` | Yes | max items: 32 |
| `data.report[].decision` | `"kept" or "replaced" or "omitted"` | Yes | — |
| `data.report[].field` | `"model" or "thinkingDefault" or "verboseDefault" or "gateway.bind" or "gateway.auth" or "channels" or "credentials" or "plugins" or "workspace" or "other"` | Yes | — |
| `data.report[].reason` | `"Supported destination setting." or "Controlled by the destination." or "Not transferred by Gateway import."` | Yes | — |
| `data.report[].remedy` | `"Review before Apply." or "Confirm destination settings before Apply." or "Configure separately if needed."` | Yes | — |
| `data.sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.sourceReview` | `object` | Yes | — |
| `data.sourceReview.excludedMetadata` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows` | `object` | Yes | — |
| `data.sourceReview.excludedRows.agent` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.client` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.daemon` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.quarantine` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.shared` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.sha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.sourceReview.version` | `1` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "actorId": "principal-administrator",
    "archiveDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "expiresAt": "2026-10-01T12:00:00.000Z",
    "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "installationId": "ins_123e4567-e89b-42d3-a456-426614174000",
    "inventory": [],
    "inventoryDigest": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    "model": "openai/gpt-5.1",
    "name": "Imported Agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "previewId": "123e4567-e89b-42d3-a456-426614174000",
    "report": [
      {
        "decision": "omitted",
        "field": "credentials",
        "reason": "Not transferred by Gateway import.",
        "remedy": "Configure separately if needed."
      }
    ],
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "sourceReview": {
      "excludedMetadata": 3,
      "excludedRows": {
        "agent": 0,
        "client": 1,
        "shared": 1
      },
      "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "version": 1
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/import-preview/{previewId}`

<span id="get-namespacesnamespaceidagentsimportpreviewpreviewid"></span>

Read the original owner's unexpired verified Gateway import and private workspace inventory

**Operation ID:** `getGatewayImportPreview`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires create permission for Configuration resources in the requested Namespace. Requires operate permission on the exact model Credential Source bound to the preview.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `configuration` | `namespace` |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `previewId` | path | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` | "123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.actorId` | `string` | Yes | — |
| `data.archiveDigest` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.expiresAt` | `string (date-time)` | Yes | — |
| `data.imageDigest` | `string` | Yes | pattern: `^sha256:[a-f0-9]{64}$` |
| `data.installationId` | `string` | Yes | pattern: `^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.inventory` | `array<object>` | Yes | max items: 1024 |
| `data.inventory[].options` | `array<object>` | Yes | min items: 1; max items: 8 |
| `data.inventory[].options[].action` | `"omit" or "copy" or "activate"` | Yes | — |
| `data.inventory[].options[].destination` | `string` | No | min length: 1; max length: 1024 |
| `data.inventory[].options[].optionId` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` |
| `data.inventory[].path` | `string` | Yes | min length: 1; max length: 1024 |
| `data.inventory[].sha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.inventory[].size` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.inventoryDigest` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.model` | `string` | Yes | max length: 200; pattern: `^openai/[A-Za-z0-9][A-Za-z0-9._-]*$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.previewId` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` |
| `data.report` | `array<object>` | Yes | max items: 32 |
| `data.report[].decision` | `"kept" or "replaced" or "omitted"` | Yes | — |
| `data.report[].field` | `"model" or "thinkingDefault" or "verboseDefault" or "gateway.bind" or "gateway.auth" or "channels" or "credentials" or "plugins" or "workspace" or "other"` | Yes | — |
| `data.report[].reason` | `"Supported destination setting." or "Controlled by the destination." or "Not transferred by Gateway import."` | Yes | — |
| `data.report[].remedy` | `"Review before Apply." or "Confirm destination settings before Apply." or "Configure separately if needed."` | Yes | — |
| `data.sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.sourceReview` | `object` | Yes | — |
| `data.sourceReview.excludedMetadata` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows` | `object` | Yes | — |
| `data.sourceReview.excludedRows.agent` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.client` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.daemon` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.quarantine` | `integer` | No | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.excludedRows.shared` | `integer` | Yes | minimum: 0; maximum: 9007199254740991 |
| `data.sourceReview.sha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.sourceReview.version` | `1` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "actorId": "principal-administrator",
    "archiveDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "expiresAt": "2026-10-01T12:00:00.000Z",
    "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "installationId": "ins_123e4567-e89b-42d3-a456-426614174000",
    "inventory": [],
    "inventoryDigest": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    "model": "openai/gpt-5.1",
    "name": "Imported Agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "previewId": "123e4567-e89b-42d3-a456-426614174000",
    "report": [
      {
        "decision": "omitted",
        "field": "credentials",
        "reason": "Not transferred by Gateway import.",
        "remedy": "Configure separately if needed."
      }
    ],
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "sourceReview": {
      "excludedMetadata": 3,
      "excludedRows": {
        "agent": 0,
        "client": 1,
        "shared": 1
      },
      "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "version": 1
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/models`

<span id="post-namespacesnamespaceidagentsmodels"></span>

List models for Agent creation using a saved provider and Credential Source or a supplied credential

**Operation ID:** `discoverAgentModels`

**Permissions:** Requires create permission for Agent resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Saved Model Provider and Namespace Credential Source (required fields: `modelProviderId`, `sourceId`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `modelProviderId` | `string` | Yes | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

**Built-in provider and supplied credential (required fields: `provider`, `authMethod`, `apiKey`)**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `apiKey` | `string` | Yes | min length: 1; max length: 8192; pattern: `\S` |
| `authMethod` | `"api_key" or "codex_pat"` | Yes | — |
| `provider` | `"openai" or "anthropic"` | Yes | — |

Example request
```json
{
  "apiKey": "replace-with-your-authorized-model-key",
  "authMethod": "api_key",
  "provider": "openai"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].contextWindow` | `integer` | No | minimum: 1 |
| `data[].id` | `string` | Yes | — |
| `data[].name` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "id": "gpt-5.1-codex",
      "name": "gpt-5.1-codex"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/plugins`

<span id="post-namespacesnamespaceidagentsplugins"></span>

List or search available plugins for Agent creation using the selected Driver; credential choices include only readable Sources

**Operation ID:** `discoverAgentPlugins`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires operate permission on the exact CredentialSource supplied for catalog or managed MCP discovery. Credential choices include only CredentialSource resources with caller read permission.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `operate` | `credential_source` | `request_body` |
| `read` | `credential_source` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Required fields: `harnessId`, `credentialSource`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `credentialSource` | `object` | Yes | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `credentialSource.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `credentialSource.kind` | `"credential_source"` | Yes | — |
| `credentialSource.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `cursor` | `string` | No | min length: 1; max length: 8192 |
| `harnessId` | `"openclaw" or "codex"` | Yes | — |
| `q` | `string` | No | max length: 1024 |

**Required fields: `harnessId`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `cursor` | `string` | No | min length: 1; max length: 8192 |
| `harnessId` | `"openclaw" or "codex"` | Yes | — |
| `q` | `string` | No | max length: 1024 |

**`catalog: "combined"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `catalog` | `"combined"` | Yes | List compatible bundled plugins and readable Namespace imports without a hosted account. |
| `harnessId` | `"openclaw" or "codex"` | Yes | — |
| `q` | `string` | No | max length: 1024 |

**`catalog: "namespace"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `catalog` | `"namespace"` | Yes | List imported plugins available in this Namespace without using a hosted account. |
| `harnessId` | `"openclaw" or "codex"` | Yes | — |
| `q` | `string` | No | max length: 1024 |

Example request
```json
{
  "credentialSource": {
    "id": "cs_123e4567-e89b-42d3-a456-426614174004",
    "kind": "credential_source",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "harnessId": "codex"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.credentialSlots` | `array<object>` | No | — |
| `data.credentialSlots[].id` | `string` | Yes | — |
| `data.credentialSlots[].issuers` | `array<string>` | No | — |
| `data.credentialSlots[].label` | `string` | Yes | — |
| `data.credentialSlots[].pluginId` | `string` | Yes | — |
| `data.credentialSlots[].publicAccess` | `true` | No | — |
| `data.credentialSlots[].recipient` | `object or object` | No | — |
| `data.credentialSlots[].releaseSha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.credentialSlots[].serverUrl` | `string` | No | — |
| `data.credentialSlots[].sources` | `array<object>` | Yes | — |
| `data.credentialSlots[].sources[].id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.credentialSlots[].sources[].name` | `string` | Yes | — |
| `data.credentialSlots[].toolDiscovery` | `true` | No | — |
| `data.nextCursor` | `string or null` | Yes | — |
| `data.plugins` | `array<object>` | Yes | — |
| `data.plugins[].available` | `boolean` | No | — |
| `data.plugins[].description` | `string` | No | — |
| `data.plugins[].id` | `string` | Yes | — |
| `data.plugins[].logoUrl` | `string` | No | — |
| `data.plugins[].name` | `string` | Yes | — |
| `data.plugins[].policyScope` | `"enablement_only"` | No | — |
| `data.plugins[].privacyPolicyUrl` | `string` | No | — |
| `data.plugins[].releaseSha256` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.plugins[].remoteId` | `string` | No | — |
| `data.plugins[].selectableWithoutTools` | `boolean` | No | — |
| `data.plugins[].sourceLabel` | `string` | No | — |
| `data.plugins[].termsOfServiceUrl` | `string` | No | — |
| `data.plugins[].tools` | `null or array<object>` | Yes | — |
| `data.plugins[].unavailableHelp` | `object` | No | — |
| `data.plugins[].unavailableHelp.label` | `string` | Yes | — |
| `data.plugins[].unavailableHelp.url` | `string` | Yes | — |
| `data.plugins[].unavailableReason` | `string` | No | — |
| `data.plugins[].websiteUrl` | `string` | No | — |
| `data.setup` | `object` | No | — |
| `data.setup.links` | `array<object>` | Yes | — |
| `data.setup.links[].label` | `string` | Yes | — |
| `data.setup.links[].url` | `string` | Yes | — |
| `data.setup.message` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "nextCursor": null,
    "plugins": [
      {
        "description": "Search the documentation service.",
        "id": "documentation",
        "name": "Documentation",
        "tools": null
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/plugins/details`

<span id="post-namespacesnamespaceidagentspluginsdetails"></span>

Read plugin details using the selected Driver; managed MCP discovery requires operate access to the selected Source

**Operation ID:** `discoverAgentPluginDetails`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires operate permission on the exact CredentialSource supplied for catalog or managed MCP discovery.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `operate` | `credential_source` | `request_body` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object`.

Example request
```json
{
  "credentialSource": {
    "id": "cs_123e4567-e89b-42d3-a456-426614174004",
    "kind": "credential_source",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "harnessId": "codex",
  "pluginId": "documentation"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.available` | `boolean` | No | — |
| `data.description` | `string` | No | — |
| `data.id` | `string` | Yes | — |
| `data.logoUrl` | `string` | No | — |
| `data.name` | `string` | Yes | — |
| `data.policyScope` | `"enablement_only"` | No | — |
| `data.privacyPolicyUrl` | `string` | No | — |
| `data.releaseSha256` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.remoteId` | `string` | No | — |
| `data.selectableWithoutTools` | `boolean` | No | — |
| `data.sourceLabel` | `string` | No | — |
| `data.termsOfServiceUrl` | `string` | No | — |
| `data.tools` | `null or array<object>` | Yes | — |
| `data.unavailableHelp` | `object` | No | — |
| `data.unavailableHelp.label` | `string` | Yes | — |
| `data.unavailableHelp.url` | `string` | Yes | — |
| `data.unavailableReason` | `string` | No | — |
| `data.websiteUrl` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "description": "Search the documentation service.",
    "id": "documentation",
    "name": "Documentation",
    "tools": null
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/provision`

<span id="post-namespacesnamespaceidagentsprovision"></span>

Create a new Agent and queue first-time provisioning

**Operation ID:** `provisionAgent`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires create permission for Configuration resources in the requested Namespace. Requires administer permission on the Installation when gatewayManagedMode is set to false. Requires operate permission on each Credential Source in the Configuration, Harness and network proxy bindings.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `configuration` | `namespace` |
| `administer` | `installation` | `installation` (when `gatewayManagedMode` is `false`) |
| `operate` | `credential_source` | `request_body` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Without `kind`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `backendId` | `string or null` | No | — |
| `configuration` | `object` | Yes | — |
| `configuration.kind` | `"agent"` | Yes | — |
| `configuration.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `configuration.values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `development` | `boolean` | No | default: false; Opt in for this deployment only. Required for Embedded execution, execution without a Sandbox, or delivery that lets Agent code read a usable credential. All other access checks still apply. |
| `executionMode` | `"embedded" or "dedicated"` | No | — |
| `gatewayManagedMode` | `boolean` | No | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `harnessAuth` | `object or object or object or null` | No | Use `credential_source` with the ID of a ready Source that the caller can operate and the deployment supports. For an issued ServiceAccount, select its Source. Passing the same-Namespace ServiceAccount directly as `codex_pat` returns 409. A missing value, null, `runtime` or a cross-Namespace account returns 400. |
| `initialWorkspaceFiles` | `object` | No | — |
| `initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `nativeAdmin` | `boolean` | No | Opt in to native admin UI access on this Agent's exact OCE HTTPS origin before its first deployment. Requires native admin access enabled on the Installation. Defaults to false. |
| `networkProxy` | `object` | No | — |
| `networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `workspaceDefaultsId` | `string` | No | pattern: `^[a-f0-9]{64}$` |

**With `kind`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `development` | `boolean` | Yes | — |
| `inventoryDigest` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `kind` | `"gatewayImport"` | Yes | — |
| `optionIds` | `array<string>` | Yes | unique items: true |
| `previewId` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9._:-]+$` |
| `requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example request
```json
{
  "configuration": {
    "kind": "agent",
    "values": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    }
  },
  "development": true,
  "executionMode": "dedicated",
  "harnessAuth": {
    "method": "credential_source",
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
  },
  "name": "Documentation assistant",
  "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.provisioning` | `object` | Yes | — |
| `data.provisioning.agentId` | `string` | No | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.provisioning.attemptCount` | `integer` | Yes | minimum: 0 |
| `data.provisioning.configurationId` | `string` | No | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.provisioning.error` | `object` | No | — |
| `data.provisioning.error.code` | `string` | Yes | min length: 1; max length: 64 |
| `data.provisioning.error.message` | `string` | Yes | min length: 1; max length: 256 |
| `data.provisioning.phase` | `"admitted" or "configuration" or "transport" or "handoff"` | Yes | — |
| `data.provisioning.progress` | `object` | No | Present while a job past handoff is queued or running. The job defers without spending attempts while it waits, so `attemptCount` can stay 0. |
| `data.provisioning.progress.lastAttempt` | `null or object` | Yes | With `agent_revision:read`, this can report the deployment's named wait. Otherwise it reports the job's own `PROVISIONING_DEPLOYMENT_PENDING`, or null if the job has not recorded that wait. The controller writes the message; a refusal can include a code restricted to uppercase letters, digits, and underscores. |
| `data.provisioning.progress.phase` | `"deployment"` | Yes | Handoff is done; the job waits for its initial deployment. |
| `data.provisioning.requestId` | `string` | No | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; The client request ID stored when this job was admitted. Older controllers omit it. The separate meta.requestId identifies the current HTTP request. |
| `data.provisioning.revisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.provisioning.status` | `"queued" or "running" or "succeeded" or "failed"` | Yes | — |
| `data.provisioning.updatedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.provisioning.url` | `string` | Yes | min length: 1 |
| `data.provisioning.workId` | `string` | Yes | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "provisioning": {
      "attemptCount": 0,
      "phase": "admitted",
      "requestId": "req_123e4567-e89b-42d3-a456-426614174000",
      "status": "queued",
      "updatedAt": "2026-10-01T12:00:00.000Z",
      "url": "/namespaces/ns_123e4567-e89b-42d3-a456-426614174000/agents/provision/provision-docs-assistant",
      "workId": "provision-docs-assistant"
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/provision/{workId}`

<span id="get-namespacesnamespaceidagentsprovisionworkid"></span>

Get first-time provisioning status for one exact work item

**Operation ID:** `getAgentProvisioning`

**Permissions:** Requires create permission for Agent and Configuration resources in the requested Namespace. These are checked from the request path before any lookup, so a caller without them gets 403 whether or not the Namespace or work item exists. Only the principal that started the work can read it. After loading the work, OCC requires Installation administer if the saved plan sets gatewayManagedMode to false. Once the work creates the Agent and Configuration, the caller needs read, operate and deploy on the Agent and read and update on the Configuration. The caller needs operate on each Credential Source in the saved Configuration, Harness and network proxy bindings. If saved work names a ServiceAccount, the caller also needs read on that account. OCC re-checks these grants against the initiator while the work runs.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `configuration` | `namespace` |
| `administer` | `installation` | `installation` (when `gatewayManagedMode` is `false`) |
| `read` | `agent` | `requested` (once created) |
| `operate` | `agent` | `requested` (once created) |
| `deploy` | `agent` | `requested` (once created) |
| `read` | `configuration` | `requested` (once created) |
| `update` | `configuration` | `requested` (once created) |
| `read` | `service_account` | `requested` (when associated) |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `workId` | path | `string` | Yes | min length: 1; max length: 200; pattern: `^[A-Za-z0-9._~:@/-]{1,200}$` | "provision-docs-assistant" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | No | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.attemptCount` | `integer` | Yes | minimum: 0 |
| `data.configurationId` | `string` | No | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.error` | `object` | No | — |
| `data.error.code` | `string` | Yes | min length: 1; max length: 64 |
| `data.error.message` | `string` | Yes | min length: 1; max length: 256 |
| `data.phase` | `"admitted" or "configuration" or "transport" or "handoff"` | Yes | — |
| `data.progress` | `object` | No | Present while a job past handoff is queued or running. The job defers without spending attempts while it waits, so `attemptCount` can stay 0. |
| `data.progress.lastAttempt` | `null or object` | Yes | With `agent_revision:read`, this can report the deployment's named wait. Otherwise it reports the job's own `PROVISIONING_DEPLOYMENT_PENDING`, or null if the job has not recorded that wait. The controller writes the message; a refusal can include a code restricted to uppercase letters, digits, and underscores. |
| `data.progress.phase` | `"deployment"` | Yes | Handoff is done; the job waits for its initial deployment. |
| `data.requestId` | `string` | No | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; The client request ID stored when this job was admitted. Older controllers omit it. The separate meta.requestId identifies the current HTTP request. |
| `data.revisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"queued" or "running" or "succeeded" or "failed"` | Yes | — |
| `data.updatedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.url` | `string` | Yes | min length: 1 |
| `data.workId` | `string` | Yes | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "attemptCount": 0,
    "phase": "admitted",
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000",
    "status": "queued",
    "updatedAt": "2026-10-01T12:00:00.000Z",
    "url": "/namespaces/ns_123e4567-e89b-42d3-a456-426614174000/agents/provision/provision-docs-assistant",
    "workId": "provision-docs-assistant"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/provision/{workId}/retry`

<span id="post-namespacesnamespaceidagentsprovisionworkidretry"></span>

Retry failed first-time provisioning for one exact work item

**Operation ID:** `retryAgentProvisioning`

**Permissions:** Requires create permission for Agent and Configuration resources in the requested Namespace. These are checked from the request path before any lookup, so a caller without them gets 403 whether or not the Namespace or work item exists. Only the principal that started the work can retry it. After loading the work, OCC requires Installation administer if the saved plan sets gatewayManagedMode to false. Once the work creates the Agent and Configuration, the caller needs read, operate and deploy on the Agent and read and update on the Configuration. The caller needs operate on each Credential Source in the saved Configuration, Harness and network proxy bindings. If saved work names a ServiceAccount, the caller also needs read on that account. OCC re-checks these grants against the initiator while the work runs.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `create` | `configuration` | `namespace` |
| `administer` | `installation` | `installation` (when `gatewayManagedMode` is `false`) |
| `read` | `agent` | `requested` (once created) |
| `operate` | `agent` | `requested` (once created) |
| `deploy` | `agent` | `requested` (once created) |
| `read` | `configuration` | `requested` (once created) |
| `update` | `configuration` | `requested` (once created) |
| `read` | `service_account` | `requested` (when associated) |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `workId` | path | `string` | Yes | min length: 1; max length: 200; pattern: `^[A-Za-z0-9._~:@/-]{1,200}$` | "provision-docs-assistant" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | No | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.attemptCount` | `integer` | Yes | minimum: 0 |
| `data.configurationId` | `string` | No | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.error` | `object` | No | — |
| `data.error.code` | `string` | Yes | min length: 1; max length: 64 |
| `data.error.message` | `string` | Yes | min length: 1; max length: 256 |
| `data.phase` | `"admitted" or "configuration" or "transport" or "handoff"` | Yes | — |
| `data.progress` | `object` | No | Present while a job past handoff is queued or running. The job defers without spending attempts while it waits, so `attemptCount` can stay 0. |
| `data.progress.lastAttempt` | `null or object` | Yes | With `agent_revision:read`, this can report the deployment's named wait. Otherwise it reports the job's own `PROVISIONING_DEPLOYMENT_PENDING`, or null if the job has not recorded that wait. The controller writes the message; a refusal can include a code restricted to uppercase letters, digits, and underscores. |
| `data.progress.phase` | `"deployment"` | Yes | Handoff is done; the job waits for its initial deployment. |
| `data.requestId` | `string` | No | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; The client request ID stored when this job was admitted. Older controllers omit it. The separate meta.requestId identifies the current HTTP request. |
| `data.revisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"queued" or "running" or "succeeded" or "failed"` | Yes | — |
| `data.updatedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.url` | `string` | Yes | min length: 1 |
| `data.workId` | `string` | Yes | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "attemptCount": 0,
    "phase": "admitted",
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000",
    "status": "queued",
    "updatedAt": "2026-10-01T12:00:00.000Z",
    "url": "/namespaces/ns_123e4567-e89b-42d3-a456-426614174000/agents/provision/provision-docs-assistant",
    "workId": "provision-docs-assistant"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/repository-options`

<span id="get-namespacesnamespaceidagentsrepositoryoptions"></span>

List approved repository choices for Agent creation in one Namespace

**Operation ID:** `listRepositoryOptions`

**Permissions:** Requires create permission for Agent resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `githubAppClientId` | query | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |
| `githubInstallationId` | query | `string` | No | pattern: `^[1-9][0-9]{0,15}$` | "123" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | Check `error.code`: `REPOSITORY_OPTIONS_UNAVAILABLE` means optional repository discovery is unavailable after Namespace lifecycle and Agent create authorization checks, because the selected Compute or Sandbox Driver cannot support repository credentials or the selected repository Driver is unavailable. Without repository settings the answer is 200 with `meta.notConfigured` instead. Creation without repository bindings remains available subject to fresh authorization. `DEPENDENCY_UNAVAILABLE` includes IAM and other required dependency failures and does not permit proceeding. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | max items: 1001 |
| `data[].allowedProfiles` | `array<string>` | Yes | min items: 1; max items: 16; unique items: true |
| `data[].description` | `string` | No | min length: 1; max length: 512 |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].githubAccess` | `object` | No | Maximum repository grant for configured Git. Requires permission to inspect the policy. An installation-relative name is qualified from the selected GitHub Source before saving a network policy. |
| `data[].githubAccess.access` | `"read" or "write"` | Yes | — |
| `data[].githubAccess.repository` | `string` | Yes | pattern: `^(?!.*\.git$)(?:[a-z0-9][a-z0-9-]{0,38}/)?[a-z0-9][a-z0-9._-]{0,99}$` |
| `data[].githubSelection` | `object` | No | For Console-managed Git, access is the most the editor can select. On supported runtimes, pull_requests write in apiLimits allows PR creation with Write. Writes under /pulls/** also require issue and PR reads on every selected repository. Writes under /issues/** additionally require issueCreation. Save the chosen access, repositoryRef, canonical repository path and unchanged review value. OCC checks the permissions again. |
| `data[].githubSelection.access` | `"read" or "write"` | Yes | — |
| `data[].githubSelection.apiLimits` | `object` | No | — |
| `data[].githubSelection.apiLimits.pull_requests` | `"write"` | Yes | — |
| `data[].githubSelection.issueCreation` | `boolean` | No | True if Write allows the Agent to create issues (and write under /issues/** when pull request writes and reads are also admitted) on this runtime. All selected repositories must have matching Write permissions. Read never allows issue writes. If omitted, issue write access is unknown. Do not send this field when saving. |
| `data[].githubSelection.repository` | `string` | Yes | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data[].githubSelection.review` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `meta` | `object` | Yes | — |
| `meta.githubInstallations` | `array<object>` | No | For Console-managed Git, omit both IDs to list the Client and installation pairs you can use. This first response has empty data. Send githubAppClientId and githubInstallationId from one pair together to check GitHub and get repositoryRef and githubSelection for each available repository. |
| `meta.githubInstallations[].accountLogin` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `meta.githubInstallations[].clientName` | `string` | Yes | min length: 1; max length: 200 |
| `meta.githubInstallations[].githubAppClientId` | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta.githubInstallations[].githubInstallationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `meta.notConfigured` | `true` | No | Present when the Installation has no repository settings, so no repository credential Driver is selected. `data` is then empty, and Agent save refuses repository bindings with 409 RESOURCE_CONFLICT. |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Omit both IDs to see the available GitHub accounts
```json
{
  "data": [],
  "meta": {
    "githubInstallations": [
      {
        "accountLogin": "example",
        "clientName": "Example App",
        "githubAppClientId": "ccr_423e4567-e89b-42d3-a456-426614174000",
        "githubInstallationId": "123"
      }
    ],
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Send both IDs from one pair to see its repositories
```json
{
  "data": [
    {
      "allowedProfiles": [
        "github-repository"
      ],
      "displayName": "example/site",
      "githubSelection": {
        "access": "read",
        "issueCreation": false,
        "repository": "example/site",
        "review": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "repositoryRef": "234"
    }
  ],
  "meta": {
    "githubInstallations": [
      {
        "accountLogin": "example",
        "clientName": "Example App",
        "githubAppClientId": "ccr_423e4567-e89b-42d3-a456-426614174000",
        "githubInstallationId": "123"
      }
    ],
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/validate`

<span id="post-namespacesnamespaceidagentsvalidate"></span>

Check an unsaved Agent Configuration, plugin selections, initial workspace files and Harness authentication as Configuration and Agent create would, without saving anything

**Operation ID:** `validateAgentCreate`

**Permissions:** Requires create permission for Agent resources in the requested Namespace. Requires administer permission on the Installation when gatewayManagedMode is set to false. Requires operate permission on each Credential Source submitted for Harness authentication, a Plugin connection or network proxy.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `agent` | `namespace` |
| `administer` | `installation` | `installation` (when `gatewayManagedMode` is `false`) |
| `operate` | `credential_source` | `request_body` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `configuration` | `object` | Yes | The Agent Configuration the caller will save, not yet saved. With `secretBindings`, a channel credential reference without a binding is refused where Configuration create refuses it (the bundled Kubernetes Compute); OCC does not read the bound Sources. Without them, that check is skipped. |
| `configuration.kind` | `"agent"` | Yes | — |
| `configuration.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `configuration.values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `development` | `boolean` | No | Omit to validate a stopped draft. Send true or false to check the proposed deployment choice as well. Validation does not save the choice. |
| `executionMode` | `"embedded" or "dedicated"` | No | — |
| `gatewayManagedMode` | `boolean` | No | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `harnessAuth` | `object or object or object or object or null` | No | Send the selected binding or just its planned login method before creating a Credential Source. Omit it or send null to skip the authentication check. |
| `initialWorkspaceFiles` | `object` | No | — |
| `initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$`; The Agent name create will use. A name that another Agent in the Namespace has is refused with create's `409`. |
| `networkProxy` | `object` | No | — |
| `networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |

Example request
```json
{
  "configuration": {
    "kind": "agent",
    "values": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    }
  },
  "development": true,
  "executionMode": "dedicated",
  "harnessAuth": {
    "method": "credential_source",
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
  },
  "name": "Documentation assistant"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `DELETE /namespaces/{namespaceId}/agents/{agentId}`

<span id="delete-namespacesnamespaceidagentsagentid"></span>

Begin or retry deletion of the requested Agent and its Agent revisions

**Operation ID:** `deleteAgent`

**Permissions:** Requires delete permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.gatewayManagedMode` | `boolean` | Yes | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `data.harnessAuth` | `object or object or object or null` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.pluginDriver` | `PluginDriverIdentity` | No | — |
| `data.pluginDriver.id` | `string` | Yes | min length: 1 |
| `data.pluginDriver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `data.repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `data.repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `data.repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data.repositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Opaque version of the GitHub account and repository choices saved on this Agent. |
| `data.sandboxPolicyEditing` | `boolean` | No | — |
| `data.servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |
| `data.status` | `"active" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent",
    "status": "deleting"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}`

<span id="get-namespacesnamespaceidagentsagentid"></span>

Get an exact Namespace-owned Agent

**Operation ID:** `getAgent`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | An Agent with readable saved settings, or Agent metadata with configurationReadError (code SAVED_CONFIGURATION_UNREADABLE and the unreadable field). The error variant omits pluginDriver, plugins, pluginApprovers, repositoryAccess, repositoryAssignmentVersion, networkProxy, harnessAuth, and credentialSources. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent",
    "status": "active"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/agents/{agentId}`

<span id="patch-namespacesnamespaceidagentsagentid"></span>

Replace an exact Namespace-owned Agent's editable draft

**Operation ID:** `updateAgent`

**Permissions:** Requires update permission on the requested Agent. Requires administer permission on the Installation when the request changes the Agent's saved gatewayManagedMode setting. Requires administer permission on the Installation to assign or change the Agent's GitHub App Client. For Console-managed Git, this also applies when assigning or changing the GitHub installation on the same Client or clearing the assignment. Requires read permission on the requested Configuration. Requires read permission on a ServiceAccount still named by a saved binding when present. Requires operate permission on each Credential Source in the selected Configuration. OCC also checks operate on current and requested Sources in credentialSources, Harness authentication and the network proxy. Submitting Plugin selections checks current and submitted Plugin Sources. Submitting credentialSources also checks selected Plugin Sources. Requires read permission on the Agent's SandboxPolicy when it has saved network policy additions and the Agent has repository bindings after the update.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `administer` | `installation` | `installation` (when the request changes `gatewayManagedMode`) |
| `administer` | `installation` | `installation` |
| `read` | `configuration` | `requested` |
| `read` | `service_account` | `requested` (when associated) |
| `operate` | `credential_source` | `requested` (when bound) |
| `read` | `sandbox_policy` | `requested` (when saved network policy additions exist) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `backendId` | `string or null` | No | — |
| `configurationId` | `string` | No | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `executionMode` | `"embedded" or "dedicated"` | No | — |
| `expectedRepositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Required when clearing a saved GitHub account. Copy `data.repositoryAssignmentVersion` from the Agent read. If it is missing or stale, the clear returns HTTP 409. Reread the Agent and review its current assignment before trying again. |
| `gatewayManagedMode` | `boolean` | No | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `harnessAuth` | `object or object or object or null` | No | — |
| `modelProviderId` | `string or null` | No | — |
| `networkProxy` | `object or null` | No | — |
| `platformDrivers` | `array<string>` | No | max items: 32; unique items: true |
| `pluginApprovers` | `PluginApprovers or null` | No | — |
| `plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `repositoryStandingApproval` | `object or object` | No | — |

Example request
```json
{
  "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
  "credentialSources": [
    {
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "executionMode": "dedicated",
  "harnessAuth": {
    "method": "credential_source",
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.gatewayManagedMode` | `boolean` | Yes | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `data.harnessAuth` | `object or object or object or null` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.pluginDriver` | `PluginDriverIdentity` | No | — |
| `data.pluginDriver.id` | `string` | Yes | min length: 1 |
| `data.pluginDriver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `data.repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `data.repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `data.repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data.repositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Opaque version of the GitHub account and repository choices saved on this Agent. |
| `data.sandboxPolicyEditing` | `boolean` | No | — |
| `data.servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |
| `data.status` | `"active" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent",
    "status": "active"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/audit-deletion`

<span id="get-namespacesnamespaceidagentsagentidauditdeletion"></span>

Read the status of a deleted Agent audit deletion request

**Operation ID:** `getAgentAuditDeletion`

**Permissions:** Requires delete_audit permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete_audit` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.blockedReason` | `"LEGACY_HISTORY_INCOMPLETE" or null` | Yes | — |
| `data.completedAt` | `string (date-time) or null` | Yes | — |
| `data.namespaceId` | `string` | Yes | min length: 1; max length: 256; pattern: `^[A-Za-z0-9._:@/-]+$` |
| `data.policyVersion` | `string (uuid)` | Yes | — |
| `data.previouslyReportedCompletedAt` | `string (date-time) or null` | Yes | — |
| `data.requestedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.requestedBy` | `string` | Yes | min length: 1; max length: 256; pattern: `^[A-Za-z0-9._:@/-]+$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "blockedReason": null,
    "completedAt": "2026-10-01T12:00:00.000Z",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "policyVersion": "123e4567-e89b-42d3-a456-426614174000",
    "previouslyReportedCompletedAt": null,
    "requestedAt": "2026-10-01T12:00:00.000Z",
    "requestedBy": "prn_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/audit-deletion`

<span id="post-namespacesnamespaceidagentsagentidauditdeletion"></span>

Request deletion of retained audit records for one deleted Agent

**Operation ID:** `requestAgentAuditDeletion`

**Permissions:** Requires delete_audit permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete_audit` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.blockedReason` | `"LEGACY_HISTORY_INCOMPLETE" or null` | Yes | — |
| `data.completedAt` | `string (date-time) or null` | Yes | — |
| `data.namespaceId` | `string` | Yes | min length: 1; max length: 256; pattern: `^[A-Za-z0-9._:@/-]+$` |
| `data.policyVersion` | `string (uuid)` | Yes | — |
| `data.previouslyReportedCompletedAt` | `string (date-time) or null` | Yes | — |
| `data.requestedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.requestedBy` | `string` | Yes | min length: 1; max length: 256; pattern: `^[A-Za-z0-9._:@/-]+$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "blockedReason": null,
    "completedAt": null,
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "policyVersion": "123e4567-e89b-42d3-a456-426614174000",
    "previouslyReportedCompletedAt": null,
    "requestedAt": "2026-10-01T12:00:00.000Z",
    "requestedBy": "prn_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/audit-events`

<span id="get-namespacesnamespaceidagentsagentidauditevents"></span>

List audit metadata for one Agent

**Operation ID:** `listAgentAuditEvents`

**Permissions:** Requires a human session with a direct read_audit grant on the requested Agent. Returns selected lifecycle, HTTP chat, runtime, API read, and worker records for a 24-hour period. Use end on the first page to select a past period. If the Installation requires disclosure receipts, OCC commits an access record before returning any page, including an empty one.

| Action | Resource | Scope |
| --- | --- | --- |
| `read_audit` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `limit` | query | `string` | No | pattern: `^(?:[1-9][0-9]?\|100)$` | "20" |
| `cursor` | query | `string` | No | min length: 1; max length: 1024; pattern: `^[A-Za-z0-9_-]+$` | "YXVkaXQtbmV4dC1wYWdl" |
| `projectionVersion` | query | `"5" or "6"` | No | — | "6" |
| `end` | query | `string (date-time)` | No | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` | "2026-10-01T12:00:00.000Z" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.events` | `array<object or object or object or object or object>` | Yes | max items: 100 |
| `data.historyCoverage` | `"complete" or "legacy_incomplete"` | No | — |
| `data.nextCursor` | `string or null` | Yes | — |
| `data.projectionVersion` | `5 or 6` | Yes | — |
| `data.window` | `object` | Yes | — |
| `data.window.end` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.window.start` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "events": [
      {
        "action": "openclaw.agents.chat.completed",
        "actorId": "prn_123e4567-e89b-42d3-a456-426614174000",
        "agentRevisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
        "event": "http_chat",
        "id": "aud_123e4567-e89b-42d3-a456-426614174002",
        "messageCount": 3,
        "occurredAt": "2026-10-01T11:31:01.000000Z",
        "outcome": "success",
        "requestId": "req_123e4567-e89b-42d3-a456-426614174000",
        "turnId": "0f8a6dad-40e1-4121-8521-676796fdcf83"
      },
      {
        "action": "openclaw.runtime.turn.completed",
        "details": {
          "agentRevisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
          "messageId": "7501adc8-16ab-45d7-8ed8-a63bf342629f",
          "messageLink": "linked",
          "outcome": "succeeded",
          "runtimeSource": "openclaw",
          "sessionId": "123e4567-e89b-42d3-a456-426614174000",
          "turnId": "0f8a6dad-40e1-4121-8521-676796fdcf83"
        },
        "event": "runtime_activity",
        "id": "aud_019e8451-865d-4daf-a30d-b2be921186ce",
        "occurredAt": "2026-10-01T11:31:00.000000Z",
        "outcome": "success"
      },
      {
        "actorId": "prn_123e4567-e89b-42d3-a456-426614174000",
        "event": "api_request",
        "id": "aud_123e4567-e89b-42d3-a456-426614174000",
        "occurredAt": "2026-10-01T11:30:00.000000Z",
        "operationId": "getAgent",
        "outcome": "success",
        "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
      },
      {
        "action": "openclaw.agents.deploy",
        "actorId": "prn_123e4567-e89b-42d3-a456-426614174000",
        "agentRevisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
        "event": "agent_lifecycle",
        "id": "aud_123e4567-e89b-42d3-a456-426614174001",
        "occurredAt": "2026-10-01T11:00:00.000000Z",
        "outcome": "success"
      }
    ],
    "nextCursor": null,
    "projectionVersion": 5,
    "window": {
      "end": "2026-10-01T12:00:00.000Z",
      "start": "2026-09-30T12:00:00.000Z"
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/audit-events/{auditEventId}/content/{ref}`

<span id="get-namespacesnamespaceidagentsagentidauditeventsauditeventidcontentref"></span>

Read protected content for one exact Agent audit event

**Operation ID:** `getAgentAuditEventContent`

**Permissions:** Requires a human session with direct read_audit and read_audit_content grants on the exact Agent. OCC checks the event, content reference, current authorization and retention state. If required, OCC commits an access record before releasing content.

| Action | Resource | Scope |
| --- | --- | --- |
| `read_audit` | `agent` | `requested` |
| `read_audit_content` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `auditEventId` | path | `string` | Yes | pattern: `^aud_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "aud_019e8451-865d-4daf-a30d-b2be921186ce" |
| `ref` | path | `string` | Yes | pattern: `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` | "123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.content` | `string` | Yes | max length: 8388608 |
| `data.descriptor` | `object or object or object` | Yes | — |
| `data.mediaType` | `"text/plain" or "application/json"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "content": "Summarize the release notes.",
    "descriptor": {
      "capturePolicyVersion": "123e4567-e89b-42d3-a456-426614174000",
      "kind": "message_input",
      "ref": "123e4567-e89b-42d3-a456-426614174000",
      "status": "captured"
    },
    "mediaType": "text/plain"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/audit-events/{auditEventId}/message`

<span id="get-namespacesnamespaceidagentsagentidauditeventsauditeventidmessage"></span>

Read the message or tool details linked to an Agent audit event

**Operation ID:** `getAgentAuditEventMessage`

**Permissions:** Requires a human session with direct read_audit and read_audit_content grants on the requested Agent. Returns a saved user message, selected tool arguments, or a review explanation from the active revision. OCC rechecks authority and the event link after lookup. If required, it commits an access record before releasing content.

| Action | Resource | Scope |
| --- | --- | --- |
| `read_audit` | `agent` | `requested` |
| `read_audit_content` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `auditEventId` | path | `string` | Yes | pattern: `^aud_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "aud_019e8451-865d-4daf-a30d-b2be921186ce" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.event` | `object` | Yes | — |
| `data.event.action` | `"openclaw.runtime.turn.started" or "openclaw.runtime.turn.completed" or "openclaw.runtime.tool_content.linked"` | Yes | — |
| `data.event.actorId` | `string` | No | pattern: `^(prn\|spn)_[a-f0-9-]{36}$` |
| `data.event.details` | `object or object or object or object` | Yes | — |
| `data.event.event` | `"runtime_activity"` | Yes | — |
| `data.event.id` | `string` | Yes | pattern: `^aud_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.event.occurredAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$` |
| `data.event.outcome` | `"success" or "denied" or "failure"` | Yes | — |
| `data.event.requestId` | `string` | No | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.message` | `object or object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "event": {
      "action": "openclaw.runtime.turn.completed",
      "details": {
        "agentRevisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
        "messageId": "7501adc8-16ab-45d7-8ed8-a63bf342629f",
        "messageLink": "linked",
        "outcome": "succeeded",
        "runtimeSource": "openclaw",
        "sessionId": "123e4567-e89b-42d3-a456-426614174000",
        "turnId": "0f8a6dad-40e1-4121-8521-676796fdcf83"
      },
      "event": "runtime_activity",
      "id": "aud_019e8451-865d-4daf-a30d-b2be921186ce",
      "occurredAt": "2026-10-01T11:31:00.000000Z",
      "outcome": "success"
    },
    "message": {
      "role": "user",
      "text": "Summarize the release notes."
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/automations`

<span id="get-namespacesnamespaceidagentsagentidautomations"></span>

List an Agent's native cron automations

**Operation ID:** `listAgentAutomations`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `offset` | query | `string` | No | pattern: `^(0\|[1-9][0-9]{0,8})$` | "0" |
| `limit` | query | `string` | No | pattern: `^([1-9][0-9]?\|100)$` | "20" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object<string, any>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "jobs": [],
    "nextOffset": null,
    "total": 0
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/automations`

<span id="post-namespacesnamespaceidagentsagentidautomations"></span>

Create a native cron automation for an Agent

**Operation ID:** `createAgentAutomation`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `enabled` | `boolean` | Yes | — |
| `name` | `string` | Yes | min length: 1; max length: 200 |
| `prompt` | `string` | Yes | min length: 1; max length: 16384 |
| `schedule` | `object or object or object` | Yes | — |

Example request
```json
{
  "enabled": true,
  "name": "Morning report",
  "prompt": "Prepare a report.",
  "schedule": {
    "expr": "0 9 * * *",
    "kind": "cron",
    "tz": "UTC"
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object<string, any>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "configRevision": "revision-1",
    "enabled": true,
    "id": "cron-example",
    "name": "Morning report",
    "payload": {
      "kind": "agentTurn",
      "message": "Prepare a report."
    },
    "schedule": {
      "expr": "0 9 * * *",
      "kind": "cron",
      "tz": "UTC"
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`

<span id="delete-namespacesnamespaceidagentsagentidautomationsautomationid"></span>

Delete a native cron automation

**Operation ID:** `deleteAgentAutomation`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `expectedConfigRevision` | query | `string` | Yes | min length: 1; max length: 128 | "revision-1" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `automationId` | path | `string` | Yes | min length: 1; max length: 200 | "cron-example" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`

<span id="get-namespacesnamespaceidagentsagentidautomationsautomationid"></span>

Get a native cron automation

**Operation ID:** `getAgentAutomation`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `automationId` | path | `string` | Yes | min length: 1; max length: 200 | "cron-example" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object<string, any>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "configRevision": "revision-1",
    "enabled": true,
    "id": "cron-example",
    "name": "Morning report",
    "schedule": {
      "expr": "0 9 * * *",
      "kind": "cron",
      "tz": "UTC"
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}`

<span id="patch-namespacesnamespaceidagentsagentidautomationsautomationid"></span>

Update a native cron automation

**Operation ID:** `updateAgentAutomation`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `automationId` | path | `string` | Yes | min length: 1; max length: 200 | "cron-example" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `enabled` | `boolean` | No | — |
| `expectedConfigRevision` | `string` | Yes | min length: 1; max length: 128 |
| `name` | `string` | No | min length: 1; max length: 200 |
| `prompt` | `string` | No | min length: 1; max length: 16384 |
| `schedule` | `object or object or object` | No | — |

Example request
```json
{
  "enabled": false,
  "expectedConfigRevision": "revision-1"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object<string, any>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "configRevision": "revision-2",
    "enabled": false,
    "id": "cron-example",
    "name": "Morning report"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/automations/{automationId}/runs`

<span id="get-namespacesnamespaceidagentsagentidautomationsautomationidruns"></span>

List native execution history for a cron automation

**Operation ID:** `listAgentAutomationRuns`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `offset` | query | `string` | No | pattern: `^(0\|[1-9][0-9]{0,8})$` | "0" |
| `limit` | query | `string` | No | pattern: `^([1-9][0-9]?\|100)$` | "20" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `automationId` | path | `string` | Yes | min length: 1; max length: 200 | "cron-example" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object<string, any>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "entries": [],
    "nextOffset": null,
    "total": 0
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/credential-sources/{credentialSourceId}/withdraw`

<span id="post-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdraw"></span>

Revoke one credential source from the selected Agent revision

**Operation ID:** `withdrawAgentCredentialSource`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.completedAt` | `string (date-time)` | No | — |
| `data.credentialSourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.lastAttemptAt` | `string (date-time)` | No | — |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.reason` | `string` | No | pattern: `^[A-Z0-9_]{1,64}$`; Reason code of the worker's most recent attempt, for example `CREDENTIAL_WITHDRAWAL_PENDING` while Compute has not confirmed revocation. |
| `data.requestedAt` | `string (date-time)` | Yes | — |
| `data.requestedBy` | `string` | Yes | min length: 1; max length: 256; Principal whose `agent:operate` permission the worker re-checks before revoking. |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; Identifies the Agent revision for the reported withdrawal. This is the selected Agent revision unless another Agent revision that can still run has a `pending` withdrawal for this source. A status read first reports a `pending` withdrawal with no queued or running attempt. `revoked` means every Agent revision that can still run with this source has confirmed withdrawal. |
| `data.state` | `"pending" or "revoked"` | Yes | `revoked` only after Compute confirms that the Agent revision can no longer use the Source. |
| `data.withdrawalInProgress` | `boolean` | Yes | `true` while a withdrawal attempt is queued or running. A `pending` withdrawal with `false` has no queued or running attempt. OCC maintenance can queue a new attempt. To request another attempt, send the withdraw request again. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "credentialSourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "requestedAt": "2026-10-01T12:00:00.000Z",
    "requestedBy": "principal-administrator",
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
    "state": "pending",
    "withdrawalInProgress": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/credential-sources/{credentialSourceId}/withdrawal`

<span id="get-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdrawal"></span>

Get the withdrawal state of a credential source for an Agent

**Operation ID:** `getAgentCredentialWithdrawal`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.completedAt` | `string (date-time)` | No | — |
| `data.credentialSourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.lastAttemptAt` | `string (date-time)` | No | — |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.reason` | `string` | No | pattern: `^[A-Z0-9_]{1,64}$`; Reason code of the worker's most recent attempt, for example `CREDENTIAL_WITHDRAWAL_PENDING` while Compute has not confirmed revocation. |
| `data.requestedAt` | `string (date-time)` | Yes | — |
| `data.requestedBy` | `string` | Yes | min length: 1; max length: 256; Principal whose `agent:operate` permission the worker re-checks before revoking. |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; Identifies the Agent revision for the reported withdrawal. This is the selected Agent revision unless another Agent revision that can still run has a `pending` withdrawal for this source. A status read first reports a `pending` withdrawal with no queued or running attempt. `revoked` means every Agent revision that can still run with this source has confirmed withdrawal. |
| `data.state` | `"pending" or "revoked"` | Yes | `revoked` only after Compute confirms that the Agent revision can no longer use the Source. |
| `data.withdrawalInProgress` | `boolean` | Yes | `true` while a withdrawal attempt is queued or running. A `pending` withdrawal with `false` has no queued or running attempt. OCC maintenance can queue a new attempt. To request another attempt, send the withdraw request again. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "credentialSourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "requestedAt": "2026-10-01T12:00:00.000Z",
    "requestedBy": "principal-administrator",
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
    "state": "pending",
    "withdrawalInProgress": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/credentials/push`

<span id="post-namespacesnamespaceidagentsagentidcredentialspush"></span>

Retry delivery for selected deployed Agent credential sources

**Operation ID:** `pushAgentCredentials`

**Permissions:** Requires operate permission on the requested Agent. Requires update permission on each selected CredentialSource with an unwithdrawn Credential Proxy binding in the deployed Agent revision. OCC authorizes every selected Source before it begins delivery. The Agent service principal must still have operate permission on every selected CredentialSource.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |
| `update` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `sources` | `"all" or array<string>` | Yes | Select 'all' or 1–64 distinct Source IDs to retry. Eligible Sources have an unwithdrawn Credential Proxy binding in the deployed Agent revision. The Agent service principal must still have credential_source:operate on each Source. |

Example request
```json
{
  "sources": [
    "cs_123e4567-e89b-42d3-a456-426614174000"
  ]
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | Response after authorization. OCC reports one outcome per selected source, including successes when another source fails. A delivery failure does not roll back the authoritative credential. An authorized caller can retry delivery again. |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.results` | `array<object>` | Yes | — |
| `data.results[].outcome` | `"succeeded" or "resolution_failed" or "delivery_failed"` | Yes | — |
| `data.results[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "results": [
      {
        "outcome": "succeeded",
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/deploy`

<span id="post-namespacesnamespaceidagentsagentiddeploy"></span>

Save an Agent revision from the Agent's saved settings

**Operation ID:** `deployAgent`

**Permissions:** Requires deploy permission on the requested Agent. Requires read permission on the requested Configuration. Requires read permission on the Agent when the selected Compute Driver must generate missing runtime credentials for its first deployment. Requires operate permission on the Agent when the selected Compute Driver must generate missing runtime credentials for its first deployment. Requires operate permission on each Credential Source in the Configuration, credentialSources, Harness authentication, Plugin connections and network proxy. Requires read permission on the Agent's SandboxPolicy when it has saved network policy additions or saved GitHub App repository access. Requires manage_policy permission on the exact Agent when the Agent has saved GitHub App repository access. Requires update permission on the exact SandboxPolicy when the Agent has saved GitHub App repository access. Requires operate permission on the exact CredentialSource used for the Agent's saved GitHub App repository access. Requires create permission on the CredentialSource collection when deployment needs to create a GitHub App Source. The Agent service principal also needs operate permission on each bound Credential Source.

| Action | Resource | Scope |
| --- | --- | --- |
| `deploy` | `agent` | `requested` |
| `read` | `configuration` | `requested` |
| `read` | `agent` | `requested` |
| `operate` | `agent` | `requested` |
| `operate` | `credential_source` | `requested` (when bound) |
| `read` | `sandbox_policy` | `requested` (when the Agent has saved network policy additions or GitHub App repository access) |
| `manage_policy` | `agent` | `requested` (when the Agent has saved GitHub App repository access) |
| `update` | `sandbox_policy` | `requested` (when the Agent has saved GitHub App repository access) |
| `operate` | `credential_source` | `requested` |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** No

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `development` | `boolean` | No | default: false; Opt in for this deployment only. Required for Embedded execution, execution without a Sandbox, or delivery that lets Agent code read a usable credential. All other access checks still apply. |
| `harnessOverrides` | `object<string, any>` | No | Nonsecret settings owned and validated by the selected Compute Driver. |

Example request
```json
{
  "development": true
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.compute` | `object` | Yes | — |
| `data.compute.id` | `string` | Yes | min length: 1 |
| `data.compute.implementation` | `string` | Yes | min length: 1 |
| `data.configuration` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `data.configurationGeneration` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.configurationKind` | `"agent"` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.development` | `boolean` | Yes | Whether the deployer opted in to development mode for this revision. |
| `data.gatewayManagedMode` | `boolean` | Yes | Gateway managed mode requested for this Agent version. It does not report Gateway runtime state. |
| `data.harness` | `object` | Yes | — |
| `data.harness.configuration` | `object<string, any>` | Yes | Nonsecret settings owned and validated by the selected Compute Driver. |
| `data.harness.id` | `string` | Yes | min length: 1 |
| `data.harness.mode` | `"embedded" or "dedicated"` | Yes | — |
| `data.harness.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.harness.overrides` | `object<string, any>` | Yes | Nonsecret settings owned and validated by the selected Compute Driver. |
| `data.harness.version` | `string` | Yes | min length: 1 |
| `data.harnessAuth` | `object or object or object` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.plugins` | `object` | No | — |
| `data.plugins.driver` | `PluginDriverIdentity` | Yes | — |
| `data.plugins.driver.id` | `string` | Yes | min length: 1 |
| `data.plugins.driver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins.plugins` | `PluginDesiredState` | Yes | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryCredentials` | `object` | No | — |
| `data.repositoryCredentials.bindings` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.repositoryCredentials.bindings[].profile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryCredentials.bindings[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryCredentials.deadlineWallMs` | `integer` | No | minimum: 1; maximum: 9007199254740991 |
| `data.repositoryCredentials.driver` | `object` | Yes | — |
| `data.repositoryCredentials.driver.id` | `string` | Yes | min length: 1 |
| `data.repositoryCredentials.driver.implementation` | `string` | Yes | min length: 1 |
| `data.repositoryCredentials.grants` | `array<object>` | No | Git repository names and access frozen for this Source-backed revision. |
| `data.repositoryCredentials.grants[].access` | `"read" or "write"` | Yes | — |
| `data.repositoryCredentials.grants[].repository` | `string` | Yes | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.revision` | `integer` | Yes | minimum: 1 |
| `data.sandboxDriverId` | `string` | No | min length: 1; The Sandbox Driver that provisions this version. Absent when the version runs without a Sandbox, so it has no Sandbox log source and records no policy denials. |
| `data.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "backendId": null,
    "compute": {
      "id": "kubernetes",
      "implementation": "kubernetes"
    },
    "configuration": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    },
    "configurationGeneration": 1,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "configurationKind": "agent",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "development": true,
    "gatewayManagedMode": true,
    "harness": {
      "configuration": {
        "modelProvider": {
          "baseUrl": "https://api.openai.com/v1",
          "protocol": "openai-responses",
          "supportsStandaloneWebSearch": false
        }
      },
      "id": "codex",
      "mode": "dedicated",
      "overrides": {},
      "version": "1"
    },
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "rev_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "revision": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/deploy-first`

<span id="post-namespacesnamespaceidagentsagentiddeployfirst"></span>

Admit the first deployment of an exact reviewed Configuration; requires Configuration read

**Operation ID:** `deployAgentFirst`

**Permissions:** Fresh admission has the same permissions and conditional access requirements as ordinary deployment. Permissions marked fresh_admission apply only when creating the first revision. Recovery of a matching admission requires only current deploy permission on the exact Agent and read permission on the reviewed Configuration. Requires deploy permission on the requested Agent. Requires read permission on the requested Configuration. Requires read permission on the Agent when the selected Compute Driver must generate missing runtime credentials for its first deployment. Requires operate permission on the Agent when the selected Compute Driver must generate missing runtime credentials for its first deployment. Requires operate permission on each Credential Source in the Configuration, credentialSources, Harness authentication, Plugin connections and network proxy. Requires read permission on the Agent's SandboxPolicy when it has saved network policy additions or saved GitHub App repository access. Requires manage_policy permission on the exact Agent when the Agent has saved GitHub App repository access. Requires update permission on the exact SandboxPolicy when the Agent has saved GitHub App repository access. Requires operate permission on the exact CredentialSource used for the Agent's saved GitHub App repository access. Requires create permission on the CredentialSource collection when deployment needs to create a GitHub App Source. The Agent service principal also needs operate permission on each bound Credential Source.

| Action | Resource | Scope |
| --- | --- | --- |
| `deploy` | `agent` | `requested` |
| `read` | `configuration` | `requested` |
| `read` | `agent` | `requested` |
| `operate` | `agent` | `requested` |
| `operate` | `credential_source` | `requested` (when bound) |
| `read` | `sandbox_policy` | `requested` (when the Agent has saved network policy additions or GitHub App repository access) |
| `manage_policy` | `agent` | `requested` (when the Agent has saved GitHub App repository access) |
| `update` | `sandbox_policy` | `requested` (when the Agent has saved GitHub App repository access) |
| `operate` | `credential_source` | `requested` |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `development` | `boolean` | No | default: false; Opt in for this deployment only. Required for Embedded execution, execution without a Sandbox, or delivery that lets Agent code read a usable credential. All other access checks still apply. |
| `expectedConfigurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `expectedGeneration` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `expectedPlatformDrivers` | `array<string>` | No | max items: 32; unique items: true |
| `harnessOverrides` | `object<string, any>` | No | Nonsecret settings owned and validated by the selected Compute Driver. |
| `key` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._~-]*$` |

Example request
```json
{
  "development": true,
  "expectedConfigurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
  "expectedGeneration": 1,
  "key": "review-1"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.configurationGeneration` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "configurationGeneration": 1,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/deploy-first/{key}/{expectedConfigurationId}/{expectedGeneration}`

<span id="get-namespacesnamespaceidagentsagentiddeployfirstkeyexpectedconfigurationidexpectedgeneration"></span>

Read an exact first-deployment receipt; null does not prove failure; requires Configuration read

**Operation ID:** `recoverAgentFirstDeployment`

**Permissions:** Requires deploy permission on the exact Agent and read permission on the reviewed Configuration named in the request path. These current permissions are checked for both receipts and misses. Recovery performs no admission or credential preparation.

| Action | Resource | Scope |
| --- | --- | --- |
| `deploy` | `agent` | `requested` |
| `read` | `configuration` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `development` | query | `"true" or "false"` | No | — | "true" |
| `expectedPlatformDrivers` | query | `string` | No | max length: 4096 | "[\"reports\"]" |
| `harnessOverrides` | query | `string` | No | max length: 8192 | "{}" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `key` | path | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._~-]*$` | "review-1" |
| `expectedConfigurationId` | path | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cfg_123e4567-e89b-42d3-a456-426614174000" |
| `expectedGeneration` | path | `string` | Yes | max length: 16; pattern: `^(?:[1-9][0-9]{0,14}\|[1-8][0-9]{15}\|900[0-6][0-9]{12}\|9007[0-0][0-9]{11}\|90071[0-8][0-9]{10}\|900719[0-8][0-9]{9}\|9007199[0-1][0-9]{8}\|90071992[0-4][0-9]{7}\|900719925[0-3][0-9]{6}\|9007199254[0-6][0-9]{5}\|90071992547[0-3][0-9]{4}\|9007199254740[0-8][0-9]{2}\|90071992547409[0-8][0-9]{1}\|900719925474099[0-0][0-9]{0}\|9007199254740991)(?![\s\S])` | "1" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "configurationGeneration": 1,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/device-authorizations`

<span id="post-namespacesnamespaceidagentsagentiddeviceauthorizations"></span>

Experimental: Start a private device login for Agent configuration

**Operation ID:** `startSavedAgentDeviceAuthorization`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `harnessId` | `string` | Yes | min length: 1; max length: 100 |

Example request
```json
{
  "harnessId": "codex"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.expiresAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.intervalSeconds` | `integer` | Yes | minimum: 1 |
| `data.session` | `object` | Yes | Device-login handle for the poll and cancel operations. |
| `data.session.id` | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.session.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source` | `object` | No | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `data.source.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source.kind` | `"credential_source"` | Yes | — |
| `data.source.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"pending" or "ready"` | Yes | — |
| `data.userCode` | `string` | Yes | — |
| `data.verificationUrl` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "expiresAt": "2026-10-01T12:15:00.000Z",
    "intervalSeconds": 5,
    "session": {
      "id": "sec_123e4567-e89b-42d3-a456-426614174001",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "status": "pending",
    "userCode": "ABCD-EFGH",
    "verificationUrl": "https://auth.example.com/device"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/agents/{agentId}/device-authorizations/{sessionId}`

<span id="delete-namespacesnamespaceidagentsagentiddeviceauthorizationssessionid"></span>

Experimental: Discard a local device login without upstream revocation

**Operation ID:** `cancelSavedAgentDeviceAuthorization`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Only the initiating actor can poll or cancel the login.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `sessionId` | path | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sec_123e4567-e89b-42d3-a456-426614174001" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

#### `POST /namespaces/{namespaceId}/agents/{agentId}/device-authorizations/{sessionId}/poll`

<span id="post-namespacesnamespaceidagentsagentiddeviceauthorizationssessionidpoll"></span>

Experimental: Complete device login without returning credential material

**Operation ID:** `pollSavedAgentDeviceAuthorization`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Requires operate permission on the exact credential source associated with the login. Only the initiating actor can poll or cancel the login.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `operate` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `sessionId` | path | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sec_123e4567-e89b-42d3-a456-426614174001" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.expiresAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.intervalSeconds` | `integer` | Yes | minimum: 1 |
| `data.session` | `object` | Yes | Device-login handle for the poll and cancel operations. |
| `data.session.id` | `string` | Yes | pattern: `^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.session.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source` | `object` | No | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `data.source.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source.kind` | `"credential_source"` | Yes | — |
| `data.source.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"pending" or "ready"` | Yes | — |
| `data.userCode` | `string` | Yes | — |
| `data.verificationUrl` | `string (uri)` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "expiresAt": "2026-10-01T12:15:00.000Z",
    "intervalSeconds": 5,
    "session": {
      "id": "sec_123e4567-e89b-42d3-a456-426614174001",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "status": "pending",
    "userCode": "ABCD-EFGH",
    "verificationUrl": "https://auth.example.com/device"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/driver-configurations`

<span id="get-namespacesnamespaceidagentsagentiddriverconfigurations"></span>

Discover authorized Agent Driver configuration contributions

**Operation ID:** `discoverAgentConfigurations`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.configurations` | `array<object>` | Yes | — |
| `data.configurations[].actions` | `object` | Yes | — |
| `data.configurations[].actions.apply` | `object` | No | — |
| `data.configurations[].actions.apply.available` | `boolean` | Yes | — |
| `data.configurations[].actions.apply.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.apply.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.read` | `object` | No | — |
| `data.configurations[].actions.read.available` | `boolean` | Yes | — |
| `data.configurations[].actions.read.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.read.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.save` | `object` | No | — |
| `data.configurations[].actions.save.available` | `boolean` | Yes | — |
| `data.configurations[].actions.save.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.save.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].actions.validate` | `object` | No | — |
| `data.configurations[].actions.validate.available` | `boolean` | Yes | — |
| `data.configurations[].actions.validate.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configurations[].actions.validate.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configurations[].binding` | `"installation-startup" or "sandbox-policy"` | Yes | — |
| `data.configurations[].capability` | `string` | Yes | — |
| `data.configurations[].configurationSchema` | `object<string, any>` | Yes | — |
| `data.configurations[].driverId` | `string` | Yes | — |
| `data.configurations[].implementation` | `string` | Yes | — |
| `data.configurations[].key` | `string` | Yes | — |
| `data.configurations[].scope` | `"installation" or "agent"` | Yes | — |
| `data.configurations[].startupConfiguration` | `object<string, SafeJsonValue>` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "configurations": []
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/harness-status`

<span id="get-namespacesnamespaceidagentsagentidharnessstatus"></span>

Read the Sandbox Driver's record of a running Agent's dedicated Harness Sandbox

**Operation ID:** `getAgentHarnessStatus`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.harness` | `object` | No | The Sandbox Driver reports this provider-owned Harness Sandbox (OpenShell). `lost` means that the Sandbox does not serve this Agent revision. OCC will not restart it. Deploy the Agent again to replace it. `starting` with `HARNESS_RESTARTING` means that the provider is restarting a Harness process that exited. |
| `data.harness.code` | `"SANDBOX_MISSING" or "SANDBOX_DELETING" or "SANDBOX_STOPPED" or "SANDBOX_FAILED" or "HARNESS_EXITED" or "HARNESS_RESTARTING" or "UNAVAILABLE"` | No | — |
| `data.harness.exitCode` | `integer` | No | minimum: -2147483648; maximum: 2147483647; Present only with HARNESS_RESTARTING: the Harness process's last exit code. |
| `data.harness.restarts` | `integer` | No | minimum: 1; maximum: 4294967295; Present only with HARNESS_RESTARTING: the restart number in the current crash loop (1 for a first restart). |
| `data.harness.state` | `"running" or "starting" or "lost" or "unknown"` | Yes | — |
| `data.revisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.status` | `"observed" or "unobserved"` | Yes | `observed` when OCC read the Sandbox record of the running Agent's active revision. `unobserved` when there is nothing to read: the Agent is stopped, deleting or has no active revision, its Harness is not dedicated, or the selected Sandbox Driver keeps no lifecycle record. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "status": "unobserved"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/native-admin`

<span id="get-namespacesnamespaceidagentsagentidnativeadmin"></span>

Resolve native admin UI launch availability for one Agent

**Operation ID:** `getAgentNativeAdmin`

**Permissions:** Requires a human session with interact or administer permission on the exact Agent. Interact grants chat access. Administer grants full native administration. Service API keys cannot launch or inspect native admin UI access.

| Action | Resource | Scope |
| --- | --- | --- |
| `interact` | `agent` | `requested` (chat access) |
| `administer` | `agent` | `requested` (full native administration, instead of `operate`) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | min length: 1; max length: 200 | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | min length: 1; max length: 200 | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | — |
| `data.host` | `string` | No | — |
| `data.mode` | `"admin" or "chat"` | No | — |
| `data.origin` | `string (uri)` | No | — |
| `data.reason` | `"not-enabled" or "configuration" or "compute"` | No | — |
| `data.sessionMode` | `"shared-cookie" or "host-only-exchange"` | No | — |
| `data.status` | `"available" or "disabled" or "stopped" or "unavailable" or "unsupported"` | Yes | — |
| `data.url` | `string (uri)` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "status": "stopped"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/native-admin/confirm`

<span id="post-namespacesnamespaceidagentsagentidnativeadminconfirm"></span>

Confirm a native Agent browser challenge

**Operation ID:** `confirmAgentNativeAdmin`

**Permissions:** Requires a human session with interact or administer permission on the exact Agent. Interact grants chat access. Administer grants full native administration. Service API keys cannot launch or inspect native admin UI access.

| Action | Resource | Scope |
| --- | --- | --- |
| `interact` | `agent` | `requested` (chat access) |
| `administer` | `agent` | `requested` (full native administration, instead of `operate`) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | min length: 1; max length: 200 | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | min length: 1; max length: 200 | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `x-occ-session-key` | header | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` | "sssssssssssssssssssssssssssssssssssssssssss" |
| `origin` | header | `string` | Yes | — | "https://console.example.com" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `challenge` | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` |
| `intentId` | `string (uuid)` | Yes | — |

Example request
```json
{
  "challenge": "ccccccccccccccccccccccccccccccccccccccccccc",
  "intentId": "123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.exchange` | `string` | Yes | — |
| `data.intentId` | `string` | Yes | — |
| `data.landingUrl` | `string` | No | — |
| `data.origin` | `string` | No | — |
| `data.redeemUrl` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "exchange": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    "intentId": "123e4567-e89b-42d3-a456-426614174000",
    "redeemUrl": "https://agent-0123456789abcdef0123456789abcdef.agents.example.com/__occ/native-admin/redeem"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/native-admin/launch`

<span id="post-namespacesnamespaceidagentsagentidnativeadminlaunch"></span>

Create a browser-bound native Agent launch

**Operation ID:** `launchAgentNativeAdmin`

**Permissions:** Requires a human session with interact or administer permission on the exact Agent. Interact grants chat access. Administer grants full native administration. Service API keys cannot launch or inspect native admin UI access.

| Action | Resource | Scope |
| --- | --- | --- |
| `interact` | `agent` | `requested` (chat access) |
| `administer` | `agent` | `requested` (full native administration, instead of `operate`) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | min length: 1; max length: 200 | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | min length: 1; max length: 200 | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `x-occ-session-key` | header | `string` | Yes | pattern: `^[A-Za-z0-9_-]{43}$` | "sssssssssssssssssssssssssssssssssssssssssss" |
| `origin` | header | `string` | Yes | — | "https://console.example.com" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Bad Request |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `409` | Conflict |
| `413` | Payload Too Large |
| `415` | Unsupported Media Type |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.exchange` | `string` | No | — |
| `data.intentId` | `string` | Yes | — |
| `data.landingUrl` | `string` | Yes | — |
| `data.origin` | `string` | Yes | — |
| `data.redeemUrl` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "intentId": "123e4567-e89b-42d3-a456-426614174000",
    "landingUrl": "https://agent-0123456789abcdef0123456789abcdef.agents.example.com/__occ/native-admin/launch?intent=123e4567-e89b-42d3-a456-426614174000",
    "origin": "https://agent-0123456789abcdef0123456789abcdef.agents.example.com"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/permissions`

<span id="get-namespacesnamespaceidagentsagentidpermissions"></span>

Report advisory primary IAM permissions on a readable Agent, not authorization for a later operation

**Operation ID:** `getAgentCallerPermissions`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.administer` | `boolean` | Yes | Whether the selected IAM Driver allows Agent administer now, which native admin UI access needs. Advisory only: other required permissions (native admin UI also needs a signed-in console session), lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.agentSourcesOperate` | `boolean` | Yes | True if the caller can update the Agent, read its Configuration and saved settings, and operate each Source in the Configuration and credentialSources. OCC also checks operate on the Harness Source, or read on the Harness ServiceAccount. Plugin and network proxy bindings have separate checks. Saving requires credential_source:operate on the current proxy Source even if the request omits it. |
| `data.configurationRead` | `boolean` | Yes | Whether the selected IAM Driver allows read of the Agent's Configuration now, which each Agent update needs. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.configurationSecretsOperate` | `boolean` | Yes | True when the caller can read and update the Configuration and operate every bound Credential Source. OCC checks the submitted bindings again on save. |
| `data.configurationSecretsOperateDeniedBindings` | `array<string>` | Yes | max items: 64; Sorted binding names whose Credential Sources the caller cannot operate. To see the names, the caller needs Configuration read and either Configuration update or Agent deploy. Editors can replace or remove a denied binding. |
| `data.configurationUpdate` | `boolean` | Yes | Whether the selected IAM Driver allows update of the Agent's Configuration now, which saving its draft Configuration needs. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.delete` | `boolean` | Yes | Whether the selected IAM Driver allows Agent delete now. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.deploy` | `boolean` | Yes | Whether the selected IAM Driver allows Agent deploy now. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.deployGrantsSources` | `boolean` | Yes | True when deployment can grant the Agent operate on referenced Credential Sources that the deployer can operate. Otherwise the Agent needs access before deployment. See deploy for the caller’s permission. |
| `data.interact` | `boolean` | Yes | Whether the caller has Agent interact for native and HTTP chat. Credentials, runtime state and later checks still apply. Agent administer separately permits native administration. |
| `data.modelDelivery` | `object` | No | Current model delivery options for callers who can update or deploy this Agent. Each Source operation and deployment still requires authorization. |
| `data.modelDelivery.dedicatedModelDelivery` | `"direct" or "interceptor" or "proxy"` | No | — |
| `data.modelDelivery.deviceAuthorization` | `true` | No | — |
| `data.modelDelivery.openclaw` | `object` | No | — |
| `data.modelDelivery.openclaw.embeddedModelSources` | `true` | No | The selected Compute and TokenService can deliver static model Credential Sources to embedded OpenClaw. |
| `data.modelDelivery.openclaw.executionModes` | `array<"embedded" or "dedicated">` | Yes | max items: 2; unique items: true; The OpenClaw execution modes this Installation's Sandbox Driver and runtime let an Agent deploy. Agent save refuses Embedded with a selected Sandbox Driver, and Dedicated when the Sandbox Driver's settings refuse it (settingRefusals); it saves Dedicated without a Sandbox Driver that can provision it, which deploy refuses. Empty when no mode can deploy: a selected Sandbox Driver refuses Embedded execution, Dedicated needs one that can provision dedicated OpenClaw with settings that allow it, and a selected Sandbox Driver that is unavailable admits neither. |
| `data.modelDelivery.openclaw.sandboxDriverUnavailable` | `true` | No | Present while the selected Sandbox Driver is unavailable. executionModes is then empty until it returns, and Agent save and deploy answer 503 DEPENDENCY_UNAVAILABLE. |
| `data.modelDelivery.openclaw.settingRefusals` | `object` | No | Present when the selected Sandbox Driver can provision a mode missing from executionModes but its settings refuse it. Each value is the message Agent save and deploy return for that mode, naming the setting an operator changes. Absent for other reasons a mode is missing. |
| `data.modelDelivery.openclaw.settingRefusals.dedicated` | `string` | No | min length: 1 |
| `data.modelDelivery.savedModelProviders` | `true` | No | — |
| `data.operate` | `boolean` | Yes | Whether the selected IAM Driver allows Agent operate (used for Stop) now. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `data.readLogs` | `boolean` | Yes | Whether the selected IAM Driver allows reading the Agent's runtime log text now: Agent `read_logs`, or Agent `administer` when no Restriction denies `read_logs`. Advisory only: other required permissions, Compute Driver support, or a later authorization decision can still prevent the read. |
| `data.sandboxPolicyRead` | `boolean` | Yes | Whether the selected IAM Driver allows read now on the Agent's sandbox policy, which reading its network policy and policy suggestions needs. Advisory only: other required permissions, Sandbox Driver support, or a later authorization decision can still prevent the read. |
| `data.update` | `boolean` | Yes | Whether the selected IAM Driver allows Agent update now. Advisory only: other required permissions, lifecycle state, or a later authorization decision can still prevent the operation. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "administer": true,
    "agentSourcesOperate": true,
    "configurationRead": true,
    "configurationSecretsOperate": true,
    "configurationSecretsOperateDeniedBindings": [],
    "configurationUpdate": true,
    "delete": true,
    "deploy": true,
    "deployGrantsSources": true,
    "interact": true,
    "operate": true,
    "readLogs": true,
    "sandboxPolicyRead": true,
    "update": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/plugins`

<span id="post-namespacesnamespaceidagentsagentidplugins"></span>

List or search plugins for an active Agent; caller needs Agent read/update. Hosted discovery uses the Agent's bound Source with the corresponding caller and Agent operate grants

**Operation ID:** `discoverSavedAgentPlugins`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Requires caller and Agent operate permission on the bound CredentialSource when the selected Plugin Driver requires a discovery credential.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `operate` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**Optional fields: `credentialSource`, `cursor`, `q`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `credentialSource` | `object` | No | Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`. |
| `credentialSource.id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `credentialSource.kind` | `"credential_source"` | Yes | — |
| `credentialSource.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `cursor` | `string` | No | min length: 1; max length: 8192 |
| `q` | `string` | No | max length: 1024 |

**`catalog: "combined"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `catalog` | `"combined"` | Yes | List compatible bundled plugins and readable Namespace imports without a hosted account. |
| `q` | `string` | No | max length: 1024 |

**`catalog: "namespace"`**

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `catalog` | `"namespace"` | Yes | List imported plugins available in this Namespace without using a hosted account. |
| `q` | `string` | No | max length: 1024 |

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.credentialSlots` | `array<object>` | No | — |
| `data.credentialSlots[].id` | `string` | Yes | — |
| `data.credentialSlots[].issuers` | `array<string>` | No | — |
| `data.credentialSlots[].label` | `string` | Yes | — |
| `data.credentialSlots[].pluginId` | `string` | Yes | — |
| `data.credentialSlots[].publicAccess` | `true` | No | — |
| `data.credentialSlots[].recipient` | `object or object` | No | — |
| `data.credentialSlots[].releaseSha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.credentialSlots[].serverUrl` | `string` | No | — |
| `data.credentialSlots[].sources` | `array<object>` | Yes | — |
| `data.credentialSlots[].sources[].id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.credentialSlots[].sources[].name` | `string` | Yes | — |
| `data.credentialSlots[].toolDiscovery` | `true` | No | — |
| `data.nextCursor` | `string or null` | Yes | — |
| `data.plugins` | `array<object>` | Yes | — |
| `data.plugins[].available` | `boolean` | No | — |
| `data.plugins[].description` | `string` | No | — |
| `data.plugins[].id` | `string` | Yes | — |
| `data.plugins[].logoUrl` | `string` | No | — |
| `data.plugins[].name` | `string` | Yes | — |
| `data.plugins[].policyScope` | `"enablement_only"` | No | — |
| `data.plugins[].privacyPolicyUrl` | `string` | No | — |
| `data.plugins[].releaseSha256` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.plugins[].remoteId` | `string` | No | — |
| `data.plugins[].selectableWithoutTools` | `boolean` | No | — |
| `data.plugins[].sourceLabel` | `string` | No | — |
| `data.plugins[].termsOfServiceUrl` | `string` | No | — |
| `data.plugins[].tools` | `null or array<object>` | Yes | — |
| `data.plugins[].unavailableHelp` | `object` | No | — |
| `data.plugins[].unavailableHelp.label` | `string` | Yes | — |
| `data.plugins[].unavailableHelp.url` | `string` | Yes | — |
| `data.plugins[].unavailableReason` | `string` | No | — |
| `data.plugins[].websiteUrl` | `string` | No | — |
| `data.setup` | `object` | No | — |
| `data.setup.links` | `array<object>` | Yes | — |
| `data.setup.links[].label` | `string` | Yes | — |
| `data.setup.links[].url` | `string` | Yes | — |
| `data.setup.message` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "nextCursor": null,
    "plugins": [
      {
        "description": "Search the documentation service.",
        "id": "documentation",
        "name": "Documentation",
        "tools": null
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/plugins/capabilities`

<span id="get-namespacesnamespaceidagentsagentidpluginscapabilities"></span>

Read selected Plugin Driver policy capabilities for an active Agent with caller Agent read/update permission

**Operation ID:** `getSavedAgentPluginPolicyCapabilities`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Credential choices include only CredentialSource resources with caller read permission. A verified saved binding can identify its Source independently of those choices.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `read` | `credential_source` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.approvers` | `object` | No | — |
| `data.approvers.agent` | `boolean` | Yes | — |
| `data.approvers.plugin` | `boolean` | Yes | — |
| `data.approvers.tools` | `boolean` | Yes | — |
| `data.catalog` | `"default" or "combined" or "namespace"` | Yes | — |
| `data.credentialSlots` | `array<object>` | No | — |
| `data.credentialSlots[].boundSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.credentialSlots[].id` | `string` | Yes | — |
| `data.credentialSlots[].issuers` | `array<string>` | No | — |
| `data.credentialSlots[].label` | `string` | Yes | — |
| `data.credentialSlots[].pluginId` | `string` | Yes | — |
| `data.credentialSlots[].publicAccess` | `true` | No | — |
| `data.credentialSlots[].recipient` | `object or object` | No | — |
| `data.credentialSlots[].releaseSha256` | `string` | Yes | pattern: `^[a-f0-9]{64}$` |
| `data.credentialSlots[].serverUrl` | `string` | No | — |
| `data.credentialSlots[].sources` | `array<object>` | Yes | — |
| `data.credentialSlots[].sources[].id` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.credentialSlots[].sources[].name` | `string` | Yes | — |
| `data.credentialSlots[].toolDiscovery` | `true` | No | — |
| `data.discoveryCredential` | `"required" or "none"` | Yes | — |
| `data.discoveryUnavailableReason` | `"incompatible_credential" or "credential_required" or "unsupported"` | No | — |
| `data.driver` | `PluginDriverIdentity` | Yes | — |
| `data.driver.id` | `string` | Yes | min length: 1 |
| `data.driver.implementation` | `string` | Yes | min length: 1 |
| `data.driverPolicySchema` | `object<string, any>` | Yes | — |
| `data.managedMcp` | `object` | No | — |
| `data.managedMcp.approval` | `array<"all_actions" or "none">` | Yes | — |
| `data.policyScopeByPlugin` | `object<string, "enablement_only" or "tool_human_approval">` | No | — |
| `data.toolDefaults` | `object` | Yes | — |
| `data.toolDefaults.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.toolDefaults.enabled` | `boolean` | Yes | — |
| `data.toolDefaults.reviewer` | `array<"human" or "auto">` | Yes | — |
| `data.tools` | `object` | Yes | — |
| `data.tools.approval` | `array<"provider_default" or "all_actions" or "write_actions" or "none">` | Yes | — |
| `data.tools.enabled` | `boolean` | Yes | — |
| `data.tools.reviewer` | `array<"human" or "auto">` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "catalog": "default",
    "discoveryCredential": "required",
    "driver": {
      "id": "codex",
      "implementation": "codex"
    },
    "driverPolicySchema": {},
    "toolDefaults": {
      "approval": [
        "all_actions"
      ],
      "enabled": true,
      "reviewer": [
        "human"
      ]
    },
    "tools": {
      "approval": [
        "all_actions"
      ],
      "enabled": true,
      "reviewer": [
        "human"
      ]
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/plugins/details`

<span id="post-namespacesnamespaceidagentsagentidpluginsdetails"></span>

Read plugin details for an active Agent with Agent read/update access. Hosted discovery uses the Agent's bound credential. Managed MCP discovery requires caller Source operate access or a valid saved Plugin binding with the Agent's Source operate grant

**Operation ID:** `discoverSavedAgentPluginDetails`

**Permissions:** Requires update permission on the requested Agent. Requires read permission on the requested Agent. Requires caller and Agent operate permission on the bound CredentialSource when the selected Plugin Driver requires a discovery credential. Managed MCP discovery requires caller operate permission on the selected CredentialSource, or a currently validated saved Plugin binding with the Agent's operate grant.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `operate` | `credential_source` | `requested` |
| `operate` | `credential_source` | `request_body` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object`.

Example request
```json
{
  "pluginId": "documentation"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.available` | `boolean` | No | — |
| `data.description` | `string` | No | — |
| `data.id` | `string` | Yes | — |
| `data.logoUrl` | `string` | No | — |
| `data.name` | `string` | Yes | — |
| `data.policyScope` | `"enablement_only"` | No | — |
| `data.privacyPolicyUrl` | `string` | No | — |
| `data.releaseSha256` | `string` | No | pattern: `^[a-f0-9]{64}$` |
| `data.remoteId` | `string` | No | — |
| `data.selectableWithoutTools` | `boolean` | No | — |
| `data.sourceLabel` | `string` | No | — |
| `data.termsOfServiceUrl` | `string` | No | — |
| `data.tools` | `null or array<object>` | Yes | — |
| `data.unavailableHelp` | `object` | No | — |
| `data.unavailableHelp.label` | `string` | Yes | — |
| `data.unavailableHelp.url` | `string` | Yes | — |
| `data.unavailableReason` | `string` | No | — |
| `data.websiteUrl` | `string` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "description": "Search the documentation service.",
    "id": "documentation",
    "name": "Documentation",
    "tools": null
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/repository-approval-scopes`

<span id="get-namespacesnamespaceidagentsagentidrepositoryapprovalscopes"></span>

Review resolved repository scope before explicitly approving it

**Operation ID:** `listAgentStandingApprovalScopes`

**Permissions:** Requires administer permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].binding` | `object<string, any>` | Yes | — |
| `data[].repositoryRef` | `string` | Yes | — |
| `data[].scope` | `object<string, any>` | Yes | — |
| `data[].scopeFingerprint` | `string` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/repository-approvals`

<span id="get-namespacesnamespaceidagentsagentidrepositoryapprovals"></span>

Read attributable repository approvals and removed generations for one Agent

**Operation ID:** `listAgentStandingApprovals`

**Permissions:** Requires administer permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].approvedBy` | `string` | Yes | — |
| `data[].createdAt` | `string` | Yes | — |
| `data[].generation` | `integer` | Yes | minimum: 1 |
| `data[].id` | `string` | Yes | — |
| `data[].profile` | `string` | Yes | — |
| `data[].repositoryRef` | `string` | Yes | — |
| `data[].revokedAt` | `string` | No | — |
| `data[].scopeFingerprint` | `string` | Yes | — |
| `data[].status` | `"active" or "removed"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/repository-approvals/{approvalId}/remove`

<span id="post-namespacesnamespaceidagentsagentidrepositoryapprovalsapprovalidremove"></span>

Remove repository approval independently of configuration or runtime cleanup

**Operation ID:** `removeAgentStandingApproval`

**Permissions:** Requires administer permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `approvalId` | path | `string` | Yes | pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` | "approval-documentation" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedGeneration` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |

Example request
```json
{
  "expectedGeneration": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/agents/{agentId}/repository-options`

<span id="get-namespacesnamespaceidagentsagentidrepositoryoptions"></span>

List approved repository choices for updating one Agent

**Operation ID:** `listAgentRepositoryOptions`

**Permissions:** Requires update permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `githubAppClientId` | query | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ccr_423e4567-e89b-42d3-a456-426614174000" |
| `githubInstallationId` | query | `string` | No | pattern: `^[1-9][0-9]{0,15}$` | "123" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | max items: 1001 |
| `data[].allowedProfiles` | `array<string>` | Yes | min items: 1; max items: 16; unique items: true |
| `data[].description` | `string` | No | min length: 1; max length: 512 |
| `data[].displayName` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].githubAccess` | `object` | No | Maximum repository grant for configured Git. Requires permission to inspect the policy. An installation-relative name is qualified from the selected GitHub Source before saving a network policy. |
| `data[].githubAccess.access` | `"read" or "write"` | Yes | — |
| `data[].githubAccess.repository` | `string` | Yes | pattern: `^(?!.*\.git$)(?:[a-z0-9][a-z0-9-]{0,38}/)?[a-z0-9][a-z0-9._-]{0,99}$` |
| `data[].githubSelection` | `object` | No | For Console-managed Git, access is the most the editor can select. On supported runtimes, pull_requests write in apiLimits allows PR creation with Write. Writes under /pulls/** also require issue and PR reads on every selected repository. Writes under /issues/** additionally require issueCreation. Save the chosen access, repositoryRef, canonical repository path and unchanged review value. OCC checks the permissions again. |
| `data[].githubSelection.access` | `"read" or "write"` | Yes | — |
| `data[].githubSelection.apiLimits` | `object` | No | — |
| `data[].githubSelection.apiLimits.pull_requests` | `"write"` | Yes | — |
| `data[].githubSelection.issueCreation` | `boolean` | No | True if Write allows the Agent to create issues (and write under /issues/** when pull request writes and reads are also admitted) on this runtime. All selected repositories must have matching Write permissions. Read never allows issue writes. If omitted, issue write access is unknown. Do not send this field when saving. |
| `data[].githubSelection.repository` | `string` | Yes | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data[].githubSelection.review` | `string` | Yes | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `meta` | `object` | Yes | — |
| `meta.githubInstallations` | `array<object>` | No | For Console-managed Git, omit both IDs to list the Client and installation pairs you can use. This first response has empty data. Send githubAppClientId and githubInstallationId from one pair together to check GitHub and get repositoryRef and githubSelection for each available repository. |
| `meta.githubInstallations[].accountLogin` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `meta.githubInstallations[].clientName` | `string` | Yes | min length: 1; max length: 200 |
| `meta.githubInstallations[].githubAppClientId` | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta.githubInstallations[].githubInstallationId` | `string` | Yes | pattern: `^[1-9][0-9]{0,15}$` |
| `meta.notConfigured` | `true` | No | Present when the Installation has no repository settings, so no repository credential Driver is selected. `data` is then empty, and Agent save refuses repository bindings with 409 RESOURCE_CONFLICT. |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Omit both IDs to see the available GitHub accounts
```json
{
  "data": [],
  "meta": {
    "githubInstallations": [
      {
        "accountLogin": "example",
        "clientName": "Example App",
        "githubAppClientId": "ccr_423e4567-e89b-42d3-a456-426614174000",
        "githubInstallationId": "123"
      }
    ],
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Send both IDs from one pair to see its repositories
```json
{
  "data": [
    {
      "allowedProfiles": [
        "github-repository"
      ],
      "displayName": "example/site",
      "githubSelection": {
        "access": "read",
        "issueCreation": false,
        "repository": "example/site",
        "review": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "repositoryRef": "234"
    }
  ],
  "meta": {
    "githubInstallations": [
      {
        "accountLogin": "example",
        "clientName": "Example App",
        "githubAppClientId": "ccr_423e4567-e89b-42d3-a456-426614174000",
        "githubInstallationId": "123"
      }
    ],
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/revisions/{revisionId}/sandbox-policy/{facet}/recommendations`

<span id="get-namespacesnamespaceidagentsagentidrevisionsrevisionidsandboxpolicyfacetrecommendations"></span>

Read policy suggestions for the requested Agent revision

**Operation ID:** `getAgentSandboxRecommendations`

**Permissions:** Requires read permission on the requested Agent. Requires read permission on the requested SandboxPolicy.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |
| `read` | `sandbox_policy` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |
| `revisionId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.providerVersion` | `string` | No | max length: 128 |
| `data.recommendations` | `array<object>` | Yes | max items: 32 |
| `data.recommendations[].grant` | `object` | Yes | — |
| `data.recommendations[].grant.binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.recommendations[].grant.host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.recommendations[].grant.id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.recommendations[].grant.ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.recommendations[].grant.ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.recommendations[].grant.ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.recommendations[].id` | `string` | Yes | — |
| `data.recommendations[].observations` | `integer` | No | minimum: 0 |
| `data.recommendations[].status` | `"pending" or "approved" or "rejected"` | Yes | — |
| `data.truncated` | `boolean` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "recommendations": [],
    "truncated": false
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/runtime-credentials`

<span id="get-namespacesnamespaceidagentsagentidruntimecredentials"></span>

Get metadata for one Agent's provisioned runtime credentials

**Operation ID:** `getAgentRuntimeCredentials`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.transportConfigured` | `boolean` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "transportConfigured": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/runtime-credentials`

<span id="post-namespacesnamespaceidagentsagentidruntimecredentials"></span>

Provision initial runtime credentials for one undeployed Agent

**Operation ID:** `provisionAgentRuntimeCredentials`

**Permissions:** Requires operate permission on the requested Agent. Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.transportConfigured` | `boolean` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "transportConfigured": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/runtime-images`

<span id="get-namespacesnamespaceidagentsagentidruntimeimages"></span>

Read observed images and source commits for an Agent's active runtime

**Operation ID:** `getAgentRuntimeImages`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.images` | `array<object>` | Yes | — |
| `data.images[].commit` | `string or null` | Yes | — |
| `data.images[].container` | `string` | Yes | — |
| `data.images[].image` | `string` | Yes | — |
| `data.images[].imageId` | `string or null` | Yes | — |
| `data.images[].openclawCommit` | `string or null` | Yes | — |
| `data.images[].workload` | `string` | Yes | — |
| `data.status` | `"observed" or "undeployed" or "unsupported"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "images": [],
    "status": "undeployed"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}`

<span id="get-namespacesnamespaceidagentsagentidsandboxpolicyfacet"></span>

Read one Agent sandbox policy and delegation ceiling

**Operation ID:** `getAgentSandboxPolicy`

**Permissions:** Requires read permission on the requested Agent. Requires read permission on the requested SandboxPolicy.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |
| `read` | `sandbox_policy` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.capability` | `null or object` | Yes | — |
| `data.ceiling` | `array<object>` | Yes | max items: 16384 |
| `data.ceiling[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.ceiling[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.ceiling[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.ceiling[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.ceiling[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.ceiling[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.configuration` | `object` | No | — |
| `data.configuration.actions` | `object` | Yes | — |
| `data.configuration.actions.apply` | `object` | No | — |
| `data.configuration.actions.apply.available` | `boolean` | Yes | — |
| `data.configuration.actions.apply.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configuration.actions.apply.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configuration.actions.read` | `object` | No | — |
| `data.configuration.actions.read.available` | `boolean` | Yes | — |
| `data.configuration.actions.read.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configuration.actions.read.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configuration.actions.save` | `object` | No | — |
| `data.configuration.actions.save.available` | `boolean` | Yes | — |
| `data.configuration.actions.save.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configuration.actions.save.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configuration.actions.validate` | `object` | No | — |
| `data.configuration.actions.validate.available` | `boolean` | Yes | — |
| `data.configuration.actions.validate.href` | `string` | Yes | max length: 2048; pattern: `^/[^/]` |
| `data.configuration.actions.validate.method` | `"GET" or "POST" or "PUT"` | Yes | — |
| `data.configuration.binding` | `"installation-startup" or "sandbox-policy"` | Yes | — |
| `data.configuration.capability` | `string` | Yes | — |
| `data.configuration.configurationSchema` | `object<string, any>` | Yes | — |
| `data.configuration.driverId` | `string` | Yes | — |
| `data.configuration.implementation` | `string` | Yes | — |
| `data.configuration.key` | `string` | Yes | — |
| `data.configuration.scope` | `"installation" or "agent"` | Yes | — |
| `data.configuration.startupConfiguration` | `object<string, SafeJsonValue>` | No | — |
| `data.defaults` | `null or object<string, any>` | Yes | — |
| `data.defaultsRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.deployedPolicyVersion` | `integer` | No | minimum: 1; maximum: 2147483647; The saved policy version the active revision (defaultsRevisionId) was deployed with. Its Sandbox enforces that version without a live application. |
| `data.editingEnabled` | `boolean` | Yes | — |
| `data.policy` | `object` | Yes | — |
| `data.policy.additions` | `array<object>` | Yes | max items: 16384 |
| `data.policy.additions[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.policy.additions[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.policy.additions[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.policy.additions[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.policy.additions[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.policy.additions[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.policy.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.policy.application` | `object` | No | — |
| `data.policy.application.id` | `string (uuid)` | Yes | — |
| `data.policy.application.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.policy.application.providerVersion` | `string` | No | — |
| `data.policy.application.reason` | `string` | No | — |
| `data.policy.application.requestedAt` | `string` | Yes | — |
| `data.policy.application.requestedBy` | `string` | Yes | — |
| `data.policy.application.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.policy.application.state` | `"pending" or "applied" or "failed"` | Yes | — |
| `data.policy.applied` | `object` | No | — |
| `data.policy.applied.appliedAt` | `string` | Yes | — |
| `data.policy.applied.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.policy.applied.providerVersion` | `string` | Yes | — |
| `data.policy.applied.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.policy.id` | `string` | Yes | pattern: `^sbp_[0-9a-f-]{36}$` |
| `data.policy.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.policy.version` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.protectedExecution` | `boolean` | Yes | True when the active revision requires a new deployment to apply network additions. |
| `data.repositoryNetworkPolicyCeiling` | `array<object>` | Yes | max items: 32; Repository access levels the current policy owner approved for this Namespace when the view was generated. |
| `data.repositoryNetworkPolicyCeiling[].access` | `"read" or "write"` | Yes | — |
| `data.repositoryNetworkPolicyCeiling[].repository` | `string` | Yes | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.unavailableReason` | `string` | No | Why per-Agent network policy is unavailable when capability is null. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "capability": {
      "distinguishesExecutable": true,
      "live": true,
      "portRanges": true,
      "wildcards": true
    },
    "ceiling": [
      {
        "binary": "/**",
        "host": "service.example.com",
        "id": "approved-service",
        "ports": [
          {
            "from": 443,
            "to": 443
          }
        ]
      }
    ],
    "defaults": {},
    "editingEnabled": true,
    "policy": {
      "additions": [],
      "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
      "id": "sbp_123e4567-e89b-42d3-a456-426614174000",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "version": 1
    },
    "protectedExecution": false,
    "repositoryNetworkPolicyCeiling": []
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}`

<span id="put-namespacesnamespaceidagentsagentidsandboxpolicyfacet"></span>

Replace an Agent's network policy additions

**Operation ID:** `updateAgentSandboxPolicy`

**Permissions:** Requires manage_policy permission on the requested Agent. Requires update permission on the requested SandboxPolicy.

| Action | Resource | Scope |
| --- | --- | --- |
| `manage_policy` | `agent` | `requested` |
| `update` | `sandbox_policy` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `additions` | `array<object>` | Yes | max items: 16384 |
| `additions[].binary` | `string` | No | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `additions[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `additions[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `additions[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `additions[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `additions[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "additions": [
    {
      "host": "service.example.com",
      "id": "approved-service",
      "ports": [
        {
          "from": 443,
          "to": 443
        }
      ]
    }
  ],
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.additions` | `array<object>` | Yes | max items: 16384 |
| `data.additions[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.additions[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.additions[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.additions[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.additions[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.additions[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.application` | `object` | No | — |
| `data.application.id` | `string (uuid)` | Yes | — |
| `data.application.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.application.providerVersion` | `string` | No | — |
| `data.application.reason` | `string` | No | — |
| `data.application.requestedAt` | `string` | Yes | — |
| `data.application.requestedBy` | `string` | Yes | — |
| `data.application.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.application.state` | `"pending" or "applied" or "failed"` | Yes | — |
| `data.applied` | `object` | No | — |
| `data.applied.appliedAt` | `string` | Yes | — |
| `data.applied.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.applied.providerVersion` | `string` | Yes | — |
| `data.applied.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.id` | `string` | Yes | pattern: `^sbp_[0-9a-f-]{36}$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.version` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "additions": [
      {
        "binary": "/**",
        "host": "service.example.com",
        "id": "approved-service",
        "ports": [
          {
            "from": 443,
            "to": 443
          }
        ]
      }
    ],
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "id": "sbp_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "version": 2
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/apply`

<span id="post-namespacesnamespaceidagentsagentidsandboxpolicyfacetapply"></span>

Queue policy application to the running Agent revision, optionally replacing saved additions

**Operation ID:** `applyAgentSandboxPolicy`

**Permissions:** Requires manage_policy permission on the requested Agent. Requires update permission on the requested SandboxPolicy. Requires read permission on the requested SandboxPolicy.

| Action | Resource | Scope |
| --- | --- | --- |
| `manage_policy` | `agent` | `requested` |
| `update` | `sandbox_policy` | `requested` |
| `read` | `sandbox_policy` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `additions` | `array<object>` | No | max items: 16384 |
| `additions[].binary` | `string` | No | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `additions[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `additions[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `additions[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `additions[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `additions[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example request
```json
{
  "expectedVersion": 1,
  "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.additions` | `array<object>` | Yes | max items: 16384 |
| `data.additions[].binary` | `string` | Yes | min length: 2; max length: 512; pattern: `^/[^\s\x00-\x1f\x7f]+$`; Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox. |
| `data.additions[].host` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9*.-]+$`; Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver. |
| `data.additions[].id` | `string` | Yes | pattern: `^[a-z][a-z0-9-]{0,47}$` |
| `data.additions[].ports` | `array<object>` | Yes | min items: 1; max items: 16 |
| `data.additions[].ports[].from` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.additions[].ports[].to` | `integer` | Yes | minimum: 1; maximum: 65535 |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.application` | `object` | No | — |
| `data.application.id` | `string (uuid)` | Yes | — |
| `data.application.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.application.providerVersion` | `string` | No | — |
| `data.application.reason` | `string` | No | — |
| `data.application.requestedAt` | `string` | Yes | — |
| `data.application.requestedBy` | `string` | Yes | — |
| `data.application.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.application.state` | `"pending" or "applied" or "failed"` | Yes | — |
| `data.applied` | `object` | No | — |
| `data.applied.appliedAt` | `string` | Yes | — |
| `data.applied.policyVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `data.applied.providerVersion` | `string` | Yes | — |
| `data.applied.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.id` | `string` | Yes | pattern: `^sbp_[0-9a-f-]{36}$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.version` | `integer` | Yes | minimum: 1; maximum: 2147483647 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "additions": [],
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "application": {
      "id": "123e4567-e89b-42d3-a456-426614174000",
      "policyVersion": 1,
      "requestedAt": "2026-10-01T12:00:00.000Z",
      "requestedBy": "principal-administrator",
      "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
      "state": "pending"
    },
    "id": "sbp_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "version": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/editing`

<span id="patch-namespacesnamespaceidagentsagentidsandboxpolicyfacetediting"></span>

Temporarily enable or disable future policy edits for one Agent

**Operation ID:** `TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing`

**Permissions:** Requires administer permission on the requested Agent. Requires administer permission for Installation resources in the Installation.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `agent` | `requested` |
| `administer` | `installation` | `installation` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `enabled` | `boolean` | Yes | — |

Example request
```json
{
  "enabled": true
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.gatewayManagedMode` | `boolean` | Yes | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `data.harnessAuth` | `object or object or object or null` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.pluginDriver` | `PluginDriverIdentity` | No | — |
| `data.pluginDriver.id` | `string` | Yes | min length: 1 |
| `data.pluginDriver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `data.repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `data.repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `data.repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data.repositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Opaque version of the GitHub account and repository choices saved on this Agent. |
| `data.sandboxPolicyEditing` | `boolean` | No | — |
| `data.servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |
| `data.status` | `"active" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent",
    "status": "active"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/validate`

<span id="post-namespacesnamespaceidagentsagentidsandboxpolicyfacetvalidate"></span>

Preview Agent network policy admission without saving or applying

**Operation ID:** `validateAgentSandboxPolicy`

**Permissions:** Requires manage_policy permission on the requested Agent. Requires update permission on the requested SandboxPolicy.

| Action | Resource | Scope |
| --- | --- | --- |
| `manage_policy` | `agent` | `requested` |
| `update` | `sandbox_policy` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `facet` | path | `"networking" or "filesystem" or "process"` | Yes | — | "networking" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `additions` | `any` | Yes | — |
| `expectedVersion` | `integer` | Yes | minimum: 1; maximum: 2147483647 |

Example request
```json
{
  "additions": [
    {
      "host": "service.example.com",
      "id": "approved-service",
      "ports": [
        {
          "from": 443,
          "to": 443
        }
      ]
    }
  ],
  "expectedVersion": 1
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "data": {
      "additions": [
        {
          "binary": "/**",
          "host": "service.example.com",
          "id": "approved-service",
          "ports": [
            {
              "from": 443,
              "to": 443
            }
          ]
        }
      ],
      "restrictions": []
    },
    "success": true
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/stop`

<span id="post-namespacesnamespaceidagentsagentidstop"></span>

Stop one Agent and keep its saved Agent revision and persistent state

**Operation ID:** `stopAgent`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `expectedActiveRevisionId` | query | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `202` | Accepted |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`202` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.activeRevisionId` | `string` | No | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.backendId` | `string or null` | Yes | — |
| `data.configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.credentialSources` | `array<object>` | No | max items: 64; unique items: true; Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values. |
| `data.credentialSources[].environment` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Z][A-Z0-9_]*$`; Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names. |
| `data.credentialSources[].sourceId` | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.desiredRuntimeState` | `"running" or "stopped"` | Yes | — |
| `data.executionMode` | `"embedded" or "dedicated"` | Yes | — |
| `data.gatewayManagedMode` | `boolean` | Yes | Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment. |
| `data.harnessAuth` | `object or object or object or null` | Yes | — |
| `data.id` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy` | `object` | No | — |
| `data.networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data.platformDrivers` | `array<string>` | No | — |
| `data.pluginApprovers` | `PluginApprovers` | No | max items: 64; unique items: true |
| `data.pluginApprovers[].channel` | `string` | Yes | min length: 1; max length: 64; pattern: `^[a-z][a-z0-9_-]*$` |
| `data.pluginApprovers[].id` | `string` | Yes | min length: 1; max length: 200; pattern: `^[^\u0000-\u0020\u007f]+$` |
| `data.pluginDriver` | `PluginDriverIdentity` | No | — |
| `data.pluginDriver.id` | `string` | Yes | min length: 1 |
| `data.pluginDriver.implementation` | `string` | Yes | min length: 1 |
| `data.plugins` | `PluginDesiredState` | No | Agent plugin selection map. Keys must be 1-253 characters matching ^[A-Za-z0-9._~:@-]{1,253}$. |
| `data.repositoryAccess` | `object` | No | An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository. |
| `data.repositoryAccess.defaultProfile` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.githubAppClientId` | `string` | No | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.repositoryAccess.githubInstallationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$` |
| `data.repositoryAccess.repositories` | `array<object>` | Yes | max items: 16 |
| `data.repositoryAccess.repositories[].access` | `"read" or "write"` | No | — |
| `data.repositoryAccess.repositories[].profile` | `string` | No | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].repository` | `string` | No | pattern: `^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$`; Canonical lowercase GitHub owner/name without a .git suffix. |
| `data.repositoryAccess.repositories[].repositoryRef` | `string` | Yes | min length: 1; max length: 128; pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `data.repositoryAccess.repositories[].review` | `string` | No | pattern: `^[a-f0-9]{64}$`; Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change. |
| `data.repositoryAssignmentVersion` | `string` | No | pattern: `^[a-f0-9]{32}$`; Opaque version of the GitHub account and repository choices saved on this Agent. |
| `data.sandboxPolicyEditing` | `boolean` | No | — |
| `data.servicePrincipalId` | `string` | Yes | min length: 1; max length: 200 |
| `data.status` | `"active" or "deleting"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "backendId": null,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "desiredRuntimeState": "stopped",
    "executionMode": "dedicated",
    "gatewayManagedMode": true,
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "agt_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "servicePrincipalId": "principal-docs-agent",
    "status": "active"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/workspace/files/{name}`

<span id="get-namespacesnamespaceidagentsagentidworkspacefilesname"></span>

Read an allowed workspace file from one active Agent

**Operation ID:** `getAgentWorkspaceFile`

**Permissions:** Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `name` | path | `"AGENTS.md" or "SOUL.md" or "IDENTITY.md" or "USER.md"` | Yes | — | "AGENTS.md" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | Conflict. The Agent has no running version: deploy it, or wait until its deployment finishes. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.content` | `string` | Yes | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.name` | `"AGENTS.md" or "SOUL.md" or "IDENTITY.md" or "USER.md"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "content": "Explain your changes and verify the affected behavior.\n",
    "name": "AGENTS.md"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PUT /namespaces/{namespaceId}/agents/{agentId}/workspace/files/{name}`

<span id="put-namespacesnamespaceidagentsagentidworkspacefilesname"></span>

Create or replace an allowed workspace file for one active Agent

**Operation ID:** `putAgentWorkspaceFile`

**Permissions:** Requires operate permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `name` | path | `"AGENTS.md" or "SOUL.md" or "IDENTITY.md" or "USER.md"` | Yes | — | "AGENTS.md" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `content` | `string` | Yes | max length: 16384; pattern: `^[^\u0000]*$`; Workspace file content. The controller also enforces a 16 KiB UTF-8 byte limit and rejects unpaired UTF-16 surrogates. |

Example request
```json
{
  "content": "Explain your changes and verify the affected behavior.\n"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | Service Unavailable. Check `error.code`: `DEPENDENCY_UNAVAILABLE` means workspace access is unavailable. `UNKNOWN_OUTCOME` means OCC could not confirm the write or its audit record; the file may already contain the requested content. Read the same file with `GET` and compare its content before deciding whether to retry. If the content matches, do not retry. If you cannot read it, wait or ask someone with `read` permission on the Agent to check. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.name` | `"AGENTS.md" or "SOUL.md" or "IDENTITY.md" or "USER.md"` | Yes | — |
| `data.size` | `integer` | No | minimum: 0; maximum: 16384 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "name": "AGENTS.md",
    "size": 54
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/channel-directory/lookup`

<span id="post-namespacesnamespaceidchanneldirectorylookup"></span>

Search a channel directory using an authorized Credential Source

**Operation ID:** `lookupChannelDirectory`

**Permissions:** Requires operate permission on the exact CredentialSource named by sourceId. Without an edit target, requires Agent create permission in the Namespace. With agentId, requires update permission on that exact Agent. With configurationId, requires update permission on that exact Configuration.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `credential_source` | `request_body` |
| `create` | `agent` | `namespace` |
| `update` | `agent` | `request_body` |
| `update` | `configuration` | `request_body` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object or object or object or object or object or object`.

Example request
```json
{
  "kind": "channels",
  "provider": "slack",
  "query": "engineering",
  "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.candidates` | `array<object>` | Yes | max items: 100 |
| `data.candidates[].displayName` | `string` | No | min length: 1; max length: 200 |
| `data.candidates[].id` | `string` | Yes | min length: 1; max length: 200 |
| `data.candidates[].name` | `string` | Yes | min length: 1; max length: 200 |
| `data.complete` | `boolean` | Yes | — |
| `data.nextCursor` | `string` | No | min length: 1; max length: 2048 |
| `data.workspaceId` | `string` | Yes | min length: 1; max length: 200 |
| `data.workspaceName` | `string` | No | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "candidates": [
      {
        "id": "C0123456789",
        "name": "engineering"
      }
    ],
    "complete": true,
    "workspaceId": "T0123456789",
    "workspaceName": "Engineering"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/deleted-agents`

<span id="get-namespacesnamespaceiddeletedagents"></span>

Discover authorized deleted Agents from durable tombstones

**Operation ID:** `listDeletedAgents`

**Permissions:** Requires a human session with read permission on the Namespace and a direct read_audit grant on each returned Agent. Current restrictions filter the list. Each page scans at most 100 tombstones; an opaque continuation may follow an empty page. No protected content permission is required.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |
| `read_audit` | `agent` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `limit` | query | `string` | No | pattern: `^(?:[1-9][0-9]?\|100)$` | "20" |
| `cursor` | query | `string` | No | min length: 1; max length: 1024; pattern: `^[A-Za-z0-9_-]+$` | "ZGVsZXRlZC1hZ2VudC1uZXh0LXBhZ2U" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agents` | `array<object>` | Yes | max items: 100 |
| `data.agents[].agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.agents[].auditDisposition` | `"keep" or "delete_requested" or "deleted"` | Yes | — |
| `data.agents[].auditHistoryCoverage` | `"complete" or "legacy_incomplete"` | Yes | — |
| `data.agents[].deletedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.agents[].deletedByActorId` | `string` | Yes | pattern: `^(prn\|spn)_[a-f0-9-]{36}$` |
| `data.agents[].name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.agents[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.nextCursor` | `string or null` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agents": [
      {
        "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
        "auditDisposition": "keep",
        "auditHistoryCoverage": "complete",
        "deletedAt": "2026-10-01T12:00:00.000Z",
        "deletedByActorId": "prn_123e4567-e89b-42d3-a456-426614174000",
        "name": "Release analyst",
        "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "nextCursor": null
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/deleted-agents/{agentId}`

<span id="get-namespacesnamespaceiddeletedagentsagentid"></span>

Read one authorized deleted Agent tombstone

**Operation ID:** `getDeletedAgent`

**Permissions:** Requires a human session with a direct read_audit grant on the exact deleted Agent, subject to current restrictions. Returns durable deletion facts even when audit delivery failed or evidence is pending deletion. No protected content permission is required.

| Action | Resource | Scope |
| --- | --- | --- |
| `read_audit` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.auditDisposition` | `"keep" or "delete_requested" or "deleted"` | Yes | — |
| `data.auditHistoryCoverage` | `"complete" or "legacy_incomplete"` | Yes | — |
| `data.deletedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.deletedByActorId` | `string` | Yes | pattern: `^(prn\|spn)_[a-f0-9-]{36}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "auditDisposition": "keep",
    "auditHistoryCoverage": "complete",
    "deletedAt": "2026-10-01T12:00:00.000Z",
    "deletedByActorId": "prn_123e4567-e89b-42d3-a456-426614174000",
    "name": "Release analyst",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /native-admin/return/{agentKey}`

<span id="get-nativeadminreturnagentkey"></span>

Resolve an authorized Agent from a copied native chat link

**Operation ID:** `resolveAgentNativeAdminReturn`

**Permissions:** Requires a human session with interact or administer permission on the exact Agent. Interact grants chat access. Administer grants full native administration. Unknown and inaccessible Agents both return 404. This lookup does not launch or start the Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `interact` | `agent` | `requested` (chat access) |
| `administer` | `agent` | `requested` (full native administration, instead of `operate`) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `agentKey` | path | `string` | Yes | pattern: `^[0-9a-f]{32}$` | "123e4567e89b42d3a456426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | Invalid Agent key |
| `401` | Unauthorized |
| `403` | Forbidden |
| `404` | Not Found |
| `429` | Too many requests; wait for Retry-After |
| `503` | Service Unavailable |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | min length: 1; max length: 200 |
| `data.namespaceId` | `string` | Yes | min length: 1; max length: 200 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | — |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="agent-deployments"></span>

### Agent deployments

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}`](#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentid) | Get the saved deployment status for an Agent revision |
| [`POST /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/diagnostics`](#post-namespacesnamespaceidagentsagentiddeploymentsdeploymentiddiagnostics) | Check the current runtime for an Agent revision |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/runtime`](#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntime) | Read Pod status, restart counts, Events, and log sources for an Agent revision |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/runtime/logs`](#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntimelogs) | Read one page of redacted container output for an Agent revision |

#### `GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}`

<span id="get-namespacesnamespaceidagentsagentiddeploymentsdeploymentid"></span>

Get the saved deployment status for an Agent revision

**Operation ID:** `getAgentDeployment`

**Permissions:** Requires read permission on the requested Agent revision.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent_revision` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `deploymentId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.cleanup` | `null or object` | Yes | Status of recorded runtime retirement and session disposal for retiring or nonserving Agent revisions. Session disposal reports its current queue state. `null` means there is no applicable work record. `succeeded` means the applicable records show completion at the time of the read. |
| `data.deploymentId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.error` | `null or object` | Yes | `null` unless deployment failed. A failure contains `code`, a fixed safe message, and optional data with known fields. `CONVERGENCE_DEADLINE_EXCEEDED` can include `data.timeoutMs` and `data.runtimeFailure` with startup failure details. A component, check, or code unknown to the runtime is shown as `UNRECOGNIZED`. `RUNTIME_MODEL_PROBE_FAILED` can include `data.runtimeFailure` with the cause of the failed startup model check. The response never includes native error text. |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.progress` | `null or object` | Yes | Pending deployment progress. Null for terminal outcomes. A last attempt describes a recorded result, not current runtime health. |
| `data.repositoryAccess` | `object` | No | Present when completed maintenance for this exact revision recorded that repository access requires a new revision. This condition does not change the original deployment result. Absence does not establish current repository access health. |
| `data.repositoryAccess.code` | `"REPOSITORY_EXECUTION_REDEPLOY_REQUIRED"` | Yes | — |
| `data.repositoryAccess.message` | `string` | Yes | — |
| `data.repositoryAccess.state` | `"redeploy-required"` | Yes | — |
| `data.status` | `"queued" or "running" or "succeeded" or "failed"` | Yes | — |
| `data.warnings` | `array<object>` | Yes | Warnings recorded from this deployment startup. Plugin install and connector-auth warnings mean the deployment succeeded after the runtime disabled the affected admitted plugin for that startup. |
| `data.warnings[].code` | `"PLUGIN_INSTALL_FAILED" or "PLUGIN_AUTH_REQUIRED"` | Yes | — |
| `data.warnings[].pluginId` | `string` | Yes | min length: 1; max length: 253; pattern: `^[A-Za-z0-9._~:@-]{1,253}$`; The admitted Agent plugin selection key. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "cleanup": null,
    "deploymentId": "rev_123e4567-e89b-42d3-a456-426614174000",
    "error": null,
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "progress": null,
    "status": "succeeded",
    "warnings": []
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/diagnostics`

<span id="post-namespacesnamespaceidagentsagentiddeploymentsdeploymentiddiagnostics"></span>

Check the current runtime for an Agent revision

**Operation ID:** `diagnoseAgentDeployment`

**Permissions:** Requires operate permission on the requested Agent. Requires read permission on the requested Agent. Requires read permission on the requested Agent revision.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `read` | `agent_revision` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `deploymentId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.checks` | `array<object>` | Yes | max items: 32 |
| `data.checks[].check` | `string` | Yes | min length: 1; max length: 64; pattern: `^[A-Za-z0-9._~:@-]{1,64}$` |
| `data.checks[].checkedAt` | `string (date-time) or null` | Yes | — |
| `data.checks[].code` | `string` | No | min length: 1; max length: 64; pattern: `^[A-Za-z0-9._~:@-]{1,64}$` |
| `data.checks[].component` | `string` | Yes | min length: 1; max length: 64; pattern: `^[A-Za-z0-9._~:@-]{1,64}$` |
| `data.checks[].state` | `"succeeded" or "failed" or "unknown"` | Yes | — |
| `data.observedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "checks": [
      {
        "check": "running",
        "checkedAt": "2026-10-01T12:00:00.000Z",
        "component": "harness",
        "state": "succeeded"
      }
    ],
    "observedAt": "2026-10-01T12:00:00.000Z",
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/runtime`

<span id="get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntime"></span>

Read Pod status, restart counts, Events, and log sources for an Agent revision

**Operation ID:** `getAgentDeploymentRuntime`

**Permissions:** Requires operate permission on the requested Agent. Requires read permission on the requested Agent. Requires read permission on the requested Agent revision.

| Action | Resource | Scope |
| --- | --- | --- |
| `operate` | `agent` | `requested` |
| `read` | `agent` | `requested` |
| `read` | `agent_revision` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `deploymentId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |
| `504` | The runtime status or log read timed out. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.harness` | `object` | No | The Sandbox Driver reports this provider-owned Harness Sandbox (OpenShell). `lost` means that the Sandbox does not serve this Agent revision. OCC will not restart it. Deploy the Agent again to replace it. `starting` with `HARNESS_RESTARTING` means that the provider is restarting a Harness process that exited. |
| `data.harness.code` | `"SANDBOX_MISSING" or "SANDBOX_DELETING" or "SANDBOX_STOPPED" or "SANDBOX_FAILED" or "HARNESS_EXITED" or "HARNESS_RESTARTING" or "UNAVAILABLE"` | No | — |
| `data.harness.exitCode` | `integer` | No | minimum: -2147483648; maximum: 2147483647; Present only with HARNESS_RESTARTING: the Harness process's last exit code. |
| `data.harness.restarts` | `integer` | No | minimum: 1; maximum: 4294967295; Present only with HARNESS_RESTARTING: the restart number in the current crash loop (1 for a first restart). |
| `data.harness.state` | `"running" or "starting" or "lost" or "unknown"` | Yes | — |
| `data.observedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.pods` | `array<object>` | Yes | max items: 16 |
| `data.pods[].cluster` | `"control" or "execution"` | Yes | — |
| `data.pods[].containers` | `array<object>` | Yes | max items: 16 |
| `data.pods[].containers[].lastTermination` | `object or null` | Yes | — |
| `data.pods[].containers[].name` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` |
| `data.pods[].containers[].ready` | `boolean` | Yes | — |
| `data.pods[].containers[].reason` | `string or null` | Yes | — |
| `data.pods[].containers[].restartCount` | `integer` | Yes | minimum: 0 |
| `data.pods[].containers[].startedAt` | `string (date-time) or null` | Yes | — |
| `data.pods[].containers[].state` | `"waiting" or "running" or "terminated" or "unknown"` | Yes | — |
| `data.pods[].createdAt` | `string (date-time) or null` | Yes | — |
| `data.pods[].events` | `array<object>` | Yes | max items: 100 |
| `data.pods[].events[].container` | `string or null` | Yes | — |
| `data.pods[].events[].count` | `integer` | Yes | minimum: 1 |
| `data.pods[].events[].lastObservedAt` | `string (date-time) or null` | Yes | — |
| `data.pods[].events[].message` | `string` | Yes | max length: 2048 |
| `data.pods[].events[].reason` | `string` | Yes | max length: 128 |
| `data.pods[].events[].type` | `"Normal" or "Warning"` | Yes | — |
| `data.pods[].name` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` |
| `data.pods[].phase` | `string` | Yes | max length: 64 |
| `data.pods[].ready` | `boolean` | Yes | — |
| `data.pods[].role` | `"gateway" or "agent"` | Yes | — |
| `data.pods[].uid` | `string` | Yes | min length: 1; max length: 64; pattern: `^[A-Za-z0-9-]+$` |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.sources` | `array<object>` | Yes | max items: 4 |
| `data.sources[].available` | `boolean` | Yes | — |
| `data.sources[].id` | `"gateway" or "agent" or "sandbox"` | Yes | — |
| `data.sources[].kind` | `"container" or "sandbox"` | Yes | — |
| `data.sources[].pods` | `array<object>` | Yes | max items: 256 |
| `data.sources[].pods[].container` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` |
| `data.sources[].pods[].name` | `string` | Yes | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` |
| `data.sources[].pods[].restartCount` | `integer` | Yes | minimum: 0 |
| `data.sources[].pods[].uid` | `string` | Yes | min length: 1; max length: 64; pattern: `^[A-Za-z0-9-]+$` |
| `data.sources[].retention` | `string` | Yes | max length: 512 |
| `data.sources[].unavailableCode` | `"NO_POD"` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "observedAt": "2026-10-01T12:00:00.000Z",
    "pods": [],
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
    "sources": [
      {
        "available": false,
        "id": "agent",
        "kind": "container",
        "pods": [],
        "retention": "Pod lifetime",
        "unavailableCode": "NO_POD"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/deployments/{deploymentId}/runtime/logs`

<span id="get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntimelogs"></span>

Read one page of redacted container output for an Agent revision

**Operation ID:** `getAgentDeploymentRuntimeLogs`

**Permissions:** Requires read_logs permission on the requested Agent. Without read_logs, administer permission on the requested Agent also admits the read. Requires read permission on the requested Agent.

| Action | Resource | Scope |
| --- | --- | --- |
| `read_logs` | `agent` | `requested` |
| `administer` | `agent` | `requested` (instead of `read_logs`) |
| `read` | `agent` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `source` | query | `"gateway" or "agent" or "sandbox"` | Yes | — | "agent" |
| `pod` | query | `string` | No | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` | "agent-docs-0" |
| `container` | query | `string` | No | min length: 1; max length: 253; pattern: `^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$` | "agent" |
| `previous` | query | `"true" or "false"` | No | — | "false" |
| `tailLines` | query | `string` | No | pattern: `^(?:[1-9][0-9]{0,2}\|1000)$` | "100" |
| `sinceSeconds` | query | `string` | No | pattern: `^(?:[1-9][0-9]{0,3}\|[1-7][0-9]{4}\|8[0-5][0-9]{3}\|86[0-3][0-9]{2}\|86400)$` | "300" |
| `minLevel` | query | `"error" or "warn" or "info" or "debug"` | No | — | "info" |
| `cursor` | query | `string` | No | max length: 2048; pattern: `^v[12]\.[A-Za-z0-9_-]{1,1900}\.[A-Za-z0-9_-]{43}$` | "v1.ZXhhbXBsZQ.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" |
| `download` | query | `"true" or "false"` | No | — | "false" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `deploymentId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | One page of records, or a text/plain attachment when `download=true` |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `429` | Too many requests. Wait for Retry-After and try again. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |
| `504` | The runtime status or log read timed out. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.cursor` | `string or null` | Yes | — |
| `data.observedAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.records` | `array<object or object or object>` | Yes | max items: 1100 |
| `data.revisionId` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.source` | `"gateway" or "agent" or "sandbox"` | Yes | — |
| `data.stream` | `object or null` | Yes | — |
| `data.truncated` | `boolean` | Yes | — |
| `data.withheld` | `integer` | Yes | minimum: 0 |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "cursor": null,
    "observedAt": "2026-10-01T12:00:00.000Z",
    "records": [],
    "revisionId": "rev_123e4567-e89b-42d3-a456-426614174000",
    "source": "agent",
    "stream": null,
    "truncated": false,
    "withheld": 0
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

**`200` response body:** `text/plain`

Schema: `string`.

Log download (download=true)
```text
2026-10-01T12:00:00.000Z Agent ready

```

<span id="agent-revisions"></span>

### Agent revisions

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/revisions`](#get-namespacesnamespaceidagentsagentidrevisions) | List Agent revision summaries that you can read for the requested Agent, newest first |
| [`GET /namespaces/{namespaceId}/agents/{agentId}/revisions/{revisionId}`](#get-namespacesnamespaceidagentsagentidrevisionsrevisionid) | Get an Agent revision that you can read |

#### `GET /namespaces/{namespaceId}/agents/{agentId}/revisions`

<span id="get-namespacesnamespaceidagentsagentidrevisions"></span>

List Agent revision summaries that you can read for the requested Agent, newest first

**Operation ID:** `listAgentRevisions`

**Permissions:** Requires read permission on the requested Agent. Only Agent revision resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent` | `requested` |
| `read` | `agent_revision` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `limit` | query | `string` | No | pattern: `^(?:[1-9][0-9]?\|100)$` | "20" |
| `cursor` | query | `string` | No | max length: 32; pattern: `^v1\.[1-9][0-9]{0,14}$` | "v1.1" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | max items: 100; Agent revisions that you can read, newest first. |
| `data[].agentId` | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].backendId` | `string or null` | Yes | — |
| `data[].configurationGeneration` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data[].configurationId` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data[].deploymentErrorCode` | `string or null` | Yes | The `error.code` that reading this revision's deployment would report, or `null` when it reports no error. It tells a failure from a deployment that a newer version or a Stop ended. |
| `data[].deploymentStatus` | `"queued" or "running" or "succeeded" or "failed" or null` | Yes | The status that reading this revision's deployment would report, or `null` when OCC has no deployment record for it. |
| `data[].development` | `boolean` | Yes | Whether the deployer opted in to development mode for this revision. |
| `data[].harness` | `object` | Yes | Older revisions omit overrides and configuration when Harness settings were not recorded. |
| `data[].harness.configuration` | `object<string, any>` | No | Nonsecret settings owned and validated by the selected Compute Driver. |
| `data[].harness.id` | `string` | Yes | min length: 1 |
| `data[].harness.mode` | `"embedded" or "dedicated"` | Yes | — |
| `data[].harness.modelProviderId` | `string` | No | pattern: `^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].harness.overrides` | `object<string, any>` | No | Nonsecret settings owned and validated by the selected Compute Driver. |
| `data[].harness.version` | `string` | Yes | min length: 1 |
| `data[].id` | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].networkProxy` | `object` | No | — |
| `data[].networkProxy.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].networkProxy.url` | `string` | Yes | min length: 1; max length: 2048; HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials. |
| `data[].platformDrivers` | `array<string>` | No | — |
| `data[].revision` | `integer` | Yes | minimum: 1 |
| `meta` | `object` | Yes | — |
| `meta.nextCursor` | `string or null` | Yes | Pass this value as `cursor` to read older Agent revisions. OCC returns a cursor only when it finds an older Agent revision that you can read during this request. A later page can be empty if access changes. `null` means OCC found no older Agent revision that you can read. |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "nextCursor": null,
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
      "backendId": null,
      "configurationGeneration": 1,
      "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
      "createdAt": "2026-10-01T12:00:00.000Z",
      "deploymentErrorCode": null,
      "deploymentStatus": "succeeded",
      "development": true,
      "harness": {
        "configuration": {
          "modelProvider": {
            "baseUrl": "https://api.openai.com/v1",
            "protocol": "openai-responses",
            "supportsStandaloneWebSearch": false
          }
        },
        "id": "codex",
        "mode": "dedicated",
        "overrides": {},
        "version": "1"
      },
      "id": "rev_123e4567-e89b-42d3-a456-426614174000",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "revision": 1
    }
  ],
  "meta": {
    "nextCursor": null,
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/agents/{agentId}/revisions/{revisionId}`

<span id="get-namespacesnamespaceidagentsagentidrevisionsrevisionid"></span>

Get an Agent revision that you can read

**Operation ID:** `getAgentRevision`

**Permissions:** Requires read permission on the requested Agent revision.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `agent_revision` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `agentId` | path | `string` | Yes | pattern: `^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "agt_123e4567-e89b-42d3-a456-426614174000" |
| `revisionId` | path | `string` | Yes | pattern: `^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "rev_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | Returns an Agent revision with saved settings that cannot change. If OCC cannot read them, the response omits saved configuration fields and includes `configurationReadError` with code `SAVED_CONFIGURATION_UNREADABLE` and the unreadable field. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "agentId": "agt_123e4567-e89b-42d3-a456-426614174000",
    "backendId": null,
    "compute": {
      "id": "kubernetes",
      "implementation": "kubernetes"
    },
    "configuration": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    },
    "configurationGeneration": 1,
    "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "configurationKind": "agent",
    "createdAt": "2026-10-01T12:00:00.000Z",
    "credentialSources": [
      {
        "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
      }
    ],
    "development": true,
    "gatewayManagedMode": true,
    "harness": {
      "configuration": {
        "modelProvider": {
          "baseUrl": "https://api.openai.com/v1",
          "protocol": "openai-responses",
          "supportsStandaloneWebSearch": false
        }
      },
      "id": "codex",
      "mode": "dedicated",
      "overrides": {},
      "version": "1"
    },
    "harnessAuth": {
      "method": "credential_source",
      "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
    },
    "id": "rev_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "revision": 1
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="configurations"></span>

### Configurations

| Operation | Summary |
| --- | --- |
| [`POST /namespaces/{namespaceId}/configurations`](#post-namespacesnamespaceidconfigurations) | Create a native Namespace-owned Agent Configuration |
| [`DELETE /namespaces/{namespaceId}/configurations/{configurationId}`](#delete-namespacesnamespaceidconfigurationsconfigurationid) | Delete an exact unreferenced Namespace-owned Configuration |
| [`GET /namespaces/{namespaceId}/configurations/{configurationId}`](#get-namespacesnamespaceidconfigurationsconfigurationid) | Get an exact Namespace-owned Configuration |
| [`PATCH /namespaces/{namespaceId}/configurations/{configurationId}`](#patch-namespacesnamespaceidconfigurationsconfigurationid) | Replace values and increment an exact Namespace-owned Configuration generation |

#### `POST /namespaces/{namespaceId}/configurations`

<span id="post-namespacesnamespaceidconfigurations"></span>

Create a native Namespace-owned Agent Configuration

**Operation ID:** `createConfiguration`

**Permissions:** Requires create permission for Configuration resources in the requested Namespace. Requires operate permission on each Credential Source in secretBindings.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `configuration` | `namespace` |
| `operate` | `credential_source` | `request_body` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `kind` | `"agent"` | Yes | — |
| `secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |

Example request
```json
{
  "kind": "agent",
  "values": {
    "agents": {
      "defaults": {
        "model": "codex/research-model",
        "models": {
          "codex/research-model": {
            "agentRuntime": {
              "id": "codex"
            }
          }
        }
      }
    },
    "gateway": {
      "auth": {
        "password": {
          "id": "OPENCLAW_GATEWAY_PASSWORD",
          "provider": "default",
          "source": "env"
        }
      },
      "bind": "lan",
      "controlUi": {
        "enabled": false
      },
      "http": {
        "endpoints": {
          "chatCompletions": {
            "enabled": true
          }
        }
      },
      "mode": "local"
    },
    "models": {
      "providers": {
        "codex": {
          "api": "openai-responses",
          "baseUrl": "http://127.0.0.1:9",
          "models": [
            {
              "id": "research-model",
              "name": "research-model"
            }
          ]
        }
      }
    },
    "plugins": {
      "allow": [
        "codex"
      ],
      "entries": {
        "codex": {
          "config": {
            "appServer": {
              "approvalPolicy": "on-request",
              "authToken": "${APP_SERVER_TOKEN}",
              "mode": "guardian",
              "sandbox": "read-only",
              "transport": "websocket",
              "url": "${APP_SERVER_URL}"
            }
          },
          "enabled": true
        }
      }
    }
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.generation` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data.id` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.kind` | `"agent"` | Yes | — |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `data.values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "generation": 1,
    "id": "cfg_223e4567-e89b-42d3-a456-426614174000",
    "kind": "agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "values": {
      "agents": {
        "defaults": {
          "model": "codex/research-model",
          "models": {
            "codex/research-model": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "research-model",
                "name": "research-model"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/configurations/{configurationId}`

<span id="delete-namespacesnamespaceidconfigurationsconfigurationid"></span>

Delete an exact unreferenced Namespace-owned Configuration

**Operation ID:** `deleteConfiguration`

**Permissions:** Requires delete permission on the requested Configuration.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `configuration` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `configurationId` | path | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cfg_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/configurations/{configurationId}`

<span id="get-namespacesnamespaceidconfigurationsconfigurationid"></span>

Get an exact Namespace-owned Configuration

**Operation ID:** `getConfiguration`

**Permissions:** Requires read permission on the requested Configuration.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `configuration` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `configurationId` | path | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cfg_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.generation` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data.id` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.kind` | `"agent"` | Yes | — |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `data.values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "generation": 1,
    "id": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "kind": "agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "values": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/configurations/{configurationId}`

<span id="patch-namespacesnamespaceidconfigurationsconfigurationid"></span>

Replace values and increment an exact Namespace-owned Configuration generation

**Operation ID:** `updateConfiguration`

**Permissions:** Requires update permission on the requested Configuration. Requires operate permission on each Credential Source in the resulting secretBindings, including bindings retained when the request omits this field.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `configuration` | `requested` |
| `operate` | `credential_source` | `requested` (when bound) |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `configurationId` | path | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cfg_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `expectedGeneration` | `integer` | No | minimum: 1; maximum: 9007199254740991; The generation this update replaces, from the caller's last read. A Configuration at another generation refuses the update with 409 and an `/expectedGeneration` detail, and keeps its content. Omitted, the update replaces whatever generation is current. |
| `secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |

Example request
```json
{
  "expectedGeneration": 1,
  "values": {
    "agents": {
      "defaults": {
        "model": "codex/gpt-5.1-codex",
        "models": {
          "codex/gpt-5.1-codex": {
            "agentRuntime": {
              "id": "codex"
            }
          }
        }
      }
    },
    "gateway": {
      "auth": {
        "password": {
          "id": "OPENCLAW_GATEWAY_PASSWORD",
          "provider": "default",
          "source": "env"
        }
      },
      "bind": "lan",
      "controlUi": {
        "enabled": false
      },
      "http": {
        "endpoints": {
          "chatCompletions": {
            "enabled": true
          }
        }
      },
      "mode": "local"
    },
    "models": {
      "providers": {
        "codex": {
          "api": "openai-responses",
          "baseUrl": "http://127.0.0.1:9",
          "models": [
            {
              "id": "gpt-5.1-codex",
              "name": "gpt-5.1-codex"
            }
          ]
        }
      }
    },
    "plugins": {
      "allow": [
        "codex"
      ],
      "entries": {
        "codex": {
          "config": {
            "appServer": {
              "approvalPolicy": "on-request",
              "authToken": "${APP_SERVER_TOKEN}",
              "mode": "guardian",
              "sandbox": "read-only",
              "transport": "websocket",
              "url": "${APP_SERVER_URL}"
            }
          },
          "enabled": true
        }
      }
    }
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.generation` | `integer` | Yes | minimum: 1; maximum: 9007199254740991 |
| `data.id` | `string` | Yes | pattern: `^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.kind` | `"agent"` | Yes | — |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.secretBindings` | `object<string, object>` | No | max properties: 64; Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials. |
| `data.values` | `object<string, SafeJsonValue>` | Yes | A native OpenClaw configuration document. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "generation": 2,
    "id": "cfg_123e4567-e89b-42d3-a456-426614174000",
    "kind": "agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "values": {
      "agents": {
        "defaults": {
          "model": "codex/gpt-5.1-codex",
          "models": {
            "codex/gpt-5.1-codex": {
              "agentRuntime": {
                "id": "codex"
              }
            }
          }
        }
      },
      "gateway": {
        "auth": {
          "password": {
            "id": "OPENCLAW_GATEWAY_PASSWORD",
            "provider": "default",
            "source": "env"
          }
        },
        "bind": "lan",
        "controlUi": {
          "enabled": false
        },
        "http": {
          "endpoints": {
            "chatCompletions": {
              "enabled": true
            }
          }
        },
        "mode": "local"
      },
      "models": {
        "providers": {
          "codex": {
            "api": "openai-responses",
            "baseUrl": "http://127.0.0.1:9",
            "models": [
              {
                "id": "gpt-5.1-codex",
                "name": "gpt-5.1-codex"
              }
            ]
          }
        }
      },
      "plugins": {
        "allow": [
          "codex"
        ],
        "entries": {
          "codex": {
            "config": {
              "appServer": {
                "approvalPolicy": "on-request",
                "authToken": "${APP_SERVER_TOKEN}",
                "mode": "guardian",
                "sandbox": "read-only",
                "transport": "websocket",
                "url": "${APP_SERVER_URL}"
              }
            },
            "enabled": true
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="credential-sources"></span>

### Credential sources

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/credential-sources`](#get-namespacesnamespaceidcredentialsources) | List readable credential sources without revealing credential values |
| [`POST /namespaces/{namespaceId}/credential-sources`](#post-namespacesnamespaceidcredentialsources) | Register a TokenService credential source |
| [`DELETE /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`](#delete-namespacesnamespaceidcredentialsourcescredentialsourceid) | Remove an unreferenced credential source |
| [`GET /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`](#get-namespacesnamespaceidcredentialsourcescredentialsourceid) | Get one readable credential source and its available status |
| [`PATCH /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`](#patch-namespacesnamespaceidcredentialsourcescredentialsourceid) | Update a Source through its recorded owner |
| [`POST /namespaces/{namespaceId}/credential-sources/{credentialSourceId}/rotate`](#post-namespacesnamespaceidcredentialsourcescredentialsourceidrotate) | Renew an OAuth, Google workload identity or GitHub App installation credential source |

#### `GET /namespaces/{namespaceId}/credential-sources`

<span id="get-namespacesnamespaceidcredentialsources"></span>

List readable credential sources without revealing credential values

**Operation ID:** `listCredentialSources`

**Permissions:** Requires read permission on the requested Namespace. Only CredentialSource resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |
| `read` | `credential_source` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<Credential Source>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "config": {
        "provider_preset": "openai"
      },
      "createdAt": "2026-10-01T12:00:00.000Z",
      "id": "cs_123e4567-e89b-42d3-a456-426614174000",
      "name": "Model credentials",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "ref": {
        "id": "cs_123e4567-e89b-42d3-a456-426614174000",
        "kind": "credential_source",
        "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
      },
      "state": "ready",
      "type": "static"
    },
    {
      "connectionTemplateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
      "consent": {
        "clientId": "example-client",
        "destinations": [
          {
            "host": "api.example.com",
            "path": "/profile",
            "port": 443
          }
        ],
        "grantedScopes": [
          "profile.read"
        ],
        "issuer": "https://accounts.example.com",
        "kind": "connection_template",
        "oauthClientId": "ccr_123e4567-e89b-42d3-a456-426614174000",
        "ownerPrincipalId": "user-docs-admin",
        "requestedScopes": [
          "profile.read"
        ],
        "tokenUrl": "https://accounts.example.com/token",
        "version": 2
      },
      "createdAt": "2026-10-01T12:00:00.000Z",
      "id": "cs_123e4567-e89b-42d3-a456-426614174001",
      "name": "Example account",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "ref": {
        "id": "cs_123e4567-e89b-42d3-a456-426614174001",
        "kind": "credential_source",
        "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
      },
      "state": "ready",
      "type": "oauth2-refresh-token"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/credential-sources`

<span id="post-namespacesnamespaceidcredentialsources"></span>

Register a TokenService credential source

**Operation ID:** `createCredentialSource`

**Permissions:** Requires create permission for CredentialSource resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `credential_source` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

**RegisterTokenServiceSourceBody (required fields: `name`, `type`, `secret`)**

Register a managed static Source. If you supply connectionTemplateId, OCC validates the static Template before TokenService takes custody.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `config` | `object<string, string>` | No | max properties: 32; Non-secret configuration. Use openai or codex-pat for a model credential. For Git-only repository access through OCC TokenService, use github and supply repositories as comma-separated lowercase owner/name:read or owner/name:write entries. |
| `connectionTemplateId` | `string` | No | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `secret` | `string` | Yes | min length: 1; max length: 65536; pattern: `^[^\u0000]*$`; Opaque credential value. |
| `type` | `"static"` | Yes | — |

**RegisterGcpWorkloadIdentitySourceBody (required fields: `name`, `type`, `connectionTemplateId`, `serviceAccountEmail`)**

An Installation administrator selects a workload identity Template and the Google service account OCC impersonates.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `connectionTemplateId` | `string` | Yes | pattern: `^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `serviceAccountEmail` | `string` | Yes | max length: 254; pattern: `^[a-z0-9][-a-z0-9.]*@[a-z0-9][-a-z0-9.]*[.]gserviceaccount[.]com$` |
| `type` | `"gcp-workload-identity"` | Yes | — |

**RegisterGitHubAppTokenServiceSourceBody (required fields: `name`, `type`, `clientId`, `repositoryRefs`)**

Register a GitHub App installation Source. Select a registered App client. OCC verifies the App, installation and permissions for the selected repositories. Agent access requires a separate grant.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `clientId` | `string` | Yes | pattern: `^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; Use the GitHub App Credential Client’s id (ccr_…) returned by OCC. The separate registrationId UUID identifies a registration attempt. |
| `installationId` | `string` | No | pattern: `^[1-9][0-9]{0,15}$`; For Console-managed Git, supply an approved GitHub installation ID. OCC checks the current policy before publishing the Source. |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `repositoryRefs` | `array<string>` | Yes | min items: 1; max items: 16; unique items: true; For Console-managed Git, supply the approved numeric repository IDs. For configured Git, supply registry references. |
| `type` | `"github-app-installation"` | Yes | — |

Example request
```json
{
  "config": {
    "provider_preset": "openai"
  },
  "name": "Model credentials",
  "secret": "replace-with-your-authorized-model-key",
  "type": "static"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `501` | The selected Driver does not support this operation. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Credential Source` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "config": {
      "provider_preset": "openai"
    },
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "cs_123e4567-e89b-42d3-a456-426614174000",
    "name": "Model credentials",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "ref": {
      "id": "cs_123e4567-e89b-42d3-a456-426614174000",
      "kind": "credential_source",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "state": "ready",
    "type": "static"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`

<span id="delete-namespacesnamespaceidcredentialsourcescredentialsourceid"></span>

Remove an unreferenced credential source

**Operation ID:** `deleteCredentialSource`

**Permissions:** Requires delete permission on this CredentialSource unless the caller owns the saved connection.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`

<span id="get-namespacesnamespaceidcredentialsourcescredentialsourceid"></span>

Get one readable credential source and its available status

**Operation ID:** `getCredentialSource`

**Permissions:** Requires read permission on the requested CredentialSource.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Credential Source` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "connectionTemplateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
    "consent": {
      "clientId": "example-client",
      "destinations": [
        {
          "host": "api.example.com",
          "path": "/profile",
          "port": 443
        }
      ],
      "grantedScopes": [
        "profile.read"
      ],
      "issuer": "https://accounts.example.com",
      "kind": "connection_template",
      "oauthClientId": "ccr_123e4567-e89b-42d3-a456-426614174000",
      "ownerPrincipalId": "user-docs-admin",
      "requestedScopes": [
        "profile.read"
      ],
      "tokenUrl": "https://accounts.example.com/token",
      "version": 2
    },
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "cs_123e4567-e89b-42d3-a456-426614174001",
    "name": "Example account",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "ref": {
      "id": "cs_123e4567-e89b-42d3-a456-426614174001",
      "kind": "credential_source",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "state": "ready",
    "type": "oauth2-refresh-token"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`

<span id="patch-namespacesnamespaceidcredentialsourcescredentialsourceid"></span>

Update a Source through its recorded owner

**Operation ID:** `updateCredentialSource`

**Permissions:** Requires update permission on the requested CredentialSource.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `config` | `object<string, string>` | No | max properties: 32; Non-secret configuration. Use openai or codex-pat for a model credential. For Git-only repository access through OCC TokenService, use github and supply repositories as comma-separated lowercase owner/name:read or owner/name:write entries. |
| `secret` | `string` | No | min length: 1; max length: 65536; pattern: `^[^\u0000]*$`; Opaque credential value. |

Example request
```json
{
  "secret": "replace-with-your-rotated-model-key"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Credential Source` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "config": {
      "provider_preset": "openai"
    },
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "cs_123e4567-e89b-42d3-a456-426614174000",
    "name": "Model credentials",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "ref": {
      "id": "cs_123e4567-e89b-42d3-a456-426614174000",
      "kind": "credential_source",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "state": "ready",
    "type": "static"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/credential-sources/{credentialSourceId}/rotate`

<span id="post-namespacesnamespaceidcredentialsourcescredentialsourceidrotate"></span>

Renew an OAuth, Google workload identity or GitHub App installation credential source

**Operation ID:** `rotateCredentialSource`

**Permissions:** Requires update permission on the requested CredentialSource.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `credential_source` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `credentialSourceId` | path | `string` | Yes | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "cs_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `Credential Source` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "connectionTemplateId": "ctp_123e4567-e89b-42d3-a456-426614174000",
    "consent": {
      "clientId": "example-client",
      "destinations": [
        {
          "host": "api.example.com",
          "path": "/profile",
          "port": 443
        }
      ],
      "grantedScopes": [
        "profile.read"
      ],
      "issuer": "https://accounts.example.com",
      "kind": "connection_template",
      "oauthClientId": "ccr_123e4567-e89b-42d3-a456-426614174000",
      "ownerPrincipalId": "user-docs-admin",
      "requestedScopes": [
        "profile.read"
      ],
      "tokenUrl": "https://accounts.example.com/token",
      "version": 2
    },
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "cs_123e4567-e89b-42d3-a456-426614174001",
    "name": "Example account",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "ref": {
      "id": "cs_123e4567-e89b-42d3-a456-426614174001",
      "kind": "credential_source",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    },
    "state": "ready",
    "type": "oauth2-refresh-token"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="iam"></span>

### IAM

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/iam/access-bindings`](#get-namespacesnamespaceidiamaccessbindings) | List Namespace IAM AccessBindings, optionally filtered by resource kind and ID |
| [`POST /namespaces/{namespaceId}/iam/access-bindings`](#post-namespacesnamespaceidiamaccessbindings) | Create an immutable exact-resource Namespace IAM AccessBinding |
| [`DELETE /namespaces/{namespaceId}/iam/access-bindings/{bindingId}`](#delete-namespacesnamespaceidiamaccessbindingsbindingid) | Delete one exact Namespace IAM AccessBinding |
| [`GET /namespaces/{namespaceId}/iam/access-bindings/{bindingId}`](#get-namespacesnamespaceidiamaccessbindingsbindingid) | Get an exact Namespace IAM AccessBinding |
| [`GET /namespaces/{namespaceId}/iam/roles`](#get-namespacesnamespaceidiamroles) | List Namespace IAM Roles, optionally filtered by ID |
| [`POST /namespaces/{namespaceId}/iam/roles`](#post-namespacesnamespaceidiamroles) | Create an immutable Namespace IAM Role |
| [`DELETE /namespaces/{namespaceId}/iam/roles/{roleId}`](#delete-namespacesnamespaceidiamrolesroleid) | Delete an unreferenced exact Namespace IAM Role |
| [`GET /namespaces/{namespaceId}/iam/roles/{roleId}`](#get-namespacesnamespaceidiamrolesroleid) | Get an exact Namespace IAM Role |
| [`GET /namespaces/{namespaceId}/iam/service-principals`](#get-namespacesnamespaceidiamserviceprincipals) | List the Namespace's non-Agent ServicePrincipals |
| [`POST /namespaces/{namespaceId}/iam/service-principals`](#post-namespacesnamespaceidiamserviceprincipals) | Create a Namespace ServicePrincipal with no grants for automation or CLI keys |
| [`GET /namespaces/{namespaceId}/iam/service-principals/{servicePrincipalId}`](#get-namespacesnamespaceidiamserviceprincipalsserviceprincipalid) | Get an exact Namespace ServicePrincipal |

#### `GET /namespaces/{namespaceId}/iam/access-bindings`

<span id="get-namespacesnamespaceidiamaccessbindings"></span>

List Namespace IAM AccessBindings, optionally filtered by resource kind and ID

**Operation ID:** `listIAMAccessBindings`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `resourceKind` | query | `"namespace" or "agent" or "agent_revision" or "configuration" or "credential_source" or "sandbox_policy" or "preset" or "service_account"` | No | — | "credential_source" |
| `resourceId` | query | `string` | No | max length: 200; pattern: `^[^\s\u0000]+$` | "cs_123e4567-e89b-42d3-a456-426614174000" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object or object>` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "id": "binding-agent-source",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "resourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
      "resourceKind": "credential_source",
      "roleId": "role-source-operator",
      "subjectId": "principal-docs-agent",
      "subjectKind": "identity"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/iam/access-bindings`

<span id="post-namespacesnamespaceidiamaccessbindings"></span>

Create an immutable exact-resource Namespace IAM AccessBinding

**Operation ID:** `createIAMAccessBinding`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace. Requires read permission on the request body Agent when the AccessBinding targets that resource kind. Requires read permission on the request body Agent revision when the AccessBinding targets that resource kind. Requires read permission on the request body Configuration when the AccessBinding targets that resource kind. Requires read permission on the request body CredentialSource when the AccessBinding targets that resource kind. Requires read permission on the request body Namespace when the AccessBinding targets that resource kind. Requires read permission on the request body Preset when the AccessBinding targets that resource kind. Requires read permission on the request body ServiceAccount when the AccessBinding targets that resource kind.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |
| `read` | `agent` | `request_body` |
| `read` | `agent_revision` | `request_body` |
| `read` | `configuration` | `request_body` |
| `read` | `credential_source` | `request_body` |
| `read` | `namespace` | `request_body` |
| `read` | `preset` | `request_body` |
| `read` | `service_account` | `request_body` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `resourceId` | `string` | Yes | min length: 1; max length: 200 |
| `resourceKind` | `"namespace" or "agent" or "agent_revision" or "configuration" or "credential_source" or "sandbox_policy" or "preset" or "service_account"` | Yes | — |
| `roleId` | `string` | Yes | min length: 1; max length: 200 |
| `subjectId` | `string` | Yes | min length: 1; max length: 200 |
| `subjectKind` | `"identity"` | Yes | — |

Example request
```json
{
  "resourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
  "resourceKind": "credential_source",
  "roleId": "role-source-operator",
  "subjectId": "principal-docs-agent",
  "subjectKind": "identity"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "binding-agent-source",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "resourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "resourceKind": "credential_source",
    "roleId": "role-source-operator",
    "subjectId": "principal-docs-agent",
    "subjectKind": "identity"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/iam/access-bindings/{bindingId}`

<span id="delete-namespacesnamespaceidiamaccessbindingsbindingid"></span>

Delete one exact Namespace IAM AccessBinding

**Operation ID:** `deleteIAMAccessBinding`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `bindingId` | path | `string` | Yes | min length: 1; max length: 200 | "binding-agent-source" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/iam/access-bindings/{bindingId}`

<span id="get-namespacesnamespaceidiamaccessbindingsbindingid"></span>

Get an exact Namespace IAM AccessBinding

**Operation ID:** `getIAMAccessBinding`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `bindingId` | path | `string` | Yes | min length: 1; max length: 200 | "binding-agent-source" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object or object` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "binding-agent-source",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "resourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "resourceKind": "credential_source",
    "roleId": "role-source-operator",
    "subjectId": "principal-docs-agent",
    "subjectKind": "identity"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/iam/roles`

<span id="get-namespacesnamespaceidiamroles"></span>

List Namespace IAM Roles, optionally filtered by ID

**Operation ID:** `listIAMRoles`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `ids` | query | `string` | No | max length: 4000; pattern: `^[^,\s\u0000]{1,200}(,[^,\s\u0000]{1,200})*$` | "role-source-operator" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].id` | `string` | Yes | min length: 1; max length: 200 |
| `data[].name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].permissions` | `array<object>` | Yes | min items: 1; max items: 64 |
| `data[].permissions[].action` | `"create" or "read" or "update" or "delete" or "deploy" or "operate" or "interact" or "administer" or "read_logs" or "manage_policy" or "read_audit" or "publish_plugins" or "read_audit_content" or "delete_audit"` | Yes | — |
| `data[].permissions[].resourceKind` | `"installation" or "namespace" or "configuration" or "preset" or "service_account" or "agent" or "agent_revision" or "credential_source" or "sandbox_policy"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "id": "role-source-operator",
      "name": "Source operator",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "permissions": [
        {
          "action": "operate",
          "resourceKind": "credential_source"
        }
      ]
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/iam/roles`

<span id="post-namespacesnamespaceidiamroles"></span>

Create an immutable Namespace IAM Role

**Operation ID:** `createIAMRole`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `permissions` | `array<object>` | Yes | min items: 1; max items: 64 |
| `permissions[].action` | `"create" or "read" or "update" or "delete" or "deploy" or "operate" or "interact" or "administer" or "read_logs" or "manage_policy" or "read_audit" or "publish_plugins" or "read_audit_content" or "delete_audit"` | Yes | — |
| `permissions[].resourceKind` | `"namespace" or "agent" or "agent_revision" or "configuration" or "credential_source" or "sandbox_policy" or "preset" or "service_account"` | Yes | — |

Example request
```json
{
  "name": "Source operator",
  "permissions": [
    {
      "action": "operate",
      "resourceKind": "credential_source"
    }
  ]
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.id` | `string` | Yes | min length: 1; max length: 200 |
| `data.name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.permissions` | `array<object>` | Yes | min items: 1; max items: 64 |
| `data.permissions[].action` | `"create" or "read" or "update" or "delete" or "deploy" or "operate" or "interact" or "administer" or "read_logs" or "manage_policy" or "read_audit" or "publish_plugins" or "read_audit_content" or "delete_audit"` | Yes | — |
| `data.permissions[].resourceKind` | `"installation" or "namespace" or "configuration" or "preset" or "service_account" or "agent" or "agent_revision" or "credential_source" or "sandbox_policy"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "role-source-operator",
    "name": "Source operator",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "permissions": [
      {
        "action": "operate",
        "resourceKind": "credential_source"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/iam/roles/{roleId}`

<span id="delete-namespacesnamespaceidiamrolesroleid"></span>

Delete an unreferenced exact Namespace IAM Role

**Operation ID:** `deleteIAMRole`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `roleId` | path | `string` | Yes | min length: 1; max length: 200 | "role-source-operator" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/iam/roles/{roleId}`

<span id="get-namespacesnamespaceidiamrolesroleid"></span>

Get an exact Namespace IAM Role

**Operation ID:** `getIAMRole`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `roleId` | path | `string` | Yes | min length: 1; max length: 200 | "role-source-operator" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.id` | `string` | Yes | min length: 1; max length: 200 |
| `data.name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.permissions` | `array<object>` | Yes | min items: 1; max items: 64 |
| `data.permissions[].action` | `"create" or "read" or "update" or "delete" or "deploy" or "operate" or "interact" or "administer" or "read_logs" or "manage_policy" or "read_audit" or "publish_plugins" or "read_audit_content" or "delete_audit"` | Yes | — |
| `data.permissions[].resourceKind` | `"installation" or "namespace" or "configuration" or "preset" or "service_account" or "agent" or "agent_revision" or "credential_source" or "sandbox_policy"` | Yes | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "role-source-operator",
    "name": "Source operator",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "permissions": [
      {
        "action": "operate",
        "resourceKind": "credential_source"
      }
    ]
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/iam/service-principals`

<span id="get-namespacesnamespaceidiamserviceprincipals"></span>

List the Namespace's non-Agent ServicePrincipals

**Operation ID:** `listIAMServicePrincipals`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].id` | `string` | Yes | min length: 1; max length: 200 |
| `data[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "id": "principal-docs-agent",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/iam/service-principals`

<span id="post-namespacesnamespaceidiamserviceprincipals"></span>

Create a Namespace ServicePrincipal with no grants for automation or CLI keys

**Operation ID:** `createIAMServicePrincipal`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | A non-Agent automation identity fixed to one Namespace. It holds only the grants of AccessBindings that name it. |
| `data.id` | `string` | Yes | min length: 1; max length: 200 |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "principal-docs-agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/iam/service-principals/{servicePrincipalId}`

<span id="get-namespacesnamespaceidiamserviceprincipalsserviceprincipalid"></span>

Get an exact Namespace ServicePrincipal

**Operation ID:** `getIAMServicePrincipal`

**Permissions:** Requires administer permission on the requested Installation. Requires read permission on the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `administer` | `installation` | `requested` |
| `read` | `namespace` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `servicePrincipalId` | path | `string` | Yes | min length: 1; max length: 200 | "principal-docs-agent" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | A non-Agent automation identity fixed to one Namespace. It holds only the grants of AccessBindings that name it. |
| `data.id` | `string` | Yes | min length: 1; max length: 200 |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "principal-docs-agent",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="presets"></span>

### Presets

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/presets`](#get-namespacesnamespaceidpresets) | List readable Preset summaries in one Namespace |
| [`POST /namespaces/{namespaceId}/presets`](#post-namespacesnamespaceidpresets) | Create a reusable Namespace-owned Agent Preset |
| [`DELETE /namespaces/{namespaceId}/presets/{presetId}`](#delete-namespacesnamespaceidpresetspresetid) | Delete a Preset without changing existing Agents |
| [`GET /namespaces/{namespaceId}/presets/{presetId}`](#get-namespacesnamespaceidpresetspresetid) | Read one exact Namespace-owned Preset |
| [`PATCH /namespaces/{namespaceId}/presets/{presetId}`](#patch-namespacesnamespaceidpresetspresetid) | Update a Preset without changing existing Agents |

#### `GET /namespaces/{namespaceId}/presets`

<span id="get-namespacesnamespaceidpresets"></span>

List readable Preset summaries in one Namespace

**Operation ID:** `listPresets`

**Permissions:** Requires read permission on the requested Namespace. Only Preset resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |
| `read` | `preset` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data[].id` | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "createdAt": "2026-10-01T12:00:00.000Z",
      "id": "pre_123e4567-e89b-42d3-a456-426614174000",
      "name": "Documentation assistant",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/presets`

<span id="post-namespacesnamespaceidpresets"></span>

Create a reusable Namespace-owned Agent Preset

**Operation ID:** `createPreset`

**Permissions:** Requires create permission for Preset resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `preset` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `template` | `object` | Yes | Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings. |
| `template.agent` | `object` | No | — |
| `template.agent.backendId` | `SafeJsonValue` | No | — |
| `template.agent.credentialSources` | `SafeJsonValue` | No | — |
| `template.agent.executionMode` | `SafeJsonValue` | No | — |
| `template.agent.harnessAuth` | `SafeJsonValue` | No | — |
| `template.agent.initialWorkspaceFiles` | `object` | No | — |
| `template.agent.initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.name` | `SafeJsonValue` | No | — |
| `template.agent.pluginApprovers` | `SafeJsonValue` | No | — |
| `template.agent.plugins` | `SafeJsonValue` | No | — |
| `template.agent.repositoryAccess` | `SafeJsonValue` | No | — |
| `template.configuration` | `object` | No | — |
| `template.configuration.secretBindings` | `object<string, SafeJsonValue>` | No | Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}. |
| `template.configuration.values` | `object<string, SafeJsonValue>` | No | A native OpenClaw configuration document. |
| `template.variables` | `object<string, object>` | No | — |

Example request
```json
{
  "name": "Documentation assistant",
  "template": {
    "agent": {
      "executionMode": "dedicated"
    },
    "configuration": {
      "values": {
        "agents": {
          "defaults": {
            "model": "codex/gpt-5.1-codex",
            "models": {
              "codex/gpt-5.1-codex": {
                "agentRuntime": {
                  "id": "codex"
                }
              }
            }
          }
        },
        "gateway": {
          "auth": {
            "password": {
              "id": "OPENCLAW_GATEWAY_PASSWORD",
              "provider": "default",
              "source": "env"
            }
          },
          "bind": "lan",
          "controlUi": {
            "enabled": false
          },
          "http": {
            "endpoints": {
              "chatCompletions": {
                "enabled": true
              }
            }
          },
          "mode": "local"
        },
        "models": {
          "providers": {
            "codex": {
              "api": "openai-responses",
              "baseUrl": "http://127.0.0.1:9",
              "models": [
                {
                  "id": "gpt-5.1-codex",
                  "name": "gpt-5.1-codex"
                }
              ]
            }
          }
        },
        "plugins": {
          "allow": [
            "codex"
          ],
          "entries": {
            "codex": {
              "config": {
                "appServer": {
                  "approvalPolicy": "on-request",
                  "authToken": "${APP_SERVER_TOKEN}",
                  "mode": "guardian",
                  "sandbox": "read-only",
                  "transport": "websocket",
                  "url": "${APP_SERVER_URL}"
                }
              },
              "enabled": true
            }
          }
        }
      }
    }
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.id` | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.template` | `object` | Yes | Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings. |
| `data.template.agent` | `object` | No | — |
| `data.template.agent.backendId` | `SafeJsonValue` | No | — |
| `data.template.agent.credentialSources` | `SafeJsonValue` | No | — |
| `data.template.agent.executionMode` | `SafeJsonValue` | No | — |
| `data.template.agent.harnessAuth` | `SafeJsonValue` | No | — |
| `data.template.agent.initialWorkspaceFiles` | `object` | No | — |
| `data.template.agent.initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.name` | `SafeJsonValue` | No | — |
| `data.template.agent.pluginApprovers` | `SafeJsonValue` | No | — |
| `data.template.agent.plugins` | `SafeJsonValue` | No | — |
| `data.template.agent.repositoryAccess` | `SafeJsonValue` | No | — |
| `data.template.configuration` | `object` | No | — |
| `data.template.configuration.secretBindings` | `object<string, SafeJsonValue>` | No | Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}. |
| `data.template.configuration.values` | `object<string, SafeJsonValue>` | No | A native OpenClaw configuration document. |
| `data.template.variables` | `object<string, object>` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "pre_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "template": {
      "agent": {
        "executionMode": "dedicated"
      },
      "configuration": {
        "values": {
          "agents": {
            "defaults": {
              "model": "codex/gpt-5.1-codex",
              "models": {
                "codex/gpt-5.1-codex": {
                  "agentRuntime": {
                    "id": "codex"
                  }
                }
              }
            }
          },
          "gateway": {
            "auth": {
              "password": {
                "id": "OPENCLAW_GATEWAY_PASSWORD",
                "provider": "default",
                "source": "env"
              }
            },
            "bind": "lan",
            "controlUi": {
              "enabled": false
            },
            "http": {
              "endpoints": {
                "chatCompletions": {
                  "enabled": true
                }
              }
            },
            "mode": "local"
          },
          "models": {
            "providers": {
              "codex": {
                "api": "openai-responses",
                "baseUrl": "http://127.0.0.1:9",
                "models": [
                  {
                    "id": "gpt-5.1-codex",
                    "name": "gpt-5.1-codex"
                  }
                ]
              }
            }
          },
          "plugins": {
            "allow": [
              "codex"
            ],
            "entries": {
              "codex": {
                "config": {
                  "appServer": {
                    "approvalPolicy": "on-request",
                    "authToken": "${APP_SERVER_TOKEN}",
                    "mode": "guardian",
                    "sandbox": "read-only",
                    "transport": "websocket",
                    "url": "${APP_SERVER_URL}"
                  }
                },
                "enabled": true
              }
            }
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/presets/{presetId}`

<span id="delete-namespacesnamespaceidpresetspresetid"></span>

Delete a Preset without changing existing Agents

**Operation ID:** `deletePreset`

**Permissions:** Requires delete permission on the requested Preset.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `preset` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `presetId` | path | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "pre_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

#### `GET /namespaces/{namespaceId}/presets/{presetId}`

<span id="get-namespacesnamespaceidpresetspresetid"></span>

Read one exact Namespace-owned Preset

**Operation ID:** `getPreset`

**Permissions:** Requires read permission on the requested Preset.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `preset` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `presetId` | path | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "pre_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.id` | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.template` | `object` | Yes | Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings. |
| `data.template.agent` | `object` | No | — |
| `data.template.agent.backendId` | `SafeJsonValue` | No | — |
| `data.template.agent.credentialSources` | `SafeJsonValue` | No | — |
| `data.template.agent.executionMode` | `SafeJsonValue` | No | — |
| `data.template.agent.harnessAuth` | `SafeJsonValue` | No | — |
| `data.template.agent.initialWorkspaceFiles` | `object` | No | — |
| `data.template.agent.initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.name` | `SafeJsonValue` | No | — |
| `data.template.agent.pluginApprovers` | `SafeJsonValue` | No | — |
| `data.template.agent.plugins` | `SafeJsonValue` | No | — |
| `data.template.agent.repositoryAccess` | `SafeJsonValue` | No | — |
| `data.template.configuration` | `object` | No | — |
| `data.template.configuration.secretBindings` | `object<string, SafeJsonValue>` | No | Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}. |
| `data.template.configuration.values` | `object<string, SafeJsonValue>` | No | A native OpenClaw configuration document. |
| `data.template.variables` | `object<string, object>` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "pre_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "template": {
      "agent": {
        "executionMode": "dedicated"
      },
      "configuration": {
        "values": {
          "agents": {
            "defaults": {
              "model": "codex/gpt-5.1-codex",
              "models": {
                "codex/gpt-5.1-codex": {
                  "agentRuntime": {
                    "id": "codex"
                  }
                }
              }
            }
          },
          "gateway": {
            "auth": {
              "password": {
                "id": "OPENCLAW_GATEWAY_PASSWORD",
                "provider": "default",
                "source": "env"
              }
            },
            "bind": "lan",
            "controlUi": {
              "enabled": false
            },
            "http": {
              "endpoints": {
                "chatCompletions": {
                  "enabled": true
                }
              }
            },
            "mode": "local"
          },
          "models": {
            "providers": {
              "codex": {
                "api": "openai-responses",
                "baseUrl": "http://127.0.0.1:9",
                "models": [
                  {
                    "id": "gpt-5.1-codex",
                    "name": "gpt-5.1-codex"
                  }
                ]
              }
            }
          },
          "plugins": {
            "allow": [
              "codex"
            ],
            "entries": {
              "codex": {
                "config": {
                  "appServer": {
                    "approvalPolicy": "on-request",
                    "authToken": "${APP_SERVER_TOKEN}",
                    "mode": "guardian",
                    "sandbox": "read-only",
                    "transport": "websocket",
                    "url": "${APP_SERVER_URL}"
                  }
                },
                "enabled": true
              }
            }
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `PATCH /namespaces/{namespaceId}/presets/{presetId}`

<span id="patch-namespacesnamespaceidpresetspresetid"></span>

Update a Preset without changing existing Agents

**Operation ID:** `updatePreset`

**Permissions:** Requires update permission on the requested Preset.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `preset` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `presetId` | path | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "pre_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `template` | `object` | No | Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings. |
| `template.agent` | `object` | No | — |
| `template.agent.backendId` | `SafeJsonValue` | No | — |
| `template.agent.credentialSources` | `SafeJsonValue` | No | — |
| `template.agent.executionMode` | `SafeJsonValue` | No | — |
| `template.agent.harnessAuth` | `SafeJsonValue` | No | — |
| `template.agent.initialWorkspaceFiles` | `object` | No | — |
| `template.agent.initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `template.agent.name` | `SafeJsonValue` | No | — |
| `template.agent.pluginApprovers` | `SafeJsonValue` | No | — |
| `template.agent.plugins` | `SafeJsonValue` | No | — |
| `template.agent.repositoryAccess` | `SafeJsonValue` | No | — |
| `template.configuration` | `object` | No | — |
| `template.configuration.secretBindings` | `object<string, SafeJsonValue>` | No | Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}. |
| `template.configuration.values` | `object<string, SafeJsonValue>` | No | A native OpenClaw configuration document. |
| `template.variables` | `object<string, object>` | No | — |

Example request
```json
{
  "name": "Updated documentation assistant",
  "template": {
    "agent": {
      "executionMode": "dedicated"
    },
    "configuration": {
      "values": {
        "agents": {
          "defaults": {
            "model": "codex/gpt-5.1-codex",
            "models": {
              "codex/gpt-5.1-codex": {
                "agentRuntime": {
                  "id": "codex"
                }
              }
            }
          }
        },
        "gateway": {
          "auth": {
            "password": {
              "id": "OPENCLAW_GATEWAY_PASSWORD",
              "provider": "default",
              "source": "env"
            }
          },
          "bind": "lan",
          "controlUi": {
            "enabled": false
          },
          "http": {
            "endpoints": {
              "chatCompletions": {
                "enabled": true
              }
            }
          },
          "mode": "local"
        },
        "models": {
          "providers": {
            "codex": {
              "api": "openai-responses",
              "baseUrl": "http://127.0.0.1:9",
              "models": [
                {
                  "id": "gpt-5.1-codex",
                  "name": "gpt-5.1-codex"
                }
              ]
            }
          }
        },
        "plugins": {
          "allow": [
            "codex"
          ],
          "entries": {
            "codex": {
              "config": {
                "appServer": {
                  "approvalPolicy": "on-request",
                  "authToken": "${APP_SERVER_TOKEN}",
                  "mode": "guardian",
                  "sandbox": "read-only",
                  "transport": "websocket",
                  "url": "${APP_SERVER_URL}"
                }
              },
              "enabled": true
            }
          }
        }
      }
    }
  }
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.createdAt` | `string (date-time)` | Yes | pattern: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$` |
| `data.id` | `string` | Yes | pattern: `^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.template` | `object` | Yes | Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings. |
| `data.template.agent` | `object` | No | — |
| `data.template.agent.backendId` | `SafeJsonValue` | No | — |
| `data.template.agent.credentialSources` | `SafeJsonValue` | No | — |
| `data.template.agent.executionMode` | `SafeJsonValue` | No | — |
| `data.template.agent.harnessAuth` | `SafeJsonValue` | No | — |
| `data.template.agent.initialWorkspaceFiles` | `object` | No | — |
| `data.template.agent.initialWorkspaceFiles.AGENTS.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.IDENTITY.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.SOUL.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.initialWorkspaceFiles.USER.md` | `string` | No | max length: 16384; pattern: `^[^\u0000]*$` |
| `data.template.agent.name` | `SafeJsonValue` | No | — |
| `data.template.agent.pluginApprovers` | `SafeJsonValue` | No | — |
| `data.template.agent.plugins` | `SafeJsonValue` | No | — |
| `data.template.agent.repositoryAccess` | `SafeJsonValue` | No | — |
| `data.template.configuration` | `object` | No | — |
| `data.template.configuration.secretBindings` | `object<string, SafeJsonValue>` | No | Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}. |
| `data.template.configuration.values` | `object<string, SafeJsonValue>` | No | A native OpenClaw configuration document. |
| `data.template.variables` | `object<string, object>` | No | — |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "createdAt": "2026-10-01T12:00:00.000Z",
    "id": "pre_123e4567-e89b-42d3-a456-426614174000",
    "name": "Documentation assistant",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "template": {
      "agent": {
        "executionMode": "dedicated"
      },
      "configuration": {
        "values": {
          "agents": {
            "defaults": {
              "model": "codex/gpt-5.1-codex",
              "models": {
                "codex/gpt-5.1-codex": {
                  "agentRuntime": {
                    "id": "codex"
                  }
                }
              }
            }
          },
          "gateway": {
            "auth": {
              "password": {
                "id": "OPENCLAW_GATEWAY_PASSWORD",
                "provider": "default",
                "source": "env"
              }
            },
            "bind": "lan",
            "controlUi": {
              "enabled": false
            },
            "http": {
              "endpoints": {
                "chatCompletions": {
                  "enabled": true
                }
              }
            },
            "mode": "local"
          },
          "models": {
            "providers": {
              "codex": {
                "api": "openai-responses",
                "baseUrl": "http://127.0.0.1:9",
                "models": [
                  {
                    "id": "gpt-5.1-codex",
                    "name": "gpt-5.1-codex"
                  }
                ]
              }
            }
          },
          "plugins": {
            "allow": [
              "codex"
            ],
            "entries": {
              "codex": {
                "config": {
                  "appServer": {
                    "approvalPolicy": "on-request",
                    "authToken": "${APP_SERVER_TOKEN}",
                    "mode": "guardian",
                    "sandbox": "read-only",
                    "transport": "websocket",
                    "url": "${APP_SERVER_URL}"
                  }
                },
                "enabled": true
              }
            }
          }
        }
      }
    }
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

<span id="service-accounts"></span>

### Service accounts

| Operation | Summary |
| --- | --- |
| [`GET /namespaces/{namespaceId}/service-accounts`](#get-namespacesnamespaceidserviceaccounts) | List authorized Namespace-owned ServiceAccounts in one exact Namespace |
| [`POST /namespaces/{namespaceId}/service-accounts`](#post-namespacesnamespaceidserviceaccounts) | Create a native Namespace-owned ServiceAccount |
| [`DELETE /namespaces/{namespaceId}/service-accounts/{serviceAccountId}`](#delete-namespacesnamespaceidserviceaccountsserviceaccountid) | Delete an exact unreferenced Namespace-owned ServiceAccount |
| [`GET /namespaces/{namespaceId}/service-accounts/{serviceAccountId}`](#get-namespacesnamespaceidserviceaccountsserviceaccountid) | Get an exact Namespace-owned ServiceAccount |
| [`POST /namespaces/{namespaceId}/service-accounts/{serviceAccountId}/credentials`](#post-namespacesnamespaceidserviceaccountsserviceaccountidcredentials) | Issue a managed credential for an exact Namespace-owned ServiceAccount |

#### `GET /namespaces/{namespaceId}/service-accounts`

<span id="get-namespacesnamespaceidserviceaccounts"></span>

List authorized Namespace-owned ServiceAccounts in one exact Namespace

**Operation ID:** `listServiceAccounts`

**Permissions:** Requires read permission on the requested Namespace. Only ServiceAccount resources with individual read permission are returned.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `namespace` | `requested` |
| `read` | `service_account` | `each_returned` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `array<object>` | Yes | — |
| `data[].credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].id` | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data[].name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data[].namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

No readable resources
```json
{
  "data": [],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Example response
```json
{
  "data": [
    {
      "id": "sa_123e4567-e89b-42d3-a456-426614174000",
      "name": "Model service account",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
    }
  ],
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/service-accounts`

<span id="post-namespacesnamespaceidserviceaccounts"></span>

Create a native Namespace-owned ServiceAccount

**Operation ID:** `createServiceAccount`

**Permissions:** Requires create permission for ServiceAccount resources in the requested Namespace.

| Action | Resource | Scope |
| --- | --- | --- |
| `create` | `service_account` | `namespace` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |

Example request
```json
{
  "name": "Model service account"
}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.id` | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "sa_123e4567-e89b-42d3-a456-426614174000",
    "name": "Model service account",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `DELETE /namespaces/{namespaceId}/service-accounts/{serviceAccountId}`

<span id="delete-namespacesnamespaceidserviceaccountsserviceaccountid"></span>

Delete an exact unreferenced Namespace-owned ServiceAccount

**Operation ID:** `deleteServiceAccount`

**Permissions:** Requires delete permission on the requested ServiceAccount.

| Action | Resource | Scope |
| --- | --- | --- |
| `delete` | `service_account` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `force` | query | `"true" or "false"` | No | — | "false" |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `serviceAccountId` | path | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sa_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | A forced deletion removed the account but could not revoke its issued access token. |
| `204` | No Content |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.backendId` | `string` | No | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.id` | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.revocation` | `"skipped"` | Yes | The account's issued access token was not revoked: no ChatGPT Backend can revoke it. Revoke it at the provider; the audit event names its Backend and credential ID. |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "sa_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "revocation": "skipped"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `GET /namespaces/{namespaceId}/service-accounts/{serviceAccountId}`

<span id="get-namespacesnamespaceidserviceaccountsserviceaccountid"></span>

Get an exact Namespace-owned ServiceAccount

**Operation ID:** `getServiceAccount`

**Permissions:** Requires read permission on the requested ServiceAccount.

| Action | Resource | Scope |
| --- | --- | --- |
| `read` | `service_account` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `serviceAccountId` | path | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sa_123e4567-e89b-42d3-a456-426614174000" |

##### Responses

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`200` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.id` | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "id": "sa_123e4567-e89b-42d3-a456-426614174000",
    "name": "Model service account",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

#### `POST /namespaces/{namespaceId}/service-accounts/{serviceAccountId}/credentials`

<span id="post-namespacesnamespaceidserviceaccountsserviceaccountidcredentials"></span>

Issue a managed credential for an exact Namespace-owned ServiceAccount

**Operation ID:** `createServiceAccountCredential`

**Permissions:** Requires update permission on the requested ServiceAccount.

| Action | Resource | Scope |
| --- | --- | --- |
| `update` | `service_account` | `requested` |

##### Parameters

| Name | In | Type | Required | Constraints | Example |
| --- | --- | --- | --- | --- | --- |
| `namespaceId` | path | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "ns_123e4567-e89b-42d3-a456-426614174000" |
| `serviceAccountId` | path | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | "sa_123e4567-e89b-42d3-a456-426614174000" |

##### Request body

**Required:** Yes

**Content type:** `application/json`

Schema: `object`.

Example request
```json
{}
```

##### Responses

| Status | Meaning |
| --- | --- |
| `201` | Created |
| `400` | The request does not match the operation contract. |
| `401` | The caller did not provide valid credentials. |
| `403` | The caller is not allowed to perform this operation. |
| `404` | The requested platform resource was not found. |
| `409` | The requested operation conflicts with the current resource state. |
| `413` | The request body exceeds the permitted size. |
| `415` | The request content type is not supported. |
| `500` | The platform request could not be completed. |
| `503` | A required dependency is unavailable. |

**`201` response body:** `application/json`

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `data` | `object` | Yes | — |
| `data.credentialSourceId` | `string` | No | pattern: `^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.id` | `string` | Yes | pattern: `^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `data.name` | `string` | Yes | min length: 1; max length: 200; pattern: `^(?!\s)(?!.*\s$)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$` |
| `data.namespaceId` | `string` | Yes | pattern: `^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |
| `meta` | `object` | Yes | — |
| `meta.requestId` | `string` | Yes | pattern: `^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` |

Example response
```json
{
  "data": {
    "credentialSourceId": "cs_123e4567-e89b-42d3-a456-426614174000",
    "id": "sa_123e4567-e89b-42d3-a456-426614174000",
    "name": "Model service account",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000"
  },
  "meta": {
    "requestId": "req_123e4567-e89b-42d3-a456-426614174000"
  }
}
```

## Shared schemas

Reusable schema names are referenced by operation request and response tables.

| Schema | Type |
| --- | --- |
| `PushAgentCredentialsBody` | `object` |
| `PushAgentCredentialsResponse` | `object` |
| `RegisterGcpWorkloadIdentitySourceBody` | `object` |
| `RegisterGitHubAppTokenServiceSourceBody` | `object` |
| `RegisterTokenServiceSourceBody` | `object` |
| `ScimAdministrationError` | `object` |
| `ScimConfigurationStatus` | `object` |
| `UpdateTokenServiceSourceBody` | `object` |
| `SafeJsonValue` | `string or boolean or number or null or array<SafeJsonValue> or object<string, SafeJsonValue>` |
| `PluginDriverIdentity` | `object` |
| `AgentRuntimeLogsResponse` | `object` |
| `AgentRuntimeCredentialResponse` | `object` |
| `CredentialSourceResponse` | `object` |
| `OAuth connection template version` | `object` |
| `JWT Bearer template version` | `object` |
| `Connection template` | `object` |
| `Template version (static key or Google workload identity)` | `object` |
| `Model offered by this provider` | `object` |
| `Model Provider` | `object` |
| `PluginApprovers` | `array<object>` |
| `AuditCleanupBatchHealth` | `object` |
| `AuditWriterThreshold` | `object` |
| `PluginToolPolicy` | `object` |
| `PluginToolDefaults` | `object` |
| `PluginDesiredSelection` | `object` |
| `PluginDesiredState` | `object<string, PluginDesiredSelection>` |
| `ErrorResponse` | `object` |
| `AgentDeploymentDiagnosticsResponse` | `object` |
| `AgentRuntimeResponse` | `object` |
