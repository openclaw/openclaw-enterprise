import type { PrivateSecretRef, SecretDriver } from "../../packages/contracts/src/index.ts";

/** Test-only passive storage. OCC owns authorization and logical resource metadata. */
export function createTestSecretDriver(options: { id?: string } = {}): SecretDriver {
  const entries = new Map<string, string>();
  function keyOf(ref: PrivateSecretRef): string {
    return JSON.stringify([ref.installationId, ref.id]);
  }
  function current(ref: PrivateSecretRef): string {
    const value = entries.get(keyOf(ref));
    if (value === undefined) {
      throw new Error("Secret does not exist.");
    }
    return value;
  }

  return {
    id: options.id ?? "secret-test",
    capability: "secret",
    implementation: "test-passive-secret-storage",
    async create(ref, value) {
      const key = keyOf(ref);
      if (entries.has(key)) {
        throw new Error("Secret already exists.");
      }
      entries.set(key, value);
    },
    async update(ref, value) {
      current(ref);
      entries.set(keyOf(ref), value);
    },
    async compareAndSwap(ref, expected, value) {
      if (current(ref) !== expected) {
        return false;
      }
      entries.set(keyOf(ref), value);
      return true;
    },
    async delete(ref) {
      entries.delete(keyOf(ref));
    },
    async withValue(ref, use) {
      return use(current(ref));
    },
  };
}
