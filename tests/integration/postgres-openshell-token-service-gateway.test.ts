import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { createSourceWorkspace } from "../helpers/openshell-token-service.ts";
import { gatewaySourceWorkerFixture } from "./postgres-worker-credential-scenarios.ts";

const cases = createWorkerRevisionFixtures(import.meta.url, { lane: "openshell-token-service" });
after(cases.cleanup);

test(
  "the Worker stages the bound OpenShell Source for the admitted Gateway revision",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_REAL === "1"
        ? false
        : "requires the loopback OpenShell and PostgreSQL lane",
  },
  async (t) => {
    const fixture = await cases.setup(t, { maxAttempts: 1 });
    const {
      compute,
      controller,
      enroll,
      namespace,
      namespaceId,
      placeholder,
      runtime,
      stagedWrites,
      transport,
    } = await gatewaySourceWorkerFixture(fixture, t, { paired: "openshell" });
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
    const configuration = await controller.createConfiguration(actor, {
      namespaceId,
      kind: "agent",
      values: {
        ...createHarnessConfiguration("codex", "gpt-5"),
        cron: { webhookToken: "${GW_HOOK_TOKEN}" },
      },
      secretBindings: { GW_HOOK_TOKEN: { source: hook.ref } },
    });
    const agent = await controller.createAgent(
      actor,
      {
        namespaceId,
        name: "Gateway webhook",
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
      },
      resolveApprovedHarness,
    );
    const revision = await controller.deployAgent(
      actor,
      { namespaceId, agentId: agent.id },
      resolveApprovedHarness,
    );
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
