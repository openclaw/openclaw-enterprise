import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { channelEgressOptions, installChannelFleet } from "../helpers/channel-egress.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { createSourceWorkspace } from "../helpers/openshell-token-service.ts";
import { gatewaySourceWorkerFixture } from "./postgres-worker-credential-scenarios.ts";

const cases = createWorkerRevisionFixtures(import.meta.url, { lane: "openshell-token-service" });
after(cases.cleanup);

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_REAL === "1"
      ? false
      : "requires the loopback OpenShell and PostgreSQL lane",
};

const proxyChannelEgress = {
  ...channelEgressOptions,
  listenerPortEnd: channelEgressOptions.listenerPortStart,
  upstreamProxies: [{ url: "https://192.168.10.20:8443", addresses: ["192.168.10.20/32"] }],
};

const proxyUrl = proxyChannelEgress.upstreamProxies[0]!.url;
const basic = () => `Basic ${Buffer.from(`fixture:${randomUUID()}`).toString("base64")}`;

async function prepare(t: TestContext, operatorTls: boolean) {
  const fixture = await cases.setup(t, { maxAttempts: 1 });
  const scenario = await gatewaySourceWorkerFixture(fixture, t, {
    paired: "openshell",
    operatorTls,
    channelEgress: proxyChannelEgress,
  });
  const { controller, namespace, namespaceId, runtime } = scenario;
  assert.ok(runtime.openShellTokenServiceBackend);
  const { retainedSources } = await createSourceWorkspace(
    t,
    runtime.openShellTokenServiceBackend.client,
    namespace,
    namespaceId,
  );
  const enroll = async (value: string, preset: "codex-pat" | null = null) => {
    const source = await scenario.enroll(value, preset);
    retainedSources.push(source.id);
    return source;
  };
  const value = randomUUID();
  const hook = await enroll(value);
  const model = await enroll(randomUUID(), "codex-pat");
  const actor = fixture.actor.id;
  const input = {
    kind: "agent" as const,
    values: {
      ...createHarnessConfiguration("codex", "gpt-5"),
      cron: { webhookToken: "${GW_HOOK_TOKEN}" },
    },
    secretBindings: { GW_HOOK_TOKEN: { source: hook.ref } },
  };
  const configuration = await controller.createConfiguration(actor, { namespaceId, ...input });
  const harnessAuth = { method: "credential_source" as const, sourceId: model.id };
  const agent = await controller.createAgent(
    actor,
    {
      namespaceId,
      name: "Gateway webhook",
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth,
      credentialSources: [{ sourceId: model.id }],
    },
    resolveApprovedHarness,
  );
  const deploy = () =>
    controller.deployAgent(actor, { namespaceId, agentId: agent.id }, resolveApprovedHarness);
  const provision = () =>
    controller.provisionAgent(actor, {
      requestId: `req_${randomUUID()}`,
      namespaceId,
      name: "Provision Gateway",
      configuration: input,
      executionMode: "dedicated",
      harnessAuth,
    });
  return { ...scenario, fixture, deploy, provision, agent, value, enroll };
}

test(
  "OpenShell Gateway bindings require operator access before deployment or provisioning",
  options,
  async (t) => {
    const { fixture, controller, runtime, deploy, provision, namespaceId, agent, enroll } =
      await prepare(t, false);
    // Native Proxy delivery remains available without permission to copy a Provider value.
    const capabilities = await controller.getNamespaceAgentCapabilities(
      fixture.actor.id,
      namespaceId,
    );
    assert.equal(capabilities.dedicatedModelDelivery, "proxy");
    const denied = { name: "ResourceStateConflictError", message: /operator certificate/ };
    const proxy = await enroll(basic());
    await assert.rejects(
      controller.updateAgent(
        fixture.actor.id,
        {
          namespaceId,
          agentId: agent.id,
          networkProxy: { url: proxyUrl, credentialSourceId: proxy.id },
        },
        resolveApprovedHarness,
      ),
      denied,
    );
    await assert.rejects(deploy(), denied);
    // Guided provisioning requires exact writes. Use the Installation's Kubernetes Driver.
    const { configurationDriver } = runtime;
    controller.registerDriver(configurationDriver);
    controller.selectDriver("configuration", configurationDriver.id);
    await assert.rejects(provision(), denied);
    const queued = await fixture.observerPool.query(
      "SELECT work_id FROM occ.agent_provisioning_work WHERE namespace_id = $1",
      [namespaceId],
    );
    assert.deepEqual(queued.rows, []);
    const revisions = await fixture.state.read((view) =>
      view.revisions.listRevisionMetadata(namespaceId, agent.id),
    );
    assert.deepEqual(revisions, []);
  },
);

test(
  "the Worker stages the bound OpenShell Source for the admitted Gateway revision",
  options,
  async (t) => {
    const {
      fixture,
      deploy,
      compute,
      runtime,
      placeholder,
      transport,
      stagedWrites,
      namespace,
      value,
    } = await prepare(t, true);
    const revision = await deploy();
    placeholder.id = revision.id;

    // Inspect Compute's actual request at the Kubernetes boundary. Interrupt the
    // reply before native Sandbox launch and let the Worker retire the candidate.
    const clients = (await Reflect.get(compute, "apiClients")) as typeof transport.clients;
    const apply = clients.apps.patchNamespacedDeployment!;
    let staged: unknown;
    clients.apps.patchNamespacedDeployment = async (request) => {
      if (!request.body.metadata.name.startsWith("gateway-")) {
        return apply(request);
      }
      await apply(request);
      staged = transport.objects.get(transport.key("Secret", stagedWrites[0]!, namespace))?.data;
      throw new Error("Stop at the Gateway Deployment request");
    };
    await fixture.start(compute, { transformDrivers: () => runtime });
    await fixture.work(
      { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
      "failed_permanent",
    );
    assert.ok(
      isDeepStrictEqual(staged, { GW_HOOK_TOKEN: Buffer.from(value).toString("base64") }),
      "Only the bound webhook value belongs in the Gateway Secret",
    );
    const gateway = transport.templates.find(({ name }) => name.startsWith("gateway-"));
    assert.ok(gateway && !JSON.stringify(gateway.template).includes(value));
    const secretKeyRef = { name: stagedWrites[0], key: "GW_HOOK_TOKEN" };
    const binding = { name: "GW_HOOK_TOKEN", valueFrom: { secretKeyRef } };
    assert.partialDeepStrictEqual(gateway.template, { spec: { containers: [{ env: [binding] }] } });
  },
);

test(
  "a refused route clears the OpenShell proxy credential from the reserved Envoy listener",
  options,
  async (t) => {
    const {
      fixture,
      controller,
      compute,
      runtime,
      transport,
      namespaceId,
      agent,
      enroll,
      deploy,
      placeholder,
    } = await prepare(t, true);
    const actor = fixture.actor.id;
    const value = basic();
    const proxy = await enroll(value);
    const bot = await enroll(`xoxb-${randomUUID()}`);
    const app = await enroll(`xapp-${randomUUID()}`);
    controller.installChannelDrivers([
      {
        provider: "slack",
        driver: new SlackChannelDriver(async () =>
          Response.json({ ok: true, bot_id: "B0123456789", team_id: "T0123456789" }),
        ),
      },
    ]);
    const configuration = await controller.createConfiguration(actor, {
      namespaceId,
      kind: "agent",
      values: {
        ...createHarnessConfiguration("codex", "gpt-5"),
        channels: { slack: { enabled: true, appToken: "${APP}", botToken: "${BOT}" } },
      },
      secretBindings: { APP: { source: app.ref }, BOT: { source: bot.ref } },
    });

    // Leave the listener's HTTPRoute absent. Compute writes the credential before it
    // checks the route, then clears the slot without launching a Gateway.
    // Later retirement cannot inspect a live Envoy in this transport.
    t.mock.method(globalThis, "fetch", async () => Response.error());
    const writes: { state: string; data: unknown }[] = [];
    const patch = transport.clients.objects.patch!;
    transport.clients.objects.patch = async (object) => {
      const stored = await patch(object);
      if (
        object.kind === "Secret" &&
        object.metadata.name === name &&
        object.metadata.namespace === proxyChannelEgress.gatewayNamespace
      ) {
        const listener = [...transport.objects.values()].find(
          (resource) => resource.kind === "EnvoyPatchPolicy",
        );
        const annotations = listener!.metadata.annotations as Record<string, string>;
        const { state } = JSON.parse(annotations["openclaw.dev/channel-egress-binding"]!) as {
          state: string;
        };
        writes.push({ state, data: stored.data });
      }
      return stored;
    };
    const name = installChannelFleet(proxyChannelEgress, transport);
    await controller.updateAgent(
      actor,
      {
        namespaceId,
        agentId: agent.id,
        configurationId: configuration.id,
        networkProxy: { url: proxyUrl, credentialSourceId: proxy.id },
      },
      resolveApprovedHarness,
    );
    const revision = await deploy();
    placeholder.id = revision.id;
    await fixture.start(compute, { transformDrivers: () => runtime });
    await waitUntil("reserved listener credential to be cleared", () => writes.length >= 2);
    assert.ok(
      isDeepStrictEqual(writes.slice(0, 2), [
        { state: "reserved", data: { credential: Buffer.from(value).toString("base64") } },
        { state: "reserved", data: {} },
      ]),
      "The reserved listener must receive only the bound proxy value and clear it on route refusal",
    );
    assert.ok(!transport.templates.some(({ name }) => name.startsWith("gateway-")));
  },
);
