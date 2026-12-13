import type { TestContext } from "node:test";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import {
  KubernetesComputeDriver,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  CHANNEL_EGRESS_IMAGE,
  CHANNEL_EGRESS_FORWARD_CLUSTER,
  type ChannelEgressOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/channel-egress-policy.ts";

/** Configuration fixture only; this does not assert that an Envoy fleet is installed. */
export const channelEgressOptions: ChannelEgressOptions = {
  gatewayName: "channel-egress",
  gatewayNamespace: "openclaw-system",
  envoyNamespace: "envoy-gateway-system",
  serviceName: "channel-egress",
  listenerPortStart: 10001,
  listenerPortEnd: 10062,
  occListenerPort: 10000,
  inspectionPort: 19004,
  excludedCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
};

export const slackChannelDrivers = [{ provider: "slack", driver: new SlackChannelDriver() }];

export function createChannelTestCompute(
  options: KubernetesComputeDriverOptions,
): KubernetesComputeDriver {
  return new KubernetesComputeDriver(options, { channelDrivers: slackChannelDrivers });
}

/** Seed a single installed listener and its empty credential Secret in the Kubernetes transport. */
export function installChannelFleet(
  options: ChannelEgressOptions,
  {
    objects,
    clients,
  }: {
    objects: Map<string, { kind: string; metadata: { name: string; namespace?: string } }>;
    clients: { objects: { patch?: unknown } };
  },
) {
  const fleetLabels = { "openclaw.dev/channel-egress-fleet": options.gatewayName };
  const peerLabels = {
    "gateway.envoyproxy.io/owning-gateway-name": options.gatewayName,
    "gateway.envoyproxy.io/owning-gateway-namespace": options.gatewayNamespace,
    "app.kubernetes.io/name": "envoy",
  };
  const resources = [
    {
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "Gateway",
      metadata: {
        name: options.gatewayName,
        namespace: options.gatewayNamespace,
        uid: "fleet-uid",
        annotations: {
          "openclaw.dev/channel-egress-upstream-proxies": JSON.stringify(
            options.upstreamProxies ?? [],
          ),
          "openclaw.dev/channel-egress-proxy-trust": "null",
        },
        labels: fleetLabels,
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: options.serviceName,
        namespace: options.envoyNamespace,
        uid: "service-uid",
        labels: fleetLabels,
      },
      spec: {
        selector: peerLabels,
        clusterIP: "10.0.0.20",
        ports: [{ port: options.listenerPortStart, targetPort: options.listenerPortStart }],
      },
    },
    {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "envoy",
        namespace: options.envoyNamespace,
        uid: "pod-uid",
        labels: peerLabels,
      },
      spec: { containers: [{ name: "envoy", image: CHANNEL_EGRESS_IMAGE }] },
      status: { podIP: "10.0.0.21", conditions: [{ type: "Ready", status: "True" }] },
    },
  ];
  for (const resource of resources) {
    objects.set(
      `${resource.kind}:${resource.metadata.namespace}:${resource.metadata.name}`,
      resource,
    );
  }
  Object.assign(clients.objects, {
    create: clients.objects.patch,
    replace: clients.objects.patch,
    async list(_version: string, kind: string, target: string) {
      return {
        items: [...objects.values()].filter(
          (object) => object.kind === kind && object.metadata.namespace === target,
        ),
      };
    },
  });
  const port = String(options.listenerPortStart);
  const name = `channel-egress-${sha256Hex(options.gatewayName, 12)}-${port}-credential`;
  const credential = {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: {
      name,
      namespace: options.gatewayNamespace,
      uid: "credential-uid",
      resourceVersion: "1",
      labels: {
        "openclaw.dev/channel-egress-fleet": options.gatewayName,
        "openclaw.dev/channel-egress-slot": port,
      },
    },
  };
  if (options.upstreamProxies?.length) {
    objects.set(`Secret:${options.gatewayNamespace}:${name}`, credential);
  }
  return name;
}

// Report the listener that the fixture Envoy would serve after applying the patch.
export function observeChannelFleet(
  t: TestContext,
  options: ChannelEgressOptions,
  listenerSpec: () => unknown,
  isDraining = () => false,
) {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/stats") {
      const value = isDraining() ? 1 : 0;
      return Response.json({
        stats: [{ name: "listener_manager.total_filter_chains_draining", value }],
      });
    }
    const resource = url.searchParams.get("resource");
    if (resource === "dynamic_active_clusters") {
      return Response.json({
        configs: [
          {
            cluster: {
              "@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
              ...CHANNEL_EGRESS_FORWARD_CLUSTER,
            },
          },
        ],
      });
    }
    if (resource === "dynamic_listeners") {
      const patches = (listenerSpec() as { jsonPatches: { operation: { value: unknown } }[] })
        .jsonPatches;
      return Response.json({
        configs: [
          {
            name: `${options.gatewayNamespace}/${options.gatewayName}/agent-${options.listenerPortStart}`,
            active_state: {
              listener: {
                address: {
                  socket_address: { address: "0.0.0.0", port_value: options.listenerPortStart },
                },
                default_filter_chain: patches.at(-1)!.operation.value,
              },
            },
          },
        ],
      });
    }
    return Response.json({ configs: [] });
  });
}
