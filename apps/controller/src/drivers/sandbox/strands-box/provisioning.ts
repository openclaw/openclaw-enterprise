import {
  destinationLimits,
  isPrivateAddress,
} from "../../compute/kubernetes/sandbox-destinations.ts";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  PatchStrategy,
  type KubernetesObject,
  type V1NetworkPolicySpec,
} from "@kubernetes/client-node";
import {
  assertExecutionAdmission,
  type AgentRevision,
  type SandboxHarnessContext,
  type SandboxNamespaceContext,
  type SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  SandboxRevisionUnsupportedError,
} from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex, validateWorkspaceNodeSetupSecret } from "@openclaw-enterprise/utils";
import { gatewayRoutingHostname } from "../../compute/kubernetes/gateway-routing-hostname.ts";
import type {
  KubernetesGatewayRoutingOptions,
  KubernetesWorkloadPeer,
} from "../../compute/kubernetes/index.ts";
import { networkPolicySpecToJson, networkPolicyToSdk } from "../../kubernetes/network-policy.ts";
import {
  GIT_COMMIT_IDENTITY_ENVIRONMENT,
  gitCommitIdentityValue,
  validGitCommitIdentityValue,
} from "../../compute/runtime-startup.ts";
import type { StrandsBoxOptions } from "./options.ts";
import { STOCK_RESPONSES_MATCH } from "./model.ts";
import {
  hasStrandsBoxPublicGitReads,
  PUBLIC_GIT,
  executionGrants,
  type Destination,
} from "./network.ts";
import {
  AGENT,
  api,
  type ExecutionContext,
  harnessResourceRef,
  HASH,
  MANAGED,
  missing,
  owned,
  OWNER,
  read,
  REVISION,
  revisionLabels,
} from "./ownership.ts";
import {
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxResourceInputs,
  strandsBoxResources,
  strandsBoxService,
  strandsBoxStaticNetworkPolicySpec,
  STRANDS_STATUS_PORT,
  type StrandsBoxEndpointEgressRule,
  type StrandsBoxGateway,
} from "./resources.ts";

export type StrandsBoxPolicySpec = Omit<
  ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
  "egress"
> & {
  readonly egress: readonly unknown[];
};

export interface PolicyRefreshParams {
  readonly driverId: string;
  readonly options: StrandsBoxOptions;
  readonly excludedCidrs: readonly string[];
  readonly verifyBeforeWrite?: ((context: ExecutionContext) => Promise<void>) | undefined;
}

export interface ProvisionHarnessParams extends PolicyRefreshParams {
  readonly dns: KubernetesWorkloadPeer;
  readonly routing: KubernetesGatewayRoutingOptions;
  readonly resolveGatewayRoute: (
    context: SandboxHarnessContext,
  ) => Promise<StrandsBoxGateway | undefined>;
}

export function policySpec(policy: KubernetesObject): unknown {
  return networkPolicySpecToJson(asRecord(policy)?.spec as V1NetworkPolicySpec);
}

// Credentials narrow the frozen ordinary grants. Replaying raw additions here
// would put an unapproved port back in the Pod's policy on every DNS refresh.
function admittedDestinations(
  revision: ExecutionContext["revision"],
  options: StrandsBoxOptions,
  excludedCidrs: readonly string[],
): readonly Destination[] {
  const ordinary = executionGrants(revision, excludedCidrs);
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    return options.kubernetes.stockLauncher ? [...ordinary, STOCK_RESPONSES_MATCH] : ordinary;
  }
  return [
    ...ordinary,
    ...deployment.networkAccessPolicy.allowed.filter((grant) => grant.requestPolicy),
    ...(hasStrandsBoxPublicGitReads(revision.sandboxPolicy?.defaults) ? [PUBLIC_GIT] : []),
  ];
}

async function networkEndpointEgress(params: PolicyRefreshParams, context: ExecutionContext) {
  const { options, excludedCidrs } = params;
  const { blocked, publicExclusions } = destinationLimits(excludedCidrs);
  const ipv4 = publicExclusions.filter((cidr) => !cidr.includes(":"));
  const ipv6 = publicExclusions.filter((cidr) => cidr.includes(":"));
  const fixed = new Map<string, StrandsBoxEndpointEgressRule>();
  // Each private address and port applies to the whole Pod. Box still checks
  // the requested host and denies private answers on public-only routes.
  const pins = new Map<string, StrandsBoxEndpointEgressRule>();
  const names = new Map<string, Destination["ports"][number][]>();
  const literals = new Set<string>();
  for (const { host, ports, publicOnly } of admittedDestinations(
    context.revision,
    options,
    excludedCidrs,
  )) {
    for (const { from: port, to: endPort } of ports) {
      const key = `${port}-${endPort}`;
      if (isIP(host)) {
        if (blocked(host)) {
          throw new Error("Strands Box refuses a protected address.");
        }
        const cidr = `${host}/${isIP(host) === 4 ? 32 : 128}`;
        if (isPrivateAddress(host)) {
          literals.add(`${cidr}:${key}`);
          pins.set(`${cidr}:${key}`, strandsBoxEndpointEgress({ cidr, port, endPort }));
        } else {
          fixed.set(`${host}:${key}`, strandsBoxEndpointEgress({ cidr, port, endPort }));
        }
        continue;
      }
      fixed.set(
        `v4:${key}`,
        strandsBoxEndpointEgress({ cidr: "0.0.0.0/0", except: ipv4, port, endPort }),
      );
      fixed.set(
        `v6:${key}`,
        strandsBoxEndpointEgress({ cidr: "::/0", except: ipv6, port, endPort }),
      );
      if (!publicOnly && !host.includes("*")) {
        const ranges = names.get(host) ?? [];
        ranges.push({ from: port, to: endPort });
        names.set(host, ranges);
      }
    }
  }
  const exactPorts = new Set<string>();
  for (const [host, ports] of names) {
    context.signal.throwIfAborted();
    // An unavailable name contributes no pins. Other names and literals
    // can still require the same address and port.
    const addresses = await lookup(host, { all: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
        return [];
      }
      throw error;
    });
    context.signal.throwIfAborted();
    for (const { from: port, to: endPort } of ports) {
      const key = `${port}-${endPort}`;
      exactPorts.add(key);
      for (const { address, family } of addresses) {
        if (isIP(address) !== family || blocked(address) || !isPrivateAddress(address)) {
          continue;
        }
        const cidr = `${address}/${family === 4 ? 32 : 128}`;
        pins.set(`${cidr}:${key}`, strandsBoxEndpointEgress({ cidr, port, endPort }));
      }
    }
  }
  return {
    fixed: [...fixed.values()],
    pins: [...pins].sort(([a], [b]) => a.localeCompare(b)).map(([, rule]) => rule),
    acceptsOldPin(rule: unknown) {
      const peer = asRecord(rule)?.to;
      const cidr = asRecord(asRecord(Array.isArray(peer) && peer[0])?.ipBlock)?.cidr;
      const [address] = typeof cidr === "string" ? cidr.split("/") : [];
      const ports = asRecord(rule)?.ports;
      const first = asRecord(Array.isArray(ports) && ports[0]);
      const port = first?.port;
      const endPort = first?.endPort ?? port;
      return (
        address !== undefined &&
        typeof cidr === "string" &&
        cidr === `${address}/${isIP(address) === 4 ? 32 : 128}` &&
        isIP(address) !== 0 &&
        isPrivateAddress(address) &&
        !blocked(address) &&
        typeof port === "number" &&
        typeof endPort === "number" &&
        (exactPorts.has(`${port}-${endPort}`) || literals.has(`${cidr}:${port}-${endPort}`)) &&
        isDeepStrictEqual(rule, strandsBoxEndpointEgress({ cidr, port, endPort }))
      );
    },
  };
}

function checkEndpointPolicy(
  policy: KubernetesObject,
  desired: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
  endpoints: Awaited<ReturnType<typeof networkEndpointEgress>>,
) {
  const { uid, resourceVersion } = policy.metadata!;
  const spec = asRecord(policySpec(policy));
  if (!uid || !resourceVersion || !Array.isArray(spec?.egress)) {
    throw new Error("Strands Box revision NetworkPolicy is not adoptable.");
  }
  const fixed = [...desired.egress, ...endpoints.fixed];
  if (
    !isDeepStrictEqual(
      { ...spec, egress: spec.egress.slice(0, fixed.length) },
      { ...desired, egress: fixed },
    ) ||
    !spec.egress.slice(fixed.length).every(endpoints.acceptsOldPin)
  ) {
    throw new Error("Strands Box revision NetworkPolicy differs from the approved endpoint rules.");
  }
  return { uid, resourceVersion, egress: spec.egress };
}

export function requireAppliedPolicy(
  policy: KubernetesObject,
  desired: StrandsBoxPolicySpec,
): void {
  if (!isDeepStrictEqual(policySpec(policy), desired)) {
    throw new Error("Strands Box revision NetworkPolicy differs from the submitted policy.");
  }
}

export function requireAdoptable(
  driverId: string,
  context: ExecutionContext,
  resource: KubernetesObject,
  expectedHash: string,
): void {
  owned(resource, context.namespace.id, driverId);
  const metadata = resource.metadata!;
  const currentHash = metadata.annotations?.[HASH];
  if (
    metadata.labels?.[AGENT] !== context.revision.agentId ||
    metadata.labels[REVISION] !== context.revision.id ||
    currentHash !== expectedHash ||
    metadata.deletionTimestamp
  ) {
    throw new Error("Strands Box revision resource is not adoptable.");
  }
}

export function requireHarnessServicePort(
  driverId: string,
  context: ExecutionContext & Partial<Pick<SandboxHarnessContext, "requirements">>,
  service: KubernetesObject,
  diagnostic: boolean,
  retainedPort?: number,
): number {
  const expectedPort = context.requirements?.environment.find(
    (entry) => entry.name === "APP_SERVER_PORT",
  );
  const port = diagnostic
    ? STRANDS_STATUS_PORT
    : expectedPort && "value" in expectedPort
      ? Number(expectedPort.value)
      : (retainedPort ?? NaN);
  const spec = asRecord(asRecord(service)?.spec);
  const ports = Array.isArray(spec?.ports) ? spec.ports : [];
  if (
    !Number.isInteger(port) ||
    service.metadata?.deletionTimestamp ||
    (spec?.type !== undefined && spec.type !== "ClusterIP") ||
    (spec?.publishNotReadyAddresses ?? false) !== diagnostic ||
    ports.length !== 1 ||
    asRecord(ports[0])?.port !== port ||
    asRecord(ports[0])?.targetPort !== port ||
    (asRecord(ports[0])?.protocol ?? "TCP") !== "TCP" ||
    !isDeepStrictEqual(spec?.selector, revisionLabels(driverId, context))
  ) {
    throw new Error("Strands Box Harness Service differs from the revision.");
  }
  return port;
}

export async function harnessServiceAddress(
  driverId: string,
  context: ExecutionContext & Partial<Pick<SandboxHarnessContext, "requirements">>,
  diagnostic: boolean,
  retainedPort?: number,
): Promise<string> {
  const ref = harnessResourceRef(driverId, context);
  const serviceName = diagnostic ? `${ref.resourceName}-status` : ref.resourceName;
  const service = await read(context, {
    apiVersion: "v1",
    kind: "Service",
    metadata: { namespace: ref.namespaceName, name: serviceName },
  });
  if (!service) {
    throw new Error("Strands Box Harness Service is unavailable.");
  }
  owned(service, context.namespace.id, driverId);
  const port = requireHarnessServicePort(driverId, context, service, diagnostic, retainedPort);
  return `${serviceName}.${ref.namespaceName}.svc:${port}`;
}

export function requirePreparedResource(
  driverId: string,
  context: SandboxHarnessContext,
  current: KubernetesObject,
  desired: KubernetesObject,
  expectedHash: string,
): void {
  requireAdoptable(driverId, context, current, expectedHash);
  if (
    current.kind !== desired.kind ||
    current.metadata?.namespace !== desired.metadata?.namespace ||
    current.metadata?.name !== desired.metadata?.name
  ) {
    throw new Error("Strands Box resource identity differs from the request.");
  }
  if (desired.kind === "Service") {
    const diagnostic =
      desired.metadata?.name === `${harnessResourceRef(driverId, context).resourceName}-status`;
    requireHarnessServicePort(driverId, context, current, diagnostic);
  }
  if (desired.kind === "ConfigMap") {
    // The annotation identifies the requested inputs. Admission can still change
    // the files that Box mounts before Kubernetes makes the ConfigMap immutable.
    const map = asRecord(current);
    if (
      map?.immutable !== true ||
      !isDeepStrictEqual(map.data, asRecord(desired)?.data) ||
      !isDeepStrictEqual(map.binaryData ?? {}, {})
    ) {
      throw new Error("Strands Box revision ConfigMap differs from the rendered inputs.");
    }
  }
}

export async function refreshEndpointPolicy(
  driverId: string,
  context: ExecutionContext,
  ref: SandboxResourceRef,
  hash: string,
  current: { uid: string; resourceVersion: string; egress: unknown[] },
  desired: StrandsBoxPolicySpec,
  verifyBeforeWrite?: () => Promise<void>,
): Promise<void> {
  if (isDeepStrictEqual(current.egress, desired.egress)) {
    return;
  }
  await verifyBeforeWrite?.();
  const patch = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: ref.resourceName,
      namespace: ref.namespaceName,
      uid: current.uid,
      resourceVersion: current.resourceVersion,
    },
    spec: { egress: desired.egress },
  };
  const applied = await api(context).patch(
    patch,
    undefined,
    undefined,
    undefined,
    undefined,
    PatchStrategy.MergePatch,
  );
  requireAdoptable(driverId, context, applied, hash);
  requireAppliedPolicy(applied, desired);
}

export async function refreshRetainedPolicy(
  params: PolicyRefreshParams,
  context: ExecutionContext,
  ref: SandboxResourceRef,
  hash: string,
  networkPolicy: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
): Promise<void> {
  const { driverId, verifyBeforeWrite } = params;
  const policy = await read(context, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { namespace: ref.namespaceName, name: ref.resourceName },
  });
  if (!policy) {
    throw new Error("Strands Box revision NetworkPolicy is missing.");
  }
  requireAdoptable(driverId, context, policy, hash);
  const endpoints = await networkEndpointEgress(params, context);
  const current = checkEndpointPolicy(policy, networkPolicy, endpoints);
  await refreshEndpointPolicy(
    driverId,
    context,
    ref,
    hash,
    current,
    { ...networkPolicy, egress: [...networkPolicy.egress, ...endpoints.fixed, ...endpoints.pins] },
    verifyBeforeWrite ? () => verifyBeforeWrite(context) : undefined,
  );
}

// An existing revision may predate the diagnostic Service. Its immutable setup
// credential may have been consumed; this Service needs only the prepared port and labels.
export async function ensureDiagnosticService(
  driverId: string,
  context: SandboxHarnessContext,
  ref: SandboxResourceRef,
  hash: string,
  verifyBeforeWrite?: () => Promise<void>,
): Promise<void> {
  const desired = strandsBoxService(
    context,
    ref.resourceName,
    revisionLabels(driverId, context),
    hash,
    true,
  );
  let current = await read(context, desired);
  if (!current) {
    await verifyBeforeWrite?.();
    try {
      current = await api(context).create(desired);
    } catch (error) {
      current = await read(context, desired);
      if (!current) {
        throw error;
      }
    }
  }
  requirePreparedResource(driverId, context, current, desired, hash);
}

export async function transportCredential(
  context: ExecutionContext,
  name: string,
  key: string,
): Promise<string> {
  const secret = await read(context, {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { namespace: context.namespace.name, name },
  });
  const labels = secret?.metadata?.labels;
  if (
    labels?.[OWNER] !== context.namespace.id ||
    labels[AGENT] !== context.revision.agentId ||
    labels[REVISION] !== context.revision.id
  ) {
    throw new Error("Prepared transport Secret must belong to this exact revision.");
  }
  const encoded = asRecord(asRecord(secret)?.data)?.[key];
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > 65536) {
    throw new Error("Prepared transport credential is unavailable.");
  }
  // Only the external listener verifier enters the prepared inputs.
  return Buffer.from(encoded, "base64").toString("utf8");
}

export async function transportVerifier(context: SandboxHarnessContext): Promise<string> {
  const variables = context.requirements.environment;
  const token = variables.find(({ name }) => name === "APP_SERVER_TOKEN");
  if (!token || !("valueFrom" in token)) {
    throw new Error("Strands Box Pod readiness requires the prepared transport Secret reference.");
  }
  const { name, key } = token.valueFrom.secretKeyRef;
  return sha256Hex(await transportCredential(context, name, key));
}

export async function gatewayRoute(
  routing: KubernetesGatewayRoutingOptions,
  context: SandboxHarnessContext,
): Promise<StrandsBoxGateway | undefined> {
  const reference = context.requirements.environment.find(
    (entry) => entry.name === "OPENCLAW_NODE_SETUP_CODE",
  );
  if (!reference) {
    return undefined;
  }
  if (!("valueFrom" in reference)) {
    throw new Error("Workspace enrollment must retain its private Secret reference.");
  }
  const secret = await read(context, {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { namespace: context.namespace.name, name: reference.valueFrom.secretKeyRef.name },
  });
  const setup = validateWorkspaceNodeSetupSecret(secret, {
    namespace: context.namespace.name,
    namespaceId: context.namespace.id,
    agentId: context.revision.agentId,
    key: reference.valueFrom.secretKeyRef.key,
  });
  const endpoint = new URL(setup.url);
  const port = Number(endpoint.port || (endpoint.protocol === "wss:" ? 443 : 80));
  if (
    endpoint.protocol !== "wss:" ||
    endpoint.hostname !== gatewayRoutingHostname(routing) ||
    port !== (routing.endpointPort ?? 443)
  ) {
    throw new Error("Strands Box workspace enrollment must use the installation Gateway route.");
  }
  // Keep the receiver's immutable workload.json byte-compatible across Worker upgrades.
  return { host: endpoint.hostname, port, egress: strandsBoxGatewayEgress(routing) };
}

// The Worker can stop after creating the immutable inputs but before creating
// the Deployment. Recover only the launch value, including its absence. Always
// regenerate the command and compare the entire ConfigMap before adoption.
async function gitIdentityInput(
  driverId: string,
  context: SandboxHarnessContext,
  metadata: { namespace: string; name: string },
  hash: string,
): Promise<string | undefined> {
  if (!context.revision.repositoryCredentials) {
    return undefined;
  }
  const config = await read(context, { apiVersion: "v1", kind: "ConfigMap", metadata });
  if (!config) {
    const identity = await context.resolveGitCommitIdentity?.(context.signal);
    return identity && gitCommitIdentityValue(identity);
  }
  requireAdoptable(driverId, context, config, hash);
  const map = asRecord(config);
  const workload = asRecord(map?.data)?.["workload.json"];
  if (
    config.kind !== "ConfigMap" ||
    config.metadata?.namespace !== metadata.namespace ||
    config.metadata.name !== metadata.name ||
    map?.immutable !== true ||
    typeof workload !== "string"
  ) {
    throw new Error("Strands Box revision ConfigMap is not adoptable.");
  }
  let retained: unknown;
  try {
    const manifest = asRecord(JSON.parse(workload));
    retained = asRecord(manifest?.environment)?.[GIT_COMMIT_IDENTITY_ENVIRONMENT];
  } catch {
    throw new Error("Strands Box workload is invalid.");
  }
  if (retained !== undefined && !validGitCommitIdentityValue(retained)) {
    throw new Error("Invalid Strands Box Git commit identity.");
  }
  return retained;
}

export async function provisionHarnessResources(
  params: ProvisionHarnessParams,
  context: SandboxHarnessContext,
): Promise<SandboxResourceRef> {
  const { driverId, options, dns, routing, excludedCidrs, resolveGatewayRoute, verifyBeforeWrite } =
    params;
  const ref = harnessResourceRef(driverId, context);
  assertExecutionAdmission(context.revision);
  if (context.requirements.credentialAttachments.length !== 0) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_HARNESS_UNSUPPORTED",
      "This Strands Box driver supports ordinary dedicated Codex revisions only.",
    );
  }
  // Only immutable workload inputs affect adoption. The current opt-out for
  // new grants cannot revoke, change or create routes on a retained revision.
  const hash = sha256Hex(
    JSON.stringify([
      5,
      context.requirements,
      options.kubernetes,
      excludedCidrs,
      dns,
      routing,
      context.revision.sandboxPolicy,
      context.revision.credentialDeployment?.networkAccessPolicy,
    ]),
  );
  const labels = revisionLabels(driverId, context);
  // Validate the revision and tenant before adopting or creating a deployment.
  const inputs = strandsBoxResourceInputs(context, options, labels, dns, routing, excludedCidrs);
  const { networkPolicy } = inputs;
  const metadata = { namespace: ref.namespaceName, name: ref.resourceName };
  // A completed preparation is immutable, including its exact input identity.
  // Do not re-read an enrollment Secret that Compute may already have retired.
  const existing = await read(context, { apiVersion: "apps/v1", kind: "Deployment", metadata });
  if (existing) {
    requireAdoptable(driverId, context, existing, hash);
    await refreshRetainedPolicy(params, context, ref, hash, networkPolicy);
    await ensureDiagnosticService(
      driverId,
      context,
      ref,
      hash,
      verifyBeforeWrite ? () => verifyBeforeWrite(context) : undefined,
    );
    return ref;
  }
  if (context.existingHarnessOnly) {
    throw new DependencyUnavailableError(
      "Strands Box maintenance cannot recreate a missing revision workload.",
    );
  }
  const transportHash = await transportVerifier(context);
  const gateway = await resolveGatewayRoute(context);
  const endpoints = await networkEndpointEgress(params, context);
  const endpointEgress = [...endpoints.fixed, ...endpoints.pins];
  const resolvedPolicy = {
    ...networkPolicy,
    egress: [...networkPolicy.egress, ...endpointEgress],
  };
  const resources = strandsBoxResources(
    context,
    options,
    ref.resourceName,
    labels,
    hash,
    transportHash,
    gateway,
    inputs,
    endpointEgress,
    await gitIdentityInput(driverId, context, metadata, hash),
  );
  // Preflight all names before creating any object. Revalidate the object actually
  // found when creating or adopting each name because another writer may have arrived.
  for (const resource of resources) {
    const current = await read(context, resource);
    if (current) {
      requirePreparedResource(driverId, context, current, resource, hash);
      if (resource.kind === "NetworkPolicy") {
        checkEndpointPolicy(current, networkPolicy, endpoints);
      }
    }
  }
  for (const resource of resources) {
    let current = await read(context, resource);
    let created = false;
    if (!current) {
      await verifyBeforeWrite?.(context);
      try {
        current = await api(context).create(networkPolicyToSdk(resource));
        created = true;
      } catch (error) {
        current = await read(context, resource);
        if (!current) {
          throw error;
        }
      }
    }
    requirePreparedResource(driverId, context, current, resource, hash);
    if (resource.kind === "NetworkPolicy") {
      if (created) {
        requireAppliedPolicy(current, resolvedPolicy);
      } else {
        const policy = checkEndpointPolicy(current, networkPolicy, endpoints);
        await refreshEndpointPolicy(
          driverId,
          context,
          ref,
          hash,
          policy,
          resolvedPolicy,
          verifyBeforeWrite ? () => verifyBeforeWrite(context) : undefined,
        );
      }
    }
  }
  return ref;
}

export async function cleanupHarnessResources(
  driverId: string,
  context: SandboxNamespaceContext,
  exact: SandboxResourceRef | undefined,
  revision: Readonly<AgentRevision> | undefined,
): Promise<void> {
  const staged = revision?.credentialDeployment !== undefined;
  const auth = revision?.harnessAuth;
  const pinned =
    staged || (auth?.method === "credential_source" && auth.startup?.delivery === "interceptor");
  // Stop the workload before deleting its immutable inputs or exposure. A
  // retry resumes at the same ownership-fenced objects; PVCs are never listed.
  for (const [apiVersion, kind, suffix = ""] of [
    ["apps/v1", "Deployment"],
    ["v1", "Service"],
    ...(exact ? [["v1", "Service", "-status"] as const] : []),
    ["networking.k8s.io/v1", "NetworkPolicy"],
    ...(staged || !exact
      ? ([
          ["v1", "Secret", "-material"],
          ["v1", "Secret", "-refresh"],
        ] as const)
      : []),
    ["v1", "Secret"],
    ...(staged ? [["v1", "ConfigMap", "-release"] as const] : []),
    ...(exact ? [["v1", "ConfigMap", "-listener"] as const] : []),
    ["v1", "ConfigMap"],
  ] as const) {
    const resources = exact
      ? [
          await read(context, {
            apiVersion,
            kind,
            metadata: {
              namespace: context.namespace.name,
              name: `${exact.resourceName}${suffix}`,
            },
          }),
        ].filter((resource): resource is KubernetesObject => resource !== undefined)
      : (
          await api(context).list(
            apiVersion,
            kind === "Secret" ? "ConfigMap" : kind,
            context.namespace.name,
            undefined,
            undefined,
            undefined,
            undefined,
            `${MANAGED}=${sha256Hex(driverId, 20)},${OWNER}=${context.namespace.id}`,
          )
        ).items;
    for (const candidate of resources) {
      if (
        !exact &&
        (suffix === "-material" || suffix === "-refresh") &&
        !/^strands-[a-f0-9]{32}$/u.test(candidate.metadata?.name ?? "")
      ) {
        continue;
      }
      const resource =
        !exact && kind === "Secret"
          ? await read(context, {
              apiVersion,
              kind,
              metadata: {
                namespace: context.namespace.name,
                name: candidate.metadata!.name! + suffix,
              },
            })
          : { ...candidate, apiVersion, kind };
      if (!resource) {
        continue;
      }
      owned(resource, context.namespace.id, driverId);
      const uid = resource.metadata?.uid;
      if (!uid) {
        throw new Error("Cannot remove a Strands Box resource without its exact UID.");
      }
      if (kind === "Deployment" && pinned) {
        const pin = await read(context, {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: {
            name: resource.metadata!.name! + "-listener",
            namespace: context.namespace.name,
          },
        });
        if (pin && asRecord(asRecord(pin)?.data)?.deploymentUid !== uid) {
          throw new Error("Refusing to retire a replacement Box execution.");
        }
      }
      try {
        await api(context).delete(
          resource,
          undefined,
          undefined,
          undefined,
          undefined,
          "Foreground",
          { preconditions: { uid } },
        );
      } catch (error) {
        if (!missing(error)) {
          throw error;
        }
      }
      const deadline = Date.now() + 40_000;
      while (await read(context, resource)) {
        if (Date.now() >= deadline) {
          throw new Error("Strands Box resource deletion is not yet confirmed.");
        }
        await delay(250, undefined, { signal: context.signal });
      }
    }
    if (kind === "Deployment" && (pinned || !exact)) {
      // Foreground deletion does not account for an orphan. Keep the
      // listener pin and other evidence until the execution Pod is absent.
      const pin =
        exact &&
        (await read(context, {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: { name: exact.resourceName + "-listener", namespace: context.namespace.name },
        }));
      const podUid = asRecord(asRecord(pin)?.data)?.podUid;
      const pods = await api(context).list("v1", "Pod", context.namespace.name);
      if (
        asRecord(pods.metadata)?.continue ||
        pods.metadata?._continue ||
        pods.items.some(({ metadata }) => {
          const labels = metadata?.labels;
          return (
            (podUid && metadata?.uid === podUid) ||
            (labels?.[MANAGED] === sha256Hex(driverId, 20) &&
              labels[OWNER] === context.namespace.id &&
              (!exact ||
                (labels[AGENT] === exact.agentId && labels[REVISION] === exact.revisionId)))
          );
        })
      ) {
        throw new DependencyUnavailableError("Strands Box execution termination is unconfirmed.");
      }
    }
  }
}
