import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Backend,
  CredentialSource,
  Namespace,
  OAuthCredentialSource,
  ResolvedCredential,
  StaticCredentialSource,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  SOURCE_ID_LABEL,
  openShellCredentialProfile,
  openShellOwnedBy,
  openShellProviderName,
  openShellSourceCredentialEnvironment,
  openShellStaticCredentialProfileVersion,
  openShellWorkspaceName,
  ownedOpenShellWorkspace,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import type {
  OpenShellGatewayClient,
  OpenShellProfileCredentialRefresh,
  OpenShellProviderProfile,
  OpenShellProviderRefreshConfig,
  OpenShellProviderResponse,
  OpenShellStoredProviderProfile,
} from "../../../backends/openshell/gateway-client.ts";

import {
  checkRenewableProfile,
  nativeRefreshStatus,
  refreshDeclaration,
  requireRefreshSupport,
} from "./refresh.ts";

const namespaceLabel = "openclaw.dev/namespace-id";
const tokenServiceLabel = "openclaw.dev/token-service";
const deliveryLabel = "openclaw.dev/credential-proxy-delivery";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface OpenShellNativeProvider {
  readonly workspace: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly id: string;
  readonly resourceVersion: string;
  readonly profileVersion: string;
}

/** An existing Source may predate storage of the Workspace name. Both IDs are mandatory. */
export interface StoredProvider {
  readonly namespace: Readonly<Namespace>;
  readonly source: StaticCredentialSource | OAuthCredentialSource;
  readonly workspaceId: string;
  readonly providerId: string;
}

type SourceIdentity = Pick<CredentialSource, "id" | "namespaceId" | "type">;

export type ProviderIdentity = {
  readonly workspace: string;
  readonly workspaceId: string;
  readonly providerId: string;
  readonly profileVersion?: string;
};

export type ProviderEnrollment =
  | { readonly source: Omit<StaticCredentialSource, "createdAt">; readonly credential: string }
  | {
      readonly source: OAuthCredentialSource;
      readonly credential: string;
      readonly expiresAt: string;
      readonly refreshFor: (workspace: string) => Promise<OpenShellProviderRefreshConfig>;
    };

interface SourceWorkspace {
  readonly client: OpenShellGatewayClient;
  readonly workspace: string;
  readonly workspaceId: string;
}

export function ownershipConflict(): never {
  throw new ResourceStateConflictError(
    "The native credential does not match its OpenShell Workspace, Provider, or Source.",
  );
}

interface StoreOptions {
  readonly driverId: string;
  readonly backend: Backend<OpenShellGateway>;
  readonly storeIdentity: string;
  readonly resolveNamespace: (namespace: Readonly<Namespace>) => Promise<Readonly<Namespace>>;
}

/** Verify the store, Workspace, Provider and profile identities at every native operation. */
export class OpenShellProviderStore {
  private readonly options: StoreOptions;
  constructor(options: StoreOptions) {
    this.options = options;
  }
  static async readStoreIdentity(
    backend: Backend<OpenShellGateway>,
    signal: AbortSignal,
  ): Promise<string> {
    const client = backend.client.clientForNamespace("");
    const [workspace, info] = await Promise.all([
      client.getWorkspace("default", signal),
      client.getGatewayInfo?.(signal),
    ]);
    const extensions = Array.isArray(info?.extensions) ? info.extensions : [];
    const credentialDrivers = extensions.map(asRecord).filter((extension) => {
      const kind = extension?.kind;
      return kind === 2 || kind === "EXTENSION_KIND_CREDENTIAL_DRIVER";
    });
    const credentialStore = credentialDrivers[0];
    if (
      workspace?.name !== "default" ||
      !workspace.id ||
      !uuid.test(workspace.id) ||
      (workspace.phase !== "WORKSPACE_PHASE_ACTIVE" && workspace.phase !== 1) ||
      credentialDrivers.length !== 1 ||
      credentialStore?.configured_name !== "openshell-driver-db-credstore" ||
      credentialStore.implementation_name !== "openshell/openshell-driver-db-credstore"
    ) {
      throw new DependencyUnavailableError(
        "The OpenShell TokenService preview requires the Gateway's local credential store.",
      );
    }
    // The Gateway persists this undeletable Workspace in the same database as local Providers.
    return workspace.id;
  }

  private labels(source: SourceIdentity): Readonly<Record<string, string>> {
    return {
      [MANAGED_BY_LABEL]: MANAGED_BY,
      [SOURCE_ID_LABEL]: source.id,
      [namespaceLabel]: source.namespaceId,
      [tokenServiceLabel]: this.options.driverId,
    };
  }

  private profile(
    source: SourceIdentity,
    refresh?: OpenShellProfileCredentialRefresh,
  ): OpenShellProviderProfile {
    return openShellCredentialProfile({
      id: openShellProviderName(source.id),
      displayName: refresh
        ? "OpenClaw Enterprise renewable credential"
        : "OpenClaw Enterprise static credential",
      environment: openShellSourceCredentialEnvironment(source.id),
      annotations: this.labels(source),
      ...(refresh && { refresh }),
    });
  }

  private staticProfile(
    profile: OpenShellStoredProviderProfile | undefined,
    source: SourceIdentity,
  ): OpenShellStoredProviderProfile {
    if (
      !profile ||
      openShellStaticCredentialProfileVersion(profile, this.profile(source)) === undefined
    ) {
      throw new ResourceStateConflictError(
        "The OpenShell Source profile uses an unsupported credential format. Enroll a new Source.",
      );
    }
    return profile;
  }

  private ownedProfile(
    profile: OpenShellStoredProviderProfile | undefined,
    source: SourceIdentity,
  ): OpenShellStoredProviderProfile {
    if (
      !profile ||
      profile.id !== openShellProviderName(source.id) ||
      !/^[1-9]\d*$/.test(profile.resourceVersion) ||
      !isDeepStrictEqual(profile.annotations, this.labels(source))
    ) {
      ownershipConflict();
    }
    return profile;
  }

  async checkStore(signal: AbortSignal) {
    const storeIdentity = await OpenShellProviderStore.readStoreIdentity(
      this.options.backend,
      signal,
    );
    if (storeIdentity !== this.options.storeIdentity) {
      throw new DependencyUnavailableError("The OpenShell TokenService store changed.");
    }
  }

  private async lookupWorkspace(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
    originalName?: string,
  ) {
    signal.throwIfAborted();
    await this.checkStore(signal);
    const placed = await this.options.resolveNamespace(namespace);
    if (placed.id !== namespace.id || placed.status !== namespace.status) {
      ownershipConflict();
    }
    const workspace = openShellWorkspaceName(placed);
    if (originalName !== undefined && workspace !== originalName) {
      ownershipConflict();
    }
    const client = this.options.backend.client.clientForNamespace(workspace);
    const found = await client.getWorkspace(workspace, signal);
    if (!found) {
      // Only retirement has the saved name needed to confirm absence. Older Sources
      // recorded just the ID, so they still need a matching Workspace.
      if (originalName === undefined) {
        ownershipConflict();
      }
      return undefined;
    }
    const owned = ownedOpenShellWorkspace(found, workspace, namespace.id, expectedId);
    if (!owned) {
      ownershipConflict();
    }
    return { client, workspace, ...owned };
  }

  async workspaceFor(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
    purpose: "use" | "withdrawal" = "use",
  ): Promise<SourceWorkspace> {
    const placed = await this.lookupWorkspace(namespace, signal, expectedId);
    if (!placed || (!placed.active && purpose !== "withdrawal")) {
      ownershipConflict();
    }
    return placed;
  }

  private async sourceWorkspace(
    namespace: Readonly<Namespace>,
    source: SourceIdentity,
    signal: AbortSignal,
    expectedId?: string,
  ) {
    const placed = await this.workspaceFor(namespace, signal, expectedId);
    if (source.type === "static") {
      return placed;
    }
    if (!(await placed.client.hasNoWorkspaceMembers?.(placed.workspace, signal))) {
      throw new ResourceStateConflictError(
        "Native renewal requires an exclusively managed Workspace.",
      );
    }
    return placed;
  }

  private ownedProvider(
    provider: OpenShellProviderResponse | undefined,
    source: SourceIdentity,
    workspace: string,
    expectedId?: string,
  ): OpenShellProviderResponse & { readonly id: string } {
    if (
      !provider ||
      !isNonEmptyString(provider.id) ||
      (expectedId !== undefined && provider.id !== expectedId) ||
      provider.name !== openShellProviderName(source.id) ||
      provider.workspace !== workspace ||
      provider.profileWorkspace !== workspace ||
      !openShellOwnedBy(provider, source.id) ||
      provider.labels[namespaceLabel] !== source.namespaceId ||
      provider.labels[tokenServiceLabel] !== this.options.driverId ||
      provider.labels[deliveryLabel] !== undefined ||
      !/^[1-9]\d*$/.test(provider.resourceVersion)
    ) {
      ownershipConflict();
    }
    return { ...provider, id: provider.id };
  }

  /** Keep the save inside the cleanup scope in case OCC rejects the new Source. */
  async create(
    namespace: Readonly<Namespace>,
    input: ProviderEnrollment,
    saveIdentity: (backendRef: ProviderIdentity) => Promise<CredentialSource>,
    signal: AbortSignal,
  ) {
    const { source, credential } = input;
    const { client, workspace, workspaceId } = await this.sourceWorkspace(
      namespace,
      source,
      signal,
    );
    let refresh: OpenShellProviderRefreshConfig | undefined;
    if ("refreshFor" in input) {
      requireRefreshSupport(client);
      refresh = await input.refreshFor(workspace);
    }
    const key = openShellSourceCredentialEnvironment(source.id);
    const profile = this.profile(source, refresh && refreshDeclaration(refresh));
    const name = profile.id;
    await client.importProviderProfile(workspace, profile, signal);
    const stored = await client.getProviderProfile(workspace, name, signal);
    const owned = refresh ? this.ownedProfile(stored, source) : this.staticProfile(stored, source);
    const profileVersion = owned.resourceVersion;
    let providerId: string | undefined;
    try {
      if (refresh) {
        checkRenewableProfile(owned, key, refresh);
      }
      await this.sourceWorkspace(namespace, source, signal, workspaceId);
      // TODO: Require the Workspace and profile identity on create when OpenShell #5931 ships.
      const created = this.ownedProvider(
        await client.createProvider(
          {
            workspace,
            name,
            type: name,
            labels: this.labels(source),
            credentials: { [key]: credential },
            ...("expiresAt" in input && { credentialExpirationTimes: { [key]: input.expiresAt } }),
          },
          signal,
        ),
        source,
        workspace,
      );
      providerId = created.id;
      await this.sourceWorkspace(namespace, source, signal, workspaceId);
      if (refresh) {
        this.ownedProvider(
          await client.getProvider(workspace, name, signal),
          source,
          workspace,
          providerId,
        );
      }
      return await saveIdentity({
        workspace,
        workspaceId,
        providerId,
        ...(refresh && { profileVersion }),
      });
    } catch (error) {
      if ("refreshFor" in input) {
        await this.discardEnrollment(
          namespace,
          input.source,
          workspaceId,
          profileVersion,
          providerId,
        );
      }
      throw error;
    }
  }

  /** Renewal management and withdrawal must work even when the credential is unusable. */
  private async verifiedProvider(
    saved: StoredProvider,
    signal: AbortSignal,
    purpose: "use" | "withdrawal" = "use",
  ) {
    const { namespace, source, workspaceId, providerId } = saved;
    const { client, workspace } =
      purpose === "withdrawal"
        ? await this.workspaceFor(namespace, signal, workspaceId, "withdrawal")
        : await this.sourceWorkspace(namespace, source, signal, workspaceId);
    const name = openShellProviderName(source.id);
    const stored = await client.getProviderProfile(workspace, name, signal);
    const profile =
      purpose === "withdrawal" || source.type !== "static"
        ? this.ownedProfile(stored, source)
        : this.staticProfile(stored, source);
    const profileVersion = profile.resourceVersion;
    if (purpose !== "withdrawal" && source.type !== "static") {
      if (profileVersion !== source.backendRef?.profileVersion) {
        ownershipConflict();
      }
      checkRenewableProfile(profile, openShellSourceCredentialEnvironment(source.id));
    }
    const current = this.ownedProvider(
      await client.getProvider(workspace, name, signal),
      source,
      workspace,
      providerId,
    );
    const provider: OpenShellNativeProvider = {
      workspace,
      workspaceId,
      name,
      id: current.id,
      resourceVersion: current.resourceVersion,
      profileVersion,
    };
    return { client, profile, provider };
  }

  async updateStatic(saved: StoredProvider, credential: string | undefined, signal: AbortSignal) {
    const { source } = saved;
    if (source.type !== "static") {
      throw new ResourceStateConflictError("Only a ready static Source can be updated.");
    }
    const { client, provider: current } = await this.verifiedProvider(saved, signal);
    if (credential === undefined) {
      return undefined;
    }
    if (!client.updateProviderCredentialsConditionally) {
      ownershipConflict();
    }
    // TODO: Require the registered Provider ID on update when OpenShell #5931 ships.
    const rotated = this.ownedProvider(
      await client.updateProviderCredentialsConditionally(
        {
          workspace: current.workspace,
          name: current.name,
          type: current.name,
          labels: this.labels(source),
          credentials: { [openShellSourceCredentialEnvironment(source.id)]: credential },
        },
        current.resourceVersion,
        signal,
      ),
      source,
      current.workspace,
      current.id,
    );
    const { provider: observed } = await this.verifiedProvider(saved, signal);
    if (
      observed.resourceVersion !== rotated.resourceVersion ||
      BigInt(rotated.resourceVersion) <= BigInt(current.resourceVersion) ||
      observed.profileVersion !== current.profileVersion
    ) {
      ownershipConflict();
    }
    return rotated.resourceVersion;
  }

  private async renewableProvider(saved: StoredProvider, signal: AbortSignal) {
    const { source } = saved;
    if (source.type !== "oauth2-refresh-token") {
      throw new ResourceStateConflictError("This Source has no native OAuth renewal.");
    }
    const { client, provider, profile } = await this.verifiedProvider(saved, signal);
    requireRefreshSupport(client);
    return {
      client,
      provider,
      profile,
      source,
      key: openShellSourceCredentialEnvironment(source.id),
    };
  }

  async configureRenewal(
    saved: StoredProvider,
    expiresAt: string,
    refreshFor: (
      source: OAuthCredentialSource,
      workspace: string,
    ) => Promise<OpenShellProviderRefreshConfig>,
    signal: AbortSignal,
  ) {
    const { client, provider, profile, source, key } = await this.renewableProvider(saved, signal);
    const refresh = await refreshFor(source, provider.workspace);
    checkRenewableProfile(profile, key, refresh);
    const status = await client.configureProviderRefresh(
      {
        workspace: provider.workspace,
        provider: provider.name,
        credentialKey: key,
        strategy: refresh.strategy,
        inputs: refresh.inputs,
        requestId: randomUUID(),
        expirationTime: expiresAt,
      },
      signal,
    );
    if (
      nativeRefreshStatus(status, provider, key).state !== "ready" ||
      !isDeepStrictEqual(status.workspaceSecretNames, refresh.inputs.workspaceSecretNames)
    ) {
      throw new ResourceStateConflictError(
        "The native Source has no confirmed credential or matching Client.",
      );
    }
  }

  async forceRefresh(saved: StoredProvider, signal: AbortSignal) {
    const { client, provider, key } = await this.renewableProvider(saved, signal);
    const operationId = randomUUID();
    const result = await client.rotateProviderCredential(
      provider.workspace,
      provider.name,
      key,
      operationId,
      signal,
    );
    nativeRefreshStatus(result, provider, key);
    return operationId;
  }

  private async readRefreshStatus(saved: StoredProvider, signal: AbortSignal) {
    const { client, provider, key } = await this.renewableProvider(saved, signal);
    const result = await client.getProviderRefreshStatus(
      provider.workspace,
      provider.name,
      key,
      signal,
    );
    return { provider, status: nativeRefreshStatus(result, provider, key) };
  }

  async getRefreshStatus(saved: StoredProvider, signal: AbortSignal) {
    return (await this.readRefreshStatus(saved, signal)).status;
  }

  async readProvider(
    saved: StoredProvider,
    signal: AbortSignal,
    purpose: "resolve" | "delivery" | "withdrawal",
  ): Promise<OpenShellNativeProvider> {
    if (purpose === "withdrawal") {
      return (await this.verifiedProvider(saved, signal, "withdrawal")).provider;
    }
    if (saved.source.type === "static") {
      return (await this.verifiedProvider(saved, signal)).provider;
    }
    const { provider, status } = await this.readRefreshStatus(saved, signal);
    if (status.state === "ready") {
      return provider;
    }
    if (purpose === "delivery") {
      // OpenShell stops automatic renewal when the account must reconnect.
      if (status.recoveryAction === "reauthorize") {
        throw new CredentialDeploymentFailedError("OAUTH_RECONNECT_REQUIRED");
      }
      throw new ActivationPendingError(
        "CREDENTIAL_ACTIVATION_PENDING",
        "Deployment is waiting for a usable OAuth credential.",
      );
    }
    throw new ResourceStateConflictError("The native Source has no usable credential.");
  }

  async resolveCredential(saved: StoredProvider, signal: AbortSignal): Promise<ResolvedCredential> {
    const current = await this.readProvider(saved, signal, "resolve");
    const operator = this.options.backend.client.credentialClientForNamespace(current.workspace);
    const resolved = await operator.getProviderCredential(
      current.workspace,
      current.name,
      openShellSourceCredentialEnvironment(saved.source.id),
      signal,
    );
    if (!isDeepStrictEqual(current, await this.readProvider(saved, signal, "resolve"))) {
      ownershipConflict();
    }
    return {
      credential: resolved.value,
      version: current.resourceVersion,
      ...(resolved.expirationTime === undefined ? {} : { expiresAt: resolved.expirationTime }),
    };
  }

  /** Run only before the database commit. Never guess the identity of an unconfirmed create. */
  private async discardEnrollment(
    namespace: Readonly<Namespace>,
    source: CredentialSource,
    workspaceId: string,
    profileVersion: string,
    providerId: string | undefined,
  ) {
    try {
      await this.removeNativeSource(
        namespace,
        source,
        workspaceId,
        providerId,
        AbortSignal.timeout(30_000),
        profileVersion,
      );
    } catch {
      throw new DependencyUnavailableError(
        "Source enrollment failed and native cleanup could not be confirmed. Operator recovery is required.",
      );
    }
  }

  async remove(saved: StoredProvider, signal: AbortSignal) {
    await this.removeNativeSource(
      saved.namespace,
      saved.source,
      saved.workspaceId,
      saved.providerId,
      signal,
    );
  }

  private async removeNativeSource(
    namespace: Readonly<Namespace>,
    saved: CredentialSource,
    workspaceId: string,
    providerId: string | undefined,
    signal: AbortSignal,
    profileVersion = saved.backendRef?.profileVersion,
  ) {
    // OpenShell waits for Providers and profiles before it can finish deleting a Workspace.
    const originalName = saved.backendRef?.workspace;
    const placed = await this.lookupWorkspace(namespace, signal, workspaceId, originalName);
    if (!placed) {
      return;
    }
    const { client, workspace } = placed;
    const name = openShellProviderName(saved.id);
    const current = await client.getProvider(workspace, name, signal);
    const profile = await client.getProviderProfile(workspace, name, signal);
    if (profile) {
      const owned = this.ownedProfile(profile, saved);
      if (saved.type !== "static" && owned.resourceVersion !== profileVersion) {
        ownershipConflict();
      }
    }
    if (current) {
      if (!providerId) {
        ownershipConflict();
      }
      this.ownedProvider(current, saved, workspace, providerId);
      // Each Source owns the entire Provider. OpenShell deletes its refresh grants
      // and credential handles by Provider ID before removing the Provider.
      // TODO: Require the registered Provider ID on delete when OpenShell #5931 ships.
      await client.deleteProvider(workspace, name, signal);
    }
    if (!(await this.lookupWorkspace(namespace, signal, workspaceId, workspace))) {
      return;
    }
    if (await client.getProvider(workspace, name, signal)) {
      ownershipConflict();
    }
    if (profile) {
      await client.deleteProviderProfile(workspace, name, signal);
    }
  }
}
