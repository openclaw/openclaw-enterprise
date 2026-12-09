import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  requireConfiguration,
  type PrivateSecretRef,
  type SecretDriver,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, SecretBackendMissingError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { vaultConfiguration, type VaultSecretDriverConfiguration } from "./vault-configuration.ts";
import { VaultHTTP, VaultResponseError } from "./vault-http.ts";

function refuse(): never {
  throw new DependencyUnavailableError("Vault credential or storage settings are invalid.");
}

export class VaultSecretDriver implements SecretDriver {
  static readonly implementation = "occ/vault-kv-v2";
  static readonly configurationSchema = vaultConfiguration.configurationSchema;
  static readonly validateConfiguration = vaultConfiguration.validateConfiguration;

  readonly capability = "secret" as const;
  readonly implementation = VaultSecretDriver.implementation;
  readonly id: string;
  private client?: Promise<VaultHTTP>;
  private readonly configuration: VaultSecretDriverConfiguration;
  private readonly markerId: string;

  constructor(
    configuration: VaultSecretDriverConfiguration,
    selection: { readonly id?: string } = {},
  ) {
    this.configuration = requireConfiguration(VaultSecretDriver, configuration);
    this.id = selection.id ?? "vault-kv-v2";
    if (!this.id.trim()) {
      throw new DependencyUnavailableError("Vault Secret Driver ID is invalid.");
    }
    this.markerId = `token-service-store-identity:${this.id}`;
  }

  private async call(...args: Parameters<VaultHTTP["call"]>) {
    this.client ??= VaultHTTP.create(this.configuration);
    const client = await this.client;
    return client.call(...args);
  }

  private path(kind: "data" | "metadata", ref: PrivateSecretRef): string {
    const key = createHash("sha256")
      .update(JSON.stringify([ref.installationId, ref.id]))
      .digest("hex");
    return `${this.configuration.mount}/${kind}/${this.configuration.prefix}/${key}`;
  }

  private async settings(metadata?: Record<string, unknown>): Promise<void> {
    const mount = await this.call("GET", `${this.configuration.mount}/config`);
    if (
      mount.cas_required !== true ||
      mount.max_versions !== 1 ||
      mount.delete_version_after !== "0s"
    ) {
      refuse();
    }
    if (
      metadata &&
      ((metadata.max_versions !== 0 && metadata.max_versions !== 1) ||
        metadata.delete_version_after !== "0s")
    ) {
      refuse();
    }
  }

  private async metadata(ref: PrivateSecretRef): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.call("GET", this.path("metadata", ref));
    } catch (error) {
      if (error instanceof VaultResponseError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  private async live(ref: PrivateSecretRef) {
    // KV v2 returns the value and its CAS version in one read.
    const result = await this.call("GET", this.path("data", ref));
    const metadata = asRecord(result.metadata);
    const data = asRecord(result.data);
    const version = metadata?.version;
    if (
      !data ||
      !isDeepStrictEqual(data.owner, { installationId: ref.installationId, id: ref.id }) ||
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      metadata?.destroyed !== false ||
      metadata.deletion_time !== ""
    ) {
      refuse();
    }
    return { data, version };
  }

  private async write(ref: PrivateSecretRef, cas: number, data: Record<string, unknown>) {
    const result = await this.call("POST", this.path("data", ref), {
      options: { cas },
      data: { owner: { installationId: ref.installationId, id: ref.id }, ...data },
    });
    if (result.version !== cas + 1) {
      refuse();
    }
    const metadata = await this.metadata(ref);
    if (!metadata) {
      refuse();
    }
    await this.settings(metadata);
    return metadata;
  }

  async create(ref: PrivateSecretRef, value: string): Promise<void> {
    if (await this.metadata(ref)) {
      refuse();
    }
    await this.settings();
    await this.write(ref, 0, { value });
  }

  async withValue<T>(ref: PrivateSecretRef, use: (value: string) => Promise<T>): Promise<T> {
    if (ref.id === this.markerId) {
      await this.settings();
    }
    const { data } = await this.live(ref);
    if (data.retired !== undefined || typeof data.value !== "string") {
      refuse();
    }
    return use(data.value);
  }

  async update(ref: PrivateSecretRef, value: string): Promise<void> {
    await this.replace(ref, value);
  }

  async compareAndSwap(ref: PrivateSecretRef, expected: string, value: string): Promise<boolean> {
    try {
      return await this.replace(ref, value, expected);
    } catch (error) {
      if (error instanceof VaultResponseError && error.casConflict) {
        return false;
      }
      throw error;
    }
  }

  private async replace(ref: PrivateSecretRef, value: string, expected?: string): Promise<boolean> {
    if (ref.id === this.markerId) {
      refuse();
    }
    const { data, version } = await this.live(ref);
    if (data.retired === true) {
      throw new SecretBackendMissingError("The Vault Secret is retired.");
    }
    if (typeof data.value !== "string" || data.retired !== undefined) {
      refuse();
    }
    if (expected !== undefined && data.value !== expected) {
      return false;
    }
    const metadata = await this.metadata(ref);
    if (!metadata) {
      refuse();
    }
    await this.settings(metadata);
    await this.write(ref, version, { value });
    return true;
  }

  async delete(ref: PrivateSecretRef): Promise<void> {
    if (ref.id === this.markerId) {
      refuse();
    }
    const metadata = await this.metadata(ref);
    if (!metadata) {
      return;
    }
    await this.settings(metadata);
    const { data, version } = await this.live(ref);
    const retired = isDeepStrictEqual(data, {
      owner: { installationId: ref.installationId, id: ref.id },
      retired: true,
    });
    if (!retired && (typeof data.value !== "string" || data.retired !== undefined)) {
      refuse();
    }
    // A lost delete reply can be retried without advancing an existing retirement marker.
    const current = retired ? metadata : await this.write(ref, version, { retired: true });
    const versions = asRecord(current.versions);
    const markerVersion = retired ? version : version + 1;
    if (
      current.current_version !== markerVersion ||
      !versions ||
      Object.entries(versions).some(
        ([key, entry]) => Number(key) !== markerVersion && asRecord(entry)?.destroyed !== true,
      )
    ) {
      refuse();
    }
  }
}
