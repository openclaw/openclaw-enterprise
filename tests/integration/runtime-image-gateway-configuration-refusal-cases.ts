import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gatewaySystemPromptDocument } from "../../apps/controller/src/drivers/compute/kubernetes/gateway-system-prompt.ts";
import type { OpenClawConfigurationDocument } from "../../packages/contracts/src/index.ts";
import {
  encodeSyntheticEvents,
  syntheticResponsesEvents,
} from "../fixtures/synthetic-egress-provider.ts";
import { gatewayRuntimeEntrypoint } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { sanitizeRuntimeLogChunk } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { imageSmokeTimeoutMultiplier } from "../helpers/image-smoke-timeout.ts";
import {
  GATEWAY_DID_NOT_START,
  gatewayConfigurationHoldLine,
  gatewayExitedBeforeServing,
} from "../helpers/openclaw-config-validation.ts";
import { runDocker } from "../helpers/runtime-image-docker.ts";
import { waitForContainerReady } from "../helpers/runtime-image-gateway-observations.ts";
import {
  createAdmittedRuntimeImageConfiguration,
  imageTestOptions,
  gatewayStateVolume,
  runtimeImageModel,
  runGatewaySmoke,
  temporaryGatewayConfiguration,
} from "../helpers/runtime-image-startup.ts";

async function assertGatewayConfigurationHeld(containerName: string) {
  // The wrapper keeps running, so the container is not restarted into the same refusal,
  // and serves the held check on the status port Compute reads. Commands run in the
  // container read that port from the container's own environment.
  await waitForContainerReady(containerName, {
    label: "Held Gateway configuration failure",
    request:
      '() => fetch("http://127.0.0.1:" + process.env.OPENCLAW_RUNTIME_STATUS_PORT + "/openclaw/runtime/status", { signal: AbortSignal.timeout(5000) }).then((response) => response.json()).then((status) => (status.runtimeFailure === undefined ? 503 : 200))',
    timeoutMs: 120_000 * imageSmokeTimeoutMultiplier,
  });
  const { stdout } = await runDocker([
    "exec",
    containerName,
    "node",
    "-e",
    'const status = "http://127.0.0.1:" + process.env.OPENCLAW_RUNTIME_STATUS_PORT; Promise.all([fetch(status + "/openclaw/runtime/status").then((response) => response.json()), fetch(status + "/readyz").then((response) => response.status)]).then(([held, ready]) => process.stdout.write(JSON.stringify({ status: held, ready })))',
  ]);
  const observed: unknown = JSON.parse(stdout);
  const response = asRecord(observed);
  const status = asRecord(response?.status);
  const failure = asRecord(status?.runtimeFailure);
  assert.ok(failure, "expected a runtime failure on the Gateway status port");
  const { checkedAt, ...held } = failure;
  assert.ok(typeof checkedAt === "string");
  assert.ok(!Number.isNaN(Date.parse(checkedAt)));
  assert.deepEqual(held, {
    component: "gateway",
    check: "gateway-config",
    code: "UNAVAILABLE",
  });
  assert.equal(response?.ready, 503);
}

// The model endpoint exists only on loopback inside the network-isolated Gateway container.
// Return the provider's request, never the Gateway configuration or plugin state.
async function observeTurn(session: string, question: string, events: string) {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const requests = new Map<string, unknown>();
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) {
      body += chunk;
    }
    // Correlate the chat answer with the request that produced it. Background
    // requests can include the same user text in summaries or other context.
    const answer = "recorded-answer-" + requests.size;
    requests.set(answer, JSON.parse(body));
    response
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(events.replaceAll("recorded-answer", answer));
  });
  server.listen(18994, "127.0.0.1");
  await once(server, "listening");
  try {
    const result = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.OPENCLAW_GATEWAY_PASSWORD,
        "content-type": "application/json",
        "x-openclaw-session-key": session,
      },
      body: JSON.stringify({
        model: "openclaw/default",
        messages: [{ role: "user", content: question }],
        stream: false,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const answer = await result.json();
    const captured = requests.get(answer.choices?.[0]?.message?.content?.trim());
    if (!result.ok || !captured) {
      throw new Error("Gateway did not complete the observed turn (HTTP " + result.status + ").");
    }
    process.stdout.write(JSON.stringify(captured));
  } finally {
    server.close();
  }
}

async function modelInput(container: string, session: string, question: string) {
  const events = encodeSyntheticEvents(
    syntheticResponsesEvents(runtimeImageModel, "recorded-answer"),
  );
  const args = [session, question, events.toString()].map((value) => JSON.stringify(value));
  const { stdout } = await runDocker(
    [
      "exec",
      container,
      "node",
      "--input-type=module",
      "-e",
      `await (${observeTurn.toString()})(${args.join(",")});`,
    ],
    { timeout: 150_000 * imageSmokeTimeoutMultiplier },
  );
  const body = asRecord(JSON.parse(stdout));
  assert.ok(Array.isArray(body?.input) && JSON.stringify(body.input).includes(question));
  // The provider can carry the initial system prefix in either representation.
  const privileged = body.input.filter((item) => ["system", "developer"].includes(item?.role));
  return {
    instructions: JSON.stringify([body.instructions, privileged]),
    input: JSON.stringify(body.input),
  };
}

const statusEnvironment = [
  "OPENCLAW_RUNTIME_STATUS_PORT=18791",
  "OPENCLAW_RUNTIME_STATUS_CONTAINER=gateway",
  "OPENCLAW_AGENT_REVISION_ID=rev_gateway-config",
  "OPENCLAW_POD_UID=pod_gateway-config",
];

async function promptGateway(
  t: TestContext,
  addition: string,
  configuration: OpenClawConfigurationDocument,
  state?: string,
  failure?: string,
) {
  const path = await temporaryGatewayConfiguration(t, "openclaw", configuration);
  const volumes = [`${path}:/etc/openclaw/openclaw.json:ro`];
  if (addition) {
    await writeFile(path + ".txt", addition);
    volumes.push(`${path}.txt:/etc/openclaw/system-prompt.txt:ro`);
  }
  const hidePlugin = failure === "missing";
  if (failure === "untrusted") {
    const copy = fileURLToPath(
      new URL("../../deploy/runtime/managed-system-prompt/", import.meta.url),
    );
    volumes.push(`${copy}:/opt/other/oce-system-prompt:ro`);
  }
  if (state) {
    volumes.push(`${state}:/home/node`);
  }
  const { containerName } = await runGatewaySmoke(t, "openclaw", {
    configurationPath: "/etc/openclaw/openclaw.json",
    entrypoint: gatewayRuntimeEntrypoint(false, "embedded", [], Boolean(addition)),
    volumes,
    ...(state || hidePlugin
      ? {
          tmpfs: hidePlugin
            ? [
                "/home/node:size=1024m,uid=1000,gid=1000,mode=700",
                "/app/oce-plugins/oce-system-prompt:ro",
              ]
            : [],
        }
      : {}),
    withAppServer: false,
    waitUntilReady: false,
    extraEnvironment: [...statusEnvironment, "OPENAI_API_KEY=synthetic-loopback-only"],
  });
  return containerName;
}

export function registerGatewayConfigurationRefusalCases(): void {
  // An embedded Gateway's OpenClaw exits at startup on the invalid entry with status 78 and names
  // each failing setting (finding 3043; the image's openclaw/openclaw#189392 patch). A dedicated
  // Codex Gateway's tool policy step validates the composed configuration before OpenClaw starts,
  // and holds the same check, not a tool policy failure (finding 3045).
  for (const { topology, harnessId, withAppServer, event } of [
    {
      topology: "an embedded",
      harnessId: "openclaw",
      withAppServer: false,
      event: gatewayExitedBeforeServing("exit-78"),
    },
    {
      topology: "a dedicated Codex",
      harnessId: "codex",
      withAppServer: true,
      event: GATEWAY_DID_NOT_START,
    },
  ]) {
    test(
      `runtime image holds ${topology} Kubernetes Gateway whose plugin configuration fails its schema`,
      imageTestOptions,
      async (t) => {
        // A beam plugin entry without its required mirror settings.
        const admitted = createAdmittedRuntimeImageConfiguration(harnessId);
        const plugins = asRecord(admitted.plugins);
        const configuration = {
          ...admitted,
          plugins: {
            ...plugins,
            entries: {
              ...asRecord(plugins?.entries),
              beam: { enabled: true, config: { mirror: { token: "synthetic-beam-token-value" } } },
            },
          },
        };
        const configurationPath = await temporaryGatewayConfiguration(t, harnessId, configuration);
        const startedAt = Date.now();
        const { containerName } = await runGatewaySmoke(t, harnessId, {
          configurationPath: "/etc/openclaw/openclaw.json",
          entrypoint: gatewayRuntimeEntrypoint(false),
          volumes: [`${configurationPath}:/etc/openclaw/openclaw.json:ro`],
          withAppServer,
          waitUntilReady: false,
          extraEnvironment: statusEnvironment,
        });
        await assertGatewayConfigurationHeld(containerName);
        t.diagnostic(`held ${Date.now() - startedAt} ms after the container started`);
        // The log names the failing settings with OpenClaw's schema messages, never their
        // values, on one line that runtime logs keep.
        const logs = await runDocker(["logs", containerName]);
        const output = `${logs.stdout}\n${logs.stderr}`;
        if (!withAppServer) {
          // OpenClaw's own refusal, in its JSON console records, names the plugin setting instead
          // of reporting a config change.
          const openClawLines = output.split("\n").flatMap((line) => {
            try {
              const entry: unknown = JSON.parse(line);
              const message = asRecord(entry)?.message;
              return typeof message === "string" ? message.split("\n") : [];
            } catch {
              return [];
            }
          });
          assert.ok(
            openClawLines.includes(
              "  - plugins.entries.beam.config.mirror.endpoint: invalid config: must have required property 'endpoint'",
            ),
            output,
          );
        }
        const line = gatewayConfigurationHoldLine(event, [
          "plugins.entries.beam.config.mirror.endpoint: must have required property 'endpoint'",
          "plugins.entries.beam.config.mirror.catalogs: must have required property 'catalogs'",
        ]);
        assert.ok(output.split("\n").includes(line), output);
        assert.doesNotMatch(
          output,
          /synthetic-beam-token-value|required tool policy|config validity changed/,
        );
        const { records } = sanitizeRuntimeLogChunk({
          stream: { source: "gateway", pod: "gateway-0", container: "gateway" },
          truncated: false,
          lines: logs.stderr.split("\n").map((raw) => ({ time: null, raw })),
        });
        assert.ok(
          records.some((record) => record.type === "line" && record.message.includes(line)),
          JSON.stringify(records.slice(-5)),
        );
      },
    );
  }
  test(
    "runtime image refuses unavailable or untrusted Agent system prompt plugins",
    imageTestOptions,
    async (t) => {
      const addition = "private-startup-instruction";
      const id = "oce-system-prompt";
      const approved = gatewaySystemPromptDocument(
        createAdmittedRuntimeImageConfiguration("openclaw"),
        addition,
      );
      // Simulate a mismatched image or changed native configuration after admission.
      for (const failure of [
        "missing",
        "untrusted",
        "disabled",
        "allowConversationAccess",
        "allowPromptModification",
      ]) {
        const config = structuredClone(approved);
        const plugins = asRecord(config.plugins);
        assert.ok(plugins);
        const entry = asRecord(asRecord(plugins.entries)?.[id]);
        assert.ok(entry);
        if (failure === "untrusted") {
          // An otherwise valid copy of the real plugin at a different path must not be trusted.
          plugins.load = { paths: ["/opt/other/oce-system-prompt"] };
        } else if (failure === "disabled") {
          entry.enabled = false;
        } else if (failure !== "missing") {
          const hooks = asRecord(entry.hooks);
          assert.ok(hooks);
          hooks[failure] = false;
        }
        t.diagnostic(`Checking prompt plugin refusal: ${failure}`);
        const containerName = await promptGateway(t, addition, config, undefined, failure);
        await assertGatewayConfigurationHeld(containerName);
        const logs = await runDocker(["logs", containerName]);
        const output = logs.stdout + logs.stderr;
        assert.match(output, /oce-system-prompt/);
        assert.ok(!output.includes(addition), "Startup diagnostics must omit the instructions.");
        await runDocker(["rm", "-f", containerName]);
      }
    },
  );

  test(
    "runtime image delivers current Agent instructions and retires them on a resumed chat",
    imageTestOptions,
    async (t) => {
      const workspace = "/home/node/.openclaw/workspace";
      const ownerInstruction = "Summarize decisions in the RIVER-418 ledger.";
      const state = await gatewayStateVolume(t, "/home/node", {
        seed: `mkdir -p ${workspace} && echo '${ownerInstruction}' > ${workspace}/AGENTS.md`,
      });
      const configuration = createAdmittedRuntimeImageConfiguration("openclaw");
      const provider = asRecord(asRecord(asRecord(configuration.models)?.providers)?.openai);
      assert.ok(provider);
      provider.baseUrl = "http://127.0.0.1:18994/v1";
      provider.request = { allowPrivateNetwork: true };

      const session = "agent:main:prompt-history";
      const first = "Provide summaries in the COPPER-152 format.";
      const replacement = "Provide summaries in the TEAL-397 format.";
      let config = configuration;
      for (const [step, addition] of [first, replacement, ""].entries()) {
        // The same workspace and session survive a revision replacement. No user turn
        // supplies the marker, and the empty revision starts without the plugin file.
        const text = addition && "## Revision access\n" + addition;
        config = gatewaySystemPromptDocument(config, text);
        const container = await promptGateway(t, text, config, state);
        await waitForContainerReady(container, {
          label: "Gateway with the active revision's instructions",
          request:
            '() => fetch("http://127.0.0.1:18791/readyz").then((response) => response.status)',
          timeoutMs: 180_000 * imageSmokeTimeoutMultiplier,
        });
        const turn = await modelInput(container, session, "summary-request-" + step);
        if (step > 0) {
          assert.ok(
            turn.input.includes("summary-request-0") && turn.input.includes("recorded-answer"),
            "Resuming must preserve the conversation.",
          );
          // OpenClaw can retain the original system prefix and send its replacement
          // as a native prompt update. A new session must use the current prefix.
          if (turn.instructions.includes(first)) {
            assert.ok(
              turn.input.includes("System prompt update."),
              "The retained prefix needs a prompt update.",
            );
            if (addition) {
              assert.ok(turn.input.includes(addition));
            } else {
              assert.ok(
                turn.input.includes("## Revision access\\n(removed)"),
                "Disabling must withdraw the old section.",
              );
            }
          } else {
            assert.equal(turn.instructions.includes(replacement), Boolean(addition));
          }
        }
        const fresh =
          step === 0
            ? turn
            : await modelInput(container, "agent:main:fresh-" + step, "fresh-request-" + step);
        assert.ok(
          fresh.instructions.includes(ownerInstruction),
          "Keep the normal workspace instructions.",
        );
        for (const marker of [first, replacement]) {
          assert.equal(fresh.instructions.includes(marker), marker === addition);
          if (marker !== addition) {
            assert.ok(!fresh.input.includes(marker));
          }
        }
        await runDocker(["stop", "--time", "45", container]);
      }
    },
  );
}
