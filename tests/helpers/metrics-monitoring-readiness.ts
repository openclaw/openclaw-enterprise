import { setTimeout as delay } from "node:timers/promises";

import { asRecord } from "../../packages/utils/src/objects.ts";

export type ContainerRole = "server" | "agent" | "grafana";
export type PrometheusStage = "prometheus-up" | "occ-request";
type MonitoringStage = PrometheusStage | "grafana-health" | "grafana-datasource";
type MonitoringReason = "query-error" | "container-exited" | "timeout";
type MonitoringDetails = {
  container?: ContainerRole;
  exitCode?: number;
  lastHttpStatus?: number | undefined;
};
type Container = readonly [role: ContainerRole, name: string];
type InspectContainer = (name: string) => Promise<{ Running: boolean; ExitCode: number }>;

type MonitoringErrorFields = {
  status: number | undefined;
  retryableTransport: boolean;
  diagnosedQueryError: boolean;
};

function errorFields(error: unknown): MonitoringErrorFields {
  const record = asRecord(error);
  const code = asRecord(record?.cause)?.code;
  const name = record?.name;
  const status = record?.httpStatus;
  return {
    status: typeof status === "number" ? status : undefined,
    retryableTransport:
      code === "ECONNREFUSED" ||
      code === "ECONNRESET" ||
      code === "UND_ERR_SOCKET" ||
      name === "TimeoutError" ||
      name === "AbortError",
    diagnosedQueryError: asRecord(record?.openclawCiDiagnostic)?.reason === "query-error",
  };
}

function monitoringFailure(
  stage: MonitoringStage,
  reason: MonitoringReason,
  details: MonitoringDetails = {},
) {
  return Object.assign(new Error(`Monitoring ${stage} failed: ${reason}`), {
    openclawCiDiagnostic: { kind: "metrics-monitoring", stage, reason, ...details },
  });
}

export async function waitForMonitoring(
  stage: MonitoringStage,
  read: () => Promise<unknown>,
  containers: readonly Container[],
  inspectContainer?: InspectContainer,
) {
  const end = Date.now() + 60_000;
  let lastHttpStatus: number | undefined;
  // The deadline is checked after each read, so the last read happens at or past it.
  for (;;) {
    // A detached container can exit before its listener binds; surface that
    // setup failure instead of waiting for a scrape that cannot succeed.
    for (const [role, name] of containers) {
      let state: Awaited<ReturnType<InspectContainer>>;
      try {
        if (!inspectContainer) {
          throw new Error("A container inspector is required");
        }
        state = await inspectContainer(name);
      } catch {
        throw monitoringFailure(stage, "query-error", { container: role, lastHttpStatus });
      }
      if (!state.Running) {
        throw monitoringFailure(stage, "container-exited", {
          container: role,
          exitCode: state.ExitCode,
          lastHttpStatus,
        });
      }
    }
    try {
      if (await read()) {
        return;
      }
    } catch (error) {
      const { status, retryableTransport, diagnosedQueryError } = errorFields(error);
      if (diagnosedQueryError) {
        throw error;
      }
      const serverError = status !== undefined && status >= 500 && status <= 599;
      const datasourceProvisioning =
        stage === "grafana-datasource" && (status === 400 || status === 404);
      if (!retryableTransport && !serverError && !datasourceProvisioning) {
        throw monitoringFailure(stage, "query-error", { lastHttpStatus: status ?? lastHttpStatus });
      }
      lastHttpStatus = status ?? lastHttpStatus;
    }
    if (Date.now() >= end) {
      break;
    }
    await delay(500);
  }
  throw monitoringFailure(stage, "timeout", { lastHttpStatus });
}

async function readMonitoringJson(response: Response, stage: MonitoringStage): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (errorFields(error).retryableTransport && error instanceof Error) {
      throw Object.assign(error, { httpStatus: response.status });
    }
    throw monitoringFailure(stage, "query-error", { lastHttpStatus: response.status });
  }
}

export async function queryPrometheus(
  origin: string,
  stage: PrometheusStage,
  expression: string,
): Promise<unknown[]> {
  const response = await fetch(`${origin}/api/v1/query?query=${encodeURIComponent(expression)}`, {
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) {
    if (response.status < 500) {
      throw monitoringFailure(stage, "query-error", { lastHttpStatus: response.status });
    }
    throw Object.assign(new Error(`Prometheus query returned HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  const body = asRecord(await readMonitoringJson(response, stage));
  const result = asRecord(body?.data)?.result;
  if (body?.status !== "success" || !Array.isArray(result)) {
    throw monitoringFailure(stage, "query-error", { lastHttpStatus: response.status });
  }
  return result;
}

export async function checkGrafanaDatasource(origin: string) {
  const stage = "grafana-datasource";
  const response = await fetch(`${origin}/api/datasources/uid/occ-prometheus/health`, {
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Grafana datasource returned HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  const status = asRecord(await readMonitoringJson(response, stage))?.status;
  if (typeof status !== "string") {
    throw monitoringFailure(stage, "query-error", { lastHttpStatus: response.status });
  }
  return status === "OK";
}

// Picks `count` distinct free ports before any container starts. A port picked
// after a host-network container was started could be one that container has not
// bound yet (finding 1667).
export async function distinctPorts(
  count: number,
  pick: () => Promise<number>,
  attempts = 10 * count,
) {
  const ports = new Set<number>();
  for (let attempt = 0; ports.size < count; attempt += 1) {
    if (attempt >= attempts) {
      throw new Error(`Unable to pick ${count} distinct free ports in ${attempts} attempts.`);
    }
    ports.add(await pick());
  }
  return [...ports];
}

// Prometheus exits with status 1 when its listener cannot bind. Only this cause is
// worth a retry with new ports; any other exit is a real failure.
export function portClash(log: string) {
  return /\baddress already in use\b/i.test(log);
}

// The last lines of a container log, one entry per line. The CI reporter bounds
// each diagnostic from its start, so a whole log in one diagnostic loses the tail,
// which is where an exit reason is.
export function containerLogTail(log: string, count = 15) {
  return log
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .slice(-count);
}
