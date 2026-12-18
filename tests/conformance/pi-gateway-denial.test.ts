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

  const launch = driver["harnessLaunch"]({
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
      modelIds: ["example-model"],
    },
    owner: "kubernetes",
  });
  assert.deepEqual(launch.command, ["/usr/local/bin/node", "/etc/pi-bridge/listener.mjs"]);
  const token = launch.environment.find(
    (variable: { name: string }) => variable.name === "APP_SERVER_TOKEN",
  );
  assert.equal(
    token?.valueFrom?.secretKeyRef?.name,
    `harness-secrets-${digest(revision.agentId)}-${digest(revision.id)}`,
  );
  assert.equal(token?.valueFrom?.secretKeyRef?.key, "app-server-token");
  assert.equal(
    launch.environment.find((variable: { name: string }) => variable.name === "PI_MODEL_IDS")
      ?.value,
    JSON.stringify(["example-model"]),
  );
});

test("the Pi gateway document keeps entry models and fallbacks on the Pi runtime", () => {
  const driver = createTestKubernetesComputeDriver("pi-roster", { gatewayRuntime: true });
  const revision = routedRevision(driver, {
    id: "revision-pi-roster",
    agentId: "agent-pi-roster",
    harness: { id: "pi", version: "1.0.0", mode: "dedicated" },
    configuration: {
      agents: {
        defaults: {
          model: { primary: "openai/example-model", fallbacks: ["openai/example-fallback"] },
          models: {
            "openai/example-model": { agentRuntime: { id: "pi" } },
            "openai/example-fallback": { agentRuntime: { id: "pi" } },
          },
          modelPolicy: { allow: ["openai/example-model", "openai/example-fallback"] },
        },
        entries: {
          main: {
            model: "openai/example-model",
            models: { "openai/example-model": { agentRuntime: { id: "pi" } } },
          },
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://models.example.test/v2",
            api: "openai-completions",
            apiKey: "not-rendered",
          },
        },
      },
      logging: { level: "info", consoleLevel: "info", consoleStyle: "json" },
      diagnostics: { otel: { logs: false } },
      gateway: routedGatewayConfiguration(),
    },
  });
  const snapshot = driver["gatewaySnapshot"](revision, "pi-acp", undefined, false);
  const document = JSON.parse(snapshot.data["openclaw.json"]);
  const defaults = document.agents.defaults;
  assert.deepEqual(defaults.model, {
    primary: "acp-pi/compatible/example-model",
    fallbacks: ["acp-pi/compatible/example-fallback"],
  });
  assert.deepEqual(defaults.modelPolicy.allow, [
    "acp-pi/compatible/example-model",
    "acp-pi/compatible/example-fallback",
  ]);
  assert.equal(defaults.models["acp-pi/compatible/example-model"].agentRuntime.id, "acp-pi");
  assert.equal(defaults.models["acp-pi/compatible/example-fallback"].agentRuntime.id, "acp-pi");
  assert.equal(document.agents.entries.main.model, "acp-pi/compatible/example-model");
  assert.equal(
    document.agents.entries.main.models["acp-pi/compatible/example-model"].agentRuntime.id,
    "acp-pi",
  );
  assert.equal(document.models.providers.openai.apiKey, undefined);
  const launch = driver["harnessLaunch"]({
    name: "pi-roster",
    ownership: {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
      servicePrincipalId: revision.servicePrincipalId,
    },
    image: "agent:local",
    serviceAccountName: "pi-roster",
    environment: {},
    loggingLevel: "info",
    auth: preparedAuth(driver, kubernetesNamespaceName(revision.namespaceId), false),
    program: driver["dedicatedProgram"]("pi-acp", revision, undefined),
    owner: "kubernetes",
  });
  assert.equal(
    launch.environment.find((variable: { name: string }) => variable.name === "PI_MODEL_IDS")
      ?.value,
    JSON.stringify(["example-model", "example-fallback"]),
  );
});
