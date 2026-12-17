import { isAbsolute } from "node:path";
import type { ComputeDriver, SandboxDriver } from "@openclaw-enterprise/contracts";
import type {
  PostgresPlatformState,
  WorkloadAgent,
  WorkloadAssignment,
} from "@openclaw-enterprise/occ";
import { closed, nonempty, object } from "./installation-fields.ts";

const setting = "OCC_AGENT_WORKLOAD";
export const assignmentId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function validSpiffeId(value: string, domain: string): boolean {
  const prefix = `spiffe://${domain}/`;
  return (
    typeof value === "string" &&
    value.length <= 2048 &&
    value.startsWith(prefix) &&
    value
      .slice(prefix.length)
      .split("/")
      .every((part) => /^[a-zA-Z0-9._-]+$/.test(part) && part !== "." && part !== "..")
  );
}

export type AgentWorkloadSettings = ReturnType<typeof agentWorkloadSettings>;

export function agentWorkloadPolicy(raw: string) {
  const cfg = object(JSON.parse(raw), setting);
  closed(
    cfg,
    [
      "origin",
      "trustDomain",
      "listenPort",
      "tlsDirectory",
      "requireBinding",
      "trustedBrokers",
      "tokenLifetimeSeconds",
    ],
    setting,
  );
  const trustDomain = nonempty(cfg.trustDomain, setting);
  const origin = new URL(nonempty(cfg.origin, setting));
  const requireBinding = cfg.requireBinding === undefined ? true : cfg.requireBinding;
  const tokenLifetimeSeconds =
    cfg.tokenLifetimeSeconds === undefined ? 300 : cfg.tokenLifetimeSeconds;
  const brokers = cfg.trustedBrokers === undefined ? [] : cfg.trustedBrokers;
  if (
    !/^[a-z0-9._-]{1,255}$/.test(trustDomain) ||
    origin.protocol !== "https:" ||
    cfg.origin !== origin.origin ||
    typeof requireBinding !== "boolean" ||
    typeof tokenLifetimeSeconds !== "number" ||
    !Number.isInteger(tokenLifetimeSeconds) ||
    tokenLifetimeSeconds < 1 ||
    tokenLifetimeSeconds > 300 ||
    !Array.isArray(brokers) ||
    !brokers.every((id) => validSpiffeId(id, trustDomain))
  ) {
    throw new Error("Invalid Agent workload origin, trust domain or token policy.");
  }
  return {
    caller: { origin: origin.origin, trustDomain, requireBinding },
    cfg,
    tokenLifetimeSeconds,
    trustedBrokers: new Set<string>(brokers),
  };
}

export function agentWorkloadSettings(
  raw: string,
  role: "worker" | "api",
  compute: ComputeDriver,
  sandbox?: SandboxDriver,
) {
  const { caller, cfg, tokenLifetimeSeconds, trustedBrokers } = agentWorkloadPolicy(raw);
  const { trustDomain } = caller;
  const driverIds = [compute, sandbox].flatMap((d) => (d?.workloadIdentity ? [d.id] : []));
  if (driverIds.length === 0) {
    throw new Error(
      "Agent access tokens require a workload identity verifier on the selected driver.",
    );
  }
  const profile = {
    ...caller,
    driverIds,
    tokenLifetimeSeconds,
    trustedBrokers,
  };

  async function verifyExecution(
    state: PostgresPlatformState,
    installationId: string,
    agent: WorkloadAgent,
    signal: AbortSignal,
  ): Promise<WorkloadAssignment | undefined> {
    const { namespaceId, agentId, revisionId, principalId, driverId } = agent;
    const revision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, agentId, revisionId),
    );
    if (
      !revision ||
      revision.servicePrincipalId !== principalId ||
      revision.compute.id !== compute.id ||
      revision.compute.implementation !== compute.implementation
    ) {
      return;
    }
    const driver = revision.sandboxDriverId === undefined ? compute : sandbox;
    if (driver?.id !== driverId || !driver.workloadIdentity) {
      return;
    }
    const proof = await driver.workloadIdentity.verifyExecution({
      installationId,
      revision,
      trustDomain,
      signal,
    });
    signal.throwIfAborted();
    if (!proof) {
      return;
    }
    const {
      assignmentId: id,
      instanceId,
      workloadSpiffeId,
      providerSpiffeId,
      proxySpiffeId,
      brokerSpiffeId,
    } = proof;
    if (
      !assignmentId.test(id) ||
      typeof instanceId !== "string" ||
      !instanceId.trim() ||
      instanceId.length > 1024 ||
      !validSpiffeId(workloadSpiffeId, trustDomain) ||
      [providerSpiffeId, proxySpiffeId, brokerSpiffeId].some(
        (value) =>
          value !== undefined && (!validSpiffeId(value, trustDomain) || value === workloadSpiffeId),
      ) ||
      (proxySpiffeId && (!providerSpiffeId || proxySpiffeId === providerSpiffeId)) ||
      (brokerSpiffeId && (!proxySpiffeId || brokerSpiffeId === proxySpiffeId))
    ) {
      throw new Error("Invalid Agent workload identity evidence.");
    }
    return {
      installationId,
      namespaceId,
      agentId,
      revisionId,
      principalId,
      driverId,
      id,
      instanceId,
      workloadSpiffeId,
      proxySpiffeId: proxySpiffeId ?? null,
      brokerSpiffeId: brokerSpiffeId ?? null,
      providerSpiffeId: providerSpiffeId ?? null,
    };
  }
  if (role === "worker") {
    return { profile, verifyExecution };
  }
  const tlsDirectory = nonempty(cfg.tlsDirectory, setting);
  const port = cfg.listenPort;
  if (
    !isAbsolute(tlsDirectory) ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("Agent access tokens require an absolute TLS directory and a listener port.");
  }
  return { profile, verifyExecution, listener: { port, tlsDirectory } };
}
