import swagger from "@fastify/swagger";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { AuditEventFactory, type AuditSink } from "@openclaw-enterprise/audit";
import {
  AgentDeploymentDiagnosticsResponse,
  AgentRuntimeCredentialResponse,
  AgentRuntimeLogsResponse,
  AgentRuntimeResponse,
  ConnectionTemplateSchema,
  CredentialSourceResponse,
  ErrorResponse,
  JsonValue,
  ModelProviderModelSchema,
  ModelProviderSchema,
  OAuthConnectionTemplateVersionSchema,
  JwtBearerConnectionTemplateVersionSchema,
  occApiRoutes,
  PluginApproversSchema,
  PluginDesiredSelectionSchema,
  PluginDesiredStateSchema,
  PluginDriverIdentitySchema,
  PluginToolDefaultsSchema,
  PluginToolPolicySchema,
  PRESET_JSON_MAX_BYTES,
  PushAgentCredentialsBody,
  PushAgentCredentialsResponse,
  CredentialSourceRegistrationSchemas,
  ExplicitMethodsConnectionTemplateVersionSchema,
  UpdateTokenServiceSourceBody,
  type BackendSummary,
  type ChannelProviderDriver,
  type ComputeDriver,
  type ConfigurationDriver,
  type IAMDriver,
  type Installation,
  type OccApiRoute,
  type SandboxDriver,
  type SecretDriver,
} from "@openclaw-enterprise/contracts";
import type { HarnessResolver, OpenClawController } from "@openclaw-enterprise/occ";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
  type FastifySchema,
  type HTTPMethods,
  type InjectOptions,
  type RouteGenericInterface,
} from "fastify";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  OCC_SERVICE_KEY_HEADER,
  type ClientAddressConfiguration,
  type ControllerAuth,
  type ProvisionAuthAccount,
} from "./auth/index.ts";
import type { discoverMcpAuthorization } from "./connections/mcp-discovery.ts";
import type { listMcpToolNames } from "./connections/mcp-tool-discovery.ts";
import type { ConsoleTheme } from "./console-theme.ts";
import type { ControllerWorkspaceFilesAccess } from "./gateway/contracts.ts";
import type { NativeAdminAccessConfig } from "./gateway/native-admin.ts";
import { isAgentAutomationOperation } from "./http/agent-automations.ts";
import { AGENT_CHAT_BODY_LIMIT } from "./http/agent-chat.ts";
import { gatewayImportHandlers, registerGatewayImportParser } from "./http/gateway-import.ts";
import { createAgentHandlers } from "./http/agents.ts";
import { isAuditOperation, registerAuditRoutes } from "./http/audit-routes.ts";
import { registerScim } from "./auth/scim.ts";
import { registerAuthRoutes } from "./http/auth-routes.ts";
import { configurationHandlers } from "./http/configurations.ts";
import { namespaceConnectionHandlers } from "./http/connections.ts";
import { registerConsoleAndCallbackRoutes } from "./http/console-and-callbacks.ts";
import { credentialSourceHandlers } from "./http/credential-sources.ts";
import { createDeviceAuthorizationHandlers } from "./http/device-authorization.ts";
import {
  createDiscoveryHandlers,
  extraJsonDepthBelow,
  isPluginReleaseUpload,
} from "./http/discovery-handlers.ts";
import { createPluginMarketplace, type FetchGithubMarketplace } from "./plugin-marketplace.ts";
import { createFrameworkErrorHandler, registerErrorHandlers } from "./http/error-handler.ts";
import { failure, responseHeaders, unstorableTextFailure } from "./http/errors.ts";
import { iamHandlers } from "./http/iam.ts";
import { createInstallationHandlers } from "./http/installation-handlers.ts";
import { MAX_JSON_BODY_DEPTH, tooDeepFailure, tooDeepJsonPath } from "./http/json-depth.ts";
import { createNamespaceHandlers } from "./http/namespace-handlers.ts";
import { createNativeAdminAccess } from "./http/native-admin.ts";
import type { OpenShellRuntimeAuditOptions } from "./http/openshell-runtime-audit.ts";
import { createOperationDispatcher } from "./http/operation-dispatch.ts";
import { routePermissionMetadata, type RequiredPermission } from "./http/permission-metadata.ts";
import { presetHandlers } from "./http/presets.ts";
import {
  authorizesBeforeBody,
  createRequestAdmission,
  developmentBrowserOrigin,
  RESOURCE_ID,
  validateTrustedDevelopmentCidrs,
  validAuthorizationEvidence,
  writesSandboxPolicy,
  writesInstallationCeiling,
  type DevelopmentAdmission,
} from "./http/request-admission.ts";
import { createRequestAudit } from "./http/request-audit.ts";
import { RequestRateLimiter } from "./http/request-rate-limiter.ts";
import {
  cachedRequestValidators,
  cachedResponseSerializers,
  defaultPrecompiledRouteCompilers,
  formatsPlugin,
} from "./http/route-compilers.ts";
import type { GatewayRuntimeAuditWriter } from "./http/runtime-audit.ts";
import { createRuntimeHandlers } from "./http/runtime-handlers.ts";
import type { AgentRuntimeLogsConfig } from "./http/runtime-logs.ts";
import { sandboxPolicyHandlers } from "./http/sandbox-policy.ts";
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
  readonly fetchGithubMarketplace?: FetchGithubMarketplace;
  readonly managedMcpDiscoveryTransport?: Pick<
    NonNullable<Parameters<typeof listMcpToolNames>[3]>,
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

const SHARED_SCHEMAS = [
  JsonValue,
  PluginDriverIdentitySchema,
  PluginApproversSchema,
  PluginToolPolicySchema,
  PluginToolDefaultsSchema,
  PluginDesiredSelectionSchema,
  PluginDesiredStateSchema,
  ErrorResponse,
  AgentDeploymentDiagnosticsResponse,
  AgentRuntimeResponse,
  AgentRuntimeLogsResponse,
  AgentRuntimeCredentialResponse,
  CredentialSourceResponse,
  OAuthConnectionTemplateVersionSchema,
  JwtBearerConnectionTemplateVersionSchema,
  ConnectionTemplateSchema,
  ExplicitMethodsConnectionTemplateVersionSchema,
  ModelProviderModelSchema,
  ModelProviderSchema,
  ...Object.values(CredentialSourceRegistrationSchemas),
  UpdateTokenServiceSourceBody,
  PushAgentCredentialsBody,
  PushAgentCredentialsResponse,
] as const;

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
// Compressed Gateway archives have a separate transport budget from ordinary JSON.
// Protected Compute custody can further reduce each reservation's quota.
const GATEWAY_IMPORT_BODY_LIMIT = 64 * 1024 * 1024;
const PLUGIN_RELEASE_BODY_LIMIT = 4 * Math.ceil((16 * 1024 * 1024) / 3) + 1024;
// Path parameters such as IAM Role and AccessBinding IDs hold up to 200 characters (code
// points). The router compares a parameter's decoded UTF-16 length, so 200 characters need
// at most 400 units; its default of 100 refused contract-valid IDs before any handler ran.
const MAX_PATH_PARAMETER_LENGTH = 400;

function routeBodyLimit(
  operation: OccApiRoute,
  maxBodyBytes: number | undefined,
): number | undefined {
  if (writesSandboxPolicy(operation) || writesInstallationCeiling(operation)) {
    return maxBodyBytes ?? SANDBOX_POLICY_BODY_LIMIT;
  }
  if (isPluginReleaseUpload(operation)) {
    return maxBodyBytes ?? PLUGIN_RELEASE_BODY_LIMIT;
  }
  switch (operation.operationId) {
    case "createGatewayImportPreview":
      return maxBodyBytes ?? GATEWAY_IMPORT_BODY_LIMIT;
    case "chatWithAgent":
      return AGENT_CHAT_BODY_LIMIT;
    case "putAgentWorkspaceFile":
      return WORKSPACE_FILE_BODY_LIMIT;
    case "createAgent":
    case "validateAgentCreate":
    case "provisionAgent":
      return maxBodyBytes ?? AGENT_CREATE_BODY_LIMIT;
    case "createPreset":
    case "updatePreset":
      return maxBodyBytes ?? PRESET_BODY_LIMIT;
    case "createConfiguration":
    case "updateConfiguration":
      return maxBodyBytes ?? CONFIGURATION_BODY_LIMIT;
    default:
      return undefined;
  }
}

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

export function createFastifyApp(options: ControllerAppOptions): FastifyInstance {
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
    frameworkErrors: createFrameworkErrorHandler({
      getMetrics: () => options.metrics,
      logger: options.logger,
    }),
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
  for (const schema of SHARED_SCHEMAS) {
    app.addSchema(schema);
  }
  void app.register(swagger, {
    convertConstToEnum: false,
    refResolver: {
      buildLocalReference(schema, _baseUri, _fragment, index) {
        // Standalone contracts have public names. Keep Swagger's names and titles for route schemas.
        if (typeof schema.$id === "string") {
          schema.title ??= schema.$id;
          switch (schema.$id) {
            case "RegisterTokenServiceSourceBody":
            case "RegisterGcpWorkloadIdentitySourceBody":
            case "RegisterGitHubAppTokenServiceSourceBody":
            case "UpdateTokenServiceSourceBody":
            case "PushAgentCredentialsBody":
            case "PushAgentCredentialsResponse":
            case "ScimAdministrationError":
            case "ScimConfigurationStatus":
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
    setAuditReadTarget: requestAudit.setAuditReadTarget,
    logRequestAuditFailure: requestAudit.logRequestAuditFailure,
    createPolicyEvent: (operation, request, context, target, kind, details, decision, id) =>
      requestAudit.event(
        operation,
        request,
        target,
        kind,
        context,
        undefined,
        { ...(id === undefined ? {} : { id }), outcome: "success", details },
        undefined,
        decision,
      ),
  });

  const nativeAdmin = createNativeAdminAccess({
    app,
    installationId,
    publicOrigin,
    factory,
    getController: () => controller,
    selectedIAMDriver: requestAdmission.selectedIAMDriver,
    getContext: requestAdmission.getContext,
    getAdmission: requestAdmission.getAdmission,
    auth: options.auth,
    nativeAdmin: options.nativeAdmin,
    nativeAdminGatewayApiKey: options.nativeAdminGatewayApiKey,
    webSocketLeaseIntervalMs: nativeAdminWebSocketLeaseIntervalMs,
    auditSink: requestAudit.auditSink,
  });

  const installationHandlers = createInstallationHandlers({
    installationId,
    getController: () => controller,
    setController: (created) => {
      controller = created;
    },
    getCreateController: () => options.createController,
    computeDriver: options.computeDriver,
    configurationDriver: options.configurationDriver,
    secretDriver: options.secretDriver,
    channelDrivers: options.channelDrivers,
    sandboxDriver: options.sandboxDriver,
    nativeAdminEnabled: options.nativeAdmin?.enabled === true,
    getBackendSummaries: () => options.backendSummaries,
    getObservabilityUrl: () => options.observabilityUrl,
    requireInstallationAdmin: requestAdmission.requireInstallationAdmin,
    event: requestAudit.event,
  });
  const namespaceHandlers = createNamespaceHandlers({
    computeDriver: options.computeDriver,
    nativeAdminEnabled: options.nativeAdmin?.enabled === true,
    setAuditReadTarget: requestAudit.setAuditReadTarget,
    event: requestAudit.event,
  });
  const discoveryHandlers = createDiscoveryHandlers({
    marketplace: createPluginMarketplace(options.fetchGithubMarketplace),
    getManagedMcpDiscoveryTransport: () => options.managedMcpDiscoveryTransport,
    event: requestAudit.event,
  });
  const runtimeHandlers = createRuntimeHandlers({
    installationId,
    factory,
    auditSink: requestAudit.auditSink,
    auditContentSecret: auditRoutes.auditContentSecret,
    nativeAdminGatewayApiKey: options.nativeAdminGatewayApiKey,
    agentRuntimeLogs: options.agentRuntimeLogs,
    getController: () => controller,
    getAdmission: requestAdmission.getAdmission,
    getContext: requestAdmission.getContext,
    chatDrain: requestAudit.chatDrain,
    markChatCheckUnavailable: requestAudit.markChatCheckUnavailable,
    onChatInterrupted: (request, { reason, stage, statusCode }) => {
      options.metrics?.observeChatInterruption(reason, stage);
      const startedAt = requestStartedAt.get(request);
      const durationMs =
        startedAt === undefined
          ? undefined
          : Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      app.log.warn({
        event: "http.chat_interrupted",
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        status: statusCode,
        reason,
        stage,
        ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs * 1000) / 1000 }),
      });
    },
    logRequestAuditFailure: requestAudit.logRequestAuditFailure,
    admit: requestAdmission.admit,
    resolveIdentity: requestAdmission.resolveIdentity,
    event: requestAudit.event,
  });

  const connectionOrigin = publicOrigin ?? browserOrigin?.origin;
  const handlers: ResourceHandlers = {
    ...namespaceConnectionHandlers(connectionOrigin),
    ...resourceHandlers,
    ...sandboxPolicyHandlers,
    ...gatewayImportHandlers,
    ...createAgentHandlers({
      nativeAdmin: options.nativeAdmin,
      publicOrigin,
      installationId,
      resolveHarness: options.resolveHarness,
      requireCredentialCsrf: (request) => requestAdmission.requireWorkspaceFileCsrf(request, true),
      rejectDeployment: (request, context) =>
        requestAudit.rejectedMutation(context.operation, request, context, "NAMESPACE_NOT_READY"),
    }),
    ...createDeviceAuthorizationHandlers({
      auditSink: requestAudit.auditSink,
      // Start phases belong in the factory input, before audit details are sanitized and frozen.
      transitionEvent: ({ context, request }, resource, details) =>
        requestAudit.event(context.operation, request, resource, "mutation", context, undefined, {
          outcome: "success",
          details,
        }),
    }),
    ...createWorkspaceFileHandlers({
      access: options.workspaceFilesAccess,
      timeoutMs: workspaceFileRequestTimeoutMs,
      auditSink: requestAudit.auditSink,
      requireCsrf: requestAdmission.requireWorkspaceFileCsrf,
      isAuditManaged: requestAudit.isAuditManaged,
      logAuditFailure: (request, operation, error) =>
        requestAudit.logRequestAuditFailure(request, operation, operation.action, error),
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

  const perform = createOperationDispatcher({
    installationId,
    connectionOrigin,
    auth: options.auth,
    resolveHarness: options.resolveHarness,
    auditSink: requestAudit.auditSink,
    getDiscoverMcpAuthorization: () => options.discoverMcpAuthorization,
    nativeAdminGatewayApiKey: options.nativeAdminGatewayApiKey,
    getController: () => controller,
    getContext: requestAdmission.getContext,
    getAdmission: requestAdmission.getAdmission,
    callerMay: requestAdmission.callerMay,
    callerDecision: requestAdmission.callerDecision,
    setAuditReadTarget: requestAudit.setAuditReadTarget,
    event: requestAudit.event,
    auditRoutes,
    installationHandlers,
    namespaceHandlers,
    discoveryHandlers,
    runtimeHandlers,
    resourceHandlers: handlers,
  });

  if (options.auth.scim) {
    registerScim(app, options.auth.scim);
  }
  registerAuthRoutes(app, {
    installationId,
    publicOrigin,
    publicOriginHost,
    namespaceIdPattern: RESOURCE_ID.namespaceId.source,
    auth: options.auth,
    auditSink: requestAudit.auditSink,
    provisionAuthAccount: options.provisionAuthAccount,
    getController: () => controller,
    selectedIAMDriver: requestAdmission.selectedIAMDriver,
    getContext: requestAdmission.getContext,
    getAdmission: requestAdmission.getAdmission,
    requestAuditHooks: requestAudit.requestAuditHooks,
    admit: requestAdmission.admit,
    resolveIdentity: requestAdmission.resolveIdentity,
    requireRequestAuditAdmission: requestAudit.requireRequestAuditAdmission,
    resolveAuditedIdentity: requestAudit.resolveAuditedIdentity,
    requireInstallationAdmin: requestAdmission.requireInstallationAdmin,
    installationAdminDecision: requestAdmission.installationAdminDecision,
    validAuthorizationEvidence,
    event: requestAudit.event,
    denial: requestAudit.denial,
  });

  registerConsoleAndCallbackRoutes(app, {
    publicOrigin,
    connectionOrigin,
    getConsoleTheme: () => options.consoleTheme,
    nativeAdminConfig: options.nativeAdmin,
    nativeAdmin,
    auth: options.auth,
    getController: () => controller,
    getContext: requestAdmission.getContext,
    getAdmission: requestAdmission.getAdmission,
    requestAuditHooks: requestAudit.requestAuditHooks,
    admit: requestAdmission.admit,
    resolveAuditedIdentity: requestAudit.resolveAuditedIdentity,
    event: requestAudit.event,
    rejectedMutation: requestAudit.rejectedMutation,
  });

  void app.register(async (routes) => {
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
      const limit = routeBodyLimit(operation, options.maxBodyBytes);
      const route: Parameters<
        typeof routes.route<RouteGenericInterface, { auditManagementRequest?: true }>
      >[0] = {
        method: operation.method as HTTPMethods,
        url: operation.path,
        ...(auditRequest ? requestAudit.requestAuditHooks(operation) : {}),
        ...(limit === undefined ? {} : { bodyLimit: limit }),
        schema,
        onRequest: async (request) => {
          await requestAdmission.admit(request, operation);
          if (
            operation.operationId === "createGatewayImportPreview" &&
            (request.headers["content-type"]?.toLowerCase() !== "application/gzip" ||
              request.headers["content-encoding"] !== undefined)
          ) {
            throw failure(
              415,
              "UNSUPPORTED_MEDIA_TYPE",
              "Send the raw backup as application/gzip without Content-Encoding.",
            );
          }
          if (authorizesBeforeBody(operation)) {
            await requestAdmission.resolveIdentity(request, operation);
            await requestAdmission.authorizeBeforeBody(request, operation);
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
          : {
              preHandler: async (request: FastifyRequest) =>
                requestAdmission.resolveIdentity(request, operation),
            }),
        handler: async (request, reply) => {
          if (!requireAdmission || requestAudit.requestAuditSink === undefined) {
            return requestAdmission.performFenced(request, reply, operation, perform);
          }
          // Admission here means the request can enter the handler. The handler still
          // checks the caller's permission for the exact operation and target.
          await requestAudit.requireRequestAuditAdmission(request, operation);
          if (controller === undefined) {
            await requestAdmission.performFenced(request, reply, operation, perform);
          } else {
            await controller.withRequestAuditId(request.id, () =>
              requestAdmission.performFenced(request, reply, operation, perform),
            );
          }
          // Wait for an asynchronous onSend hook when perform called reply.send().
          return reply;
        },
      };
      if (operation.operationId === "createGatewayImportPreview") {
        void routes.register(async (upload) => {
          registerGatewayImportParser(upload);
          upload.route(route);
        });
      } else if (isPluginReleaseUpload(operation)) {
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
              await requestAdmission.admit(request, operation);
              await requestAdmission.resolveIdentity(request, operation);
              const context = requestAdmission.getContext(request)!;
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
              await controller.authorizePluginPublication(
                context.actorId,
                params.namespaceId ?? null,
              );
            },
          },
          handler,
        );
      } else {
        routes.route(route);
      }
    }
  });

  registerErrorHandlers(app, {
    installationId,
    getContext: requestAdmission.getContext,
    callerMay: requestAdmission.callerMay,
    denial: requestAudit.denial,
    recordRequestError: requestAudit.recordRequestError,
  });

  return app;
}

const previewUpload = occApiRoutes.find(
  ({ operationId }) => operationId === "createGatewayImportPreview",
)!;
const previewUploadPath = new RegExp(`^${previewUpload.path.replace(":namespaceId", "[^/]*")}$`);

function isPreviewUpload(method: string, pathname: string): boolean {
  if (method !== previewUpload.method) {
    return false;
  }
  try {
    // Fastify also decodes percent-encoded literals before matching a route.
    return previewUploadPath.test(decodeURI(pathname));
  } catch {
    return false; // Fastify owns the malformed URL response.
  }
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
      let body: Buffer | Readable | undefined;
      if (request.body) {
        if (isPreviewUpload(request.method, url.pathname)) {
          // Only the protected route may pull the archive, even when its headers are invalid.
          // lib.dom and node:stream/web describe the same stream with different BYOB types.
          body = Readable.fromWeb(
            request.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
            { signal: request.signal },
          );
          if (!headers["content-length"] && !headers["transfer-encoding"]) {
            headers["transfer-encoding"] = "chunked";
          }
        } else {
          // Injection supplies the length for buffered bodies. This lets the existing
          // transport check reject oversize requests before a route checks its grant.
          body = Buffer.from(await request.arrayBuffer());
        }
      }
      const result = await app
        .inject({
          method: request.method as NonNullable<InjectOptions["method"]>,
          url: `${url.pathname}${url.search}`,
          headers,
          ...(body === undefined ? {} : { payload: body }),
          remoteAddress: "127.0.0.1",
        })
        .finally(() => {
          // Injection does not own the Web stream adapter. Refusal or a stalled
          // upload must release its pending read without consuming the remainder.
          if (body instanceof Readable) {
            body.destroy();
          }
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
