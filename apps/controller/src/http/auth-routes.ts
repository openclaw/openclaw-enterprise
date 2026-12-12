import type { AuditSink } from "@openclaw-enterprise/audit";
import type {
  AuditEvent,
  AuthorizationDecision,
  AuthorizationEvidence,
  IAMDriver,
  ResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  AuthAccountRoleInvalidError,
  AuthAccountRoleNotFoundError,
  NativeIAMDriver,
} from "@openclaw-enterprise/iam";
import {
  AuthorizationDeniedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
  UserAlreadyExistsError,
  type OpenClawController,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteGenericInterface } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import {
  MAX_OIDC_PROVIDERS,
  OIDC_PROVIDER_KEY_PATTERN,
  type ControllerAuth,
  type ProvisionAuthAccount,
} from "../auth/index.ts";
import { createAuthRouteSchemas, installationAuthOperation } from "./auth-schemas.ts";
import { dependencyUnavailable, failure, RequestFailure, unstorableTextFailure } from "./errors.ts";
import { RequestRateLimiter } from "./request-rate-limiter.ts";
import {
  registerServiceKeyRoutes,
  type CreateAuditEvent,
  type RequestAuditHooks,
  type RequireInstallationAdmin,
} from "./service-key-routes.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

export class AccountPrincipalAccessDeniedError extends AuthorizationDeniedError {
  readonly userId: string;
  readonly principalId: string;

  constructor(userId: string, principalId: string, evidence: AuthorizationEvidence) {
    super("The caller does not hold every grant of the target account's Principal.", evidence);
    this.userId = userId;
    this.principalId = principalId;
  }
}

export const createAuthAccountOperation = installationAuthOperation({
  operationId: "createAuthAccount",
  method: "POST",
  path: "/api/auth/accounts",
  action: "openclaw.auth.accounts.create",
  summary: "Create a local auth account as an Installation administrator",
});

export type RecordAuthorizationDenial = (
  operation: RequestOperation,
  request: FastifyRequest,
  kind: "authorization_denial",
  context?: RequestContext,
  evidence?: AuthorizationEvidence,
  authorization?: NonNullable<AuthorizationDeniedError["authorization"]>,
  explanation?: {
    readonly decisionReason: string;
    readonly reasonCode?: string;
    readonly details: Readonly<Record<string, unknown>>;
    readonly requireAuditWrite?: true;
  },
) => Promise<void>;

export interface AuthRoutesDeps {
  readonly installationId: string;
  readonly publicOrigin: string | undefined;
  readonly publicOriginHost: string | undefined;
  readonly namespaceIdPattern: string;
  readonly auth: ControllerAuth;
  readonly auditSink: AuditSink;
  readonly provisionAuthAccount: ProvisionAuthAccount | undefined;
  readonly getController: () => OpenClawController | undefined;
  readonly selectedIAMDriver: () => IAMDriver;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly requestAuditHooks: RequestAuditHooks;
  readonly admit: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly resolveIdentity: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly requireRequestAuditAdmission: (
    request: FastifyRequest,
    operation: { readonly operationId: string; readonly method: string },
  ) => Promise<void>;
  readonly resolveAuditedIdentity: (
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<void>;
  readonly requireInstallationAdmin: RequireInstallationAdmin;
  readonly installationAdminDecision: (
    selected: IAMDriver,
    actorId: string,
    target: ResourceRef,
  ) => Promise<AuthorizationDecision>;
  readonly validAuthorizationEvidence: (value: unknown) => value is AuthorizationEvidence;
  readonly event: CreateAuditEvent;
  readonly denial: RecordAuthorizationDenial;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const {
    installationId,
    publicOrigin,
    publicOriginHost,
    auth,
    requestAuditHooks,
    admit,
    resolveIdentity,
    requireRequestAuditAdmission,
    requireInstallationAdmin,
    installationAdminDecision,
    validAuthorizationEvidence,
    event,
    denial,
  } = deps;

  void app.register(async (routes) => {
    const authSchemas = createAuthRouteSchemas();
    for (const schema of authSchemas.scimSchemas) {
      routes.addSchema(schema);
    }
    const { bodyErrors, envelope, error, responses } = authSchemas;
    // Refuse request text that cannot be stored unchanged, as on OCC API routes.
    const refuseUnstorableText = (request: FastifyRequest, body: unknown = request.body) => {
      const unstorable =
        unstorableTextFailure("params", request.params) ?? unstorableTextFailure("body", body);
      if (unstorable !== undefined) {
        throw unstorable;
      }
    };

    registerServiceKeyRoutes(routes, {
      authSchemas,
      namespaceIdPattern: deps.namespaceIdPattern,
      auth,
      auditSink: deps.auditSink,
      getController: deps.getController,
      getContext: deps.getContext,
      requestAuditHooks,
      admit,
      refuseUnstorableText,
      resolveAuditedIdentity: deps.resolveAuditedIdentity,
      requireInstallationAdmin,
      event,
    });

    routes.get(
      "/api/auth/providers",
      {
        ...requestAuditHooks({ operationId: "getAuthProviders", method: "GET" }),
        schema: {
          operationId: "getAuthProviders",
          summary: "List configured browser sign-in methods",
          tags: ["Authentication"],
          security: [],
          response: responses({
            type: "object",
            additionalProperties: false,
            required: ["google", "oidc", "password", "sessionBinding"],
            properties: {
              google: { type: "boolean" },
              oidc: {
                type: "boolean",
                description:
                  "True when a provider uses `/api/auth/providers/oidc/start`. Check `oidcProviders` for named providers even when `oidc` is false.",
              },
              oidcSignIn: {
                type: "object",
                description:
                  "Present when `oidc` is true. This object gives the button label and the authorization endpoint that the unkeyed start URL must use.",
                additionalProperties: false,
                required: ["label", "authorizationUrl"],
                properties: {
                  label: { type: "string", minLength: 1, maxLength: 40 },
                  authorizationUrl: { type: "string", format: "uri" },
                },
              },
              oidcProviders: {
                type: "array",
                description:
                  "Present when named OIDC providers are configured. Use this list for all OIDC buttons and each `route` under `/api/auth/providers/` for sign-in. An entry with `route` set to `oidc` describes the same provider as `oidcSignIn`.",
                minItems: 1,
                maxItems: MAX_OIDC_PROVIDERS,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["key", "route", "label", "authorizationUrl"],
                  properties: {
                    key: { type: "string", pattern: OIDC_PROVIDER_KEY_PATTERN.source },
                    route: {
                      type: "string",
                      pattern: "^oidc(?:/[a-z][a-z0-9-]{0,31})?$",
                    },
                    label: { type: "string", minLength: 1, maxLength: 40 },
                    authorizationUrl: { type: "string", format: "uri" },
                  },
                },
              },
              password: {
                type: "boolean",
                description:
                  "False when password sign-in is recovery-only: ordinary accounts sign in with an external provider, and only the recovery account uses a password.",
              },
              sessionBinding: { type: "boolean" },
            },
          }),
        },
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const google = auth.googleEnabled === true;
        const oidc = auth.oidcSignIn !== undefined;
        const oidcProviders =
          auth.oidcProviders !== undefined && auth.oidcProviders.length > 0
            ? auth.oidcProviders
            : undefined;
        const password = auth.passwordSignIn !== "recovery-only";
        return {
          data: {
            google,
            oidc,
            ...(oidc ? { oidcSignIn: auth.oidcSignIn } : {}),
            ...(oidcProviders === undefined ? {} : { oidcProviders }),
            password,
            sessionBinding: google || auth.oidcEnabled === true,
          },
          meta: { requestId: request.id },
        };
      },
    );

    const namedOidcParams = {
      type: "object",
      additionalProperties: false,
      required: ["providerKey"],
      properties: {
        providerKey: { type: "string", pattern: OIDC_PROVIDER_KEY_PATTERN.source },
      },
    };
    type SignInStep = "Start" | "Callback" | "Result";
    const namedOidcPath = "oidc/:providerKey";
    const externalSignInProviders = [
      { path: "google", label: "Google", article: "a", operation: "Google" },
      { path: "oidc", label: "OIDC", article: "an", operation: "Oidc" },
      { path: namedOidcPath, label: "named OIDC", article: "a", operation: "NamedOidc" },
    ] as const;
    for (const { path, label, article, operation } of externalSignInProviders) {
      const named = path === namedOidcPath;
      const pathSchema = named ? { params: namedOidcParams } : {};
      const pathErrors = named ? { 400: { description: "Bad Request", ...error } } : {};
      const providerScope = named ? " for the named OIDC provider" : "";

      // Resolve the auth method on each request. Only named OIDC routes accept a provider key.
      function signInHandler(step: SignInStep) {
        return async (request: FastifyRequest, reply: FastifyReply) => {
          if (path === namedOidcPath) {
            const { providerKey } = request.params as { providerKey: string };
            return auth[`oidc${step}`](request, reply, providerKey);
          }
          return auth[`${path}${step}`](request, reply);
        };
      }

      const startOperationId = `start${operation}SignIn`;
      const resultOperationId = `confirm${operation}SignIn`;
      routes.post(
        `/api/auth/providers/${path}/start`,
        {
          ...requestAuditHooks({ operationId: startOperationId, method: "POST" }),
          schema: {
            operationId: startOperationId,
            summary: `Start ${label} sign-in for an enrolled account`,
            description: `Requires the exact configured browser Origin and, when Sec-Fetch-Site is present, same-origin. Creates a one-use browser-bound login attempt${providerScope} and returns its public attemptId for the result exchange; does not create an account or grant access.`,
            tags: ["Authentication"],
            security: [],
            ...pathSchema,
            response: {
              ...pathErrors,
              ...responses({
                type: "object",
                additionalProperties: false,
                required: ["url", "attemptId"],
                properties: {
                  url: { type: "string", format: "uri" },
                  attemptId: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
                },
              }),
              ...authSchemas.externalSignInErrors,
            },
          },
        },
        signInHandler("Start"),
      );
      // The login producer records callbacks bound to a real attempt. Unmatched callbacks do
      // not identify an actor or an attempt and use only the existing operational counter.
      routes.get(
        `/api/auth/providers/${path}/callback`,
        {
          schema: {
            operationId: `complete${operation}SignIn`,
            summary: `Complete an enrolled ${label} sign-in`,
            description: `Consumes the browser-bound attempt${providerScope} before provider exchange. Redirects to Console after session and audit commit or with a fixed failure classification.`,
            tags: ["Authentication"],
            security: [],
            ...pathSchema,
            response: {
              302: { description: "Redirect to Console", type: "null" },
              ...pathErrors,
            },
          },
        },
        signInHandler("Callback"),
      );
      routes.post(
        `/api/auth/providers/${path}/result`,
        {
          ...requestAuditHooks({ operationId: resultOperationId, method: "POST" }),
          schema: {
            operationId: resultOperationId,
            summary: `Confirm which session ${article} ${label} sign-in created`,
            description:
              "Requires the configured browser Origin, the one-use login receipt cookie set by the callback, the matching attemptId and the session cookie that callback issued. Returns that session's sessionKey; never issues or extends a session.",
            tags: ["Authentication"],
            security: [{ sessionCookie: [] }],
            ...pathSchema,
            body: {
              type: "object",
              additionalProperties: false,
              required: ["attemptId"],
              properties: { attemptId: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } },
            },
            response: {
              // Every result requires a valid attemptId, even on routes without a provider key.
              400: { description: "Bad Request", ...error },
              ...responses({
                type: "object",
                additionalProperties: false,
                required: ["sessionKey"],
                properties: { sessionKey: { type: "string" } },
              }),
              ...authSchemas.externalSignInErrors,
              ...bodyErrors,
            },
          },
        },
        signInHandler("Result"),
      );
    }

    function accountAdmission(operation: RequestOperation) {
      return {
        onRequest: async (request: FastifyRequest) => admit(request, operation),
        preValidation: async (request: FastifyRequest) => {
          refuseUnstorableText(request);
          await resolveIdentity(request, operation);
        },
        preHandler: async (request: FastifyRequest) =>
          requireRequestAuditAdmission(request, operation),
      };
    }

    const accountReadOperation = installationAuthOperation({
      operationId: "getAuthAccount",
      method: "GET",
      path: "/api/auth/accounts/:userId",
      action: "openclaw.auth.accounts.read",
      summary: "Inspect current human account state",
    });
    // Account state and its controls live in the guarded external sign-in profile; the
    // password-only profile has no account version, disabled state, or bound sessions.
    function accountControlsUnsupported(): RequestFailure {
      return failure(
        409,
        "RESOURCE_CONFLICT",
        "Account controls require Google or OIDC sign-in; the password-only profile does not support them.",
      );
    }
    async function humanAccountActor(
      request: FastifyRequest,
      operation: RequestOperation,
      context: RequestContext,
      targetUserId?: string,
    ) {
      const admitted = deps.getAdmission(request);
      const origin = request.headers.origin;
      const fetchMode = request.headers["sec-fetch-mode"];
      // A browser GET from the Console omits Origin. Its Fetch Metadata is scoped
      // to the requested host, so match the configured Console authority as well.
      const sameOriginBrowserRead =
        request.method === "GET" &&
        origin === undefined &&
        request.headers.host?.toLowerCase() === publicOriginHost &&
        request.headers["sec-fetch-site"] === "same-origin" &&
        (fetchMode === "cors" || fetchMode === "same-origin") &&
        request.headers["sec-fetch-dest"] === "empty";
      if (
        admitted?.method !== "session" ||
        admitted.session.userId !== context.subject ||
        publicOrigin === undefined ||
        (origin !== publicOrigin && !sameOriginBrowserRead)
      ) {
        throw failure(
          403,
          "FORBIDDEN",
          "A current human session and trusted browser origin are required.",
        );
      }
      const { selected, decision } = await requireInstallationAdmin(request, operation, context);
      if (!(selected instanceof NativeIAMDriver)) {
        throw dependencyUnavailable();
      }
      // A change to an account acts for its Principal (an attached identity signs in as it), so
      // the actor must already hold every grant of that Principal, as for service keys.
      if (targetUserId !== undefined) {
        let principalId;
        let covered;
        try {
          const principal = await selected.lookupIdentity({
            issuer: auth.issuer,
            subject: targetUserId,
          });
          principalId = principal?.kind === "principal" ? principal.id : undefined;
          // Without a Principal the account is not enrolled, and State refuses the change.
          covered =
            principalId === undefined ||
            (await selected.coversIdentityAccess({
              principalId: context.actorId,
              targetIdentityId: principalId,
            })) === true;
        } catch {
          throw dependencyUnavailable();
        }
        if (!covered) {
          const decisionReason =
            "The caller does not hold every grant of the target account's Principal.";
          // The event's resource is the Installation, so name the account it targeted.
          await denial(
            operation,
            request,
            "authorization_denial",
            context,
            decision.evidence,
            undefined,
            {
              decisionReason,
              reasonCode: "ACCOUNT_PRINCIPAL_GRANTS_NOT_COVERED",
              details: { userId: targetUserId, principalId },
            },
          );
          throw failure(403, "FORBIDDEN", decisionReason);
        }
      }
      return {
        userId: admitted.session.userId,
        sessionId: admitted.session.id,
        principalId: context.actorId,
        authorize: async (scope: {
          readonly targetPrincipalId?: string;
          readonly successorPrincipalId?: string;
        }) => {
          // State invokes this after its locks, on the same transaction as the write.
          // Throw evidence back to the HTTP error handler; auditing here opens another unit.
          const resource: ResourceRef = { kind: "installation", id: installationId };
          let current;
          let covered = true;
          let successor;
          try {
            current = await selected.authorize({
              principalId: context.actorId,
              action: "administer",
              resource,
            });
            if (targetUserId !== undefined) {
              covered =
                scope.targetPrincipalId !== undefined &&
                (await selected.coversIdentityAccess({
                  principalId: context.actorId,
                  targetIdentityId: scope.targetPrincipalId,
                })) === true;
            }
            if (scope.successorPrincipalId !== undefined) {
              successor = await selected.authorize({
                principalId: scope.successorPrincipalId,
                action: "administer",
                resource,
              });
            }
          } catch {
            throw dependencyUnavailable();
          }
          if (
            typeof current.allowed !== "boolean" ||
            typeof current.reason !== "string" ||
            current.driverId !== selected.id ||
            !validAuthorizationEvidence(current.evidence)
          ) {
            throw dependencyUnavailable();
          }
          if (!current.allowed) {
            throw new AuthorizationDeniedError(
              current.reason,
              current.evidence,
              { action: "administer", resource },
              context.actorId,
            );
          }
          if (!covered) {
            throw new AccountPrincipalAccessDeniedError(
              targetUserId!,
              scope.targetPrincipalId!,
              current.evidence,
            );
          }
          if (scope.successorPrincipalId !== undefined) {
            if (
              successor === undefined ||
              typeof successor.allowed !== "boolean" ||
              typeof successor.reason !== "string" ||
              successor.driverId !== selected.id ||
              !validAuthorizationEvidence(successor.evidence)
            ) {
              throw dependencyUnavailable();
            }
            if (!successor.allowed) {
              throw new ResourceStateConflictError(
                "The recovery account must administer the Installation.",
              );
            }
          }
        },
      };
    }
    async function scimAdministrationActor(
      request: FastifyRequest,
      operation: RequestOperation,
      context: RequestContext,
    ) {
      const admitted = deps.getAdmission(request);
      if (admitted?.method !== "api_key") {
        // A 403 here would make Settings treat a missing Console origin as revoked access.
        if (publicOrigin === undefined) {
          throw dependencyUnavailable();
        }
        return {
          kind: "human" as const,
          actor: await humanAccountActor(request, operation, context),
        };
      }
      if (admitted.admittedScope.namespaceId !== undefined) {
        throw failure(403, "FORBIDDEN", "A service key scoped to the Installation is required.");
      }
      const { selected } = await requireInstallationAdmin(request, operation, context);
      if (!(selected instanceof NativeIAMDriver)) {
        throw dependencyUnavailable();
      }
      return { kind: "service" as const, principalId: context.actorId };
    }

    function scimAdmission(operation: RequestOperation) {
      const admission = accountAdmission(operation);
      return {
        ...requestAuditHooks(operation),
        ...admission,
        onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
          reply.header("cache-control", "no-store");
          await admission.onRequest(request);
        },
      };
    }

    const scimReadOperation = installationAuthOperation({
      operationId: "getScimConfiguration",
      method: "GET",
      path: "/api/auth/scim",
      action: "openclaw.auth.scim.read",
      summary: "Inspect SCIM configuration and prerequisites",
    });
    routes.get(
      scimReadOperation.path,
      {
        schema: authSchemas.readScim(scimReadOperation),
        ...scimAdmission(scimReadOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const actor = await scimAdministrationActor(request, scimReadOperation, context);
        if (!auth.scim) {
          throw failure(
            409,
            "RESOURCE_CONFLICT",
            "SCIM configuration requires PostgreSQL State and native IAM.",
          );
        }
        const status = await auth.scim.configuration.read(actor);
        reply.send({ data: status, meta: { requestId: request.id } });
      },
    );
    const scimOperations = [
      {
        name: "groups.enable",
        path: "/api/auth/scim/groups/enable",
        operationId: "enableScimGroups",
        summary: "Enable directory group synchronization",
      },
      {
        name: "groups.disable",
        path: "/api/auth/scim/groups/disable",
        operationId: "disableScimGroups",
        summary: "Pause group synchronization and retain memberships",
      },
      {
        name: "enable",
        path: "/api/auth/scim/enable",
        operationId: "enableScim",
        summary: "Enable SCIM provisioning",
      },
      {
        name: "disable",
        path: "/api/auth/scim/disable",
        operationId: "disableScim",
        summary: "Disable SCIM and resume the configured OIDC sign-in enrollment rules",
      },
      {
        name: "issue",
        path: "/api/auth/scim/token/issue",
        operationId: "issueScimToken",
        summary: "Issue the first SCIM bearer token",
      },
      {
        name: "rotate",
        path: "/api/auth/scim/token/rotate",
        operationId: "rotateScimToken",
        summary: "Rotate the SCIM bearer token",
      },
      {
        name: "revoke",
        path: "/api/auth/scim/token/revoke",
        operationId: "revokeScimToken",
        summary: "Revoke the SCIM bearer token",
      },
    ] as const;
    for (const selected of scimOperations) {
      const operation = installationAuthOperation({
        operationId: selected.operationId,
        method: "POST",
        path: selected.path,
        action: `openclaw.auth.scim.${selected.name}`,
        summary: selected.summary,
      });
      routes.post(
        operation.path,
        {
          schema: authSchemas.changeScim(
            operation,
            selected.name === "issue" || selected.name === "rotate",
          ),
          ...scimAdmission(operation),
        },
        async (request, reply) => {
          const context = deps.getContext(request);
          if (!context) {
            throw dependencyUnavailable();
          }
          const actor = await scimAdministrationActor(request, operation, context);
          if (!auth.scim) {
            throw failure(
              409,
              "RESOURCE_CONFLICT",
              "SCIM configuration requires PostgreSQL State and native IAM.",
            );
          }
          const { expectedVersion } = request.body as { expectedVersion: number };
          const result = await auth.scim.configuration.change(
            selected.name,
            expectedVersion,
            actor,
          );
          reply.send({ data: result, meta: { requestId: request.id } });
        },
      );
    }
    routes.get(
      accountReadOperation.path,
      {
        ...requestAuditHooks(accountReadOperation),
        schema: authSchemas.readAccount(accountReadOperation),
        ...accountAdmission(accountReadOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const actor = await humanAccountActor(request, accountReadOperation, context);
        if (!auth.readAccount) {
          throw accountControlsUnsupported();
        }
        const { userId } = request.params as { userId: string };
        const account = await auth.readAccount(userId, actor);
        reply
          .header("cache-control", "no-store")
          .send({ data: account, meta: { requestId: request.id } });
      },
    );

    const agentAccountNamesOperation = installationAuthOperation({
      operationId: "listAgentAccountDisplayNames",
      method: "GET",
      path: "/namespaces/:namespaceId/agents/:agentId/access-display-names",
      action: "openclaw.auth.accounts.agent_display_names.read",
      summary: "Read human account display names for direct bindings to one Agent",
    });
    routes.get<{ Params: { namespaceId: string; agentId: string } }>(
      agentAccountNamesOperation.path,
      {
        ...requestAuditHooks(agentAccountNamesOperation),
        schema: authSchemas.readAgentAccountNames(agentAccountNamesOperation),
        ...accountAdmission(agentAccountNamesOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const actor = await humanAccountActor(request, agentAccountNamesOperation, context);
        const { namespaceId, agentId } = request.params;
        const activeController = deps.getController();
        if (!activeController) {
          throw dependencyUnavailable();
        }
        const requireExactRead = async () => {
          await activeController.getNamespace(context.actorId, namespaceId);
          await activeController.getAgent(context.actorId, namespaceId, agentId);
        };
        if (!auth.readAgentAccountNames) {
          await requireExactRead();
        }
        const data = auth.readAgentAccountNames
          ? await auth.readAgentAccountNames(namespaceId, agentId, {
              ...actor,
              authorize: async (scope) => {
                await actor.authorize(scope);
                // The concrete account owner holds current IAM policy and the actor's session
                // while these exact resource reads and the name projection complete.
                await requireExactRead();
              },
            })
          : [];
        reply.header("cache-control", "no-store").send({ data, meta: { requestId: request.id } });
      },
    );

    const accountOperations = [
      {
        operationName: "google",
        path: "/api/auth/accounts/:userId/providers/google",
        operationId: "attachGoogleIdentity",
        summary: "Attach an exact Google identity to an existing account",
      },
      {
        operationName: "oidc",
        action: "openclaw.auth.accounts.oidc",
        path: "/api/auth/accounts/:userId/providers/oidc",
        operationId: "attachOidcIdentity",
        summary: "Attach an OIDC identity in single-provider flat mode",
      },
      {
        operationName: "oidc-named",
        action: "openclaw.auth.accounts.oidc",
        path: "/api/auth/accounts/:userId/providers/oidc/:providerKey",
        operationId: "attachNamedOidcIdentity",
        summary: "Attach an OIDC identity by provider key, issuer and client ID",
      },
      {
        operationName: "disable",
        path: "/api/auth/accounts/:userId/disable",
        operationId: "disableAuthAccount",
        summary: "Disable a human account",
      },
      {
        operationName: "enable",
        path: "/api/auth/accounts/:userId/enable",
        operationId: "enableAuthAccount",
        summary: "Re-enable a disabled human account",
      },
      {
        operationName: "revoke",
        path: "/api/auth/accounts/:userId/revoke",
        operationId: "revokeAuthAccountSessions",
        summary: "Revoke all sessions for a human account",
      },
      {
        operationName: "detach",
        path: "/api/auth/accounts/:userId/methods/:methodId/detach",
        operationId: "detachAuthMethod",
        summary: "Detach an external sign-in identity from an account",
      },
    ] as const;
    for (const entry of accountOperations) {
      const { operationName, path, operationId, summary } = entry;
      const action = "action" in entry ? entry.action : `openclaw.auth.accounts.${operationName}`;
      const operation = installationAuthOperation({
        operationId,
        method: "POST",
        path,
        action,
        summary,
      });
      routes.post(
        operation.path,
        {
          ...requestAuditHooks(operation),
          schema: authSchemas.changeAccount(operation, operationName),
          ...accountAdmission(operation),
        },
        async (request, reply) => {
          const context = deps.getContext(request);
          if (!context) {
            throw dependencyUnavailable();
          }
          const { userId } = request.params as { userId: string };
          const actor = await humanAccountActor(request, operation, context, userId);
          if (!auth.readAccount || !auth.changeAccount) {
            throw accountControlsUnsupported();
          }
          const { expectedVersion } = request.body as { expectedVersion: number };
          if (operationName === "google") {
            if (!auth.attachGoogle || !auth.googleEnabled) {
              throw failure(409, "RESOURCE_CONFLICT", "Google sign-in is not configured.");
            }
            const { subject } = request.body as { subject: string };
            await auth.attachGoogle(userId, subject, actor, expectedVersion);
          } else if (operationName === "oidc" || operationName === "oidc-named") {
            if (!auth.attachOidc || !auth.oidcEnabled) {
              throw failure(409, "RESOURCE_CONFLICT", "OIDC sign-in is not configured.");
            }
            const { subject } = request.body as { subject: string };
            if (operationName === "oidc-named") {
              const { providerKey } = request.params as { providerKey: string };
              const { expectedIssuer, expectedClientId } = request.body as {
                expectedIssuer: string;
                expectedClientId: string;
              };
              await auth.attachOidc(userId, subject, actor, expectedVersion, {
                key: providerKey,
                issuer: expectedIssuer,
                clientId: expectedClientId,
              });
            } else {
              await auth.attachOidc(userId, subject, actor, expectedVersion);
            }
          } else if (operationName === "detach") {
            if (!auth.detachMethod) {
              throw dependencyUnavailable();
            }
            const { methodId } = request.params as { methodId: string };
            await auth.detachMethod(userId, methodId, actor, expectedVersion);
          } else {
            await auth.changeAccount(userId, operationName, actor, expectedVersion);
          }
          reply.send({ data: { userId }, meta: { requestId: request.id } });
        },
      );
    }

    const recoveryReadOperation = installationAuthOperation({
      operationId: "getAuthRecovery",
      method: "GET",
      path: "/api/auth/recovery",
      action: "openclaw.auth.recovery.read",
      summary: "Inspect the recovery account designation",
    });
    routes.get(
      recoveryReadOperation.path,
      {
        ...requestAuditHooks(recoveryReadOperation),
        schema: authSchemas.readRecovery(recoveryReadOperation),
        onRequest: async (request) => admit(request, recoveryReadOperation),
        preValidation: async (request) => resolveIdentity(request, recoveryReadOperation),
        preHandler: async (request) => requireRequestAuditAdmission(request, recoveryReadOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const actor = await humanAccountActor(request, recoveryReadOperation, context);
        if (!auth.readRecovery) {
          throw accountControlsUnsupported();
        }
        const recovery = await auth.readRecovery(actor);
        reply
          .header("cache-control", "no-store")
          .send({ data: recovery, meta: { requestId: request.id } });
      },
    );

    const recoveryReplaceOperation = installationAuthOperation({
      operationId: "replaceAuthRecovery",
      method: "POST",
      path: "/api/auth/recovery",
      action: "openclaw.auth.recovery.replace",
      summary: "Move the recovery designation to another Installation administrator",
    });
    routes.post(
      recoveryReplaceOperation.path,
      {
        ...requestAuditHooks(recoveryReplaceOperation),
        schema: authSchemas.replaceRecovery(recoveryReplaceOperation),
        ...accountAdmission(recoveryReplaceOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const { userId, expectedCurrentUserId, expectedVersion } = request.body as {
          userId: string;
          expectedCurrentUserId: string;
          expectedVersion: number;
        };
        // Taking the designation acts against its holder, which then cannot be disabled, so the
        // actor must hold every grant of the holder's Principal. State commits only when the
        // expected holder is still current.
        const actor = await humanAccountActor(
          request,
          recoveryReplaceOperation,
          context,
          expectedCurrentUserId,
        );
        if (!auth.replaceRecovery) {
          throw accountControlsUnsupported();
        }
        // The new holder must administer the Installation, as startup requires of the seed. This
        // preflight gives an early refusal. State rechecks the exact locked successor's authority
        // under its policy fence before committing the replacement.
        let principal;
        let decision;
        const selected = deps.selectedIAMDriver();
        try {
          principal = await selected.lookupIdentity({
            issuer: auth.issuer,
            subject: userId,
          });
          decision =
            principal?.kind === "principal"
              ? await selected.authorize({
                  principalId: principal.id,
                  action: "administer",
                  resource: { kind: "installation", id: installationId },
                })
              : undefined;
        } catch {
          throw dependencyUnavailable();
        }
        if (principal?.kind !== "principal") {
          throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
        }
        if (decision?.allowed !== true || decision.driverId !== selected.id) {
          throw failure(
            409,
            "RESOURCE_CONFLICT",
            "The recovery account must administer the Installation.",
          );
        }
        const recovery = await auth.replaceRecovery(
          userId,
          principal.id,
          expectedCurrentUserId,
          actor,
          expectedVersion,
        );
        reply.send({ data: recovery, meta: { requestId: request.id } });
      },
    );

    const enrolOperation = installationAuthOperation({
      operationId: "enrolAuthAccount",
      method: "POST",
      path: "/api/auth/accounts/:userId/enrol",
      action: "openclaw.auth.accounts.enrol",
      summary: "Enrol an existing account that activation skipped",
    });
    routes.post(
      enrolOperation.path,
      {
        ...requestAuditHooks(enrolOperation),
        schema: authSchemas.enrolAccount(enrolOperation),
        ...accountAdmission(enrolOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const actor = await humanAccountActor(request, enrolOperation, context);
        if (!auth.enrolAccount) {
          throw accountControlsUnsupported();
        }
        const { userId } = request.params as { userId: string };
        const enrolled = await auth.enrolAccount(userId, actor);
        reply.send({ data: { userId, ...enrolled }, meta: { requestId: request.id } });
      },
    );

    routes.post(
      "/api/auth/sign-in/email",
      {
        ...requestAuditHooks({ operationId: "signInEmail", method: "POST" }),
        schema: {
          operationId: "signInEmail",
          summary: "Sign in with email and password",
          description:
            "Authenticates a local account and issues a user session cookie. In both profiles, repeated failed attempts for one email, or from one client address behind a trusted proxy, spend the password budget and may return 429 once it is spent. A successful sign-in also sets an HttpOnly known-device cookie; later attempts for that email from the same browser spend the browser's own budget instead of the email's. The cookie never authenticates. An email with a NUL character or an unpaired UTF-16 surrogate is refused with 400 INVALID_REQUEST and spends budget like a rejected password; the password is not checked for either.",
          tags: ["Authentication"],
          security: [],
          body: authSchemas.passwordBody,
          response: {
            // A browser Origin other than the console's, or a cross-site fetch, is refused
            // before the credentials are read.
            403: { description: "Forbidden", ...error },
            ...responses({
              type: "object",
              additionalProperties: false,
              required: ["authenticated"],
              properties: {
                authenticated: { type: "boolean", const: true },
                sessionKey: { type: "string" },
              },
            }),
            400: { description: "Bad Request", ...error },
            429: { description: "Too Many Requests", ...error },
            ...bodyErrors,
          },
        },
      },
      async (request, reply) => auth.signInEmail(request, reply),
    );
    routes.post(
      "/api/auth/sign-out",
      {
        ...requestAuditHooks({ operationId: "signOut", method: "POST" }),
        schema: {
          operationId: "signOut",
          summary: "Sign out of the current session",
          description: "Revokes the current user session cookie.",
          tags: ["Authentication"],
          security: [{ sessionCookie: [] }],
          response: {
            ...responses({ type: "object", additionalProperties: true }),
            // A missing or foreign browser Origin, or a cross-site fetch.
            403: { description: "Forbidden", ...error },
          },
        },
      },
      async (request, reply) => auth.signOut(request, reply),
    );
    routes.get(
      "/api/auth/session",
      {
        ...requestAuditHooks({ operationId: "getAuthSession", method: "GET" }),
        schema: {
          operationId: "getAuthSession",
          summary: "Inspect authentication without revealing session tokens",
          description:
            "Returns authenticated status, public account identity, and a noncredential sessionKey that stays stable across reads and changes for a new session, or null without a valid session; session tokens and credentials are never returned.",
          tags: ["Authentication"],
          security: [],
          response: {
            200: {
              description: "OK",
              ...envelope({
                anyOf: [
                  { type: "null" },
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["authenticated", "sessionKey", "user"],
                    properties: {
                      authenticated: { type: "boolean", const: true },
                      sessionKey: { type: "string" },
                      user: {
                        type: "object",
                        additionalProperties: false,
                        required: ["id", "email", "name"],
                        properties: {
                          id: { type: "string" },
                          email: { type: "string", format: "email" },
                          name: { type: "string" },
                        },
                      },
                    },
                  },
                ],
              }),
            },
            503: { description: "Service Unavailable", ...error },
          },
        },
      },
      async (request, reply) => auth.session(request, reply),
    );
    const accountCreateAudit = requestAuditHooks(createAuthAccountOperation);
    routes.post<RouteGenericInterface, { rateLimit: RequestRateLimiter }>(
      createAuthAccountOperation.path,
      {
        ...accountCreateAudit,
        config: { ...accountCreateAudit.config, rateLimit: new RequestRateLimiter(10, 1 / 6) },
        schema: authSchemas.createAccount(createAuthAccountOperation),
        onRequest: async (request) => admit(request, createAuthAccountOperation),
        preValidation: async (request) => {
          // Passwords are hashed before persistence; their existing schema and hashing
          // rules remain authoritative. Validate every other submitted field unchanged.
          const body = request.body;
          refuseUnstorableText(
            request,
            typeof body === "object" && body !== null && !Array.isArray(body)
              ? { ...body, password: undefined }
              : body,
          );
          await resolveIdentity(request, createAuthAccountOperation);
        },
        preHandler: async (request) =>
          requireRequestAuditAdmission(request, createAuthAccountOperation),
      },
      async (request, reply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        const provisionAuthAccount = deps.provisionAuthAccount;
        if (provisionAuthAccount === undefined) {
          throw dependencyUnavailable();
        }

        const body = request.body as Record<string, unknown> | undefined;
        const email = body?.email;
        const password = body?.password;
        const name = body?.name;
        const roleId = body?.roleId;
        if (
          !isNonEmptyString(email) ||
          !isNonEmptyString(password) ||
          (roleId !== undefined && !isNonEmptyString(roleId)) ||
          (name !== undefined && !isNonEmptyString(name))
        ) {
          throw failure(
            400,
            "INVALID_REQUEST",
            "The request does not match the operation contract.",
          );
        }

        const { selected, target, decision } = await requireInstallationAdmin(
          request,
          createAuthAccountOperation,
          context,
        );

        // Charge the authorized Principal before hashing; new sessions and target
        // email addresses must not reset an administrator's account-creation budget.
        const retryAfter = request.routeOptions.config.rateLimit.consume(context.actorId);
        if (retryAfter !== undefined) {
          reply.header("retry-after", String(retryAfter));
          throw failure(
            429,
            "RATE_LIMITED",
            "Too many account creation requests. Wait before retrying.",
          );
        }

        const prepared = await auth.prepareAccount({
          email,
          password,
          ...(name === undefined ? {} : { name }),
        });
        // The creating transaction assigns and audits the locally managed defaults.
        const groupIds = deps.getController()?.defaultUserGroupIds ?? [];
        const seed = {
          ...auth.principalSeed(prepared, roleId === undefined ? { grant: "none" } : { roleId }),
          ...(groupIds.length === 0 ? {} : { groupIds }),
        };
        const baseAuditEvent = event(
          createAuthAccountOperation,
          request,
          target,
          "mutation",
          context,
          decision.evidence,
        );
        // Record who was enrolled and what they were granted; never the email or password.
        const accountDetails = {
          principalId: seed.principal.id,
          ...(roleId === undefined ? { grant: "none" } : { roleId }),
        };
        const auditEvent: AuditEvent = {
          ...baseAuditEvent,
          details: { ...baseAuditEvent.details, ...accountDetails },
        };
        try {
          const admitted = deps.getAdmission(request);
          if (admitted === undefined) {
            throw dependencyUnavailable();
          }
          if (admitted.method !== "session") {
            throw failure(401, "UNAUTHENTICATED", "A human controller session is required.");
          }
          const session = admitted.session;
          const provision = () =>
            provisionAuthAccount(seed, auditEvent, prepared, undefined, {
              holdSession: (unit: PlatformUnitOfWork) => auth.holdSession(unit, session, request),
              authorize: async () => {
                // State calls this after its authority locks, on the account's original unit.
                // Let the HTTP error handler audit a denial after that unit rolls back.
                const current = await installationAdminDecision(selected, context.actorId, target);
                if (!current.allowed) {
                  throw new AuthorizationDeniedError(
                    current.reason,
                    current.evidence,
                    { action: "administer", resource: target },
                    context.actorId,
                  );
                }
                return event(
                  createAuthAccountOperation,
                  request,
                  target,
                  "mutation",
                  context,
                  current.evidence,
                  { outcome: "success", details: accountDetails },
                );
              },
            });
          await auth.withSessionAuthority(session, provision);
        } catch (error) {
          // The account, Principal and audit commit in one transaction, so nothing is
          // compensated here. Dependency errors keep their class: an unknown COMMIT
          // outcome must reach the caller as unknown, never as a plain outage.
          throw error instanceof RequestFailure ||
            error instanceof AuthorizationDeniedError ||
            error instanceof DependencyUnavailableError
            ? error
            : error instanceof UserAlreadyExistsError
              ? failure(409, "RESOURCE_CONFLICT", "The requested platform resource already exists.")
              : error instanceof AuthAccountRoleNotFoundError ||
                  error instanceof AuthAccountRoleInvalidError
                ? failure(
                    400,
                    "INVALID_REQUEST",
                    "The request does not match the operation contract.",
                  )
                : Object.assign(
                    new DependencyUnavailableError("Auth account provisioning failed."),
                    // The API log names the cause's class and code, never its message.
                    { cause: error },
                  );
        }
        const account = prepared;
        reply.status(201).send({
          data: {
            id: account.id,
            email: account.email,
            name: account.name,
            principalId: seed.principal.id,
          },
          meta: { requestId: request.id },
        });
      },
    );
  });
}
