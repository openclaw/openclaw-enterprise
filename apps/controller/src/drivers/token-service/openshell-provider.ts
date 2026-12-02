import { isDeepStrictEqual } from "node:util";
import type {
  Backend,
  CredentialSource,
  CredentialSourceReference,
  Namespace,
  StoredCredentialSource,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  DependencyUnavailableError,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  SOURCE_ID_LABEL,
  openShellOwnedBy,
  openShellProviderName,
  openShellSourceCredentialEnvironment,
  openShellStaticBearerProfile,
  openShellStaticBearerProfileVersion,
  openShellWorkspaceName,
  type OpenShellGateway,
} from "../../backends/openshell.ts";
import type {
  OpenShellGatewayClient,
  OpenShellProviderProfile,
  OpenShellProviderResponse,
  OpenShellStoredProviderProfile,
} from "../sandbox/openshell-gateway-client.ts";

import {
  checkRenewableProfile,
  custodyClient,
  nativeCredentialKey,
  nativeRefreshStatus,
} from "./openshell-refresh.ts";

const namespaceLabel = "openclaw.dev/namespace-id";
const tokenServiceLabel = "openclaw.dev/token-service";
const deliveryLabel = "openclaw.dev/credential-proxy-delivery";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface OpenShellNativeProvider {
  readonly repositoryNamespace?: Readonly<Namespace>;
  readonly workspace: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly id: string;
  readonly resourceVersion: string;
  readonly profileVersion: string;
}

interface SourceWorkspace {
  readonly namespace: Readonly<Namespace>;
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
  readonly tokenServiceInstanceId: string;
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

  locator(
    source: Readonly<StoredCredentialSource> | undefined,
    state: CredentialSource["state"],
  ): { source: Readonly<CredentialSource>; workspaceId: string; providerId: string } {
    if (
      source?.ownerCapability !== "token_service" ||
      source.tokenServiceInstanceId !== this.options.tokenServiceInstanceId ||
      source.state !== state
    ) {
      ownershipConflict();
    }
    const ref = asRecord(source.backendRef);
    if (!isNonEmptyString(ref?.workspaceId) || !isNonEmptyString(ref?.providerId)) {
      ownershipConflict();
    }
    return { source, workspaceId: ref.workspaceId, providerId: ref.providerId };
  }

  labels(ref: CredentialSourceReference): Readonly<Record<string, string>> {
    return {
      [MANAGED_BY_LABEL]: MANAGED_BY,
      [SOURCE_ID_LABEL]: ref.id,
      [namespaceLabel]: ref.namespaceId,
      [tokenServiceLabel]: this.options.driverId,
    };
  }

  profile(
    ref: CredentialSourceReference,
    kind: "static" | "github-app-installation" = "static",
  ): OpenShellProviderProfile {
    return openShellStaticBearerProfile({
      id: openShellProviderName(ref.id),
      displayName:
        kind === "static"
          ? "OpenClaw Enterprise static credential"
          : "OpenClaw Enterprise GitHub installation",
      environment:
        kind === "static" ? openShellSourceCredentialEnvironment(ref.id) : "GITHUB_TOKEN",
      annotations: this.labels(ref),
    });
  }

  profileVersion(
    profile: OpenShellStoredProviderProfile | undefined,
    ref: CredentialSourceReference,
    kind: "static" | "github-app-installation" = "static",
  ): string {
    const version = openShellStaticBearerProfileVersion(profile, this.profile(ref, kind));
    if (version === undefined) {
      throw new ResourceStateConflictError(
        "The OpenShell Source profile uses an unsupported credential format. Enroll a new Source.",
      );
    }
    return version;
  }

  ownedProfileVersion(
    profile: OpenShellStoredProviderProfile | undefined,
    ref: CredentialSourceReference,
  ): string {
    if (
      !profile ||
      profile.id !== openShellProviderName(ref.id) ||
      !/^[1-9]\d*$/.test(profile.resourceVersion) ||
      !isDeepStrictEqual(profile.annotations, this.labels(ref))
    ) {
      ownershipConflict();
    }
    return profile.resourceVersion;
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

  async workspaceFor(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
  ): Promise<SourceWorkspace> {
    signal.throwIfAborted();
    await this.checkStore(signal);
    const placed = await this.options.resolveNamespace(namespace);
    if (placed.id !== namespace.id || placed.status !== namespace.status) {
      ownershipConflict();
    }
    const workspace = openShellWorkspaceName(placed);
    const client = this.options.backend.client.clientForNamespace(placed.name);
    const found = await client.getWorkspace(workspace, signal);
    if (
      found?.name !== workspace ||
      !isNonEmptyString(found.id) ||
      (expectedId !== undefined && found.id !== expectedId) ||
      found.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
      found.labels[namespaceLabel] !== namespace.id ||
      (found.phase !== "WORKSPACE_PHASE_ACTIVE" && found.phase !== 1)
    ) {
      ownershipConflict();
    }
    return { namespace: placed, client, workspace, workspaceId: found.id };
  }

  async renewableWorkspace(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
  ) {
    const placed = await this.workspaceFor(namespace, signal, expectedId);
    if (!(await placed.client.hasNoWorkspaceMembers?.(placed.workspace, signal))) {
      throw new ResourceStateConflictError(
        "Native renewal requires an exclusively managed Workspace.",
      );
    }
    return placed;
  }

  provider(
    provider: OpenShellProviderResponse | undefined,
    ref: CredentialSourceReference,
    workspace: string,
    expectedId?: string,
  ): OpenShellProviderResponse & { readonly id: string } {
    if (
      !provider ||
      !isNonEmptyString(provider.id) ||
      (expectedId !== undefined && provider.id !== expectedId) ||
      provider.name !== openShellProviderName(ref.id) ||
      provider.workspace !== workspace ||
      provider.profileWorkspace !== workspace ||
      !openShellOwnedBy(provider, ref.id) ||
      provider.labels[namespaceLabel] !== ref.namespaceId ||
      provider.labels[tokenServiceLabel] !== this.options.driverId ||
      provider.labels[deliveryLabel] !== undefined ||
      !/^[1-9]\d*$/.test(provider.resourceVersion)
    ) {
      ownershipConflict();
    }
    return { ...provider, id: provider.id };
  }

  async readProvider(
    { namespace, client, workspace, workspaceId }: SourceWorkspace,
    ref: CredentialSourceReference,
    providerId: string,
    signal: AbortSignal,
    source: CredentialSource,
    purpose: "resolve" | "delivery" | "withdrawal" = "resolve",
  ): Promise<OpenShellNativeProvider> {
    const name = openShellProviderName(ref.id);
    const profile = await client.getProviderProfile(workspace, name, signal);
    const profileVersion =
      purpose === "withdrawal" || source.type !== "static"
        ? this.ownedProfileVersion(profile, ref)
        : this.profileVersion(profile, ref);
    const current = this.provider(
      await client.getProvider(workspace, name, signal),
      ref,
      workspace,
      providerId,
    );
    if (source.type === "github-app-installation" && purpose !== "withdrawal") {
      if (this.profileVersion(profile, ref, source.type) !== source.backendRef?.profileVersion) {
        ownershipConflict();
      }
      const expiry = current.credentialExpirationTimes?.GITHUB_TOKEN;
      if (!expiry || !(Date.parse(expiry) > Date.now())) {
        throw new ActivationPendingError(
          "CREDENTIAL_ACTIVATION_PENDING",
          "Deployment is waiting for a usable GitHub credential.",
        );
      }
    }
    if (source.type === "oauth2-refresh-token" && purpose !== "withdrawal") {
      if (!profile || profileVersion !== source.backendRef?.profileVersion) {
        ownershipConflict();
      }
      checkRenewableProfile(profile, source);
      const status = nativeRefreshStatus(
        await custodyClient(client).getProviderRefreshStatus(
          workspace,
          name,
          nativeCredentialKey(source),
          signal,
        ),
        source,
        providerId,
        name,
      );
      if (status.state !== "ready") {
        if (purpose === "delivery" && source.type === "oauth2-refresh-token") {
          throw new ActivationPendingError(
            "CREDENTIAL_ACTIVATION_PENDING",
            "Deployment is waiting for a usable OAuth credential.",
          );
        }
        throw new ResourceStateConflictError("The native Source has no usable credential.");
      }
    }
    return {
      workspace,
      workspaceId,
      name,
      id: current.id,
      ...(source.type === "github-app-installation" && { repositoryNamespace: namespace }),
      resourceVersion: current.resourceVersion,
      profileVersion,
    };
  }

  /** Run only before the database commit. Never guess the identity of an unconfirmed create. */
  async discardEnrollment(
    namespace: Readonly<Namespace>,
    ref: CredentialSourceReference,
    source: CredentialSource,
    workspaceId: string,
    profileVersion: string,
    providerId: string | undefined,
  ) {
    try {
      await this.removeNativeSource(
        namespace,
        ref,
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

  async removeNativeSource(
    namespace: Readonly<Namespace>,
    ref: CredentialSourceReference,
    saved: CredentialSource,
    workspaceId: string,
    providerId: string | undefined,
    signal: AbortSignal,
    profileVersion = saved.backendRef?.profileVersion,
  ) {
    const { client, workspace } = await this.workspaceFor(namespace, signal, workspaceId);
    const name = openShellProviderName(ref.id);
    const current = await client.getProvider(workspace, name, signal);
    const profile = await client.getProviderProfile(workspace, name, signal);
    if (profile) {
      const version = this.ownedProfileVersion(profile, ref);
      if (saved.type !== "static" && version !== profileVersion) {
        ownershipConflict();
      }
    }
    if (current) {
      if (!providerId) {
        ownershipConflict();
      }
      this.provider(current, ref, workspace, providerId);
      if (saved.type === "oauth2-refresh-token") {
        const manager = custodyClient(client);
        const key = nativeCredentialKey(saved);
        const status = await manager.getProviderRefreshStatus(workspace, name, key, signal);
        if (status) {
          nativeRefreshStatus(status, saved, providerId, name);
          await manager.deleteProviderRefresh(workspace, name, key, signal);
        }
        this.provider(
          await client.getProvider(workspace, name, signal),
          ref,
          workspace,
          providerId,
        );
      }
      // TODO: Require the registered Provider ID on delete when OpenShell #5931 ships.
      await client.deleteProvider(workspace, name, signal);
    }
    await this.workspaceFor(namespace, signal, workspaceId);
    if (await client.getProvider(workspace, name, signal)) {
      ownershipConflict();
    }
    if (profile) {
      await client.deleteProviderProfile(workspace, name, signal);
    }
  }
}
