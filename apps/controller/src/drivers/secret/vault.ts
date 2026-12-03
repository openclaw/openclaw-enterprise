import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { PrivateSecretRef, PrivateSecretStore } from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  type PlatformStateStore,
  type PrivateSecretReceipt,
  type PrivateSecretReceiptRepository,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import type { VaultPrivateStoreConfiguration } from "./vault-configuration.ts";
import { VaultHTTP, VaultResponseError } from "./vault-http.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function refuse(): never {
  throw new DependencyUnavailableError(
    "Vault custody does not match its committed receipt. Operator investigation is required.",
  );
}

/** Vault owns versioning; the receipt only acknowledges the version committed by OCC. */
export class VaultPrivateSecretStore implements PrivateSecretStore {
  private readonly http: VaultHTTP;
  private readonly configuration: VaultPrivateStoreConfiguration;
  private readonly state: PlatformStateStore;
  private readonly storeId: string;
  private readonly markerId: string;

  private constructor(
    http: VaultHTTP,
    configuration: VaultPrivateStoreConfiguration,
    state: PlatformStateStore,
    secretDriverId: string,
  ) {
    this.http = http;
    this.configuration = configuration;
    this.state = state;
    this.markerId = `token-service-store-identity:${secretDriverId}`;
    this.storeId = hash([
      configuration.origin,
      configuration.namespace ?? "",
      configuration.mount,
      configuration.prefix,
    ]);
  }

  static async create(
    configuration: VaultPrivateStoreConfiguration,
    state: PlatformStateStore,
    secretDriverId: string,
  ): Promise<VaultPrivateSecretStore> {
    if (!state.withPrivateSecretReceipts) {
      throw new DependencyUnavailableError(
        "Vault private custody requires transactional receipt persistence.",
      );
    }
    const store = new VaultPrivateSecretStore(
      await VaultHTTP.create(configuration),
      configuration,
      state,
      secretDriverId,
    );
    await store.settings();
    return store;
  }

  private owner(ref: PrivateSecretRef): string {
    return hash([ref.installationId, ref.id]);
  }

  private path(kind: "data" | "metadata", ref: PrivateSecretRef): string {
    return `${this.configuration.mount}/${kind}/${this.configuration.prefix}/${this.owner(ref)}`;
  }

  private async settings(metadata?: Record<string, unknown>): Promise<void> {
    const mount = await this.http.call("GET", `${this.configuration.mount}/config`);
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
      return await this.http.call("GET", this.path("metadata", ref));
    } catch (error) {
      if (error instanceof VaultResponseError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  private async live(ref: PrivateSecretRef) {
    const metadata = await this.metadata(ref);
    if (
      !metadata ||
      typeof metadata.created_time !== "string" ||
      !metadata.created_time ||
      !Number.isSafeInteger(metadata.current_version) ||
      Number(metadata.current_version) < 1
    ) {
      refuse();
    }
    const result = await this.http.call("GET", this.path("data", ref));
    const version = asRecord(result.metadata);
    const data = asRecord(result.data);
    if (
      !version ||
      !data ||
      !isDeepStrictEqual(data.owner, { installationId: ref.installationId, id: ref.id }) ||
      version.version !== metadata.current_version ||
      version.destroyed !== false ||
      version.deletion_time !== ""
    ) {
      refuse();
    }
    const receipt = { createdAt: metadata.created_time, version: Number(metadata.current_version) };
    return { metadata, data, receipt };
  }

  private receipts<T>(
    write: boolean,
    work: (repository: PrivateSecretReceiptRepository) => Promise<T>,
  ): Promise<T> {
    return this.state.withPrivateSecretReceipts!(write, work);
  }

  private matches(
    actual: PrivateSecretReceipt,
    expected: PrivateSecretReceipt | undefined,
  ): boolean {
    return actual.createdAt === expected?.createdAt && actual.version === expected.version;
  }

  private async write(
    ref: PrivateSecretRef,
    cas: number,
    data: Record<string, unknown>,
    allowCasConflict: true,
  ): Promise<Awaited<ReturnType<VaultPrivateSecretStore["live"]>> | undefined>;
  private async write(
    ref: PrivateSecretRef,
    cas: number,
    data: Record<string, unknown>,
    allowCasConflict?: false,
  ): Promise<Awaited<ReturnType<VaultPrivateSecretStore["live"]>>>;
  private async write(
    ref: PrivateSecretRef,
    cas: number,
    data: Record<string, unknown>,
    allowCasConflict = false,
  ) {
    let result: Record<string, unknown>;
    try {
      result = await this.http.call("POST", this.path("data", ref), {
        options: { cas },
        data: { owner: { installationId: ref.installationId, id: ref.id }, ...data },
      });
    } catch (error) {
      if (allowCasConflict && error instanceof VaultResponseError && error.status === 400) {
        return undefined;
      }
      throw error;
    }
    if (result.version !== cas + 1) {
      refuse();
    }
    const live = await this.live(ref);
    if (
      live.receipt.version !== result.version ||
      !isDeepStrictEqual(live.data, {
        owner: { installationId: ref.installationId, id: ref.id },
        ...data,
      })
    ) {
      refuse();
    }
    await this.settings(live.metadata);
    return live;
  }

  async create(ref: PrivateSecretRef, value: string): Promise<void> {
    const create = async () => {
      const metadata = await this.metadata(ref);
      if (metadata) {
        refuse();
      }
      await this.settings();
      return this.write(ref, 0, { value });
    };
    if (ref.id === this.markerId) {
      await create();
      return;
    }
    await this.receipts(true, async (receipts) => {
      if (await receipts.find(this.storeId, this.owner(ref))) {
        refuse();
      }
      const live = await create();
      await receipts.save(this.storeId, this.owner(ref), live.receipt);
    });
  }

  async withValue<T>(ref: PrivateSecretRef, use: (value: string) => Promise<T>): Promise<T> {
    const read = async (expected?: PrivateSecretReceipt) => {
      const live = await this.live(ref);
      if (
        (ref.id !== this.markerId && !this.matches(live.receipt, expected)) ||
        live.data.retired !== undefined ||
        typeof live.data.value !== "string"
      ) {
        refuse();
      }
      return use(live.data.value);
    };
    return ref.id === this.markerId
      ? read()
      : this.receipts(false, async (receipts) =>
          read(await receipts.find(this.storeId, this.owner(ref))),
        );
  }

  async update(ref: PrivateSecretRef, value: string): Promise<void> {
    await this.replace(ref, value);
  }

  async compareAndSwap(ref: PrivateSecretRef, expected: string, value: string): Promise<boolean> {
    return this.replace(ref, value, expected);
  }

  private async replace(ref: PrivateSecretRef, value: string, expected?: string): Promise<boolean> {
    if (ref.id === this.markerId) {
      refuse();
    }
    return this.receipts(true, async (receipts) => {
      const receipt = await receipts.find(this.storeId, this.owner(ref));
      const live = await this.live(ref);
      if (
        !this.matches(live.receipt, receipt) ||
        typeof live.data.value !== "string" ||
        live.data.retired !== undefined
      ) {
        refuse();
      }
      if (expected !== undefined && live.data.value !== expected) {
        return false;
      }
      await this.settings(live.metadata);
      const next =
        expected !== undefined
          ? await this.write(ref, live.receipt.version, { value }, true)
          : await this.write(ref, live.receipt.version, { value });
      if (!next) {
        return false;
      }
      if (next.receipt.createdAt !== live.receipt.createdAt) {
        refuse();
      }
      await receipts.save(this.storeId, this.owner(ref), next.receipt);
      return true;
    });
  }

  async delete(ref: PrivateSecretRef): Promise<void> {
    if (ref.id === this.markerId) {
      refuse();
    }
    await this.receipts(true, async (receipts) => {
      const receipt = await receipts.find(this.storeId, this.owner(ref));
      if (!receipt) {
        // An uncertain create is an orphan, never an automatically adopted cleanup target.
        if (await this.metadata(ref)) {
          refuse();
        }
        return;
      }
      let live = await this.live(ref);
      await this.settings(live.metadata);
      const retired = isDeepStrictEqual(live.data, {
        owner: { installationId: ref.installationId, id: ref.id },
        retired: true,
      });
      if (
        live.receipt.createdAt !== receipt.createdAt ||
        (retired
          ? ![receipt.version, receipt.version + 1].includes(live.receipt.version)
          : live.receipt.version !== receipt.version)
      ) {
        refuse();
      }
      if (!retired) {
        live = await this.write(ref, receipt.version, { retired: true });
      }
      if (live.receipt.createdAt !== receipt.createdAt) {
        refuse();
      }
      const versions = asRecord(live.metadata.versions);
      if (
        !versions ||
        Object.entries(versions).some(
          ([version, value]) =>
            Number(version) !== live.receipt.version && asRecord(value)?.destroyed !== true,
        )
      ) {
        refuse();
      }
      // Retain the marker acknowledgment for repeat retirement after a lost owner commit.
      await receipts.save(this.storeId, this.owner(ref), live.receipt);
    });
  }
}
