import assert from "node:assert/strict";
import test from "node:test";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { selectorMatches } from "../helpers/kubernetes-rendered-resources.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import {
  digest,
  preparedAuth,
  routedGatewayConfiguration,
  routedRevision,
} from "../helpers/kubernetes-routed-scenarios.mjs";

const listenerPorts = [18790, 18791];

test("Kubernetes admits only this Agent's gateway to the dedicated Pi listener", () => {
  const driver = createTestKubernetesComputeDriver("pi-denial", { gatewayRuntime: true });
  const revision = routedRevision(driver, {
    id: "revision-pi-denial",
    agentId: "agent-pi-denial",
    harness: { id: "pi", version: "1.0.0", mode: "dedicated" },
    configuration: {
      agents: { defaults: { model: "openai/example-model" } },
      models: {
        providers: {
          openai: {
            baseUrl: "https://models.example.test/v2",
            api: "openai-completions",
          },
        },
      },
      logging: { level: "info", consoleLevel: "info", consoleStyle: "json" },
      diagnostics: { otel: { logs: false } },
      gateway: routedGatewayConfiguration(),
    },
  });
  const namespace = {
    name: kubernetesNamespaceName(revision.namespaceId),
    plane: "execution" as const,
  };
  const policies = driver["agentNetworkPolicies"](revision, namespace);
  const runtime = policies.find(
    (policy: { resource: { metadata: { name?: string } } }) =>
      policy.resource.metadata.name === `allow-agent-runtime-${digest(revision.agentId)}`,
  );
  assert.ok(runtime, "the Pi workload has an ingress policy");
  const ingress = runtime.resource.spec.ingress;
  assert.equal(ingress.length, 1);
  assert.equal(ingress[0].from.length, 1);
  assert.deepEqual(
    ingress[0].ports.map((port: { port: number }) => port.port),
    listenerPorts,
  );
  const gatewayPeer = ingress[0].from[0].podSelector;
  const gatewayLabels = { ...gatewayPeer.matchLabels };
  assert.equal(gatewayLabels["openclaw.dev/agent"], revision.agentId);
  assert.equal(gatewayLabels["openclaw.dev/workload-role"], "gateway");
  assert.equal(selectorMatches(gatewayPeer, gatewayLabels), true);
  // Another Agent's gateway is not this listener's peer, so the policy does not admit it.
  assert.equal(
    selectorMatches(gatewayPeer, { ...gatewayLabels, "openclaw.dev/agent": "agent-other" }),
    false,
  );
  assert.equal(
    selectorMatches(gatewayPeer, { ...gatewayLabels, "openclaw.dev/namespace": "ns-other" }),
    false,
  );

  const egress = policies.find(
    (policy: { resource: { metadata: { name?: string } } }) =>
      policy.resource.metadata.name === `allow-gateway-agent-${digest(revision.agentId)}`,
  );
  assert.ok(egress);
  const transport = egress.resource.spec.egress.find((rule: { ports?: { port: number }[] }) =>
    rule.ports?.some((port) => port.port === 18790),
  );
  assert.ok(transport);
  const agentPeer = transport.to[0].podSelector;
  const agentLabels = { ...agentPeer.matchLabels };
  assert.equal(selectorMatches(agentPeer, agentLabels), true);
  assert.equal(
    selectorMatches(agentPeer, { ...agentLabels, "openclaw.dev/agent": "agent-other" }),
    false,
  );

  const launch = driver.harnessLaunch({
    name: "pi-denial",
    ownership: {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
      servicePrincipalId: revision.servicePrincipalId,
    },
    image: "agent:local",
    serviceAccountName: "pi-denial",
    environment: {},
    loggingLevel: "info",
    auth: preparedAuth(driver, namespace.name, false),
    program: {
      kind: "pi-acp",
      baseUrl: "https://models.example.test/v2",
      api: "openai-completions",
      modelId: "example-model",
    },
    owner: "kubernetes",
  });
  assert.deepEqual(launch.command, ["/usr/local/bin/node", "/etc/pi-bridge/listener.mjs"]);
  const token = launch.environment.find(
    (variable: { name: string }) => variable.name === "APP_SERVER_TOKEN",
  );
  assert.equal(token?.valueFrom?.secretKeyRef?.name, `transport-${digest(revision.agentId)}`);
  assert.equal(token?.valueFrom?.secretKeyRef?.key, "app-server-token");
});
