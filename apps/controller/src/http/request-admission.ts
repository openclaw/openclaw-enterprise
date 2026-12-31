import {
  isSandboxFacet,
  type AuthorizationDecision,
  type AuthorizationEvidence,
  type IAMDriver,
  type OccApiRoute,
  type PermissionAction,
  type ResourceRef,
  type SandboxFacet,
} from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import type { WorkloadListener } from "../admission/workload-listener.ts";
import {
  DEVELOPMENT_BROWSER_ORIGIN_RULE,
  isDevelopmentBrowserOrigin,
} from "../auth/configuration.ts";
import {
  OCC_SERVICE_KEY_HEADER,
  type ClientAddressConfiguration,
  type ControllerAuth,
} from "../auth/index.ts";
import { isAgentAutomationOperation } from "./agent-automations.ts";
import { isAuditOperation } from "./audit-routes.ts";
import { createAuthAccountOperation, type RecordAuthorizationDenial } from "./auth-routes.ts";
import { callerDenialMessage, GENERIC_DENIAL } from "./caller-denial.ts";
import { dependencyUnavailable, failure, requestFailure } from "./errors.ts";
import type { RequireInstallationAdmin } from "./service-key-routes.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

export interface DevelopmentAdmission {
  readonly enabled: boolean;
  readonly installationId?: string;
  /** Exact browser origin for a loopback-owned development endpoint. */
  readonly browserOrigin?: string;
  readonly trustedCidrs?: readonly string[];
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const RESOURCE_ID_PREFIX = {
  namespaceId: "ns_",
  presetId: "pre_",
  configurationId: "cfg_",
  serviceAccountId: "sa_",
  sessionId: "sec_",
  credentialSourceId: "cs_",
  agentId: "agt_",
  auditEventId: "aud_",
  revisionId: "rev_",
  deploymentId: "rev_",
} as const;

export const RESOURCE_ID = Object.fromEntries(
  Object.entries(RESOURCE_ID_PREFIX).map(([parameter, prefix]) => [
    parameter,
    new RegExp(`^${prefix}[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`),
  ]),
) as Readonly<Record<keyof typeof RESOURCE_ID_PREFIX, RegExp>>;

function ipv4(value: string): number | undefined {
  const parts = value.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  let result = 0;
  for (const part of parts) {
    // Same no-leading-zero rule as production trusted proxies and Compute: "010" is not 10.
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (octet > 255) {
      return undefined;
    }
    result = (result << 8) | octet;
  }
  return result >>> 0;
}

function cidrContains(cidr: string, address: string): boolean {
  const [network, prefixText] = cidr.split("/");
  if (network === undefined || prefixText === undefined || cidr.split("/").length !== 2) {
    throw new Error("Development trusted CIDRs must use IPv4 CIDR notation.");
  }
  const prefix = Number(prefixText);
  // "08" is not prefix 8. Production parseCidr refuses that spelling, and so does Compute.
  if (
    !/^(?:0|[1-9][0-9]{0,2})$/.test(prefixText) ||
    !Number.isInteger(prefix) ||
    prefix < 0 ||
    prefix > 32
  ) {
    throw new Error("Development trusted CIDRs must use IPv4 CIDR notation.");
  }
  const networkValue = ipv4(network);
  const addressValue = ipv4(address);
  if (networkValue === undefined) {
    throw new Error("Development trusted CIDRs must use IPv4 CIDR notation.");
  }
  if (addressValue === undefined) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (networkValue & mask) === (addressValue & mask);
}

function trustedDevelopmentAddress(
  development: DevelopmentAdmission,
  remoteAddress: string,
): boolean {
  if (LOOPBACK_ADDRESSES.has(remoteAddress)) {
    return true;
  }
  const cidrs = development.trustedCidrs ?? [];
  if (cidrs.length === 0) {
    return false;
  }
  const normalized = remoteAddress.startsWith("::ffff:")
    ? remoteAddress.slice("::ffff:".length)
    : remoteAddress;
  return cidrs.some((cidr) => cidrContains(cidr, normalized));
}

export function validateTrustedDevelopmentCidrs(development: DevelopmentAdmission): void {
  for (const cidr of development.trustedCidrs ?? []) {
    cidrContains(cidr, "127.0.0.1");
  }
}

export function developmentBrowserOrigin(development: DevelopmentAdmission): URL | undefined {
  if (development.browserOrigin === undefined) {
    return undefined;
  }
  if (!development.enabled || !isDevelopmentBrowserOrigin(development.browserOrigin)) {
    throw new Error(`The development browser origin must be ${DEVELOPMENT_BROWSER_ORIGIN_RULE}.`);
  }
  return new URL(development.browserOrigin);
}

export function validAuthorizationEvidence(value: unknown): value is AuthorizationEvidence {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<AuthorizationEvidence>;
  if (candidate.identityId !== undefined && !isNonEmptyString(candidate.identityId)) {
    return false;
  }
  return [
    candidate.groupIds,
    candidate.bindingIds,
    candidate.roleIds,
    candidate.restrictionIds,
  ].every((entries) => Array.isArray(entries) && entries.every(isNonEmptyString));
}

export function writesInstallationCeiling(operation: OccApiRoute): boolean {
  return (
    operation.operationId === "validateInstallationSandboxNetworkPolicyCeiling" ||
    operation.operationId === "updateInstallationSandboxNetworkPolicyCeiling"
  );
}

function requiresInstallationAdminBeforeBody(operation: OccApiRoute): boolean {
  return (
    writesInstallationCeiling(operation) ||
    operation.operationId === "updateInstallationAgentSystemPrompt"
  );
}

export function writesSandboxPolicy(operation: OccApiRoute): boolean {
  return [
    "validateAgentSandboxPolicy",
    "updateAgentSandboxPolicy",
    "applyAgentSandboxPolicy",
  ].includes(operation.operationId);
}

/** Operations whose grant check runs before their body is read (see authorizeBeforeBody). */
export function authorizesBeforeBody(operation: OccApiRoute): boolean {
  return (
    operation.operationId === "createPreset" ||
    operation.operationId === "updatePreset" ||
    operation.operationId === "createConfiguration" ||
    operation.operationId === "updateConfiguration" ||
    writesSandboxPolicy(operation) ||
    requiresInstallationAdminBeforeBody(operation)
  );
}

export function operationTarget(
  operation: RequestOperation,
  installationId: string,
  params: Readonly<Record<string, unknown>>,
): ResourceRef {
  const namespaceId = typeof params.namespaceId === "string" ? params.namespaceId : undefined;
  const configurationId =
    typeof params.configurationId === "string" ? params.configurationId : undefined;
  const serviceAccountId =
    typeof params.serviceAccountId === "string" ? params.serviceAccountId : undefined;
  const presetId = typeof params.presetId === "string" ? params.presetId : undefined;
  const credentialSourceId =
    typeof params.credentialSourceId === "string" ? params.credentialSourceId : undefined;
  const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
  const revisionId = typeof params.revisionId === "string" ? params.revisionId : undefined;
  if (operation.operationId === "createNamespace") {
    return { kind: "namespace", id: installationId };
  }
  if (operation.resourceKind === "preset" && namespaceId) {
    return { kind: "preset", id: presetId ?? namespaceId, namespaceId };
  }
  if (operation.operationId === "createConfiguration" && namespaceId) {
    return { kind: "configuration", id: namespaceId, namespaceId };
  }
  if (configurationId && namespaceId) {
    return { kind: "configuration", id: configurationId, namespaceId };
  }
  if (operation.operationId === "createServiceAccount" && namespaceId) {
    return { kind: "service_account", id: namespaceId, namespaceId };
  }
  if (serviceAccountId && namespaceId) {
    return { kind: "service_account", id: serviceAccountId, namespaceId };
  }
  if (operation.operationId.endsWith("DeviceAuthorization") && namespaceId) {
    return { kind: "agent", id: agentId ?? namespaceId, namespaceId };
  }
  if (
    (operation.operationId === "createCredentialSource" ||
      operation.operationId === "listCredentialSources" ||
      operation.operationId === "listUsableConnectionTemplates" ||
      operation.operationId === "listEligibleOAuthClients" ||
      operation.operationId === "startNamespaceConnection") &&
    namespaceId
  ) {
    return { kind: "credential_source", id: namespaceId, namespaceId };
  }
  // A route naming a credential source authorizes the resource kind it declares: withdrawal
  // routes declare the Agent.
  if (credentialSourceId && namespaceId) {
    return operation.resourceKind === "agent" && agentId
      ? { kind: "agent", id: agentId, namespaceId }
      : { kind: "credential_source", id: credentialSourceId, namespaceId };
  }
  if (
    (operation.operationId === "createAgent" ||
      operation.operationId === "validateAgentCreate" ||
      operation.operationId === "getNamespaceAgentCapabilities" ||
      operation.operationId === "provisionAgent" ||
      operation.operationId === "listRepositoryOptions") &&
    namespaceId
  ) {
    return { kind: "agent", id: namespaceId, namespaceId };
  }
  if (
    (operation.operationId === "getAgentProvisioning" ||
      operation.operationId === "retryAgentProvisioning") &&
    namespaceId &&
    typeof params.workId === "string"
  ) {
    return { kind: "agent", id: params.workId, namespaceId };
  }
  if (operation.operationId === "getAgentRevision" && namespaceId && revisionId) {
    return { kind: "agent_revision", id: revisionId, namespaceId };
  }
  if (agentId && namespaceId) {
    return { kind: "agent", id: agentId, namespaceId };
  }
  if (namespaceId) {
    return { kind: "namespace", id: namespaceId, namespaceId };
  }
  return { kind: "installation", id: installationId };
}

export function pluginDiscoveryRequestSignal(reply: FastifyReply): AbortSignal {
  // The POST can finish parsing and its client disconnect while IAM resolves the caller.
  if (reply.raw.destroyed) {
    return AbortSignal.abort();
  }
  const disconnected = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableEnded) {
      disconnected.abort();
    }
  });
  return disconnected.signal;
}

export interface RequestAdmissionDeps {
  readonly installationId: string;
  readonly development: Readonly<DevelopmentAdmission>;
  readonly browserOrigin: URL | undefined;
  readonly publicOrigin: string | undefined;
  readonly trustedProxies: Pick<ClientAddressConfiguration, "trusts"> | undefined;
  readonly workloadListener: WorkloadListener | undefined;
  readonly logger: FastifyBaseLogger | undefined;
  readonly auth: ControllerAuth;
  readonly iamDriver: IAMDriver;
  readonly getController: () => OpenClawController | undefined;
  readonly denial: RecordAuthorizationDenial;
  readonly markChatCheckUnavailable: (request: FastifyRequest) => void;
}

export interface RequestAdmission {
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly selectedIAMDriver: () => IAMDriver;
  readonly requireWorkspaceFileCsrf: (request: FastifyRequest, requireOrigin: boolean) => void;
  readonly pluginDiscoveryRequestSignal: (reply: FastifyReply) => AbortSignal;
  readonly requireInstallationAdmin: RequireInstallationAdmin;
  readonly installationAdminDecision: (
    selected: IAMDriver,
    actorId: string,
    target: ResourceRef,
  ) => Promise<AuthorizationDecision>;
  readonly callerDecision: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<{ readonly allowed: boolean; readonly restricted: boolean }>;
  readonly callerMay: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<boolean>;
  readonly admit: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly resolveIdentity: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly authorizeBeforeBody: (request: FastifyRequest, operation: OccApiRoute) => Promise<void>;
  readonly performFenced: (
    request: FastifyRequest,
    reply: FastifyReply,
    operation: OccApiRoute,
    perform: (
      request: FastifyRequest,
      reply: FastifyReply,
      operation: OccApiRoute,
    ) => Promise<void>,
  ) => Promise<void>;
}

export function createRequestAdmission(deps: RequestAdmissionDeps): RequestAdmission {
  const { installationId, development, browserOrigin, publicOrigin } = deps;
  const admissions = new WeakMap<FastifyRequest, AdmittedCaller>();
  const contexts = new WeakMap<FastifyRequest, RequestContext>();

  function selectedIAMDriver(): IAMDriver {
    try {
      const controller = deps.getController();
      const selected = controller === undefined ? deps.iamDriver : controller.selectedDriver("iam");
      if (selected.capability !== "iam") {
        throw new Error("Invalid authorization authority.");
      }
      return selected;
    } catch {
      throw dependencyUnavailable();
    }
  }

  function requireWorkspaceFileCsrf(request: FastifyRequest, requireOrigin: boolean): void {
    const admitted = admissions.get(request);
    if (admitted?.method === "api_key") {
      return;
    }
    const fetchSite = request.headers["sec-fetch-site"];
    const fetchSites =
      fetchSite === undefined ? [] : Array.isArray(fetchSite) ? fetchSite : [fetchSite];
    if (fetchSites.some((site) => site.toLowerCase() === "cross-site")) {
      throw failure(403, "FORBIDDEN", "The request did not satisfy the configured CSRF boundary.");
    }
    if (!requireOrigin) {
      return;
    }
    if (publicOrigin === undefined) {
      throw dependencyUnavailable();
    }
    const origin = request.headers.origin;
    if (typeof origin !== "string" || origin !== publicOrigin) {
      throw failure(403, "FORBIDDEN", "The request did not satisfy the configured CSRF boundary.");
    }
  }

  async function requireInstallationAdmin(
    request: FastifyRequest,
    operation: RequestOperation,
    context: RequestContext,
  ) {
    const target: ResourceRef = { kind: "installation", id: installationId };
    const selected = selectedIAMDriver();
    const decision = await installationAdminDecision(selected, context.actorId, target);
    if (!decision.allowed) {
      await deps.denial(operation, request, "authorization_denial", context, decision.evidence);
      throw failure(
        403,
        "FORBIDDEN",
        callerDenialMessage({ action: "administer", resource: target }),
      );
    }
    return { selected, target, decision };
  }

  async function installationAdminDecision(
    selected: IAMDriver,
    actorId: string,
    target: ResourceRef,
  ) {
    let decision;
    try {
      decision = await selected.authorize({
        principalId: actorId,
        action: "administer",
        resource: target,
      });
    } catch {
      throw dependencyUnavailable();
    }
    if (
      !decision ||
      typeof decision.allowed !== "boolean" ||
      typeof decision.reason !== "string" ||
      decision.driverId !== selected.id ||
      !validAuthorizationEvidence(decision.evidence)
    ) {
      throw dependencyUnavailable();
    }
    return decision;
  }

  // Report the primary IAM decision without auditing a mutation the caller never attempted.
  async function callerDecision(actorId: string, action: PermissionAction, resource: ResourceRef) {
    const selected = selectedIAMDriver();
    let decision;
    try {
      decision = await selected.authorize({ principalId: actorId, action, resource });
    } catch {
      throw dependencyUnavailable();
    }
    if (
      !decision ||
      typeof decision.allowed !== "boolean" ||
      typeof decision.reason !== "string" ||
      decision.driverId !== selected.id ||
      !validAuthorizationEvidence(decision.evidence)
    ) {
      throw dependencyUnavailable();
    }
    return { allowed: decision.allowed, restricted: decision.evidence.restrictionIds.length > 0 };
  }

  async function callerMay(
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ): Promise<boolean> {
    return (await callerDecision(actorId, action, resource)).allowed;
  }

  // A proxy that adds forwarded headers, with api.trustedProxy unset or not covering it,
  // makes every API call fail with 403 while sign-in still works. Tell the operator why, at
  // most once a minute; the record names the cause only, never an address.
  let forwardedRefusalWarnedAt: number | undefined;
  function warnForwardedRefusal(): void {
    const now = performance.now();
    if (forwardedRefusalWarnedAt !== undefined && now - forwardedRefusalWarnedAt < 60_000) {
      return;
    }
    forwardedRefusalWarnedAt = now;
    deps.logger?.warn({
      event: "authentication.forwarded-refused-warning",
      code:
        deps.trustedProxies === undefined
          ? "TRUSTED_PROXY_NOT_CONFIGURED"
          : "TRUSTED_PROXY_PEER_UNTRUSTED",
    });
  }

  async function admit(request: FastifyRequest, operation: RequestOperation): Promise<void> {
    if (
      request.headers[OCC_SERVICE_KEY_HEADER] !== undefined &&
      (operation === createAuthAccountOperation ||
        operation.operationId === "bootstrapInstallation" ||
        isAuditOperation(operation.operationId) ||
        isAgentAutomationOperation(operation.operationId))
    ) {
      throw failure(401, "UNAUTHENTICATED", "A human controller session is required.");
    }
    const params = request.params as Record<string, unknown>;
    if (
      Object.keys(request.query as Record<string, unknown>).length > 0 &&
      operation.operationId !== "listIAMRoles" &&
      operation.operationId !== "listIAMAccessBindings" &&
      operation.operationId !== "listServiceKeys" &&
      operation.operationId !== "getPluginReleaseDetails" &&
      operation.operationId !== "getInstallationPluginReleaseDetails" &&
      operation.operationId !== "listRepositoryOptions" &&
      operation.operationId !== "listAgentRepositoryOptions" &&
      operation.operationId !== "listGitHubAppInstallations" &&
      operation.operationId !== "listGitHubAppRepositories" &&
      operation.operationId !== "getAgentDeploymentRuntimeLogs" &&
      operation.operationId !== "deleteServiceAccount" &&
      operation.operationId !== "stopAgent" &&
      operation.operationId !== "listAgentRevisions" &&
      operation.operationId !== "listAgentAuditEvents" &&
      operation.operationId !== "listDeletedAgents" &&
      operation.operationId !== "listUsableConnectionTemplates" &&
      operation.operationId !== "listEligibleOAuthClients" &&
      operation.operationId !== "listAgentAutomations" &&
      operation.operationId !== "listAgentAutomationRuns" &&
      operation.operationId !== "deleteAgentAutomation" &&
      operation.operationId !== "recoverAgentFirstDeployment" &&
      operation.operationId !== "completeNamespaceConnection" &&
      operation.operationId !== "completeNamespaceConnectionAtCallback"
    ) {
      throw failure(
        400,
        "INVALID_REQUEST",
        "The request does not match the operation contract: this operation accepts no query parameters.",
      );
    }
    for (const [parameter, pattern] of Object.entries(RESOURCE_ID)) {
      if (
        params[parameter] !== undefined &&
        (typeof params[parameter] !== "string" || !pattern.test(params[parameter] as string))
      ) {
        // Names the path parameter and its syntax only; nothing about any stored resource.
        const prefix = RESOURCE_ID_PREFIX[parameter as keyof typeof RESOURCE_ID_PREFIX];
        throw failure(
          400,
          "INVALID_REQUEST",
          `The request does not match the operation contract: params /${parameter} has an invalid format; expected ${prefix} followed by a lowercase version 4 UUID.`,
          [{ path: `/${parameter}`, code: "INVALID_FORMAT" }],
        );
      }
    }

    if (deps.workloadListener?.owns(request.raw)) {
      if (operation.operationId !== "getAgent" || request.method !== "GET") {
        throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
      }
      const admitted = await deps.workloadListener.verify(request.raw);
      if (admitted.admittedScope.installationId !== installationId) {
        throw dependencyUnavailable();
      }
      admissions.set(request, admitted);
      return;
    }
    const host = request.headers.host;
    let hostname: string;
    let requestHost: string;
    try {
      const parsed = new URL(`http://${host ?? "127.0.0.1"}`);
      hostname = parsed.hostname;
      requestHost = parsed.host;
    } catch {
      hostname = "";
      requestHost = "";
    }
    const remoteAddress = request.raw.socket.remoteAddress ?? "127.0.0.1";
    const origin = request.headers.origin;
    let originAllowed = true;
    if (typeof origin === "string") {
      try {
        originAllowed = LOOPBACK_HOSTNAMES.has(new URL(origin).hostname);
      } catch {
        originAllowed = false;
      }
    } else if (Array.isArray(origin)) {
      originAllowed = false;
    }
    const browserEndpointAllowed =
      browserOrigin !== undefined &&
      requestHost === browserOrigin.host &&
      (origin === undefined || origin === browserOrigin.origin);
    // Forwarded headers are never used for admission. They are tolerated only from a
    // configured trusted proxy, which adds them to every request it relays.
    const forwarded =
      deps.trustedProxies?.trusts(remoteAddress) !== true &&
      Object.keys(request.headers).some(
        (name) => name === "forwarded" || name === "x-real-ip" || name.startsWith("x-forwarded-"),
      );
    if (forwarded && !development.enabled) {
      warnForwardedRefusal();
    }
    if (
      forwarded ||
      (development.enabled &&
        (((!LOOPBACK_HOSTNAMES.has(hostname) || !originAllowed) && !browserEndpointAllowed) ||
          !trustedDevelopmentAddress(development, remoteAddress)))
    ) {
      throw failure(
        403,
        "FORBIDDEN",
        development.enabled
          ? "Development admission is restricted to direct loopback requests."
          : "Production admission requires a direct request or forwarded headers from a configured trusted proxy.",
      );
    }

    let admitted: AdmittedCaller;
    try {
      admitted = await deps.auth.admissionVerifier.verifyControllerRequest({
        requestId: request.id,
        method: request.method,
        routeId: operation.operationId,
        ...(request.routeOptions.url === undefined ? {} : { route: request.routeOptions.url }),
        requestedScope: {
          installationId,
          ...(typeof params.namespaceId === "string" ? { namespaceId: params.namespaceId } : {}),
        },
        transport: {
          remoteAddress,
          ...(request.raw.socket.localAddress === undefined
            ? {}
            : { localAddress: request.raw.socket.localAddress }),
          trustProxy: false,
        },
        ...(typeof request.headers.authorization === "string"
          ? { authorizationHeader: request.headers.authorization }
          : {}),
        headers: request.headers,
      });
    } catch (error) {
      const mapped = requestFailure(error);
      if (operation.operationId === "chatWithAgent" && mapped.status >= 500) {
        deps.markChatCheckUnavailable(request);
      }
      throw mapped;
    }

    if (
      !admitted ||
      !isNonEmptyString(admitted.externalIdentity?.issuer) ||
      !isNonEmptyString(admitted.externalIdentity?.subject) ||
      !isNonEmptyString(admitted.decisionId) ||
      (admitted.method !== "session" && admitted.method !== "api_key") ||
      admitted.admittedScope?.installationId !== installationId ||
      (admitted.method === "session" &&
        admitted.admittedScope.namespaceId !== undefined &&
        admitted.admittedScope.namespaceId !== params.namespaceId)
    ) {
      await deps.denial(operation, request, "authorization_denial");
      throw dependencyUnavailable();
    }

    admissions.set(request, admitted);
  }

  async function resolveIdentity(
    request: FastifyRequest,
    operation: RequestOperation,
  ): Promise<void> {
    const admitted = admissions.get(request);
    if (!admitted) {
      throw dependencyUnavailable();
    }
    let selected: IAMDriver;
    let identity;
    try {
      selected = selectedIAMDriver();
      identity = await selected.lookupIdentity(
        admitted.method === "api_key" || admitted.method === "agent_workload"
          ? {
              servicePrincipalId: admitted.externalIdentity.subject,
              ...(admitted.admittedScope.namespaceId === undefined
                ? {}
                : { namespaceId: admitted.admittedScope.namespaceId }),
            }
          : {
              issuer: admitted.externalIdentity.issuer,
              subject: admitted.externalIdentity.subject,
            },
      );
    } catch {
      if (operation.operationId === "chatWithAgent") {
        deps.markChatCheckUnavailable(request);
      }
      throw dependencyUnavailable();
    }

    if (
      !identity ||
      (admitted.method === "api_key" || admitted.method === "agent_workload"
        ? identity.kind !== "service_principal" ||
          identity.agentId !==
            (admitted.method === "agent_workload" ? admitted.workload.agentId : undefined) ||
          identity.id !== admitted.externalIdentity.subject ||
          identity.namespaceId !== admitted.admittedScope.namespaceId
        : identity.kind !== "principal" ||
          identity.issuer !== admitted.externalIdentity.issuer ||
          identity.subject !== admitted.externalIdentity.subject)
    ) {
      await deps.denial(operation, request, "authorization_denial");
      throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
    }

    const context: RequestContext = {
      actorId: identity.id,
      ...(admitted.method === "session" && { sessionId: admitted.session.id }),
      issuer: admitted.externalIdentity.issuer,
      subject: admitted.externalIdentity.subject,
      admissionDecisionId: admitted.decisionId,
      operation,
    };
    contexts.set(request, context);
    if (admitted.method === "agent_workload") {
      const params = request.params as Record<string, unknown>;
      if (
        params.namespaceId !== admitted.admittedScope.namespaceId ||
        params.agentId !== admitted.workload.agentId
      ) {
        await deps.denial(operation, request, "authorization_denial", context);
        throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
      }
    }
    if (
      admitted.method === "api_key" &&
      operation.operationId !== "chatWithAgent" &&
      admitted.admittedScope.namespaceId !== undefined &&
      admitted.admittedScope.namespaceId !== (request.params as Record<string, unknown>).namespaceId
    ) {
      await deps.denial(operation, request, "authorization_denial", context);
      // Names only the key's own Namespace, never the requested one (finding D763).
      throw failure(
        403,
        "FORBIDDEN",
        `This service key works only in Namespace ${admitted.admittedScope.namespaceId}; this request is outside it. Ask an Installation administrator to run it.`,
      );
    }
  }

  /**
   * Preset and Configuration writes accept about 6 MiB; policy preview/save/apply accept 32 MiB.
   * These routes exceed the general body limit. Prompt writes also check authorization
   * before parsing administrator instructions. Each check needs only the path and caller,
   * so it runs here, in onRequest, before the body is read. A caller
   * without the grant gets the same 403 or 404 and audit row as when the check ran in the
   * handler, and the controller never buffers the body. The handler repeats the check in its
   * transaction, with the Secret binding checks that need the body.
   */
  async function authorizeBeforeBody(request: FastifyRequest, operation: OccApiRoute) {
    const context = contexts.get(request);
    if (!context) {
      throw dependencyUnavailable();
    }
    const controller = deps.getController();
    if (!controller) {
      throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
    }
    const params = request.params as Record<string, string>;
    if (requiresInstallationAdminBeforeBody(operation)) {
      await requireInstallationAdmin(request, operation, context);
      return;
    }
    if (writesSandboxPolicy(operation)) {
      if (!isSandboxFacet(params.facet)) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      await controller.authorizeAgentSandboxPolicyWrite(
        context.actorId,
        params.namespaceId!,
        params.agentId!,
        params.facet as SandboxFacet,
        operation.operationId === "applyAgentSandboxPolicy" ? "apply" : "save",
      );
      return;
    }
    if (
      operation.operationId === "createConfiguration" ||
      operation.operationId === "updateConfiguration"
    ) {
      await controller.authorizeConfigurationWrite(
        context.actorId,
        params.namespaceId as string,
        operation.operationId === "updateConfiguration" ? params.configurationId : undefined,
      );
      return;
    }
    await controller.authorizePresetWrite(
      context.actorId,
      params.namespaceId as string,
      operation.operationId === "updatePreset" ? params.presetId : undefined,
    );
  }

  // Each OCC transaction that writes durable authority (an Owner binding or deploy-time grants)
  // holds a session caller's session through COMMIT, as Namespace policy writes do (#2311), so a
  // sign-out or account disable cannot commit in between. Other work runs unchanged.
  function performFenced(
    request: FastifyRequest,
    reply: FastifyReply,
    operation: OccApiRoute,
    perform: (
      request: FastifyRequest,
      reply: FastifyReply,
      operation: OccApiRoute,
    ) => Promise<void>,
  ): Promise<void> {
    const controller = deps.getController();
    const admitted = admissions.get(request);
    if (
      operation.operationId === "chatWithAgent" ||
      controller === undefined ||
      admitted?.method !== "session"
    ) {
      return perform(request, reply, operation);
    }
    const { session } = admitted;
    return controller.withAuthorityFence(
      (unit) => deps.auth.holdSession(unit, session, request),
      () => perform(request, reply, operation),
    );
  }

  return {
    getAdmission: (request) => admissions.get(request),
    getContext: (request) => contexts.get(request),
    selectedIAMDriver,
    requireWorkspaceFileCsrf,
    pluginDiscoveryRequestSignal,
    requireInstallationAdmin,
    installationAdminDecision,
    callerDecision,
    callerMay,
    admit,
    resolveIdentity,
    authorizeBeforeBody,
    performFenced,
  };
}
