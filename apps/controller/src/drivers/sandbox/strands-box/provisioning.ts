import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  PatchStrategy,
  type KubernetesObject,
  type V1NetworkPolicySpec,
} from "@kubernetes/client-node";
import type {
  AgentRevision,
  SandboxHarnessContext,
  SandboxNamespaceContext,
  SandboxResourceRef,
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
import type { StrandsBoxNetworkEgressMode } from "./model.ts";
import { legacyStockHashOptions, runtimeHashOptions, type StrandsBoxOptions } from "./options.ts";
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
  strandsBoxPublicHttps443Egress,
  strandsBoxResourceInputs,
  strandsBoxResources,
  strandsBoxService,
  strandsBoxStaticNetworkPolicySpec,
  STRANDS_STATUS_PORT,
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
  readonly networkEgressMode: StrandsBoxNetworkEgressMode;
  readonly resolveEndpointAddresses: (
    signal: AbortSignal,
  ) => Promise<{ cidr: string; port: number }[]>;
  readonly verifyBeforeWrite?: ((context: ExecutionContext) => Promise<void>) | undefined;
}

export interface ProvisionHarnessParams extends PolicyRefreshParams {
  readonly guardedModelOnly: boolean;
  readonly dns: KubernetesWorkloadPeer;
  readonly routing: KubernetesGatewayRoutingOptions;
  readonly resolveGatewayRoute: (
    context: SandboxHarnessContext,
  ) => Promise<StrandsBoxGateway | undefined>;
}

export function policySpec(policy: KubernetesObject): unknown {
  return networkPolicySpecToJson(asRecord(policy)?.spec as V1NetworkPolicySpec);
}

export async function endpointAddresses(
  options: StrandsBoxOptions,
  signal: AbortSignal,
): Promise<{ cidr: string; port: number }[]> {
  const addresses = new Map<string, { cidr: string; port: number }>();
  for (const endpoint of options.policy.network.endpoints) {
    signal.throwIfAborted();
    const resolved = await lookup(endpoint.host, { all: true });
    signal.throwIfAborted();
    if (resolved.length === 0) {
      throw new Error("Strands Box endpoint has no resolved addresses.");
    }
    for (const address of resolved) {
      if (!isIP(address.address) || ![4, 6].includes(address.family)) {
        throw new Error("Strands Box endpoint returned an invalid address.");
      }
      for (const port of endpoint.ports) {
        const cidr = `${address.address}/${address.family === 4 ? 32 : 128}`;
        addresses.set(`${cidr}:${port}`, { cidr, port });
      }
    }
  }
  return [...addresses.values()].sort((a, b) => a.cidr.localeCompare(b.cidr) || a.port - b.port);
}

export async function networkEndpointEgress(
  options: StrandsBoxOptions,
  networkEgressMode: StrandsBoxNetworkEgressMode,
  signal: AbortSignal,
  resolveEndpointAddresses: (signal: AbortSignal) => Promise<{ cidr: string; port: number }[]>,
) {
  if (networkEgressMode === "public-https-443") {
    return strandsBoxPublicHttps443Egress(options.policy.network.excludedCidrs ?? []);
  }
  const resolved = await resolveEndpointAddresses(signal);
  return resolved.map(strandsBoxEndpointEgress);
}

export function isPinnedEndpointRule(options: StrandsBoxOptions, rule: unknown): boolean {
  const to = asRecord(rule)?.to;
  if (!Array.isArray(to)) {
    return false;
  }
  const cidr = asRecord(asRecord(to[0])?.ipBlock)?.cidr;
  const [address, prefix, ...extra] = typeof cidr === "string" ? cidr.split("/") : [];
  const family = isIP(address ?? "");
  const ports = asRecord(rule)?.ports;
  const port = Array.isArray(ports) ? asRecord(ports[0])?.port : undefined;
  return (
    typeof cidr === "string" &&
    Boolean(family) &&
    extra.length === 0 &&
    prefix === (family === 4 ? "32" : "128") &&
    typeof port === "number" &&
    options.policy.network.endpoints.some((endpoint) => endpoint.ports.includes(port)) &&
    isDeepStrictEqual(rule, strandsBoxEndpointEgress({ cidr, port }))
  );
}

export function checkEndpointPolicy(
  options: StrandsBoxOptions,
  networkEgressMode: StrandsBoxNetworkEgressMode,
  policy: KubernetesObject,
  desired: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
  legacyStockHash?: string,
) {
  const { uid, resourceVersion, annotations } = policy.metadata!;
  const currentHash = annotations?.[HASH];
  const spec = asRecord(policySpec(policy));
  if (!uid || !resourceVersion || !Array.isArray(spec?.egress)) {
    throw new Error("Strands Box revision NetworkPolicy is not adoptable.");
  }
  const staticEgress = [];
  const ipBlockEgress = [];
  for (const rule of spec.egress) {
    const to = asRecord(rule)?.to;
    if (!Array.isArray(to) || !to.some((peer) => asRecord(peer)?.ipBlock !== undefined)) {
      staticEgress.push(rule);
      continue;
    }
    if (networkEgressMode === "public-https-443") {
      ipBlockEgress.push(rule);
      continue;
    }
    if (!isPinnedEndpointRule(options, rule)) {
      throw new Error("Strands Box endpoint rule differs from an exact approved destination.");
    }
  }
  if (networkEgressMode === "public-https-443") {
    const matchesPublic443 = isDeepStrictEqual(
      ipBlockEgress,
      strandsBoxPublicHttps443Egress(options.policy.network.excludedCidrs ?? []),
    );
    const isValidatedLegacyStockCutover =
      legacyStockHash !== undefined &&
      currentHash === legacyStockHash &&
      ipBlockEgress.length > 0 &&
      ipBlockEgress.every((rule) => isPinnedEndpointRule(options, rule));
    if (!matchesPublic443 && !isValidatedLegacyStockCutover) {
      throw new Error("Strands Box public-https-443 egress rules differ from the rendered policy.");
    }
  }
  if (!isDeepStrictEqual({ ...spec, egress: staticEgress }, desired)) {
    throw new Error("Strands Box revision NetworkPolicy differs from the rendered policy.");
  }
  return { uid, resourceVersion, hash: currentHash, egress: spec.egress };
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
  expectedHashes: string | readonly string[],
): void {
  owned(resource, context.namespace.id, driverId);
  const metadata = resource.metadata!;
  const currentHash = metadata.annotations?.[HASH];
  const hashMatches =
    typeof expectedHashes === "string"
      ? currentHash === expectedHashes
      : typeof currentHash === "string" && expectedHashes.includes(currentHash);
  if (
    metadata.labels?.[AGENT] !== context.revision.agentId ||
    metadata.labels[REVISION] !== context.revision.id ||
    !hashMatches ||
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
  expectedHashes: string | readonly string[],
): void {
  requireAdoptable(driverId, context, current, expectedHashes);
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
  current: { uid: string; resourceVersion: string; hash: string | undefined; egress: unknown[] },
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
  acceptedHashes: readonly string[],
  legacyStockHash: string | undefined,
  networkPolicy: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
): Promise<void> {
  const { driverId, options, networkEgressMode, resolveEndpointAddresses, verifyBeforeWrite } =
    params;
  const policy = await read(context, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { namespace: ref.namespaceName, name: ref.resourceName },
  });
  if (!policy) {
    throw new Error("Strands Box revision NetworkPolicy is missing.");
  }
  requireAdoptable(driverId, context, policy, acceptedHashes);
  const current = checkEndpointPolicy(
    options,
    networkEgressMode,
    policy,
    networkPolicy,
    legacyStockHash,
  );
  const endpointEgress = await networkEndpointEgress(
    options,
    networkEgressMode,
    context.signal,
    resolveEndpointAddresses,
  );
  await refreshEndpointPolicy(
    driverId,
    context,
    ref,
    current.hash ?? hash,
    current,
    {
      ...networkPolicy,
      egress: [...networkPolicy.egress, ...endpointEgress],
    },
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
  acceptedHashes: readonly string[] = [hash],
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
  let created = false;
  if (!current) {
    await verifyBeforeWrite?.();
    try {
      current = await api(context).create(desired);
      created = true;
    } catch (error) {
      current = await read(context, desired);
      if (!current) {
        throw error;
      }
    }
  }
  requirePreparedResource(driverId, context, current, desired, created ? hash : acceptedHashes);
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

export async function provisionHarnessResources(
  params: ProvisionHarnessParams,
  context: SandboxHarnessContext,
): Promise<SandboxResourceRef> {
  const {
    driverId,
    options,
    networkEgressMode,
    guardedModelOnly,
    dns,
    routing,
    resolveEndpointAddresses,
    resolveGatewayRoute,
    verifyBeforeWrite,
  } = params;
  const ref = harnessResourceRef(driverId, context);
  if (
    context.revision.egressPlan !== undefined ||
    context.requirements.credentialAttachments.length !== 0
  ) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_HARNESS_UNSUPPORTED",
      "This Strands Box driver supports ordinary dedicated Codex revisions only.",
    );
  }
  const hash = sha256Hex(
    JSON.stringify([
      4,
      context.requirements,
      runtimeHashOptions(options, networkEgressMode),
      dns,
      routing,
    ]),
  );
  const legacyStockOptions = legacyStockHashOptions(options);
  const legacyStockHash = legacyStockOptions
    ? sha256Hex(JSON.stringify([4, context.requirements, legacyStockOptions, dns, routing]))
    : undefined;
  const acceptedHashes = legacyStockHash ? [hash, legacyStockHash] : [hash];
  const labels = revisionLabels(driverId, context);
  // Validate the revision and tenant before adopting or creating a deployment.
  const inputs = strandsBoxResourceInputs(context, options, labels, dns, routing, guardedModelOnly);
  const { networkPolicy } = inputs;
  const metadata = { namespace: ref.namespaceName, name: ref.resourceName };
  // A completed preparation is immutable, including its exact input identity.
  // Do not re-read an enrollment Secret that Compute may already have retired.
  const existing = await read(context, { apiVersion: "apps/v1", kind: "Deployment", metadata });
  if (existing) {
    requireAdoptable(driverId, context, existing, acceptedHashes);
    const adoptedHash = existing.metadata?.annotations?.[HASH] ?? hash;
    await refreshRetainedPolicy(
      params,
      context,
      ref,
      adoptedHash,
      acceptedHashes,
      legacyStockHash,
      networkPolicy,
    );
    await ensureDiagnosticService(
      driverId,
      context,
      ref,
      adoptedHash,
      acceptedHashes,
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
  const endpointEgress = await networkEndpointEgress(
    options,
    networkEgressMode,
    context.signal,
    resolveEndpointAddresses,
  );
  const resolvedPolicy = {
    ...networkPolicy,
    egress: [...networkPolicy.egress, ...endpointEgress],
  };
  let resourceHash = hash;
  if (legacyStockHash !== undefined) {
    const existingConfigMap = await read(context, {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata,
    });
    if (existingConfigMap?.metadata?.annotations?.[HASH] === legacyStockHash) {
      resourceHash = legacyStockHash;
    }
  }
  const resources = strandsBoxResources(
    context,
    options,
    ref.resourceName,
    labels,
    resourceHash,
    transportHash,
    gateway,
    inputs,
    endpointEgress,
  );
  // Preflight all names before creating any object. Revalidate the object actually
  // found when creating or adopting each name because another writer may have arrived.
  for (const resource of resources) {
    const current = await read(context, resource);
    if (current) {
      requirePreparedResource(driverId, context, current, resource, acceptedHashes);
      if (resource.kind === "NetworkPolicy") {
        checkEndpointPolicy(options, networkEgressMode, current, networkPolicy, legacyStockHash);
      }
    }
  }
  await verifyBeforeWrite?.(context);
  for (const resource of resources) {
    let current = await read(context, resource);
    let created = false;
    if (!current) {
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
    requirePreparedResource(
      driverId,
      context,
      current,
      resource,
      created ? resourceHash : acceptedHashes,
    );
    if (resource.kind === "NetworkPolicy") {
      if (created) {
        requireAppliedPolicy(current, resolvedPolicy);
      } else {
        const policy = checkEndpointPolicy(
          options,
          networkEgressMode,
          current,
          networkPolicy,
          legacyStockHash,
        );
        await refreshEndpointPolicy(
          driverId,
          context,
          ref,
          policy.hash ?? resourceHash,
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
