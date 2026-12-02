import { secretOperation } from "./secret-operations.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Agent,
  AgentRevision,
  ComputeDriver,
  HarnessExecutionMode,
  PlatformDriver,
  PlatformSecret,
  PlatformSnapshot,
  Secret,
  SecretDriver,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { ConfigurationHarnessError, ScopeViolationError } from "./errors.ts";

export function selectedPlatformDrivers(
  ids: readonly string[] | undefined,
  drivers: readonly PlatformDriver[],
  mode: HarnessExecutionMode,
  compute: ComputeDriver | undefined,
) {
  if (ids === undefined) {
    return [];
  }
  if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length) {
    throw new ScopeViolationError("Select each Platform Driver once.");
  }
  if (ids.length && (mode !== "dedicated" || !compute?.admitPlatform)) {
    throw new ConfigurationHarnessError("Platform Drivers require a supported dedicated Harness.");
  }
  return ids.map((id) => {
    const driver = drivers.find((candidate) => candidate.id === id);
    if (!driver || typeof id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(id)) {
      throw new ScopeViolationError("The requested Platform Driver is not installed.");
    }
    return driver;
  });
}

export async function resolvePlatformSecret(
  secret: Readonly<Secret>,
  driver: SecretDriver,
  digest: string,
  signal: AbortSignal,
  expectedVersion?: string,
): Promise<PlatformSecret> {
  if (
    driver.id !== secret.driverId ||
    !driver.readCredentialInput ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw new ScopeViolationError("The Platform Secret owner or version is unavailable.");
  }
  const { value, version } = await secretOperation(() =>
    driver.readCredentialInput!({
      secret,
      retention: "none",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      lifetime: {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        deadlineAt: new Date(Date.now() + 10000).toISOString(),
      },
    }),
  );
  const bytes = Buffer.from(value, "base64");
  try {
    if (
      !version ||
      (expectedVersion !== undefined && version !== expectedVersion) ||
      !bytes.length ||
      bytes.toString("base64") !== value ||
      createHash("sha256").update(bytes).digest("hex") !== digest
    ) {
      throw new ScopeViolationError("The Platform Secret does not match the approved version.");
    }
  } finally {
    bytes.fill(0);
  }
  return {
    namespaceId: secret.namespaceId,
    id: secret.id,
    driverId: driver.id,
    backend: secret.backendRef,
    version,
    digest,
  };
}

export async function admitPlatformDrivers(
  agent: Readonly<Agent>,
  revisionId: string,
  drivers: readonly PlatformDriver[],
  compute: ComputeDriver,
  state: PlatformUnitOfWork,
  secretDriver: () => SecretDriver,
): Promise<readonly PlatformSnapshot[]> {
  const scope = { namespaceId: agent.namespaceId, agentId: agent.id, revisionId };
  const snapshots: PlatformSnapshot[] = [];
  for (const driver of selectedPlatformDrivers(
    agent.platformDrivers,
    drivers,
    agent.executionMode,
    compute,
  )) {
    await state.installations.holdPlatformDriver(driver.id, "shared");
    if (await state.installations.findPlatformUninstall(driver.id)) {
      throw new ScopeViolationError("The Platform Driver is uninstalling or uninstalled.");
    }
    const resolved: PlatformSecret[] = [];
    const snapshot = await driver.admit(scope, async (id, digest) => {
      // The installed Driver selects the input under operator policy. Ordinary Agent
      // bindings still require their own Secret grants, even for this same Secret.
      const secret = await state.secrets.lockSecret(agent.namespaceId, id);
      if (!secret || secret.namespaceId !== agent.namespaceId || secret.id !== id) {
        throw new ScopeViolationError("The Platform Secret is unavailable in this Namespace.");
      }
      const source = await resolvePlatformSecret(
        secret,
        secretDriver(),
        digest,
        AbortSignal.timeout(10000),
      );
      resolved.push(source);
      return source;
    });
    if (
      snapshot.id !== driver.id ||
      snapshot.implementation !== driver.implementation ||
      snapshot.namespaceId !== scope.namespaceId ||
      snapshot.agentId !== scope.agentId ||
      snapshot.revisionId !== scope.revisionId ||
      snapshot.runtime.secrets.some(
        ({ source }) => !resolved.some((entry) => isDeepStrictEqual(entry, source)),
      )
    ) {
      throw new ScopeViolationError("The Platform Driver returned an unauthorized contribution.");
    }
    snapshots.push(immutableCopy(snapshot));
  }
  return snapshots;
}

export function revisionPlatformDrivers(
  revision: Readonly<AgentRevision>,
  drivers: readonly PlatformDriver[],
) {
  return (revision.platform ?? []).map((snapshot) => {
    const driver = drivers.find(
      (item) => item.id === snapshot.id && item.implementation === snapshot.implementation,
    );
    if (
      !driver ||
      snapshot.namespaceId !== revision.namespaceId ||
      snapshot.agentId !== revision.agentId ||
      snapshot.revisionId !== revision.id
    ) {
      throw new ScopeViolationError("The Platform Driver or revision owner is unavailable.");
    }
    return { driver, snapshot };
  });
}
