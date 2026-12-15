import type {
  Backend,
  Namespace,
  OpenShellBackendDefinition,
  OpenShellBackendConfiguration,
} from "@openclaw-enterprise/contracts";
import { CredentialDeploymentFailedError } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString, publicCaBundle, sha256Hex } from "@openclaw-enterprise/utils";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  GrpcOpenShellGatewayClient,
  type OpenShellGatewayClient,
  type OpenShellGatewayClientOptions,
  type OpenShellProfileCredentialRefresh,
  type OpenShellProviderProfile,
  type OpenShellProviderResponse,
  type OpenShellStoredProviderProfile,
  type OpenShellWorkspaceResponse,
} from "./gateway-client.ts";

const PROFILE_DIGEST_ANNOTATION = "openclaw.dev/profile-digest";
const DEFAULT_GATEWAY_PORT = 8080;
const OPENSHELL_MAX_WORKSPACE_NAME_LENGTH = 19;
/** Provider names OCC creates; the paired Sandbox Driver accepts only this shape. */
const OCC_PROVIDER_NAME = /^oce-cs-[0-9a-f]{24}$/;

export class OpenShellBackendConfigurationFailure extends Error {}

// TODO: Qualify an explicit transport requirement at the Gateway and Supervisor
// when a released OpenShell supports it (ai-openshell/openshell#6138).
// Automatic TLS detection also forwards matching HTTP requests on port 443.
export const OPEN_SHELL_CREDENTIAL_TRANSPORT_REFUSAL =
  "OpenShell 0.1.11 cannot enforce HTTPS-only credential delivery. Retire affected workloads with the original Worker.";

export function requireOpenShellCredentialTransport(credentialed: boolean): void {
  if (credentialed) {
    throw new CredentialDeploymentFailedError("NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED");
  }
}

/** The gateway's Service name and the Kubernetes namespace its Pods run in. */
export interface OpenShellGatewayPlacement {
  readonly service: string;
  readonly namespace: string;
}

export interface OpenShellGatewaySelection {
  readonly sandboxAddresses?: OpenShellGatewayClientOptions["sandboxAddresses"];
  /** Replaces gRPC clients for every namespace, as when a caller owns the transport. */
  readonly gatewayClient?: OpenShellGatewayClient;
  /** The API and Worker share configuration even when only the Worker mounts the operator key. */
  readonly operatorMounted?: boolean;
}

/**
 * The Sandbox, Credential Proxy and TokenService Drivers share this Gateway.
 * A bare Service name resolves in each Sandbox namespace, so clients are cached per endpoint.
 */
export class OpenShellGateway {
  private readonly configuration: OpenShellBackendConfiguration;
  private readonly operatorMounted: boolean;
  readonly sandboxAddresses: OpenShellGatewayClientOptions["sandboxAddresses"];
  private readonly injectedClient: OpenShellGatewayClient | undefined;
  private readonly clients = new Map<string, OpenShellGatewayClient>();
  private readonly credentialClients = new Map<string, OpenShellGatewayClient>();

  constructor(
    configuration: OpenShellBackendConfiguration,
    selection: OpenShellGatewaySelection = {},
  ) {
    if (configuration.endpoint === undefined && !isNonEmptyString(configuration.serviceName)) {
      throw new OpenShellBackendConfigurationFailure(
        "The OpenShell Backend requires an endpoint or a gateway Service name.",
      );
    }
    this.configuration = configuration;
    this.operatorMounted = selection.operatorMounted ?? true;
    this.injectedClient = selection.gatewayClient;
    this.sandboxAddresses = selection.sandboxAddresses;
  }

  clientForNamespace(namespace: string): OpenShellGatewayClient {
    if (this.injectedClient !== undefined) {
      return this.injectedClient;
    }
    const options = this.clientOptions(namespace);
    const existing = this.clients.get(options.endpoint);
    if (existing !== undefined) {
      return existing;
    }
    const created = new GrpcOpenShellGatewayClient(options);
    this.clients.set(options.endpoint, created);
    return created;
  }

  /** Installation-wide capability used to admit Worker delivery in both processes. */
  get hasOperatorTls(): boolean {
    return this.configuration.operatorTls !== undefined;
  }

  get hasOperatorCredentials(): boolean {
    return (
      this.operatorMounted &&
      (this.hasOperatorTls || this.injectedClient?.revealSecret !== undefined)
    );
  }

  /** Export uses a distinct operator identity without broadening ordinary RPC authority. */
  credentialClientForNamespace(
    namespace: string,
  ): Pick<OpenShellGatewayClient, "getProviderCredential" | "revealSecret"> {
    if (!this.operatorMounted) {
      throw new OpenShellBackendConfigurationFailure(
        "The OpenShell operator key is not mounted in this process.",
      );
    }
    if (this.injectedClient !== undefined) {
      return this.injectedClient;
    }
    const operatorTls = this.configuration.operatorTls;
    if (operatorTls === undefined) {
      throw new OpenShellBackendConfigurationFailure(
        "OpenShell credential retrieval requires operatorTls certificate and private key paths.",
      );
    }
    const options: OpenShellGatewayClientOptions = {
      ...this.clientOptions(namespace),
      auth: { mode: "mutualTls", ...operatorTls },
    };
    const existing = this.credentialClients.get(options.endpoint);
    if (existing !== undefined) {
      return existing;
    }
    const created = new GrpcOpenShellGatewayClient(options);
    this.credentialClients.set(options.endpoint, created);
    return created;
  }

  /**
   * Where the gateway runs, when the configuration names it (finding 1356). A bare Service name
   * runs in each tenant `namespace`, so it needs one. A dotted Service name, or an endpoint host
   * `<service>.<namespace>.svc[.<cluster domain>]`, one Pod's
   * `<pod>.<service>-peer.<namespace>.svc[...]` or one port's
   * `<port>.<protocol>.<service>.<namespace>.svc[...]` (finding 1369), names one namespace. An IP
   * address, a node address or any other host names none.
   */
  placement(namespace?: string): OpenShellGatewayPlacement | undefined {
    const { endpoint, serviceName } = this.configuration;
    if (endpoint !== undefined) {
      return serviceDnsPlacement(
        new URL(endpoint.includes("://") ? endpoint : `http://${endpoint}`).hostname,
      );
    }
    const labels = (serviceName as string).toLowerCase().split(".");
    if (labels.length === 1) {
      return namespace === undefined ? undefined : { service: labels[0]!, namespace };
    }
    return labels.length === 2
      ? { service: labels[0]!, namespace: labels[1]! }
      : serviceDnsPlacement(serviceName as string);
  }

  close(): void {
    this.injectedClient?.close();
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
    for (const client of this.credentialClients.values()) {
      client.close();
    }
    this.credentialClients.clear();
  }

  /** Only the configured public root may cross into a Harness endpoint contract. */
  publicRootCertificate(): string | undefined {
    const path = this.configuration.rootCertificatePath;
    if (path === undefined) {
      return undefined;
    }
    if (!isAbsolute(path)) {
      throw new OpenShellBackendConfigurationFailure(
        "The OpenShell Backend root certificate requires an absolute path.",
      );
    }
    try {
      return publicCaBundle(readFileSync(path, "utf8"));
    } catch {
      throw new OpenShellBackendConfigurationFailure(
        "The OpenShell Backend root must be a readable public PEM CA certificate bundle.",
      );
    }
  }

  private clientOptions(namespace: string): OpenShellGatewayClientOptions {
    const configuration = this.configuration;
    return {
      endpoint: openShellGatewayEndpoint(configuration, namespace),
      ...(this.sandboxAddresses && { sandboxAddresses: this.sandboxAddresses }),
      // TODO(namespaced OpenShell identities): the OAuth PoC deliberately shares one
      // installation identity for ordinary RPCs and an operator certificate for exports.
      // Namespace selection changes routing, not identity; later identity provisioning
      // belongs here, while OCC continues authorizing each source operation.
      ...(configuration.auth === undefined ? {} : { auth: configuration.auth }),
      ...(configuration.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: configuration.requestTimeoutMs }),
      ...(configuration.rootCertificatePath === undefined
        ? {}
        : { rootCertificatePath: configuration.rootCertificatePath }),
    };
  }
}

/**
 * `<service>.<namespace>.svc[...]`, a StatefulSet Pod's `<pod>.<service>-peer.<namespace>.svc[...]`
 * or a port's `<port>.<protocol>.<service>.<namespace>.svc[...]`, which CoreDNS answers like the
 * Service (an `_` before the port and protocol is optional). A Service or namespace named `svc` is
 * read as the first form that fits.
 */
function serviceDnsPlacement(host: string): OpenShellGatewayPlacement | undefined {
  const labels = host.toLowerCase().split(".");
  if (labels[2] === "svc") {
    return { service: labels[0]!, namespace: labels[1]! };
  }
  if (labels[3] === "svc") {
    return { service: labels[1]!.replace(/-peer$/, ""), namespace: labels[2]! };
  }
  return labels[4] === "svc" ? { service: labels[2]!, namespace: labels[3]! } : undefined;
}

export function openShellGatewayEndpoint(
  configuration: OpenShellBackendConfiguration,
  namespace: string,
): string {
  if (configuration.endpoint !== undefined) {
    return configuration.endpoint;
  }
  const serviceName = configuration.serviceName as string;
  const scheme =
    configuration.scheme ?? (configuration.rootCertificatePath === undefined ? "http" : "https");
  const host = serviceName.includes(".") ? serviceName : `${serviceName}.${namespace}.svc`;
  return `${scheme}://${host}:${configuration.port ?? DEFAULT_GATEWAY_PORT}`;
}

export function createOpenShellBackend(
  definition: OpenShellBackendDefinition,
  selection: OpenShellGatewaySelection = {},
): Backend<OpenShellGateway> {
  return Object.freeze({
    id: definition.id,
    client: new OpenShellGateway(definition.configuration, selection),
    drivers: Object.freeze({ ...definition.drivers }),
  });
}

export function isOpenShellGatewayEligible(
  backend: OpenShellBackendDefinition | undefined,
): boolean {
  const { endpoint, auth } = backend?.configuration ?? {};
  // An OIDC client-credentials grant authenticates the control plane to the
  // gateway the same way the file-backed modes do; the separate operator mTLS
  // requirements for credential export are checked where they apply.
  return (
    endpoint?.startsWith("https://") === true &&
    (auth?.mode === "mtls" ||
      auth?.mode === "bearerTokenFile" ||
      auth?.mode === "oidcClientCredentials")
  );
}

/** Setup rejects this exact adopted placement before it can create any OpenShell resources. */
export function adoptedPlacementTooLong(namespace: Readonly<Namespace>): boolean {
  return (
    namespace.existingNamespace === namespace.name &&
    namespace.name.length > OPENSHELL_MAX_WORKSPACE_NAME_LENGTH
  );
}

/** Workspaces reuse the exact Kubernetes namespace name. */
export function openShellWorkspaceName(namespace: Readonly<Namespace>): string {
  const name = namespace.name;
  if (
    !isNonEmptyString(name) ||
    name.length > OPENSHELL_MAX_WORKSPACE_NAME_LENGTH ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)
  ) {
    throw new OpenShellBackendConfigurationFailure(
      "OpenShell requires a Kubernetes namespace name that is a DNS-1123 label of at most 19 characters.",
    );
  }
  return name;
}

export const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
export const MANAGED_BY = "openclaw-enterprise";
export const SOURCE_ID_LABEL = "openclaw.dev/credential-source-id";

/** One OpenShell provider per OCC credential source, named without exposing the source ID. */
export function openShellProviderName(sourceId: string): string {
  return `oce-cs-${sha256Hex(sourceId, 24)}`;
}

/** The native credential environment belongs to the Source, independent of its consumers. */
export function openShellSourceCredentialEnvironment(sourceId: string): string {
  return `OCE_SOURCE_${sha256Hex(sourceId, 24).toUpperCase()}`;
}

/** A terminating Workspace still owns its resources until cleanup finishes. */
export function ownedOpenShellWorkspace(
  found: OpenShellWorkspaceResponse,
  workspace: string,
  namespaceId: string,
  expectedId?: string,
) {
  const active = found.phase === "WORKSPACE_PHASE_ACTIVE" || found.phase === 1;
  const terminating = found.phase === "WORKSPACE_PHASE_TERMINATING" || found.phase === 2;
  if (
    (!active && !terminating) ||
    found.name !== workspace ||
    !isNonEmptyString(found.id) ||
    (expectedId !== undefined && found.id !== expectedId) ||
    found.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
    found.labels["openclaw.dev/namespace-id"] !== namespaceId
  ) {
    return undefined;
  }
  return { workspaceId: found.id, active };
}

export function openShellOwnedBy(provider: OpenShellProviderResponse, sourceId: string): boolean {
  return (
    provider.labels[MANAGED_BY_LABEL] === MANAGED_BY &&
    provider.labels[SOURCE_ID_LABEL] === sourceId &&
    provider.type === openShellProviderName(sourceId)
  );
}

export function isOpenShellProviderName(value: string): boolean {
  return OCC_PROVIDER_NAME.test(value);
}

export function openShellBearerProfile({
  id,
  displayName,
  environment,
  annotations,
  refresh,
}: {
  readonly id: string;
  readonly displayName: string;
  readonly environment: string;
  readonly annotations: Readonly<Record<string, string>>;
  readonly refresh?: OpenShellProfileCredentialRefresh;
}): OpenShellProviderProfile {
  return {
    id,
    displayName,
    category: "PROVIDER_PROFILE_CATEGORY_OTHER",
    credentials: [
      {
        name: environment,
        envVars: [environment],
        required: true,
        authStyle: "bearer",
        headerName: "authorization",
        // Gateway renewal already preserves the placeholder. OpenShell rejects
        // stablePlaceholder on credentials with Gateway-managed refresh.
        ...(refresh ? { refresh } : { stablePlaceholder: true }),
      },
    ],
    // Each Agent deployment grants its own destinations and executables.
    endpoints: [],
    binaries: [],
    inferenceCapable: false,
    annotations,
  };
}

/** Read the version if the Gateway stored the expected stable-placeholder Bearer profile. */
export function openShellStaticBearerProfileVersion(
  stored: OpenShellStoredProviderProfile | undefined,
  expected: OpenShellProviderProfile,
): string | undefined {
  const definition = stored?.definition;
  const credentials = Array.isArray(definition?.credentials) ? definition.credentials : [];
  const credential = asRecord(credentials[0]);
  const expectedCredential = expected.credentials[0];
  if (
    !stored ||
    stored.id !== expected.id ||
    !/^[1-9]\d*$/.test(stored.resourceVersion) ||
    !isDeepStrictEqual(stored.annotations, expected.annotations) ||
    !definition ||
    definition.inference_capable === true ||
    (Array.isArray(definition.endpoints) && definition.endpoints.length !== 0) ||
    (Array.isArray(definition.binaries) && definition.binaries.length !== 0) ||
    (Array.isArray(definition.files) && definition.files.length !== 0) ||
    credentials.length !== 1 ||
    !credential ||
    !expectedCredential ||
    credential.name !== expectedCredential.name ||
    !isDeepStrictEqual(credential.env_vars, expectedCredential.envVars) ||
    credential.required !== true ||
    credential.auth_style !== expectedCredential.authStyle ||
    credential.header_name !== expectedCredential.headerName ||
    credential.stable_placeholder !== true ||
    credential.refresh !== undefined
  ) {
    return undefined;
  }
  return stored.resourceVersion;
}

/** Reconcile an already-built profile using the caller's selected client and Workspace. */
export async function ensureOpenShellProviderProfile(
  client: OpenShellGatewayClient,
  workspace: string,
  base: Omit<OpenShellProviderProfile, "annotations">,
  signal: AbortSignal,
): Promise<void> {
  const digest = sha256Hex(JSON.stringify(base));
  const profile: OpenShellProviderProfile = {
    ...base,
    annotations: { [PROFILE_DIGEST_ANNOTATION]: digest },
  };
  const existing = await client.getProviderProfile(workspace, base.id, signal);
  if (existing?.annotations[PROFILE_DIGEST_ANNOTATION] === digest) {
    return;
  }
  try {
    if (existing === undefined) {
      await client.importProviderProfile(workspace, profile, signal);
    } else {
      await client.updateProviderProfile(workspace, profile, existing.resourceVersion, signal);
    }
  } catch (error) {
    // A concurrent writer with the same configuration (another deployment, or a replay)
    // already stored this exact profile.
    const current = await client
      .getProviderProfile(workspace, base.id, signal)
      .catch(() => undefined);
    if (current?.annotations[PROFILE_DIGEST_ANNOTATION] !== digest) {
      throw error;
    }
  }
}
