import { installManagedChannelEgressFixture } from "./managed-channel-egress-k3d.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installedQaGatewayRouting } from "./qa-installation.mjs";
import { waitFor } from "./qa-wait.ts";
import { protectedText, grantQaSource } from "./qa-secrets.ts";
import { slackApi } from "./slack-web-api.ts";
import {
  allMessages,
  assertSlackBotAuthor,
  verifySlackChannelAccess,
  verifySingleSlackDelivery,
} from "./slack-delivery.ts";
import { createControlledChannelProxy } from "./channel-upstream-proxy.ts";
import { parseGatewayObservation } from "./normal-agent-observation-receipts.ts";
import { sessionEvidenceScript } from "./normal-agent-gateway-evidence.ts";

/** Install managed channel egress once; a given proxy must be one of its upstream endpoints. */
export async function prepareQaChannelEgress(f, proxy) {
  assert.equal(
    f.controlPlane,
    "kubernetes",
    "live channel egress proof requires the Helm-installed Kubernetes control plane",
  );
  const configuration = f.configuration.drivers.compute.configuration;
  const installed = configuration.runtime.channelEgress;
  if (
    installed !== undefined &&
    (proxy === undefined ||
      (installed.upstreamProxies ?? []).some((endpoint) => endpoint.url === proxy.url))
  ) {
    return;
  }
  const path = join(f.stateDirectory, "helm-values.json");
  const values = JSON.parse(await readFile(path, "utf8"));
  const { channelEgress } = await installManagedChannelEgressFixture({
    ...(proxy === undefined
      ? {}
      : { upstreamProxies: [{ url: proxy.url, addresses: [`${proxy.address}/32`] }] }),
    namespace: f.state.platformNamespace,
    controllerImage: values.images.controller,
    workspaceGateway: {
      apiPodLabels: { "app.kubernetes.io/instance": "openclaw-enterprise" },
      routing: await installedQaGatewayRouting(f),
    },
    controller: { account: "openclaw-enterprise-worker", apiAccount: "openclaw-enterprise-api" },
    resource: async (kind, name, namespace) =>
      JSON.parse(await f.kubectl("get", kind, name, "--namespace", namespace, "-o", "json")),
    kubectl: (...args) => f.kubectl(...args),
    applyManifest: async (manifest) =>
      f.kubectl("apply", "-f", await f.write("channel-egress-resources.json", manifest)),
  });
  configuration.runtime.channelEgress = channelEgress;
  f.configuration.drivers.token_service = { id: "occ", configuration: {} };
  values.channelEgress = { ...channelEgress, enabled: true };
  await writeFile(path, JSON.stringify(values), { mode: 0o600 });
  await f.saveInstallation(f.configuration);
}

export async function readQaSlack() {
  const slack = {
    appToken: await protectedText(process.env.OCC_TEST_QA_SLACK_APP_TOKEN_FILE, "Slack app token"),
    botToken: await protectedText(
      process.env.OCC_TEST_QA_SLACK_BOT_TOKEN_FILE,
      "Slack gateway bot token",
    ),
    senderBotToken: await protectedText(
      process.env.OCC_TEST_QA_SLACK_SENDER_TOKEN_FILE,
      "distinct Slack sender",
    ),
    channelId: process.env.OCC_TEST_QA_SLACK_CHANNEL_ID,
  };
  assert.match(slack.channelId ?? "", /^[CG][A-Z0-9]+$/);
  return slack;
}

export async function checkQaSlackAccess(slack) {
  const gatewayIdentity = await slackApi("auth.test", slack.botToken);
  const senderIdentity = await slackApi("auth.test", slack.senderBotToken);
  assert.notEqual(gatewayIdentity.user_id, senderIdentity.user_id);
  assert.equal(gatewayIdentity.team_id, senderIdentity.team_id);
  await verifySlackChannelAccess({
    channelId: slack.channelId,
    gatewayToken: slack.botToken,
    senderToken: slack.senderBotToken,
    gatewayIdentity,
    senderIdentity,
  });
  return { gatewayIdentity, senderIdentity };
}

// Prepare the token Sources without saving the Configuration. The Console
// must select the same Sources in its own channel editor.
export async function prepareQaSlackChannel(
  f,
  agent,
  slack,
  senderIdentity,
  { finalReplyOnly = false } = {},
) {
  const base = `/namespaces/${agent.namespaceId}`;
  const configuration = await f.api("GET", `${base}/configurations/${agent.configurationId}`);
  const bindings = { ...configuration.secretBindings };
  for (const [name, value] of [
    ["SLACK_APP_TOKEN", slack.appToken],
    ["SLACK_BOT_TOKEN", slack.botToken],
  ]) {
    const source = await f.api("POST", `${base}/credential-sources`, {
      name: `${agent.name}-${name.toLowerCase()}`,
      type: "static",
      secret: value,
    });
    await grantQaSource(
      f,
      agent.namespaceId,
      agent.servicePrincipalId,
      source.id,
      `${agent.name}-${name.toLowerCase()}`,
    );
    bindings[name] = {
      source: source.ref,
      delivery: { type: "env" },
    };
  }
  const values = configuration.values;
  values.plugins.allow = [...new Set([...(values.plugins.allow ?? []), "slack"])];
  values.plugins.entries.slack = { enabled: true };
  values.channels = {
    slack: {
      enabled: true,
      mode: "socket",
      ...(finalReplyOnly ? { streaming: { mode: "off" } } : {}),
      appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      dmPolicy: "disabled",
      groupPolicy: "allowlist",
      channels: {
        [slack.channelId]: {
          requireMention: true,
          allowBots: "mentions",
          users: [senderIdentity.user_id],
          replyToMode: "all",
        },
      },
    },
  };
  return { base, configuration, bindings, values };
}

export async function bindQaSlackChannel(f, agent, slack, senderIdentity, options = {}) {
  const prepared = await prepareQaSlackChannel(f, agent, slack, senderIdentity, options);
  const { base, configuration, bindings, values } = prepared;
  await f.api("PATCH", `${base}/configurations/${configuration.id}`, {
    values,
    secretBindings: bindings,
  });
  return prepared;
}

export async function verifyQaSlack(f, agent) {
  assert.equal(agent.preset, "Codex", "embedded OpenClaw Slack is not supported");
  const slack = await readQaSlack();
  const { gatewayIdentity, senderIdentity } = await checkQaSlackAccess(slack);
  const proxy = await createControlledChannelProxy(f.resources, { cluster: f.state.cluster });
  await prepareQaChannelEgress(f, proxy);
  const { base, configuration, bindings, values } = await bindQaSlackChannel(
    f,
    agent,
    slack,
    senderIdentity,
  );
  const proxySource = await f.api("POST", `${base}/credential-sources`, {
    name: `${agent.name} Gateway proxy credential`,
    type: "static",
    secret: proxy.authorization,
  });
  await grantQaSource(
    f,
    agent.namespaceId,
    agent.servicePrincipalId,
    proxySource.id,
    `${agent.name}-gateway-proxy`,
  );
  await f.api("PATCH", `${base}/agents/${agent.id}`, {
    networkProxy: { url: proxy.url, credentialSourceId: proxySource.id },
  });
  await f.deployAndWait(agent);
  const gateway = await f.pod(agent, "gateway");
  const logs = () =>
    f.kubectl("-n", gateway.metadata.namespace, "logs", gateway.metadata.name, "-c", "gateway");
  await waitFor(
    "Slack Socket Mode authentication",
    async () =>
      /\[?slack\]?\s+socket mode connected/i.test(await logs()) &&
      proxy.observations.filter((item) => item.connected).length >= 2,
  );
  assert.equal(
    proxy.observations.every((item) => item.authenticated),
    true,
  );
  await f.record("Codex-channel-upstream-proxy", {
    agentId: agent.id,
    revisionId: agent.revision.id,
    credentialSourceId: proxySource.id,
    authorities: [...new Set(proxy.observations.map((item) => item.authority))],
    authenticatedConnections: proxy.observations.filter((item) => item.connected).length,
  });
  const nativeEvidence = async (nonce) => {
    // Locate the actual Slack-created session, then use the common decompressed
    // transcript observer to verify the same Codex prompt/assistant turn.
    const probe =
      "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/home/node/.openclaw/agents/main/agent/openclaw-agent.sqlite',{readOnly:true});console.log(JSON.stringify(d.prepare('SELECT session_key FROM session_nodes').all().map(x=>x.session_key)));d.close()";
    const keys = JSON.parse((await f.execRole(agent, "gateway", ["node", "-e", probe])).stdout);
    const matches = [];
    for (const key of keys.filter((key) => key.includes("slack"))) {
      const proof = parseGatewayObservation(
        (
          await f.execRole(agent, "gateway", [
            "node",
            "-e",
            sessionEvidenceScript,
            key,
            nonce,
            "",
            nonce,
            JSON.stringify({ toolNames: [] }),
          ])
        ).stdout,
      );
      if (
        proof.userMarkerSeen &&
        proof.terminalAssistantMarkerSeen &&
        proof.codexTurns?.some((t) => t.promptSeen && t.terminalAssistantSeen)
      ) {
        const turns = proof.codexTurns.filter(
          (turn) => turn.promptSeen && turn.terminalAssistantSeen,
        );
        assert.equal(
          turns.length,
          1,
          "one ingress must correlate with one completed native Codex turn",
        );
        matches.push({
          sessionKey: key,
          sessionId: proof.sessionId,
          nativeTurnPrefix: turns[0].turnPrefix,
        });
      }
    }
    assert.equal(
      matches.length,
      1,
      "one exact native Codex session must contain the ingress and terminal answer",
    );
    assert.equal((await f.pod(agent, "gateway")).metadata.uid, gateway.metadata.uid);
    return {
      ...matches[0],
      agentId: agent.id,
      revisionId: agent.revision.id,
      podUid: gateway.metadata.uid,
    };
  };
  try {
    const evidence = await verifySingleSlackDelivery({
      slack,
      gatewayIdentity,
      senderIdentity,
      nativeEvidence,
    });
    await f.record("Codex-slack", evidence);
    await verifyNativeSlackRoot(f, agent, slack, gatewayIdentity);
  } finally {
    // Stop this Socket Mode consumer before the next installation can connect.
    values.channels.slack.enabled = false;
    await f.api("PATCH", `${base}/agents/${agent.id}`, { networkProxy: null });
    await f.api("PATCH", `${base}/configurations/${configuration.id}`, {
      values,
      secretBindings: bindings,
    });
    await f.deployAndWait(agent);
  }
}

async function verifyNativeSlackRoot(f, agent, slack, identity) {
  const marker = `QA_SLACK_ROOT_${randomUUID()}`;
  const sessionKey = `agent:main:qa-slack-root-${randomUUID()}`;
  const oldest = String(Date.now() / 1000);
  // This is a separate outbound-tool task, not another Slack ingress or retry.
  // Exactly one external initial message was submitted by the ingress proof.
  await agent.native.normalGatewayTurn({
    agent,
    sessionKey,
    prompt: `Use the native Slack message tool with accountId default to send exactly ONE new top-level message to channel ${slack.channelId}. Its complete text must be ${marker}. Do not send progress messages or a thread reply. Do not use shell commands, direct HTTP, another credential, or another channel. Do not retry a failed or uncertain send. After the tool completes, include ${marker} in your final answer.`,
    expectedPatterns: [marker],
    secrets: [slack.appToken, slack.botToken, slack.senderBotToken],
  });
  let reply;
  let firstSeen;
  const deadline = Date.now() + 180_000;
  while (Date.now() < (firstSeen ? firstSeen + 60_000 : deadline)) {
    const messages = await allMessages("conversations.history", slack.senderBotToken, {
      channel: slack.channelId,
      oldest,
    });
    const matching = messages.filter((message) => message.text?.includes(marker));
    assert.ok(matching.length <= 1, "native outbound root must not be duplicated");
    if (matching.length) {
      reply = matching[0];
      assertSlackBotAuthor(reply, identity);
      assert.equal(reply.text.trim(), marker);
      assert.ok(reply.thread_ts === undefined || reply.thread_ts === reply.ts);
      firstSeen ??= Date.now();
    }
    await delay(4_000);
  }
  assert.ok(reply, "native message tool must create its intended root message");
  /** @param {string[]} tools @param {string} pattern */
  const read = async (tools, pattern) =>
    parseGatewayObservation(
      (
        await f.execRole(agent, "gateway", [
          "node",
          "-e",
          sessionEvidenceScript,
          sessionKey,
          marker,
          "",
          pattern,
          JSON.stringify({ toolNames: tools }),
        ])
      ).stdout,
    );
  const discovered = await read([], reply.ts);
  assert.ok(discovered.diagnostics, "missing Gateway tool inventory");
  const names = discovered.diagnostics.observedToolNames.filter((name) =>
    /(?:^|[_.])message$/.test(name),
  );
  assert.equal(names.length, 1, "root send must use the native message tool");
  const evidence = await read(names, reply.ts);
  assert.ok(
    evidence.calls && evidence.results && evidence.codexTurns,
    "missing Gateway transcript",
  );
  assert.equal(evidence.calls.length, 1, "native root send must be attempted only once");
  const call = evidence.calls[0];
  assert.ok(call?.id, "the native message call must have an identity");
  const result = evidence.results.find((value) => value.toolCallId === call.id);
  assert.ok(
    result && !result.isError && result.matchesResult && result.seq > call.seq,
    "native successful send result must name the independently observed timestamp",
  );
  assert.ok(call.mirrorIdentity?.endsWith(":call"));
  assert.equal(result.mirrorIdentity, call.mirrorIdentity.slice(0, -5) + ":result");
  const prefix = call.mirrorIdentity.slice(0, call.mirrorIdentity.lastIndexOf(":tool:"));
  assert.ok(prefix);
  assert.ok(
    evidence.codexTurns.some(
      (turn) => turn.turnPrefix === prefix && turn.promptSeen && turn.terminalAssistantSeen,
    ),
  );
  await f.record("Codex-slack-outbound-root", {
    agentId: agent.id,
    revisionId: agent.revision.id,
    sessionKey,
    channel: slack.channelId,
    botId: identity.bot_id,
    responseTs: reply.ts,
    visibleMessages: 1,
    observationMs: 60_000,
  });
}
