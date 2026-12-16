import { isAbsolute } from "node:path";
import { isImmutableRuntimeImage } from "../drivers/compute/kubernetes/replacement-runtime.ts";
import { isKubernetesNamespaceName } from "../drivers/compute/kubernetes/resource-name.ts";
import { closed, nonempty, object } from "./installation-fields.ts";

const setting = "OCC_AGENT_WORKLOAD";

function port(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${setting} requires a valid TCP port.`);
  }
  return value;
}

function domain(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 253 ||
    !value.split(".").every(isKubernetesNamespaceName)
  ) {
    throw new Error(`${setting} requires a lowercase DNS name.`);
  }
  return value;
}

export function agentWorkloadSettings(raw: string, role: "worker" | "api", workloadImage: string) {
  const cfg = object(JSON.parse(raw), setting);
  closed(
    cfg,
    ["host", "port", "trustDomain", "gatewayId", "supervisorImage", "listenPort", "tlsDirectory"],
    setting,
  );
  const gatewayId = nonempty(cfg.gatewayId, setting);
  if (!isKubernetesNamespaceName(gatewayId) || gatewayId.length > 33) {
    throw new Error("OCC_AGENT_WORKLOAD requires a managed OpenShell gateway ID.");
  }
  const supervisorImage = nonempty(cfg.supervisorImage, setting);
  if (!isImmutableRuntimeImage(supervisorImage) || !isImmutableRuntimeImage(workloadImage)) {
    throw new Error("OCC_AGENT_WORKLOAD requires Agent and supervisor images pinned by digest.");
  }
  const profile = {
    host: domain(cfg.host),
    port: port(cfg.port),
    trustDomain: domain(cfg.trustDomain),
    gatewayId,
    workloadImage,
    supervisorImage,
  };
  if (role === "worker") {
    return { profile };
  }
  const tlsDirectory = nonempty(cfg.tlsDirectory, setting);
  if (!isAbsolute(tlsDirectory)) {
    throw new Error("OCC_AGENT_WORKLOAD requires an absolute TLS directory.");
  }
  return { profile, listener: { port: port(cfg.listenPort), tlsDirectory } };
}
