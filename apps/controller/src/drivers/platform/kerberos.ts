import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  PlatformCheckpoint,
  PlatformDriver,
  PlatformScope,
  PlatformSecret,
  PlatformSnapshot,
} from "@openclaw-enterprise/contracts";
import { PlatformCheckpointError } from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ScopeViolationError } from "@openclaw-enterprise/occ";
import { asRecord, immutableCopy } from "@openclaw-enterprise/utils";

interface Configuration {
  readonly realm: string;
  readonly kdc: string;
  readonly serviceAddress: string;
  readonly servicePort: number;
  readonly companionImage: string;
  readonly approvalsPath: string;
  readonly signingKeyPath: string;
}

interface Approval {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly principal: string;
  readonly secretId: string;
  readonly keytabSha256: string;
}

function exact(value: unknown, fields: readonly string[]) {
  const entry = asRecord(value);
  if (
    !entry ||
    Object.keys(entry).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(entry, key))
  ) {
    throw new Error("The Kerberos configuration has missing or unsupported fields.");
  }
  return entry;
}

function string(value: unknown, pattern: RegExp) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error("The Kerberos configuration contains an invalid value.");
  }
  return value;
}

function configuration(value: unknown): Configuration {
  const fields = exact(value, [
    "realm",
    "kdc",
    "serviceAddress",
    "servicePort",
    "companionImage",
    "approvalsPath",
    "signingKeyPath",
  ]);
  const realm = string(fields.realm, /^[A-Z][A-Z0-9.-]{0,126}$/);
  const kdc = string(fields.kdc, /^[0-9.]+$/);
  const serviceAddress = string(fields.serviceAddress, /^[0-9.]+$/);
  const servicePort = fields.servicePort;
  const companionImage = string(
    fields.companionImage,
    /^[a-z0-9][a-z0-9.\-/:]+@sha256:[a-f0-9]{64}$/,
  );
  const approvalsPath = string(fields.approvalsPath, /^\/[^\0]+$/);
  const signingKeyPath = string(fields.signingKeyPath, /^\/[^\0]+$/);
  if (
    !isIPv4(kdc) ||
    !isIPv4(serviceAddress) ||
    typeof servicePort !== "number" ||
    !Number.isInteger(servicePort) ||
    servicePort < 1 ||
    servicePort > 65535 ||
    !isAbsolute(approvalsPath) ||
    !isAbsolute(signingKeyPath) ||
    approvalsPath === signingKeyPath
  ) {
    throw new Error(
      "Kerberos requires exact IPv4 destinations, a service port, and separate operator files.",
    );
  }
  return { realm, kdc, serviceAddress, servicePort, companionImage, approvalsPath, signingKeyPath };
}

function denied(): never {
  throw new ScopeViolationError(
    "The Kerberos approval for this Agent or keytab version is unavailable.",
  );
}

async function approvals(config: Configuration): Promise<readonly Approval[]> {
  try {
    const [key, document] = await Promise.all([
      readFile(config.signingKeyPath),
      readFile(config.approvalsPath, "utf8"),
    ]);
    try {
      const { bindings, mac } = exact(JSON.parse(document), ["bindings", "mac"]);
      if (
        key.length < 32 ||
        !Array.isArray(bindings) ||
        typeof mac !== "string" ||
        !/^[a-f0-9]{64}$/.test(mac)
      ) {
        return denied();
      }
      const expected = createHmac("sha256", key).update(JSON.stringify(bindings)).digest();
      if (!timingSafeEqual(expected, Buffer.from(mac, "hex"))) {
        return denied();
      }
      const owners = new Set<string>();
      return bindings.map((raw) => {
        const entry = exact(raw, [
          "namespaceId",
          "agentId",
          "principal",
          "secretId",
          "keytabSha256",
        ]);
        const namespaceId = string(entry.namespaceId, /^ns_[a-f0-9-]{36}$/);
        const agentId = string(entry.agentId, /^agt_[a-f0-9-]{36}$/);
        const principal = string(
          entry.principal,
          /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?@[A-Z][A-Z0-9.-]*$/,
        );
        const secretId = string(entry.secretId, /^sec_[a-f0-9-]{36}$/);
        const keytabSha256 = string(entry.keytabSha256, /^[a-f0-9]{64}$/);
        const owner = `${namespaceId}/${agentId}`;
        if (owners.has(owner) || principal.split("@")[1] !== config.realm) {
          return denied();
        }
        owners.add(owner);
        return { namespaceId, agentId, principal, secretId, keytabSha256 };
      });
    } finally {
      key.fill(0);
    }
  } catch {
    // Without an authenticated policy we cannot infer that a binding was removed.
    throw new DependencyUnavailableError("The Kerberos approval policy cannot be verified.");
  }
}

// Compute owns the Pod, Secret copy, and cache. This check needs no operator
// settings, so it remains available after the installed Driver is removed.
export const cleanupKerberos: PlatformDriver["cleanup"] = async (scope, saved, signal) => {
  signal.throwIfAborted();
  if (
    saved.implementation !== "kerberos" ||
    scope.namespaceId !== saved.namespaceId ||
    scope.agentId !== saved.agentId ||
    scope.revisionId !== saved.revisionId
  ) {
    denied();
  }
};

function kerberosDriver(id: string, config: Configuration): PlatformDriver {
  const implementation = "kerberos";
  const root = `/run/oce-platform/${id}`;
  const cache = `${root}/cache`;
  const status = `${root}/status`;
  const privateCache = `${root}/private`;
  const keytab = `${root}/input`;
  const lookup = async (scope: PlatformScope) => {
    const binding = (await approvals(config)).find(
      (row) => row.namespaceId === scope.namespaceId && row.agentId === scope.agentId,
    );
    return binding ?? denied();
  };
  function snapshot(
    scope: PlatformScope,
    binding: Approval,
    secret: PlatformSecret,
  ): PlatformSnapshot {
    const { realm, kdc, serviceAddress, servicePort, companionImage } = config;
    const { principal } = binding;
    const shared = [
      { name: "KRB5CCNAME", value: `FILE:${cache}/tickets` },
      { name: "KRB5_CONFIG", value: `${cache}/krb5.conf` },
    ];
    return immutableCopy({
      id,
      implementation,
      namespaceId: scope.namespaceId,
      agentId: scope.agentId,
      revisionId: scope.revisionId,
      settings: { realm, kdc, principal, serviceAddress, servicePort: String(servicePort) },
      runtime: {
        secrets: [{ source: secret, volume: "input", file: "keytab" }],
        ephemeral: [
          { name: "cache", maxMiB: 2 },
          { name: "private", maxMiB: 2 },
          { name: "status", maxMiB: 1 },
        ],
        mounts: [
          { target: "companion", volume: "input", path: keytab, readOnly: true },
          { target: "companion", volume: "cache", path: cache, readOnly: false },
          { target: "companion", volume: "private", path: privateCache, readOnly: false },
          { target: "harness", volume: "cache", path: cache, readOnly: true, toolReadable: true },
          { target: "companion", volume: "status", path: status, readOnly: false },
          { target: "harness", volume: "status", path: status, readOnly: true },
        ],
        environment: [
          ...shared.map((entry) => ({ ...entry, target: "companion" as const })),
          ...shared.map((entry) => ({ ...entry, target: "harness" as const })),
          { target: "companion", name: "OCE_REALM", value: realm },
          { target: "companion", name: "OCE_KDC", value: kdc },
          { target: "companion", name: "OCE_PRINCIPAL", value: principal },
          { target: "companion", name: "OCE_SERVICE", value: `HTTP/${serviceAddress}@${realm}` },
          { target: "companion", name: "OCE_KEYTAB", value: `${keytab}/keytab` },
          { target: "companion", name: "OCE_PRIVATE", value: privateCache },
          { target: "companion", name: "OCE_CONDITION", value: `${status}/valid` },
        ],
        companion: { image: companionImage, command: ["/usr/local/bin/oce-ticket"] },
        condition: { path: `${status}/valid`, maxAgeSeconds: 8 },
        egress: [
          { address: kdc, port: 88, protocol: "TCP" },
          { address: serviceAddress, port: servicePort, protocol: "TCP", toolDestination: true },
        ],
      },
    });
  }
  const authorize = async (saved: PlatformSnapshot): Promise<PlatformCheckpoint> => {
    let binding: Approval;
    try {
      binding = await lookup(saved);
    } catch (error) {
      return error instanceof ScopeViolationError ? "withdrawn" : "unavailable";
    }
    const secret = saved.runtime.secrets[0]?.source;
    if (
      !secret ||
      secret.namespaceId !== saved.namespaceId ||
      secret.id !== binding.secretId ||
      secret.digest !== binding.keytabSha256 ||
      !isDeepStrictEqual(saved, snapshot(saved, binding, secret))
    ) {
      return "withdrawn";
    }
    return "allowed";
  };
  return Object.freeze({
    id,
    capability: "platform" as const,
    implementation,
    namespaceLifecycleHooks: {
      async ensureNamespace({ namespace, signal }) {
        signal.throwIfAborted();
        // The operator owns the approval store. A Namespace with no grants is valid.
        await approvals(config);
        return { namespaceId: namespace.id, namespaceReady: true };
      },
    },
    async admit(scope, resolve) {
      const binding = await lookup(scope);
      return snapshot(scope, binding, await resolve(binding.secretId, binding.keytabSha256));
    },
    authorize,
    async prepare(namespace, saved, signal) {
      signal.throwIfAborted();
      if (namespace.id !== saved.namespaceId) {
        denied();
      }
      const decision = await authorize(saved);
      if (decision !== "allowed") {
        throw new PlatformCheckpointError(decision);
      }
    },
    async uninstallNamespace({ namespace, signal }) {
      signal.throwIfAborted();
      // Compute releases revision effects first. The approval file and source keytab are operator-owned.
      return { namespaceId: namespace.id, namespaceDeleted: true };
    },
    cleanup: cleanupKerberos,
  } satisfies PlatformDriver);
}

export async function loadPlatformDrivers(raw: unknown): Promise<readonly PlatformDriver[]> {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > 8) {
    throw new Error("drivers.platform must be an array with at most eight entries.");
  }
  const ids = new Set<string>();
  const drivers: PlatformDriver[] = [];
  for (const entry of raw) {
    const fields = exact(entry, ["id", "implementation", "configuration"]);
    const id = string(fields.id, /^[a-z][a-z0-9-]{0,39}$/);
    if (ids.has(id) || fields.implementation !== "kerberos") {
      throw new Error("Platform Driver IDs must be unique and select a supported implementation.");
    }
    ids.add(id);
    const config = configuration(fields.configuration);
    // A restart must still load cleanup handlers when the verifier is offline.
    // Admission, setup, and each execution checkpoint read the policy independently.
    drivers.push(kerberosDriver(id, config));
  }
  return Object.freeze(drivers);
}
