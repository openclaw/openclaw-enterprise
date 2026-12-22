import { STATUS_CODES } from "node:http";

import {
  AgentParams,
  EmptyQuery,
  ErrorDetail as ErrorDetailSchema,
  ScimConfigurationMutationResultSchema,
  ScimConfigurationMutationSchema,
  ScimConfigurationStatusSchema,
  ScimTokenResultSchema,
} from "@openclaw-enterprise/contracts";
import { OIDC_PROVIDER_KEY_PATTERN, SERVICE_KEY_NAME_MAX_LENGTH } from "../auth/index.ts";
import type { RequestOperation } from "./types.ts";

export interface AuthOperation extends RequestOperation {
  readonly path: string;
  readonly summary: string;
}

export function installationAuthOperation(
  operation: Omit<AuthOperation, "iamAction" | "resourceKind" | "authorizationTarget">,
): AuthOperation {
  return {
    ...operation,
    iamAction: "administer",
    resourceKind: "installation",
    authorizationTarget: "installation",
  };
}

function installationAdminMetadata(
  operation: AuthOperation,
  description: string,
  credentials: "session" | "session_or_service_key" = "session",
) {
  return {
    operationId: operation.operationId,
    summary: operation.summary,
    description,
    tags: ["Authentication"],
    security:
      credentials === "session_or_service_key"
        ? [{ sessionCookie: [] }, { serviceApiKey: [] }]
        : [{ sessionCookie: [] }],
    "x-openclaw-permissions": [
      { action: "administer", resourceKind: "installation", scope: "requested" },
    ],
  };
}

function closedObject<Properties extends Record<string, unknown>>(
  required: readonly (keyof Properties & string)[],
  properties: Properties,
) {
  return { type: "object", additionalProperties: false, required, properties };
}

function boundedIdentifier() {
  return { type: "string", minLength: 1, maxLength: 200 };
}

function accountVersion() {
  return { type: "integer", minimum: 1 };
}

function expectedVersion() {
  return { ...accountVersion(), maximum: 2147483647 };
}

export function createAuthRouteSchemas() {
  const meta = closedObject(["requestId"], { requestId: { type: "string" } });
  const envelope = (data: Record<string, unknown>) =>
    closedObject(["data", "meta"], { data, meta });
  const error = closedObject(["error", "meta"], {
    error: closedObject(["code", "message"], {
      code: { type: "string" },
      message: { type: "string" },
      // Schema 400s point at the rejected field; without this the serializer drops it.
      details: { type: "array", maxItems: 32, items: ErrorDetailSchema },
    }),
    meta,
  });
  const responses = (success: Record<string, unknown>, status = 200) => ({
    [status]: { description: status === 201 ? "Created" : "OK", ...envelope(success) },
    401: { description: "Unauthorized", ...error },
    503: { description: "Service Unavailable", ...error },
  });
  const resourceErrors = () => ({
    400: { description: "Bad Request", ...error },
    403: { description: "Forbidden", ...error },
    404: { description: "Not Found", ...error },
    409: { description: "Conflict", ...error },
  });
  // Every route that reads a body answers an oversized one 413 and a non-JSON one 415.
  const bodyErrors = {
    413: { description: "Payload Too Large", ...error },
    415: { description: "Unsupported Media Type", ...error },
  };
  const passwordBody = closedObject(["email", "password"], {
    email: { type: "string", minLength: 3, maxLength: 320 },
    password: { type: "string", minLength: 12, maxLength: 128 },
  });
  const accountBody = closedObject(passwordBody.required, {
    ...passwordBody.properties,
    name: { type: "string", minLength: 1, maxLength: 200 },
    roleId: boundedIdentifier(),
  });
  const account = {
    type: "object",
    additionalProperties: true,
    required: ["id", "email", "name", "principalId"],
    properties: {
      id: { type: "string" },
      email: { type: "string", format: "email" },
      name: { type: "string" },
      principalId: { type: "string" },
    },
  };

  const accountParams = closedObject(["userId"], { userId: boundedIdentifier() });
  const namedOidcAccountParams = closedObject(["userId", "providerKey"], {
    userId: boundedIdentifier(),
    providerKey: { type: "string", pattern: OIDC_PROVIDER_KEY_PATTERN.source },
  });
  const methodParams = closedObject(["userId", "methodId"], {
    userId: boundedIdentifier(),
    methodId: boundedIdentifier(),
  });
  const recoveryResponse = closedObject(["userId", "principalId", "methodId"], {
    userId: { type: "string" },
    principalId: { type: "string" },
    methodId: { type: "string" },
  });

  function serviceKey(operation: AuthOperation, namespaceIdPattern: string) {
    const creating = operation.method === "POST";
    const key = closedObject(["id", "servicePrincipalId", "name", "expiresAt"], {
      id: { type: "string" },
      servicePrincipalId: { type: "string" },
      namespaceId: { type: "string" },
      name: { type: "string" },
      expiresAt: { type: "string", format: "date-time" },
    });
    const target = {
      servicePrincipalId: boundedIdentifier(),
      namespaceId: { type: "string", pattern: namespaceIdPattern },
    };
    if (operation.method === "GET") {
      return {
        ...installationAdminMetadata(
          operation,
          "Requires a session or Installation-scoped service key with administer on the Installation. With no query, reports whether the selected IAM Driver supports service key management. To list stored key metadata, name an existing non-Agent ServicePrincipal and its exact Namespace, if scoped. The caller must hold every IAM grant of that ServicePrincipal. Each page returns up to 50 records with no credential values. Pass nextCursor as cursor with the same ServicePrincipal and Namespace to continue.",
          "session_or_service_key",
        ),
        querystring: closedObject([], {
          ...target,
          cursor: boundedIdentifier(),
        }),
        response: {
          ...responses(
            closedObject(["available", "keys"], {
              available: { type: "boolean" },
              keys: { type: "array", items: key },
              nextCursor: boundedIdentifier(),
            }),
          ),
          ...resourceErrors(),
        },
      };
    }
    const issuedKey = closedObject([...key.required, "key"], {
      ...key.properties,
      key: { type: "string" },
    });
    return {
      ...installationAdminMetadata(
        operation,
        creating
          ? "Requires a session or Installation-scoped service key with administer on the Installation. Issues a Better Auth key for an existing non-Agent ServicePrincipal in its exact scope when the caller already holds every IAM grant of that ServicePrincipal at the same or a broader scope; creates no identity or IAM grant. The plaintext key is returned only here."
          : "Requires a session or Installation-scoped service key with administer on the Installation, plus every IAM grant of the key's ServicePrincipal, as for issuance. Deletes the stored Better Auth key; subsequent requests cannot authenticate with it.",
        "session_or_service_key",
      ),
      ...(creating
        ? {
            body: closedObject(["servicePrincipalId", "name"], {
              ...target,
              name: {
                type: "string",
                minLength: 1,
                maxLength: SERVICE_KEY_NAME_MAX_LENGTH,
                pattern: "\\S",
              },
              expiresIn: {
                type: "integer",
                minimum: 86400,
                maximum: 31536000,
                description: "Lifetime in seconds; defaults to 30 days.",
              },
            }),
          }
        : {
            params: closedObject(["keyId"], { keyId: boundedIdentifier() }),
          }),
      response: {
        ...responses(
          creating
            ? issuedKey
            : closedObject(["id", "revoked"], {
                id: { type: "string" },
                revoked: { type: "boolean", const: true },
              }),
          creating ? 201 : 200,
        ),
        ...resourceErrors(),
        ...(creating ? bodyErrors : {}),
      },
    };
  }

  const scimSchemas = [
    { $id: "ScimAdministrationError", ...error },
    { $id: "ScimConfigurationStatus", ...ScimConfigurationStatusSchema },
  ];
  const scimStatus = { $ref: "ScimConfigurationStatus#" };
  function scimResponses(data: Record<string, unknown>, ...extraErrors: number[]) {
    return {
      200: { description: "OK", ...envelope(data) },
      ...Object.fromEntries(
        [400, 401, 403, 409, 503, ...extraErrors].map((code) => [
          code,
          { description: STATUS_CODES[code], $ref: "ScimAdministrationError#" },
        ]),
      ),
    };
  }
  function readScim(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires the native IAM administer permission on the Installation. A human session requires the configured Origin or a same-origin browser fetch to the configured Console host. Also accepts an Installation-scoped key for a non-Agent ServicePrincipal. Returns status and the nonsecret OIDC reference. Never returns a bearer or digest.",
        "session_or_service_key",
      ),
      response: scimResponses(scimStatus),
    };
  }

  function changeScim(operation: AuthOperation, returnsToken: boolean) {
    const result = returnsToken ? ScimTokenResultSchema : ScimConfigurationMutationResultSchema;
    return {
      ...installationAdminMetadata(
        operation,
        "Requires native IAM administer on this Installation and the current expectedVersion. Use a human session with a trusted Origin or an Installation-scoped key for a non-Agent ServicePrincipal. Enabling SCIM or Groups and issuing or rotating a token require a compatible source, OIDC provider and recovery account. Configuration and audit commit together. A new bearer is returned once. If the response is lost, inspect status before retrying.",
        "session_or_service_key",
      ),
      body: ScimConfigurationMutationSchema,
      response: scimResponses(
        { ...result, properties: { ...result.properties, status: scimStatus } },
        413,
        415,
      ),
    };
  }

  function readAgentAccountNames(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires a current human Installation administrator, the trusted Console origin, and read access to the exact Namespace and Agent. Returns only stored display names keyed by Principal ID for human accounts with direct bindings to that Agent. Names are available with guarded human authentication; missing names are omitted.",
      ),
      "x-openclaw-permissions": [
        { action: "administer", resourceKind: "installation", scope: "requested" },
        { action: "read", resourceKind: "namespace", scope: "requested" },
        { action: "read", resourceKind: "agent", scope: "requested" },
      ],
      params: AgentParams,
      querystring: EmptyQuery,
      response: {
        ...responses({
          type: "array",
          items: closedObject(["principalId", "displayName"], {
            principalId: { type: "string" },
            displayName: { type: "string" },
          }),
        }),
        ...resourceErrors(),
      },
    };
  }

  function readAccount(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires a current human Native IAM Installation administrator and either the configured Origin or a same-origin browser fetch to the configured Console host. Returns guarded present state.",
      ),
      params: accountParams,
      response: {
        ...responses(
          closedObject(["userId", "principalId", "version", "disabled", "methods"], {
            userId: { type: "string" },
            principalId: { type: "string" },
            version: accountVersion(),
            disabled: { type: "boolean" },
            methods: {
              type: "array",
              items: closedObject(["methodId", "providerId", "subject"], {
                methodId: { type: "string" },
                providerId: { type: "string" },
                subject: { type: "string" },
              }),
            },
          }),
        ),
        ...resourceErrors(),
      },
    };
  }

  function changeAccount(
    operation: AuthOperation,
    operationName: "google" | "oidc" | "oidc-named" | "disable" | "enable" | "revoke" | "detach",
  ) {
    const version = { expectedVersion: expectedVersion() };
    const identity = { ...version, subject: { type: "string", pattern: "^[\\x21-\\x7E]{1,255}$" } };
    const attachesIdentity = operationName === "google" || operationName === "oidc";
    const body = attachesIdentity
      ? closedObject(["subject", "expectedVersion"], identity)
      : closedObject(["expectedVersion"], version);
    const namedAttachment = closedObject(
      ["subject", "expectedVersion", "expectedIssuer", "expectedClientId"],
      {
        ...identity,
        expectedIssuer: {
          type: "string",
          minLength: 1,
          description: "Exact issuer for this subject. A provider mismatch returns 409.",
        },
        expectedClientId: {
          type: "string",
          minLength: 1,
          description: "Exact client ID for this subject. Never send the client secret.",
        },
      },
    );
    const description =
      "Requires a current human Native IAM Installation administrator who holds every grant of the target account's Principal, trusted Origin and expectedVersion from a guarded account read. Commits state and audit together. An unknown outcome must be inspected without automatic retry; present state does not attribute the earlier request.";
    return {
      ...installationAdminMetadata(
        operation,
        operationName === "oidc"
          ? `${description} In named mode this request returns 409 after authorization. ` +
              "Use `attachNamedOidcIdentity` with the expected issuer and client ID, even when the browser callback is unchanged."
          : description,
      ),
      params:
        operationName === "detach"
          ? methodParams
          : operationName === "oidc-named"
            ? namedOidcAccountParams
            : accountParams,
      body: operationName === "oidc-named" ? namedAttachment : body,
      response: {
        ...responses(closedObject(["userId"], { userId: { type: "string" } })),
        ...resourceErrors(),
        ...bodyErrors,
      },
    };
  }

  function readRecovery(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires a current human Native IAM Installation administrator and either the configured Origin or a same-origin browser fetch to the configured Console host. Returns the present designation.",
      ),
      response: {
        ...responses(recoveryResponse),
        403: { description: "Forbidden", ...error },
        404: { description: "Not Found", ...error },
        409: { description: "Conflict", ...error },
      },
    };
  }

  function replaceRecovery(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires a current human Native IAM Installation administrator and trusted Origin who holds every IAM grant of the current holder's Principal (else 403). The target must be an enrolled, enabled account with one password whose Principal administers the Installation. expectedCurrentUserId comes from the recovery read and expectedVersion from the target's account read. Commits state and audit together; an unknown outcome must be inspected without automatic retry.",
      ),
      body: closedObject(["userId", "expectedCurrentUserId", "expectedVersion"], {
        userId: boundedIdentifier(),
        expectedCurrentUserId: boundedIdentifier(),
        expectedVersion: expectedVersion(),
      }),
      response: {
        ...responses({
          ...recoveryResponse,
          required: [...recoveryResponse.required, "changed"],
          properties: { ...recoveryResponse.properties, changed: { type: "boolean" } },
        }),
        ...resourceErrors(),
        ...bodyErrors,
      },
    };
  }

  function enrolAccount(operation: AuthOperation) {
    return {
      ...installationAdminMetadata(
        operation,
        "Requires a current human Native IAM Installation administrator and trusted Origin. The account must already have its IAM Principal and exactly one password. Idempotent; enrolment grants no access beyond the account's existing IAM bindings.",
      ),
      params: accountParams,
      response: {
        ...responses(
          closedObject(["userId", "principalId", "version", "created"], {
            userId: { type: "string" },
            principalId: { type: "string" },
            version: accountVersion(),
            created: { type: "boolean" },
          }),
        ),
        ...resourceErrors(),
      },
    };
  }

  function createAccount(operation: AuthOperation) {
    return {
      body: accountBody,
      ...installationAdminMetadata(
        operation,
        "Requires administer permission on the Installation. Creates a Better Auth account and an explicit IAM Principal in one transaction. Supplying roleId also creates a binding to that existing IAM Role; omitting roleId creates no grants. Public signup remains disabled.",
      ),
      response: {
        ...responses(account, 201),
        400: { description: "Bad Request", ...error },
        403: { description: "Forbidden", ...error },
        409: { description: "Conflict", ...error },
        429: {
          description: "Too many account creation requests; wait for Retry-After",
          ...error,
        },
        ...bodyErrors,
      },
    };
  }

  return {
    serviceKey,
    createAccount,
    scimSchemas,
    readScim,
    changeScim,
    readAccount,
    readAgentAccountNames,
    changeAccount,
    readRecovery,
    replaceRecovery,
    enrolAccount,
    passwordBody,
    externalSignInErrors: {
      403: { description: "Forbidden", ...error },
      429: {
        $ref: "ErrorResponse",
        description: "`RATE_LIMITED`. Wait a minute before trying again.",
      },
    },
    bodyErrors,
    envelope,
    error,
    responses,
  };
}
