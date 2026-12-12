import { dirname, join } from "node:path";
import { createSecureContext } from "node:tls";
import type { Clock } from "../../drivers/repo/access/backend-contracts.ts";
import type { LoadedConfiguration } from "./contracts.ts";
import { record, string, validateServiceConfig } from "../../drivers/repo/access/configuration.ts";
import { isCanonicalUnixSocketPath } from "../../drivers/repo/access/client-contracts.ts";
import {
  GITHUB_REPOSITORY_REGISTRY_MAX_BYTES,
  validateGitHubRepositoryRegistry,
} from "../../drivers/repo/github/access/registry.ts";
import { isGitHubProfile } from "../../drivers/repo/github/access/types.ts";
import { createPreparedGitHubRegistryFactory } from "../../drivers/repo/github/access/warm-registry-factory.ts";
import { loadPublicCa } from "./public-ca.ts";
import { readProtectedFile } from "./protected-file.ts";

export const inputLimits = Object.freeze({
  "config.json": 262144,
  "tls.crt": 131072,
  "tls.key": 65536,
});

export const preparedAuthority = "github-prepared-git-registry";

export class RetiredGitHubAuthorityError extends Error {
  constructor(kind: "github-token" | "github-app") {
    super(
      kind === "github-token"
        ? "GitHub development token mode is retired. Use prepared GitHub App access."
        : "GitHub App signing gateway retired: stop admissions and drain accepted work on its original owner before switching; configure the worker Token Service and prepared Git delivery. Do not transfer keys or replay uncertain work.",
    );
  }
}

export function requirePreparedBackend(kind: unknown): void {
  if (kind === "github-app" || kind === "github-app-registry") {
    throw new RetiredGitHubAuthorityError("github-app");
  }
  if (kind === "github-token") {
    throw new RetiredGitHubAuthorityError("github-token");
  }
  if (kind !== preparedAuthority) {
    throw new Error("invalid-configuration");
  }
}

async function readProtected(path: string, maximum: number, privateFile = true): Promise<Buffer> {
  const result = await readProtectedFile(path, maximum, privateFile);
  if (!result.ok) {
    throw new Error("invalid-configuration");
  }
  return result.bytes;
}

export async function loadConfiguration(path: string, clock: Clock): Promise<LoadedConfiguration> {
  let raw: Buffer | undefined;
  let registryBytes: Buffer | undefined;
  let cert: Buffer | undefined;
  let tlsKey: Buffer | undefined;
  try {
    raw = await readProtected(path, inputLimits["config.json"]);
    const input: unknown = JSON.parse(raw.toString("utf8"));
    const root = record(input);
    const backendInput = record(root.backend);
    requirePreparedBackend(backendInput.kind);
    const config = validateServiceConfig(root);
    if (!config.sessionPolicy.allowedProfiles.every(isGitHubProfile)) {
      throw new Error("invalid-configuration");
    }
    if (
      Object.keys(backendInput).some(
        (key) =>
          ![
            "kind",
            "backendId",
            "registryFile",
            "socketPath",
            "gitOrigin",
            "apiOrigin",
            "gitCaFile",
          ].includes(key),
      )
    ) {
      throw new Error("invalid-configuration");
    }
    registryBytes = await readProtected(
      string(backendInput.registryFile),
      GITHUB_REPOSITORY_REGISTRY_MAX_BYTES,
      false,
    );
    const registry = validateGitHubRepositoryRegistry(
      JSON.parse(registryBytes.toString("utf8")),
      string(backendInput.backendId),
    );
    // Native sessions consume prepared material; installation-wide access uses the protected proxy.
    if (registry.installationAccess !== undefined) {
      throw new Error("installation-access-requires-protected-credential-proxy");
    }
    if (config.sessionPolicy.maximumDurationSeconds > registry.maximumDurationSeconds) {
      throw new Error("invalid-configuration");
    }
    const socketPath =
      backendInput.socketPath === undefined
        ? join(dirname(config.gateway.controlSocket), "prepared-git-use.sock")
        : string(backendInput.socketPath);
    if (
      !isCanonicalUnixSocketPath(socketPath) ||
      socketPath === config.gateway.controlSocket ||
      socketPath === join(dirname(config.gateway.controlSocket), "receipt.sock")
    ) {
      throw new Error("invalid-configuration");
    }
    // Optional private GitHub origin and its operator-mounted public CA.
    // Neither value is accepted from repository clients or from a Git request.
    const origin =
      backendInput.gitOrigin === undefined ? {} : { gitOrigin: string(backendInput.gitOrigin) };
    const upstreamCa =
      backendInput.gitCaFile === undefined
        ? undefined
        : await loadPublicCa(string(backendInput.gitCaFile));
    const apiOrigin =
      backendInput.apiOrigin === undefined ? {} : { apiOrigin: string(backendInput.apiOrigin) };
    const gateway = record(root.gateway);
    cert = await readProtected(string(gateway.tlsCertFile), inputLimits["tls.crt"], false);
    tlsKey = await readProtected(string(gateway.tlsKeyFile), inputLimits["tls.key"]);
    const tls = { cert, key: tlsKey };
    createSecureContext({ ...tls, minVersion: "TLSv1.2" });
    const factory = createPreparedGitHubRegistryFactory({
      gatewayOrigin: config.gateway.publicOrigin,
      limits: config.limits,
      clock,
      registry,
      socketPath,
      ...origin,
      ...apiOrigin,
    });
    return Object.freeze({
      config,
      tls: Object.freeze(tls),
      factory,
      trustedUpstreamOrigins: factory.trustedUpstreamOrigins,
      ...(upstreamCa === undefined ? {} : { upstreamCa }),
      close() {
        tls.cert.fill(0);
        tls.key.fill(0);
      },
    });
  } catch (error) {
    cert?.fill(0);
    tlsKey?.fill(0);
    if (error instanceof RetiredGitHubAuthorityError) {
      throw error;
    }
    // eslint-disable-next-line preserve-caught-error -- Input failures must not expose credentials or private file paths.
    throw new Error("invalid-configuration");
  } finally {
    raw?.fill(0);
    registryBytes?.fill(0);
  }
}
