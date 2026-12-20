import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Configuration, SecretBindings } from "../../../packages/contracts/src/index.ts";
import { createResourceScope } from "../../../tests/fixtures/repository-credentials/resources.ts";
import { redactQaError } from "../../../tests/helpers/qa-secrets.ts";
import {
  bindQaSlackChannel,
  checkQaSlackAccess,
  prepareQaSlackChannel,
  readQaSlack,
} from "../../../tests/helpers/qa-slack.mjs";
import {
  allMessages,
  assertSlackBotAuthor,
  slackReplyChallenge,
  verifySingleSlackDelivery,
} from "../../../tests/helpers/slack-delivery.ts";
import { gatewaySlackEvidence } from "../../../tests/helpers/slack-native-evidence.ts";
import { slackApi } from "../../../tests/helpers/slack-web-api.ts";
import { record } from "../records.ts";
import type { Agent, Fixture } from "./first-agent-api.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";

const marker = /^OCC-SLACK-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Slack = Awaited<ReturnType<typeof readConnection>>;
interface Combined {
  readonly nonce: string;
  readonly prompt: string;
  readonly githubValue: string;
  readonly linearValue: string;
}

interface Delivery {
  readonly originalThreadTs: string;
  readonly responseTs: string;
}

async function readConnection(directory: string) {
  const inputs = join(directory, "private");
  process.env.OCC_TEST_QA_SLACK_APP_TOKEN_FILE = join(inputs, "slack-app");
  process.env.OCC_TEST_QA_SLACK_BOT_TOKEN_FILE = join(inputs, "slack-bot");
  process.env.OCC_TEST_QA_SLACK_SENDER_TOKEN_FILE = join(inputs, "slack-sender");
  const slack = await readQaSlack();
  const { appToken, botToken, senderBotToken, channelId } = slack;
  assert.ok(channelId && appToken.startsWith("xapp-"));
  assert.ok(botToken.startsWith("xoxb-") && senderBotToken.startsWith("xoxb-"));
  assert.ok(botToken !== senderBotToken, "Use two separate Slack bots.");
  const { gatewayIdentity, senderIdentity } = await checkQaSlackAccess(slack);
  for (const bot of [gatewayIdentity, senderIdentity]) {
    assert.match(bot.bot_id ?? "", /^B[A-Z0-9]+$/);
    assert.match(bot.user_id, /^[UW][A-Z0-9]+$/);
  }
  assert.notEqual(gatewayIdentity.bot_id, senderIdentity.bot_id);
  return { inputs, slack: { ...slack, channelId }, gatewayIdentity, senderIdentity };
}

export async function preflightSlack(directory: string) {
  const connection = await readConnection(directory);
  // Validate Socket Mode before setup. Discard the temporary URL without opening
  // a second connection that could receive the Agent's mention.
  await slackApi("apps.connections.open", connection.slack.appToken);
  return connection;
}

async function saveConsoleSlack(
  ui: FirstAgentConsole,
  agent: Agent,
  bindings: SecretBindings,
  channelId: string,
  senderId: string,
) {
  const { page } = ui;
  const channels = page.getByRole("tab", { name: "Channels", exact: true });
  await ui.openDraft(agent);
  await channels.click();
  await page.getByRole("button", { name: "Configure Slack", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Configure Slack", exact: true });
  await drawer.getByLabel("Enable Slack", { exact: true }).check();
  await drawer.getByLabel("Direct-message policy").selectOption("disabled");
  await drawer.getByLabel("Who can use the agent in these channels?").selectOption("selected");
  await drawer.getByLabel("Require a mention", { exact: true }).check();
  // Commit exact IDs through the visible pickers. Directory search results can
  // include unrelated people and channels.
  for (const [label, id] of [
    ["Channels", channelId],
    ["Allowed people in these channels", senderId],
  ] as const) {
    const input = drawer.getByRole("combobox", { name: label, exact: true });
    await input.fill(id);
    await input.press("Enter");
  }
  const sources = [
    ["Slack app token", bindings.SLACK_APP_TOKEN?.source.id],
    ["Slack bot token", bindings.SLACK_BOT_TOKEN?.source.id],
  ] as const;
  for (const [label, id] of sources) {
    assert.ok(id);
    await drawer.getByLabel(label, { exact: true }).selectOption(id);
  }
  await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();

  // Only the native editor exposes sender bots, per-channel reply policy and
  // streaming. Preserve the drawer's saved access rules and credential bindings.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const values = record(JSON.parse(await editor.inputValue()));
  const slack = record(record(values.channels).slack);
  const channel = record(record(slack.channels)[channelId]);
  channel.allowBots = "mentions";
  channel.replyToMode = "all";
  delete slack.replyToModeByChatType;
  slack.streaming = { mode: "off" };
  await editor.fill(JSON.stringify(values, null, 2));
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  await page.getByText("Configuration saved.", { exact: true }).waitFor();

  // Capture only the saved card's public status and count. Its sibling lists
  // Source IDs, and the drawer can display workspace and directory names.
  await ui.openDraft(agent);
  await channels.click();
  const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
  const summary = page
    .getByRole("tabpanel", { name: "Channels", exact: true })
    .locator(".channel-card-row")
    .filter({ has: edit });
  await summary.getByText("Configured (enabled)", { exact: true }).waitFor();
  await summary.getByText("Socket Mode · 1 selected channel", { exact: true }).waitFor();
  await ui.capture("slack", summary);
  await edit.click();
  const saved = page.getByRole("dialog", { name: "Edit Slack", exact: true });
  assert.ok(await saved.getByLabel("Enable Slack", { exact: true }).isChecked());
  assert.ok(await saved.getByLabel("Require a mention", { exact: true }).isChecked());
  assert.equal(await saved.getByLabel("Direct-message policy").inputValue(), "disabled");
  assert.equal(
    await saved.getByLabel("Who can use the agent in these channels?").inputValue(),
    "selected",
  );
  for (const [label, id] of sources) {
    assert.ok((await saved.getByLabel(label, { exact: true }).inputValue()) === id);
  }
  const targets = await saved
    .locator(".slack-directory-chip")
    .evaluateAll((chips) => chips.map((chip) => chip.getAttribute("title")));
  assert.ok(isDeepStrictEqual(targets, [channelId, senderId]));
  await saved.getByRole("button", { name: "Cancel", exact: true }).click();
}

export async function configureSlack(
  f: Fixture,
  agent: Agent,
  connection: Slack,
  ui?: FirstAgentConsole,
) {
  assert.equal(f.controlPlane, "kubernetes");
  assert.equal(agent.preset, "Codex");
  assert.equal(agent.executionMode, "dedicated");
  // Use the same two Gateway-only Sources and channel-scoped sender rule as QA.
  // The sender token stays on the runner. The caller owns the Namespace and grants.
  const prepare = ui ? prepareQaSlackChannel : bindQaSlackChannel;
  const { base, values, bindings } = await prepare(
    f,
    agent,
    connection.slack,
    connection.senderIdentity,
    // These threads require one final reply, including after the two tool calls.
    { finalReplyOnly: true },
  );
  if (ui) {
    await saveConsoleSlack(
      ui,
      agent,
      bindings,
      connection.slack.channelId,
      connection.senderIdentity.user_id,
    );
  }
  const saved: Configuration = await f.api(
    "GET",
    `${base}/configurations/${agent.configurationId}`,
  );
  assert.equal(saved.namespaceId, agent.namespaceId);
  assert.equal(saved.id, agent.configurationId);
  assert.ok(isDeepStrictEqual(saved.secretBindings, bindings));
  if (ui) {
    assert.ok(
      isDeepStrictEqual(saved.values, values),
      "The Console must preserve unrelated settings and enable Slack.",
    );
  } else {
    assert.ok(isDeepStrictEqual(saved.values.channels, values.channels));
  }
  agent.configuration = saved;
}

function challenge(combined?: Combined) {
  if (!combined) {
    return slackReplyChallenge();
  }
  const { nonce, prompt, githubValue, linearValue } = combined;
  // Only synthetic challenges can go to the approved channel. The prompt
  // must not supply the two answers the provider observations will verify.
  assert.ok(/^[a-f0-9]{40}$/.test(githubValue));
  assert.ok(/^LINEAR_[a-f0-9]{8}$/.test(linearValue));
  assert.ok(redactQaError(prompt) === prompt && !/[<>]/.test(prompt));
  assert.ok(!prompt.includes(githubValue) && !prompt.includes(linearValue));
  return {
    nonce,
    prompt: `${prompt} Reply once in this thread. Use exactly three space-separated fields in order: ${nonce}, the GitHub digest, and the Linear label. Do not include punctuation, progress, or any other data.`,
    expectedReply: `${nonce} ${githubValue} ${linearValue}`,
  };
}

function threadOwner({ slack, senderIdentity, gatewayIdentity }: Slack) {
  // Bind recovery to the verified bot pair and channel without persisting Slack responses.
  return createHash("sha256")
    .update(JSON.stringify([slack.channelId, senderIdentity.bot_id, gatewayIdentity.bot_id]))
    .digest("hex");
}

async function removeSlackThread(
  connection: Slack,
  nonce: string,
  delivered?: Delivery & { expectedReply: string },
) {
  const { slack, gatewayIdentity, senderIdentity } = connection;
  const { channelId: channel, senderBotToken, botToken } = slack;
  assert.match(nonce, marker);
  const path = join(connection.inputs, nonce);
  const entry = record(JSON.parse(await readFile(path, "utf8")));
  const oldest = entry.oldest;
  assert.ok(typeof oldest === "string" && /^\d{10}(?:\.\d+)?$/.test(oldest));
  assert.equal(entry.owner, threadOwner(connection));
  // A lost POST response can still leave a message in Slack. Reconcile by
  // sender and unique marker without resending or touching a different thread.
  const roots = await allMessages("conversations.history", senderBotToken, { channel, oldest });
  const matches = roots.filter(
    (m) =>
      m.bot_id === senderIdentity.bot_id &&
      m.text?.startsWith(`<@${gatewayIdentity.user_id}> `) &&
      m.text.includes(nonce),
  );
  const [root] = matches;
  assert.ok(root && matches.length === 1, "Cannot identify the owned Slack mention for cleanup.");
  assertSlackBotAuthor(root, senderIdentity);
  assert.ok(!root.thread_ts || root.thread_ts === root.ts);
  if (delivered) {
    assert.equal(root.ts, delivered.originalThreadTs);
  }
  const thread = await allMessages("conversations.replies", senderBotToken, {
    channel,
    ts: root.ts,
  });
  const remove = async (token: string, ts: string) => {
    const deleted = await slackApi("chat.delete", token, { channel, ts });
    assert.equal(deleted.channel, channel);
    assert.equal(deleted.ts, ts);
  };
  const replies = thread.filter((reply) => reply.ts !== root.ts);
  for (const reply of replies) {
    assertSlackBotAuthor(reply, gatewayIdentity);
    assert.equal(reply.thread_ts, root.ts);
    await remove(botToken, reply.ts);
  }
  await remove(senderBotToken, root.ts);
  await unlink(path);
  if (delivered) {
    // Catch late duplicates or edits after the initial observation window.
    assert.ok(
      replies.length === 1 &&
        replies[0]?.ts === delivered.responseTs &&
        replies[0].text?.trim() === delivered.expectedReply,
      "The confirmed Slack reply changed before cleanup.",
    );
  }
}

export async function verifySlack(
  f: Fixture,
  agent: Agent,
  connection: Slack,
  combined?: Combined,
) {
  const gateway = await f.pod(agent, "gateway");
  const { uid, name, namespace } = gateway.metadata;
  // After cutover, wait for retirement of the previous Socket Mode consumer
  // before posting. The shared workflow queue excludes other installations.
  await f.waitFor("one connected Slack Gateway", async () => {
    const consumers = await f.kubectl(
      "-n",
      namespace,
      "get",
      "pods",
      "-l",
      `openclaw.dev/agent=${agent.id},openclaw.dev/workload-role=gateway`,
      "-o",
      "jsonpath={.items[*].metadata.uid}",
    );
    return (
      consumers.trim() === uid &&
      /\[?slack\]?\s+socket mode connected/i.test(
        await f.kubectl("-n", namespace, "logs", name, "-c", "gateway"),
      )
    );
  });

  const request = challenge(combined);
  assert.match(request.nonce, marker);
  const oldest = String(Date.now() / 1000 - 60);
  // Record ownership before the only send. The workflow can then recover even
  // when a timeout stops Node before the in-process teardown runs.
  await writeFile(
    join(connection.inputs, request.nonce),
    JSON.stringify({ oldest, owner: threadOwner(connection) }),
    { flag: "wx", mode: 0o600 },
  );
  let delivered: (Delivery & { expectedReply: string }) | undefined = undefined;
  f.resources.after(() => removeSlackThread(connection, request.nonce, delivered));
  const delivery = await verifySingleSlackDelivery({
    ...connection,
    challenge: request,
    nativeEvidence: async (nonce) => {
      const evidence = await gatewaySlackEvidence(
        async (...args) => (await f.execRole(agent, "gateway", args)).stdout,
        nonce,
      );
      assert.ok(evidence.sessionId && evidence.nativeTurnPrefix);
      assert.equal((await f.pod(agent, "gateway")).metadata.uid, uid);
      return { ...evidence, sessionId: evidence.sessionId };
    },
  });
  delivered = { ...delivery, expectedReply: request.expectedReply };
  return delivery;
}

async function recoverThreads() {
  const {
    RUNNER_TEMP: root,
    GITHUB_RUN_ID: run,
    OCC_TEST_FIRST_AGENT_DIRECTORY: directory,
  } = process.env;
  assert.ok(root && run && /^\d+$/.test(run) && directory === join(root, "first-agent-api-" + run));
  const pending = (await readdir(join(directory, "private"))).filter((file) =>
    file.startsWith("OCC-SLACK-"),
  );
  if (pending.length === 0) {
    return;
  }
  const connection = await readConnection(directory);
  const cleanup = createResourceScope({ cleanupTimeoutMs: 120_000 });
  for (const nonce of pending) {
    cleanup.after(() => removeSlackThread(connection, nonce));
  }
  await cleanup.close();
}

if (import.meta.main) {
  recoverThreads().catch(() => {
    console.error("Slack cleanup failed. Check the approved test channel before another run.");
    process.exitCode = 1;
  });
}
