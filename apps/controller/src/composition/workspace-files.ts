import { refuseRewrittenIpv4Host } from "../auth/configuration.ts";
import { constants, type BigIntStats } from "node:fs";
import fsPromises from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ComputeDriver } from "@openclaw-enterprise/contracts";
import {
  createNativeWorkspaceFilesAccess,
  type NativeWorkspaceFilesAccess,
} from "../gateway/workspace-files-client.ts";
import { DEVELOPMENT_HARNESS_DESCRIPTOR } from "./production-harness.ts";

const NATIVE_AGENT_ID = "main";
const GATEWAY_API_KEY_MAX_BYTES = 4 * 1024;
const PRINTABLE_NON_SPACE_ASCII = /^[!-~]+$/;
// Filesystems can store file timestamps at coarse granularity; wait until metadata has
// settled past the write window before trusting unchanged stat fields without a reread.
const GATEWAY_API_KEY_SETTLED_MS = 2_000;

interface GatewayApiKeyFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface CachedGatewayApiKey {
  readonly identity: GatewayApiKeyFileIdentity;
  readonly key: string;
}

interface PendingGatewayApiKeyLoad {
  readonly identity: GatewayApiKeyFileIdentity;
  readonly promise: Promise<string>;
}

function validateUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("workspace-files endpoint url must be a valid absolute URL.");
  }
  refuseRewrittenIpv4Host("workspace-files endpoint", value, parsed);
  if (
    parsed.protocol !== "wss:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      "workspace-files endpoint url must be a wss URL without credentials, query, or fragment.",
    );
  }
  return parsed.toString();
}

export function createWorkspaceFilesAccess(
  computeDriver: ComputeDriver,
  apiKeyPath: string,
): NativeWorkspaceFilesAccess {
  validateGatewayApiKeyPath(apiKeyPath);
  const readApiKey = createGatewayApiKeyReader(apiKeyPath);
  return createNativeWorkspaceFilesAccess(async (request) => {
    const endpoint = computeDriver.getGatewayEndpoint?.(request.revision);
    if (endpoint === undefined) {
      return undefined;
    }
    return {
      url: validateUrl(endpoint),
      nativeAgentId: NATIVE_AGENT_ID,
      ...(request.revision.harness.id === DEVELOPMENT_HARNESS_DESCRIPTOR.id &&
      request.revision.harness.mode === "embedded"
        ? { preferSoleNativeAgent: true as const }
        : {}),
      apiKey: await readApiKey(),
    };
  });
}

export function validateGatewayApiKeyPath(path: string): void {
  if (!isAbsolute(path)) {
    throw new Error("OCC_GATEWAY_API_KEY_PATH must identify an absolute mounted-file path.");
  }
}

function fileIdentity(metadata: BigIntStats): GatewayApiKeyFileIdentity {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
  };
}

function sameFileIdentity(
  left: GatewayApiKeyFileIdentity,
  right: GatewayApiKeyFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function isSettledMetadata(metadata: BigIntStats, nowMs: number): boolean {
  return (
    nowMs - Number(metadata.ctimeMs) >= GATEWAY_API_KEY_SETTLED_MS &&
    nowMs - Number(metadata.mtimeMs) >= GATEWAY_API_KEY_SETTLED_MS
  );
}

async function readGatewayApiKeyWithStats(
  path: string,
): Promise<{ readonly key: string; readonly metadata: BigIntStats }> {
  validateGatewayApiKeyPath(path);
  const handle = await fsPromises.open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const openedMetadata = await handle.stat({ bigint: true });
    if (!openedMetadata.isFile()) {
      throw new Error("The configured gateway API key file is invalid.");
    }
    const buffer = Buffer.alloc(GATEWAY_API_KEY_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > GATEWAY_API_KEY_MAX_BYTES) {
      throw new Error("The configured gateway API key file is invalid.");
    }
    const key = buffer.subarray(0, bytesRead).toString("utf8");
    if (!PRINTABLE_NON_SPACE_ASCII.test(key)) {
      throw new Error("The configured gateway API key file is invalid.");
    }
    return { key, metadata: openedMetadata };
  } finally {
    await handle.close();
  }
}

/**
 * Reuse validated key bytes while stat metadata stays unchanged and settled, sharing in-flight
 * loads only for the same settled file generation and failing closed on missing or invalid files.
 */
export function createGatewayApiKeyReader(path: string): () => Promise<string> {
  validateGatewayApiKeyPath(path);
  let cached: CachedGatewayApiKey | undefined;
  let pending: PendingGatewayApiKeyLoad | undefined;
  let loadSeq = 0;

  return async () => {
    const checkedAt = Date.now();
    let metadata: BigIntStats;
    try {
      metadata = await fsPromises.stat(path, { bigint: true });
    } catch (error) {
      loadSeq += 1;
      cached = undefined;
      pending = undefined;
      throw error;
    }
    const identity = fileIdentity(metadata);
    const settled = metadata.isFile() && isSettledMetadata(metadata, checkedAt);
    if (settled && cached !== undefined && sameFileIdentity(cached.identity, identity)) {
      return cached.key;
    }
    if (settled && pending !== undefined && sameFileIdentity(pending.identity, identity)) {
      return pending.promise;
    }
    const seq = ++loadSeq;
    const promise = (async () => {
      try {
        const loaded = await readGatewayApiKeyWithStats(path);
        // Judge settlement against checkedAt captured before the load and never let an older
        // superseded load overwrite a newer rotation's cached entry.
        if (loadSeq === seq) {
          cached = isSettledMetadata(loaded.metadata, checkedAt)
            ? { identity: fileIdentity(loaded.metadata), key: loaded.key }
            : undefined;
        }
        return loaded.key;
      } catch (error) {
        if (loadSeq === seq) {
          cached = undefined;
        }
        throw error;
      }
    })();
    const entry: PendingGatewayApiKeyLoad = { identity, promise };
    if (settled) {
      pending = entry;
    }
    const clearPending = () => {
      if (pending === entry) {
        pending = undefined;
      }
    };
    promise.then(clearPending, clearPending);
    return promise;
  };
}

export async function readWorkspaceFilesApiKey(path: string): Promise<string> {
  return (await readGatewayApiKeyWithStats(path)).key;
}

export async function validateWorkspaceFilesApiKeyPath(path: string): Promise<void> {
  try {
    await readWorkspaceFilesApiKey(path);
  } catch {
    throw new Error("The configured gateway API key file is unavailable or invalid.");
  }
}
