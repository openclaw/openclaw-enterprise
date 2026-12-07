import { NativeIAMDriver } from "@openclaw-enterprise/iam";
import type { Pool } from "pg";
import type {
  AgentAuditState,
  PlatformUnitOfWork,
  PostgresPlatformState,
} from "@openclaw-enterprise/occ";
import { gatewayRuntimeAuditCollection } from "../drivers/compute/kubernetes/index.ts";
import type { GatewayRuntimeAuditWriter } from "../http/runtime-audit.ts";

interface ChartRuntimeAudit {
  readonly namespace: string;
  readonly release: string;
  readonly endpoint: string;
  readonly listenerPort: number;
  readonly toolDelivery?: "none" | "async" | "require_ack";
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
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("Invalid runtime audit configuration.");
    }
    const toolDelivery = "toolDelivery" in parsed ? parsed.toolDelivery : undefined;
    if (
      Object.keys(parsed).length === (toolDelivery === undefined ? 4 : 5) &&
      (toolDelivery === undefined ||
        toolDelivery === "none" ||
        toolDelivery === "async" ||
        toolDelivery === "require_ack") &&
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
        ...(toolDelivery !== undefined && { toolDelivery }),
      };
    }
  } catch {
    // Report neither parser details nor the chart's environment value.
  }
  throw new Error("OCC_CHART_RUNTIME_AUDIT must identify the chart's private audit endpoint.");
}

export function postgresGatewayRuntimeAuditWriter(
  state: PostgresPlatformState,
): GatewayRuntimeAuditWriter {
  return { state, collection: gatewayRuntimeAuditCollection };
}

export function postgresAgentAuditState(
  state: PostgresPlatformState,
): AgentAuditState<PlatformUnitOfWork> {
  return {
    supportsAuthorization: (current, driver, authorize) =>
      current === state && NativeIAMDriver.usesStateForAuthorization(driver, authorize, state),
    transact: (installationId, work) =>
      state.transactWithNativeIAMAuthority(installationId, "read", async (unit) => {
        await state.boundAgentAuditTransaction(unit);
        return work(unit);
      }),
    holdResource: (unit, installationId, namespaceId, agentId) =>
      state.holdAgentAuditResource(unit, installationId, namespaceId, agentId),
    list: (unit, namespaceId, agentId, selection) =>
      state.listAgentAuditInTransaction(unit, namespaceId, agentId, selection),
    findMessageLink: (unit, namespaceId, agentId, auditEventId) =>
      state.findAgentAuditMessageLink(unit, namespaceId, agentId, auditEventId),
  };
}

export function controlPlaneAuditEnabled(
  mode: "development" | "production",
  value: string | undefined,
): boolean {
  if (value === undefined) {
    return mode === "development";
  }
  if (value === "true" || value === "false") {
    return value === "true";
  }
  throw new Error("OCC_CONTROL_PLANE_AUDIT_ENABLED must be true or false.");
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
