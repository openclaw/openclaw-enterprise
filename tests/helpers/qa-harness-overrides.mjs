import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { isIP } from "node:net";
import { DEFAULT_MODEL_BASE_URL } from "../../apps/controller/src/drivers/compute/model-provider.ts";
import {
  inferenceTemplateDestination,
  normalizeInferenceBaseUrl,
} from "../../packages/contracts/src/index.ts";
import { createHarnessConfiguration } from "./harness-configuration.ts";
import { createQaInstallation } from "./qa-installation.mjs";
import { deployQaAgentAndWait } from "./qa-agent-deployment.ts";
import { readQaHttpChatSse } from "./qa-http-chat.ts";
import { stopQaAgent } from "./qa-repository.ts";
import { grantQaSource, protectedText } from "./qa-secrets.ts";
import { assertGatewayModelTurn } from "./kubernetes-real.ts";
import { waitFor } from "./qa-wait.ts";

// Withdrawal leaves Gateway chat available. Require a completed stream with a
// turn error so a broken port forward, rejected login or timeout cannot pass.
async function checkWithdrawalTurn(f, agent, keys, stage) {
  const gateway = await f.gatewayUrl(agent);
  try {
    const nonce = `OVERRIDE_${randomUUID()}`;
    const response = await new Promise((resolve, reject) => {
      const chat = request(
        `${gateway.url}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${gateway.gatewayPassword}`,
            "content-type": "application/json",
          },
          signal: AbortSignal.timeout(180_000),
        },
        resolve,
      );
      chat.on("error", reject);
      chat.end(
        JSON.stringify({
          model: "openclaw/default",
          stream: true,
          messages: [{ role: "user", content: `Reply with exactly ${nonce}.` }],
        }),
      );
    });
    assert.equal(response.statusCode, 200);
    const stream = await readQaHttpChatSse(response);
    assert.ok(response.complete && stream.done && !stream.malformed);
    for (const value of [gateway.gatewayPassword, ...keys]) {
      assert.ok(
        ![stream.answer, ...stream.nativeErrors].some((text) => text.includes(value)),
        "Gateway chat must not expose credentials",
      );
    }
    if (stage === "before") {
      assert.ok(
        stream.hasChunk && !stream.applicationError && stream.answer.includes(nonce),
        "Expected a model reply",
      );
    } else {
      assert.ok(
        stream.applicationError &&
          stream.nativeErrors.some((message) => message.trim()) &&
          !stream.answer,
        "Expected a Gateway turn error without an answer after withdrawal",
      );
    }
  } finally {
    await gateway.close();
  }
}

/** Real installed Agent workflows. No model server, Compute or credential-delivery substitutes. */
export async function verifyQaHarnessOverrides(context, artifacts, presets) {
  const endpoints = ["A", "B"].map((suffix) => {
    const written = process.env[`OCC_TEST_QA_HARNESS_ENDPOINT_${suffix}`];
    assert.ok(written, `OCC_TEST_QA_HARNESS_ENDPOINT_${suffix} is required`);
    const baseUrl = normalizeInferenceBaseUrl(written);
    assert.equal(isIP(new URL(baseUrl).hostname), 0, "Select an authorized DNS host");
    assert.equal(new URL(baseUrl).port, "", "Native OpenClaw retains the HTTPS port 443 limit");
    return baseUrl;
  });
  assert.notEqual(endpoints[0], endpoints[1], "Two distinct authorized destinations are required");
  const keys = await Promise.all(
    ["A", "B"].map((suffix) =>
      protectedText(
        process.env[`OCC_TEST_QA_HARNESS_KEY_FILE_${suffix}`],
        `model credential ${suffix}`,
      ),
    ),
  );
  const model = process.env.OCC_TEST_QA_HARNESS_MODEL;
  assert.ok(model?.trim(), "Select a model authorized at both destinations");
  const f = await createQaInstallation(context, "kubernetes", artifacts, {
    repositoryInputs: false,
    sandboxDriver: "openshell",
  });
  const runtime = f.configuration.drivers.compute.configuration.runtime;
  const provider = (baseUrl) => ({
    protocol: "openai-responses",
    baseUrl,
    supportsStandaloneWebSearch: false,
  });
  runtime.modelProvider = provider(endpoints[0]);
  await f.saveInstallation(f.configuration);
  const root = `/namespaces/${f.namespace.id}`;
  const sources = await Promise.all(
    keys.map(async (value, index) => {
      const name = `destination-${index}`;
      const template = await f.api("POST", "/connection-templates", {
        namespaceId: f.namespace.id,
        displayName: name,
        mode: "static",
        destinations: [inferenceTemplateDestination(endpoints[index], "openai-responses")],
      });
      return f.api("POST", `${root}/credential-sources`, {
        name,
        type: "static",
        connectionTemplateId: template.id,
        secret: value,
      });
    }),
  );
  const turn = async (agent) => {
    const gateway = await f.gatewayUrl(agent);
    try {
      await assertGatewayModelTurn({
        gatewayUrl: gateway.url,
        gatewayPassword: gateway.gatewayPassword,
        nonce: `OVERRIDE_${randomUUID()}`,
        secrets: keys,
      });
    } finally {
      await gateway.close();
    }
  };
  for (const preset of presets) {
    const agents = [];
    for (const [name, sourceIndex, explicit] of [
      ["standard", 0, true],
      ["evaluation", 1, true],
      ["inherited", 0, false],
    ]) {
      const values = createHarnessConfiguration(preset.toLowerCase(), model);
      values.agents.defaults.skipBootstrap = true;
      // Keep the canonical default on both explicit OpenClaw Agents so at least one
      // destination requires its override. Only the third Agent inherits its saved URL.
      if (preset === "OpenClaw" && !explicit) {
        values.models.providers.openai.baseUrl = endpoints[sourceIndex];
      }
      const configuration = await f.api("POST", `${root}/configurations`, {
        kind: "agent",
        values,
      });
      const source = sources[sourceIndex];
      const agent = await f.api("POST", `${root}/agents`, {
        name: `qa-${f.suffix}-${preset}-${name}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        credentialSources: [{ sourceId: source.id }],
      });
      f.agents.push(agent);
      await grantQaSource(f, f.namespace.id, agent.servicePrincipalId, source.id, agent.name);
      await f.api("POST", `${root}/agents/${agent.id}/runtime-credentials`, {});
      agents.push({ agent, sourceIndex, explicit });
    }
    // Three real runtimes coexist; each uses its own source and saved destination.
    await Promise.all(
      agents.map(async ({ agent, sourceIndex, explicit }) => {
        await deployQaAgentAndWait(f, agent, {
          harnessOverrides: explicit ? { modelProvider: provider(endpoints[sourceIndex]) } : {},
        });
        assert.equal(
          agent.revision.harness.configuration.modelProvider.baseUrl,
          endpoints[sourceIndex],
        );
        await turn(agent);
      }),
    );
    // Restart both controllers with a different default, then remove it. Existing revisions
    // still serve at their saved destinations; a new omitted override must re-resolve.
    for (const next of [provider(endpoints[1]), undefined]) {
      if (next) {
        runtime.modelProvider = next;
      } else {
        delete runtime.modelProvider;
      }
      await f.saveInstallation(f.configuration);
      await Promise.all(
        agents.map(async ({ agent }) => {
          const saved = await f.api(
            "GET",
            `${root}/agents/${agent.id}/revisions/${agent.revision.id}`,
          );
          assert.deepEqual(saved.harness, agent.revision.harness);
          await turn(agent);
        }),
      );
      // Keep the inherited revision running across both restarts. Stop the first Agent so
      // its active Sandbox cannot mask a refusal of the newly selected destination.
      const probe = agents[0].agent;
      await stopQaAgent(f, probe);
      const path = `${root}/agents/${probe.id}`;
      // Codex follows the Installation. OpenClaw follows this Agent's saved Configuration.
      const defaultUrl = preset === "Codex" && next ? next.baseUrl : DEFAULT_MODEL_BASE_URL;
      let harnessOverrides = {};
      if (defaultUrl !== endpoints[0]) {
        const count = (await f.api("GET", `${path}/revisions`)).length;
        const denied = await fetch(f.apiUrl + path + "/deploy", {
          method: "POST",
          headers: { "x-api-key": f.serviceKey, "content-type": "application/json" },
          body: JSON.stringify({ development: true }),
          signal: AbortSignal.timeout(30_000),
        });
        assert.equal(denied.status, 409);
        assert.ok(
          (await denied.json()).error?.message ===
            "The selected model route is not approved by the Harness credential source's Connection Template.",
          "Expected the Source's Connection Template to refuse the new default",
        );
        assert.equal((await f.api("GET", `${path}/revisions`)).length, count);
        harnessOverrides = { modelProvider: provider(endpoints[0]) };
      }
      await deployQaAgentAndWait(f, probe, { harnessOverrides });
      assert.equal(probe.revision.harness.configuration.modelProvider.baseUrl, endpoints[0]);
      await turn(probe);
    }
    runtime.modelProvider = provider(endpoints[0]);
    await f.saveInstallation(f.configuration);
    // Withdraw one exact source binding. Other Agents must keep serving.
    const withdrawn = agents[0].agent;
    const agentPath = `${root}/agents/${withdrawn.id}`;
    const bindingPath = `${agentPath}/credential-sources/${sources[0].id}`;
    await checkWithdrawalTurn(f, withdrawn, keys, "before");
    await f.api("POST", `${bindingPath}/withdraw`);
    const withdrawal = await waitFor("Harness source withdrawal", async () => {
      const result = await f.api("GET", `${bindingPath}/withdrawal`);
      return result.state === "revoked" && !result.withdrawalInProgress ? result : undefined;
    });
    assert.equal(withdrawal.namespaceId, f.namespace.id);
    assert.equal(withdrawal.agentId, withdrawn.id);
    assert.equal(withdrawal.revisionId, withdrawn.revision.id);
    assert.equal(withdrawal.credentialSourceId, sources[0].id);
    assert.equal(withdrawal.reason, "CREDENTIALS_WITHDRAWN");
    assert.equal((await f.api("GET", agentPath)).activeRevisionId, withdrawal.revisionId);
    await checkWithdrawalTurn(f, withdrawn, keys, "after");
    await Promise.all(agents.slice(1).map(({ agent }) => turn(agent)));
    await f.record(`harness-overrides-${preset}`, {
      destinations: endpoints,
      revisions: agents.map(({ agent }) => ({
        agentId: agent.id,
        revisionId: agent.revision.id,
        harness: agent.revision.harness,
      })),
      withdrawal: {
        agentId: withdrawal.agentId,
        revisionId: withdrawal.revisionId,
        credentialSourceId: withdrawal.credentialSourceId,
        state: withdrawal.state,
      },
      evidence:
        "Real turns across controller restarts. After OCC confirmed withdrawal, the same revision returned a chat turn error. Both peers still answered.",
      limit:
        "The turn error does not identify its cause. QA did not inspect the Sandbox or collect upstream access logs.",
    });
  }
}
