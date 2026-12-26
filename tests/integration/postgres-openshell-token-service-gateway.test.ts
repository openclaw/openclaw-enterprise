import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { channelEgressOptions, installChannelFleet } from "../helpers/channel-egress.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import type { RevisionFixture } from "../helpers/postgres-worker-refused-candidate.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import {
  openShellSourceBackend,
  trackSourceWorkspace,
} from "../helpers/openshell-token-service.ts";
import { auditEvent } from "./postgres-namespace-iam-fixture.ts";
import {
  gatewaySourceWorkerFixture,
  reportGatewayReady,
} from "./postgres-worker-credential-scenarios.ts";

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
    sandbox: true,
    tokenService: "openshell",
    operatorTls,
    channelEgress: proxyChannelEgress,
  });
  const { controller, namespace, namespaceId, runtime } = scenario;
  const gateway = runtime.openShellTokenServiceBackend?.client;
  assert.ok(gateway);
  assert.equal(runtime.secretDriver, undefined);
  const ready = await controller.handleNamespaceLifecycle(fixture.actor.id, namespaceId, "ready");
  assert.equal(ready?.status, "ready");
  const workspace = await gateway.clientForNamespace(namespace).getWorkspace(namespace, t.signal);
  assert.ok(workspace?.id);
  const { retainedSources } = trackSourceWorkspace(t, gateway, namespace, workspace.id);
  // Both Drivers use this Workspace. Only the Sandbox should reconcile it.
  const participants = await fixture.observerPool.query(
    `SELECT details->>'registrationId' AS owner FROM occ.audit_events
     WHERE namespace_id=$1 AND action='openclaw.namespaces.lifecycle.ensure'
       AND details->>'actor'='participant'`,
    [namespaceId],
  );
  assert.deepEqual(participants.rows, [{ owner: runtime.sandboxDriver?.id }]);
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
    const create = clients.apps.createNamespacedDeployment!;
    let staged: unknown;
    clients.apps.createNamespacedDeployment = async (request) => {
      if (!request.body.metadata.name.startsWith("gateway-")) {
        return create(request);
      }
      await create(request);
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

// Keep the same Kubernetes placement while reloading the selected Drivers.
async function startWorker(
  t: TestContext,
  fixture: RevisionFixture,
  scenario: Awaited<ReturnType<typeof gatewaySourceWorkerFixture>>,
  worker: InstallationRuntimeDrivers,
) {
  const { compute } = scenario;
  t.after(() => worker.openShellTokenServiceBackend?.client.close());
  Reflect.set(worker.computeDriver, "apiClients", Reflect.get(compute, "apiClients"));
  if (worker.secretDriver) {
    Reflect.set(worker.secretDriver, "client", Promise.resolve(scenario.core));
  }
  await fixture.start(worker.computeDriver, { transformDrivers: () => worker });
  return worker.openShellTokenServiceBackend?.client;
}

test(
  "the Sandbox removes its Workspace after the Installation drops the Credential Proxy",
  options,
  async (t) => {
    const fixture = await cases.setup(t, { maxAttempts: 1 });
    const scenario = await gatewaySourceWorkerFixture(fixture, t, {
      sandbox: true,
      tokenService: "openshell",
    });
    const { controller, core, namespace, namespaceId, runtime } = scenario;
    const gateway = runtime.openShellTokenServiceBackend?.client;
    assert.ok(gateway && runtime.credentialDeliveryRegistration);
    const actor = fixture.actor.id;
    const ready = await controller.handleNamespaceLifecycle(actor, namespaceId, "ready");
    assert.equal(ready?.status, "ready");
    const client = gateway.clientForNamespace(namespace);
    const workspace = await client.getWorkspace(namespace, t.signal);
    assert.ok(workspace?.id);
    trackSourceWorkspace(t, gateway, namespace, workspace.id);

    // No revisions depend on the Proxy. The Sandbox still owns the empty Workspace.
    await controller.deleteNamespace(actor, namespaceId);
    const installation = structuredClone(scenario.installation);
    Reflect.deleteProperty(installation.drivers, "credential_proxy");
    const worker = await loadInstallationFile(t, installation);
    assert.ok(worker);
    assert.equal(worker.credentialDeliveryRegistration, undefined);
    await startWorker(t, fixture, scenario, worker);
    await fixture.work(
      { id: namespaceId, idempotencyKey: `namespace:${namespaceId}:reconcile:deleted` },
      "succeeded",
    );
    assert.equal(await client.getWorkspace(namespace, t.signal), undefined);
    assert.equal(core.namespaces.has(namespace), false);
  },
);

async function prepareEmbedded(t: TestContext, operatorTls: boolean) {
  const fixture = await cases.setup(t, { maxAttempts: 1 });
  const scenario = await gatewaySourceWorkerFixture(fixture, t, {
    tokenService: "openshell",
    operatorTls,
  });
  const { controller, runtime, namespaceId, namespace, enroll } = scenario;
  const gateway = runtime.openShellTokenServiceBackend?.client;
  assert.ok(gateway);
  assert.equal(runtime.secretDriver, undefined);
  // Only the Worker mounts operator credentials. Reload its Installation on each start.
  const start = async (installation: object = scenario.installation, emptyStoreId?: string) => {
    const worker = await loadInstallationFile(t, installation);
    assert.ok(worker);
    if (emptyStoreId) {
      // The lane supplies one Gateway. Only this Worker sees the Workspace replies
      // of a fresh store behind the same endpoint. The original stays reachable.
      const client = worker.openShellTokenServiceBackend?.client.clientForNamespace(namespace);
      assert.ok(client);
      t.mock.method(client, "getWorkspace", async (name: string) =>
        name === "default"
          ? { name, id: emptyStoreId, labels: {}, phase: "WORKSPACE_PHASE_ACTIVE" }
          : undefined,
      );
    }
    return startWorker(t, fixture, scenario, worker);
  };
  await start();
  await fixture.work(
    { id: namespaceId, idempotencyKey: `namespace:${namespaceId}:reconcile:ready` },
    "succeeded",
  );
  const workspace = await gateway.clientForNamespace(namespace).getWorkspace(namespace, t.signal);
  assert.ok(workspace?.id);
  const { retainedSources } = trackSourceWorkspace(t, gateway, namespace, workspace.id);
  const actor = fixture.actor.id;
  const { capabilities } = await controller.getInstallation(actor);
  assert.deepEqual(capabilities?.openclaw?.executionModes, ["embedded"]);
  assert.equal(capabilities?.openclaw?.embeddedModelSources, operatorTls ? true : undefined);
  // Dedicated Codex also needs Worker access when no Sandbox handles the model.
  assert.equal(capabilities?.dedicatedModelDelivery, operatorTls ? "direct" : undefined);
  const value = randomUUID();
  const source = await enroll(value);
  retainedSources.push(source.id);
  const configuration = await controller.createConfiguration(actor, {
    namespaceId,
    kind: "agent",
    values: createHarnessConfiguration("openclaw", "gpt-4.1"),
  });
  const agent = await controller.createAgent(
    actor,
    {
      namespaceId,
      name: "Embedded OpenClaw",
      configurationId: configuration.id,
      executionMode: "embedded",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    },
    resolveApprovedHarness,
  );
  const deploy = (principal = actor) =>
    controller.deployAgent(
      principal,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
  return {
    ...scenario,
    fixture,
    gateway,
    start,
    agent,
    deploy,
    source,
    value,
    configuration,
    workspaceId: workspace.id,
  };
}

async function verifyWorkspaceRecovery(
  t: TestContext,
  scenario: Awaited<ReturnType<typeof prepareEmbedded>>,
) {
  const {
    fixture,
    controller,
    gateway,
    installation,
    core,
    workspaceId,
    start,
    namespace,
    namespaceId,
  } = scenario;
  const actor = fixture.actor.id;
  const teardown = {
    id: namespaceId,
    idempotencyKey: `namespace:${namespaceId}:reconcile:deleted`,
  };
  const workspace = () => gateway.clientForNamespace(namespace).getWorkspace(namespace, t.signal);
  const expectBlocked = async () => {
    await controller.deleteNamespace(actor, namespaceId);
    await fixture.work(teardown, "failed_permanent");
    assert.equal((await controller.getNamespace(actor, namespaceId)).status, "deleting");
    assert.equal((await workspace())?.id, workspaceId);
    assert.ok(core.namespaces.has(namespace));
  };

  // Even an empty Workspace needs its original owner. Restart without that Backend.
  await fixture.stop();
  const missing = structuredClone(installation);
  Reflect.deleteProperty(missing, "backend");
  Reflect.deleteProperty(missing.drivers, "token_service");
  // An Installation without OpenShell custody still requires a Secret Driver.
  missing.drivers.secret = createInstallationDriverConfiguration().drivers.secret;
  await start(missing);
  await expectBlocked();

  // Retrying the pending deletion against an empty replacement cannot prove absence.
  await fixture.stop();
  const replacement = randomUUID();
  await start(installation, replacement);
  await expectBlocked();
  const selected = await fixture.observerPool.query(
    "SELECT store_identity FROM occ.token_service_instances WHERE installation_id=$1",
    [fixture.installation.id],
  );
  assert.ok(selected.rows[0]?.store_identity.endsWith(replacement));
  const failure = await fixture.observerPool.query(
    `SELECT details->>'reason' AS reason FROM occ.audit_events
       WHERE namespace_id=$1 AND action='openclaw.namespaces.lifecycle.delete' AND outcome='failure'`,
    [namespaceId],
  );
  assert.equal(failure.rowCount, 2);
  for (const { reason } of failure.rows) {
    assert.match(reason, /Retry Namespace cleanup with the recorded Driver/);
  }

  // Lose the original Gateway's reply after it actually deletes the Workspace.
  // A retry can now trust absence in that same store and release Compute.
  await fixture.stop();
  const restored = await start();
  assert.ok(restored);
  const client = restored.clientForNamespace(namespace);
  const remove = client.deleteWorkspace.bind(client);
  t.mock.method(client, "deleteWorkspace", async (name: string, signal: AbortSignal) => {
    await remove(name, signal);
    throw new Error("Lost Workspace deletion reply");
  });
  await controller.deleteNamespace(actor, namespaceId);
  await fixture.work(teardown, "failed_permanent");
  assert.equal(await workspace(), undefined);
  assert.ok(core.namespaces.has(namespace));

  await fixture.stop();
  await start();
  await controller.deleteNamespace(actor, namespaceId);
  await fixture.work(teardown, "succeeded");
  assert.equal(core.namespaces.has(namespace), false);
  assert.equal(await workspace(), undefined);
}

test(
  "the Worker delivers an Embedded model key from standalone OpenShell custody across restart and retires the Workspace",
  options,
  async (t) => {
    const scenario = await prepareEmbedded(t, true);
    const {
      fixture,
      controller,
      gateway,
      agent,
      deploy,
      source,
      namespace,
      namespaceId,
      transport,
    } = scenario;
    const actor = fixture.actor.id;
    const provider = () =>
      gateway
        .clientForNamespace(namespace)
        .getProvider(namespace, openShellProviderName(source.id), t.signal);
    const original = await provider();
    assert.ok(original?.id);
    // The API can admit this deployment even though only the Worker may export the key.
    await assert.rejects(
      controller.selectedDriver("token_service").resolveCredential(
        {
          sourceRef: source.ref,
          tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
        },
        t.signal,
      ),
      /operator key is not mounted/,
    );
    const denied = randomUUID();
    await fixture.copyActorGrants(denied, { withoutActions: ["operate"] });
    await assert.rejects(deploy(denied), {
      name: "AuthorizationDeniedError",
      authorization: { action: "operate", resource: source.ref },
    });
    await reportGatewayReady(scenario.compute, transport);
    const activate = async () => {
      const { id } = await deploy();
      scenario.placeholder.id = id;
      await fixture.work({ id, idempotencyKey: `agent_revision:${id}:reconcile` }, "succeeded");
      return scenario.stagedWrites.at(-1)!;
    };
    const staged = (name: string, key: string) =>
      isDeepStrictEqual(transport.read("Secret", name, namespace).data, {
        OPENAI_API_KEY: Buffer.from(key).toString("base64"),
      });
    const first = await activate();
    assert.ok(staged(first, scenario.value));
    await fixture.stop();

    // A Worker restart must recover the same Provider and leave the running revision pinned.
    const replacement = randomUUID();
    const update = () =>
      auditEvent(
        fixture.installation.id,
        namespaceId,
        actor,
        "openclaw.credential_sources.update",
        source.ref,
      );
    await controller.updateManagedCredentialSource(
      actor,
      { namespaceId, credentialSourceId: source.id },
      { secret: replacement },
      (_ref, phase) => ({ ...update(), ...(phase && { details: { phase } }) }),
      (reasonCode) => ({ ...update(), outcome: "failure", reasonCode }),
    );
    await scenario.start();
    assert.ok(staged(first, scenario.value));
    const second = await activate();
    assert.ok(staged(second, replacement));
    assert.equal(transport.objects.has(transport.key("Secret", first, namespace)), false);

    // Removing the Agent retires its startup copy. The original belongs to the Source.
    await controller.deleteAgent(actor, namespaceId, agent.id);
    await waitUntil("Agent deletion", async () =>
      fixture.state.read(
        async (view) => (await view.agents.findAgent(namespaceId, agent.id)) === undefined,
      ),
    );
    assert.equal(transport.objects.has(transport.key("Secret", second, namespace)), false);
    assert.equal((await provider())?.id, original.id);
    await controller.deleteConfiguration(actor, namespaceId, scenario.configuration.id);
    await controller.deleteCredentialSource(actor, namespaceId, source.id, (_removed, phase) => ({
      ...auditEvent(
        fixture.installation.id,
        namespaceId,
        actor,
        "openclaw.credential_sources.delete",
        source.ref,
      ),
      ...(phase && { details: { phase } }),
    }));
    assert.equal(await provider(), undefined);
    await verifyWorkspaceRecovery(t, scenario);
  },
);

test(
  "the Worker stops an admitted Embedded deployment when OpenShell denies credential export",
  options,
  async (t) => {
    const scenario = await prepareEmbedded(t, true);
    const { fixture, start, namespace, core, transport } = scenario;
    await fixture.stop();
    // A management certificate in the operator slot can inspect the Provider,
    // but OpenShell denies the Worker permission to read its credential.
    const backend = openShellSourceBackend(undefined, true);
    const { certificatePath, privateKeyPath } = backend.configuration.auth;
    backend.configuration.operatorTls = { certificatePath, privateKeyPath };
    // Even a configured Secret Driver must not become a fallback for denied export.
    const worker = await start({
      ...scenario.installation,
      backend: [backend],
      drivers: {
        ...scenario.installation.drivers,
        secret: createInstallationDriverConfiguration().drivers.secret,
      },
    });
    assert.ok(worker);
    const operator = worker.credentialClientForNamespace(namespace);
    assert.ok(operator instanceof GrpcOpenShellGatewayClient);
    const exported = t.mock.method(operator, "getProviderCredential");
    const management = t.mock.method(worker.clientForNamespace(namespace), "getProviderCredential");
    const reveal = t.mock.method(operator, "revealSecret");
    await reportGatewayReady(scenario.compute, transport);
    const reads = core.reads;
    const { id } = await scenario.deploy();
    scenario.placeholder.id = id;
    await fixture.work(
      { id, idempotencyKey: `agent_revision:${id}:reconcile` },
      "failed_permanent",
    );
    assert.equal(exported.mock.callCount(), 1);
    const attempt = exported.mock.calls[0]!;
    await assert.rejects(attempt.result!, { grpcStatus: 7 });
    assert.equal(management.mock.callCount(), 0);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(core.reads, reads);
    assert.deepEqual(scenario.stagedWrites, []);
    assert.deepEqual(transport.templates, []);

    // Restoring operator access can still retrieve the original Source.
    await fixture.stop();
    const restored = await start();
    assert.ok(restored);
    const [, name, key] = attempt.arguments;
    const credential = await restored
      .credentialClientForNamespace(namespace)
      .getProviderCredential(namespace, name, key, t.signal);
    assert.ok(credential.value === scenario.value);
  },
);

test(
  "standalone OpenShell custody requires operator access for Embedded delivery and cannot admit Dedicated OpenClaw",
  options,
  async (t) => {
    const { fixture, controller, namespaceId, agent, deploy } = await prepareEmbedded(t, false);
    const actor = fixture.actor.id;

    // Management access suffices to enroll the Source, but the Worker cannot read its value.
    await assert.rejects(deploy(), {
      name: "ResourceStateConflictError",
      message: /operator certificate/,
    });

    // Changing the execution mode cannot turn the credential store into a Sandbox.
    await controller.updateAgent(
      actor,
      {
        namespaceId,
        agentId: agent.id,
        configurationId: agent.configurationId,
        executionMode: "dedicated",
      },
      resolveApprovedHarness,
    );
    await assert.rejects(deploy(), { name: "DedicatedOpenClawSandboxError" });
    assert.deepEqual(
      await fixture.state.read((view) =>
        view.revisions.listRevisionMetadata(namespaceId, agent.id),
      ),
      [],
    );
  },
);

test(
  "OpenShell TokenService refuses to adopt or delete a foreign Workspace",
  options,
  async (t) => {
    const fixture = await cases.setup(t);
    const { controller, core, namespace, namespaceId, runtime } = await gatewaySourceWorkerFixture(
      fixture,
      t,
      { tokenService: "openshell" },
    );
    const gateway = runtime.openShellTokenServiceBackend?.client;
    assert.ok(gateway);
    const client = gateway.clientForNamespace(namespace);
    // A matching Kubernetes placement cannot confer ownership of another Namespace's Workspace.
    const foreign = await client.createWorkspace(
      namespace,
      {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace-id": `ns_${randomUUID()}`,
      },
      t.signal,
    );
    assert.ok(foreign.id);
    t.after(async () => {
      try {
        const signal = AbortSignal.timeout(15_000);
        if ((await client.getWorkspace(namespace, signal))?.id === foreign.id) {
          await client.deleteWorkspace(namespace, signal);
        }
      } finally {
        gateway.close();
      }
    });

    const actor = fixture.actor.id;
    const created = await controller.handleNamespaceLifecycle(actor, namespaceId, "ready");
    assert.equal(created?.status, "failed");
    await controller.deleteNamespace(actor, namespaceId);
    const blocked = await controller.handleNamespaceLifecycle(actor, namespaceId, "deleted");
    assert.equal(blocked?.status, "deleting");
    assert.equal((await client.getWorkspace(namespace, t.signal))?.id, foreign.id);
    assert.ok(core.namespaces.has(namespace), "Keep Compute placement until cleanup succeeds");

    // Once the collision is gone, a retry can confirm absence and finish Compute teardown.
    await client.deleteWorkspace(namespace, t.signal);
    await controller.handleNamespaceLifecycle(actor, namespaceId, "deleted");
    assert.equal(core.namespaces.has(namespace), false);
  },
);
