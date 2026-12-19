import { NativeIAMDriver } from "@openclaw-enterprise/iam";
import type { AuditContentSecret } from "@openclaw-enterprise/audit";
import type { Pool } from "pg";
import {
  AgentAuditDisclosureUnavailableError,
  type AgentAuditState,
  type PlatformUnitOfWork,
  type PostgresPlatformState,
} from "@openclaw-enterprise/occ";

interface ChartRuntimeAudit {
  readonly namespace: string;
  readonly release: string;
  readonly endpoint: string;
  readonly listenerPort: number;
}

export const CHART_RUNTIME_AUDIT_CA_PATH = "/etc/openclaw/runtime-audit-ca/ca.crt";
export const CHART_RUNTIME_AUDIT_TLS_DIRECTORY = "/etc/openclaw/runtime-audit-tls";

/** The Helm chart supplies the listener and its exact Kubernetes peer. */
export function chartRuntimeAudit(value: string | undefined): ChartRuntimeAudit | undefined {
  if (value === undefined) {
    return undefined;
  }
  const validPort = (port: unknown): port is number =>
    typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const helmReleaseName = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Object.keys(parsed).length === 4 &&
      "namespace" in parsed &&
      typeof parsed.namespace === "string" &&
      dnsLabel.test(parsed.namespace) &&
      "release" in parsed &&
      typeof parsed.release === "string" &&
      parsed.release.length <= 53 &&
      helmReleaseName.test(parsed.release) &&
      "servicePort" in parsed &&
      validPort(parsed.servicePort) &&
      "listenerPort" in parsed &&
      validPort(parsed.listenerPort)
    ) {
      return {
        namespace: parsed.namespace,
        release: parsed.release,
        endpoint: `https://openclaw-enterprise-runtime-audit.${parsed.namespace}.svc:${parsed.servicePort}/internal/runtime-audit`,
        listenerPort: parsed.listenerPort,
      };
    }
  } catch {
    // Report neither parser details nor the chart's environment value.
  }
  throw new Error("OCC_CHART_RUNTIME_AUDIT must identify the chart's private audit endpoint.");
}

export function postgresAgentAuditState(
  state: PostgresPlatformState,
  requireDisclosureReceipt = false,
): AgentAuditState<PlatformUnitOfWork> {
  return {
    async recordDisclosure(unit, event) {
      if (!requireDisclosureReceipt) {
        return unit.audit.append(event);
      }
      try {
        await state.appendAuditReceipt(unit, event);
      } catch {
        throw new AgentAuditDisclosureUnavailableError();
      }
    },
    deliveryHealth: () => state.auditDelivery.health(),
    cleanupHealth: () => state.auditCleanupHealth(),
    metadataRetention: (unit, installationId, options) =>
      state.auditPolicy(unit).metadataRetention(installationId, options),
    saveMetadataRetention: (unit, installationId, actorId, days) =>
      state.auditPolicy(unit).saveMetadataRetention(installationId, actorId, days),
    recordRetentionChange: (unit, event) => state.appendAuditReceipt(unit, event),
    storageUsage: (unit, installationId) => state.auditPolicy(unit).storageUsage(installationId),
    reportPolicyObservationFailure: (outcome) =>
      outcome === "lost"
        ? state.auditDelivery.recordLoss("AUDIT_POLICY_OBSERVATION_INVALID")
        : state.auditDelivery.recordUnconfirmed("AUDIT_POLICY_OBSERVATION_UNCONFIRMED"),
    observeContent: (event, items, secret) => state.captureObserver.observe(event, items, secret),
    reportContentObservationFailure: () =>
      state.auditDelivery.recordContentLoss("AUDIT_CONTENT_UNAVAILABLE"),
    captureMaximum: (namespaceId) => state.captureObserver.maximum(namespaceId),
    prewarm: async (installationId) => {
      state.startAuditLifecycle();
      await state.captureObserver.start(installationId);
    },
    stopRefresh: () => {
      state.captureObserver.stop();
      state.stopAuditLifecycle();
    },
    wakeLifecycle: () => state.wakeAuditLifecycle(),
    rememberInstallation: (record) => state.captureObserver.rememberInstallation(record),
    rememberNamespace: (namespaceId, policy) =>
      state.captureObserver.rememberNamespace(namespaceId, policy),
    supportsAuthorization: (current, driver, authorize) =>
      current === state && NativeIAMDriver.usesStateForAuthorization(driver, authorize, state),
    transact: (installationId, work) =>
      state.transactWithNativeIAMAuthority(installationId, "read", async (unit) => {
        await state.boundAgentAuditTransaction(unit);
        return work(unit);
      }),
    holdNamespace: (unit, namespaceId) => state.auditPolicy(unit).holdNamespace(namespaceId),
    installationPolicy: (unit, installationId) =>
      state.auditPolicy(unit).installation(installationId),
    saveInstallationPolicy: (unit, installationId, actorId, policy) =>
      state.auditPolicy(unit).saveInstallation(installationId, actorId, policy),
    namespacePolicy: (unit, installationId, namespaceId) =>
      state.auditPolicy(unit).namespace(installationId, namespaceId),
    saveNamespacePolicy: (unit, installationId, namespaceId, actorId, policy) =>
      state.auditPolicy(unit).saveNamespace(installationId, namespaceId, actorId, policy),
    isHumanAndActiveAgent: (unit, principalId, namespaceId, agentId) =>
      state.isHumanAndActiveAgent(unit, principalId, namespaceId, agentId),
    holdResource: (unit, installationId, namespaceId, agentId, mode) =>
      state.holdAgentAuditResource(unit, installationId, namespaceId, agentId, mode),
    historyCoverage: (unit, namespaceId, agentId) =>
      state.agentAuditHistoryCoverage(unit, namespaceId, agentId),
    deletedAgent: (unit, namespaceId, agentId) =>
      state.findDeletedAgentAudit(unit, namespaceId, agentId),
    deletedAgents: (unit, namespaceId, after, limit) =>
      state.listDeletedAgentAudit(unit, namespaceId, after, limit),
    list: (unit, namespaceId, agentId, selection) =>
      state.listAgentAuditInTransaction(unit, namespaceId, agentId, selection),
    findContent: (unit, namespaceId, agentId, auditEventId, ref) =>
      state.findAgentAuditContent(unit, namespaceId, agentId, auditEventId, ref),
    findMessageLink: (unit, namespaceId, agentId, auditEventId) =>
      state.findAgentAuditMessageLink(unit, namespaceId, agentId, auditEventId),
    requestDeletion: (unit, namespaceId, agentId, actorId) =>
      state.requestAgentAuditDeletion(unit, namespaceId, agentId, actorId),
    deletionStatus: (unit, namespaceId, agentId) =>
      state.agentAuditDeletionStatus(unit, namespaceId, agentId),
  };
}

export function controlPlaneAuditEnabled(
  mode: "development" | "production",
  value: string | undefined,
): boolean {
  return auditBoolean("OCC_CONTROL_PLANE_AUDIT_ENABLED", value, mode === "development");
}

export function apiAuditSettings(
  mode: "development" | "production",
  env: Readonly<NodeJS.ProcessEnv>,
) {
  return {
    controlPlaneAuditEnabled: controlPlaneAuditEnabled(mode, env.OCC_CONTROL_PLANE_AUDIT_ENABLED),
    requireDisclosureReceipt: auditBoolean(
      "OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT",
      env.OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT,
      false,
    ),
  };
}

export function resolveAuditContentSecret(
  env: Readonly<NodeJS.ProcessEnv>,
  fallbackAuthSecret: string,
): AuditContentSecret {
  const configured = env.OCC_AUDIT_CONTENT_SECRET;
  const primary = configured === undefined ? fallbackAuthSecret : configured;
  if (configured !== undefined && Buffer.byteLength(primary) < 32) {
    throw new Error("OCC_AUDIT_CONTENT_SECRET must contain at least 32 bytes of secret material.");
  }
  const rawPrevious = env.OCC_AUDIT_CONTENT_PREVIOUS_SECRETS;
  if (rawPrevious === undefined || rawPrevious.trim().length === 0) {
    return primary;
  }
  const previous = rawPrevious
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const entry of previous) {
    if (Buffer.byteLength(entry) < 32) {
      throw new Error(
        "Each entry in OCC_AUDIT_CONTENT_PREVIOUS_SECRETS must contain at least 32 bytes of secret material.",
      );
    }
  }
  return previous.length > 0 ? { primary, previous } : primary;
}

function auditBoolean(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (value === "true" || value === "false") {
    return value === "true";
  }
  throw new Error(`${name} must be true or false.`);
}

export class OpenShellAuditPoolSizeError extends Error {
  constructor() {
    super(
      "OpenShell audit export requires at least two PostgreSQL connections. Set OCC_DATABASE_POOL_MAX to 2 or higher.",
    );
  }
}

export function validateOpenShellAuditPool(pool: Pool): void {
  // The Azure pool may receive its limit as a string from the connection URL.
  const max = Number(pool.options.max);
  if (!Number.isSafeInteger(max) || max < 2) {
    throw new OpenShellAuditPoolSizeError();
  }
}

// A client deadline also covers a connection that stops responding.
export const controlPlaneAuditDatabaseOptions = {
  connectionTimeoutMillis: 15_000,
  query_timeout: 15_000,
} as const;

export const CONTROL_PLANE_AUDIT_WRITE_TIMEOUT_MS = 2_000;
