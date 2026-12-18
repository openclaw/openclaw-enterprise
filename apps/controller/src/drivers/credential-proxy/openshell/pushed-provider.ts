import { isDeepStrictEqual } from "node:util";

import type {
  DeploymentCredentialBinding,
  CredentialDeploymentConfiguration,
  CredentialDeploymentRef,
  CredentialDeploymentContext,
  CredentialSourceReference,
  ResolvedCredential,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  CredentialDeploymentAuthorizationError,
  DependencyUnavailableError,
  RepositoryCredentialAuthorityError,
  WorkClaimLostError,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  SOURCE_ID_LABEL,
  openShellBearerProfile,
  openShellProviderName,
  openShellStaticBearerProfileVersion,
} from "../../../backends/openshell/backend.ts";
import {
  OpenShellProviderAlreadyExistsError,
  type OpenShellGatewayClient,
  type OpenShellProviderProfile,
  type OpenShellProviderResponse,
  type OpenShellStoredProviderProfile,
  type OpenShellSandboxResponse,
} from "../../../backends/openshell/gateway-client.ts";
import {
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "../../sandbox/openshell/policy.ts";
import { statusCode } from "../../../backends/openshell/gateway-errors.ts";
import {
  openShellCredentialProviderName,
  openShellCredentialMethodLimits,
  openShellNetworksOverlappingCredentialPath,
  openShellProjectedCredentialProviderName,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";

const NAMESPACE_ID = "openclaw.dev/namespace-id";
const GRPC_FAILED_PRECONDITION = 9;
const DELIVERY_OWNER = "openclaw.dev/credential-proxy-delivery";
const STATIC_DELIVERY = "static";
const TOKEN_SERVICE_OWNER = "openclaw.dev/token-service";
const SOURCE_VERSION = "oce_source_version";
const REPOSITORY_EXPIRY = "oce_repository_loan_expires_at";

/** The nonsecret identity of the delivery resource, including the source version it holds. */
interface OpenShellPushedProvider {
  readonly workspace: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly id: string;
  readonly resourceVersion: string;
  readonly profileVersion: string;
  readonly sourceVersion: string;
  readonly loanExpiresAt?: string;
}

export class OpenShellCredentialDeliveryRefusedError extends DependencyUnavailableError {
  constructor() {
    super("The OpenShell credential delivery Provider or target is unavailable or incompatible.");
  }
}

function refuse(): never {
  throw new OpenShellCredentialDeliveryRefusedError();
}

function deliveryOwnership(source: CredentialSourceReference): Record<string, string> {
  return {
    [MANAGED_BY_LABEL]: MANAGED_BY,
    [SOURCE_ID_LABEL]: source.id,
    [NAMESPACE_ID]: source.namespaceId,
    [DELIVERY_OWNER]: STATIC_DELIVERY,
  };
}

function profileFor(
  binding: DeploymentCredentialBinding,
  name = openShellCredentialProviderName(binding),
): OpenShellProviderProfile {
  if (
    (binding.consumer.kind !== "model" &&
      binding.consumer.kind !== "plugin" &&
      binding.consumer.kind !== "repository" &&
      binding.consumer.kind !== "credential_source") ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.projection.environment)
  ) {
    refuse();
  }
  return profileForSource(binding.sourceRef, binding.projection.environment, name);
}

function profileForSource(
  sourceRef: CredentialSourceReference,
  environment: string,
  name: string,
): OpenShellProviderProfile {
  return openShellBearerProfile({
    id: name,
    displayName: "OCC credential delivery",
    environment,
    annotations: deliveryOwnership(sourceRef),
  });
}

function checkProfile(
  stored: OpenShellStoredProviderProfile | undefined,
  expected: OpenShellProviderProfile,
): string {
  return openShellStaticBearerProfileVersion(stored, expected) ?? refuse();
}

function ownsDeliveryProvider(
  provider: OpenShellProviderResponse | undefined,
  sourceRef: CredentialSourceReference,
  workspace: string,
  name: string,
): provider is OpenShellProviderResponse {
  return (
    !!provider &&
    provider.name === name &&
    provider.workspace === workspace &&
    provider.labels[MANAGED_BY_LABEL] === MANAGED_BY &&
    provider.labels[SOURCE_ID_LABEL] === sourceRef.id &&
    provider.labels[NAMESPACE_ID] === sourceRef.namespaceId &&
    provider.labels[DELIVERY_OWNER] === STATIC_DELIVERY &&
    provider.labels[TOKEN_SERVICE_OWNER] === undefined
  );
}

/** Source lifecycle operations include all owned projection copies and the retained model name. */
export function openShellDeliveryProviderNames(
  source: CredentialSourceReference,
  providers: readonly OpenShellProviderResponse[],
  profiles: readonly OpenShellStoredProviderProfile[] = [],
): readonly string[] {
  const legacy = openShellProviderName(source.id);
  const projected = new RegExp(`^${legacy}-[a-f0-9]{24}$`);
  return [
    ...new Set([
      legacy,
      ...providers.map(({ name }) => name).filter((name) => projected.test(name)),
      ...profiles.map(({ id }) => id).filter((name) => projected.test(name)),
    ]),
  ];
}

function checkProvider(
  provider: OpenShellProviderResponse | undefined,
  sourceRef: CredentialSourceReference,
  name: string,
  workspace: string,
  workspaceId: string,
  profileVersion: string,
): OpenShellPushedProvider {
  const version = provider?.config[SOURCE_VERSION];
  const loanExpiresAt = provider?.config[REPOSITORY_EXPIRY];
  const repository = name.startsWith("oce-github-token-");
  // Native TokenService sources can use the same source-derived name. Mixed ownership is unsafe.
  if (
    !ownsDeliveryProvider(provider, sourceRef, workspace, name) ||
    provider.type !== name ||
    provider.profileWorkspace !== workspace ||
    !provider.id ||
    !/^[1-9]\d*$/.test(provider.resourceVersion) ||
    !version ||
    Object.keys(provider.config).length !== (repository && loanExpiresAt !== undefined ? 2 : 1) ||
    (loanExpiresAt !== undefined && (!repository || !Number.isFinite(Date.parse(loanExpiresAt))))
  ) {
    refuse();
  }
  return Object.freeze({
    workspace,
    workspaceId,
    name: provider.name,
    id: provider.id,
    resourceVersion: provider.resourceVersion,
    profileVersion,
    sourceVersion: version,
    ...(loanExpiresAt && { loanExpiresAt }),
  });
}

/** Cleanup depends on ownership, not on whether this Provider passed readiness. */
export async function readOwnedOpenShellPushedProvider(input: {
  readonly client: Pick<OpenShellGatewayClient, "getProvider">;
  readonly workspace: string;
  readonly binding: DeploymentCredentialBinding;
  readonly providerName?: string;
  readonly signal: AbortSignal;
}): Promise<OpenShellProviderResponse> {
  const name = input.providerName ?? openShellCredentialProviderName(input.binding);
  const provider = await input.client.getProvider(input.workspace, name, input.signal);
  if (!ownsDeliveryProvider(provider, input.binding.sourceRef, input.workspace, name)) {
    refuse();
  }
  return provider;
}

/** Retire only the Proxy-owned copy and profile; OpenShell refuses a Provider still in use. */
export async function retireOccTokenServiceProviderCopy(input: {
  readonly client: Pick<
    OpenShellGatewayClient,
    | "getWorkspace"
    | "getProvider"
    | "getProviderProfile"
    | "deleteProvider"
    | "deleteProviderProfile"
  >;
  readonly workspace: string;
  readonly source: CredentialSourceReference;
  readonly name: string;
  readonly signal: AbortSignal;
  readonly retainIfAttached?: boolean;
}): Promise<void> {
  const { client, workspace, source, name, signal } = input;
  const owner = await client.getWorkspace(workspace, signal);
  if (!owner) {
    return;
  }
  if (
    owner.name !== workspace ||
    !owner.id ||
    owner.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    owner.labels[NAMESPACE_ID] !== source.namespaceId
  ) {
    refuse();
  }
  const provider = await client.getProvider(workspace, name, signal);
  const profile = await client.getProviderProfile(workspace, name, signal);
  if (
    (provider && !ownsDeliveryProvider(provider, source, workspace, name)) ||
    (profile &&
      (profile.id !== name || !isDeepStrictEqual(profile.annotations, deliveryOwnership(source))))
  ) {
    refuse();
  }
  if (provider) {
    try {
      await client.deleteProvider(workspace, name, signal);
    } catch (error) {
      const details = asRecord(error)?.details;
      const attached = `provider '${name}' is attached to sandbox(es): `;
      if (
        input.retainIfAttached &&
        statusCode(error) === GRPC_FAILED_PRECONDITION &&
        typeof details === "string" &&
        details.startsWith(attached) &&
        details.slice(attached.length).trim().length > 0
      ) {
        return;
      }
      throw error;
    }
  }
  if (profile) {
    await client.deleteProviderProfile(workspace, name, signal);
  }
}

/** Reuse the Proxy's Provider copy, or initialize it from an authorized OCC TokenService Source. */
export async function prepareOccTokenServiceProviderCopy(input: {
  readonly client: Pick<
    OpenShellGatewayClient,
    | "getWorkspace"
    | "getProvider"
    | "getProviderProfile"
    | "importProviderProfile"
    | "createProvider"
  >;
  readonly workspace: string;
  readonly namespaceId: string;
  readonly binding: DeploymentCredentialBinding;
  readonly providerName?: string;
  readonly requireCurrentVersion: boolean;
  readonly verifySourceVersion?: (provider: OpenShellPushedProvider) => Promise<void>;
  readonly resolveCredential: () => Promise<ResolvedCredential>;
  readonly signal: AbortSignal;
}): Promise<OpenShellPushedProvider> {
  const { client, workspace, binding, signal } = input;
  if (
    binding.sourceRef.kind !== "credential_source" ||
    !binding.sourceRef.id ||
    binding.sourceRef.namespaceId !== input.namespaceId
  ) {
    refuse();
  }
  const owner = await client.getWorkspace(workspace, signal);
  if (
    owner?.name !== workspace ||
    !owner.id ||
    owner.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    owner.labels[NAMESPACE_ID] !== input.namespaceId
  ) {
    refuse();
  }
  const profile = profileFor(binding, input.providerName);
  const existing = await client.getProvider(workspace, profile.id, signal);
  let stored = await client.getProviderProfile(workspace, profile.id, signal);
  if (!stored && !existing) {
    try {
      await client.importProviderProfile(workspace, profile, signal);
    } catch (error) {
      stored = await client.getProviderProfile(workspace, profile.id, signal);
      if (!stored) {
        throw error;
      }
    }
    stored ??= await client.getProviderProfile(workspace, profile.id, signal);
  }
  const profileVersion = checkProfile(stored, profile);
  // Another deployment may have completed initialization while the profile was being imported.
  const prior = existing ?? (await client.getProvider(workspace, profile.id, signal));
  if (prior) {
    const prepared = checkProvider(
      prior,
      binding.sourceRef,
      profile.id,
      workspace,
      owner.id,
      profileVersion,
    );
    await input.verifySourceVersion?.(prepared);
    if (
      input.requireCurrentVersion &&
      prepared.sourceVersion !== (await input.resolveCredential()).version
    ) {
      // API renewal can commit a new grant before the Proxy acknowledges delivery.
      throw new ActivationPendingError(
        "CREDENTIAL_ACTIVATION_PENDING",
        "The OpenShell Provider is waiting for the current OAuth credential.",
      );
    }
    return prepared;
  }
  let resolved: ResolvedCredential;
  try {
    resolved = await input.resolveCredential();
  } catch (error) {
    signal.throwIfAborted();
    if (
      (error instanceof ActivationPendingError && error.code === "CREDENTIAL_ACTIVATION_PENDING") ||
      error instanceof CredentialDeploymentAuthorizationError ||
      error instanceof RepositoryCredentialAuthorityError ||
      error instanceof WorkClaimLostError
    ) {
      throw error;
    }
    refuse();
  }
  if (!resolved.credential || /[\0\r\n]/.test(resolved.credential) || !resolved.version) {
    refuse();
  }
  signal.throwIfAborted();
  const transfer = {
    workspace,
    name: profile.id,
    type: profile.id,
    labels: deliveryOwnership(binding.sourceRef),
    credentials: { [binding.projection.environment]: resolved.credential },
    config: { [SOURCE_VERSION]: resolved.version },
    ...(resolved.expiresAt && {
      credentialExpirationTimes: { [binding.projection.environment]: resolved.expiresAt },
    }),
  };
  let provider: OpenShellProviderResponse | undefined;
  try {
    provider = await client.createProvider(transfer, signal);
  } catch (error) {
    if (!(error instanceof OpenShellProviderAlreadyExistsError)) {
      signal.throwIfAborted();
      refuse();
    }
    provider = await client.getProvider(workspace, profile.id, signal);
  }
  const prepared = checkProvider(
    provider,
    binding.sourceRef,
    profile.id,
    workspace,
    owner.id,
    profileVersion,
  );
  if (prepared.sourceVersion !== resolved.version) {
    refuse();
  }
  await input.verifySourceVersion?.(prepared);
  return prepared;
}

/** Push a committed OCC TokenService version into the existing, Proxy-owned delivery copy. */
export async function updateOccTokenServiceProviderCopy(
  input: {
    readonly client: Pick<
      OpenShellGatewayClient,
      | "getWorkspace"
      | "getProvider"
      | "getProviderProfile"
      | "prepareProviderCredentialUpdate"
      | "updateProviderCredentialsConditionally"
    >;
    readonly workspace: string;
    readonly sourceRef: CredentialSourceReference;
    readonly name: string;
    readonly version?: string;
    readonly repositoryWrite?: <T>(version: string, send: () => Promise<T>) => Promise<T>;
    readonly resolveCredential: () => Promise<ResolvedCredential>;
    readonly signal: AbortSignal;
  },
  authorizeRecipients: () => Promise<void>,
): Promise<
  | {
      readonly provider: OpenShellPushedProvider;
      readonly update?: OpenShellProviderResponse;
    }
  | undefined
> {
  const { client, workspace, sourceRef, name, signal } = input;
  signal.throwIfAborted();
  const owner = await client.getWorkspace(workspace, signal);
  if (
    owner?.name !== workspace ||
    !owner.id ||
    owner.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    owner.labels[NAMESPACE_ID] !== sourceRef.namespaceId
  ) {
    refuse();
  }
  const existing = await client.getProvider(workspace, name, signal);
  if (!existing) {
    return undefined;
  }
  if (!ownsDeliveryProvider(existing, sourceRef, workspace, name)) {
    refuse();
  }
  const stored = await client.getProviderProfile(workspace, name, signal);
  const credentials = stored?.definition?.credentials;
  const credential = Array.isArray(credentials) ? asRecord(credentials[0]) : undefined;
  const environment = credential?.name;
  if (
    typeof environment !== "string" ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(environment) ||
    (input.repositoryWrite
      ? !name.startsWith("oce-github-token-") || environment !== "GITHUB_TOKEN"
      : name !== openShellProviderName(sourceRef.id) &&
        name !== openShellProjectedCredentialProviderName(sourceRef.id, environment))
  ) {
    refuse();
  }
  const profileVersion = checkProfile(stored, profileForSource(sourceRef, environment, name));
  const current = checkProvider(existing, sourceRef, name, workspace, owner.id, profileVersion);
  const resolved = await input.resolveCredential();
  signal.throwIfAborted();
  if (
    !resolved.credential ||
    /[\0\r\n]/.test(resolved.credential) ||
    !resolved.version ||
    (input.version !== undefined && input.version !== resolved.version) ||
    (input.repositoryWrite && (!resolved.expiresAt || Date.parse(resolved.expiresAt) <= Date.now()))
  ) {
    refuse();
  }
  // A versioned retry can observe the persisted copy without invalidating its serving generation.
  // A versionless notification is an explicit delivery repair and still writes the credential.
  if (!input.repositoryWrite && input.version === current.sourceVersion) {
    return { provider: current };
  }
  if (!client.updateProviderCredentialsConditionally) {
    refuse();
  }
  const update = client.prepareProviderCredentialUpdate
    ? await client.prepareProviderCredentialUpdate(signal)
    : client.updateProviderCredentialsConditionally.bind(client);
  // The Provider version does not fence Sandbox attachments or OCC authorization.
  await authorizeRecipients();
  signal.throwIfAborted();
  const expiresAt = resolved.expiresAt;
  const version = resolved.version;
  const send = () =>
    update(
      {
        workspace,
        name,
        type: existing.type,
        labels: existing.labels,
        credentials: { [environment]: resolved.credential },
        config: {
          [SOURCE_VERSION]: version,
          ...(input.repositoryWrite && expiresAt && { [REPOSITORY_EXPIRY]: expiresAt }),
        },
        ...(expiresAt && {
          credentialExpirationTimes: { [environment]: expiresAt },
        }),
      },
      current.resourceVersion,
      signal,
    );
  const updated = input.repositoryWrite ? await input.repositoryWrite(version, send) : await send();
  const provider = checkProvider(updated, sourceRef, name, workspace, owner.id, profileVersion);
  if (
    provider.id !== current.id ||
    BigInt(provider.resourceVersion) <= BigInt(current.resourceVersion) ||
    provider.sourceVersion !== resolved.version
  ) {
    refuse();
  }
  return { provider, update: updated };
}

// The staged Sandbox and its final policy revision use the same nonsecret configuration identity.
const OPENSHELL_CONFIGURATION_ANNOTATION = "openclaw.dev/configuration-id";

export function assertOpenShellDeploymentContext(
  context: CredentialDeploymentContext,
  sandboxDriverId: string,
): void {
  context.signal.throwIfAborted();
  const { namespace, revision } = context;
  if (
    !namespace.id ||
    namespace.id !== revision.namespaceId ||
    !revision.agentId ||
    !revision.id ||
    !revision.configurationId ||
    revision.sandboxDriverId !== sandboxDriverId ||
    revision.harness.mode !== "dedicated"
  ) {
    refuse();
  }
}

// TODO(native policy): require leaf-only executable rules (#4943) and Bearer-only
// placeholder substitution when OpenShell provides those enforcement capabilities.
/** Check the Gateway's effective policy, including its derived credential marker. */
export function openShellPushedPolicyMatches(
  source: unknown,
  effective: unknown,
  routes: readonly OpenShellCredentialRoute[],
): boolean {
  const sourceNetworks = asRecord(asRecord(source)?.network_policies);
  const networks = asRecord(asRecord(effective)?.network_policies);
  if (!sourceNetworks || !networks || routes.length === 0) {
    return false;
  }
  const matched = new Map<OpenShellCredentialRoute, string>();
  for (const [name, value] of Object.entries(networks)) {
    const rule = asRecord(value);
    if (!rule) {
      return false;
    }
    if (rule.endpoints === undefined) {
      continue;
    }
    if (!Array.isArray(rule.endpoints)) {
      return false;
    }
    for (const value of rule.endpoints) {
      const endpoint = asRecord(value);
      const binding = asRecord(endpoint?.credential_binding);
      if (!binding) {
        continue;
      }
      const ports =
        Array.isArray(endpoint?.ports) && endpoint.ports.length
          ? endpoint.ports
          : typeof endpoint?.port === "number" && endpoint.port > 0
            ? [endpoint.port]
            : [];
      const route = routes.find(
        (candidate) =>
          candidate.provider === binding.provider &&
          typeof endpoint?.host === "string" &&
          candidate.host.toLowerCase() === endpoint.host.toLowerCase() &&
          (candidate.endpointPath === undefined
            ? endpoint.path === undefined || endpoint.path === ""
            : candidate.endpointPath === endpoint.path) &&
          sameOpenShellPolicy(rule.binaries, [{ path: candidate.binary }]) &&
          sameOpenShellPolicy(ports, [candidate.port]),
      );
      if (
        !endpoint ||
        !route ||
        matched.has(route) ||
        rule.name !== name ||
        rule.endpoints.length !== 1 ||
        !sameOpenShellPolicy(sourceNetworks[name], {
          ...rule,
          endpoints: [{ ...endpoint, provider_credentialed: undefined }],
        }) ||
        !sameOpenShellPolicy(
          {
            ...endpoint,
            port: undefined,
            ports,
            enforcement:
              endpoint.enforcement === 1
                ? "NETWORK_ENFORCEMENT_MODE_ENFORCE"
                : endpoint.enforcement,
          },
          {
            host: route.host,
            path: route.endpointPath,
            ports: [route.port],
            protocol: route.protocol,
            ...(route.protocol === "mcp" ? { mcp: route.mcp } : {}),
            enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            rules: route.rules,
            ...openShellCredentialMethodLimits(route),
            credential_binding: { provider: route.provider },
            provider_credentialed: true,
          },
        )
      ) {
        return false;
      }
      matched.set(route, name);
    }
  }
  const names = [...matched.values()];
  return (
    matched.size === routes.length &&
    routes.every(
      (route) =>
        !openShellNetworkRouteMayOverlap(
          openShellNetworksOverlappingCredentialPath(networks, route),
          route,
          names,
        ),
    )
  );
}

/** Compare the complete effective policy, excluding only known inert Gateway derivations. */
export function openShellEffectivePolicyMatches(
  source: unknown,
  effective: unknown,
  approvedAttachedProviders: readonly string[],
): boolean {
  const sourceNetworks = asRecord(asRecord(source)?.network_policies) ?? {};
  const policy = asRecord(effective);
  const networks = asRecord(policy?.network_policies);
  if (!policy || !networks) {
    return false;
  }
  // Stock OpenShell 0.1.9 composes a named rule even for a Provider with no endpoints
  // or binaries. Permit only that empty rule for an approved, attached Provider.
  const inertRuleNames = new Set(
    approvedAttachedProviders.map((name) => `_provider_${name.replaceAll("-", "_")}`),
  );
  const policyRules = Object.entries(networks).filter(
    ([name, rule]) =>
      !inertRuleNames.has(name) ||
      Object.hasOwn(sourceNetworks, name) ||
      !sameOpenShellPolicy(rule, { name }),
  );
  const normalized = Object.fromEntries(
    policyRules.map(([name, value]) => {
      const rule = asRecord(value);
      if (!rule || !Array.isArray(rule.endpoints)) {
        return [name, value];
      }
      return [
        name,
        {
          ...rule,
          endpoints: rule.endpoints.map((value) => {
            const endpoint = asRecord(value);
            if (!endpoint || !asRecord(endpoint.credential_binding)) {
              return value;
            }
            const { provider_credentialed: _marker, ...rest } = endpoint;
            return rest;
          }),
        },
      ];
    }),
  );
  return sameOpenShellPolicy(source, { ...policy, network_policies: normalized });
}

export function assertOpenShellPushedBindingScope(
  context: CredentialDeploymentContext,
  binding: DeploymentCredentialBinding,
): void {
  if (binding.sourceRef.namespaceId !== context.namespace.id) {
    refuse();
  }
}

export function assertOpenShellDeploymentRef(
  context: CredentialDeploymentContext,
  requested: CredentialDeploymentRef,
): void {
  if (
    requested.namespaceId !== context.namespace.id ||
    requested.agentId !== context.revision.agentId ||
    requested.revisionId !== context.revision.id
  ) {
    refuse();
  }
}

export function assertOpenShellDeploymentConfiguration(
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
): void {
  assertOpenShellDeploymentRef(context, expected.targetRef);
  if (
    !expected.targetRef.sandboxId ||
    expected.configurationId !== context.revision.configurationId
  ) {
    refuse();
  }
}

export async function readOpenShellPushedProvider(input: {
  readonly client: Pick<
    OpenShellGatewayClient,
    "getWorkspace" | "getProvider" | "getProviderProfile"
  >;
  readonly workspace: string;
  readonly namespaceId: string;
  readonly binding: DeploymentCredentialBinding;
  readonly providerName?: string;
  readonly signal: AbortSignal;
}): Promise<OpenShellPushedProvider> {
  const owner = await input.client.getWorkspace(input.workspace, input.signal);
  if (
    owner?.name !== input.workspace ||
    !owner.id ||
    owner.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    owner.labels[NAMESPACE_ID] !== input.namespaceId
  ) {
    refuse();
  }
  const profile = profileFor(input.binding, input.providerName);
  const stored = await input.client.getProviderProfile(input.workspace, profile.id, input.signal);
  const version = checkProfile(stored, profile);
  return checkProvider(
    await input.client.getProvider(input.workspace, profile.id, input.signal),
    input.binding.sourceRef,
    profile.id,
    input.workspace,
    owner.id,
    version,
  );
}

export function assertOpenShellPushedTarget(
  sandbox: OpenShellSandboxResponse | undefined,
  workspace: string,
  name: string,
  expected: CredentialDeploymentConfiguration,
): asserts sandbox is OpenShellSandboxResponse & {
  readonly id: string;
  readonly resourceVersion: string;
} {
  if (
    !sandbox ||
    sandbox.id !== expected.targetRef.sandboxId ||
    sandbox.name !== name ||
    sandbox.workspace !== workspace ||
    !/^[1-9]\d*$/.test(sandbox.resourceVersion ?? "") ||
    sandbox.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    sandbox.labels["openclaw.dev/namespace"] !== expected.targetRef.namespaceId ||
    sandbox.labels["openclaw.dev/agent"] !== expected.targetRef.agentId ||
    sandbox.labels["openclaw.dev/revision"] !== expected.targetRef.revisionId ||
    sandbox.annotations["openclaw.dev/namespace-id"] !== expected.targetRef.namespaceId ||
    sandbox.annotations["openclaw.dev/agent-id"] !== expected.targetRef.agentId ||
    sandbox.annotations["openclaw.dev/revision-id"] !== expected.targetRef.revisionId ||
    sandbox.annotations[OPENSHELL_CONFIGURATION_ANNOTATION] !== expected.configurationId
  ) {
    refuse();
  }
}
