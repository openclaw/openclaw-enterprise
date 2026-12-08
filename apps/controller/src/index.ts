import { AGENT_CHAT_BODY_LIMIT, relayAgentChat } from "./http/agent-chat.ts";
import { isAuditOperation, registerAuditRoutes } from "./http/audit-routes.ts";
import { sandboxPolicyHandlers } from "./http/sandbox-policy.ts";
import type { OpenShellRuntimeAuditOptions } from "./http/openshell-runtime-audit.ts";
import type { GatewayRuntimeAuditWriter } from "./http/runtime-audit.ts";
import { isAgentAutomationOperation, relayAgentAutomation } from "./http/agent-automations.ts";
import swagger from "@fastify/swagger";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { AuditEventFactory, type AuditSink } from "@openclaw-enterprise/audit";
import {
  AgentDeploymentDiagnosticsResponse,
  AgentRuntimeCredentialResponse,
  AgentRuntimeLogsResponse,
  AgentRuntimeResponse,
  ConnectionTemplateSchema,
  OAuthConnectionTemplateVersionSchema,
  StaticKeyConnectionTemplateVersionSchema,
  ModelProviderSchema,
  ModelProviderModelSchema,
  CredentialSourceResponse,
  RegisterTokenServiceSourceBody,
  RegisterGitHubAppTokenServiceSourceBody,
  UpdateTokenServiceSourceBody,
  PushAgentCredentialsBody,
  PushAgentCredentialsResponse,
  ErrorResponse,
  JsonValue,
  occApiRoutes,
  PluginApproversSchema,
  PluginDesiredSelectionSchema,
  PluginDesiredStateSchema,
  PluginDriverIdentitySchema,
  PluginToolDefaultsSchema,
  PluginToolPolicySchema,
  PRESET_JSON_MAX_BYTES,
  type AgentRuntimeLogsQuery,
  type BackendSummary,
  type ChannelProviderDriver,
  type ComputeDriver,
  type ConfigurationDriver,
  type IAMDriver,
  type Installation,
  type OccApiRoute,
  type DiscoverSavedAgentPluginDetailsBody,
  type ResourceRef,
  type SandboxDriver,
  type SecretDriver,
  type CredentialSourceReference,
} from "@openclaw-enterprise/contracts";
import {
  AgentPrincipalAuthorizationError,
  DeletionRetryOwnedError,
  ComputeProvisioningRefusedError,
  createRuntimeLogCursorCodec,
  CredentialDeliveryFailedError,
  DeviceAuthorizationScopeMismatchError,
  DeviceAuthorizationStartError,
  RuntimeCredentialsForbiddenByClusterError,
  RuntimeLogsError,
  type HarnessResolver,
  type OpenClawController,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifySchema,
  type HTTPMethods,
  type InjectOptions,
  type RouteGenericInterface,
} from "fastify";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  OCC_SERVICE_KEY_HEADER,
  type ClientAddressConfiguration,
  type ControllerAuth,
  type ProvisionAuthAccount,
} from "./auth/index.ts";
import { CONSOLE_CONTENT_SECURITY_POLICY, readConsoleAsset } from "./console-assets.ts";
import { createBootstrapResources } from "./composition/installation-bootstrap.ts";
import { discoverMcpAuthorization } from "./connections/mcp-discovery.ts";
import { listManagedMcpToolNames } from "./connections/mcp-tool-discovery.ts";
import type { ConsoleTheme } from "./console-theme.ts";
import type { ControllerWorkspaceFilesAccess } from "./gateway/contracts.ts";
import { normalizeNativeAdminDomain } from "./gateway/native-admin.ts";
import type { NativeAdminAccessConfig } from "./gateway/native-admin.ts";
import { createAgentHandlers } from "./http/agents.ts";
import { createDeviceAuthorizationHandlers } from "./http/device-authorization.ts";
import { requestedValues } from "./http/caller-denial.ts";
import { configurationHandlers } from "./http/configurations.ts";
import { credentialSourceHandlers } from "./http/credential-sources.ts";
import { jsonPointer } from "./http/error-details.ts";
import {
  canonicalFailure,
  cappedPath,
  dependencyUnavailable,
  dependencyUnavailableLogFields,
  failure,
  isAuthorizationDenied,
  isDependencyUnavailable,
  requestFailure,
  responseHeaders,
  unstorableTextFailure,
} from "./http/errors.ts";
import { iamHandlers } from "./http/iam.ts";
import { MAX_JSON_BODY_DEPTH, tooDeepFailure, tooDeepJsonPath } from "./http/json-depth.ts";
import {
  createNativeAdminAccess,
  nativeAdminStatusOperation,
  nativeAdminLaunchOperation,
  nativeAdminConfirmOperation,
  nativeAdminLaunchSchema,
  nativeAdminStatusSchema,
  nativeAdminReturnOperation,
  nativeAdminReturnSchema,
  limitNativeAdminReturn,
} from "./http/native-admin.ts";
import { permissionAdvice } from "./http/permission-advice.ts";
import { AccountPrincipalAccessDeniedError, registerAuthRoutes } from "./http/auth-routes.ts";
import { routePermissionMetadata, type RequiredPermission } from "./http/permission-metadata.ts";
import { presetHandlers } from "./http/presets.ts";
import { connectionTemplateHandlers } from "./http/connection-templates.ts";
import {
  connectionCallbackOperation,
  connectionCallbackRoutes,
  createConnectionCallback,
  documentConnectionCallback,
  namespaceConnectionHandlers,
} from "./http/connections.ts";
import {
  authorizesBeforeBody,
  createRequestAdmission,
  developmentBrowserOrigin,
  pluginDiscoveryRequestSignal,
  RESOURCE_ID,
  validateTrustedDevelopmentCidrs,
  validAuthorizationEvidence,
  writesSandboxPolicy,
  type DevelopmentAdmission,
} from "./http/request-admission.ts";
import { createRequestAudit } from "./http/request-audit.ts";
import {
  isRuntimeLogDownload,
  runtimeLogDownloadBody,
  runtimeLogDownloadFileName,
  RuntimeLogLimiter,
  runtimeLogPageBody,
  runtimeLogQuery,
  type AgentRuntimeLogsConfig,
} from "./http/runtime-logs.ts";
import { RequestRateLimiter } from "./http/request-rate-limiter.ts";
import {
  cachedRequestValidators,
  cachedResponseSerializers,
  defaultPrecompiledRouteCompilers,
  formatsPlugin,
} from "./http/route-compilers.ts";
import { serviceAccountHandlers } from "./http/service-accounts.ts";
import type { ResourceHandlers } from "./http/types.ts";
import { createWorkspaceFileHandlers, WORKSPACE_FILE_BODY_LIMIT } from "./http/workspace-files.ts";

export { cachedRequestValidators, cachedResponseSerializers } from "./http/route-compilers.ts";
export type { DevelopmentAdmission } from "./http/request-admission.ts";

export interface ControllerAppOptions {
  readonly consoleTheme?: ConsoleTheme;
  readonly metrics?: import("./metrics/index.ts").OccMetrics;
  readonly controller?: OpenClawController;
  readonly createController?: (installation: Installation) => OpenClawController;
  readonly iamDriver: IAMDriver;
  readonly computeDriver?: ComputeDriver;
  readonly configurationDriver?: ConfigurationDriver;
  readonly channelDrivers?: readonly ChannelProviderDriver[];
  readonly secretDriver?: SecretDriver;
  readonly sandboxDriver?: SandboxDriver;
  readonly resolveHarness: HarnessResolver;
  readonly auditSink: AuditSink;
  readonly gatewayRuntimeAuditWriter?: GatewayRuntimeAuditWriter;
  readonly openShellRuntimeAudit?: OpenShellRuntimeAuditOptions;
  /** Durable sink for required HTTP admission and result records. */
  readonly durableRequestAuditSink?: AuditSink;
  readonly agentAuditCursorSecret?: string;
  /** Optional dedicated secret or key ring for protected audit content; defaults to agentAuditCursorSecret. */
  readonly auditContentSecret?: import("@openclaw-enterprise/audit").AuditContentSecret;
  readonly backendSummaries?: readonly BackendSummary[];
  readonly observabilityUrl?: string;
  readonly development: DevelopmentAdmission;
  readonly maxBodyBytes?: number;
  readonly auth: ControllerAuth;
  readonly workspaceFilesAccess?: ControllerWorkspaceFilesAccess;
  readonly workspaceFileRequestTimeoutMs?: number;
  readonly discoverMcpAuthorization?: typeof discoverMcpAuthorization;
  readonly managedMcpDiscoveryTransport?: Pick<
    NonNullable<Parameters<typeof listManagedMcpToolNames>[3]>,
    "resolveHost" | "fetch"
  >;
  readonly nativeAdmin?: NativeAdminAccessConfig;
  /** Private Agent gateway transport credential, shared by native browser and HTTP chat relays. */
  readonly nativeAdminGatewayApiKey?: () => Promise<string>;
  /**
   * How often a native admin WebSocket rechecks its admission (default 25 s). The server
   * leaves it unset; tests shorten it so revocation closes do not wait the full interval.
   */
  readonly nativeAdminWebSocketLeaseIntervalMs?: number;
  /** Absent or disabled: both runtime routes answer 501. */
  readonly agentRuntimeLogs?: AgentRuntimeLogsConfig;
  readonly publicOrigin?: string;
  /** Writes the prepared account with its Principal, bindings and enrolment atomically. */
  readonly provisionAuthAccount?: ProvisionAuthAccount;
  readonly auditEventFactory?: AuditEventFactory;
  readonly logger?: FastifyBaseLogger;
  /** Production proxies allowed to send forwarded headers; admission ignores those headers. */
  readonly trustedProxies?: Pick<ClientAddressConfiguration, "trusts">;
}

export interface ControllerApp {
  fetch(request: Request): Promise<Response>;
}

interface DocumentedFastifySchema extends FastifySchema {
  readonly "x-openclaw-permissions": readonly RequiredPermission[];
}

const resourceHandlers: ResourceHandlers = {
  ...configurationHandlers,
  ...presetHandlers,
  ...credentialSourceHandlers,
  ...iamHandlers,
  ...serviceAccountHandlers,
};

const DEFAULT_BODY_LIMIT = 64 * 1024;
// Reserve room for 16,384 ordinary grants without raising limits on unrelated routes.
// JSON whitespace/escaping still consumes this independent finite request budget.
const SANDBOX_POLICY_BODY_LIMIT = 32 * 1024 * 1024;
// Four 16 KiB documents can expand sixfold in JSON, plus the ordinary create fields.
const AGENT_CREATE_BODY_LIMIT = 448 * 1024;
// A bounded template may use six-byte JSON escapes; reserve space for its name and envelope.
const PRESET_BODY_LIMIT = 6 * PRESET_JSON_MAX_BYTES + 8 * 1024;
// The bundled Kubernetes Configuration Driver stores values up to 1 MiB of JSON (its ConfigMap
// cap). A Configuration write must admit that plus the envelope (`kind` and up to 64 Secret
// bindings, each a 253-character name and a reference: under 32 KiB), all written with
// six-byte JSON escapes. Like Preset writes, these routes check the grant before the body.
const CONFIGURATION_BODY_LIMIT = 6 * (1024 * 1024 + 32 * 1024);
// Path parameters such as IAM Role and AccessBinding IDs hold up to 200 characters (code
// points). The router compares a parameter's decoded UTF-16 length, so 200 characters need
// at most 400 units; its default of 100 refused contract-valid IDs before any handler ran.
const MAX_PATH_PARAMETER_LENGTH = 400;

// Runs only after the JSON parser refused a body, to tell text that is not JSON from JSON its
// poisoning guard refused.
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Agent preflight wraps a Configuration write one level below the body root.
const PREFLIGHT_CONFIGURATION_VALUES = ["configuration", "values"] as const;

function extraJsonDepthBelow(operationId: string | undefined) {
  return operationId === "validateAgentCreate" ? PREFLIGHT_CONFIGURATION_VALUES : undefined;
}

function validateConfiguration(
  value: unknown,
  extraLevelPath?: string,
  depth = 0,
  path = "",
): void {
  // The JSON body parser already refuses deeper bodies; this keeps the rule for any other input.
  if (depth > MAX_JSON_BODY_DEPTH) {
    throw tooDeepFailure(path);
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      validateConfiguration(entry, undefined, depth + 1, `${path}/${index}`);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = `${path}/${jsonPointer(key)}`;
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw failure(400, "INVALID_REQUEST", "The supplied configuration is invalid.", [
        { path: cappedPath(entryPath), code: "INVALID_VALUE" },
      ]);
    }
    const entryDepth = entryPath === extraLevelPath ? depth : depth + 1;
    validateConfiguration(entry, extraLevelPath, entryDepth, entryPath);
  }
}

function isPluginReleaseUpload(operation: OccApiRoute): boolean {
  return (
    operation.operationId === "previewPluginRelease" ||
    operation.operationId === "publishPluginRelease"
  );
}

function clientInstallation(
  installation: Readonly<Installation>,
  computeDriver: Readonly<ComputeDriver> | undefined,
  nativeAdminEnabled: boolean,
): Record<string, unknown> {
  const agentProvisioning = computeDriver?.agentProvisioning;
  const capabilities = {
    ...installation.capabilities,
    ...(nativeAdminEnabled ? { nativeAdmin: true } : {}),
    ...(agentProvisioning === undefined
      ? {}
      : {
          agentProvisioning: { executionModes: [...agentProvisioning.executionModes] },
        }),
  };
  return {
    id: installation.id,
    name: installation.name,
    createdAt: installation.createdAt,
    ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
  };
}

export function createFastifyApp(options: ControllerAppOptions): FastifyInstance {
  const readManagedMcpToolNames = (
    endpoint: string,
    accessToken: string,
    signal?: AbortSignal,
    guard?: Parameters<typeof listManagedMcpToolNames>[3],
  ) =>
    listManagedMcpToolNames(endpoint, accessToken, signal, {
      ...options.managedMcpDiscoveryTransport,
      ...guard,
    });
  const development = Object.freeze({ ...options.development });
  const browserOrigin = developmentBrowserOrigin(development);
  if (
    options.controller &&
    development.installationId !== undefined &&
    development.installationId !== options.controller.installation.id
  ) {
    throw new Error(
      "The configured Installation does not match the controller-owned Installation.",
    );
  }
  const bodyLimit = options.maxBodyBytes ?? DEFAULT_BODY_LIMIT;
  const precompiledRouteCompilers = defaultPrecompiledRouteCompilers();
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1) {
    throw new Error("The controller request-body limit must be a positive integer.");
  }
  const workspaceFileRequestTimeoutMs = options.workspaceFileRequestTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(workspaceFileRequestTimeoutMs) || workspaceFileRequestTimeoutMs < 1) {
    throw new Error("The workspace file request timeout must be a positive integer.");
  }
  const nativeAdminWebSocketLeaseIntervalMs = options.nativeAdminWebSocketLeaseIntervalMs;
  if (
    nativeAdminWebSocketLeaseIntervalMs !== undefined &&
    (!Number.isSafeInteger(nativeAdminWebSocketLeaseIntervalMs) ||
      nativeAdminWebSocketLeaseIntervalMs < 1)
  ) {
    throw new Error("The native admin WebSocket lease interval must be a positive integer.");
  }
  let publicOrigin: string | undefined;
  let publicOriginHost: string | undefined;
  if (options.publicOrigin !== undefined) {
    try {
      const parsed = new URL(options.publicOrigin);
      publicOrigin = parsed.origin;
      publicOriginHost = parsed.host;
      if (
        parsed.username ||
        parsed.password ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash
      ) {
        throw new Error("Invalid public origin.");
      }
    } catch {
      throw new Error("The controller public origin must be an absolute origin URL.");
    }
  }
  validateTrustedDevelopmentCidrs(development);
  if (development.enabled && options.trustedProxies !== undefined) {
    throw new Error("Trusted proxies are a production setting.");
  }

  const app = Fastify({
    bodyLimit,
    ...(options.logger === undefined
      ? {}
      : {
          loggerInstance: options.logger,
          logController: new LogController({ disableRequestLogging: true }),
        }),
    trustProxy: false,
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
    routerOptions: { maxParamLength: MAX_PATH_PARAMETER_LENGTH },
    // Router failures happen before routing, so no hook or error handler runs; without this
    // Fastify answers its own body (echoing the path) with no request ID or security headers.
    frameworkErrors: (error, request, reply) => {
      const mapped =
        error.code === "FST_ERR_BAD_URL"
          ? failure(400, "INVALID_REQUEST", "The request path has a malformed percent-encoding.")
          : error.code === "FST_ERR_MAX_PARAM_LENGTH"
            ? failure(
                400,
                "INVALID_REQUEST",
                "The request does not match the operation contract: a path parameter is too long.",
              )
            : // FST_ERR_ASYNC_CONSTRAINT; this app registers no async route constraints.
              failure(500, "INTERNAL_ERROR", "The platform request could not be completed.");
      // No hook runs for these, so record them as the onResponse hook records other requests,
      // with no measured duration.
      options.metrics?.observeHttp("unmatched", request.method, mapped.status, 0);
      options.logger?.info({
        event: "http.completed",
        requestId: request.id,
        method: request.method,
        route: "unmatched",
        status: mapped.status,
      });
      canonicalFailure(reply, mapped);
    },
    ajv: {
      // `verbose` attaches each failure's schema and value, so contract errors can tell which
      // shape of a discriminated union a request chose (http/error-details.ts). Neither is logged or
      // returned: problems name only paths and the schema's accepted values, and http/errors.ts
      // drops both from the error once its problems are built. An onError hook runs before
      // that, so none may log `error.validation`.
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
        useDefaults: false,
        verbose: true,
      },
      plugins: [formatsPlugin],
    },
    schemaController: {
      compilersFactory: {
        buildValidator: cachedRequestValidators(precompiledRouteCompilers),
        buildSerializer: cachedResponseSerializers(precompiledRouteCompilers),
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  // Shutdown (app.close) drains admitted requests, but Node and Fastify close only the
  // keep-alive sockets that are idle when it starts. A socket whose response finishes during
  // the drain would stay open until the server's 72 s keep-alive timeout, past the API Pod's
  // 30 s termination grace. Mark those responses `Connection: close`, or close the socket
  // after a response whose headers were already sent, as Node does for `Connection: close`.
  const openResponses = new Set<ServerResponse>();
  app.server.on("request", (_request: IncomingMessage, response: ServerResponse) => {
    openResponses.add(response);
    response.once("close", () => openResponses.delete(response));
  });
  let controller = options.controller;
  let bootstrapping = false;
  const installationId =
    development.installationId ?? controller?.installation.id ?? `ins_${randomUUID()}`;
  const factory = options.auditEventFactory ?? new AuditEventFactory();
  const requestAudit = createRequestAudit({
    app,
    installationId,
    factory,
    auditSink: options.auditSink,
    durableRequestAuditSink: options.durableRequestAuditSink,
    logger: options.logger,
    getController: () => controller,
    selectedIAMDriver: () => requestAdmission.selectedIAMDriver(),
    getAdmission: (request) => requestAdmission.getAdmission(request),
    getContext: (request) => requestAdmission.getContext(request),
    resolveIdentity: (request, operation) => requestAdmission.resolveIdentity(request, operation),
  });
  const requestAdmission = createRequestAdmission({
    installationId,
    development,
    browserOrigin,
    publicOrigin,
    trustedProxies: options.trustedProxies,
    logger: options.logger,
    auth: options.auth,
    iamDriver: options.iamDriver,
    getController: () => controller,
    denial: requestAudit.denial,
    markChatCheckUnavailable: requestAudit.markChatCheckUnavailable,
  });
  const {
    auditSink,
    requestAuditSink,
    chatDrain,
    event,
    denial,
    rejectedMutation,
    logRequestAuditFailure,
    setAuditReadTarget,
    markChatCheckUnavailable,
    requireRequestAuditAdmission,
    resolveAuditedIdentity,
    requestAuditHooks,
  } = requestAudit;
  const {
    getAdmission,
    getContext,
    selectedIAMDriver,
    requireWorkspaceFileCsrf,
    requireInstallationAdmin,
    installationAdminDecision,
    callerDecision,
    callerMay,
    admit,
    resolveIdentity,
    authorizeBeforeBody,
    performFenced,
  } = requestAdmission;
  app.addHook("preClose", async () => {
    for (const response of openResponses) {
      if (!response.headersSent) {
        response.setHeader("connection", "close");
      } else if (!response.writableFinished) {
        const { socket } = response;
        response.once("finish", () => socket?.destroySoon());
      }
    }
  });

  app.removeContentTypeParser("text/plain");
  // Refuse a body nested deeper than any document the API stores before it is parsed: parsing
  // allocates every level, and schema validation recurses through them (a 6 MB body of nested
  // arrays cost about 300 MB of heap, then overflowed the stack into a 500).
  const parseJson = app.getDefaultJsonParser(
    app.initialConfig.onProtoPoisoning ?? "error",
    app.initialConfig.onConstructorPoisoning ?? "error",
  );
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const operationId = (request.routeOptions.schema as DocumentedFastifySchema | undefined)
      ?.operationId;
    const tooDeep = tooDeepJsonPath(
      body as string,
      MAX_JSON_BODY_DEPTH,
      extraJsonDepthBelow(operationId),
    );
    if (tooDeep !== undefined) {
      done(tooDeepFailure(tooDeep), undefined);
      return;
    }
    parseJson(request, body as string, (error, parsed) => {
      // Text that is not JSON at all gets its own message (finding D762). Valid JSON the
      // poisoning guard refused, such as a __proto__ key, keeps the generic contract message.
      if (
        (error as { code?: unknown } | null)?.code === "FST_ERR_CTP_INVALID_JSON_BODY" &&
        !isJson(body as string)
      ) {
        done(failure(400, "INVALID_REQUEST", "The request body is not valid JSON."), undefined);
        return;
      }
      done(error, parsed);
    });
  });
  app.addSchema(JsonValue);
  app.addSchema(PluginDriverIdentitySchema);
  app.addSchema(PluginApproversSchema);
  app.addSchema(PluginToolPolicySchema);
  app.addSchema(PluginToolDefaultsSchema);
  app.addSchema(PluginDesiredSelectionSchema);
  app.addSchema(PluginDesiredStateSchema);
  app.addSchema(ErrorResponse);
  app.addSchema(AgentDeploymentDiagnosticsResponse);
  app.addSchema(AgentRuntimeResponse);
  app.addSchema(AgentRuntimeLogsResponse);
  app.addSchema(AgentRuntimeCredentialResponse);
  app.addSchema(CredentialSourceResponse);
  app.addSchema(OAuthConnectionTemplateVersionSchema);
  app.addSchema(ConnectionTemplateSchema);
  app.addSchema(StaticKeyConnectionTemplateVersionSchema);
  app.addSchema(ModelProviderModelSchema);
  app.addSchema(ModelProviderSchema);
  app.addSchema(RegisterTokenServiceSourceBody);
  app.addSchema(RegisterGitHubAppTokenServiceSourceBody);
  app.addSchema(UpdateTokenServiceSourceBody);
  app.addSchema(PushAgentCredentialsBody);
  app.addSchema(PushAgentCredentialsResponse);
  void app.register(swagger, {
    convertConstToEnum: false,
    refResolver: {
      buildLocalReference(schema, _baseUri, _fragment, index) {
        // Standalone contracts have public names. Keep Swagger's names and titles for route schemas.
        if (typeof schema.$id === "string") {
          schema.title ??= schema.$id;
          switch (schema.$id) {
            case "RegisterTokenServiceSourceBody":
            case "RegisterGitHubAppTokenServiceSourceBody":
            case "UpdateTokenServiceSourceBody":
            case "PushAgentCredentialsBody":
            case "PushAgentCredentialsResponse":
              return schema.$id;
          }
        }
        return `def-${index}`;
      },
    },
    openapi: {
      openapi: "3.1.0",
      info: {
        title: development.enabled ? "Development OCC API" : "Internal OCC API",
        version: "0.1.0",
      },
      components: {
        securitySchemes: {
          sessionCookie: {
            type: "apiKey",
            in: "cookie",
            name: options.auth?.sessionCookieName ?? "openclaw_occ.session_token",
          },
          serviceApiKey: { type: "apiKey", in: "header", name: OCC_SERVICE_KEY_HEADER },
        },
      },
      security: [{ sessionCookie: [] }, { serviceApiKey: [] }],
    },
  });

  const requestStartedAt = new WeakMap<FastifyRequest, bigint>();
  const auditRoutes = registerAuditRoutes({
    app,
    getController: () => controller,
    auth: options.auth,
    factory,
    agentAuditCursorSecret: options.agentAuditCursorSecret,
    auditContentSecret: options.auditContentSecret,
    gatewayRuntimeAuditWriter: options.gatewayRuntimeAuditWriter,
    openShellRuntimeAudit: options.openShellRuntimeAudit,
    nativeAdminGatewayApiKey: options.nativeAdminGatewayApiKey,
    setAuditReadTarget,
    createPolicyEvent: (operation, request, context, target, kind, details, decision) =>
      event(
        operation,
        request,
        target,
        kind,
        context,
        undefined,
        { outcome: "success", details },
        undefined,
        decision,
      ),
  });
  const { auditContentSecret } = auditRoutes;
  const runtimeLogLimiter = new RuntimeLogLimiter();
  const runtimeLogCursor =
    options.agentRuntimeLogs?.enabled === true
      ? createRuntimeLogCursorCodec(options.agentRuntimeLogs.cursorSecret)
      : undefined;

  const nativeAdmin = createNativeAdminAccess({
    app,
    installationId,
    publicOrigin,
    factory,
    getController: () => controller,
    selectedIAMDriver,
    getContext,
    getAdmission,
    auth: options.auth,
    nativeAdmin: options.nativeAdmin,
    nativeAdminGatewayApiKey: options.nativeAdminGatewayApiKey,
    webSocketLeaseIntervalMs: nativeAdminWebSocketLeaseIntervalMs,
    auditSink,
  });

  const connectionOrigin = publicOrigin ?? browserOrigin?.origin;
  const handlers: ResourceHandlers = {
    ...namespaceConnectionHandlers(connectionOrigin),
    ...resourceHandlers,
    ...sandboxPolicyHandlers,
    ...createAgentHandlers({
      nativeAdmin: options.nativeAdmin,
      publicOrigin,
      installationId,
      resolveHarness: options.resolveHarness,
      requireCredentialCsrf: (request) => requireWorkspaceFileCsrf(request, true),
      rejectDeployment: (request, context) =>
        rejectedMutation(context.operation, request, context, "NAMESPACE_NOT_READY"),
    }),
    ...createDeviceAuthorizationHandlers({
      auditSink,
      // Start phases belong in the factory input, before audit details are sanitized and frozen.
      transitionEvent: ({ context, request }, resource, details) =>
        event(context.operation, request, resource, "mutation", context, undefined, {
          outcome: "success",
          details,
        }),
    }),
    ...createWorkspaceFileHandlers({
      access: options.workspaceFilesAccess,
      timeoutMs: workspaceFileRequestTimeoutMs,
      auditSink,
      requireCsrf: requireWorkspaceFileCsrf,
      isAuditManaged: requestAudit.isAuditManaged,
      logAuditFailure: (request, operation, error) =>
        logRequestAuditFailure(request, operation, operation.action, error),
    }),
  };

  const chatBodyDeadlines = new WeakMap<FastifyRequest, ReturnType<typeof setTimeout>>();
  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url === "/agents/:agentId/chat") {
      const timer = setTimeout(() => {
        if (!reply.sent) {
          reply.header("connection", "close");
          reply.raw.once("finish", () => request.raw.destroy());
          void reply.code(408).send({
            error: { code: "REQUEST_TIMEOUT", message: "The request body deadline expired." },
            meta: { requestId: request.id },
          });
        }
      }, 60_000);
      chatBodyDeadlines.set(request, timer);
      request.raw.once("end", () => clearTimeout(timer));
      request.raw.once("aborted", () => clearTimeout(timer));
    }
    requestStartedAt.set(request, process.hrtime.bigint());
    responseHeaders(reply, request.id);
    if (await nativeAdmin.interceptHttp(request, reply)) {
      return;
    }
    requestAudit.beginRequest(request);
    const contentLength = request.headers["content-length"];
    if (
      typeof contentLength === "string" &&
      Number(contentLength) > (request.routeOptions.bodyLimit ?? bodyLimit)
    ) {
      throw failure(413, "PAYLOAD_TOO_LARGE", "The request body exceeds the permitted size.");
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    clearTimeout(chatBodyDeadlines.get(request));
    const startedAt = requestStartedAt.get(request);
    const durationMs =
      startedAt === undefined ? undefined : Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    if (durationMs !== undefined) {
      options.metrics?.observeHttp(
        request.routeOptions.url ?? "unmatched",
        request.method,
        reply.statusCode,
        durationMs / 1000,
      );
    }
    app.log.info({
      event: "http.completed",
      requestId: request.id,
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      status: reply.statusCode,
      nativeAdmissionReason: nativeAdmin.httpAdmissionReason(request),
      ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs * 1000) / 1000 }),
    });
  });

  async function perform(
    request: FastifyRequest,
    reply: FastifyReply,
    operation: OccApiRoute,
  ): Promise<void> {
    const context = getContext(request);
    if (!context) {
      throw dependencyUnavailable();
    }
    if (operation.operationId === "chatWithAgent") {
      const admission = getAdmission(request);
      if (controller === undefined || admission === undefined) {
        throw dependencyUnavailable();
      }
      const activeController = controller;
      return chatDrain.track((abort) =>
        relayAgentChat({
          installationId,
          controller: activeController,
          request,
          reply,
          context,
          admission,
          factory,
          auditSink,
          ...(auditContentSecret === undefined
            ? {}
            : {
                observeContent: (event, items) =>
                  activeController.observeAgentAuditContent(event, items, auditContentSecret),
                captureMaximum: (namespaceId) =>
                  activeController.agentAuditCaptureMaximum(namespaceId),
              }),
          gatewayApiKey: options.nativeAdminGatewayApiKey,
          abort,
          permissionCheckUnavailable: () => markChatCheckUnavailable(request),
          auditFailure: (error) =>
            logRequestAuditFailure(request, operation, operation.action, error),
          reauthenticate: async () => {
            await admit(request, operation);
            await resolveIdentity(request, operation);
            if (getContext(request)?.actorId !== context.actorId) {
              throw dependencyUnavailable();
            }
          },
        }),
      );
    }
    const params = request.params as Record<string, string>;
    const body = request.body as Record<string, unknown> | undefined;
    if (body !== undefined) {
      const extraLevelBelow = extraJsonDepthBelow(operation.operationId);
      validateConfiguration(
        body,
        extraLevelBelow === undefined
          ? undefined
          : `/${extraLevelBelow.map(jsonPointer).join("/")}`,
      );
    }

    // TODO(RFC-0034): Remove this guard when the ModelProvider implementation is available.
    if (
      (body &&
        "modelProviderId" in body &&
        ["createAgent", "provisionAgent", "validateAgentCreate", "updateAgent"].includes(
          operation.operationId,
        )) ||
      [
        "listModelProviders",
        "getModelProvider",
        "createModelProvider",
        "updateModelProvider",
        "listUsableModelProviders",
      ].includes(operation.operationId)
    ) {
      throw failure(
        501,
        "NOT_IMPLEMENTED",
        "Named model providers are unavailable on this controller.",
      );
    }

    if (operation.operationId === "bootstrapInstallation") {
      if (controller || bootstrapping) {
        throw failure(409, "INSTALLATION_EXISTS", "The deployment already owns an Installation.");
      }
      bootstrapping = true;
      try {
        const { selected, target, decision } = await requireInstallationAdmin(
          request,
          operation,
          context,
        );
        if (!options.createController) {
          throw dependencyUnavailable();
        }
        const installation: Installation = {
          id: installationId,
          name: body?.name as string,
          createdAt: new Date().toISOString(),
        };
        const created = options.createController(installation);
        created.registerDriver(selected);
        created.selectDriver("iam", selected.id);
        if (options.computeDriver) {
          created.registerDriver(options.computeDriver);
          created.selectDriver("compute", options.computeDriver.id);
        }
        if (options.configurationDriver) {
          created.registerDriver(options.configurationDriver);
          created.selectDriver("configuration", options.configurationDriver.id);
        }
        if (options.secretDriver) {
          created.registerDriver(options.secretDriver);
          created.selectDriver("secret", options.secretDriver.id);
        }
        if (options.channelDrivers) {
          created.installChannelDrivers(options.channelDrivers);
        }
        if (options.sandboxDriver) {
          created.registerDriver(options.sandboxDriver);
          created.selectDriver("sandbox", options.sandboxDriver.id);
        }
        await created.transact(async (unit) => {
          await createBootstrapResources(created, context.actorId);
          await unit.audit.append(
            event(operation, request, target, "bootstrap", context, decision.evidence),
          );
        });
        await created.applyIAMConfiguration();
        controller = created;
        reply.status(201).send({
          data: clientInstallation(
            created.installation,
            options.computeDriver,
            options.nativeAdmin?.enabled === true,
          ),
          meta: { requestId: request.id },
        });
        return;
      } finally {
        bootstrapping = false;
      }
    }

    if (!controller) {
      throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
    }

    if (operation.operationId === "discoverInstallationConfigurations") {
      const configurations = await controller.discoverConfigurations(context.actorId, {
        scope: "installation",
      });
      reply.send({ data: { configurations }, meta: { requestId: request.id } });
      return;
    }

    const templateHandler = connectionTemplateHandlers[operation.operationId];
    if (templateHandler) {
      const admitted = getAdmission(request);
      if (!admitted) {
        throw failure(503, "DEPENDENCY_UNAVAILABLE", "The request admission is unavailable.");
      }
      const session = admitted.method === "session" ? admitted.session : undefined;
      const run = () =>
        templateHandler({
          ...(session && {
            holdSession: (unit: PlatformUnitOfWork) =>
              options.auth.holdSession(unit, session, request),
          }),
          publicOrigin: connectionOrigin,
          meta: { requestId: request.id },
          discover: options.discoverMcpAuthorization ?? discoverMcpAuthorization,
          controller: controller!,
          actorId: context.actorId,
          request,
          reply,
          mutationEvent: (details) =>
            event(
              operation,
              request,
              { kind: "installation", id: installationId },
              "mutation",
              context,
              undefined,
              {
                outcome: "success",
                details,
              },
            ),
        });
      if (
        session &&
        operation.method !== "GET" &&
        operation.operationId !== "discoverConnectionTemplate"
      ) {
        await options.auth.withSessionAuthority(session, run);
      } else {
        await run();
      }
      return;
    }

    if (operation.operationId === "getInstallation") {
      reply.send({
        data: clientInstallation(
          await controller.getInstallation(context.actorId),
          options.computeDriver,
          options.nativeAdmin?.enabled === true,
        ),
        meta: { requestId: request.id },
      });
      return;
    }

    if (isAuditOperation(operation.operationId)) {
      return auditRoutes.handle({
        controller,
        operation,
        context,
        admitted: getAdmission(request),
        request,
        reply,
        params,
        body,
      });
    }

    if (operation.operationId === "getInstallationDeploymentInventory") {
      reply.send({
        data: await controller.getInstallationDeploymentInventory(context.actorId),
        meta: { requestId: request.id },
      });
      return;
    }

    if (operation.operationId === "listBackends") {
      await requireInstallationAdmin(request, operation, context);
      const backends = options.backendSummaries;
      if (backends === undefined) {
        throw dependencyUnavailable();
      }
      reply.send({
        data: backends.map((backend) => ({ id: backend.id, type: backend.type })),
        meta: { requestId: request.id },
      });
      return;
    }

    if (operation.operationId === "getObservability") {
      await requireInstallationAdmin(request, operation, context);
      reply.send({
        data: { url: options.observabilityUrl ?? null },
        meta: { requestId: request.id },
      });
      return;
    }

    if (operation.operationId === "createNamespace") {
      const namespace = await controller.transact(async (unit) => {
        const created = await controller!.createNamespace(context.actorId, {
          name: body?.name as string,
          ...(body?.existingNamespace === undefined
            ? {}
            : { existingNamespace: body.existingNamespace as string }),
        });
        const target: ResourceRef = {
          kind: "namespace",
          id: created.id,
          namespaceId: created.id,
        };
        await unit.audit.append(event(operation, request, target, "mutation", context));
        return created;
      });
      reply.status(201).send({ data: namespace, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "listNamespaces") {
      reply.send({
        data: await controller.listNamespaces(context.actorId),
        meta: { requestId: request.id },
      });
      return;
    }

    const namespaceId = params.namespaceId;
    if (!namespaceId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }
    if (operation.operationId === "getNamespace") {
      const namespace = await controller.getNamespace(context.actorId, namespaceId);
      setAuditReadTarget(request, {
        kind: "namespace",
        id: namespace.id,
        namespaceId: namespace.id,
      });
      reply.send({
        data: namespace,
        meta: { requestId: request.id },
      });
      return;
    }

    if (operation.operationId === "getNamespaceAgentCapabilities") {
      reply.send({
        data: {
          capabilities: {
            ...(await controller.getNamespaceAgentCapabilities(context.actorId, namespaceId)),
            ...(options.nativeAdmin?.enabled ? { nativeAdmin: true } : {}),
          },
        },
        meta: { requestId: request.id },
      });
      return;
    }

    if (operation.operationId === "getNamespaceCallerPermissions") {
      const data = await permissionAdvice[operation.operationId]({
        controller,
        actorId: context.actorId,
        namespaceId,
        installationId,
        callerMay,
      });
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "deleteNamespace") {
      const namespace = await controller.transact(async (unit) => {
        const deleting = await controller!.deleteNamespace(context.actorId, namespaceId);
        await unit.audit.append(
          event(
            operation,
            request,
            {
              kind: "namespace",
              id: deleting.id,
              namespaceId: deleting.id,
            },
            "mutation",
            context,
          ),
        );
        return deleting;
      });
      reply.status(202).send({ data: namespace, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "discoverAgentModels") {
      const models = await controller.discoverAgentModels(context.actorId, namespaceId, {
        provider: body?.provider as string,
        authMethod: body?.authMethod as "api_key" | "codex_pat",
        apiKey: body?.apiKey as string,
      });
      reply.header("cache-control", "no-store");
      reply.send({ data: models, meta: { requestId: request.id } });
      return;
    }

    if (isPluginReleaseUpload(operation)) {
      const result = await controller.importPluginRelease(
        context.actorId,
        namespaceId,
        {
          archiveBase64: body?.archiveBase64 as string,
          ...(body?.marketplaceEntry === undefined
            ? {}
            : { marketplaceEntry: body.marketplaceEntry as string }),
        },
        operation.operationId === "publishPluginRelease"
          ? {
              digest: body?.digest as string,
              archiveSha256: body?.archiveSha256 as string,
              audit: (digest: string) =>
                event(
                  operation,
                  request,
                  { kind: "namespace", id: namespaceId, namespaceId },
                  "mutation",
                  context,
                  undefined,
                  { outcome: "success", details: { digest } },
                ),
            }
          : undefined,
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: result, meta: { requestId: request.id } });
      return;
    }

    if (
      operation.operationId === "discoverAgentPlugins" ||
      operation.operationId === "discoverAgentPluginDetails"
    ) {
      const input = {
        harnessId: body?.harnessId as "codex" | "openclaw",
        ...(body?.credentialSource === undefined
          ? {}
          : { credentialSource: body.credentialSource as CredentialSourceReference }),
      };
      const result =
        operation.operationId === "discoverAgentPlugins"
          ? await controller.discoverAgentPlugins(
              context.actorId,
              namespaceId,
              {
                ...input,
                ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
                ...(body?.q === undefined ? {} : { q: body.q as string }),
              },
              pluginDiscoveryRequestSignal(reply),
            )
          : await controller.discoverAgentPluginDetails(
              context.actorId,
              namespaceId,
              {
                ...input,
                pluginId: body?.pluginId as string,
                ...(body?.managedConnection === undefined
                  ? {}
                  : {
                      managedConnection: body.managedConnection as {
                        slot: string;
                        sourceId: string;
                      },
                    }),
              },
              pluginDiscoveryRequestSignal(reply),
              readManagedMcpToolNames,
            );
      reply.header("cache-control", "no-store");
      reply.send({ data: result, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "getSavedAgentPluginPolicyCapabilities") {
      const capabilities = await controller.getSavedAgentPluginPolicyCapabilities(
        context.actorId,
        namespaceId,
        params.agentId as string,
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: capabilities, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "discoverSavedAgentPlugins") {
      const catalog = await controller.discoverSavedAgentPlugins(
        context.actorId,
        namespaceId,
        params.agentId as string,
        {
          ...(body?.credentialSource === undefined
            ? {}
            : { credentialSource: body.credentialSource as CredentialSourceReference }),
          ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
          ...(body?.q === undefined ? {} : { q: body.q as string }),
        },
        pluginDiscoveryRequestSignal(reply),
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: catalog, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "discoverSavedAgentPluginDetails") {
      const plugin = await controller.discoverSavedAgentPluginDetails(
        context.actorId,
        namespaceId,
        params.agentId as string,
        body as DiscoverSavedAgentPluginDetailsBody,
        pluginDiscoveryRequestSignal(reply),
        readManagedMcpToolNames,
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: plugin, meta: { requestId: request.id } });
      return;
    }

    if (operation.operationId === "lookupChannelDirectory") {
      const directory = await controller.lookupChannelDirectory(context.actorId, namespaceId, {
        sourceId: body?.sourceId as string,
        // Clients written before provider selection omit it; their lookups are Slack lookups.
        provider: (body?.provider as string | undefined) ?? "slack",
        ...(body?.context === undefined ? {} : { context: body.context as Record<string, string> }),
        kind: body?.kind as "users" | "channels",
        ...(body?.query === undefined ? {} : { query: body.query as string }),
        ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
        ...(body?.ids === undefined ? {} : { ids: body.ids as string[] }),
        ...(body?.agentId === undefined ? {} : { agentId: body.agentId as string }),
        ...(body?.configurationId === undefined
          ? {}
          : { configurationId: body.configurationId as string }),
      });
      reply.header("cache-control", "no-store");
      reply.send({ data: directory, meta: { requestId: request.id } });
      return;
    }

    const resourceHandler = handlers[operation.operationId];
    if (resourceHandler) {
      await resourceHandler({
        controller,
        resolveHarness: options.resolveHarness,
        context,
        request,
        reply,
        params,
        body,
        namespaceId,
        setAuditReadTarget: (resource) => setAuditReadTarget(request, resource),
        callerMay: (action, resource) => callerMay(context.actorId, action, resource),
        transactIAM: async (work) => {
          const admitted = getAdmission(request);
          if (admitted === undefined) {
            throw failure(503, "DEPENDENCY_UNAVAILABLE", "The request admission is unavailable.");
          }
          if (admitted.method !== "session") {
            return controller!.transact(work);
          }
          return options.auth.withSessionAuthority(admitted.session, () =>
            controller!.transact(async (unit) => {
              await options.auth.holdSession(unit, admitted.session, request);
              const result = await work(unit);
              // Recheck the session after the protected policy and audit work.
              await options.auth.holdSession(unit, admitted.session, request);
              return result;
            }),
          );
        },
        mutationEvent: (resource, details, authorization, failure) => {
          const recorded = event(
            operation,
            request,
            resource,
            "mutation",
            context,
            undefined,
            failure === undefined
              ? undefined
              : { outcome: "failure", reasonCode: failure.reasonCode },
            undefined,
            authorization,
          );
          return details === undefined
            ? recorded
            : { ...recorded, details: { ...recorded.details, ...details } };
        },
      });
      return;
    }

    const agentId = params.agentId;
    if (!agentId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }

    if (isAgentAutomationOperation(operation.operationId)) {
      if (getAdmission(request)?.method !== "session") {
        throw failure(403, "FORBIDDEN", "Agent automations require a human controller session.");
      }
      await relayAgentAutomation({
        controller,
        actorId: context.actorId,
        operation,
        request,
        reply,
        gatewayApiKey: options.nativeAdminGatewayApiKey,
        auditMutation: async (reason) => {
          await auditSink.append(
            event(
              operation,
              request,
              { kind: "agent", id: agentId, namespaceId },
              "mutation",
              context,
              undefined,
              reason === undefined ? undefined : { outcome: "failure", reasonCode: reason },
            ),
          );
        },
      });
      return;
    }

    if (operation.operationId === "getAgentCallerPermissions") {
      const data = await permissionAdvice[operation.operationId]({
        controller,
        actorId: context.actorId,
        namespaceId,
        agentId,
        callerDecision,
        callerMay,
      });
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }

    if (
      operation.operationId === "getAgentDeploymentRuntime" ||
      operation.operationId === "getAgentDeploymentRuntimeLogs"
    ) {
      if (runtimeLogCursor === undefined) {
        throw failure(
          501,
          "NOT_IMPLEMENTED",
          "Agent runtime status and logs are disabled for this Installation.",
        );
      }
      // Authorization comes first, inside the controller: a denied caller is refused (and
      // audited) without taking a token, and only authorized Driver reads are limited.
      const admitRead = <T>(read: () => Promise<T>): Promise<T> => {
        runtimeLogLimiter.admit(context.actorId, agentId);
        return runtimeLogLimiter.run(read);
      };
      // A client that disconnects cancels its Driver reads.
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) {
          disconnected.abort();
        }
      };
      reply.raw.once("close", onClose);
      if (request.raw.aborted || reply.raw.destroyed) {
        onClose();
      }
      try {
        if (operation.operationId === "getAgentDeploymentRuntime") {
          const description = await controller!.describeAgentRuntime(
            context.actorId,
            namespaceId,
            agentId,
            params.deploymentId as string,
            disconnected.signal,
            admitRead,
          );
          reply.send({ data: description, meta: { requestId: request.id } });
          return;
        }
        const target: ResourceRef = { kind: "agent", id: agentId, namespaceId };
        const query = request.query as AgentRuntimeLogsQuery;
        const download = isRuntimeLogDownload(query);
        // A download is a fresh snapshot; it never continues a follow view.
        if (download && query.cursor !== undefined) {
          throw failure(
            400,
            "INVALID_REQUEST",
            "The request does not match the operation contract: querystring /cursor cannot be combined with /download; a download always starts a new view.",
            [{ path: "/cursor", code: "INVALID_VALUE" }],
          );
        }
        const logQuery = runtimeLogQuery(query);
        const page = await controller!.readAgentRuntimeLogs(
          context.actorId,
          namespaceId,
          agentId,
          params.deploymentId as string,
          logQuery,
          {
            codec: runtimeLogCursor,
            signal: disconnected.signal,
            admitRead,
            // Once per view or download, before the first Driver read; failure means
            // no content.
            admitView: async (admission, grant) => {
              const base = event(
                operation,
                request,
                target,
                "access",
                context,
                undefined,
                undefined,
                { action: grant.action, resource: target },
              );
              await auditSink.append({
                ...base,
                details: { ...base.details, runtimeLogs: { ...admission } },
              });
            },
          },
        );
        if (download) {
          reply
            .header("content-type", "text/plain; charset=utf-8")
            .header(
              "content-disposition",
              `attachment; filename="${runtimeLogDownloadFileName(page, agentId, logQuery.previous)}"`,
            )
            .send(runtimeLogDownloadBody(page, agentId, logQuery.previous));
          return;
        }
        reply.send({ data: runtimeLogPageBody(page), meta: { requestId: request.id } });
        return;
      } finally {
        reply.raw.off("close", onClose);
      }
    }

    throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
  }

  registerAuthRoutes(app, {
    installationId,
    publicOrigin,
    publicOriginHost,
    namespaceIdPattern: RESOURCE_ID.namespaceId.source,
    auth: options.auth,
    auditSink,
    provisionAuthAccount: options.provisionAuthAccount,
    getController: () => controller,
    selectedIAMDriver,
    getContext,
    getAdmission,
    requestAuditHooks,
    admit,
    resolveIdentity,
    requireRequestAuditAdmission,
    resolveAuditedIdentity,
    requireInstallationAdmin,
    installationAdminDecision,
    validAuthorizationEvidence,
    event,
    denial,
  });

  void app.register(async (routes) => {
    const nativeReturnAudit = requestAuditHooks(nativeAdminReturnOperation);
    routes.get<RouteGenericInterface, { rateLimit: RequestRateLimiter }>(
      nativeAdminReturnOperation.path,
      {
        ...nativeReturnAudit,
        schema: nativeAdminReturnSchema,
        // Bound session admission per direct peer. Proxies share this more generous budget;
        // the resolver separately limits expensive lookups by authenticated principal.
        config: { ...nativeReturnAudit.config, rateLimit: new RequestRateLimiter(60, 5) },
        onRequest: async (request, reply) => {
          limitNativeAdminReturn(request.routeOptions.config.rateLimit, request.ip, reply);
          await admit(request, nativeAdminReturnOperation);
        },
        preHandler: async (request) => resolveAuditedIdentity(request, nativeAdminReturnOperation),
      },
      nativeAdmin.resolveReturn,
    );
    const callback = createConnectionCallback({
      publicOrigin: connectionOrigin,
      withCurrentSession: (request, work) => {
        const admitted = getAdmission(request);
        if (admitted?.method !== "session") {
          throw failure(403, "FORBIDDEN", "A current browser session is required.");
        }
        return options.auth.withSessionAuthority(admitted.session, () =>
          work((unit) => options.auth.holdSession(unit, admitted.session, request)),
        );
      },
      getController: () => controller,
      getContext,
      auditEvent: (request, context, target) =>
        event(
          connectionCallbackOperation,
          request,
          target,
          "mutation",
          context,
          undefined,
          undefined,
          {
            action: "create",
            // OCC supplies the saved connection after consuming and authorizing its attempt.
            resource: {
              kind: "credential_source",
              id: target.namespaceId!,
              namespaceId: target.namespaceId!,
            },
          },
        ),
      auditFailure: (request, context, reasonCode) =>
        rejectedMutation(connectionCallbackOperation, request, context, reasonCode),
    });
    const callbackLimit = new RequestRateLimiter(60, 5);
    for (const [path, schema] of connectionCallbackRoutes) {
      const callbackOperation = {
        ...connectionCallbackOperation,
        operationId: schema.operationId,
        path,
      };
      const connectionCallbackAudit = requestAuditHooks(callbackOperation);
      routes.get<RouteGenericInterface, { rateLimit: RequestRateLimiter }>(
        path,
        {
          ...connectionCallbackAudit,
          schema,
          config: {
            ...connectionCallbackAudit.config,
            rateLimit: callbackLimit,
            swaggerTransform: documentConnectionCallback,
          },
          onRequest: async (request, reply) => {
            reply.header("referrer-policy", "no-referrer").header("cache-control", "no-store");
            const retryAfter = request.routeOptions.config.rateLimit.consume(request.ip);
            if (retryAfter !== undefined) {
              reply.header("retry-after", String(retryAfter));
              throw failure(
                429,
                "RATE_LIMITED",
                "Too many OAuth callback requests. Wait before retrying.",
              );
            }
            await admit(request, callbackOperation);
          },
          preHandler: async (request) => resolveAuditedIdentity(request, callbackOperation),
        },
        callback,
      );
    }
    routes.route({
      method: "GET",
      url: nativeAdminStatusOperation.path,
      ...requestAuditHooks(nativeAdminStatusOperation),
      schema: nativeAdminStatusSchema,
      onRequest: async (request) => admit(request, nativeAdminStatusOperation),
      preHandler: async (request) => resolveAuditedIdentity(request, nativeAdminStatusOperation),
      handler: nativeAdmin.status,
    });
    for (const [operation, handler, confirm] of [
      [nativeAdminLaunchOperation, nativeAdmin.launch, false],
      [nativeAdminConfirmOperation, nativeAdmin.confirm, true],
    ] as const) {
      routes.route({
        method: "POST",
        url: operation.path,
        ...requestAuditHooks(operation),
        schema: nativeAdminLaunchSchema(confirm),
        onRequest: async (request, reply) => {
          reply.header("cache-control", "no-store");
          reply.header("referrer-policy", "no-referrer");
          await admit(request, operation);
        },
        preHandler: async (request) => resolveAuditedIdentity(request, operation),
        handler,
      });
    }
    const pluginUploadRateLimit = new RequestRateLimiter(20, 1 / 3);

    for (const operation of occApiRoutes) {
      // Bootstrap has its own admission boundary. A runtime log view has a separate disclosure
      // gate and can also return a download.
      const auditRequest = operation.operationId !== "getAgentDeploymentRuntimeLogs";
      const requireAdmission = auditRequest && operation.operationId !== "bootstrapInstallation";
      const { description, permissions } = routePermissionMetadata(operation);
      const schema: DocumentedFastifySchema = {
        ...operation.schema,
        operationId: operation.operationId,
        summary: operation.summary,
        description,
        tags: [...operation.tags],
        "x-openclaw-permissions": permissions,
        ...(operation.operationId === "bootstrapInstallation" ||
        isAuditOperation(operation.operationId) ||
        isAgentAutomationOperation(operation.operationId)
          ? { security: [{ sessionCookie: [] }] }
          : {}),
      } as DocumentedFastifySchema;
      const route: Parameters<
        typeof routes.route<RouteGenericInterface, { auditManagementRequest?: true }>
      >[0] = {
        method: operation.method as HTTPMethods,
        url: operation.path,
        ...(auditRequest ? requestAuditHooks(operation) : {}),
        ...(operation.operationId === "chatWithAgent" ? { bodyLimit: AGENT_CHAT_BODY_LIMIT } : {}),
        ...(operation.operationId === "putAgentWorkspaceFile"
          ? { bodyLimit: WORKSPACE_FILE_BODY_LIMIT }
          : isPluginReleaseUpload(operation)
            ? { bodyLimit: options.maxBodyBytes ?? 4 * Math.ceil((16 * 1024 * 1024) / 3) + 1024 }
            : operation.operationId === "createAgent" ||
                operation.operationId === "validateAgentCreate" ||
                operation.operationId === "provisionAgent"
              ? { bodyLimit: options.maxBodyBytes ?? AGENT_CREATE_BODY_LIMIT }
              : operation.operationId === "createPreset" || operation.operationId === "updatePreset"
                ? { bodyLimit: options.maxBodyBytes ?? PRESET_BODY_LIMIT }
                : operation.operationId === "createConfiguration" ||
                    operation.operationId === "updateConfiguration"
                  ? { bodyLimit: options.maxBodyBytes ?? CONFIGURATION_BODY_LIMIT }
                  : {}),
        ...(writesSandboxPolicy(operation)
          ? {
              bodyLimit: options.maxBodyBytes ?? SANDBOX_POLICY_BODY_LIMIT,
            }
          : {}),
        schema,
        onRequest: async (request) => {
          await admit(request, operation);
          if (authorizesBeforeBody(operation)) {
            await resolveIdentity(request, operation);
            await authorizeBeforeBody(request, operation);
          }
        },
        preValidation: async (request) => {
          const hasRequestBody =
            request.body !== undefined ||
            Number(request.headers["content-length"] ?? 0) > 0 ||
            request.headers["transfer-encoding"] !== undefined;
          if (operation.operationId === "deployAgent" && !hasRequestBody) {
            request.body = {};
          }
          if (!Object.hasOwn(operation.schema, "body") && hasRequestBody) {
            throw failure(
              400,
              "INVALID_REQUEST",
              "The request does not match the operation contract: this operation accepts no request body.",
            );
          }
          const unstorable =
            unstorableTextFailure("params", request.params) ??
            (operation.operationId === "chatWithAgent"
              ? undefined
              : unstorableTextFailure("body", request.body));
          if (unstorable !== undefined) {
            throw unstorable;
          }
        },
        ...(authorizesBeforeBody(operation) || isPluginReleaseUpload(operation)
          ? {}
          : { preHandler: async (request: FastifyRequest) => resolveIdentity(request, operation) }),
        handler: async (request, reply) => {
          if (!requireAdmission || requestAuditSink === undefined) {
            return performFenced(request, reply, operation, perform);
          }
          // Admission here means the request can enter the handler. The handler still
          // checks the caller's permission for the exact operation and target.
          await requireRequestAuditAdmission(request, operation);
          if (controller === undefined) {
            await performFenced(request, reply, operation, perform);
          } else {
            await controller.withRequestAuditId(request.id, () =>
              performFenced(request, reply, operation, perform),
            );
          }
          // Wait for an asynchronous onSend hook when perform called reply.send().
          return reply;
        },
      };
      if (isPluginReleaseUpload(operation)) {
        const { method: _method, url: _url, handler, onRequest: _onRequest, ...shared } = route;
        routes.post<
          RouteGenericInterface,
          { auditManagementRequest?: true; rateLimit: RequestRateLimiter }
        >(
          operation.path,
          {
            ...shared,
            config: { ...shared.config, rateLimit: pluginUploadRateLimit },
            onRequest: async (request, reply) => {
              await admit(request, operation);
              await resolveIdentity(request, operation);
              const context = getContext(request)!;
              const retryAfter = request.routeOptions.config.rateLimit.consume(context.actorId);
              if (retryAfter !== undefined) {
                reply.header("retry-after", String(retryAfter));
                throw failure(
                  429,
                  "RATE_LIMITED",
                  "Too many plugin upload requests. Wait before retrying.",
                );
              }
              if (controller === undefined) {
                throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
              }
              const params = request.params as Record<string, string>;
              await controller.authorizePluginPublication(context.actorId, params.namespaceId!);
            },
          },
          handler,
        );
      } else {
        routes.route(route);
      }
    }
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/console",
    handler: async (request, reply) => serveConsole(request, reply),
  });
  app.route({
    method: ["GET", "HEAD"],
    url: "/console/*",
    handler: async (request, reply) => serveConsole(request, reply),
  });

  async function serveConsole(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const pathname = request.url.split("?", 1)[0] ?? "";
    const asset = await readConsoleAsset(
      pathname,
      request.headers["accept-encoding"],
      options.consoleTheme,
    );
    if (asset.contentType.startsWith("text/html") || pathname.startsWith("/console/theme/")) {
      reply.header("cache-control", "no-store");
    }
    const nativeFormOrigin =
      options.nativeAdmin?.enabled &&
      options.nativeAdmin.sessionMode === "host-only-exchange" &&
      publicOrigin
        ? ` https://*.${normalizeNativeAdminDomain(options.nativeAdmin.domain)}${new URL(publicOrigin).port ? `:${new URL(publicOrigin).port}` : ""}`
        : "";
    reply.header(
      "content-security-policy",
      CONSOLE_CONTENT_SECURITY_POLICY.replace(
        "form-action 'self'",
        `form-action 'self'${nativeFormOrigin}`,
      ),
    );
    reply.header("content-type", asset.contentType);
    reply.header("content-length", asset.body.length);
    if (asset.variesByEncoding) {
      reply.header("vary", "Accept-Encoding");
    }
    if (asset.contentEncoding !== undefined) {
      reply.header("content-encoding", asset.contentEncoding);
    }
    reply.status(asset.statusCode).send(request.method === "HEAD" ? undefined : asset.body);
  }

  // Route patterns are fixed for this app; retain contract order for the Allow header.
  const methodRoutes = occApiRoutes.map(({ method, path }) => ({
    method,
    pattern: new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+")}$`),
  }));
  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split("?", 1)[0] ?? "";
    const allowed = methodRoutes
      .filter(({ pattern }) => pattern.test(pathname))
      .map(({ method }) => method);
    if (allowed.length > 0) {
      reply.header("allow", [...new Set(allowed)].join(", "));
      canonicalFailure(
        reply,
        failure(405, "METHOD_NOT_ALLOWED", "The requested HTTP method is not supported."),
      );
      return;
    }
    // No route has this path's shape, so the answer says that rather than "resource not found"
    // (finding D764). It reads only the path, never stored state, so it is the same for every ID.
    const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    canonicalFailure(
      reply,
      failure(
        404,
        "NOT_FOUND",
        trimmed !== pathname && methodRoutes.some(({ pattern }) => pattern.test(trimmed))
          ? "No API route has this path: remove the trailing slash."
          : "No API route has this path. Check it against the API reference.",
      ),
    );
  });

  /**
   * Which IDs a caller's own denial may name: those the request carried and, for a resource read
   * from stored state, such as a Secret an Agent or Configuration binds, that resource when the
   * caller may already read it (finding 2594) and may read every record the route's path names,
   * such as that Agent or Configuration: the binding is part of that record (finding 2614). Only the
   * caller's own denial of an action other than read or create asks; an IAM failure while asking
   * only hides the ID.
   */
  async function nameableIds(
    error: unknown,
    actorId: string | undefined,
    sent: (value: string) => boolean,
    owners: readonly ResourceRef[],
  ): Promise<(value: string) => boolean> {
    if (
      actorId === undefined ||
      !isAuthorizationDenied(error) ||
      isDependencyUnavailable(error) ||
      error instanceof AgentPrincipalAuthorizationError ||
      error.authorization === undefined ||
      error.checkedPrincipalId !== actorId
    ) {
      return sent;
    }
    const { action, resource } = error.authorization;
    if (
      action === "read" ||
      action === "create" ||
      resource.kind === "installation" ||
      sent(resource.id)
    ) {
      return sent;
    }
    for (const reference of [...owners, resource]) {
      if (!(await callerMay(actorId, "read", reference).catch(() => false))) {
        return sent;
      }
    }
    return (value) => value === resource.id || sent(value);
  }

  /**
   * The records a route's path names that bind other resources, for `nameableIds`: an Agent, a
   * Configuration (its Secret bindings) or a credential source (its Secrets).
   */
  function routeOwners(request: FastifyRequest): ResourceRef[] {
    const params = request.params as Record<string, unknown> | undefined;
    const namespaceId = params?.namespaceId;
    if (typeof namespaceId !== "string") {
      return [];
    }
    return (
      [
        ["agentId", "agent"],
        ["configurationId", "configuration"],
        ["credentialSourceId", "credential_source"],
      ] as const
    ).flatMap(([param, kind]) => {
      const id = params?.[param];
      return typeof id === "string" ? [{ kind, id, namespaceId }] : [];
    });
  }

  /**
   * Whether `error` is the caller's own create denial, by a Restriction, while the caller
   * administers the Installation: only then does the text name the Restriction (finding D769).
   * Administration is the non-auditing check the Namespace permission answer makes; a failed
   * check keeps the plain text.
   */
  async function administratorRestricted(error: unknown, actorId: string | undefined) {
    if (
      actorId === undefined ||
      !isAuthorizationDenied(error) ||
      isDependencyUnavailable(error) ||
      error.checkedPrincipalId !== actorId ||
      error.authorization?.action !== "create" ||
      error.authorization.resource.kind === "namespace" ||
      (error.evidence?.restrictionIds.length ?? 0) === 0
    ) {
      return false;
    }
    return callerMay(actorId, "administer", { kind: "installation", id: installationId }).catch(
      () => false,
    );
  }

  app.setErrorHandler(async (error, request, reply) => {
    // A caller's own denial names a resource ID only when this request carried it or the caller
    // may already read that resource.
    const requestContext = getContext(request);
    const actorId = requestContext?.actorId;
    const credentialRetry = requestContext?.operation.operationId === "pushAgentCredentials";
    const sent = requestedValues(request);
    const sources = credentialRetry
      ? (request.body as { readonly sources?: unknown } | undefined)?.sources
      : undefined;
    // This operation's explicit Source selection is a reference list. "all" does not name IDs.
    const requested = Array.isArray(sources)
      ? (value: string) => sent(value) || sources.includes(value)
      : sent;
    let mapped = requestFailure(error, {
      requested: await nameableIds(error, actorId, requested, routeOwners(request)),
      ...(actorId === undefined ? {} : { actorId }),
      ...(credentialRetry ? { agentPrincipalRecovery: "retry_credential_delivery" as const } : {}),
      ...((await administratorRestricted(error, actorId)) ? { administratorRestricted: true } : {}),
    });
    if (error instanceof RuntimeLogsError && error.retryAfterSeconds !== undefined) {
      reply.header("retry-after", String(error.retryAfterSeconds));
    }
    if (error instanceof DeviceAuthorizationScopeMismatchError) {
      const context = getContext(request);
      if (
        context &&
        (context.operation.operationId === "pollAgentDeviceAuthorization" ||
          context.operation.operationId === "pollSavedAgentDeviceAuthorization" ||
          context.operation.operationId === "cancelAgentDeviceAuthorization" ||
          context.operation.operationId === "cancelSavedAgentDeviceAuthorization")
      ) {
        try {
          await denial(
            context.operation,
            request,
            "authorization_denial",
            context,
            undefined,
            undefined,
            {
              decisionReason: "The device login does not belong to the requested scope.",
              reasonCode: "DEVICE_AUTHORIZATION_SCOPE_MISMATCH",
              details: {},
              requireAuditWrite: true,
            },
          );
        } catch (auditError) {
          mapped = requestFailure(auditError);
        }
      }
    }
    if (isAuthorizationDenied(error) && !isDependencyUnavailable(error)) {
      const context = getContext(request);
      if (context) {
        try {
          if (error instanceof AgentPrincipalAuthorizationError) {
            // The caller's own grants passed; the Agent's service principal was denied. Record
            // the caller's request and name that principal, its grant and its evidence, so the
            // event never reads as the caller lacking the grant.
            await denial(
              context.operation,
              request,
              "authorization_denial",
              context,
              undefined,
              undefined,
              {
                decisionReason: credentialRetry
                  ? "Grant the Agent service principal credential_source:operate on the Source, then retry credential delivery."
                  : error.message,
                reasonCode: "AGENT_PRINCIPAL_NOT_AUTHORIZED",
                details: {
                  servicePrincipalId: error.principalId,
                  action: error.authorization.action,
                  resource: error.authorization.resource,
                  ...(error.evidence === undefined
                    ? {}
                    : { servicePrincipalEvidence: error.evidence }),
                },
              },
            );
          } else {
            let explanation: Parameters<typeof denial>[6];
            if (error instanceof DeletionRetryOwnedError) {
              explanation = {
                decisionReason:
                  "A deletion can be retried only by its initiating actor while it holds delete.",
                details: { initiatingActorId: error.initiatingActorId },
              };
            }
            if (error instanceof AccountPrincipalAccessDeniedError) {
              explanation = {
                decisionReason: error.message,
                reasonCode: "ACCOUNT_PRINCIPAL_GRANTS_NOT_COVERED",
                details: { userId: error.userId, principalId: error.principalId },
              };
            }
            await denial(
              context.operation,
              request,
              "authorization_denial",
              context,
              error.evidence,
              error.authorization,
              explanation,
            );
          }
        } catch (auditError) {
          mapped = requestFailure(auditError);
        }
      }
    }
    if (error instanceof RuntimeCredentialsForbiddenByClusterError) {
      // The response names the RoleBinding; the log names the exact denied call.
      app.log.warn({
        event: "agent_runtime_credentials.cluster_denied",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        verb: error.verb,
        resource: error.resource,
        kubernetesNamespace: error.kubernetesNamespace,
        plane: error.plane,
        kubernetesStatus: error.status,
      });
    }
    if (error instanceof ComputeProvisioningRefusedError) {
      // The response keeps fixed text, because the Compute Driver's reason can name
      // Installation gateway or routing settings; the operator finds it here by request ID.
      app.log.warn({
        event: "agent_provisioning.compute_refused",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        reason: error.reason,
      });
    }
    if (error instanceof DeviceAuthorizationStartError) {
      app.log.warn({
        event: "device_authorization.start_failed",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        boundary: "token_service",
        reason: error.reason,
        failure: error.failure,
      });
    }
    if (error instanceof CredentialDeliveryFailedError) {
      const params = request.params as { namespaceId?: string; credentialSourceId?: string };
      app.log.warn({
        event: "credential.delivery_failed",
        requestId: request.id,
        namespaceId: params.namespaceId,
        credentialSourceId: params.credentialSourceId,
        code: "CREDENTIAL_DELIVERY_FAILED",
      });
    } else if (
      mapped.status === 503 &&
      mapped.code === "DEPENDENCY_UNAVAILABLE" &&
      error instanceof Error &&
      isDependencyUnavailable(error)
    ) {
      // The response keeps its text (the caller learns nothing more); the operator finds the
      // cause here by request ID. Reading the error must never change the response.
      let fields: ReturnType<typeof dependencyUnavailableLogFields> = {};
      try {
        fields = dependencyUnavailableLogFields(error);
      } catch {
        // An error whose fields cannot be read is logged without them.
      }
      app.log.warn({
        event: "http.dependency_unavailable",
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        ...fields,
      });
    }
    if (mapped.code === "INTERNAL_ERROR") {
      app.log.error({
        event: "http.unexpected_error",
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        status: mapped.status,
        code: mapped.code,
      });
    }
    requestAudit.recordRequestError(request, error);
    canonicalFailure(reply, mapped);
    return reply;
  });

  return app;
}

export function createControllerApp(options: ControllerAppOptions): ControllerApp {
  const app = createFastifyApp(options);
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      headers.host = url.host;
      const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
      const result = await app.inject({
        method: request.method as NonNullable<InjectOptions["method"]>,
        url: `${url.pathname}${url.search}`,
        headers,
        ...(body === undefined ? {} : { payload: body }),
        remoteAddress: "127.0.0.1",
      });
      const convertedHeaders = new Headers();
      for (const [name, value] of Object.entries(result.headers)) {
        if (Array.isArray(value)) {
          for (const entry of value) {
            convertedHeaders.append(name, entry);
          }
        } else if (value !== undefined) {
          convertedHeaders.set(name, String(value));
        }
      }
      return new Response(result.statusCode === 204 ? null : new Uint8Array(result.rawPayload), {
        status: result.statusCode,
        headers: convertedHeaders,
      });
    },
  };
}
