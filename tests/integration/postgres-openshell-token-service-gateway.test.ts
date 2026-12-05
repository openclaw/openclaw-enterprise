import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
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

async function prepare(t: TestContext, operatorTls: boolean) {
  const fixture = await cases.setup(t, { maxAttempts: 1 });
  const scenario = await gatewaySourceWorkerFixture(fixture, t, {
    paired: "openshell",
    operatorTls,
  });
  const { controller, enroll, namespace, namespaceId, runtime } = scenario;
  assert.ok(runtime.openShellTokenServiceBackend);
  const { retainedSources } = await createSourceWorkspace(
    t,
    runtime.openShellTokenServiceBackend.client,
    namespace,
    namespaceId,
  );
  const value = randomUUID();
  const hook = await enroll(value, null);
  retainedSources.push(hook.id);
  const model = await enroll(randomUUID(), "codex-pat");
  retainedSources.push(model.id);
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
  return { ...scenario, fixture, deploy, provision, agent, value };
}

test(
  "OpenShell Gateway bindings require operator access before deployment or provisioning",
  options,
  async (t) => {
    const { fixture, controller, runtime, deploy, provision, namespaceId, agent } = await prepare(
      t,
      false,
    );
    const denied = { name: "ResourceStateConflictError", message: /operator certificate/ };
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
