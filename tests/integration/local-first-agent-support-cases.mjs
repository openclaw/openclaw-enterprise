import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sanitizeRuntimeLogChunk } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { selectFirstAgentModel, verifyFirstAgentModel } from "../../scripts/first-agent-model.ts";
import {
  failNativeProvisioningDeadline,
  runtimeLogSources,
  waitForNativeProvisioning,
} from "../helpers/local-first-agent-native-diagnostics.ts";
import { registerNativeTerminalFailureCases } from "./local-first-agent-native-failure-cases.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const firstAgentScript = fileURLToPath(new URL("../../scripts/first-agent.ts", import.meta.url));
const execFileAsync = promisify(execFile);

export function registerFirstAgentSupportCases() {
  test("the first-Agent command advertises its default and preserves explicit or recorded model selections", async () => {
    const { stdout } = await execFileAsync(process.execPath, [firstAgentScript, "--help"], {
      cwd: repoRoot,
    });
    assert.match(stdout, /OPENCLAW_FIRST_AGENT_MODEL defaults to gpt-6-astra for a new Agent/);
    assert.equal(selectFirstAgentModel(undefined, undefined), "gpt-6-astra");
    assert.equal(selectFirstAgentModel("gpt-4.1", undefined), "gpt-4.1");
    assert.equal(selectFirstAgentModel(undefined, { model: "gpt-5.1" }), "gpt-5.1");
    assert.equal(selectFirstAgentModel("gpt-4.1", { model: "gpt-4.1" }), "gpt-4.1");
    assert.throws(
      () => selectFirstAgentModel("gpt-6-astra", { model: "gpt-4.1" }),
      /recorded Namespace or model differs/,
    );
    assert.throws(
      () => selectFirstAgentModel("openai/gpt-6-astra", undefined),
      /plain OpenAI model ID/,
    );
  });

  test("the first-Agent model check discovers the gateway in the tenant namespace", async () => {
    const namespaceId = "ns_first_agent_placement";
    const agentId = "agt_first_agent_placement";
    const revisionId = "rev_first_agent_placement";
    const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
    const revisionConfigMap = `gateway-${digest(agentId)}-rev-${digest(revisionId)}`;

    const calls = [];
    const kubectl = async (...args) => {
      calls.push(args);
      if (args[0] === "get" && args[1] === "namespaces") {
        return JSON.stringify({ items: [{ metadata: { name: "tenant-runtime" } }] });
      }
      if (args[0] === "get" && args[1] === "pods") {
        return JSON.stringify({
          items: [
            {
              metadata: { name: "gateway-pod" },
              spec: { volumes: [{ configMap: { name: revisionConfigMap } }] },
              status: {
                phase: "Running",
                conditions: [{ type: "Ready", status: "True" }],
              },
            },
          ],
        });
      }
      if (args[0] === "exec") {
        const input = args.at(-1)?.input ?? "";
        const nonce = /FIRST_AGENT_[0-9a-f-]+/u.exec(input)?.[0];
        assert.ok(nonce, "the gateway probe must include its verification nonce");
        return JSON.stringify({ nonce });
      }
      throw new Error(`Unexpected kubectl invocation: ${args.join(" ")}`);
    };

    await verifyFirstAgentModel(kubectl, {
      namespaceId,
      agentId,
      revisionId,
      expectProviderKey: false,
    });

    const namespaceCall = calls.find((args) => args[0] === "get" && args[1] === "namespaces");
    assert.equal(
      namespaceCall?.[namespaceCall.indexOf("-l") + 1],
      `openclaw.dev/namespace=${namespaceId}`,
    );
    const execCall = calls.find((args) => args[0] === "exec");
    assert.equal(execCall?.[execCall.indexOf("--namespace") + 1], "tenant-runtime");
  });

  registerNativeTerminalFailureCases();

  test("the missed native handoff deadline reports only Pod readiness and fixed runtime output for its exact revision", async (t) => {
    const namespaceId = `ns_${randomUUID()}`;
    const agentId = `agt_${randomUUID()}`;
    const revisionId = `rev_${randomUUID()}`;
    const provisioningPath = `/namespaces/${namespaceId}/agents/provision/work`;
    const deploymentPath = `/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}`;
    const provisioned = {
      workId: "work",
      url: provisioningPath,
      phase: "handoff",
      status: "queued",
      agentId,
      revisionId,
    };
    const deployment = {
      namespaceId,
      agentId,
      deploymentId: revisionId,
      status: "running",
      progress: { lastAttempt: { code: "REVISION_INCOMPLETE" } },
    };

    async function observe(responses, expectedPaths) {
      const calls = [];
      const request = async (method, path, body, signal) => {
        calls.push({ method, path, body, signal });
        return responses[calls.length - 1];
      };
      let observation;
      await assert.rejects(
        failNativeProvisioningDeadline({
          request,
          provisioned,
          namespaceId,
          provisioningPath,
          signal: AbortSignal.timeout(30_000),
        }),
        (error) => {
          const message = error.message;
          assert.doesNotMatch(message, /private-sentinel|ns_|agt_|rev_/);
          const [, json] = message.match(/did not become ready before the deadline: (.*)$/) ?? [];
          assert.ok(json);
          observation = JSON.parse(json);
          return true;
        },
      );
      const signal = calls[0]?.signal;
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(
        calls.map(({ path }) => path),
        expectedPaths,
      );
      for (const call of calls) {
        assert.equal(call.signal, signal, "all reads must share the original diagnostic budget");
        assert.equal(call.method, "GET");
        assert.equal(call.body, undefined);
      }
      return observation;
    }

    const gateway = { role: "gateway", phase: "Running", ready: false, name: "private-sentinel" };
    const agent = {
      role: "agent",
      phase: "Running",
      ready: true,
      events: [{ message: "private-sentinel" }],
    };
    const logPaths = runtimeLogSources.map(
      (source) => `${deploymentPath}/runtime/logs?source=${source}&tailLines=1000`,
    );
    const runtimePaths = [deploymentPath, `${deploymentPath}/runtime`];
    const readyPods = [{ ...gateway, ready: true }, agent];
    const readyRuntime = { revisionId, pods: readyPods };
    const pendingPaths = [...runtimePaths, ...logPaths];

    await t.test(
      "count known events without publishing values retained by the log API",
      async () => {
        const phase = "private-sentinel-phase";
        const event = "runtime.startup_phase";
        const raw = JSON.stringify({ event, phase, code: "SYNTHETIC_SENTINEL", ms: 987654 });
        const { records } = sanitizeRuntimeLogChunk({
          stream: { source: "agent", container: "agent" },
          lines: [{ raw, time: "2026-01-02T03:04:05Z" }],
          truncated: false,
        });
        // Prove that the marker reaches the assertion's input through the production sanitizer.
        assert.equal(records[0]?.fields?.phase, phase);
        const sandbox = ["DENIED", "ALLOWED", "SENTINEL"].map((action) => ({
          type: "line",
          kind: "sandbox",
          message: "private-sentinel",
          fields: { action, rule_type: "private-sentinel" },
        }));
        const logged = await observe(
          [
            deployment,
            readyRuntime,
            { revisionId, source: "agent", records },
            { revisionId, source: "sandbox", records: sandbox },
            { revisionId: "another-revision", source: "gateway", records },
          ],
          pendingPaths,
        );
        assert.deepEqual(logged.runtimeOutput, {
          agent: { records: 1, events: { [event]: 1 }, decisions: {} },
          sandbox: { records: 3, events: {}, decisions: { DENIED: 1, ALLOWED: 1, other: 1 } },
          gateway: "unavailable",
        });
      },
    );

    await t.test("request no log pages without exactly one ready Pod per role", async () => {
      for (const pods of [
        undefined,
        [],
        [gateway],
        [gateway, agent],
        [readyPods[0], { ...agent, role: "private-sentinel" }],
        [{ ...gateway, phase: "private-sentinel" }, agent],
        [readyPods[0], { ...agent, ready: false }],
        [readyPods[0], { ...agent, ready: { value: "private-sentinel" } }],
        [readyPods[0], readyPods[0], agent],
        [...readyPods, agent],
      ]) {
        const observed = await observe([deployment, { revisionId, pods }], runtimePaths);
        assert.equal(observed.runtimeOutput, undefined);
        if (pods?.length === 1) {
          assert.deepEqual(observed.runtimeAfterDeadline, {
            gateway: { count: "one", phase: "Running", ready: false },
            agent: { count: "zero" },
          });
        }
      }
      const observed = await observe(
        [deployment, { ...readyRuntime, revisionId: "another-revision" }],
        runtimePaths,
      );
      assert.equal(observed.runtimeAfterDeadline, "unavailable");
      assert.equal(observed.runtimeOutput, undefined);
    });

    await t.test(
      "keep workspace-node pending and exclude a log page with the wrong source",
      async () => {
        const lastAttempt = { code: "WORKSPACE_NODE_PENDING" };
        const observed = await observe(
          [
            { ...deployment, progress: { lastAttempt } },
            readyRuntime,
            { revisionId, source: "gateway", records: [] },
          ],
          pendingPaths,
        );
        const ready = { count: "one", phase: "Running", ready: true };
        assert.deepEqual(observed.runtimeAfterDeadline, { gateway: ready, agent: ready });
        assert.equal(observed.deployment.lastAttemptCode, lastAttempt.code);
        assert.deepEqual(observed.runtimeOutput, {
          agent: "unavailable",
          sandbox: "unavailable",
          gateway: "unavailable",
        });
      },
    );

    await observe([{ ...deployment, deploymentId: "another-revision" }], [deploymentPath]);
    const late = { ...provisioned, status: "succeeded" };
    const observation = await observe(
      [{ ...deployment, status: "succeeded" }, late],
      [deploymentPath, provisioningPath],
    );
    assert.equal(observation.provisioningAfterDeployment.status, "succeeded");
    // A late response for another revision of the same work cannot explain this deadline.
    const stale = await observe(
      [
        { ...deployment, status: "succeeded" },
        { ...late, revisionId: `rev_${randomUUID()}` },
      ],
      [deploymentPath, provisioningPath],
    );
    assert.equal(stale.provisioningAfterDeployment, "unavailable");

    const agentPath = `/namespaces/${namespaceId}/agents/${agentId}`;
    const activeAgent = { namespaceId, id: agentId, activeRevisionId: revisionId };
    const ready = { ...deployment, status: "succeeded" };
    const calls = [];
    const poll = (work, readAgent) =>
      waitForNativeProvisioning({
        namespaceId,
        provisioningPath,
        signal: AbortSignal.timeout(30_000),
        request: async (_method, path) => {
          calls.push(path);
          if (path === provisioningPath) {
            return work;
          }
          if (path === deploymentPath) {
            return ready;
          }
          if (path === agentPath) {
            return readAgent();
          }
          throw new Error("Unexpected First Agent request");
        },
      });
    assert.deepEqual(await poll(late, () => activeAgent), { revisionId, nativeAgent: activeAgent });
    assert.deepEqual(calls.splice(0), [provisioningPath, deploymentPath, agentPath]);
    // A completed work item cannot select an arbitrary controller route.
    await assert.rejects(
      poll({ ...late, agentId: "../private-sentinel" }, () => activeAgent),
      /invalid revision binding/,
    );
    assert.deepEqual(calls.splice(0), [provisioningPath]);
    // A late Agent response triggers diagnostic readback, even when all three records agree.
    t.mock.timers.enable({ apis: ["Date"] });
    await assert.rejects(
      poll(late, () => {
        t.mock.timers.tick(8 * 60_000);
        return activeAgent;
      }),
      /did not become ready before the deadline/,
    );
    assert.deepEqual(calls, [provisioningPath, deploymentPath, agentPath, deploymentPath]);
  });
}
