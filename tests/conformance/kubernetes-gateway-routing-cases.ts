import {
  ConfigurationValidationError as SharedConfigurationValidationError,
  type AgentRevision,
  type HarnessAuthSnapshot,
  type OpenClawConfigurationDocument,
  type OpenClawConfigurationValue,
  type RevisionHarnessDescriptor,
  type SecretBindings,
} from "../../packages/contracts/src/index.ts";
import assert from "node:assert/strict";
import {
  createKubernetesComputeDriver,
  kubernetesChatParameterPolicy,
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  kubernetesGatewayNamespaceName,
  PLUGIN_RUNTIME_STATUS_PORT,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { encodeReplacementRuntime } from "../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts";
import {
  ComputeGatewaySettingError,
  ConfigurationHarnessError,
} from "../../packages/occ/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  ACCEPTED_DEVICE_AUTO_APPROVE,
  INVALID_ALLOW_USERS,
  INVALID_DEVICE_AUTO_APPROVE,
} from "../helpers/trusted-proxy-shapes.ts";
import {
  CODEX_PLACEMENT_REFUSAL,
  KUBERNETES_ALLOW_USERS_REFUSAL,
  KUBERNETES_DEVICE_AUTO_APPROVE_REFUSAL,
} from "../helpers/refusal-text.mjs";
import {
  tenant,
  apiKeyAuth,
  authContext,
  options,
  digest,
  gatewayRouting,
  routedOptions,
  routedRevision,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import { conformanceKubeconfig } from "../helpers/kubernetes-compute.ts";
import type { createKubernetesClientConfiguration } from "../../apps/controller/src/drivers/kubernetes/client.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { unexpectedNodeEnrollment } from "./kubernetes-namespace-placement-cases.ts";

import {
  policyRules,
  podTemplate,
  type Labels,
  resourceRecord,
  resourceRecords,
} from "../helpers/kubernetes-rendered-resources.ts";

type NamespaceAddress = { readonly name: string; readonly plane: "control" | "execution" };
type KubernetesSdk = Awaited<ReturnType<typeof createKubernetesClientConfiguration>>["sdk"];
type NetworkingApi = InstanceType<KubernetesSdk["NetworkingV1Api"]>;
type NetworkPolicy = Awaited<ReturnType<NetworkingApi["readNamespacedNetworkPolicy"]>>;
type ExecutionCluster = NonNullable<KubernetesComputeDriverOptions["executionCluster"]>;

type TrustedProxyRefusalOptions = {
  unsupportedField?: boolean;
  userHeader?: string;
  allowUsers?: readonly string[];
  allowLoopback?: boolean | string;
  identityScopes?: readonly string[];
  allowRealIpFallback?: boolean;
  trustedProxies?: readonly string[];
};

function trustedProxyRefusalConfiguration({
  unsupportedField,
  userHeader = "x-occ-identity",
  allowUsers = ["occ-workspace-files"],
  allowLoopback,
  identityScopes = ["operator.admin"],
  allowRealIpFallback = true,
  trustedProxies = ["10.42.0.0/16"],
}: TrustedProxyRefusalOptions): OpenClawConfigurationDocument {
  return {
    gateway: {
      auth: {
        mode: "trusted-proxy",
        ...(unsupportedField === undefined ? {} : { unsupportedField }),
        trustedProxy: {
          userHeader,
          allowUsers: [...allowUsers],
          ...(allowLoopback === undefined ? {} : { allowLoopback }),
        },
        identityScopes: { "occ-workspace-files": [...identityScopes] },
      },
      allowRealIpFallback,
      trustedProxies: [...trustedProxies],
    },
  };
}

function sandboxSettings(document: OpenClawConfigurationDocument) {
  const apps = asRecord(asRecord(document.mcp)?.apps);
  const sandboxOrigin = apps?.sandboxOrigin;
  const sandboxPort = apps?.sandboxPort;
  assert.ok(typeof sandboxOrigin === "string");
  assert.ok(typeof sandboxPort === "number");
  return { sandboxOrigin, sandboxPort };
}

const { kubeconfigPath, context: contextName } = conformanceKubeconfig;

export function twoClusterOptions() {
  const executionCluster: ExecutionCluster = {
    authentication: { mode: "kubeconfig", kubeconfigPath, context: "execution-cluster" },
    harnessRouting: {
      ...gatewayRouting,
      gatewayName: "harnesses",
      hostname: "harness.example.test",
    },
    network: {
      dns: options().network.dns,
      harnessEndpointCidrs: ["192.0.2.2/32"],
      gatewayEndpointCidrs: ["192.0.2.1/32"],
      pluginStatusProxySourceCidrs: ["192.0.2.2/32"],
    },
  };
  return {
    ...routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
    executionCluster,
  };
}

export function checkPeerAndNodeSelectors() {
  // Node selectors reach the API server only in a deployment's Deployment, after a dedicated
  // deployment stopped its predecessors (finding 2357).
  // Startup names the selector's own path.
  type SelectorProbe = readonly [
    description: string,
    configure: (
      configured: KubernetesComputeDriverOptions,
      labels: Labels,
    ) => KubernetesComputeDriverOptions,
    path?: string,
  ];
  const nodeSelector = (setting: "nodeSelector" | "gatewayNodeSelector"): SelectorProbe => [
    `runtime.${setting}`,
    (configured, labels) => ({
      ...configured,
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        [setting]: labels,
      },
    }),
    `/runtime/${setting}`,
  ];
  const peers: readonly SelectorProbe[] = [
    nodeSelector("nodeSelector"),
    nodeSelector("gatewayNodeSelector"),
    [
      "DNS peer",
      (configured, podLabels) => ({
        ...configured,
        network: { ...configured.network, dns: { ...configured.network.dns, podLabels } },
      }),
    ],
    [
      "Gateway client",
      (configured, podLabels) => {
        const [client, ...otherClients] = configured.network.gatewayClients ?? [];
        assert.ok(client);
        return {
          ...configured,
          network: {
            ...configured.network,
            gatewayClients: [{ ...client, podLabels }, ...otherClients],
          },
        };
      },
    ],
    [
      "Repository credential gateway",
      (configured, podLabels) => ({
        ...configured,
        network: {
          ...configured.network,
          repositoryCredentials: { namespace: "controller", podLabels, port: 8443 },
        },
      }),
    ],
    [
      "Provider Harness gateway",
      (configured, podLabels) => ({
        ...configured,
        network: {
          ...configured.network,
          providerHarness: { namespace: "provider", podLabels, address: "127.0.0.1", port: 8443 },
        },
      }),
    ],
  ];
  for (const [description, configure, path] of peers) {
    const invalidLabels: readonly Labels[] = [
      { app: "kube/dns" },
      { app: "a".repeat(64) },
      { app: "value\n" },
      { "k8s.io/name/extra": "dns" },
      { "example.com/": "dns" },
      { "Example.com/Name": "dns" },
      { ["a".repeat(64)]: "dns" },
      { [`${"a".repeat(254)}/Name`]: "dns" },
      { "example.com\n/Name": "dns" },
    ];
    for (const podLabels of invalidLabels) {
      const configured = configure(options(), podLabels);
      assert.throws(
        () => createKubernetesComputeDriver(configured),
        (error) => {
          assert.ok(error instanceof SharedConfigurationValidationError, description);
          if (path !== undefined) {
            assert.deepEqual(
              error.error.details.map((detail) => detail.path),
              [path],
              description,
            );
          }
          return true;
        },
      );
    }
    // Kubernetes accepts empty values and DNS-subdomain key prefixes up to253
    // characters; the prefix need not follow Namespace's single-label rule.
    const validLabels: readonly Labels[] = [
      { app: "" },
      { "example.com/Name": "v.1_A-2" },
      { [`example.com/${"a".repeat(63)}`]: "b".repeat(63) },
      { [`${"a".repeat(253)}/Name`]: "" },
      { 123: "0" },
    ];
    for (const podLabels of validLabels) {
      const configured = configure(options(), podLabels);
      assert.doesNotThrow(() => createKubernetesComputeDriver(configured), description);
    }
  }
}

export function checkNetworkPolicyPeerNamespaces() {
  const runtime = { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" };
  const base = options({ runtime });
  const [client] = base.network.gatewayClients ?? [];
  assert.ok(client);
  const peers: Readonly<
    Record<string, (namespace: string) => KubernetesComputeDriverOptions["network"]>
  > = {
    "DNS peer": (namespace) => ({
      ...base.network,
      dns: { ...base.network.dns, namespace },
    }),
    "Gateway client 0": (namespace) => ({
      ...base.network,
      gatewayClients: [{ ...client, namespace }],
    }),
    "Repository credential gateway": (namespace) => ({
      ...base.network,
      repositoryCredentials: { namespace, podLabels: { app: "repository" }, port: 8443 },
    }),
    "Provider Harness gateway": (namespace) => ({
      ...base.network,
      providerHarness: {
        namespace,
        podLabels: { app: "openshell-gateway" },
        address: "10.43.0.50",
        port: 8080,
      },
    }),
  };
  // Each peer becomes a kubernetes.io/metadata.name selector, which only ever holds a
  // Namespace name: a DNS label of at most 63 characters. Anything else selects no Pods.
  for (const [description, peer] of Object.entries(peers)) {
    for (const namespace of ["openclaw-system", "a", "1abc", "a".repeat(63)]) {
      assert.doesNotThrow(
        () => createKubernetesComputeDriver({ ...base, network: peer(namespace) }),
        `${description} ${namespace}`,
      );
    }
    for (const namespace of [
      "a".repeat(64),
      "a".repeat(253),
      "kube.system",
      "Kube-System",
      "-system",
      "system-",
      "kube/system",
      "foo_bar",
    ]) {
      assert.throws(
        () => createKubernetesComputeDriver({ ...base, network: peer(namespace) }),
        SharedConfigurationValidationError,
      );
    }
    assert.throws(
      () => createKubernetesComputeDriver({ ...base, network: peer("") }),
      SharedConfigurationValidationError,
    );
  }
  // The execution cluster's DNS peer goes through the same check.
  const twoCluster = twoClusterOptions();
  assert.doesNotThrow(() => createKubernetesComputeDriver(twoCluster));
  assert.throws(
    () =>
      createKubernetesComputeDriver({
        ...twoCluster,
        executionCluster: {
          ...twoCluster.executionCluster,
          network: {
            ...twoCluster.executionCluster.network,
            dns: { ...twoCluster.executionCluster.network.dns, namespace: "kube.system" },
          },
        },
      }),
    SharedConfigurationValidationError,
  );
}

function isConfigurationObject(
  value: OpenClawConfigurationValue | undefined,
): value is OpenClawConfigurationDocument {
  return asRecord(value) !== undefined;
}

export function checkHttpCompletionResolution() {
  const configured = routedOptions({
    runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
  });
  const driver = createKubernetesComputeDriver(configured);
  const admitted = routedRevision(driver);
  const authoredGateway = admitted.configuration.gateway;
  assert.ok(isConfigurationObject(authoredGateway));
  const authoredAuth = authoredGateway.auth;
  assert.ok(isConfigurationObject(authoredAuth));
  const auth: Record<string, OpenClawConfigurationValue> = { ...authoredAuth };
  const gateway: Record<string, OpenClawConfigurationValue> = { ...authoredGateway, auth };
  const revision: AgentRevision = {
    ...admitted,
    configuration: { ...admitted.configuration, gateway },
  };

  // Auth and HTTP defaults are derived from the saved admission, not required in authored settings.
  delete auth.mode;
  assert.equal(driver.getChatCompletionsEndpoint(revision).status, "available");
  const { admission: _admission, ...oldCompute } = revision.compute;
  assert.deepEqual(driver.getChatCompletionsEndpoint({ ...revision, compute: oldCompute }), {
    status: "unavailable",
  });
  const chatCompletions = { enabled: false };
  gateway.http = { endpoints: { chatCompletions } };
  auth.mode = "token";
  // Opt-out cannot qualify an incompatible authentication mode.
  assert.deepEqual(driver.getChatCompletionsEndpoint(revision), { status: "unsupported" });
  auth.mode = "trusted-proxy";
  assert.deepEqual(driver.getChatCompletionsEndpoint(revision), { status: "disabled" });
  chatCompletions.enabled = true;
  const endpoint = driver.getChatCompletionsEndpoint(revision);
  assert.equal(endpoint.status, "available");
  assert.equal(endpoint.model, "openclaw:main");
  assert.equal(
    new URL(endpoint.url).pathname,
    `/http-chat/namespaces/${tenant.id}/agents/${revision.agentId}/revisions/${revision.id}/v1/chat/completions`,
  );
  const embeddedOpenClaw = driver.getChatCompletionsEndpoint({
    ...revision,
    harness: { ...revision.harness, id: "openclaw", mode: "embedded" },
  });
  assert.equal(embeddedOpenClaw.status, "available");
  assert.equal(embeddedOpenClaw.parameterPolicy, undefined);
  const dedicatedCodexRevision: AgentRevision = {
    ...revision,
    harness: { ...revision.harness, id: "codex", version: "0.114.0", mode: "dedicated" },
  };
  const dedicatedCodex = driver.getChatCompletionsEndpoint(dedicatedCodexRevision);
  assert.equal(dedicatedCodex.status, "available");
  assert.deepEqual(dedicatedCodex.parameterPolicy, {
    unsupportedParameters: [
      "max_tokens",
      "max_completion_tokens",
      "temperature",
      "top_p",
      "response_format",
      "frequency_penalty",
      "presence_penalty",
      "seed",
      "stop",
    ],
    omitEmptyArrayParameters: ["stop"],
  });
  const compatHash = "a".repeat(64);
  const oldGatewayImage = `registry.example.test/openclaw/gateway@sha256:${"1".repeat(64)}`;
  const qualifiedGatewayImage = `registry.example.test/openclaw/gateway@sha256:${"2".repeat(64)}`;
  const mirroredGatewayImage = `mirror.example.test/openclaw/gateway@sha256:${"3".repeat(64)}`;
  const agentImage = `registry.example.test/openclaw/agent@sha256:${"4".repeat(64)}`;
  const savedV1Old = encodeReplacementRuntime({
    gateway: oldGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
  });
  const savedV1Qualified = encodeReplacementRuntime({
    gateway: qualifiedGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
  });
  const savedV2RepoOld = encodeReplacementRuntime({
    gateway: oldGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
    scope: "repository-policy",
  });
  const savedV2RepoQualified = encodeReplacementRuntime({
    gateway: qualifiedGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
    scope: "repository-policy",
  });
  const savedV3InspectedQualified = encodeReplacementRuntime({
    gateway: qualifiedGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
    scope: "repository-policy",
    workspace: { url: "wss://workspace.example.test", mode: "service" },
  });
  const savedV1Mirrored = encodeReplacementRuntime({
    gateway: mirroredGatewayImage,
    agent: agentImage,
    compatibility: compatHash,
  });
  const withRuntimeInputs = (runtimeInputs: string | undefined): AgentRevision => {
    const { runtimeInputs: _prev, ...computeBase } = dedicatedCodexRevision.compute;
    return {
      ...dedicatedCodexRevision,
      compute: runtimeInputs === undefined ? computeBase : { ...computeBase, runtimeInputs },
    };
  };
  // Saved runtimeInputs (v1, v2 repository-policy, custom mirror), absent inputs, and malformed
  // snapshots all resolve safely through getChatCompletionsEndpoint without dropping restrictions.
  for (const variant of [
    withRuntimeInputs(undefined),
    withRuntimeInputs(savedV1Old),
    withRuntimeInputs(savedV2RepoOld),
    withRuntimeInputs(savedV3InspectedQualified),
    withRuntimeInputs(savedV1Mirrored),
    withRuntimeInputs("planned-runtime:v99:corrupt"),
  ]) {
    const resolved = driver.getChatCompletionsEndpoint(variant);
    assert.equal(resolved.status, "available");
    assert.deepEqual(resolved.parameterPolicy, dedicatedCodex.parameterPolicy);
  }
  // Mixed-fleet Gateway-image selection: saved runtimeInputs win over defaultGatewayImage, absent
  // inputs use defaultGatewayImage, and malformed/unknown snapshots never fall back to a qualified
  // default image.
  const qualifiedSet = new Set([qualifiedGatewayImage]);
  assert.equal(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(undefined),
      qualifiedGatewayImage,
      qualifiedSet,
    ),
    undefined,
  );
  assert.deepEqual(
    kubernetesChatParameterPolicy(withRuntimeInputs(undefined), oldGatewayImage, qualifiedSet),
    dedicatedCodex.parameterPolicy,
  );
  assert.deepEqual(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV1Old),
      qualifiedGatewayImage,
      qualifiedSet,
    ),
    dedicatedCodex.parameterPolicy,
  );
  assert.deepEqual(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV2RepoOld),
      qualifiedGatewayImage,
      qualifiedSet,
    ),
    dedicatedCodex.parameterPolicy,
  );
  assert.equal(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV1Qualified),
      oldGatewayImage,
      qualifiedSet,
    ),
    undefined,
  );
  assert.equal(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV2RepoQualified),
      oldGatewayImage,
      qualifiedSet,
    ),
    undefined,
  );
  assert.equal(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV3InspectedQualified),
      oldGatewayImage,
      qualifiedSet,
    ),
    undefined,
  );
  assert.deepEqual(
    kubernetesChatParameterPolicy(
      withRuntimeInputs(savedV1Mirrored),
      qualifiedGatewayImage,
      qualifiedSet,
    ),
    dedicatedCodex.parameterPolicy,
  );
  assert.deepEqual(
    kubernetesChatParameterPolicy(
      withRuntimeInputs("planned-runtime:v99:corrupt"),
      qualifiedGatewayImage,
      qualifiedSet,
    ),
    dedicatedCodex.parameterPolicy,
  );
  const dedicatedOpenClaw = driver.getChatCompletionsEndpoint({
    ...revision,
    harness: { ...revision.harness, id: "openclaw", mode: "dedicated" },
  });
  assert.equal(dedicatedOpenClaw.status, "available");
  assert.equal(dedicatedOpenClaw.parameterPolicy, undefined);
  const replacement = driver.getChatCompletionsEndpoint({
    ...revision,
    id: "replacement-revision",
  });
  assert.notEqual("url" in replacement ? replacement.url : undefined, endpoint.url);
  assert.ok(configured.runtime);
  assert.deepEqual(
    createKubernetesComputeDriver(
      options({ runtime: configured.runtime }),
    ).getChatCompletionsEndpoint(revision),
    { status: "unavailable" },
  );
}

export async function checkGatewayEndpointsAndRoutes() {
  const driver = createKubernetesComputeDriver(routedOptions());
  const revision = routedRevision(driver);
  const namespace: NamespaceAddress = {
    name: kubernetesNamespaceName(tenant.id),
    plane: "execution",
  };
  const routePath = `/namespaces/${tenant.id}/agents/${revision.agentId}`;
  const name = `gateway-${digest(revision.agentId)}`;
  const ownership = { namespaceId: tenant.id, agentId: revision.agentId };
  const nodeEgress = driver["workspaceNodeNetworkPolicy"]({ namespaceId: tenant.id }, namespace);
  assert.equal(nodeEgress.metadata.annotations?.["openclaw.dev/namespace-id"], tenant.id);
  assert.deepEqual(nodeEgress.spec, {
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
    egress: [
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": gatewayRouting.envoyNamespace },
            },
            podSelector: {
              matchLabels: {
                "app.kubernetes.io/component": "proxy",
                "app.kubernetes.io/managed-by": "envoy-gateway",
                "app.kubernetes.io/name": "envoy",
                "gateway.envoyproxy.io/owning-gateway-namespace": gatewayRouting.gatewayNamespace,
                "gateway.envoyproxy.io/owning-gateway-name": gatewayRouting.gatewayName,
              },
            },
          },
        ],
        ports: [{ protocol: "TCP", port: 10443 }],
      },
    ],
  });
  const customPortDriver = createKubernetesComputeDriver(
    routedOptions({
      gatewayRouting: { ...gatewayRouting, envoyHttpsTargetPort: 11443 },
    }),
  );
  const [customEgress] = policyRules(
    customPortDriver["workspaceNodeNetworkPolicy"]({ namespaceId: tenant.id }, namespace),
    "egress",
  );
  assert.ok(customEgress);
  assert.deepEqual(customEgress.ports, [{ protocol: "TCP", port: 11443 }]);
  const renderedService = driver["service"](name, ownership, namespace, {
    "app.kubernetes.io/name": name,
  });
  const kind = renderedService.kind;
  assert.equal(kind, "Service");
  const service = { ...renderedService, kind };
  service.metadata.uid = "gateway-service-uid";

  assert.equal(driver.getGatewayEndpoint(revision), `wss://${gatewayRouting.hostname}${routePath}`);
  const alternateEndpointDriver = createKubernetesComputeDriver(
    routedOptions({ gatewayRouting: { ...gatewayRouting, endpointPort: 18443 } }),
  );
  const alternateEndpointRevision = routedRevision(alternateEndpointDriver);
  assert.equal(
    alternateEndpointDriver.getGatewayEndpoint(alternateEndpointRevision),
    `wss://${gatewayRouting.hostname}:18443/namespaces/${tenant.id}/agents/${alternateEndpointRevision.agentId}`,
  );
  assert.deepEqual(
    alternateEndpointDriver["gatewayRoute"](
      alternateEndpointRevision,
      ownership,
      namespace,
      service,
    )?.spec?.hostnames,
    [gatewayRouting.hostname],
  );

  const route = driver["gatewayRoute"](revision, ownership, namespace, service);
  assert.ok(route);
  assert.equal(route.apiVersion, "gateway.networking.k8s.io/v1");
  assert.equal(route.kind, "HTTPRoute");
  assert.equal(route.metadata.name, name);
  assert.equal(route.metadata.namespace, namespace.name);
  assert.equal(route.metadata.labels?.["openclaw.dev/agent"], revision.agentId);
  assert.equal(
    route.metadata.annotations?.["openclaw.dev/agent-revision"],
    String(revision.revision),
  );
  assert.equal(route.metadata.annotations?.["openclaw.dev/agent-revision-id"], revision.id);
  assert.deepEqual(route.metadata.ownerReferences, [
    {
      apiVersion: "v1",
      kind: "Service",
      name,
      uid: "gateway-service-uid",
      controller: false,
      blockOwnerDeletion: false,
    },
  ]);
  const spec = route.spec;
  assert.ok(spec);
  assert.deepEqual(spec.hostnames, [gatewayRouting.hostname]);
  assert.deepEqual(spec.parentRefs, [
    {
      group: "gateway.networking.k8s.io",
      kind: "Gateway",
      namespace: gatewayRouting.gatewayNamespace,
      name: gatewayRouting.gatewayName,
      sectionName: "https",
    },
  ]);
  const [exactRule, prefixRule] = resourceRecords(spec.rules, "operator route rules");
  assert.ok(exactRule && prefixRule);
  assert.deepEqual(exactRule.matches, [{ path: { type: "Exact", value: routePath } }]);
  assert.deepEqual(prefixRule.matches, [{ path: { type: "PathPrefix", value: `${routePath}/` } }]);
  const gatewayBackend = [{ group: "", kind: "Service", name, port: 8080 }];
  assert.deepEqual(exactRule.backendRefs, gatewayBackend);
  assert.deepEqual(prefixRule.backendRefs, gatewayBackend);
  const operatorHeaderFilter = {
    type: "RequestHeaderModifier",
    requestHeaderModifier: {
      set: [
        { name: "x-occ-identity", value: "occ-workspace-files" },
        // The machine identity's exact grant: required by the Gateway once humans are
        // admitted, and never left to a client header (finding 2183).
        { name: "x-openclaw-scopes", value: "operator.admin" },
        { name: "x-real-ip", value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%" },
      ],
      remove: ["authorization", "cookie", "forwarded", "x-forwarded-for", "x-occ-browser-key"],
    },
  };
  assert.deepEqual(exactRule.filters, [
    {
      type: "URLRewrite",
      urlRewrite: { path: { type: "ReplaceFullPath", replaceFullPath: "/" } },
    },
    operatorHeaderFilter,
  ]);
  assert.deepEqual(prefixRule.filters, [
    {
      type: "URLRewrite",
      urlRewrite: {
        path: { type: "ReplacePrefixMatch", replacePrefixMatch: "/" },
      },
    },
    operatorHeaderFilter,
  ]);

  // Node enrollment and worker admission authenticate inside OpenClaw, while
  // worker bundles use their own one-time bearer token instead of the administrative API key.
  const nodeRoute = driver["gatewayRoute"](revision, ownership, namespace, service, "node");
  const nodeRules = resourceRecords(nodeRoute?.spec?.rules, "node route rules");
  assert.equal(nodeRules.length, 5);
  const [nodeRoot, workerRoute, hookRoute, bundleRoute, transferRoute] = nodeRules;
  assert.ok(nodeRoot && workerRoute && hookRoute && bundleRoute && transferRoute);
  assert.deepEqual(nodeRoot.matches, [{ path: { type: "Exact", value: `${routePath}/node` } }]);
  const nodeFilters = resourceRecords(nodeRoot.filters, "node route filters");
  const nodeHeaderFilter = nodeFilters.find((filter) => filter.type === "RequestHeaderModifier");
  const nodeHeaders = resourceRecord(nodeHeaderFilter?.requestHeaderModifier, "node route headers");
  const nodeSetHeaders = resourceRecords(nodeHeaders.set, "node route set headers");
  assert.equal(
    nodeSetHeaders.some(({ name }) => name === "x-occ-identity"),
    false,
  );
  const isArray: (value: unknown) => value is readonly unknown[] = Array.isArray;
  const nodeRemovedHeaders = nodeHeaders.remove;
  assert.ok(isArray(nodeRemovedHeaders));
  const sharedRemovedHeaders = ["cookie", "x-occ-identity", "x-api-key", "x-openclaw-scopes"];
  for (const header of ["authorization", ...sharedRemovedHeaders, "tailscale-user-login"]) {
    assert.ok(nodeRemovedHeaders.includes(header), `node route must strip ${header}`);
  }
  assert.deepEqual(workerRoute, {
    matches: [
      {
        path: {
          type: "Exact",
          value: `${routePath}/node/__openclaw__/worker`,
        },
      },
    ],
    filters: [
      {
        type: "URLRewrite",
        urlRewrite: {
          path: { type: "ReplaceFullPath", replaceFullPath: "/__openclaw__/worker" },
        },
      },
      nodeFilters[1],
    ],
    backendRefs: gatewayBackend,
  });
  assert.deepEqual(hookRoute.matches, [
    {
      method: "POST",
      path: {
        type: "PathPrefix",
        value: `${routePath}/node/__openclaw__/native-hook/`,
      },
    },
  ]);
  const hookFilters = resourceRecords(hookRoute.filters, "hook route filters");
  assert.deepEqual(hookFilters[0], {
    type: "URLRewrite",
    urlRewrite: {
      path: { type: "ReplacePrefixMatch", replacePrefixMatch: "/__openclaw__/native-hook/" },
    },
  });
  const hookHeaders = resourceRecord(hookFilters[1]?.requestHeaderModifier, "hook route headers");
  const hookRemovedHeaders = hookHeaders.remove;
  assert.ok(isArray(hookRemovedHeaders));
  assert.equal(hookRemovedHeaders.includes("authorization"), false);
  for (const header of [...sharedRemovedHeaders, "tailscale-user-login"]) {
    assert.ok(hookRemovedHeaders.includes(header), `hook route must strip ${header}`);
  }
  for (const [rule, transferPath] of [
    [bundleRoute, "worker-bundle/v1"],
    [transferRoute, "worker-transfer/v1"],
  ] as const) {
    assert.deepEqual(rule.matches, [
      {
        path: {
          type: "PathPrefix",
          value: `${routePath}/node/__openclaw__/${transferPath}/`,
        },
      },
    ]);
    const filters = resourceRecords(rule.filters, "transfer route filters");
    assert.deepEqual(filters[0], {
      type: "URLRewrite",
      urlRewrite: {
        path: {
          type: "ReplacePrefixMatch",
          replacePrefixMatch: `/__openclaw__/${transferPath}/`,
        },
      },
    });
    const headers = resourceRecord(filters[1]?.requestHeaderModifier, "transfer route headers");
    const removedHeaders = headers.remove;
    assert.ok(isArray(removedHeaders));
    assert.equal(removedHeaders.includes("authorization"), false);
    for (const header of sharedRemovedHeaders) {
      assert.ok(removedHeaders.includes(header), `transfer route must strip ${header}`);
    }
  }

  const ingress = resourceRecords(
    driver["networkPolicies"](ownership, namespace),
    "Gateway network policies",
  ).find(({ metadata }) => asRecord(metadata)?.name === "allow-gateway-ingress");
  assert.deepEqual(asRecord(ingress?.spec)?.ingress, [
    {
      from: [
        {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": gatewayRouting.envoyNamespace },
          },
          podSelector: {
            matchLabels: {
              "gateway.envoyproxy.io/owning-gateway-namespace": gatewayRouting.gatewayNamespace,
              "gateway.envoyproxy.io/owning-gateway-name": gatewayRouting.gatewayName,
            },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 8080 }],
    },
  ]);

  const omittedHostnameRouting = {
    gatewayName: gatewayRouting.gatewayName,
    gatewayNamespace: gatewayRouting.gatewayNamespace,
    envoyNamespace: gatewayRouting.envoyNamespace,
  };
  const emptyHostnameRouting = { ...gatewayRouting, hostname: "" };
  const alternateNamespaceRouting = {
    ...omittedHostnameRouting,
    gatewayNamespace: "openclaw-alt",
  };
  const derivedOutputs: { endpoint: string; hostnames: unknown }[] = [];
  for (const routing of [omittedHostnameRouting, emptyHostnameRouting, alternateNamespaceRouting]) {
    const derivedDriver = createKubernetesComputeDriver(routedOptions({ gatewayRouting: routing }));
    const derivedRevision = routedRevision(derivedDriver);
    const expectedHostname = `occ-gateway-${digest(`${routing.gatewayNamespace}/${routing.gatewayName}`)}.${routing.envoyNamespace}.svc`;
    const endpoint = derivedDriver.getGatewayEndpoint(derivedRevision);
    const hostnames = derivedDriver["gatewayRoute"](derivedRevision, ownership, namespace, service)
      ?.spec?.hostnames;
    assert.equal(
      endpoint,
      `wss://${expectedHostname}/namespaces/${tenant.id}/agents/${derivedRevision.agentId}`,
    );
    assert.deepEqual(hostnames, [expectedHostname]);
    derivedOutputs.push({ endpoint, hostnames });
  }
  const [defaultOutput, , alternateOutput] = derivedOutputs;
  assert.ok(defaultOutput && alternateOutput);
  assert.notEqual(defaultOutput.endpoint, alternateOutput.endpoint);
  assert.notDeepEqual(defaultOutput.hostnames, alternateOutput.hostnames);

  checkGatewayConfigurationMounts(driver, revision);

  const refusals: readonly [OpenClawConfigurationDocument, RegExp][] = [
    [{ gateway: null }, /setting gateway must be an object/i],
    [{ gateway: [] }, /setting gateway must be an object/i],
    [{ gateway: { auth: null } }, /gateway\.auth must be an object/i],
    [{ gateway: { auth: [] } }, /gateway\.auth must be an object/i],
    [
      {
        gateway: {
          auth: {
            trustedProxy: null,
          },
        },
      },
      /trustedProxy/i,
    ],
    [
      {
        gateway: {
          auth: {
            identityScopes: null,
          },
        },
      },
      /identityScopes/i,
    ],
    [
      {
        gateway: {
          auth: { mode: "oauth" },
          allowRealIpFallback: true,
          trustedProxies: ["10.42.0.0/16"],
        },
      },
      /trusted-proxy/i,
    ],
    [
      trustedProxyRefusalConfiguration({ unsupportedField: true }),
      /gateway\.auth\.unsupportedField is not a supported/i,
    ],
    [trustedProxyRefusalConfiguration({ userHeader: "x-openclaw-operator" }), /userHeader/i],
    [trustedProxyRefusalConfiguration({ allowUsers: ["another-user"] }), /allowUsers/i],
    [trustedProxyRefusalConfiguration({ allowLoopback: true }), /allowLoopback/i],
    [trustedProxyRefusalConfiguration({ allowLoopback: "false" }), /allowLoopback/i],
    [trustedProxyRefusalConfiguration({ identityScopes: ["operator.read"] }), /identityScopes/i],
    [trustedProxyRefusalConfiguration({ allowRealIpFallback: false }), /allowRealIpFallback/i],
    [trustedProxyRefusalConfiguration({ trustedProxies: [] }), /trustedProxies/i],
  ];
  for (const [configuration, expected] of refusals) {
    // Routed native access must come from the driver-rendered immutable native configuration.
    await assert.rejects(
      driver.prepareRevision({
        ...revision,
        configuration: { ...revision.configuration, ...configuration },
      }),
      expected,
    );
  }

  await checkGatewayRefusalsBeforeClusterAccess(revision.configuration);

  const multiProxyDriver = createKubernetesComputeDriver(
    routedOptions({
      network: { gatewayTrustedProxyCidrs: ["10.42.0.0/16", "10.43.0.0/16"] },
    }),
  );
  const gateway = revision.configuration.gateway;
  assert.ok(isConfigurationObject(gateway));
  const multiProxyRevision = routedRevision(multiProxyDriver, {
    configuration: {
      ...revision.configuration,
      gateway: {
        ...gateway,
        trustedProxies: ["10.43.0.0/16", "10.42.0.0/16"],
      },
    },
  });
  assert.doesNotThrow(() =>
    multiProxyDriver["gatewayConfiguration"](multiProxyRevision, undefined, namespace),
  );
}

function checkGatewayConfigurationMounts(
  plainDriver: KubernetesComputeDriver,
  plainRevision: AgentRevision,
) {
  const runtime = { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" };
  const routed = createKubernetesComputeDriver(routedOptions({ runtime }));
  const privateDriver = createKubernetesComputeDriver(options({ runtime }));
  const revision = routedRevision(routed);
  const gateway = asRecord(revision.configuration.gateway);
  const auth = asRecord(gateway?.auth);
  const nativeAdmin = routedRevision(routed, {
    id: "revision-routed-native-admin",
    configuration: {
      ...revision.configuration,
      gateway: {
        ...gateway,
        controlUi: { enabled: true, allowedOrigins: ["https://agent-routed.example.internal"] },
        auth: {
          ...auth,
          trustedProxy: {
            ...asRecord(auth?.trustedProxy),
            deviceAutoApprove: { enabled: true, scopes: ["operator.read", "operator.write"] },
          },
        },
      },
    },
  });
  // Hold the native-admin settings fixed: enabling routing is what permits the writable copy.
  const privateAdmin: AgentRevision = {
    ...nativeAdmin,
    compute: { id: privateDriver.id, implementation: privateDriver.implementation },
  };
  const cases = [
    ["plain gateway", plainDriver, plainRevision, "copied"],
    ["routed runtime", routed, revision, "mounted"],
    ["routed native admin", routed, nativeAdmin, "copied"],
    ["private native admin", privateDriver, privateAdmin, "mounted"],
  ] as const;
  const namespace = { name: kubernetesNamespaceName(tenant.id), plane: "execution" } as const;
  for (const [label, driver, input, source] of cases) {
    const name = `gateway-${digest(input.agentId)}`;
    const deployment = driver["deployment"]({
      name,
      ownership: { namespaceId: tenant.id, agentId: input.agentId },
      namespace,
      images: {
        runtime: "openclaw-enterprise/gateway-fixture:local",
        workspaceSetup: driver["options"].images.gateway,
      },
      serviceAccountName: name,
      role: "gateway",
      environment: {},
      loggingLevel: "info",
      configuration: driver["gatewayConfiguration"](input, undefined, namespace),
    });
    const pod = resourceRecord(podTemplate(deployment).spec, "gateway Pod spec");
    const [container] = resourceRecords(pod.containers, "gateway containers");
    const [init] = resourceRecords(pod.initContainers, "gateway init containers");
    assert.ok(container && init, label);
    const path =
      source === "copied" ? "/home/node/.openclaw/openclaw.json" : "/etc/openclaw/openclaw.json";
    assert.deepEqual(
      resourceRecords(container.env, "gateway environment").filter(
        (entry) => entry.name === "OPENCLAW_CONFIG_PATH",
      ),
      [{ name: "OPENCLAW_CONFIG_PATH", value: path }],
      label,
    );
    const volume = "openclaw-configuration";
    const mount = {
      name: volume,
      mountPath: source === "copied" ? "/etc/openclaw-managed" : "/etc/openclaw",
      readOnly: true,
    };
    const mounts = (container: Record<string, unknown>) =>
      resourceRecords(container.volumeMounts, "gateway volume mounts").filter(
        (entry) => entry.name === volume,
      );
    assert.deepEqual(mounts(container), [mount], label);
    assert.deepEqual(mounts(init), source === "copied" ? [mount] : [], label);
    const script: unknown = Array.isArray(init.args) ? init.args[0] : undefined;
    assert.ok(typeof script === "string", label);
    if (source === "copied") {
      assert.match(
        script,
        /copyFileSync\("\/etc\/openclaw-managed\/openclaw\.json", "\/runtime-state\/home\/\.openclaw\/openclaw\.json"\)/,
        label,
      );
    } else {
      assert.doesNotMatch(script, /copyFileSync/, label);
    }
  }
}

async function checkGatewayRefusalsBeforeClusterAccess(
  configuration: OpenClawConfigurationDocument,
) {
  const invalid: readonly [OpenClawConfigurationDocument, RegExp][] = [
    [{ gateway: { auth: { mode: "oauth" } } }, /trusted-proxy/i],
    [
      { gateway: { auth: { mode: "trusted-proxy", unsupportedField: true } } },
      /gateway\.auth\.unsupportedField is not a supported/i,
    ],
    [
      { gateway: { auth: { identityScopes: { "occ-workspace-files": ["operator.read"] } } } },
      /identityScopes/i,
    ],
    [{ gateway: { trustedProxies: ["10.99.0.0/16"] } }, /gatewayTrustedProxyCidrs/i],
    [{ gateway: { tls: { enabled: true } } }, /gateway\.tls\.enabled must be omitted or false/i],
    [
      {
        plugins: { entries: { codex: { config: { appServer: { approvalPolicy: "untrusted" } } } } },
      },
      /appServer\.approvalPolicy must not be "untrusted"/,
    ],
  ];
  for (const configure of [options, routedOptions]) {
    for (const operation of ["prepareRevision", "activateRevision"] as const) {
      for (const [settings, refusal] of invalid) {
        const driver = createKubernetesComputeDriver(configure());
        const candidate = routedRevision(driver, {
          configuration: { ...configuration, ...settings },
        });
        let accessed = false;
        driver["clients"] = async () => {
          accessed = true;
          throw new Error("unexpected cluster access");
        };
        const label = `${configure.name}.${operation}: ${refusal.source}`;
        await assert.rejects(driver[operation](candidate, authContext(candidate)), refusal, label);
        assert.equal(accessed, false, label);
      }
    }
  }
}

const previewDomain = { hostname: "*.previews.example.test", purpose: "sandbox" } as const;
const channelsDomain = { hostname: "channels.previews.example.test", purpose: "channels" } as const;

export function checkNativeGatewayListenerPorts() {
  const runtime = { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" };
  // Plugin status serves on 18791 without a native runtime too, so 18791 is refused either way.
  for (const [gatewayPort, sandbox, withRuntime] of [
    [18791, false, true],
    [18791, false, false],
    [18790, true, true],
  ] as const) {
    const configured = routedOptions({
      ...(withRuntime ? { runtime } : {}),
      network: { gatewayPort },
      gatewayRouting: {
        ...gatewayRouting,
        ...(sandbox ? { public: { domains: [previewDomain] } } : {}),
      },
    });
    assert.throws(
      () => createKubernetesComputeDriver(configured),
      SharedConfigurationValidationError,
    );
  }
  // 18790 remains valid without the auxiliary listener; neighboring ordinary
  // and sandbox ports must retain the existing configured-port contract.
  for (const [gatewayPort, sandbox] of [
    [18790, false],
    [18792, true],
    [8080, true],
  ] as const) {
    const configured = routedOptions({
      runtime,
      network: { gatewayPort },
      gatewayRouting: {
        ...gatewayRouting,
        ...(sandbox ? { public: { domains: [previewDomain] } } : {}),
      },
    });
    assert.doesNotThrow(() => createKubernetesComputeDriver(configured));
  }
}

export function checkMcpAppsListenerPorts() {
  const runtime = { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" };
  const driverFor = (gatewayPort: number, withRuntime = true) => {
    const configured = routedOptions({
      ...(withRuntime ? { runtime } : {}),
      network: { gatewayPort },
    });
    return createKubernetesComputeDriver(configured);
  };
  const reserved = new RegExp(
    `^Configuration setting mcp\\.apps\\.sandboxPort .*reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}\\.$`,
  );
  // OpenClaw binds mcp.apps.sandboxPort, else gatewayPort + 1, whether or not Compute routes it.
  const rejected: readonly [number, OpenClawConfigurationDocument, boolean][] = [
    [8080, { sandboxPort: PLUGIN_RUNTIME_STATUS_PORT }, true],
    [8080, { enabled: false, sandboxPort: PLUGIN_RUNTIME_STATUS_PORT }, false],
    [PLUGIN_RUNTIME_STATUS_PORT - 1, { enabled: true }, true],
    [PLUGIN_RUNTIME_STATUS_PORT - 1, { enabled: true }, false],
  ];
  for (const [gatewayPort, apps, withRuntime] of rejected) {
    const driver = driverFor(gatewayPort, withRuntime);
    // Admission names the setting, so the refusal reaches the Agent's owner before deploy.
    assert.throws(
      () => driver.validateGatewaySettings({ mcp: { apps } }),
      (error) => error instanceof Error && reserved.test(error.message),
      JSON.stringify({ gatewayPort, apps, withRuntime }),
    );
  }
  const accepted: readonly [number, OpenClawConfigurationDocument][] = [
    [8080, { enabled: true }],
    [8080, { enabled: true, sandboxPort: PLUGIN_RUNTIME_STATUS_PORT + 1 }],
    [PLUGIN_RUNTIME_STATUS_PORT - 1, { enabled: true, sandboxPort: 9000 }],
    [PLUGIN_RUNTIME_STATUS_PORT - 1, { enabled: false }],
    [PLUGIN_RUNTIME_STATUS_PORT - 1, {}],
  ];
  for (const [gatewayPort, apps] of accepted) {
    assert.doesNotThrow(
      () => driverFor(gatewayPort).validateGatewaySettings({ mcp: { apps } }),
      JSON.stringify({ gatewayPort, apps }),
    );
  }
}

export function checkSandboxPreviewRouting() {
  const driver = createKubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
      gatewayRouting: {
        ...gatewayRouting,
        public: { domains: [channelsDomain, previewDomain], externalPort: 9443 },
      },
    }),
  );
  const revision = routedRevision(driver);
  const document = driver["gatewaySandboxConfiguration"](revision, revision.configuration);
  const origin = new URL(sandboxSettings(document).sandboxOrigin);
  assert.equal(origin.protocol, "https:");
  assert.equal(origin.port, "9443");
  assert.equal(
    origin.hostname,
    `agent-${digest(`${revision.namespaceId}/${revision.agentId}`, 32)}.previews.example.test`,
  );
  assert.notEqual(origin.hostname, gatewayRouting.hostname);
  assert.deepEqual(document.gateway, revision.configuration.gateway);
  const embeddedConfiguration = {
    ...revision.configuration,
    mcp: { apps: { sandboxOrigin: "https://embedded-preview.example.test" } },
  };
  assert.deepEqual(
    driver["gatewaySandboxConfiguration"](
      { ...revision, harness: { ...revision.harness, mode: "embedded" } },
      embeddedConfiguration,
    ),
    embeddedConfiguration,
    "dedicated preview routing must not replace an Embedded Agent's native configuration",
  );
  assert.equal(
    sandboxSettings(
      driver["gatewaySandboxConfiguration"](
        { ...revision, id: "replacement" },
        revision.configuration,
      ),
    ).sandboxOrigin,
    origin.origin,
  );
  assert.notEqual(
    sandboxSettings(
      driver["gatewaySandboxConfiguration"](
        { ...revision, agentId: "another-agent" },
        revision.configuration,
      ),
    ).sandboxOrigin,
    origin.origin,
  );
  assert.throws(
    () =>
      driver["gatewaySandboxConfiguration"](revision, {
        ...revision.configuration,
        mcp: { apps: { sandboxOrigin: "https://trusted-admin.example.test" } },
      }),
    /Compute-owned sandbox route/,
  );
  const ownership = { namespaceId: tenant.id, agentId: revision.agentId };
  const namespace: NamespaceAddress = {
    name: kubernetesNamespaceName(tenant.id),
    plane: "control",
  };
  const service = driver["service"]("gateway-test", ownership, namespace, {}, revision);
  const route = driver["gatewayRoute"](revision, ownership, namespace, service, "sandbox");
  const spec = route?.spec;
  assert.deepEqual(spec?.hostnames, [origin.hostname]);
  const parentRefs = spec?.parentRefs;
  assert.ok(Array.isArray(parentRefs));
  assert.equal(asRecord(parentRefs[0])?.sectionName, "public");

  function firstRule(routeSpec: typeof spec) {
    const rules = routeSpec?.rules;
    assert.ok(Array.isArray(rules));
    const rule = asRecord(rules[0]);
    assert.ok(rule);
    return rule;
  }
  function backendPort(rule: ReturnType<typeof firstRule>) {
    const backendRefs = rule.backendRefs;
    assert.ok(Array.isArray(backendRefs));
    const port = asRecord(backendRefs[0])?.port;
    assert.equal(typeof port, "number");
    return port;
  }

  const rule = firstRule(spec);
  const matches = rule.matches;
  assert.ok(Array.isArray(matches));
  assert.deepEqual(
    matches.map((match: unknown) => asRecord(match)?.method),
    ["GET", "HEAD"],
  );
  const port = backendPort(rule);
  assert.equal(port, sandboxSettings(document).sandboxPort);
  assert.notEqual(
    port,
    backendPort(firstRule(driver["gatewayRoute"](revision, ownership, namespace, service)?.spec)),
  );

  const filters = rule.filters;
  assert.ok(Array.isArray(filters));
  const headers = asRecord(asRecord(filters[0])?.requestHeaderModifier);
  const removedHeaders = headers?.remove;
  const setHeaders = headers?.set;
  assert.ok(Array.isArray(removedHeaders));
  assert.ok(Array.isArray(setHeaders));
  assert.deepEqual(setHeaders, [
    { name: "x-real-ip", value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%" },
  ]);
  for (const name of [
    "cookie",
    "authorization",
    "x-api-key",
    "x-occ-identity",
    "x-occ-browser-key",
    "x-openclaw-scopes",
    "tailscale-user-login",
    "tailscale-user-name",
    "tailscale-user-profile-pic",
    "tailscale-funnel-request",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-port",
    "x-forwarded-client-cert",
  ]) {
    assert.ok(removedHeaders.includes(name));
  }
  const servicePorts = service.spec?.ports;
  assert.ok(Array.isArray(servicePorts));
  assert.ok(servicePorts.some((servicePort: unknown) => asRecord(servicePort)?.port === port));
  // Embedded Agents keep their own native settings. Neither their Gateway nor a
  // revision-specific private chat Service exposes the installation preview port.
  const embedded = { ...revision, harness: { ...revision.harness, mode: "embedded" as const } };
  assert.equal(
    driver["gatewayRoute"](embedded, ownership, namespace, service, "sandbox"),
    undefined,
  );
  for (const other of [
    driver["service"]("gateway-test", ownership, namespace, {}, embedded),
    driver["service"]("chat-test", ownership, namespace, {}),
  ]) {
    assert.ok(
      !resourceRecords(other.spec?.ports, "private Service ports").some(
        (entry) => entry.port === port,
      ),
    );
  }
  // A channels domain by itself never enables previews or reserves the preview port.
  const disabled = createKubernetesComputeDriver(
    routedOptions({
      network: { gatewayPort: PLUGIN_RUNTIME_STATUS_PORT - 1 },
      gatewayRouting: { ...gatewayRouting, public: { domains: [channelsDomain] } },
    }),
  );
  assert.equal(
    disabled["gatewayRoute"](revision, ownership, namespace, service, "sandbox"),
    undefined,
  );
  assert.deepEqual(
    disabled["gatewaySandboxConfiguration"](revision, revision.configuration),
    revision.configuration,
  );
}

// Preparation renders the native hook relay and the sandbox route into a dedicated Agent's
// document, and refused a caller's conflicting value only after a dedicated deployment had
// stopped its predecessors (findings 2315, 2317). Deployment admission now names the setting.
export function checkRenderedGatewaySettingsAdmission() {
  const driver = new KubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
      gatewayRouting: {
        ...gatewayRouting,
        public: { domains: [channelsDomain, previewDomain], externalPort: 9443 },
      },
    }),
    { nodeEnrollment: unexpectedNodeEnrollment() },
  );
  const codex: RevisionHarnessDescriptor = { id: "codex", version: "1.0.0", mode: "dedicated" };
  const configuration = createHarnessConfiguration("codex", "gpt-5");
  const authentication: HarnessAuthSnapshot = {
    ...apiKeyAuth,
    method: "api_key",
    source: { ...apiKeyAuth.source, kind: "secret" },
  };
  const revision = routedRevision(driver, { configuration });
  const { sandboxOrigin, sandboxPort } = sandboxSettings(
    driver["gatewaySandboxConfiguration"](revision, configuration),
  );
  const prepare = (document: OpenClawConfigurationDocument) =>
    driver["gatewayNativeHookRelayConfiguration"](
      revision,
      driver["gatewaySandboxConfiguration"](revision, document),
    );
  const admit = (
    document: OpenClawConfigurationDocument,
    harness = codex,
    secretBindings: SecretBindings | null = {},
  ) => driver.validateHarnessAuth(harness, authentication, document, secretBindings);
  const { codex: plugin } = configuration.plugins?.entries ?? {};
  assert.ok(plugin);
  const withAppServer = (appServer: OpenClawConfigurationValue): OpenClawConfigurationDocument => {
    return {
      ...configuration,
      plugins: {
        ...configuration.plugins,
        entries: { codex: { ...plugin, config: { ...plugin.config, appServer } } },
      },
    };
  };
  const appServer = plugin.config.appServer;
  const hookRelay = "plugins.entries.codex.config.appServer.nativeHookRelay";
  const route = "match the Compute-owned sandbox route";

  // Compute's own values, and a document that leaves them unset (or null on the relay's path),
  // pass both.
  for (const document of [
    configuration,
    { ...configuration, mcp: { apps: { enabled: true, sandboxOrigin, sandboxPort } } },
    withAppServer(null),
  ]) {
    admit(document);
    prepare(document);
  }
  const refusals: readonly [OpenClawConfigurationDocument, string, string][] = [
    [
      withAppServer({
        ...appServer,
        nativeHookRelay: { url: "https://other-agent.example.test/hooks" },
      }),
      hookRelay,
      "must be unset on Dedicated Codex: the native hook relay is owned by the Compute Driver",
    ],
    [
      withAppServer({ ...appServer, nativeHookRelay: null }),
      hookRelay,
      "must be unset on Dedicated Codex: the native hook relay is owned by the Compute Driver",
    ],
    [
      withAppServer("on"),
      "plugins.entries.codex.config.appServer",
      "must be an object on Dedicated Codex",
    ],
    [{ ...configuration, mcp: "on" }, "mcp", "must be an object"],
    [{ ...configuration, mcp: { apps: [] } }, "mcp.apps", "must be an object"],
    // The administrative origin, and the route's origin without its port, under another
    // domain, or with a path.
    ...[
      "https://trusted-admin.example.test",
      sandboxOrigin.replace(":9443", ""),
      sandboxOrigin.replace("previews.example.test", "previews.example.test.evil.test"),
      `${sandboxOrigin}/x`,
    ].map((origin): [OpenClawConfigurationDocument, string, string] => [
      { ...configuration, mcp: { apps: { sandboxOrigin: origin } } },
      "mcp.apps.sandboxOrigin",
      `must be unset or ${route}`,
    ]),
    [
      { ...configuration, mcp: { apps: { sandboxPort: sandboxPort + 1 } } },
      "mcp.apps.sandboxPort",
      `must be unset or ${sandboxPort} to ${route}`,
    ],
  ];
  for (const [document, setting, requirement] of refusals) {
    const message = `Configuration setting ${setting} ${requirement}.`;
    assert.throws(() => admit(document), { name: "ConfigurationHarnessError", message }, setting);
    assert.throws(() => prepare(document), { message }, setting);
    // They follow the Installation's runtime and routing, so Agent save leaves them to deployment.
    admit(document, codex, null);
  }
  // Admission has no Agent identity: another Agent's origin passes it, and preparation refuses it.
  const otherAgent = {
    ...configuration,
    mcp: {
      apps: {
        sandboxOrigin: sandboxOrigin.replace(/agent-[0-9a-f]{32}/, `agent-${"0".repeat(32)}`),
      },
    },
  };
  admit(otherAgent);
  assert.throws(() => prepare(otherAgent), {
    message: `Configuration setting mcp.apps.sandboxOrigin must be unset or ${route}.`,
  });
  // Without Compute's rendering the caller's values stay: an Embedded Agent keeps its native
  // preview settings, and a Compute with no runtime or routing renders no hook relay.
  const embedded = createHarnessConfiguration("openclaw", "gpt-5");
  admit(
    { ...embedded, mcp: { apps: { sandboxOrigin: "https://embedded-preview.example.test" } } },
    { id: "openclaw", version: "1.0.0", mode: "embedded" },
  );
  const relayed = withAppServer({
    ...appServer,
    nativeHookRelay: { url: "https://hooks.example.test" },
  });
  // Without a sandbox domain the caller's own preview settings stay too.
  const previews = {
    ...relayed,
    mcp: { apps: { sandboxOrigin: "https://preview.example.test", sandboxPort: 1234 } },
  };
  createKubernetesComputeDriver(routedOptions()).validateHarnessAuth(
    codex,
    authentication,
    previews,
    {},
  );
  // Runtime storage without gateway routing renders neither, and admission refuses the
  // dedicated deployment itself (finding 2349).
  assert.throws(
    () =>
      createKubernetesComputeDriver(
        options({
          runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
        }),
      ).validateHarnessAuth(codex, authentication, previews, {}),
    { message: CODEX_PLACEMENT_REFUSAL },
  );
  // Compute relays native hooks only for Codex: a dedicated OpenClaw document keeps the key.
  const openclaw: AgentRevision = {
    ...revision,
    harness: { ...revision.harness, id: "openclaw" },
  };
  assert.equal(driver["gatewayNativeHookRelayConfiguration"](openclaw, relayed), relayed);
}

function assertConfigurationRefusal(
  configuration: unknown,
  path: string,
  code: string,
  message?: RegExp,
) {
  assert.throws(
    () => {
      // @ts-expect-error Submit malformed options to the public factory as a JavaScript caller can.
      createKubernetesComputeDriver(configuration);
    },
    (error) => {
      assert.ok(error instanceof SharedConfigurationValidationError);
      const [detail] = error.error.details;
      assert.equal(detail.path, path);
      assert.equal(detail.code, code);
      if (message !== undefined) {
        assert.ok(detail.message);
        assert.match(detail.message, message);
      }
      return true;
    },
  );
}

export function checkHarnessRoutingHostnames() {
  const twoCluster = twoClusterOptions();
  const { harnessRouting, ...cluster } = twoCluster.executionCluster;
  const { hostname: validHostname, ...withoutHostname } = harnessRouting;
  const configure = (hostname?: string | number) => ({
    ...twoCluster,
    executionCluster: {
      ...cluster,
      harnessRouting: hostname === undefined ? withoutHostname : { ...withoutHostname, hostname },
    },
  });
  const path = "/executionCluster/harnessRouting/hostname";
  // These final labels would make a URL parser read the name as IPv4 instead of a DNS hostname.
  for (const hostname of ["127.1", "0x7f.1", "api.123", "harness.0x10"]) {
    assertConfigurationRefusal(configure(hostname), path, "INVALID_FORMAT", /parses as IPv4/);
  }
  for (const hostname of ["Harness.example.test", "harness.example.test:443", "harness_1.test"]) {
    assertConfigurationRefusal(configure(hostname), path, "INVALID_FORMAT");
  }
  assertConfigurationRefusal(configure(7), path, "INVALID_TYPE");
  assertConfigurationRefusal(configure(""), path, "REQUIRED");
  assertConfigurationRefusal(configure(), path, "REQUIRED");
  for (const hostname of [validHostname, "1password.example.test", "0x.example.test"]) {
    assert.doesNotThrow(
      () =>
        createKubernetesComputeDriver({
          ...twoCluster,
          executionCluster: { ...cluster, harnessRouting: { ...harnessRouting, hostname } },
        }),
      hostname,
    );
  }
}

export function checkHarnessRoutingSettings() {
  const twoCluster = twoClusterOptions();
  const { harnessRouting, ...cluster } = twoCluster.executionCluster;
  const { gatewayName, envoyNamespace, ...withoutGatewayOrEnvoy } = harnessRouting;
  const refusals = [
    ["gatewayName", { ...harnessRouting, gatewayName: "Bad_Name" }, "INVALID_FORMAT"],
    ["gatewayName", { ...withoutGatewayOrEnvoy, envoyNamespace }, "REQUIRED"],
    [
      "gatewayNamespace",
      { ...harnessRouting, gatewayNamespace: "Bad_Namespace" },
      "INVALID_FORMAT",
    ],
    ["gatewayNamespace", { ...harnessRouting, gatewayNamespace: "" }, "REQUIRED"],
    ["envoyNamespace", { ...harnessRouting, envoyNamespace: "envoy.system" }, "INVALID_FORMAT"],
    ["envoyNamespace", { ...withoutGatewayOrEnvoy, gatewayName }, "REQUIRED"],
    ["envoyHttpsTargetPort", { ...harnessRouting, envoyHttpsTargetPort: 0 }, "INVALID_VALUE"],
    ["envoyHttpsTargetPort", { ...harnessRouting, envoyHttpsTargetPort: 65536 }, "INVALID_VALUE"],
    ["envoyHttpsTargetPort", { ...harnessRouting, envoyHttpsTargetPort: 443.5 }, "INVALID_TYPE"],
    ["envoyHttpsTargetPort", { ...harnessRouting, envoyHttpsTargetPort: "10443" }, "INVALID_TYPE"],
  ] as const;
  // Execution reuses the harness routing as its Gateway routing. Admission must identify
  // the setting the operator configured on the execution cluster.
  for (const [field, candidate, code] of refusals) {
    assertConfigurationRefusal(
      {
        ...twoCluster,
        executionCluster: { ...cluster, harnessRouting: candidate },
      },
      `/executionCluster/harnessRouting/${field}`,
      code,
    );
  }
  assert.doesNotThrow(() =>
    createKubernetesComputeDriver({
      ...twoCluster,
      executionCluster: {
        ...cluster,
        harnessRouting: { ...harnessRouting, envoyHttpsTargetPort: 8443 },
      },
    }),
  );
}

export function checkPublicRoutingDomains() {
  const runtime = { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" };
  const configure = (domains: readonly unknown[]) => ({
    ...routedOptions({ runtime }),
    gatewayRouting: { ...gatewayRouting, public: { domains } },
  });
  for (const domains of [[], [previewDomain, channelsDomain]]) {
    assert.doesNotThrow(() =>
      createKubernetesComputeDriver(
        routedOptions({
          runtime,
          gatewayRouting: { ...gatewayRouting, public: { domains } },
        }),
      ),
    );
  }
  for (const domain of [
    { ...previewDomain, hostname: "previews.example.test" },
    { ...previewDomain, hostname: "*.*.example.test" },
    { ...previewDomain, hostname: "*.example.internal" },
    { ...channelsDomain, hostname: gatewayRouting.hostname },
    ...[
      "*.example.test",
      "Upper.example",
      "host.test.",
      "host.test:443",
      "https://host.test",
      "host.test/path",
      "192.0.2.1",
      "channels.127",
      "channels.0x1",
      `${"a".repeat(64)}.test`,
      Array(5).fill("a".repeat(52)).join("."),
    ].map((hostname) => ({ ...channelsDomain, hostname })),
  ]) {
    assertConfigurationRefusal(
      configure([domain]),
      "/gatewayRouting/public/domains/0/hostname",
      "INVALID_FORMAT",
    );
  }
  assertConfigurationRefusal(
    configure([{ ...channelsDomain, purpose: "webhooks" }]),
    "/gatewayRouting/public/domains/0/purpose",
    "INVALID_VALUE",
  );
  assertConfigurationRefusal(
    configure([{ ...channelsDomain, path: "/" }]),
    "/gatewayRouting/public/domains/0",
    "UNKNOWN_FIELD",
  );
  for (const domain of [previewDomain, channelsDomain]) {
    assertConfigurationRefusal(
      configure([domain, domain]),
      "/gatewayRouting/public/domains/1/purpose",
      "INVALID_FORMAT",
    );
  }
  const reserved = { ...channelsDomain, hostname: `agent-${"f".repeat(32)}.previews.example.test` };
  assertConfigurationRefusal(
    configure([reserved, previewDomain]),
    "/gatewayRouting/public/domains/0/hostname",
    "INVALID_FORMAT",
  );
  assertConfigurationRefusal(
    configure([previewDomain, reserved]),
    "/gatewayRouting/public/domains/1/hostname",
    "INVALID_FORMAT",
  );
}

export function checkSandboxRoutingDomainLimits() {
  const label = "a".repeat(63);
  const sandboxDriver = (domain: string) =>
    createKubernetesComputeDriver(
      routedOptions({
        runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
        gatewayRouting: {
          ...gatewayRouting,
          public: { domains: [{ hostname: `*.${domain}`, purpose: "sandbox" }] },
        },
      }),
    );
  const longest = [label, label, "a".repeat(22), label].join(".");
  assert.equal(longest.length, 214);
  const driver = sandboxDriver(longest);
  const revision = routedRevision(driver);
  const origin = new URL(
    sandboxSettings(driver["gatewaySandboxConfiguration"](revision, revision.configuration))
      .sandboxOrigin,
  );
  assert.equal(origin.hostname.length, 253);
  for (const domain of [
    [label, label, "a".repeat(23), label].join("."),
    [label, label, label, "a".repeat(61)].join("."),
  ]) {
    assert.throws(() => sandboxDriver(domain), SharedConfigurationValidationError);
  }
  assert.throws(() => sandboxDriver("a..b.test"), SharedConfigurationValidationError);
  // The chart requires a dot too; a single label could never get a usable wildcard certificate.
  for (const domain of ["localhost", "previews", "a".repeat(63)]) {
    assert.throws(() => sandboxDriver(domain), SharedConfigurationValidationError);
  }
  assert.doesNotThrow(() => sandboxDriver("previews.localhost"));
}

export function checkGatewayRoutingNameLimits() {
  const routedDriver = (gatewayName: string) =>
    createKubernetesComputeDriver(
      routedOptions({ gatewayRouting: { ...gatewayRouting, gatewayName } }),
    );
  // The name labels Envoy's proxy Pods, which the NetworkPolicies select on.
  const longest = `${"a".repeat(31)}.${"b".repeat(31)}`;
  assert.equal(longest.length, 63);
  const driver = routedDriver(longest);
  const ingress = driver["networkPolicies"](
    { namespaceId: tenant.id, agentId: "agent-routed" },
    { name: kubernetesNamespaceName(tenant.id), plane: "execution" },
  ).find(
    (policy: unknown) => asRecord(asRecord(policy)?.metadata)?.name === "allow-gateway-ingress",
  );
  const rules = asRecord(asRecord(ingress)?.spec)?.ingress;
  assert.ok(Array.isArray(rules));
  const sources = asRecord(rules[0])?.from;
  assert.ok(Array.isArray(sources));
  const selector = asRecord(asRecord(sources[0])?.podSelector);
  assert.equal(
    asRecord(selector?.matchLabels)?.["gateway.envoyproxy.io/owning-gateway-name"],
    longest,
  );
  for (const gatewayName of ["a".repeat(64), "a".repeat(253)]) {
    assert.throws(() => routedDriver(gatewayName), SharedConfigurationValidationError);
  }
  for (const gatewayName of ["Bad_Name", "a".repeat(254)]) {
    assert.throws(() => routedDriver(gatewayName), SharedConfigurationValidationError);
  }
  // The two-cluster harness Gateway is labelled the same way.
  const twoCluster = twoClusterOptions();
  assert.throws(
    () =>
      createKubernetesComputeDriver({
        ...twoCluster,
        executionCluster: {
          ...twoCluster.executionCluster,
          harnessRouting: {
            ...twoCluster.executionCluster.harnessRouting,
            gatewayName: "a".repeat(64),
          },
        },
      }),
    SharedConfigurationValidationError,
  );
}

export function checkTrustedProxyIdentities() {
  const auth = {
    mode: "trusted-proxy",
    trustedProxy: {
      userHeader: "x-occ-identity",
      allowUsers: ["occ-workspace-files", "oidc:member-01", "oidc:maintainer-02"],
    },
    identityScopes: {
      "occ-workspace-files": ["operator.admin"],
      "oidc:member-01": ["operator.read", "operator.write"],
      "oidc:maintainer-02": ["operator.admin"],
    },
  };
  for (const configure of [options, routedOptions]) {
    const driver = createKubernetesComputeDriver(configure());
    const revision = routedRevision(driver);
    const gateway = revision.configuration.gateway;
    assert.ok(typeof gateway === "object" && gateway !== null && !Array.isArray(gateway));
    const configuration = {
      ...revision.configuration,
      gateway: { ...gateway, auth: structuredClone(auth) },
    };
    const original = structuredClone(configuration);

    // Provisioning and rendering must preserve individual identities without
    // replacing the platform's independently privileged workspace connection.
    driver.validateAgentProvisioning({
      executionMode: "dedicated",
      configuration,
    });
    const rendered = driver["kubernetesGatewayConfigurationDocument"](configuration);
    // Native HTTP APIs ignore identityScopes and give a header-less trusted-proxy request
    // OpenClaw's default operator scopes, operator.admin included (finding 2183). Admitting
    // a human therefore makes the Gateway require x-openclaw-scopes on every request.
    assert.deepEqual(asRecord(rendered.gateway)?.auth, {
      ...auth,
      trustedProxy: { ...auth.trustedProxy, requiredHeaders: ["x-openclaw-scopes"] },
    });
    assert.deepEqual(configuration, original);
    // `auth` with `fields` over it; trustedProxy fields go over its trustedProxy.
    const withAuth = ({
      trustedProxy,
      ...fields
    }: {
      trustedProxy?: OpenClawConfigurationDocument;
      identityScopes?: OpenClawConfigurationDocument;
    } = {}): OpenClawConfigurationDocument => ({
      gateway: {
        auth: { ...auth, ...fields, trustedProxy: { ...auth.trustedProxy, ...trustedProxy } },
      },
    });
    const provision = (configuration: OpenClawConfigurationDocument) => () =>
      driver.validateAgentProvisioning({ executionMode: "dedicated", configuration });
    const settingRefusal =
      (setting: string, text = "") =>
      (error: unknown) =>
        error instanceof ComputeGatewaySettingError &&
        error.setting === setting &&
        error.message.includes(text);
    // Deploy admission (409) and Configuration save (400) refuse with the same text.
    const refusedAtAdmissionAndSave = (
      configuration: OpenClawConfigurationDocument,
      message: string,
      label: string,
    ) => {
      assert.throws(
        () => driver.validateGatewaySettings(configuration),
        (error) => error instanceof ComputeGatewaySettingError && error.message === message,
        label,
      );
      assert.throws(
        () => driver.validateConfiguration(configuration),
        (error) => error instanceof ConfigurationHarnessError && error.message === message,
        label,
      );
    };
    // Machine-only grants keep the identityScopes checks from refusing first.
    const machineGrant = { "occ-workspace-files": ["operator.admin"] };
    const renderedRequiredHeaders = (
      trustedProxy: OpenClawConfigurationDocument,
      identityScopes: OpenClawConfigurationDocument = auth.identityScopes,
    ) => {
      const rendered = driver["kubernetesGatewayConfigurationDocument"](
        withAuth({ trustedProxy, identityScopes }),
      );
      const renderedProxy = asRecord(asRecord(asRecord(rendered.gateway)?.auth)?.trustedProxy);
      assert.ok(renderedProxy);
      return renderedProxy.requiredHeaders;
    };
    // Operator-supplied required headers are kept, the Gateway matches names case-insensitively,
    // and routed access requires a scope ceiling even with a machine-only allowlist.
    assert.deepEqual(renderedRequiredHeaders({ requiredHeaders: ["x-real-ip"] }), [
      "x-real-ip",
      "x-openclaw-scopes",
    ]);
    assert.deepEqual(
      renderedRequiredHeaders({ requiredHeaders: ["X-OpenClaw-Scopes", "x-real-ip"] }),
      ["X-OpenClaw-Scopes", "x-real-ip"],
    );
    assert.deepEqual(renderedRequiredHeaders({ requiredHeaders: [] }), ["x-openclaw-scopes"]);
    // One admitted human is enough to require the header (finding 3007).
    assert.deepEqual(
      renderedRequiredHeaders(
        { allowUsers: ["occ-workspace-files", "oidc:member-01"] },
        { ...machineGrant, "oidc:member-01": ["operator.read"] },
      ),
      ["x-openclaw-scopes"],
    );
    assert.deepEqual(
      renderedRequiredHeaders({ allowUsers: ["occ-workspace-files"] }, machineGrant),
      ["x-openclaw-scopes"],
    );
    assert.deepEqual(
      renderedRequiredHeaders(
        { allowUsers: ["occ-workspace-files"], requiredHeaders: ["x-real-ip"] },
        machineGrant,
      ),
      ["x-real-ip", "x-openclaw-scopes"],
    );
    // Header names the Gateway could never match would refuse every request; non-arrays
    // fail its schema at startup. Both are refused before rollout.
    for (const requiredHeaders of [
      "x-openclaw-scopes",
      null,
      {},
      [""],
      [" x-openclaw-scopes"],
      ["x-openclaw-scopes "],
      ["x-real-ip", 42],
    ]) {
      assert.throws(
        provision(withAuth({ trustedProxy: { requiredHeaders } })),
        settingRefusal("gateway.auth.trustedProxy.requiredHeaders"),
        JSON.stringify(requiredHeaders),
      );
    }
    // The operator HTTPRoute strips these headers, so requiring one on a routed Agent
    // would refuse OCC's own access for good; without routing the operator's proxy decides.
    for (const header of ["authorization", "Cookie", "forwarded", "x-forwarded-for"]) {
      const validate = provision(
        withAuth({ trustedProxy: { requiredHeaders: [header, "x-real-ip"] } }),
      );
      if (configure === routedOptions) {
        assert.throws(
          validate,
          settingRefusal("gateway.auth.trustedProxy.requiredHeaders", "route removes"),
        );
      } else {
        assert.doesNotThrow(validate);
      }
    }

    // Legacy auto-approval grants are unioned into every human's identity scopes upstream.
    // A human allowlist must not silently inherit the pilot's admin device grant.
    for (const adminScope of [
      "operator.admin",
      " operator.admin",
      "operator.admin ",
      "\toperator.admin\n",
    ]) {
      assert.throws(
        provision(
          withAuth({
            trustedProxy: { deviceAutoApprove: { enabled: true, scopes: [adminScope] } },
          }),
        ),
        settingRefusal("gateway.auth.trustedProxy.deviceAutoApprove.scopes"),
      );
    }
    // The Gateway's strict schema refuses these at startup, after a dedicated deployment stopped
    // its predecessor; scopes that are not a list would also skip the admin check above. Deploy
    // admission and Configuration save refuse them, with or without humans (finding 3006).
    for (const deviceAutoApprove of INVALID_DEVICE_AUTO_APPROVE) {
      for (const allowUsers of [auth.trustedProxy.allowUsers, ["occ-workspace-files"]]) {
        refusedAtAdmissionAndSave(
          withAuth({
            trustedProxy: { allowUsers, deviceAutoApprove },
            identityScopes: machineGrant,
          }),
          KUBERNETES_DEVICE_AUTO_APPROVE_REFUSAL,
          JSON.stringify({ allowUsers, deviceAutoApprove }),
        );
      }
    }
    for (const deviceAutoApprove of ACCEPTED_DEVICE_AUTO_APPROVE) {
      const configuration = withAuth({ trustedProxy: { deviceAutoApprove } });
      driver.validateGatewaySettings(configuration);
      driver.validateConfiguration(configuration);
    }
    for (const scopes of [
      "operator.read",
      null,
      {},
      ["operator.read", 42],
      ["operator.reed"],
      [" operator.read"],
      ["operator.read "],
    ]) {
      assert.throws(
        provision(
          withAuth({ identityScopes: { ...auth.identityScopes, "oidc:member-01": scopes } }),
        ),
        settingRefusal("gateway.auth.identityScopes"),
        JSON.stringify(scopes),
      );
    }
    // Removing login admission must not leave channel-linked authority behind.
    // Empty/padded keys also make a native Gateway configuration invalid or ambiguous.
    for (const identity of ["", " oidc:member-01", "oidc:member-01 ", "oidc:removed-03"]) {
      assert.throws(
        provision(
          withAuth({ identityScopes: { ...auth.identityScopes, [identity]: ["operator.admin"] } }),
        ),
        settingRefusal("gateway.auth.identityScopes"),
        JSON.stringify(identity),
      );
    }
    assert.throws(
      provision(withAuth({ trustedProxy: { allowUsers: ["occ-workspace-files"] } })),
      settingRefusal("gateway.auth.identityScopes"),
    );
    // Each native operator scope accepted by the pinned runtime remains usable.
    assert.doesNotThrow(
      provision(
        withAuth({
          identityScopes: {
            ...auth.identityScopes,
            "oidc:member-01": [
              "operator.admin",
              "operator.read",
              "operator.write",
              "operator.sessions.read",
              "operator.sessions.write",
              "operator.approvals",
              "operator.questions",
              "operator.pairing",
              "operator.talk",
              "operator.talk.secrets",
            ],
          },
        }),
      ),
    );
    // Machine-only pilot Agents retain their existing admin auto-approval contract.
    assert.doesNotThrow(
      provision(
        withAuth({
          trustedProxy: {
            allowUsers: ["occ-workspace-files"],
            deviceAutoApprove: { enabled: true, scopes: ["operator.admin"] },
          },
          identityScopes: machineGrant,
        }),
      ),
    );

    // Human grants must not change the machine identity's exact administration.
    for (const machineScopes of [
      [],
      ["operator.read", "operator.write"],
      ["operator.admin", "operator.read"],
      "operator.admin",
    ]) {
      assert.throws(
        provision(
          withAuth({
            identityScopes: { ...auth.identityScopes, "occ-workspace-files": machineScopes },
          }),
        ),
        settingRefusal("gateway.auth.identityScopes", "exactly operator.admin"),
        JSON.stringify(machineScopes),
      );
    }
    // Upstream matches allowUsers exactly, but resolves identityScopes for "@" identities
    // case-insensitively; only exact-case, non-email identities may differ by case.
    assert.doesNotThrow(() =>
      driver["kubernetesGatewayConfigurationDocument"](
        withAuth({
          trustedProxy: { allowUsers: [...auth.trustedProxy.allowUsers, "oidc:Member-01"] },
        }),
      ),
    );

    // An empty list means "allow every proxy user" upstream. Additional humans
    // must not turn explicit admission into a wildcard or remove machine access.
    // Duplicates, case variants that share a grant or spoof the machine identity, and
    // identities a proxy header cannot carry exactly are refused as well.
    for (const allowUsers of INVALID_ALLOW_USERS) {
      const configuration = withAuth({
        trustedProxy: { allowUsers },
        identityScopes: machineGrant,
      });
      const label = JSON.stringify(allowUsers);
      // Preparation renders the same refusal as a setting failure.
      assert.throws(
        () => driver["kubernetesGatewayConfigurationDocument"](configuration),
        (error) =>
          error instanceof Error &&
          "setting" in error &&
          error.setting === "gateway.auth.trustedProxy.allowUsers" &&
          error.message === KUBERNETES_ALLOW_USERS_REFUSAL,
        label,
      );
      // Admission refuses it before any revision, so a dedicated Agent's predecessor keeps
      // serving, and save refuses it where it is written (finding 3032). Neither names a
      // submitted identity.
      refusedAtAdmissionAndSave(configuration, KUBERNETES_ALLOW_USERS_REFUSAL, label);
    }
    // A custom allowlist the Gateway accepts saves and passes admission.
    driver.validateConfiguration({ gateway: { auth } });
    driver.validateGatewaySettings({ gateway: { auth } });
    assert.throws(
      () =>
        driver["kubernetesGatewayConfigurationDocument"](
          withAuth({ identityScopes: { "oidc:maintainer-02": ["operator.admin"] } }),
        ),
      /identityScopes/,
    );
  }
}

export async function checkPodFacingGatewayListeners() {
  const invalid: readonly [OpenClawConfigurationDocument, string][] = [
    [{ bind: "loopback" }, "gateway.bind"],
    [{ bind: "tailnet" }, "gateway.bind"],
    // Native's schema refuses these at startup; admission names them first.
    [{ bind: "Loopback" }, "gateway.bind"],
    [{ bind: "all" }, "gateway.bind"],
    [{ bind: 7 }, "gateway.bind"],
    [{ bind: "custom", customBindHost: "127.0.0.1" }, "gateway.customBindHost"],
    [{ bind: "custom", customBindHost: " 127.1.2.3 " }, "gateway.customBindHost"],
    // Custom needs a plain IPv4 the Pod owns at startup; a Pod IP changes on reschedule.
    [{ bind: "custom" }, "gateway.customBindHost"],
    [{ bind: "custom", customBindHost: "" }, "gateway.customBindHost"],
    [{ bind: "custom", customBindHost: "localhost" }, "gateway.customBindHost"],
    [{ bind: "custom", customBindHost: "::" }, "gateway.customBindHost"],
    [{ bind: "custom", customBindHost: "10.42.0.17" }, "gateway.customBindHost"],
    // Tailscale serve and funnel force a loopback listener whatever bind says.
    [{ tailscale: { mode: "serve" } }, "gateway.tailscale.mode"],
    [{ bind: "lan", tailscale: { mode: "funnel" } }, "gateway.tailscale.mode"],
    [{ tailscale: "serve" }, "gateway.tailscale"],
  ];
  for (const configure of [options, routedOptions]) {
    const driver = createKubernetesComputeDriver(configure());
    let settingFailure: Error | undefined;
    for (const [gateway, setting] of invalid) {
      const candidate = routedRevision(driver, { configuration: { gateway } });
      assert.throws(
        () => driver.validateGatewaySettings(candidate.configuration),
        (error) => error instanceof ComputeGatewaySettingError && error.setting === setting,
      );
      assert.throws(
        () =>
          driver.validateAgentProvisioning({
            executionMode: "dedicated",
            configuration: candidate.configuration,
          }),
        (error) => error instanceof ComputeGatewaySettingError && error.setting === setting,
      );
      // No remote read or write is necessary to reject a listener that cannot
      // accept the Service's Pod-IP traffic. This protects both worker phases.
      driver["clients"] = async () => {
        throw new Error("unexpected cluster access");
      };
      // Preparation refuses it like any other gateway setting, not as an admission conflict.
      if (settingFailure === undefined) {
        const other = routedRevision(driver, { configuration: { gateway: { auth: null } } });
        settingFailure = await driver.prepareRevision(other, authContext(other)).then(
          () => assert.fail("gateway.auth null must be refused"),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            return error;
          },
        );
        assert.match(settingFailure.message, /gateway\.auth /);
      }
      const SettingFailure = settingFailure.constructor;
      for (const operation of ["prepareRevision", "activateRevision"] as const) {
        await assert.rejects(
          driver[operation](candidate, authContext(candidate)),
          (error) =>
            error instanceof Error &&
            error.constructor === SettingFailure &&
            new RegExp(setting.replaceAll(".", "\\.")).test(error.message),
        );
      }
    }
    for (const gateway of [
      {},
      { bind: "auto" },
      { bind: "lan" },
      { bind: "custom", customBindHost: " 0.0.0.0 " },
      { bind: "lan", customBindHost: "127.0.0.1" },
      { tailscale: { mode: "off" } },
    ]) {
      assert.doesNotThrow(() => driver.validateGatewaySettings({ gateway }));
    }
  }
}

export function checkTrustedProxyProvisioningAdmission() {
  const driver = createKubernetesComputeDriver(routedOptions());
  const revision = routedRevision(driver);
  assert.deepEqual(driver.agentProvisioning.executionModes, ["dedicated"]);

  assert.doesNotThrow(() =>
    driver.validateAgentProvisioning({
      executionMode: "dedicated",
      configuration: revision.configuration,
    }),
  );
  assert.throws(
    () =>
      driver.validateAgentProvisioning({
        executionMode: "embedded",
        configuration: revision.configuration,
      }),
    { message: "Kubernetes Agent provisioning supports only dedicated execution mode." },
  );

  // Gateway settings in the caller's own Configuration are refused with a typed error that
  // names the setting and what is accepted, never the submitted value (API: 409 with this text).
  const invalid: readonly [OpenClawConfigurationDocument, string, string][] = [
    [
      { gateway: { auth: { mode: "oauth" } } },
      "gateway.auth.mode",
      "must be trusted-proxy: Kubernetes Compute supports only native trusted-proxy gateway authentication",
    ],
    [
      {
        gateway: {
          auth: {
            mode: "trusted-proxy",
            unsupportedField: true,
          },
        },
      },
      "gateway.auth.unsupportedField",
      "is not a supported native gateway authentication field",
    ],
    [
      {
        gateway: {
          auth: {
            identityScopes: { "occ-workspace-files": ["operator.read"] },
          },
        },
      },
      "gateway.auth.identityScopes",
      "must grant occ-workspace-files exactly operator.admin when set",
    ],
    [
      { gateway: { trustedProxies: ["10.99.0.0/16"] } },
      "gateway.trustedProxies",
      "must be omitted or match the Installation's network.gatewayTrustedProxyCidrs",
    ],
    // An invalid list is the same caller mistake, not an Installation fault.
    [
      { gateway: { trustedProxies: ["0.0.0.0/0"] } },
      "gateway.trustedProxies",
      "must be omitted or match the Installation's network.gatewayTrustedProxyCidrs",
    ],
    [{ gateway: { auth: { trustedProxy: [] } } }, "gateway.auth.trustedProxy", "must be an object"],
    [
      { gateway: { auth: { trustedProxy: { userHeader: "x-forwarded-user" } } } },
      "gateway.auth.trustedProxy.userHeader",
      "must be x-occ-identity when set",
    ],
    [
      { gateway: { auth: { trustedProxy: { allowLoopback: true } } } },
      "gateway.auth.trustedProxy.allowLoopback",
      "must be false when set",
    ],
    [
      { gateway: { allowRealIpFallback: false } },
      "gateway.allowRealIpFallback",
      "must be true when set: native trusted-proxy authentication requires it",
    ],
  ];
  for (const [configuration, setting, requirement] of invalid) {
    const failClosed = createKubernetesComputeDriver(routedOptions());
    let clusterTouched = false;
    failClosed["clients"] = async () => {
      clusterTouched = true;
      throw new Error("cluster touched");
    };
    assert.throws(
      () =>
        failClosed.validateAgentProvisioning({
          executionMode: "dedicated",
          configuration: { ...revision.configuration, ...configuration },
        }),
      (error) => {
        assert.ok(error instanceof ComputeGatewaySettingError, String(error));
        assert.equal(error.setting, setting);
        assert.equal(error.message, `Configuration setting ${setting} ${requirement}.`);
        return true;
      },
    );
    assert.equal(clusterTouched, false);
  }
  // The setting path can hold a submitted key: its control characters are replaced, and a
  // long one is cut so the message fits the 256-character provisioning status cap.
  const longKey = `bad\u0007${"k".repeat(300)}`;
  assert.throws(
    () =>
      createKubernetesComputeDriver(routedOptions()).validateAgentProvisioning({
        executionMode: "dedicated",
        configuration: {
          ...revision.configuration,
          gateway: { auth: { mode: "trusted-proxy", [longKey]: true } },
        },
      }),
    (error) => {
      assert.ok(error instanceof ComputeGatewaySettingError, String(error));
      assert.equal(error.setting, `gateway.auth.${longKey}`);
      assert.equal(Array.from(error.message).length, 256);
      assert.match(
        error.message,
        /^Configuration setting gateway\.auth\.bad\?k+… is not a supported native gateway authentication field\.$/,
      );
      return true;
    },
  );

  const missingRouting = createKubernetesComputeDriver(
    options({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
  );
  // An Installation that cannot route the plan is not the caller's setting to fix.
  assert.throws(
    () =>
      missingRouting.validateAgentProvisioning({
        executionMode: "dedicated",
        configuration: revision.configuration,
      }),
    (error) =>
      error instanceof Error &&
      !(error instanceof ComputeGatewaySettingError) &&
      /gateway routing and node enrollment/i.test(error.message),
  );
}

export function checkKubernetesConfigurationRequirements() {
  const base = options();
  const {
    authentication,
    resources,
    network: baseNetwork,
    servicePrincipalCredentials,
    ...other
  } = base;
  const { gatewayTrustedProxyCidrs: _trustedProxyCidrs, ...withoutTrustedProxyCidrs } = baseNetwork;
  const refusals = [
    [
      { ...other, resources, network: baseNetwork, servicePrincipalCredentials },
      "/authentication",
      "REQUIRED",
    ],
    [
      options({ authentication: { mode: "kubeconfig", kubeconfigPath, context: "" } }),
      "/authentication/context",
      "REQUIRED",
    ],
    [
      options({
        authentication: {
          mode: "kubeconfig",
          kubeconfigPath: "relative/config",
          context: contextName,
        },
      }),
      "/authentication/kubeconfigPath",
      "INVALID_FORMAT",
    ],
    [{ ...base, authentication: { mode: "ambient" } }, "/authentication/mode", "INVALID_VALUE"],
    [
      options({ images: { gateway: "", agent: "agent:local", requireImmutableDigest: false } }),
      "/images/gateway",
      "REQUIRED",
    ],
    [
      options({ images: { gateway: "gateway:local", agent: "", requireImmutableDigest: false } }),
      "/images/agent",
      "REQUIRED",
    ],
    [
      { ...other, authentication, network: baseNetwork, servicePrincipalCredentials },
      "/resources",
      "REQUIRED",
    ],
    [{ ...other, authentication, resources, servicePrincipalCredentials }, "/network", "REQUIRED"],
    [
      { ...base, network: withoutTrustedProxyCidrs },
      "/network/gatewayTrustedProxyCidrs",
      "REQUIRED",
    ],
    [
      options({ network: { ...baseNetwork, gatewayTrustedProxyCidrs: [] } }),
      "/network/gatewayTrustedProxyCidrs",
      "INVALID_FORMAT",
    ],
  ] as const;
  for (const [configuration, path, code] of refusals) {
    assertConfigurationRefusal(configuration, path, code);
  }
  for (const cidr of ["10.42.0.1/", "10.42.0.1/00", "10.42.0.1/+0", "10.42.0.1/1e1"]) {
    assertConfigurationRefusal(
      options({ network: { ...baseNetwork, gatewayTrustedProxyCidrs: [cidr] } }),
      "/network/gatewayTrustedProxyCidrs/0",
      "INVALID_FORMAT",
      /must be a valid IPv4 or IPv6 CIDR/,
    );
  }
  const unrestrictedCidrs = ["0.0.0.0/0", "::/0", "::ffff:0:0/96", "::ffff:0.0.0.0/96"];
  for (const cidr of unrestrictedCidrs) {
    assertConfigurationRefusal(
      options({ network: { ...baseNetwork, gatewayTrustedProxyCidrs: [cidr] } }),
      "/network/gatewayTrustedProxyCidrs/0",
      "INVALID_FORMAT",
      /Trusted proxy CIDRs cannot cover every address/,
    );
  }
  // The same rule applies to a broad status proxy entry following a permitted source.
  for (const cidr of unrestrictedCidrs) {
    assertConfigurationRefusal(
      options({
        network: { ...baseNetwork, pluginStatusProxySourceCidrs: ["192.0.2.20/32", cidr] },
      }),
      "/network/pluginStatusProxySourceCidrs/1",
      "INVALID_FORMAT",
      /Plugin status proxy CIDRs cannot cover every address/,
    );
  }
  assertConfigurationRefusal(
    options({ network: { ...baseNetwork, pluginStatusProxySourceCidrs: ["10.42.0.1/"] } }),
    "/network/pluginStatusProxySourceCidrs/0",
    "INVALID_FORMAT",
    /Plugin status proxy CIDR 0 must be a valid/,
  );
  assertConfigurationRefusal(
    { ...other, authentication, resources, network: baseNetwork },
    "/servicePrincipalCredentials",
    "REQUIRED",
  );

  // Narrower sources, the Pod CIDR included, start: preflight warns about them instead.
  for (const pluginStatusProxySourceCidrs of [
    ["10.42.0.1/32"],
    ["10.42.0.0/16"],
    ["::/96"],
    ["2001:db8::1/128"],
  ]) {
    assert.doesNotThrow(() =>
      createKubernetesComputeDriver(
        options({ network: { ...baseNetwork, pluginStatusProxySourceCidrs } }),
      ),
    );
  }

  for (const gatewayTrustedProxyCidrs of [
    ["::/96"],
    ["::ffff:0.0.0.0/120"],
    ["::1/128"],
    ["2001:db8::/32"],
  ]) {
    assert.doesNotThrow(() =>
      createKubernetesComputeDriver(
        options({ network: { ...baseNetwork, gatewayTrustedProxyCidrs } }),
      ),
    );
  }

  assert.doesNotThrow(() =>
    createKubernetesComputeDriver(options({ authentication: { mode: "inCluster" } })),
  );
}

// Two clusters: a dedicated Gateway lives in the control-plane Gateway namespace,
// an embedded one in the execution namespace. Activation trims only the namespace
// its own Gateway lives in.
export async function checkActivationPolicyNamespace() {
  const driver = new KubernetesComputeDriver(twoClusterOptions());
  const dedicated = routedRevision(driver);
  const embedded: AgentRevision = {
    ...dedicated,
    id: "revision-embedded-trim",
    harness: { ...dedicated.harness, id: "openclaw", mode: "embedded" },
    configuration: {
      ...dedicated.configuration,
      agents: { defaults: { model: "openai/gpt-5" } },
    },
  };
  const execution: NamespaceAddress = {
    name: kubernetesNamespaceName(tenant.id),
    plane: "execution",
  };
  const control: NamespaceAddress = {
    name: kubernetesGatewayNamespaceName(tenant.id),
    plane: "control",
  };
  const suffix = digest(dedicated.agentId);
  const names = [
    "allow-gateway-agent",
    "allow-gateway-workspace-node",
    "allow-workspace-node-gateway",
    "allow-agent-runtime",
    "allow-plugin-status-proxy",
    "allow-plugin-status-agent",
    "allow-plugin-status-gateway",
  ].map((name) => `${name}-${suffix}`);
  const fixture = (
    target: NamespaceAddress,
    objects: Map<string, NetworkPolicy>,
    deleted: string[],
  ): Pick<NetworkingApi, "readNamespacedNetworkPolicy" | "deleteNamespacedNetworkPolicy"> => ({
    async readNamespacedNetworkPolicy({ name, namespace }) {
      assert.equal(namespace, target.name);
      const value = objects.get(name);
      if (value === undefined) {
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }
      return structuredClone(value);
    },
    async deleteNamespacedNetworkPolicy({ name, namespace, body }) {
      assert.equal(namespace, target.name);
      const uid = objects.get(name)?.metadata?.uid;
      assert.ok(uid);
      assert.equal(body?.preconditions?.uid, uid);
      deleted.push(`${target.plane}/${name}`);
      objects.delete(name);
      return {};
    },
  });
  for (const [revision, trimmed] of [
    [dedicated, control],
    [embedded, execution],
  ] as const) {
    const deleted: string[] = [];
    const stored = new Map<NamespaceAddress["plane"], ReturnType<typeof fixture>>();
    for (const target of [execution, control]) {
      const objects = new Map<string, NetworkPolicy>(
        names.map((name) => {
          const policy = driver["manifest"](
            "networking.k8s.io/v1",
            "NetworkPolicy",
            name,
            { namespaceId: tenant.id, agentId: dedicated.agentId },
            target,
          );
          return [
            name,
            {
              apiVersion: policy.apiVersion,
              kind: policy.kind,
              metadata: { ...policy.metadata, uid: `${target.plane}-${name}` },
            },
          ];
        }),
      );
      stored.set(target.plane, fixture(target, objects, deleted));
    }
    const controlNetwork = stored.get("control");
    const executionNetwork = stored.get("execution");
    assert.ok(controlNetwork && executionNetwork);
    Object.assign(driver, {
      apiClients: Promise.resolve({ networking: controlNetwork }),
      executionApiClients: Promise.resolve({ networking: executionNetwork }),
    });
    const written: readonly {
      namespace: NamespaceAddress;
      resource: { metadata: { name: string } };
    }[] = driver["agentNetworkPolicies"](revision, execution);
    await driver["deleteUnwrittenAgentPolicies"](revision, execution, written);
    const kept = new Set(
      written
        .filter(({ namespace }) => namespace.plane === trimmed.plane)
        .map(({ resource }) => resource.metadata.name),
    );
    assert.ok(kept.size > 0);
    assert.deepEqual(
      deleted.sort(),
      names
        .filter((name) => !kept.has(name))
        .map((name) => `${trimmed.plane}/${name}`)
        .sort(),
      `${revision.harness.mode} trims only its Gateway namespace`,
    );
  }
}
