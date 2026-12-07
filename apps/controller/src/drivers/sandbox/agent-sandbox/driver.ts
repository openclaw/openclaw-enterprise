import {
  KubernetesObjectApi,
  type KubernetesObject,
  type V1NetworkPolicySpec,
} from "@kubernetes/client-node";
import { isDeepStrictEqual } from "node:util";
import { isIP } from "node:net";
import { createHash, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import type {
  AgentRevision,
  ErrorDetail,
  SandboxDriver,
  SandboxHarnessContext,
  SandboxHarnessEndpoint,
  SandboxNamespaceContext,
  SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";
import { SandboxEndpointPending } from "../endpoint-pending.ts";
import {
  networkPolicySpecToJson,
  networkPolicyToSdk,
  resolverEgress,
} from "../../kubernetes/network-policy.ts";
import { strandsBoxGatewayEgress } from "../strands-box/resources.ts";
import type { KubernetesGatewayRoutingOptions } from "../../compute/kubernetes/gateway-routing-schema.ts";
import { AGENT_READINESS_ENTRYPOINT } from "../../compute/kubernetes/runtime-entrypoints.ts";
import { ComputeStopYieldedError } from "../../compute/operation-context.ts";
import { savedModelProvider } from "../../compute/model-provider.ts";
import {
  pluginRuntimeSpecForRevision,
  pluginRuntimeConfigMapData,
  PLUGIN_RUNTIME_DIRECTORY,
  PLUGIN_RUNTIME_MANIFEST,
  PLUGIN_RUNTIME_CODEX_CONFIG,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
  PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT,
  PLUGIN_RUNTIME_READY_MARKER,
} from "../../compute/plugin-runtime.ts";

const API_VERSION = "agents.x-k8s.io/v1beta1";
const OWNER = "openclaw.dev/sandbox-owner";
type GuardedMutation = <T>(operation: () => Promise<T>) => Promise<T>;
export const AGENT_SANDBOX_READINESS_COMMAND = [
  "node",
  "-e",
  `const http = require("node:http");
const request = http.get({host:"127.0.0.1",port:18791,path:"/readyz",timeout:1500}, (response) => {
  response.resume();
  if (response.statusCode !== 200) process.exit(1);
  eval(${JSON.stringify(AGENT_READINESS_ENTRYPOINT)});
});
request.on("timeout", () => request.destroy());
request.on("error", () => process.exit(1));`,
];

export interface LocalFixture {
  readonly namespace: string;
  readonly hostname: string;
  readonly podLabels: Readonly<Record<string, string>>;
  readonly port: number;
  readonly secretKey: string;
  readonly credentialSha256: string;
}

export interface LocalGateway {
  readonly routing: KubernetesGatewayRoutingOptions;
  readonly dns: {
    readonly namespace: string;
    readonly podLabels: Readonly<Record<string, string>>;
  };
}

export const configurationSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["runtimeClassName", "fixture"],
  properties: {
    runtimeClassName: {
      type: "string",
      minLength: 1,
      maxLength: 253,
      pattern: "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$",
    },
    fixture: {
      type: "object",
      additionalProperties: false,
      required: ["namespace", "hostname", "podLabels", "port", "secretKey", "credentialSha256"],
      properties: {
        namespace: {
          type: "string",
          minLength: 1,
          maxLength: 63,
          pattern: "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$",
        },
        hostname: {
          type: "string",
          maxLength: 253,
          pattern: "^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+test$",
        },
        podLabels: {
          type: "object",
          minProperties: 1,
          additionalProperties: { type: "string", minLength: 1 },
        },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        secretKey: { const: "OPENAI_API_KEY" },
        credentialSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
    },
  },
});

export function validateConfiguration(): readonly ErrorDetail[] {
  return [];
}

function client(context: SandboxNamespaceContext): KubernetesObjectApi {
  context.signal.throwIfAborted();
  if (!(context.kubernetes instanceof KubernetesObjectApi)) {
    throw new Error("Agent Sandbox requires Compute's Kubernetes object client.");
  }
  return context.kubernetes;
}

function missing(error: unknown): boolean {
  const value = asRecord(error);
  return [value?.code, value?.statusCode, asRecord(value?.response)?.statusCode].includes(404);
}

async function read(
  context: SandboxNamespaceContext,
  target: KubernetesObject,
): Promise<KubernetesObject | undefined> {
  try {
    if (!target.apiVersion || !target.kind || !target.metadata?.name) {
      throw new Error("Invalid Sandbox reference.");
    }
    return await client(context).read({
      apiVersion: target.apiVersion,
      kind: target.kind,
      metadata: {
        name: target.metadata.name,
        ...(target.metadata.namespace ? { namespace: target.metadata.namespace } : {}),
      },
    });
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}

// Kubernetes adds default fields. Compare every requested field and require exact arrays.
function containsExpected(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => containsExpected(actual[index], item))
    );
  }
  const object = asRecord(expected);
  if (object) {
    const candidate = asRecord(actual);
    return (
      candidate !== undefined &&
      Object.entries(object).every(([key, value]) => containsExpected(candidate[key], value))
    );
  }
  return actual === expected;
}

function equalKubernetesJson(actual: unknown, expected: unknown): boolean {
  if (actual === undefined) {
    return false;
  }
  return isDeepStrictEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(JSON.stringify(expected)),
  );
}

/** Experimental Core Sandbox lifecycle. Operators must qualify the selected runtime. */
export class AgentSandboxDriver implements SandboxDriver {
  readonly capability = "sandbox" as const;
  readonly implementation = "agent-sandbox";
  readonly facets = Object.freeze(["filesystem"] as const);
  readonly supportsHarnessExecutionMode = Object.freeze({
    openclaw: Object.freeze({
      embedded: Object.freeze({ supported: false }),
      dedicated: Object.freeze({ supported: false }),
    }),
  });

  readonly id: string;
  private readonly runtimeClassName: string;
  private readonly fixture: LocalFixture | undefined;
  private readonly gateway: LocalGateway | undefined;

  constructor(
    id: string,
    runtimeClassName: string,
    sameCluster: boolean,
    fixture?: LocalFixture,
    gateway?: LocalGateway,
  ) {
    if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/u.test(runtimeClassName)) {
      throw new Error("Agent Sandbox requires an operator-qualified RuntimeClass name.");
    }
    if (sameCluster !== true) {
      throw new Error("Agent Sandbox requires the same-cluster provider topology.");
    }
    this.id = id;
    this.runtimeClassName = runtimeClassName;
    if (
      fixture &&
      (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/u.test(fixture.namespace) ||
        fixture.hostname.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/u.test(fixture.hostname) ||
        !Number.isInteger(fixture.port) ||
        fixture.port < 1 ||
        fixture.port > 65535 ||
        fixture.secretKey !== "OPENAI_API_KEY" ||
        !/^[a-f0-9]{64}$/u.test(fixture.credentialSha256) ||
        Object.keys(fixture.podLabels).length === 0 ||
        Object.entries(fixture.podLabels).some(
          ([key, value]) => !/^[A-Za-z0-9._/-]+$/u.test(key) || !/^[A-Za-z0-9._-]+$/u.test(value),
        ))
    ) {
      throw new Error(
        "Agent Sandbox requires an exact local fixture peer and credential reference.",
      );
    }
    this.fixture = fixture;
    if (gateway) {
      if (!fixture) {
        throw new Error("Agent Sandbox Gateway requires the local model fixture.");
      }
      const { routing, dns } = gateway;
      const localHost = `occ-gateway-${sha256Hex(`${routing.gatewayNamespace}/${routing.gatewayName}`, 12)}.${routing.envoyNamespace}.svc`;
      if (
        routing.public !== undefined ||
        ![localHost, `${localHost}.cluster.local`].includes(routing.hostname ?? "") ||
        (routing.endpointPort !== undefined && routing.endpointPort !== 443) ||
        !dns.namespace ||
        Object.keys(dns.podLabels).length === 0
      ) {
        throw new Error("Agent Sandbox requires the exact local Envoy Gateway and DNS peer.");
      }
    }
    this.gateway = gateway;
  }

  harnessResource(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    const { namespace, revision } = context;
    if (revision.namespaceId !== namespace.id || revision.sandboxDriverId !== this.id) {
      throw new Error("Agent Sandbox revision ownership does not match.");
    }
    return {
      namespaceName: namespace.name,
      resourceName: `oce-as-${sha256Hex(JSON.stringify([namespace.id, revision.agentId, revision.id]), 32)}`,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
  }

  private labels(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): Record<string, string> {
    return {
      [OWNER]: sha256Hex(this.id, 20),
      "openclaw.dev/namespace": context.namespace.id,
      "openclaw.dev/agent": context.revision.agentId,
      "openclaw.dev/revision": context.revision.id,
      "openclaw.dev/workload-role": "agent",
    };
  }

  private target(ref: SandboxResourceRef): KubernetesObject {
    return {
      apiVersion: API_VERSION,
      kind: "Sandbox",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName },
    };
  }

  private stopClaim(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): KubernetesObject {
    const ref = this.harnessResource(context);
    return {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: `${ref.resourceName}-stop`,
        namespace: ref.namespaceName,
        labels: this.labels(context),
      },
    };
  }

  private requireStopClaim(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
    claim: KubernetesObject,
  ): { sandboxUid: string; podUid?: string } {
    const expected = this.stopClaim(context);
    const data = asRecord(asRecord(claim)?.data);
    if (
      claim.metadata?.name !== expected.metadata?.name ||
      claim.metadata?.namespace !== expected.metadata?.namespace ||
      !claim.metadata?.uid ||
      claim.metadata?.deletionTimestamp ||
      !containsExpected(claim.metadata?.labels, this.labels(context)) ||
      asRecord(claim)?.immutable !== true ||
      asRecord(claim)?.binaryData !== undefined ||
      !data ||
      typeof data.sandboxUid !== "string" ||
      !data.sandboxUid ||
      (data.podUid !== undefined && (typeof data.podUid !== "string" || !data.podUid)) ||
      Object.keys(data).some((key) => key !== "sandboxUid" && key !== "podUid")
    ) {
      throw new Error("Agent Sandbox stop claim does not match its ownership.");
    }
    return {
      sandboxUid: data.sandboxUid,
      ...(typeof data.podUid === "string" ? { podUid: data.podUid } : {}),
    };
  }

  private async guarded<T>(
    context: SandboxNamespaceContext,
    operation: (mutate: GuardedMutation) => Promise<T>,
  ): Promise<T> {
    const name = `oce-as-lock-${sha256Hex(JSON.stringify([this.id, context.namespace.id]), 32)}`;
    const token = randomUUID();
    const lock = {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name,
        namespace: context.namespace.name,
        labels: { [OWNER]: sha256Hex(this.id, 20), "openclaw.dev/namespace": context.namespace.id },
      },
      immutable: true,
      data: { operation: token },
    } as KubernetesObject;
    context.signal.throwIfAborted();
    // Create is the lock: a conflict is never adopted or stolen.
    const created = await client(context).create(lock);
    if (
      created.metadata?.name !== name ||
      created.metadata.namespace !== context.namespace.name ||
      !created.metadata.uid ||
      !containsExpected(created.metadata.labels, lock.metadata?.labels) ||
      asRecord(asRecord(created)?.data)?.operation !== token ||
      asRecord(created)?.immutable !== true
    ) {
      throw new Error("Agent Sandbox operation lock could not be verified.");
    }
    const uid = created.metadata.uid;
    let uncertain = false;
    const mutate: GuardedMutation = async (write) => {
      context.signal.throwIfAborted();
      try {
        const result = await write();
        context.signal.throwIfAborted();
        return result;
      } catch (error) {
        uncertain = true;
        throw error;
      }
    };
    try {
      return await operation(mutate);
    } finally {
      // Cancellation or an uncertain write leaves the lock for operator recovery.
      if (!uncertain && !context.signal.aborted) {
        await client(context).delete(
          created,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { preconditions: { uid } },
        );
      }
    }
  }

  private service(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): KubernetesObject {
    const ref = this.harnessResource(context);
    const labels = this.labels(context);
    return {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName, labels },
      spec: {
        type: "ClusterIP",
        selector: { ...labels, "openclaw.dev/network-profile": "provider-fenced-v1" },
        ports: [{ name: "websocket", protocol: "TCP", port: 18790, targetPort: 18790 }],
      },
    } as KubernetesObject;
  }

  private launchFiles(
    context: SandboxHarnessContext,
  ): { data: Readonly<Record<string, string>>; endpoint: URL } | undefined {
    if (!this.fixture) {
      if (context.requirements.files.length) {
        throw new Error("Agent Sandbox cannot accept workload files without a fixture.");
      }
      return undefined;
    }
    const provider = savedModelProvider(context.revision.harness.configuration);
    if (
      !provider ||
      provider.protocol !== "openai-responses" ||
      provider.supportsStandaloneWebSearch
    ) {
      throw new Error("Agent Sandbox requires the admitted fixture Responses provider.");
    }
    const runtime = pluginRuntimeSpecForRevision(context.revision, undefined, provider.baseUrl);
    if (!runtime || runtime.kind !== "codex" || Object.keys(runtime.selections).length !== 0) {
      throw new Error("Agent Sandbox refuses plugin selections.");
    }
    const data = pluginRuntimeConfigMapData(runtime);
    const expected = new Map([
      [PLUGIN_RUNTIME_MANIFEST, PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT],
      [PLUGIN_RUNTIME_CODEX_CONFIG, PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT],
    ]);
    if (context.requirements.files.length !== expected.size) {
      throw new Error("Agent Sandbox requires the exact generated Codex workload files.");
    }
    for (const file of context.requirements.files) {
      if (
        expected.get(file.name) !== file.environmentVariable ||
        data[file.name] !== file.content ||
        !expected.delete(file.name)
      ) {
        throw new Error("Agent Sandbox workload files differ from the admitted revision.");
      }
    }
    return { data, endpoint: new URL(provider.baseUrl) };
  }

  private launchConfig(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
    data: Readonly<Record<string, string>>,
  ): KubernetesObject {
    const ref = this.harnessResource(context);
    return {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: ref.resourceName,
        namespace: ref.namespaceName,
        labels: this.labels(context),
      },
      immutable: true,
      data,
    } as KubernetesObject;
  }

  private requireLaunchConfig(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
    resource: KubernetesObject,
    data?: Readonly<Record<string, string>>,
  ): void {
    this.requireOwner(resource, context);
    const observed = asRecord(resource);
    if (
      resource.metadata?.deletionTimestamp ||
      observed?.immutable !== true ||
      observed.binaryData !== undefined ||
      (data !== undefined && !isDeepStrictEqual(observed.data, data))
    ) {
      throw new Error("Agent Sandbox launch ConfigMap does not match the revision.");
    }
  }

  private requireService(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
    service: KubernetesObject,
  ): void {
    this.requireOwner(service, context);
    const spec = asRecord(asRecord(service)?.spec);
    const desired = asRecord(asRecord(this.service(context))?.spec)!;
    if (
      service.metadata?.deletionTimestamp ||
      !spec ||
      spec.type !== "ClusterIP" ||
      !isDeepStrictEqual(spec.selector, desired.selector) ||
      !Array.isArray(spec.ports) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(spec.ports)), desired.ports) ||
      (spec.externalIPs !== undefined &&
        (!Array.isArray(spec.externalIPs) || spec.externalIPs.length !== 0)) ||
      spec.externalName !== undefined ||
      spec.loadBalancerIP !== undefined ||
      spec.publishNotReadyAddresses === true
    ) {
      throw new Error("Agent Sandbox Service does not match the revision route.");
    }
  }

  async harnessEndpoint(context: SandboxHarnessContext): Promise<SandboxHarnessEndpoint> {
    const ref = this.harnessResource(context);
    const labels = await this.harnessPeerLabels(context);
    if (!labels) {
      const sandbox = await read(context, this.target(ref));
      if (!sandbox || sandbox.metadata?.deletionTimestamp) {
        throw new Error("Agent Sandbox is not available for its Harness endpoint.");
      }
      this.requireOwner(sandbox, context);
      throw new SandboxEndpointPending("Agent Sandbox Pod is pending.");
    }
    const fence = await read(context, this.policy(context));
    const service = await read(context, this.service(context));
    if (!fence || !service) {
      throw new Error("Agent Sandbox route is not available.");
    }
    this.requirePolicy(context, fence);
    this.requireService(context, service);
    const launch = this.launchFiles(context);
    if (launch) {
      const config = await read(context, this.launchConfig(context, launch.data));
      if (!config) {
        throw new Error("Agent Sandbox launch ConfigMap is not available.");
      }
      this.requireLaunchConfig(context, config, launch.data);
    }
    await this.rejectAdditionalGrants(context, { ...context.requirements.labels, ...labels });
    const pod = await read(context, {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName },
    });
    const sandbox = await read(context, this.target(ref));
    if (!sandbox || !pod) {
      throw new Error("Agent Sandbox Pod changed before endpoint verification.");
    }
    const uid = this.requireOwner(sandbox, context);
    const owners = pod.metadata?.ownerReferences ?? [];
    const containers = asRecord(asRecord(pod)?.spec)?.containers;
    const agent =
      Array.isArray(containers) && containers.length === 1 ? asRecord(containers[0]) : undefined;
    if (
      pod.metadata?.name !== ref.resourceName ||
      pod.metadata.namespace !== ref.namespaceName ||
      !pod.metadata.uid ||
      pod.metadata.deletionTimestamp ||
      !containsExpected(pod.metadata.labels, labels) ||
      owners.filter((owner) => owner.controller === true).length !== 1 ||
      !owners.some(
        (owner) =>
          owner.controller === true &&
          owner.kind === "Sandbox" &&
          owner.name === ref.resourceName &&
          owner.uid === uid &&
          ["agents.x-k8s.io/v1alpha1", "agents.x-k8s.io/v1beta1"].includes(owner.apiVersion),
      ) ||
      agent?.name !== "agent" ||
      !containsExpected(agent.readinessProbe, {
        exec: { command: AGENT_SANDBOX_READINESS_COMMAND },
        timeoutSeconds: 5,
        failureThreshold: 1,
      })
    ) {
      throw new Error("Agent Sandbox Pod does not match the verified readiness route.");
    }
    const selector = Object.entries(labels)
      .map(([key, value]) => `${key}=${value}`)
      .join(",");
    const pods = await client(context).list(
      "v1",
      "Pod",
      ref.namespaceName,
      undefined,
      undefined,
      undefined,
      undefined,
      selector,
    );
    const listMetadata = asRecord(pods.metadata);
    if (
      !Array.isArray(pods.items) ||
      pods.items.length !== 1 ||
      listMetadata?.continue ||
      listMetadata?._continue ||
      listMetadata?.remainingItemCount ||
      pods.items[0]?.metadata?.uid !== pod.metadata.uid ||
      pods.items[0]?.metadata?.name !== ref.resourceName
    ) {
      throw new Error("Agent Sandbox Service does not select one verified Pod.");
    }
    const rawStatus = asRecord(pod)?.status;
    const status = asRecord(rawStatus);
    const conditions = status?.conditions;
    const ready = Array.isArray(conditions)
      ? conditions.filter((condition: unknown) => asRecord(condition)?.type === "Ready")
      : [];
    if (
      (rawStatus !== undefined && !status) ||
      (status?.phase !== undefined && !["Pending", "Running"].includes(String(status.phase))) ||
      (conditions !== undefined && !Array.isArray(conditions)) ||
      ready.length > 1 ||
      (Array.isArray(conditions) &&
        conditions.some((condition: unknown) => {
          const item = asRecord(condition);
          return (
            typeof item?.type !== "string" ||
            !["True", "False", "Unknown"].includes(String(item.status))
          );
        }))
    ) {
      throw new Error("Agent Sandbox Pod readiness is invalid or terminal.");
    }
    if (
      status?.phase !== "Running" ||
      ready.length !== 1 ||
      asRecord(ready[0])?.status !== "True"
    ) {
      throw new SandboxEndpointPending("Agent Sandbox Pod has not passed authenticated readiness.");
    }
    return {
      url: `ws://${ref.resourceName}.${ref.namespaceName}.svc:18790`,
      workspaceRoot: "/home/node/workspace",
    };
  }

  private policy(context: Pick<SandboxHarnessContext, "namespace" | "revision">): KubernetesObject {
    const ref = this.harnessResource(context);
    const labels = this.labels(context);
    return {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName, labels },
      spec: {
        podSelector: {
          matchLabels: { ...labels, "openclaw.dev/network-profile": "provider-fenced-v1" },
        },
        policyTypes: ["Ingress", "Egress"],
        ingress: [
          {
            from: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": ref.namespaceName },
                },
                podSelector: {
                  matchLabels: {
                    "openclaw.dev/namespace": context.namespace.id,
                    "openclaw.dev/agent": context.revision.agentId,
                    "openclaw.dev/workload-role": "gateway",
                    "openclaw.dev/network-profile": "broad-egress-v1",
                  },
                },
              },
            ],
            ports: [{ protocol: "TCP", port: 18790 }],
          },
        ],
        egress: [
          ...(this.fixture
            ? [
                {
                  to: [
                    {
                      namespaceSelector: {
                        matchLabels: { "kubernetes.io/metadata.name": this.fixture.namespace },
                      },
                      podSelector: { matchLabels: { ...this.fixture.podLabels } },
                    },
                  ],
                  ports: [{ protocol: "TCP", port: this.fixture.port }],
                },
              ]
            : []),
          ...(this.gateway
            ? [strandsBoxGatewayEgress(this.gateway.routing), resolverEgress(this.gateway.dns)]
            : []),
        ],
      },
    } as KubernetesObject;
  }

  private requirePolicy(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
    policy: KubernetesObject,
  ): void {
    this.requireOwner(policy, context);
    if (
      policy.metadata?.deletionTimestamp ||
      !isDeepStrictEqual(
        networkPolicySpecToJson(asRecord(policy)?.spec as V1NetworkPolicySpec),
        networkPolicySpecToJson(asRecord(this.policy(context))?.spec as V1NetworkPolicySpec),
      )
    ) {
      throw new Error("Agent Sandbox NetworkPolicy does not match the revision fence.");
    }
  }

  private async rejectAdditionalGrants(
    context: SandboxHarnessContext,
    labels: Record<string, string>,
  ): Promise<void> {
    const list = await client(context).list(
      "networking.k8s.io/v1",
      "NetworkPolicy",
      context.namespace.name,
    );
    const metadata = asRecord(list.metadata);
    if (
      !Array.isArray(list.items) ||
      metadata?.continue ||
      metadata?._continue ||
      metadata?.remainingItemCount
    ) {
      throw new Error("Agent Sandbox cannot verify the complete NetworkPolicy list.");
    }
    for (const policy of list.items) {
      if (policy.metadata?.name === this.harnessResource(context).resourceName) {
        this.requirePolicy(context, policy);
        continue;
      }
      if (this.gateway && policy.metadata?.name === "allow-node-gateway") {
        const expected = {
          podSelector: {
            matchLabels: { "openclaw.dev/workload-role": "agent" },
            matchExpressions: [
              {
                key: "openclaw.dev/network-profile",
                operator: "In",
                values: ["broad-egress-v1", "provider-fenced-v1"],
              },
            ],
          },
          policyTypes: ["Egress"],
          egress: [strandsBoxGatewayEgress(this.gateway.routing)],
        };
        if (
          policy.metadata.namespace !== context.namespace.name ||
          !policy.metadata.uid ||
          policy.metadata.deletionTimestamp ||
          !containsExpected(policy.metadata.labels, {
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
            "openclaw.dev/namespace": context.namespace.id,
          }) ||
          !containsExpected(policy.metadata.annotations, {
            "openclaw.dev/namespace-id": context.namespace.id,
          }) ||
          !equalKubernetesJson(
            networkPolicySpecToJson(asRecord(policy)?.spec as V1NetworkPolicySpec),
            networkPolicySpecToJson(expected as V1NetworkPolicySpec),
          )
        ) {
          throw new Error("Agent Sandbox refuses an unexpected workspace-node NetworkPolicy.");
        }
        continue;
      }
      const spec = asRecord(asRecord(policy)?.spec);
      const selector = asRecord(spec?.podSelector);
      const match = asRecord(selector?.matchLabels);
      if (!spec || !selector || (selector.matchLabels !== undefined && !match)) {
        throw new Error("Agent Sandbox cannot verify a NetworkPolicy selector.");
      }
      if (Object.entries(match ?? {}).some(([key, value]) => labels[key] !== value)) {
        continue;
      }
      if (
        selector.matchExpressions !== undefined &&
        (!Array.isArray(selector.matchExpressions) || selector.matchExpressions.length > 0)
      ) {
        throw new Error("Agent Sandbox cannot verify an additional NetworkPolicy selector.");
      }
      for (const direction of ["ingress", "egress"] as const) {
        const rules = spec[direction];
        if (rules !== undefined && rules !== null && (!Array.isArray(rules) || rules.length > 0)) {
          throw new Error("Agent Sandbox refuses an additional NetworkPolicy grant.");
        }
      }
    }
  }

  private requireOwner(
    resource: KubernetesObject,
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): string {
    const ref = this.harnessResource(context);
    if (
      resource.metadata?.name !== ref.resourceName ||
      resource.metadata.namespace !== ref.namespaceName ||
      !resource.metadata.uid ||
      !containsExpected(resource.metadata.labels, this.labels(context)) ||
      (resource.kind === "Sandbox" &&
        resource.metadata.annotations?.["agents.x-k8s.io/pod-name"] !== undefined &&
        resource.metadata.annotations["agents.x-k8s.io/pod-name"] !== ref.resourceName)
    ) {
      throw new Error("Agent Sandbox resource ownership does not match.");
    }
    return resource.metadata.uid;
  }

  async harnessPeerLabels(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined> {
    const ref = this.harnessResource(context);
    const sandbox = await read(context, this.target(ref));
    if (!sandbox) {
      return undefined;
    }
    const uid = this.requireOwner(sandbox, context);
    if (sandbox.metadata?.deletionTimestamp) {
      return undefined;
    }
    // This driver does not use warm pools or adopt Pods with another name.
    const trackedName = sandbox.metadata?.annotations?.["agents.x-k8s.io/pod-name"];
    if (trackedName && trackedName !== ref.resourceName) {
      throw new Error("Agent Sandbox tracks an unexpected Pod.");
    }
    const pod = await read(context, {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { namespace: ref.namespaceName, name: ref.resourceName },
    });
    if (!pod) {
      return undefined;
    }
    const labels = {
      ...this.labels(context),
      "openclaw.dev/network-profile": "provider-fenced-v1",
    };
    const owners = pod.metadata?.ownerReferences ?? [];
    if (
      pod.metadata?.name !== ref.resourceName ||
      pod.metadata.namespace !== ref.namespaceName ||
      !pod.metadata.uid ||
      pod.metadata.deletionTimestamp ||
      !containsExpected(pod.metadata.labels, labels) ||
      owners.filter((owner) => owner.controller === true).length !== 1 ||
      !owners.some(
        (owner) =>
          owner.controller === true &&
          owner.kind === "Sandbox" &&
          ["agents.x-k8s.io/v1alpha1", "agents.x-k8s.io/v1beta1"].includes(owner.apiVersion) &&
          owner.name === ref.resourceName &&
          owner.uid === uid,
      )
    ) {
      throw new Error("Agent Sandbox Pod ownership does not match.");
    }
    return labels;
  }

  async provisionHarness(context: SandboxHarnessContext): Promise<SandboxResourceRef> {
    this.validateInputs(context);
    if (
      context.existingHarnessOnly &&
      !(await read(context, this.target(this.harnessResource(context))))
    ) {
      throw new Error("Agent Sandbox cannot recreate a missing existing Harness.");
    }
    return this.guarded(context, (mutate) => this.provisionGuarded(context, mutate));
  }

  private validateInputs(context: SandboxHarnessContext): void {
    this.harnessResource(context);
    const requirements = context.requirements;
    const nodeName = `workspace-node-${sha256Hex(context.revision.agentId, 12)}-${sha256Hex(`harness:${context.revision.harness.id}`, 12)}`;
    const defaults = asRecord(asRecord(asRecord(context.revision.configuration)?.agents)?.defaults);
    const bootstrap = JSON.stringify({
      skipBootstrap: defaults?.skipBootstrap,
      skipOptionalBootstrapFiles: defaults?.skipOptionalBootstrapFiles,
    });
    if (
      context.revision.harness.id !== "codex" ||
      context.revision.harness.mode !== "dedicated" ||
      context.revision.credentialDeployment !== undefined ||
      context.revision.egressPlan !== undefined ||
      requirements.credentialAttachments.length !== 0 ||
      requirements.workloadIdentity !== undefined ||
      requirements.workspaceSetup !== undefined ||
      requirements.environment.some((entry) => {
        const allowed = [
          "LOG_FORMAT",
          "RUST_LOG",
          "HOME",
          "OPENCLAW_WORKSPACE_DIR",
          "PATH",
          "APP_SERVER_PORT",
          "CODEX_HOME",
          "CODEX_LOGIN_MODE",
          "OPENCLAW_HARNESS_MODEL",
          PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT,
        ];
        if (entry.name === "APP_SERVER_TOKEN") {
          return (
            !("valueFrom" in entry) ||
            entry.valueFrom.secretKeyRef.name !==
              `harness-secrets-${sha256Hex(context.revision.agentId, 12)}-${sha256Hex(context.revision.id, 12)}` ||
            entry.valueFrom.secretKeyRef.key !== "app-server-token"
          );
        }
        if (entry.name === "OPENAI_API_KEY") {
          return (
            !this.fixture ||
            !("valueFrom" in entry) ||
            entry.valueFrom.secretKeyRef.name !==
              `harness-secrets-${sha256Hex(context.revision.agentId, 12)}-${sha256Hex(context.revision.id, 12)}` ||
            entry.valueFrom.secretKeyRef.key !== this.fixture.secretKey
          );
        }
        if (entry.name === "OPENCLAW_NODE_SETUP_CODE") {
          return (
            !this.gateway ||
            !("valueFrom" in entry) ||
            entry.valueFrom.secretKeyRef.name !== nodeName ||
            entry.valueFrom.secretKeyRef.key !== "setupCode"
          );
        }
        if (
          [
            "OPENCLAW_NODE_STATE_DIR",
            "OPENCLAW_NODE_DISPLAY_NAME",
            "OPENCLAW_WORKSPACE_BOOTSTRAP",
            "OPENCLAW_NODE_CA_PEM",
          ].includes(entry.name)
        ) {
          if (!this.gateway || !("value" in entry)) {
            return true;
          }
          if (entry.name === "OPENCLAW_NODE_STATE_DIR") {
            return entry.value !== "/home/node/.openclaw-node";
          }
          if (entry.name === "OPENCLAW_NODE_DISPLAY_NAME") {
            return entry.value !== `agent-${sha256Hex(context.revision.agentId, 12)}-workspace`;
          }
          if (entry.name === "OPENCLAW_WORKSPACE_BOOTSTRAP") {
            return entry.value !== bootstrap;
          }
          try {
            const certificates =
              entry.value.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu) ??
              [];
            return (
              certificates.length === 0 ||
              certificates.join("").replace(/\s/gu, "") !== entry.value.replace(/\s/gu, "") ||
              certificates.some((certificate) => !new X509Certificate(certificate).ca)
            );
          } catch {
            return true;
          }
        }
        return (
          !allowed.includes(entry.name) ||
          !("value" in entry) ||
          (entry.name === "APP_SERVER_PORT" && entry.value !== "18790") ||
          (entry.name === "CODEX_LOGIN_MODE" && entry.value !== "api_key") ||
          (entry.name === PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT &&
            entry.value !== PLUGIN_RUNTIME_READY_MARKER)
        );
      }) ||
      new Set(requirements.environment.map(({ name }) => name)).size !==
        requirements.environment.length ||
      !requirements.environment.some(
        (entry) => entry.name === "APP_SERVER_TOKEN" && "valueFrom" in entry,
      ) ||
      !requirements.environment.some(
        (entry) => entry.name === "APP_SERVER_PORT" && "value" in entry && entry.value === "18790",
      ) ||
      requirements.command.length === 0 ||
      (this.fixture !== undefined &&
        requirements.workspaceMounts.length !== (this.gateway ? 4 : 3)) ||
      (this.gateway !== undefined &&
        [
          "OPENCLAW_NODE_SETUP_CODE",
          "OPENCLAW_NODE_STATE_DIR",
          "OPENCLAW_NODE_DISPLAY_NAME",
          "OPENCLAW_WORKSPACE_BOOTSTRAP",
        ].some((name) => !requirements.environment.some((entry) => entry.name === name))) ||
      new Set(requirements.workspaceMounts.map((mount) => mount.subPath)).size !==
        requirements.workspaceMounts.length ||
      requirements.workspaceMounts.some(
        (mount) =>
          mount.claimName !== `workspace-${sha256Hex(context.revision.agentId, 12)}` ||
          (
            {
              workspace: "/home/node/workspace",
              "generated-images": "/home/node/.codex/generated_images",
              "codex-sessions": "/home/node/.codex/sessions",
              ...(this.gateway ? { [nodeName]: "/home/node/.openclaw-node" } : {}),
            } as Record<string, string>
          )[mount.subPath] !== mount.mountPath ||
          mount.readOnly ||
          !mount.subPath ||
          mount.subPath.startsWith("/") ||
          mount.subPath
            .split("/")
            .some((segment) => segment === ".." || segment === "." || segment === "") ||
          !mount.mountPath.startsWith("/home/node/") ||
          mount.mountPath.split("/").includes(".."),
      )
    ) {
      throw new Error("Agent Sandbox cannot provision the requested Harness inputs.");
    }
    this.launchFiles(context);
    const ownedLabels = this.labels(context);
    if (
      Object.entries(ownedLabels).some(
        ([key, value]) =>
          requirements.labels[key] !== undefined && requirements.labels[key] !== value,
      ) ||
      (requirements.labels["openclaw.dev/network-profile"] !== undefined &&
        requirements.labels["openclaw.dev/network-profile"] !== "provider-fenced-v1")
    ) {
      throw new Error("Agent Sandbox launch labels conflict with ownership or network policy.");
    }
  }

  private async provisionGuarded(
    context: SandboxHarnessContext,
    mutate: GuardedMutation,
  ): Promise<SandboxResourceRef> {
    const ref = this.harnessResource(context);
    if (await read(context, this.stopClaim(context))) {
      throw new Error("Agent Sandbox stop is pending; provisioning is refused.");
    }
    const requirements = context.requirements;
    const launchFiles = this.launchFiles(context);
    let fixtureAddress: string | undefined;
    if (this.fixture) {
      const credential = requirements.environment.find((entry) => entry.name === "OPENAI_API_KEY");
      if (!launchFiles || !credential) {
        throw new Error(
          "Agent Sandbox requires the local fixture endpoint and credential reference.",
        );
      }
      await this.verifyFixtureCredential(context);
      if (this.gateway) {
        await this.verifyWorkspaceNodeSecret(context);
      }
      const url = launchFiles.endpoint;
      const selector = Object.entries(this.fixture.podLabels)
        .map(([key, value]) => `${key}=${value}`)
        .join(",");
      const pods = await client(context).list(
        "v1",
        "Pod",
        this.fixture.namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        selector,
      );
      const metadata = asRecord(pods.metadata);
      const pod = pods.items?.[0];
      const status = asRecord(asRecord(pod)?.status);
      if (
        !Array.isArray(pods.items) ||
        pods.items.length !== 1 ||
        metadata?.continue ||
        metadata?._continue ||
        metadata?.remainingItemCount ||
        pod?.metadata?.namespace !== this.fixture.namespace ||
        !pod.metadata.uid ||
        pod.metadata.deletionTimestamp ||
        !containsExpected(pod.metadata.labels, this.fixture.podLabels) ||
        typeof status?.podIP !== "string" ||
        isIP(status.podIP) !== 4 ||
        url.protocol !== "https:" ||
        url.hostname !== this.fixture.hostname ||
        Number(url.port || 443) !== this.fixture.port ||
        !["/v1", "/v1/"].includes(url.pathname) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        throw new Error("Agent Sandbox cannot establish the exact local fixture route.");
      }
      fixtureAddress = status.podIP;
    }
    const ownedLabels = this.labels(context);
    if (
      Object.entries(ownedLabels).some(
        ([key, value]) =>
          requirements.labels[key] !== undefined && requirements.labels[key] !== value,
      ) ||
      (requirements.labels["openclaw.dev/network-profile"] !== undefined &&
        requirements.labels["openclaw.dev/network-profile"] !== "provider-fenced-v1")
    ) {
      throw new Error("Agent Sandbox launch labels conflict with ownership or network policy.");
    }
    const labels = {
      ...requirements.labels,
      ...ownedLabels,
      "openclaw.dev/network-profile": "provider-fenced-v1",
    };
    if (requirements.workspaceMounts.length > 0) {
      const claim = await read(context, {
        apiVersion: "v1",
        kind: "PersistentVolumeClaim",
        metadata: {
          name: `workspace-${sha256Hex(context.revision.agentId, 12)}`,
          namespace: ref.namespaceName,
        },
      });
      if (
        !claim ||
        claim.metadata?.name !== `workspace-${sha256Hex(context.revision.agentId, 12)}` ||
        claim.metadata.namespace !== ref.namespaceName ||
        !claim.metadata.uid ||
        claim.metadata.deletionTimestamp ||
        !containsExpected(claim.metadata.labels, {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace": context.namespace.id,
          "openclaw.dev/agent": context.revision.agentId,
        })
      ) {
        throw new Error("Agent Sandbox workspace claim ownership does not match.");
      }
    }
    const volumes: Record<string, unknown>[] = requirements.workspaceMounts.map((mount, index) => ({
      name: `workspace-${index}`,
      persistentVolumeClaim: { claimName: mount.claimName, readOnly: mount.readOnly },
    }));
    const mounts: Record<string, unknown>[] = requirements.workspaceMounts.map((mount, index) => ({
      name: `workspace-${index}`,
      mountPath: mount.mountPath,
      subPath: mount.subPath,
      readOnly: mount.readOnly,
    }));
    if (launchFiles) {
      volumes.push({ name: "launch-config", configMap: { name: ref.resourceName } });
      mounts.push({ name: "launch-config", mountPath: PLUGIN_RUNTIME_DIRECTORY, readOnly: true });
    }
    volumes.push(
      { name: "temporary", emptyDir: {} },
      { name: "private-home", emptyDir: {} },
      { name: "codex-home", emptyDir: {} },
      { name: "runtime-assets", emptyDir: {} },
      { name: "openclaw-home", emptyDir: {} },
    );
    mounts.push(
      { name: "temporary", mountPath: "/tmp" },
      { name: "private-home", mountPath: "/home/node" },
      { name: "codex-home", mountPath: "/home/node/.codex" },
      { name: "runtime-assets", mountPath: "/home/node/openclaw-runtime-assets" },
      { name: "openclaw-home", mountPath: "/home/node/.openclaw" },
    );
    const podSpec = {
      runtimeClassName: this.runtimeClassName,
      automountServiceAccountToken: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      ...(fixtureAddress === undefined
        ? {}
        : { hostAliases: [{ ip: fixtureAddress, hostnames: [this.fixture!.hostname] }] }),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        fsGroupChangePolicy: "OnRootMismatch",
        seccompProfile: { type: "RuntimeDefault" },
      },
      ...(requirements.workspaceMounts.length === 0
        ? {}
        : {
            initContainers: [
              {
                name: "prepare-workspace",
                image: requirements.image,
                command: [
                  "node",
                  "-e",
                  `const fs = require("node:fs"); for (const [index, subPath] of ${JSON.stringify(requirements.workspaceMounts.map((mount, index) => [index, mount.subPath]))}) { let path = "/workspace-roots/" + index; for (const name of subPath.split("/")) { path += "/" + name; try { fs.mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; } const stat = fs.lstatSync(path); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid workspace directory"); } fs.chmodSync(path, 0o700); }`,
                ],
                volumeMounts: requirements.workspaceMounts.map((_mount, index) => ({
                  name: `workspace-${index}`,
                  mountPath: `/workspace-roots/${index}`,
                })),
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  privileged: false,
                  capabilities: { drop: ["ALL"] },
                },
              },
            ],
          }),
      containers: [
        {
          name: "agent",
          image: requirements.image,
          command: [...requirements.command],
          env: [
            ...requirements.environment,
            ...(launchFiles
              ? [
                  {
                    name: PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
                    value: `${PLUGIN_RUNTIME_DIRECTORY}/${PLUGIN_RUNTIME_MANIFEST}`,
                  },
                  {
                    name: PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
                    value: `${PLUGIN_RUNTIME_DIRECTORY}/${PLUGIN_RUNTIME_CODEX_CONFIG}`,
                  },
                  { name: "SSL_CERT_FILE", value: "/etc/ssl/certs/ca-certificates.crt" },
                  { name: "NODE_EXTRA_CA_CERTS", value: "/etc/ssl/certs/ca-certificates.crt" },
                ]
              : []),
            { name: "OPENCLAW_AGENT_REVISION_ID", value: context.revision.id },
            { name: "OPENCLAW_RUNTIME_STATUS_CONTAINER", value: "agent" },
            { name: "OPENCLAW_RUNTIME_STATUS_PORT", value: "18791" },
            { name: "OPENCLAW_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
          ],
          ports: [
            { name: "websocket", containerPort: 18790, protocol: "TCP" },
            { name: "plugin-status", containerPort: 18791, protocol: "TCP" },
          ],
          readinessProbe: {
            exec: { command: AGENT_SANDBOX_READINESS_COMMAND },
            periodSeconds: 2,
            timeoutSeconds: 5,
            failureThreshold: 1,
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            privileged: false,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: mounts,
        },
      ],
      volumes,
    };
    const sandboxSpec = {
      service: false,
      // The v0.5.2 storage version defaults both fields on admission.
      operatingMode: "Running",
      shutdownPolicy: "Retain",
      podTemplate: { metadata: { labels }, spec: podSpec },
    };
    const desired = {
      ...this.target(ref),
      metadata: { ...this.target(ref).metadata, labels },
      spec: sandboxSpec,
    } as KubernetesObject;
    const existing = await read(context, this.target(ref));
    const fence = this.policy(context);
    let currentFence = await read(context, fence);
    const config = launchFiles ? this.launchConfig(context, launchFiles.data) : undefined;
    let currentConfig = config ? await read(context, config) : undefined;
    if (currentConfig && launchFiles) {
      this.requireLaunchConfig(context, currentConfig, launchFiles.data);
    }
    const desiredService = this.service(context);
    let currentService = await read(context, desiredService);
    if (currentService) {
      this.requireService(context, currentService);
    }
    if (currentFence) {
      this.requirePolicy(context, currentFence);
    }
    if (existing) {
      this.requireOwner(existing, context);
      if (
        existing.metadata?.deletionTimestamp ||
        !equalKubernetesJson(asRecord(existing)?.spec, sandboxSpec)
      ) {
        throw new Error("Existing Agent Sandbox does not match the requested Pod template.");
      }
      if (!currentFence || !currentService || (config && !currentConfig)) {
        throw new Error(
          "Existing Agent Sandbox has no revision NetworkPolicy, Service or launch ConfigMap.",
        );
      }
      await this.rejectAdditionalGrants(context, labels);
      return ref;
    }
    if (context.existingHarnessOnly) {
      throw new Error("Agent Sandbox cannot recreate a missing Harness during maintenance.");
    }
    const pod = await read(context, {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { namespace: ref.namespaceName, name: ref.resourceName },
    });
    if (pod) {
      throw new Error("Agent Sandbox found an unexpected Pod before creation.");
    }
    await this.rejectAdditionalGrants(context, labels);
    if (!currentFence) {
      await mutate(() => client(context).create(networkPolicyToSdk(fence)));
      currentFence = await read(context, fence);
      if (!currentFence) {
        throw new Error("Created Agent Sandbox NetworkPolicy could not be verified.");
      }
      this.requirePolicy(context, currentFence);
    }
    await this.rejectAdditionalGrants(context, labels);
    if (config && !currentConfig && launchFiles) {
      await mutate(() => client(context).create(config));
      currentConfig = await read(context, config);
      if (!currentConfig) {
        throw new Error("Created Agent Sandbox launch ConfigMap could not be verified.");
      }
      this.requireLaunchConfig(context, currentConfig, launchFiles.data);
    }
    if (!currentService) {
      await mutate(() => client(context).create(desiredService));
      currentService = await read(context, desiredService);
      if (!currentService) {
        throw new Error("Created Agent Sandbox Service could not be verified.");
      }
      this.requireService(context, currentService);
    }
    await mutate(() => client(context).create(desired));
    const created = await read(context, this.target(ref));
    if (!created) {
      throw new Error("Created Agent Sandbox could not be verified.");
    }
    this.requireOwner(created, context);
    if (!equalKubernetesJson(asRecord(created)?.spec, sandboxSpec)) {
      throw new Error("Created Agent Sandbox Pod template does not match the request.");
    }
    return ref;
  }

  private async verifyFixtureCredential(context: SandboxHarnessContext): Promise<void> {
    const fixture = this.fixture;
    if (!fixture) {
      throw new Error("Agent Sandbox fixture credential is unavailable.");
    }
    const { namespace, revision } = context;
    const name = `harness-secrets-${sha256Hex(revision.agentId, 12)}-${sha256Hex(revision.id, 12)}`;
    let secret: KubernetesObject | undefined;
    try {
      secret = await read(context, {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name, namespace: namespace.name },
      });
    } catch {
      context.signal.throwIfAborted();
      throw new Error("Agent Sandbox fixture credential could not be verified.");
    }
    const meta = secret?.metadata;
    const expectedLabels = {
      "app.kubernetes.io/managed-by": "openclaw-enterprise",
      "openclaw.dev/namespace": namespace.id,
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/service-principal": revision.servicePrincipalId,
      "openclaw.dev/revision": revision.id,
    };
    const expectedAnnotations = {
      "openclaw.dev/namespace-id": namespace.id,
      "openclaw.dev/agent-id": revision.agentId,
      "openclaw.dev/service-principal-id": revision.servicePrincipalId,
      "openclaw.dev/revision-id": revision.id,
    };
    const data = asRecord(asRecord(secret)?.data);
    const encoded = data?.[fixture.secretKey];
    if (
      meta?.name !== name ||
      meta.namespace !== namespace.name ||
      !meta.uid ||
      !meta.resourceVersion ||
      meta.deletionTimestamp ||
      !containsExpected(meta.labels, expectedLabels) ||
      !containsExpected(meta.annotations, expectedAnnotations) ||
      asRecord(secret)?.type !== "Opaque" ||
      !data ||
      !isDeepStrictEqual(Object.keys(data).sort(), ["OPENAI_API_KEY", "app-server-token"].sort()) ||
      typeof encoded !== "string" ||
      typeof data["app-server-token"] !== "string" ||
      !data["app-server-token"] ||
      !encoded
    ) {
      throw new Error("Agent Sandbox fixture credential ownership or keys do not match.");
    }
    const value = Buffer.from(encoded, "base64");
    if (
      value.toString("base64") !== encoded ||
      !/^SYNTHETIC-OCE-EGRESS-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-v1$/u.test(
        value.toString("utf8"),
      )
    ) {
      throw new Error("Agent Sandbox fixture credential is not synthetic.");
    }
    if (
      !timingSafeEqual(
        createHash("sha256").update(value).digest(),
        Buffer.from(fixture.credentialSha256, "hex"),
      )
    ) {
      throw new Error("Agent Sandbox fixture credential digest does not match.");
    }
  }

  private async verifyWorkspaceNodeSecret(context: SandboxHarnessContext): Promise<void> {
    const { namespace, revision } = context;
    const name = `workspace-node-${sha256Hex(revision.agentId, 12)}-${sha256Hex(`harness:${revision.harness.id}`, 12)}`;
    let secret: KubernetesObject | undefined;
    try {
      secret = await read(context, {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name, namespace: namespace.name },
      });
    } catch {
      context.signal.throwIfAborted();
      throw new Error("Agent Sandbox workspace-node Secret could not be verified.");
    }
    const metadata = secret?.metadata;
    const data = asRecord(asRecord(secret)?.data);
    if (
      metadata?.name !== name ||
      metadata.namespace !== namespace.name ||
      !metadata.uid ||
      !metadata.resourceVersion ||
      metadata.deletionTimestamp ||
      !containsExpected(metadata.labels, {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace": namespace.id,
        "openclaw.dev/agent": revision.agentId,
      }) ||
      !containsExpected(metadata.annotations, {
        "openclaw.dev/namespace-id": namespace.id,
        "openclaw.dev/agent-id": revision.agentId,
      }) ||
      asRecord(secret)?.type !== "Opaque" ||
      typeof data?.setupCode !== "string" ||
      !data.setupCode
    ) {
      throw new Error("Agent Sandbox workspace-node Secret ownership or setup key does not match.");
    }
  }

  async cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    if (context.revision) {
      this.harnessResource({ namespace: context.namespace, revision: context.revision });
    }
    await this.guarded(context, (mutate) => this.cleanupGuarded(context, mutate));
  }

  private async cleanupGuarded(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
    mutate: GuardedMutation,
  ): Promise<void> {
    if (!context.revision) {
      const selector = `${OWNER}=${sha256Hex(this.id, 20)},openclaw.dev/namespace=${context.namespace.id}`;
      const lockName = `oce-as-lock-${sha256Hex(JSON.stringify([this.id, context.namespace.id]), 32)}`;
      for (const [version, kind] of [
        [API_VERSION, "Sandbox"],
        ["v1", "Pod"],
        ["v1", "Service"],
        ["v1", "ConfigMap"],
        ["networking.k8s.io/v1", "NetworkPolicy"],
      ] as const) {
        const list = await client(context).list(
          version,
          kind,
          context.namespace.name,
          undefined,
          undefined,
          undefined,
          undefined,
          selector,
        );
        const metadata = asRecord(list.metadata);
        if (
          !Array.isArray(list.items) ||
          metadata?.continue ||
          metadata?._continue ||
          metadata?.remainingItemCount
        ) {
          throw new Error("Agent Sandbox namespace resources could not be verified.");
        }
        if (list.items.some((item) => kind !== "ConfigMap" || item.metadata?.name !== lockName)) {
          throw new Error(
            "Agent Sandbox namespace cleanup requires all owned resources to be removed.",
          );
        }
      }
      return;
    }
    const exact = { namespace: context.namespace, revision: context.revision };
    const ref = this.harnessResource(exact);
    const resource = await read(context, this.target(ref));
    const podTarget = {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { namespace: ref.namespaceName, name: ref.resourceName },
    };
    let claim = await read(context, this.stopClaim(exact));
    let stop = claim ? this.requireStopClaim(exact, claim) : undefined;
    const verifyPod = (pod: KubernetesObject, sandboxUid: string) => {
      const owners = pod.metadata?.ownerReferences ?? [];
      if (
        pod.metadata?.name !== ref.resourceName ||
        pod.metadata.namespace !== ref.namespaceName ||
        !pod.metadata.uid ||
        !containsExpected(pod.metadata.labels, this.labels(exact)) ||
        owners.filter((owner) => owner.controller === true).length !== 1 ||
        !owners.some(
          (owner) =>
            owner.controller === true &&
            owner.kind === "Sandbox" &&
            owner.name === ref.resourceName &&
            owner.uid === sandboxUid &&
            ["agents.x-k8s.io/v1alpha1", "agents.x-k8s.io/v1beta1"].includes(owner.apiVersion),
        )
      ) {
        throw new Error("Agent Sandbox Pod ownership does not match.");
      }
    };
    if (resource) {
      const uid = this.requireOwner(resource, exact);
      if (stop && stop.sandboxUid !== uid) {
        throw new Error("Agent Sandbox stop claim identifies a different Sandbox.");
      }
      const pod = await read(context, podTarget);
      if (pod) {
        verifyPod(pod, uid);
      }
      if (!claim) {
        const desired = {
          ...this.stopClaim(exact),
          immutable: true,
          data: { sandboxUid: uid, ...(pod ? { podUid: pod.metadata!.uid! } : {}) },
        } as KubernetesObject;
        claim = await mutate(() => client(context).create(desired));
        stop = this.requireStopClaim(exact, claim);
        if (stop.sandboxUid !== uid || stop.podUid !== pod?.metadata?.uid) {
          throw new Error("Created Agent Sandbox stop claim does not match the workload.");
        }
      }
      if (!resource.metadata?.deletionTimestamp) {
        await mutate(() =>
          client(context).delete(
            resource,
            undefined,
            undefined,
            undefined,
            undefined,
            "Foreground",
            {
              preconditions: { uid },
            },
          ),
        );
      }
      const remaining = await read(context, this.target(ref));
      if (remaining) {
        if (this.requireOwner(remaining, exact) !== uid) {
          throw new Error("Agent Sandbox changed during deletion.");
        }
        throw new ComputeStopYieldedError(
          "Agent Sandbox deletion is pending; keeping the revision NetworkPolicy.",
        );
      }
    }
    const pod = await read(context, podTarget);
    if (pod) {
      if (!stop) {
        throw new Error("Agent Sandbox Pod remains without a verified stop claim.");
      }
      verifyPod(pod, stop.sandboxUid);
      throw new ComputeStopYieldedError(
        "Agent Sandbox Pod is terminating; keeping the revision NetworkPolicy.",
      );
    }
    const policy = await read(context, this.policy(exact));
    const service = await read(context, this.service(exact));
    const launchConfig = await read(context, this.launchConfig(exact, {}));
    if (policy) {
      this.requirePolicy(exact, policy);
    }
    if (service) {
      this.requireService(exact, service);
    }
    if (launchConfig) {
      this.requireLaunchConfig(exact, launchConfig);
    }
    {
      const pods = await client(context).list("v1", "Pod", ref.namespaceName);
      const metadata = asRecord(pods.metadata);
      if (
        !Array.isArray(pods.items) ||
        metadata?.continue ||
        metadata?._continue ||
        metadata?.remainingItemCount ||
        pods.items.some((item) => {
          const pod = asRecord(item);
          const meta = asRecord(pod?.metadata);
          const owners = meta?.ownerReferences;
          if (
            !meta ||
            typeof meta.name !== "string" ||
            meta.namespace !== ref.namespaceName ||
            typeof meta.uid !== "string" ||
            !meta.uid ||
            (meta.labels !== undefined && !asRecord(meta.labels)) ||
            (owners !== undefined && !Array.isArray(owners)) ||
            (Array.isArray(owners) &&
              owners.some((owner: unknown) => {
                const identity = asRecord(owner);
                return !identity || typeof identity.uid !== "string" || !identity.uid;
              }))
          ) {
            return true;
          }
          return (
            meta.name === ref.resourceName ||
            containsExpected(meta.labels, this.labels(exact)) ||
            (stop !== undefined &&
              Array.isArray(owners) &&
              owners.some((owner: unknown) => asRecord(owner)?.uid === stop.sandboxUid))
          );
        })
      ) {
        throw new Error(
          "Agent Sandbox Pods remain or cannot be verified; keeping the revision NetworkPolicy.",
        );
      }
      if (resource && (!policy || !service || (this.fixture && !launchConfig))) {
        throw new Error("Stopped Agent Sandbox has a missing revision route resource.");
      }
      if (service) {
        await mutate(() =>
          client(context).delete(service, undefined, undefined, undefined, undefined, undefined, {
            preconditions: { uid: service.metadata!.uid! },
          }),
        );
      }
      if (launchConfig) {
        await mutate(() =>
          client(context).delete(
            launchConfig,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { preconditions: { uid: launchConfig.metadata!.uid! } },
          ),
        );
      }
      if (policy) {
        await mutate(() =>
          client(context).delete(policy, undefined, undefined, undefined, undefined, undefined, {
            preconditions: { uid: policy.metadata!.uid! },
          }),
        );
      }
      if (claim) {
        await mutate(() =>
          client(context).delete(claim, undefined, undefined, undefined, undefined, undefined, {
            preconditions: { uid: claim!.metadata!.uid! },
          }),
        );
      }
    }
  }
}
