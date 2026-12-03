import { isDeepStrictEqual } from "node:util";

import type {
  Secret,
  SecretBackendRef,
  SecretIdentity,
} from "../../packages/contracts/src/index.ts";
import type {
  PrivateSecretRef,
  SecretDriver,
} from "../../packages/contracts/src/drivers/secret/index.ts";

interface TestSecretDriverOptions {
  id?: string;
  createError?: unknown;
  updateError?: unknown;
  deleteError?: unknown;
  resolveError?: unknown;
}

type SecretKey = Pick<SecretIdentity, "namespaceId" | "id">;

type ResolveOverride = (secret: Secret) => SecretBackendRef;

type SecretDriverCall =
  | { operation: "create"; identity: SecretIdentity; value: string }
  | { operation: "update"; secret: Secret; value: string }
  | {
      operation: "compareAndSwap";
      secret: Secret;
      expected: string;
      value: string;
    }
  | { operation: "delete"; secret: Secret }
  | { operation: "withValue"; secret: Secret }
  | { operation: "resolve"; secret: Secret };

interface SecretEntry {
  backendRef: SecretBackendRef | undefined;
  value: string;
}

interface TestSecretControls {
  /** Only Namespace Secret calls. Never copy private custody values into the call log. */
  calls: SecretDriverCall[];
  setResolveOverride(next: ResolveOverride | undefined): void;
  valueFor(secret: SecretKey): string | undefined;
  has(secret: SecretKey): boolean;
}

/** Test-only passive storage; OCC still owns authorization, ownership, and metadata. */
export function createTestSecretDriver(options: TestSecretDriverOptions = {}) {
  const entries = new Map<string, SecretEntry>();
  const calls: SecretDriverCall[] = [];
  let resolveOverride: ResolveOverride | undefined;

  function keyOf(secret: SecretKey | PrivateSecretRef): string {
    return "installationId" in secret
      ? JSON.stringify(["installation", secret.installationId, secret.id])
      : JSON.stringify(["namespace", secret.namespaceId, secret.id]);
  }

  function requireEntry(secret: Secret | PrivateSecretRef): SecretEntry {
    const entry = entries.get(keyOf(secret));
    if (entry === undefined) {
      throw new Error("Secret does not exist.");
    }
    if ("backendRef" in secret && !isDeepStrictEqual(entry.backendRef, secret.backendRef)) {
      throw new Error("Secret backend identity changed.");
    }
    return entry;
  }

  function backendRefFor(identity: SecretKey): SecretBackendRef {
    const namespaceSuffix = identity.namespaceId.replace(/^ns_/, "").replaceAll("_", "-");
    const secretUid = identity.id.replace(/^sec_/, "");
    const objectSuffix = secretUid.replaceAll("-", "").slice(0, 32);
    return Object.freeze({
      namespaceName: `tenant-${namespaceSuffix.slice(0, 56)}`,
      name: `secret-${namespaceSuffix.slice(0, 16)}-${objectSuffix}`,
      key: "value",
      uid: secretUid,
    });
  }

  function clone<T>(value: T): T {
    return structuredClone(value);
  }

  async function create(identity: SecretIdentity, value: string): Promise<SecretBackendRef>;
  async function create(ref: PrivateSecretRef, value: string): Promise<void>;
  async function create(
    identity: SecretIdentity | PrivateSecretRef,
    value: string,
  ): Promise<SecretBackendRef | void> {
    if ("namespaceId" in identity) {
      calls.push({ operation: "create", identity: clone(identity), value });
      if (options.createError !== undefined) {
        throw options.createError;
      }
    }
    const key = keyOf(identity);
    if (entries.has(key)) {
      throw new Error("Secret already exists.");
    }
    const backendRef = "namespaceId" in identity ? backendRefFor(identity) : undefined;
    entries.set(key, { backendRef, value });
    return clone(backendRef);
  }

  const driver = {
    id: options.id ?? "secret-test",
    capability: "secret",
    implementation: "test-passive-secret-storage",
    calls,
    setResolveOverride(next) {
      resolveOverride = next;
    },
    valueFor(secret) {
      return entries.get(keyOf(secret))?.value;
    },
    has(secret) {
      return entries.has(keyOf(secret));
    },
    create,
    async update(secret, value) {
      if ("namespaceId" in secret) {
        calls.push({ operation: "update", secret: clone(secret), value });
        if (options.updateError !== undefined) {
          throw options.updateError;
        }
      }
      requireEntry(secret).value = value;
    },
    async compareAndSwap(secret, expected, value) {
      if ("namespaceId" in secret) {
        calls.push({ operation: "compareAndSwap", secret: clone(secret), expected, value });
        if (options.updateError !== undefined) {
          throw options.updateError;
        }
      }
      const entry = requireEntry(secret);
      if (entry.value !== expected) {
        return false;
      }
      entry.value = value;
      return true;
    },
    async delete(secret) {
      if ("namespaceId" in secret) {
        calls.push({ operation: "delete", secret: clone(secret) });
        if (options.deleteError !== undefined) {
          throw options.deleteError;
        }
      }
      const key = keyOf(secret);
      if (entries.has(key)) {
        requireEntry(secret);
        entries.delete(key);
      }
    },
    async withValue<T>(
      secret: Secret | PrivateSecretRef,
      use: (value: string) => Promise<T>,
    ): Promise<T> {
      if ("namespaceId" in secret) {
        calls.push({ operation: "withValue", secret: clone(secret) });
      }
      return use(requireEntry(secret).value);
    },
    async resolve(secret) {
      calls.push({ operation: "resolve", secret: clone(secret) });
      if (options.resolveError !== undefined) {
        throw options.resolveError;
      }
      if (resolveOverride !== undefined) {
        return clone(resolveOverride(secret));
      }
      requireEntry(secret);
      return clone(secret.backendRef);
    },
  } satisfies SecretDriver & TestSecretControls;

  return driver;
}
