import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Page, Route } from "playwright";
import type {
  Agent,
  Namespace,
  SecretBinding,
  SecretBindings,
  OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";

import { createChannelProviders } from "../../apps/controller/src/drivers/channel/index.ts";
import {
  teamsDirectoryProvider,
  teamsDirectoryContext,
  teamsLink,
  teamsMemberId,
  teamsNativeId,
} from "../helpers/teams-directory.ts";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  accessBindingPostRequests,
  apiRequests,
  CHANNEL_SECRETS_SAVED_DEPLOY,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectNoText,
  fileBrowser,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  pathRequests,
  revealNativeConfiguration,
  revokeAdministratorGrant,
  setDirectorySelection,
  directorySelectionValue,
  statusTone,
  waitForEnabled,
  waitForInputValue,
} from "./console-agents-browser-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";
import { SLACK_SETUP_HINT } from "../helpers/refusal-text.mjs";

type ConsoleFixture = Awaited<ReturnType<typeof createSlackSourceConsoleFixture>>["fixture"];
type DraftAgent = Pick<Agent, "id" | "namespaceId" | "configurationId">;

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
}

function assertAgent(value: unknown): asserts value is DraftAgent & Record<string, unknown> {
  assertRecord(value);
  assert.ok(typeof value.id === "string");
  assert.ok(typeof value.namespaceId === "string");
  assert.ok(typeof value.configurationId === "string");
}

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();

// An Entra user object ID, the sender ID native Teams allowlists hold.
const teamsUser = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
// A Graph site ID: host name, site collection ID and site ID.
const sharePointSiteId =
  "example.sharepoint.com,55555555-5555-4555-8555-555555555555,66666666-6666-4666-8666-666666666666";

// The Teams app password bound to a new static Credential Source, as Configuration save requires.
async function teamsPasswordBinding(
  enroll: Awaited<ReturnType<typeof createSlackSourceConsoleFixture>>["enroll"],
): Promise<SecretBindings> {
  const { source } = await enroll("Teams app password", "teams");
  return { MSTEAMS_APP_PASSWORD: { source: source.ref, delivery: { type: "env" } } };
}

// A dedicated Codex Agent whose socket-mode Slack channel reads both tokens from env bindings.
// `slack` adds Slack settings; other options go to createAgent over executionMode "dedicated".
// Returns the Agent and the exact Slack values it was created with.
async function createSlackAgent(
  fixture: ConsoleFixture,
  namespace: Pick<Namespace, "id">,
  {
    name,
    slug,
    slack: extra,
    ...options
  }: {
    name: string;
    slug: string;
    slack?: OpenClawConfigurationDocument;
    secretBindings?: SecretBindings;
    harnessAuth?: Agent["harnessAuth"];
  },
) {
  const slack = {
    enabled: true,
    mode: "socket",
    appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
    botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
    ...extra,
  };
  const agent: unknown = await fixture.createAgent(
    namespace.id,
    name,
    nativeValues(slug, { harnessId: "codex", channels: { slack } }),
    { executionMode: "dedicated", ...options },
  );
  assertAgent(agent);
  return { agent, slack };
}

// Bound Sources for the named Slack tokens (`app`, `bot`). Configuration save refuses an enabled
// channel's token reference without a binding (finding 2319), so a drawer save that changes one
// token needs the other bound already.
async function slackTokenBindings(
  enroll: Awaited<ReturnType<typeof createSlackSourceConsoleFixture>>["enroll"],
  label: string,
  tokens = ["app", "bot"],
) {
  const bindings: Record<string, SecretBinding> = {};
  for (const token of tokens) {
    const { source } = await enroll(
      `${label} Slack ${token} token`,
      token === "app" ? "xapp" : "xoxb",
    );
    bindings[`SLACK_${token.toUpperCase()}_TOKEN`] = {
      source: source.ref,
      delivery: { type: "env" },
    };
  }
  return bindings;
}

// Signs in at the Agent's draft `tab` and waits for its `heading`.
async function openDraft(
  page: Page,
  fixture: ConsoleFixture,
  agent: DraftAgent,
  heading: string,
  tab = "channels",
) {
  await login(page, fixture, detailUrl(fixture, agent.namespaceId, agent.id, "draft", tab));
  await page.getByRole("heading", { name: heading }).waitFor();
}

// Answers `method` requests to `pattern` with `answer` (an API error or a proxy page); other
// requests reach the API.
async function failMethod(
  page: Page,
  pattern: Parameters<Page["route"]>[0],
  method: string,
  answer: Parameters<Route["fulfill"]>[0],
) {
  await page.route(pattern, async (route, request) => {
    if (request.method() !== method) {
      await route.continue();
      return;
    }
    await route.fulfill(answer);
  });
}

// Every case builds its own Console and browser context, so cases run a few at a time.
describe("Agent channels", { concurrency: 3 }, () => {
  test("Channel drawer saves channel edits without exposing credential values or dropping unrelated draft state", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Channel state",
    );
    const external = await enroll("External API token", "synthetic");
    const app = await enroll("Slack app token", "xapp");
    const bot = await enroll("Slack bot token", "xoxb");
    const slackAppSource = app.source;
    const slackBotSource = bot.source;
    const slackAppMaterial = app.secret;
    const slackBotMaterial = bot.secret;
    const secretBindings: SecretBindings = {
      EXTERNAL_API_TOKEN: {
        source: external.source.ref,
        delivery: { type: "env" },
      },
      SLACK_APP_TOKEN: {
        source: slackAppSource.ref,
        delivery: { type: "env" },
      },
      SLACK_BOT_TOKEN: {
        source: slackBotSource.ref,
        delivery: { type: "env" },
      },
    };
    const agent: unknown = await fixture.createAgent(
      namespace.id,
      "Channel Agent",
      nativeValues("channels", {
        harnessId: "codex",
        providerModel: "gpt-5.1",
        channels: {
          slack: {
            enabled: true,
            mode: "socket",
            replyToMode: "off",
            replyToModeByChatType: { direct: "first", channel: "off" },
            appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
            botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
            dmPolicy: "allowlist",
            allowFrom: ["UOLD123"],
            channels: {
              COLD123: {
                requireMention: true,
                users: ["UOLD123"],
              },
            },
          },
          msteams: {
            enabled: false,
            appId: "00000000-0000-4000-8000-000000000000",
            tenantId: "11111111-1111-4111-8111-111111111111",
            appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
            authType: "secret",
            requireMention: true,
          },
        },
      }),
      { executionMode: "dedicated", secretBindings },
    );
    assertAgent(agent);
    const { page, artifacts } = await newPage(t, fixture, { browser });

    await openDraft(page, fixture, agent, "Channel Agent");
    await page.getByRole("tab", { name: "Channels" }).click();
    for (const value of [external.secret, slackAppMaterial, slackBotMaterial]) {
      await expectNoText(page, value);
    }

    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    // The drawer's standing notice is info, not a warning (finding 2006).
    assert.deepEqual(
      await statusTone(dialog.getByText(/^New version\. Changes affect future deployments/)),
      { className: "status", tone: "info", role: "status" },
    );
    const channelIds = page.getByRole("combobox", { name: "Channels", exact: true });
    const allowedUsers = page.getByRole("combobox", {
      name: "Allowed people in these channels",
      exact: true,
    });
    const allowEveryone = page.getByLabel("Who can use the agent in these channels?");
    assert.equal(await directorySelectionValue(allowedUsers), "UOLD123");
    await waitForEnabled(allowedUsers);
    assert.equal(await allowEveryone.inputValue(), "selected");
    await setDirectorySelection(channelIds, "COLD123, CNEW123");
    await setDirectorySelection(allowedUsers, "UNEW123");
    assert.equal(await allowEveryone.inputValue(), "selected");
    await setDirectorySelection(allowedUsers, "");
    assert.equal(await allowEveryone.isEnabled(), true);
    await allowEveryone.selectOption("everyone");
    assert.equal(await allowedUsers.isVisible(), false);
    await allowEveryone.selectOption("selected");
    assert.equal(await allowedUsers.isEnabled(), true);
    await setDirectorySelection(allowedUsers, "UNEW123");
    assert.equal(await allowEveryone.inputValue(), "selected");
    assert.equal(
      await dialog.getByRole("link", { name: "Open Agent Credentials (opens in new tab)" }).count(),
      0,
    );
    await dialog
      .getByText(
        "Choose ready static Credential Sources or add new credentials for the Slack bot and app tokens.",
        { exact: false },
      )
      .scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: join(artifacts, "agent-channel-drawer.png") });

    assert.equal(await directorySelectionValue(channelIds), "COLD123, CNEW123");
    assert.equal(await directorySelectionValue(allowedUsers), "UNEW123");

    await page.getByRole("button", { name: "Save configuration" }).click();
    await page.getByText(/Configuration .*generation 2/).waitFor();
    for (const value of [external.secret, slackAppMaterial, slackBotMaterial]) {
      await expectNoText(page, value);
    }
    await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).waitFor();

    const configuration: unknown = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );

    assertRecord(configuration);
    assert.equal(configuration.status, 200);
    const configurationData = configuration.data;
    assertRecord(configurationData);
    const configurationDataValues = configurationData.values;
    assertRecord(configurationDataValues);
    const configurationDataValuesAgents = configurationDataValues.agents;
    assertRecord(configurationDataValuesAgents);
    const configurationDataValuesChannels = configurationDataValues.channels;
    assertRecord(configurationDataValuesChannels);
    const configurationDataValuesPlugins = configurationDataValues.plugins;
    assertRecord(configurationDataValuesPlugins);
    const configurationDataValuesAgentsDefaults = configurationDataValuesAgents.defaults;
    assertRecord(configurationDataValuesAgentsDefaults);
    const configurationDataValuesChannelsMsteams = configurationDataValuesChannels.msteams;
    assertRecord(configurationDataValuesChannelsMsteams);
    const configurationDataValuesChannelsSlack = configurationDataValuesChannels.slack;
    assertRecord(configurationDataValuesChannelsSlack);
    const configurationDataValuesPluginsEntries = configurationDataValuesPlugins.entries;
    assertRecord(configurationDataValuesPluginsEntries);
    const configurationDataValuesPluginsEntriesKnowledge =
      configurationDataValuesPluginsEntries.knowledge;
    assertRecord(configurationDataValuesPluginsEntriesKnowledge);
    const configurationDataValuesPluginsEntriesKnowledgeConfig =
      configurationDataValuesPluginsEntriesKnowledge.config;
    assertRecord(configurationDataValuesPluginsEntriesKnowledgeConfig);

    assert.deepEqual(configurationData.secretBindings, secretBindings);
    assert.deepEqual(configurationDataValuesChannelsSlack.appToken, {
      source: "env",
      provider: "default",
      id: "SLACK_APP_TOKEN",
    });
    assert.deepEqual(configurationDataValuesChannelsSlack.botToken, {
      source: "env",
      provider: "default",
      id: "SLACK_BOT_TOKEN",
    });
    assert.deepEqual(configurationDataValuesChannelsSlack.channels, {
      COLD123: { requireMention: true, users: ["UNEW123"] },
      CNEW123: { requireMention: true, users: ["UNEW123"] },
    });
    assert.equal(configurationDataValuesChannelsSlack.replyToMode, "off");
    assert.deepEqual(configurationDataValuesChannelsSlack.replyToModeByChatType, {
      direct: "first",
      channel: "off",
    });
    assert.equal(configurationDataValuesChannelsSlack.dmPolicy, "allowlist");
    assert.deepEqual(configurationDataValuesChannelsSlack.allowFrom, ["UOLD123"]);
    assert.equal(
      configurationDataValuesChannelsMsteams.appId,
      "00000000-0000-4000-8000-000000000000",
    );
    assert.equal(
      configurationDataValuesChannelsMsteams.tenantId,
      "11111111-1111-4111-8111-111111111111",
    );
    assert.deepEqual(configurationDataValuesChannelsMsteams.appPassword, {
      source: "env",
      provider: "default",
      id: "MSTEAMS_APP_PASSWORD",
    });
    assert.equal(configurationDataValuesPluginsEntriesKnowledgeConfig.marker, "channels");
    assert.deepEqual(configurationDataValuesPluginsEntriesKnowledgeConfig.thresholds, [1, 2, 3]);
    assert.equal(configurationDataValuesAgentsDefaults.model, "codex/gpt-5.1");

    await page.screenshot({ path: join(artifacts, "agent-channels.png"), fullPage: true });
  });

  for (const [name, channels, reason] of [
    [
      "wildcard channel map",
      { "*": { requireMention: true, users: ["*"] } },
      "Slack wildcard channels must be edited in native Configuration JSON.",
    ],
    [
      "mixed channel sender lists",
      {
        CMIXED123: { requireMention: true, users: ["UONE123"] },
        CMIXED456: { requireMention: true, users: ["UTWO456"] },
      },
      "Existing Slack channels use different allowed channel users. Edit native Configuration JSON to preserve those restrictions.",
    ],
    [
      "comma channel sender ID",
      { CCOMMA123: { requireMention: true, users: ["UONE123,UTWO456"] } },
      "Slack channel users or Require mention values use an unsupported native shape.",
    ],
    [
      "newline channel sender ID",
      { CNEWLINE123: { requireMention: true, users: ["UONE123\nUTWO456"] } },
      "Slack channel users or Require mention values use an unsupported native shape.",
    ],
  ] satisfies [string, OpenClawConfigurationDocument, string][]) {
    test(`Channel drawer keeps Slack ${name} in native JSON`, async (t) => {
      const { fixture, namespace } = await createSlackSourceConsoleFixture(
        t,
        "Unsupported Slack native",
      );
      const { agent, slack } = await createSlackAgent(fixture, namespace, {
        name: `Unsupported Slack ${name}`,
        slug: `unsupported-slack-${name}`,
        slack: { channels },
      });
      const { page } = await newPage(t, fixture, { browser });
      const requests = apiRequests(page, fixture.origin);

      await openDraft(page, fixture, agent, `Unsupported Slack ${name}`);
      await page.getByText(reason).waitFor();
      assert.equal(await page.getByRole("button", { name: "Edit Slack" }).isDisabled(), true);
      await revealNativeConfiguration(page, "Slack native configuration");
      const nativeText = await page.locator(".channel-native pre").textContent();
      assert.ok(nativeText !== null);
      const nativeJson: unknown = JSON.parse(nativeText);
      assert.deepEqual(nativeJson, slack);
      assert.deepEqual(nonAuthWriteRequests(requests), []);
    });
  }

  // Configuration save recommends a whole `${NAME}` bound to a Source for a channel token. The
  // drawer opened that form as "non-standard" and stayed disabled (finding 2495): it now edits
  // the channel and saves each token in the form it was written.
  test("Channel drawer edits Slack whose tokens are whole ${NAME} references and keeps them", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Whole reference Slack",
    );
    const tokens = { appToken: "${SLACK_APP_TOKEN}", botToken: "${SLACK_BOT_TOKEN}" };
    const { agent, slack } = await createSlackAgent(fixture, namespace, {
      name: "Whole reference Slack",
      slug: "whole-reference-slack",
      slack: { ...tokens, channels: { COLD123: { requireMention: true, users: ["*"] } } },
      secretBindings: await slackTokenBindings(enroll, "Whole reference"),
    });
    const { page } = await newPage(t, fixture, { browser });
    await openDraft(page, fixture, agent, "Whole reference Slack");
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    const save = dialog.getByRole("button", { name: "Save configuration" });
    // Reading the references back is no change.
    assert.equal(await save.isDisabled(), true);
    await dialog.getByLabel("Require a mention").uncheck();
    await waitForEnabled(save);
    await save.click();
    await page.getByText(/Configuration .*generation 2/).waitFor();
    const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const storedResponse: unknown = await fixture.request("GET", configurationPath);
    assertRecord(storedResponse);
    const storedResponseData = storedResponse.data;
    assertRecord(storedResponseData);
    const storedResponseDataValues = storedResponseData.values;
    assertRecord(storedResponseDataValues);
    const storedResponseDataValuesChannels = storedResponseDataValues.channels;
    assertRecord(storedResponseDataValuesChannels);
    const stored = storedResponseDataValuesChannels.slack;
    assert.deepEqual(stored, {
      ...slack,
      channels: { COLD123: { requireMention: false, users: ["*"] } },
    });
  });

  // A token reference the drawer cannot write back keeps it disabled; the reason names the way
  // out and describes the disabled button (finding 2495).
  test("Channel drawer names how to edit Slack with a token reference it does not write", async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(
      t,
      "Other reference Slack",
    );
    const { agent } = await createSlackAgent(fixture, namespace, {
      name: "Other reference Slack",
      slug: "other-reference-slack",
      slack: { botToken: { source: "env", provider: "default", id: "OTHER_BOT_TOKEN" } },
    });
    const { page } = await newPage(t, fixture, { browser });
    await openDraft(page, fixture, agent, "Other reference Slack");
    const reason = page.getByText(
      "Slack bot token uses a credential reference this editor does not write. To edit Slack here, set botToken to ${SLACK_BOT_TOKEN} in the Configuration JSON.",
      { exact: true },
    );
    await reason.waitFor();
    const edit = page.getByRole("button", { name: "Edit Slack" });
    assert.equal(await edit.isDisabled(), true);
    assert.equal(await edit.getAttribute("aria-describedby"), await reason.getAttribute("id"));
  });

  // OpenClaw matches plugins.deny entries by policy ID (trimmed, lowercased), so a padded or
  // mixed-case `Slack` blocks the slack plugin as the exact `slack` does; the card said nothing
  // and offered Configure Slack (finding 3082). Another plugin's deny entry blocks nothing.
  test("The Slack card names a plugins.deny entry in any spelling of slack", async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Denied Slack plugin");
    const { page } = await newPage(t, fixture, { browser });
    const blocked = page.getByText("Slack is explicitly blocked in native plugin configuration.", {
      exact: true,
    });
    const cases: [string, string[], boolean][] = [
      ["padded", [" Slack"], true],
      ["upper", ["SLACK "], true],
      ["exact", ["slack"], true],
      // Not a non-text item: every Configuration save refuses one (finding 3101).
      ["other", ["discord", "telegram"], false],
    ];
    const agents: DraftAgent[] = [];
    for (const [slug, deny] of cases) {
      const values: unknown = nativeValues(slug, { harnessId: "codex" });
      assertRecord(values);
      const valuesPlugins = values.plugins;
      assertRecord(valuesPlugins);
      valuesPlugins.deny = deny;
      const agent: unknown = await fixture.createAgent(namespace.id, `Deny ${slug} Agent`, values, {
        executionMode: "dedicated",
      });
      assertAgent(agent);
      agents.push(agent);
    }
    const firstAgent = agents[0];
    assert.ok(firstAgent);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, firstAgent.id, "draft", "channels"),
    );
    for (const [index, [slug, , isBlocked]] of cases.entries()) {
      const currentAgent = agents[index];
      assert.ok(currentAgent);
      await page.goto(detailUrl(fixture, namespace.id, currentAgent.id, "draft", "channels").href);
      await page.getByRole("heading", { name: `Deny ${slug} Agent` }).waitFor();
      const configure = page.getByRole("button", { name: "Configure Slack" });
      await configure.waitFor();
      if (isBlocked) {
        await blocked.waitFor();
        assert.equal(await configure.isDisabled(), true, slug);
        assert.equal(
          await configure.getAttribute("aria-describedby"),
          await blocked.getAttribute("id"),
        );
      } else {
        await waitForEnabled(configure);
        assert.equal(await blocked.count(), 0, slug);
      }
    }
  });

  // OpenClaw merges the plugins.entries keyed `slack` and ` Slack` in key order, and the last
  // boolean `enabled` wins. Saving the channel enabled only the exact key, so a later ` Slack`
  // entry's `enabled: false` kept the plugin off (finding 3082). The save now enables that entry
  // too, keeps its other settings, and adds no second spelling to plugins.allow.
  test("Channel drawer enables every spelling of the slack plugin entry it saves", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Variant Slack entry",
    );
    const values: unknown = nativeValues("variant-slack-entry", {
      harnessId: "codex",
      channels: {
        slack: {
          enabled: true,
          mode: "socket",
          appToken: "${SLACK_APP_TOKEN}",
          botToken: "${SLACK_BOT_TOKEN}",
          channels: { COLD123: { requireMention: true, users: ["*"] } },
        },
      },
    });
    assertRecord(values);
    const valuesPlugins = values.plugins;
    assertRecord(valuesPlugins);
    const valuesPluginsEntries = valuesPlugins.entries;
    assertRecord(valuesPluginsEntries);
    valuesPlugins.allow = ["codex", " Slack"];
    valuesPlugins.entries = {
      ...valuesPluginsEntries,
      slack: { enabled: false },
      " Slack": { enabled: false, config: { marker: "variant" } },
    };
    const agent: unknown = await fixture.createAgent(namespace.id, "Variant Slack entry", values, {
      executionMode: "dedicated",
      secretBindings: await slackTokenBindings(enroll, "Variant entry"),
    });
    assertAgent(agent);
    const { page } = await newPage(t, fixture, { browser });
    await openDraft(page, fixture, agent, "Variant Slack entry");
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    const save = dialog.getByRole("button", { name: "Save configuration" });
    await dialog.getByLabel("Require a mention").uncheck();
    await waitForEnabled(save);
    await save.click();
    await page.getByText(/Configuration .*generation 2/).waitFor();
    const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const storedResponse: unknown = await fixture.request("GET", configurationPath);
    assertRecord(storedResponse);
    const storedResponseData = storedResponse.data;
    assertRecord(storedResponseData);
    const storedResponseDataValues = storedResponseData.values;
    assertRecord(storedResponseDataValues);
    const stored = storedResponseDataValues.plugins;
    assertRecord(stored);
    const storedEntries = stored.entries;
    assertRecord(storedEntries);
    assert.deepEqual(storedEntries.slack, { enabled: true });
    assert.deepEqual(storedEntries[" Slack"], { enabled: true, config: { marker: "variant" } });
    assert.deepEqual(stored.allow, ["codex", " Slack"]);
    // Other plugins' entries are untouched.
    assert.deepEqual(storedEntries.knowledge, valuesPluginsEntries.knowledge);
    assert.deepEqual(storedEntries.codex, valuesPluginsEntries.codex);
  });

  // Every deployment needs a model authentication source. An Agent with its API key bound was
  // still told to configure model credentials "before first deploy" (finding 2063).
  test("Channel drawer asks for model credentials only while the Agent has none", async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "notice");
    const NOTICE = "New version. Changes affect future deployments using this Configuration.";
    const { agent: keyed } = await createSlackAgent(fixture, namespace, {
      name: "Keyed Agent",
      slug: "keyed",
    });
    const keyedAuth = keyed.harnessAuth;
    if (keyedAuth !== null && keyedAuth !== undefined) {
      assertRecord(keyedAuth);
    }
    assert.equal(keyedAuth?.method, "credential_source");
    const { agent: unkeyed } = await createSlackAgent(fixture, namespace, {
      name: "Unkeyed Agent",
      slug: "unkeyed",
      harnessAuth: null,
    });
    const { page } = await newPage(t, fixture, { browser });
    await login(
      page,
      fixture,
      detailUrl(fixture, keyed.namespaceId, keyed.id, "draft", "channels"),
    );
    const notice = async (agent: DraftAgent, heading: string) => {
      await page.goto(detailUrl(fixture, agent.namespaceId, agent.id, "draft", "channels").href);
      await page.getByRole("heading", { name: heading }).waitFor();
      await page.getByRole("button", { name: "Edit Slack" }).click();
      const dialog = page.getByRole("dialog", { name: "Edit Slack" });
      const text = await dialog.locator(".status").first().textContent();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      return text;
    };
    assert.equal(await notice(keyed, "Keyed Agent"), NOTICE);
    assert.equal(
      await notice(unkeyed, "Unkeyed Agent"),
      `${NOTICE} Configure model credentials in the Credentials tab before deploying.`,
    );
  });

  test("Disabling Slack keeps its settings and removes the setup hint", async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Disable Slack");
    const { agent, slack } = await createSlackAgent(fixture, namespace, {
      name: "Slack draft",
      slug: "slack-draft",
    });
    const { page } = await newPage(t, fixture, { browser });
    await openDraft(page, fixture, agent, "Slack draft");
    const hint = page.getByText(SLACK_SETUP_HINT, { exact: true });
    await hint.waitFor();

    const url = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const saved = responseTo(page, "PATCH", url);
    await page.getByRole("button", { name: "Disable Slack", exact: true }).press("Space");
    assert.equal((await saved).status(), 200);
    const disabled = page.getByRole("heading", { name: /^Slack\s*Disabled$/ });
    await disabled.waitFor();
    const hintAfterSave = await hint.count();

    const read = responseTo(page, "GET", url);
    await page.reload();
    const response = await read;
    assert.equal(response.status(), 200);
    const body: unknown = await response.json();
    assertRecord(body);
    assertRecord(body.data);
    assertRecord(body.data.values);
    assertRecord(body.data.values.channels);
    assert.deepEqual(body.data.values.channels.slack, { ...slack, enabled: false });
    await disabled.waitFor();
    await page.getByRole("button", { name: "Edit Slack", exact: true, disabled: false }).waitFor();
    assert.equal(await hint.count(), 0);
    assert.equal(hintAfterSave, 0);
  });

  test("Channel drawer keeps staged Source choices and channel edits through dismissal and history", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Unbound Slack credentials",
    );
    const app = await enroll("Existing menu Slack app token", "xapp");
    const bot = await enroll("Existing menu Slack bot token", "xoxb");
    const slackAppSource = app.source;
    const slackBotSource = bot.source;
    const { agent } = await createSlackAgent(fixture, namespace, {
      name: "Unbound Slack Agent",
      slug: "unbound-slack",
      slack: { channels: { CUNBOUND123: { requireMention: true } } },
    });
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);

    await openDraft(page, fixture, agent, "Unbound Slack Agent");
    // The card asks for both token Sources until each one is bound (finding 2438).
    const setupHint = page.locator(".channel-card").getByText(SLACK_SETUP_HINT, { exact: true });
    await setupHint.waitFor();
    // Establish a same-document history entry before opening the modal.
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByRole("tab", { name: "Channels", exact: true }).click();
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    assert.equal(await dialog.getByRole("link", { name: /Secret metadata/ }).count(), 0);
    const channelIds = dialog.getByRole("combobox", { name: "Channels", exact: true });
    await setDirectorySelection(channelIds, "CDISCARD123");
    await dialog.getByLabel("Slack app token", { exact: true }).selectOption(slackAppSource.id);

    // Panel clicks and drags ending outside keep edits; a backdrop click discards them.
    const bounds = await dialog.boundingBox();
    assert.ok(bounds);
    await page.mouse.click(bounds.x + 8, bounds.y + 8);
    assert.equal(await dialog.isVisible(), true);
    await page.mouse.move(bounds.x + 8, bounds.y + 8);
    await page.mouse.down();
    await page.mouse.move(bounds.x / 2, bounds.y + 8);
    await page.mouse.up();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await directorySelectionValue(channelIds), "CDISCARD123");
    await page.mouse.click(bounds.x / 2, bounds.y + 8);
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    await page.getByRole("button", { name: "Edit Slack" }).click();
    assert.equal(await directorySelectionValue(channelIds), "CUNBOUND123");
    assert.equal(await dialog.getByLabel("Slack app token", { exact: true }).inputValue(), "");

    await setDirectorySelection(channelIds, "CUNBOUND123, CBOUND456");
    await dialog.getByLabel("Slack app token", { exact: true }).selectOption(slackAppSource.id);
    await dialog.getByLabel("Slack bot token", { exact: true }).selectOption(slackBotSource.id);
    assert.equal(await directorySelectionValue(channelIds), "CUNBOUND123, CBOUND456");
    assert.equal(
      await dialog.getByRole("link", { name: "Open Agent Credentials (opens in new tab)" }).count(),
      0,
    );
    await dialog
      .getByText(/Choose ready static Credential Sources or add new credentials/)
      .waitFor();
    await page.goBack();
    await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
    await page.goForward();
    await dialog.waitFor();
    assert.equal(await directorySelectionValue(channelIds), "CUNBOUND123, CBOUND456");
    assert.equal(
      await dialog.getByLabel("Slack app token", { exact: true }).inputValue(),
      slackAppSource.id,
    );
    assert.equal(
      await dialog.getByLabel("Slack bot token", { exact: true }).inputValue(),
      slackBotSource.id,
    );
    const beforeSave: unknown = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assertRecord(beforeSave);
    const beforeSaveData = beforeSave.data;
    assertRecord(beforeSaveData);
    assert.equal(beforeSaveData.generation, 1);
    // Hold the real save response so dismissal cannot hide an in-flight mutation.
    const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const save = await holdRequests(t, page, `${fixture.origin}${configurationPath}`, {
      method: "PATCH",
      afterServer: true,
      timeout: 0,
    });
    await page.getByRole("button", { name: "Save configuration" }).click();
    await save.requested;
    await page.mouse.click(bounds.x / 2, bounds.y + 8);
    await nextFrames(page);
    assert.equal(await dialog.isVisible(), true);
    assert.equal(
      await dialog.getByRole("button", { name: "Save configuration" }).isDisabled(),
      true,
    );
    // The API has applied the save, but the page has not heard so: it is still waiting on the
    // Configuration write. Source delegation belongs to deployment admission.
    const savedConfiguration: unknown = await fixture.request("GET", configurationPath);
    assertRecord(savedConfiguration);
    const savedConfigurationData = savedConfiguration.data;
    assertRecord(savedConfigurationData);
    assert.equal(savedConfigurationData.generation, 2);
    const saved = requests
      .map(({ method, path }) => method === "PATCH" && path === configurationPath)
      .lastIndexOf(true);
    assert.notEqual(saved, -1);
    assert.deepEqual(
      requests.slice(saved + 1).filter(({ path }) => path.includes("/iam/")),
      [],
    );
    save.release();
    await page.getByText(/Configuration .*generation 2/).waitFor();
    assert.deepEqual(accessBindingPostRequests(requests, namespace.id), []);
    const configuration: unknown = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assertRecord(configuration);
    const configurationData = configuration.data;
    assertRecord(configurationData);
    const configurationDataValues = configurationData.values;
    assertRecord(configurationDataValues);
    const configurationDataValuesChannels = configurationDataValues.channels;
    assertRecord(configurationDataValuesChannels);
    const configurationDataValuesChannelsSlack = configurationDataValuesChannels.slack;
    assertRecord(configurationDataValuesChannelsSlack);
    assert.deepEqual(configurationData.secretBindings, {
      SLACK_APP_TOKEN: { source: slackAppSource.ref, delivery: { type: "env" } },
      SLACK_BOT_TOKEN: { source: slackBotSource.ref, delivery: { type: "env" } },
    });
    assert.deepEqual(configurationDataValuesChannelsSlack.channels, {
      CUNBOUND123: { requireMention: true, users: ["*"] },
      CBOUND456: { requireMention: true, users: ["*"] },
    });
    await setupHint.waitFor({ state: "detached" });
    const pageText = await page.locator("body").textContent();
    assert.ok(pageText !== null);
    assert.equal(pageText.includes(app.secret), false);
    assert.equal(pageText.includes(bot.secret), false);
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`A closed Channels draft distinguishes unavailable and denied access checks (${viewport.width} px)`, async (t) => {
      const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
        t,
        "Channel access check",
      );
      const { agent } = await createSlackAgent(fixture, namespace, {
        name: "Channel access Agent",
        slug: "channel-access",
        secretBindings: await slackTokenBindings(enroll, "Channel access"),
      });
      const { page } = await newPage(t, fixture, { browser, context: { viewport } });
      await trackSettledFetches(page);
      await openDraft(page, fixture, agent, "Channels");
      const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
      const tab = page.getByRole("tab", { name: "Channels", exact: true });
      const panel = page.getByRole("tabpanel", { name: "Channels", exact: true });
      const draftEntry = page.locator("#revision-selector option[value=draft]");
      await edit.waitFor();
      await waitForIdleFetches(page);
      const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
      const agentUrl = fixture.origin + agentPath;
      const permissionsPath = `${agentPath}/permissions`;
      const permissionsUrl = fixture.origin + permissionsPath;
      const requests = apiRequests(page, fixture.origin);
      const unavailableResponse = apiErrorResponse(
        503,
        "INTERNAL_ERROR",
        "Permission read unavailable.",
      );
      let unavailable = false;
      await page.route(permissionsUrl, async (route) => {
        if (!unavailable || route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        unavailable = false;
        await route.fulfill(unavailableResponse);
      });
      const checkPermissions = async (
        trigger: () => Promise<unknown>,
        status: number,
        configurationUpdate?: boolean,
      ) => {
        const checked = responseTo(page, "GET", permissionsUrl);
        await trigger();
        const response = await checked;
        assert.equal(response.status(), status, "permission check HTTP response");
        if (configurationUpdate !== undefined) {
          const body: unknown = await response.json();
          assertRecord(body);
          assertRecord(body.data);
          assert.equal(body.data.configurationUpdate, configurationUpdate);
        }
        await waitForIdleFetches(page);
        await nextFrames(page);
      };
      const recheck = (status: number, configurationUpdate?: boolean) =>
        checkPermissions(
          () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
          status,
          configurationUpdate,
        );

      // Start away from the scroll limits so the tab can stay in the same part of the viewport
      // even when the permission-gated checklist and harness controls above it disappear.
      await tab.evaluate((control) => {
        window.scrollBy({
          top: control.getBoundingClientRect().top - window.innerHeight / 2,
          behavior: "instant",
        });
      });
      await edit.evaluate((control: HTMLButtonElement) => control.focus({ preventScroll: true }));
      assert.equal(await hasFocus(edit), true);
      const tabTop = () => tab.evaluate((control) => control.getBoundingClientRect().top);
      const initialTop = await tabTop();
      assert.ok(initialTop > 0 && initialTop < viewport.height, "Channels tab starts in view");
      const expectAnchor = async () => {
        const top = await tabTop();
        assert.ok(
          Math.abs(top - initialTop) <= 1,
          `Channels tab moved from ${initialTop} to ${top}`,
        );
      };
      const unconfirmed = /Could not check your edit access\. Select Refresh to try again\./;
      const unconfirmedDraft = "Draft · Edit access unconfirmed";
      const denial = /Your access does not include editing this Configuration/;
      const expectUnconfirmed = async () => {
        const copy = await panel.innerText();
        assert.match(copy, unconfirmed);
        assert.doesNotMatch(
          copy,
          /Your access does not include|read-only with your access|ask an Installation administrator/i,
        );
        assert.equal(await edit.count(), 0);
        assert.equal(await draftEntry.textContent(), unconfirmedDraft);
      };

      unavailable = true;
      await recheck(503);
      await expectUnconfirmed();
      await expectAnchor();
      assert.equal(
        await hasFocus(tab),
        true,
        "focus returns to the selected tab after Edit is removed",
      );

      await recheck(200, true);
      await edit.waitFor();
      assert.doesNotMatch(await panel.innerText(), unconfirmed);
      assert.equal(await draftEntry.textContent(), "Draft · Editable Configuration");
      await expectAnchor();
      assert.equal(await hasFocus(tab), true);

      // A genuine denial has the same disabled action as a failed check, but different copy.
      await edit.evaluate((control: HTMLButtonElement) => control.focus({ preventScroll: true }));
      assert.equal(await hasFocus(edit), true);
      const restore = revokeAdministratorGrant(fixture, ["update", "configuration"]);
      t.after(restore);
      await recheck(200, false);
      assert.match(await panel.innerText(), denial);
      assert.equal(await edit.count(), 0);
      assert.equal(await hasFocus(tab), true, "focus returns to the selected tab after denial");
      unavailable = true;
      await recheck(503);
      await expectUnconfirmed();
      await page.getByRole("tab", { name: "Configuration", exact: true }).click();
      await page.getByRole("tabpanel", { name: "Configuration", exact: true }).waitFor();
      assert.equal(await draftEntry.textContent(), unconfirmedDraft);
      await tab.click();
      await panel.getByText(unconfirmed).waitFor();
      await expectUnconfirmed();
      await recheck(200, false);
      assert.match(await panel.innerText(), denial);
      assert.doesNotMatch(await panel.innerText(), unconfirmed);
      assert.equal(await draftEntry.textContent(), "Draft · Read-only Configuration");
      assert.equal(await edit.count(), 0);
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 5);

      restore();
      const refresh = page.getByRole("button", { name: "Refresh", exact: true });
      // An Agent read can fail before Refresh reaches permissions. Retry still needs confirmation.
      await page.route(
        agentUrl,
        (route) =>
          route.fulfill(apiErrorResponse(503, "INTERNAL_ERROR", "Agent read unavailable.")),
        { times: 1 },
      );
      const failedAgentRead = responseTo(page, "GET", agentUrl);
      await refresh.click();
      assert.equal((await failedAgentRead).status(), 503);
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await retry.waitFor();
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 5);
      const recoveredAgentRead = responseTo(page, "GET", agentUrl);
      unavailable = true;
      await checkPermissions(() => retry.click(), 503);
      assert.equal((await recoveredAgentRead).status(), 200);
      await expectUnconfirmed();
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 6);

      // Refresh must wait for a current answer, even when the account really has edit access.
      const failedRefresh = await holdRequests(t, page, permissionsUrl, {
        once: true,
        method: "GET",
        fulfill: unavailableResponse,
      });
      await checkPermissions(async () => {
        await refresh.click();
        await failedRefresh.requested;
        assert.equal(await edit.count(), 0, "Edit Slack stays unavailable during Refresh");
        failedRefresh.release();
      }, 503);
      await waitForEnabled(refresh);
      await expectUnconfirmed();
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 7);

      await checkPermissions(() => refresh.click(), 200, true);
      await waitForEnabled(refresh);
      await waitForEnabled(edit);
      assert.doesNotMatch(await panel.innerText(), unconfirmed);
      assert.doesNotMatch(await panel.innerText(), denial);
      assert.equal(await draftEntry.textContent(), "Draft · Editable Configuration");
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 8);

      const readAnchor = () =>
        tab.evaluate((control) => ({
          top: control.getBoundingClientRect().top,
          scroll: window.scrollY,
          maxScroll: document.documentElement.scrollHeight - window.innerHeight,
        }));
      const expectSettledAnchor = async (previousTop: number, phase: string) => {
        const { top, scroll, maxScroll } = await readAnchor();
        const target = Math.max(0, Math.min(maxScroll, scroll + top - previousTop));
        assert.ok(
          Math.abs(scroll - target) <= 1,
          `${phase}: Channels tab moved from ${previousTop} to ${top} at scroll ${scroll}, expected ${target} of ${maxScroll}`,
        );
        return top;
      };
      await edit.click();
      const dialog = page.getByRole("dialog", { name: "Edit Slack" });
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      await cancel.press("Enter");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await hasFocus(edit), true, "Cancel restores Edit Slack focus");
      await page.evaluate(() => {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      });
      let bottom = await readAnchor();
      assert.ok(bottom.maxScroll > 0);
      assert.equal(bottom.scroll, bottom.maxScroll, "the reader starts at the bottom");
      if (bottom.top <= 0) {
        // On a phone the Slack and Teams cards below the tab are taller than the viewport, so the
        // reader scrolls back until the tab shows near the top.
        await tab.evaluate((control) => {
          window.scrollBy({ top: control.getBoundingClientRect().top - 16, behavior: "instant" });
        });
        bottom = await readAnchor();
      }
      assert.ok(bottom.top > 0 && bottom.top < viewport.height, "Channels tab starts in view");

      // Use the settled scroll range. A shorter page can make the old screen position unreachable.
      unavailable = true;
      await recheck(503);
      await expectUnconfirmed();
      const unconfirmedTop = await expectSettledAnchor(bottom.top, "unavailable access");
      assert.equal(await hasFocus(tab), true);
      await recheck(200, true);
      await waitForEnabled(edit);
      await expectSettledAnchor(unconfirmedTop, "confirmed access");
      assert.equal(await hasFocus(tab), true);
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 10);

      // Returning to the browser tab must preserve arrow-key focus without activating it.
      const strip = page.getByRole("tablist").filter({ has: tab });
      const repositories = strip.getByRole("tab", { name: "Repositories", exact: true });
      await page.keyboard.press("ArrowRight");
      assert.equal(await hasFocus(repositories), true);
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      await recheck(200, true);
      assert.equal(await hasFocus(repositories), true);
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      const stops = await strip
        .getByRole("tab")
        .evaluateAll((tabs) =>
          tabs.filter((item) => item.tabIndex >= 0).map((item) => item.textContent?.trim()),
        );
      await page.keyboard.press("Shift+Tab");
      assert.equal(
        await strip.evaluate((list) => list.matches(":focus-within")),
        false,
        "Shift+Tab leaves the Agent tabs in one step",
      );
      await page.keyboard.press("Tab");
      assert.equal(await hasFocus(tab), true, "Tab returns to the selected Channels tab");
      assert.deepEqual(stops, ["Repositories"]);
      assert.equal(pathRequests(requests, "GET", permissionsPath).length, 11);
      assert.deepEqual(nonAuthWriteRequests(requests), []);
    });
  }

  // A version snapshot cannot be edited, so its Slack card offers no setup step: a reader of a
  // v1 without Slack was told to provide the tokens (finding 2455). The Dedicated draft still
  // asks; an Embedded one cannot have channels, so it does not (finding D708).
  test("A version snapshot's Slack card shows no setup hint", async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Snapshot Slack hint");
    const agent: unknown = await fixture.createAgent(
      namespace.id,
      "Snapshot Agent",
      nativeValues("snapshot", { harnessId: "codex" }),
      { executionMode: "dedicated" },
    );
    assertAgent(agent);
    const { revision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
      namespace.id,
      agent.id,
    );
    assertRecord(revision);
    const { page } = await newPage(t, fixture, { browser });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "channels"));
    const card = page.locator(".channel-card").filter({ hasText: "Slack" });
    await card.getByText("Not configured").first().waitFor();
    assert.equal(await card.getByText(SLACK_SETUP_HINT, { exact: true }).count(), 0);
    await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "channels").href);
    await page.locator(".channel-card").getByText(SLACK_SETUP_HINT, { exact: true }).waitFor();
  });

  // A save with nothing changed wrote the same settings as a new Configuration generation and
  // said "Channels saved." (finding 2482). A Source picked back or a box checked back is no change.
  test("Edit Slack keeps Save disabled until something changes", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Slack no-op save",
    );
    const app = (await enroll("No-op Slack app token", "xapp")).source;
    const spare = (await enroll("Spare Slack app token", "xapp")).source;
    const botBindings = await slackTokenBindings(enroll, "No-op", ["bot"]);
    const { agent } = await createSlackAgent(fixture, namespace, {
      name: "Slack No-op Agent",
      slug: "slack-noop",
      slack: { channels: { CNOOP123: { requireMention: true, users: ["*"] } } },
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        ...botBindings,
      },
    });
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);
    await openDraft(page, fixture, agent, "Slack No-op Agent");
    requests.length = 0;
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    const save = dialog.getByRole("button", { name: "Save configuration", exact: true });
    const bot = dialog.getByLabel("Slack bot token", { exact: true });
    const boundBot = botBindings.SLACK_BOT_TOKEN!.source.id;
    await waitForInputValue(bot, boundBot);
    assert.equal(await save.isDisabled(), true);
    // A Source picked and then picked back is no change.
    await dialog.getByLabel("Slack app token", { exact: true }).selectOption(spare.id);
    await waitForEnabled(save);
    await dialog.getByLabel("Slack app token", { exact: true }).selectOption(app.id);
    assert.equal(await save.isDisabled(), true);
    // A box changed and changed back.
    const mention = dialog.getByLabel("Require a mention", { exact: true });
    await mention.uncheck();
    await waitForEnabled(save);
    await mention.check();
    assert.equal(await save.isDisabled(), true);
    // Only directory lookups, which read Slack names, were sent.
    assert.deepEqual(
      nonAuthWriteRequests(requests).filter(
        (request) => !request.path.endsWith("/channel-directory/lookup"),
      ),
      [],
    );
    const configuration: unknown = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assertRecord(configuration);
    const configurationData = configuration.data;
    assertRecord(configurationData);
    assert.equal(configurationData.generation, 1);
  });

  // A DM policy changed and changed back is no change either, though leaving Open cleared its
  // wildcard sender list: the editor made that change itself, not the reader (finding 1509).
  test("Edit Slack keeps Save disabled after a DM policy is changed back", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Slack DM no-op save",
    );
    const bindings = await slackTokenBindings(enroll, "DM no-op");
    const { agent } = await createSlackAgent(fixture, namespace, {
      name: "Slack DM No-op Agent",
      slug: "slack-dm-noop",
      slack: { dmPolicy: "open", allowFrom: ["*"] },
      secretBindings: bindings,
    });
    const { page } = await newPage(t, fixture, { browser });
    await openDraft(page, fixture, agent, "Slack DM No-op Agent");
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    const save = dialog.getByRole("button", { name: "Save configuration", exact: true });
    await waitForInputValue(
      dialog.getByLabel("Slack bot token", { exact: true }),
      bindings.SLACK_BOT_TOKEN!.source.id,
    );
    assert.equal(await save.isDisabled(), true);
    const policy = dialog.getByLabel("Direct-message policy", { exact: true });
    await policy.selectOption("allowlist");
    await waitForEnabled(save);
    await policy.selectOption("open");
    assert.equal(await save.isDisabled(), true);
  });

  test("Channel drawer round trips existing Slack everyone channel access", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Slack everyone access",
    );
    const { agent, slack } = await createSlackAgent(fixture, namespace, {
      name: "Slack Everyone Agent",
      slug: "slack-everyone",
      slack: {
        dmPolicy: "allowlist",
        groupPolicy: "allowlist",
        allowFrom: ["UDM123"],
        channels: { CEVERY123: { requireMention: true, users: ["*"], allowBots: "mentions" } },
      },
      secretBindings: await slackTokenBindings(enroll, "Everyone"),
    });
    const { page } = await newPage(t, fixture, { browser });

    await openDraft(page, fixture, agent, "Slack Everyone Agent");
    await page.getByRole("button", { name: "Edit Slack" }).click();
    let dialog = page.getByRole("dialog", { name: "Edit Slack" });
    await setDirectorySelection(
      dialog.getByRole("combobox", { name: "Channels", exact: true }),
      "CEVERY123, CSECOND123",
    );
    const allowedUsers = dialog.getByRole("combobox", {
      name: "Allowed people in these channels",
      exact: true,
    });
    const allowEveryone = dialog.getByLabel("Who can use the agent in these channels?");
    assert.equal(await allowEveryone.inputValue(), "everyone");
    assert.equal(await allowedUsers.isVisible(), false);
    await dialog.getByLabel("Require a mention", { exact: true }).uncheck();
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(`/configurations/${agent.configurationId}`),
    );
    await page.getByRole("button", { name: "Save configuration", exact: true }).click();
    assert.equal((await saved).status(), 200);
    // The PATCH answer reaches the test before the page has closed the drawer and rebuilt the
    // tab. A click begun then can pass Playwright's enabled check on the old card's Edit Slack
    // under the open drawer and land after the save disabled it: no drawer opens (finding 2282).
    // The status comes with the rebuilt tab.
    await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();

    const configuration: unknown = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );

    assertRecord(configuration);
    const configurationData = configuration.data;
    assertRecord(configurationData);
    const configurationDataValues = configurationData.values;
    assertRecord(configurationDataValues);
    const configurationDataValuesChannels = configurationDataValues.channels;
    assertRecord(configurationDataValuesChannels);
    assert.deepEqual(configurationDataValuesChannels.slack, {
      ...slack,
      channels: {
        CEVERY123: { requireMention: false, users: ["*"], allowBots: "mentions" },
        CSECOND123: { requireMention: false, users: ["*"] },
      },
    });

    await page.getByRole("button", { name: "Edit Slack" }).click();
    dialog = page.getByRole("dialog", { name: "Edit Slack" });
    assert.equal(
      await dialog.getByLabel("Who can use the agent in these channels?").inputValue(),
      "everyone",
    );
    assert.equal(
      await dialog
        .getByRole("combobox", { name: "Allowed people in these channels", exact: true })
        .isVisible(),
      false,
    );
    assert.equal(await dialog.getByLabel("Require a mention", { exact: true }).isChecked(), false);
  });

  test("Channel drawer refuses to keep a channel enabled for an Embedded Agent", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Embedded Slack",
    );
    // An Embedded OpenClaw Agent whose Configuration was then given an enabled Slack channel: the
    // Configuration API accepts it, while the Agent cannot serve it (Agent save and deploy refuse).
    const values: unknown = nativeValues("embedded-slack");
    assertRecord(values);
    const agent: unknown = await fixture.createAgent(namespace.id, "Embedded Slack Agent", values);
    assertAgent(agent);
    assert.equal(agent.executionMode, "embedded");
    await fixture.updateConfiguration(
      namespace.id,
      agent.configurationId,
      {
        ...values,
        channels: {
          slack: {
            enabled: true,
            mode: "socket",
            appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
            botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
          },
        },
      },
      { secretBindings: await slackTokenBindings(enroll, "Embedded") },
    );
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);

    await openDraft(page, fixture, agent, "Embedded Slack Agent");
    await page.getByRole("button", { name: "Edit Slack" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Slack" });
    await dialog.getByLabel("Require a mention", { exact: true }).uncheck();
    await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
    // A refusal is a danger alert (finding 2006), and nothing is written.
    const refusal = dialog.getByText("Channels require Dedicated execution.", { exact: true });
    await refusal.waitFor();
    assert.deepEqual(await statusTone(refusal), {
      className: "status",
      tone: "danger",
      role: "alert",
    });
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });

  // Only a grant whose answer is lost or failed (5xx) leaves its outcome unknown; a refusal is
  // known (the member case below, finding 1920).
  // The feedback line takes its tone before its text, so a refusal's text arrives in an alert
  // and a later Source choice turns it back to a warning before clearing it (finding 2015).
  test("Changing a Slack Source clears the previous save refusal", async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Slack save refusal",
    );
    const botSource = (await enroll("Slack bot token", "xoxb")).source;
    const appSource = (await enroll("Slack app token", "xapp")).source;
    const otherAppSource = (await enroll("Other Slack app token", "xapp")).source;
    const { agent } = await createSlackAgent(fixture, namespace, {
      name: "Slack save refusal Agent",
      slug: "slack-save-refusal",
      slack: { channels: { CTONEORDER123: { requireMention: true } } },
      secretBindings: {
        SLACK_BOT_TOKEN: { source: botSource.ref, delivery: { type: "env" } },
      },
    });
    const { page } = await newPage(t, fixture, { browser });
    const configurationPath = `**/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    await failMethod(
      page,
      configurationPath,
      "PATCH",
      apiErrorResponse(403, "FORBIDDEN", "masked Configuration denial", {
        requestId: "req_00000000-0000-4000-8000-000000002015",
      }),
    );
    await openDraft(page, fixture, agent, "Slack save refusal Agent", "credentials");
    await page.getByLabel("Slack app token", { exact: true }).selectOption(appSource.id);
    await page.getByRole("button", { name: "Save channel credentials" }).click();
    const refusal = page.locator(".channel-secrets > p.status[role=alert][data-tone=danger]");
    await refusal.filter({ hasText: "req_00000000-0000-4000-8000-000000002015" }).waitFor();
    await page.getByLabel("Slack app token", { exact: true }).selectOption(otherAppSource.id);
    await refusal.waitFor({ state: "hidden" });
  });
});

for (const [name, access] of [
  [
    "explicit sender-only access without a Team map",
    { groupPolicy: "allowlist", groupAllowFrom: [teamsMemberId], teams: {} },
  ],
  ["inherited sender-only access without a Team map", { allowFrom: [teamsMemberId] }],
  [
    "approver IDs alongside open personal messages",
    {
      dmPolicy: "open",
      allowFrom: ["*", teamsMemberId],
      groupPolicy: "disabled",
    },
  ],
  [
    "conversation grants alongside individual senders",
    {
      dmPolicy: "disabled",
      groupAllowFrom: [teamsMemberId, `msteams:conversation:${teamsNativeId}`],
      teams: { [teamsNativeId]: { channels: { [teamsNativeId]: {} } } },
    },
  ],
  // The picker has one row for this channel and cannot choose between two saved policies.
  [
    "two keys for the same channel",
    {
      dmPolicy: "disabled",
      groupAllowFrom: ["*"],
      teams: {
        [teamsNativeId]: {
          channels: {
            [teamsNativeId]: {},
            [`msteams:${teamsNativeId}`]: { tools: { deny: ["write"] } },
          },
        },
      },
    },
  ],
  // Channels inherit `*` while personal messages stay disabled. Saving the editor's personal
  // list would drop `*` and change who reaches the channels or the bot.
  [
    "a wildcard personal list without Open personal messages",
    {
      dmPolicy: "disabled",
      allowFrom: ["*"],
      groupPolicy: "allowlist",
      teams: { [teamsNativeId]: { channels: { [teamsNativeId]: { requireMention: true } } } },
    },
  ],
] as const) {
  test(`Teams editor preserves native ${name}`, async (t) => {
    const { fixture, namespace } = await createSlackSourceConsoleFixture(
      t,
      "Native Teams sender access",
      {
        channelDrivers: createChannelProviders(),
      },
    );
    const teams = {
      enabled: true,
      appId: teamsDirectoryContext.appId,
      tenantId: teamsDirectoryContext.tenantId,
      appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
      authType: "secret",
      dmPolicy: "allowlist",
      ...access,
    };
    const agent = await fixture.createAgent(
      namespace.id,
      "Native Teams Agent",
      nativeValues("native-teams-senders", { harnessId: "codex", channels: { msteams: teams } }),
      { executionMode: "dedicated" },
    );
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    await openDraft(page, fixture, agent, "Native Teams Agent");

    // The limited editor cannot represent these native policies, so it must not offer a
    // save that would change who reaches the channels or the bot.
    const edit = page.getByRole("button", { name: "Edit Microsoft Teams", exact: true });
    await edit.waitFor();
    assert.equal(await edit.isDisabled(), true);
    await revealNativeConfiguration(page, "Microsoft Teams native configuration");
    assert.deepEqual(JSON.parse((await page.locator(".channel-native pre").textContent())!), teams);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    const saved = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assert.equal(saved.data.generation, 1);
    assert.deepEqual(saved.data.values.channels.msteams, teams);
  });
}

test("Teams editor shows channel access inherited from personal access and keeps it inherited on unrelated edits", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Teams inherited channel access",
    {
      channelDrivers: createChannelProviders(),
    },
  );
  const team = "19:team@thread.tacv2";
  const channelId = "19:general@thread.tacv2";
  // No groupAllowFrom: native Teams admits the allowFrom senders in these channels too.
  const teams = {
    enabled: true,
    appId: teamsDirectoryContext.appId,
    tenantId: teamsDirectoryContext.tenantId,
    appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
    authType: "secret",
    dmPolicy: "allowlist",
    allowFrom: [teamsUser("1")],
    groupPolicy: "allowlist",
    requireMention: true,
    teams: { [team]: { channels: { [channelId]: { requireMention: true } } } },
  };
  const agent = await fixture.createAgent(
    namespace.id,
    "Inherited Teams Agent",
    // Native Teams treats an empty groupAllowFrom like an absent one, and so does the editor. The
    // first save below leaves it absent.
    nativeValues("teams-inherited", {
      harnessId: "codex",
      channels: { msteams: { ...teams, groupAllowFrom: [] } },
    }),
    { executionMode: "dedicated", secretBindings: await teamsPasswordBinding(enroll) },
  );
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture);
  await openDraft(page, fixture, agent, "Inherited Teams Agent");
  // A same-document history entry, so Back and Forward can retain and restore the drawer draft.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  const openEditor = async () => {
    await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
    await dialog.waitFor();
    return dialog;
  };
  const save = async (dialog: Awaited<ReturnType<typeof openEditor>>) => {
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(`/configurations/${agent.configurationId}`),
    );
    await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
    assert.equal((await saved).status(), 200);
    return (await fixture.request("GET", path)).data.values.channels.msteams;
  };

  const channelPeople = (dialog: Awaited<ReturnType<typeof openEditor>>) =>
    dialog.getByLabel("Allowed people in these channels", { exact: true });
  const personalPeople = (dialog: Awaited<ReturnType<typeof openEditor>>) =>
    dialog.getByLabel("Allowed people in personal messages", { exact: true });
  const accessHint = (dialog: Awaited<ReturnType<typeof openEditor>>, text: string) =>
    dialog.locator("#msteams-channel-access-hint").filter({ hasText: text });
  const inherited = "Uses the personal-message list.";

  // The editor shows who can actually post in the channels, not an empty list.
  let dialog = await openEditor();
  assert.equal(await dialog.locator("#msteams-group-users").inputValue(), teamsUser("1"));
  assert.equal(await dialog.locator("#msteams-channel-access").inputValue(), "selected");
  await accessHint(dialog, inherited).waitFor();
  // Editing the personal list changes the inherited channel list with it.
  await setDirectorySelection(personalPeople(dialog), [teamsUser("1"), teamsUser("2")].join(", "));
  assert.equal(
    await dialog.locator("#msteams-group-users").inputValue(),
    [teamsUser("1"), teamsUser("2")].join(", "),
  );
  // An unrelated edit saves without writing a separate channel list.
  await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(sharePointSiteId);
  // Leaving and returning restores the draft by replaying each field; that replay is not a
  // channel access change.
  await page.goBack();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  await page.goForward();
  await dialog.waitFor();
  assert.equal(
    await dialog.getByLabel("SharePoint site ID", { exact: true }).inputValue(),
    sharePointSiteId,
  );
  await accessHint(dialog, inherited).waitFor();
  let saved = await save(dialog);
  assert.equal(saved.sharePointSiteId, sharePointSiteId);
  assert.deepEqual(saved.allowFrom, [teamsUser("1"), teamsUser("2")]);
  assert.equal(Object.hasOwn(saved, "groupAllowFrom"), false);

  // Opening personal messages to everyone does not open the inherited channels too: channel
  // access keeps its people and becomes a separate setting.
  dialog = await openEditor();
  await dialog.locator("#msteams-dm-policy").selectOption("open");
  await accessHint(dialog, "Channel access is now set separately").waitFor();
  assert.equal(await dialog.locator("#msteams-channel-access").inputValue(), "selected");
  assert.equal(
    await dialog.locator("#msteams-group-users").inputValue(),
    [teamsUser("1"), teamsUser("2")].join(", "),
  );
  saved = await save(dialog);
  assert.deepEqual(saved.allowFrom, ["*"]);
  assert.deepEqual(saved.groupAllowFrom, [teamsUser("1"), teamsUser("2")]);
  // Back to the previous native state for the explicit-change case below.
  const reset = await fixture.request("PATCH", path, {
    body: {
      values: {
        ...(await fixture.request("GET", path)).data.values,
        channels: {
          msteams: { ...teams, allowFrom: [teamsUser("1"), teamsUser("2")], sharePointSiteId },
        },
      },
    },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(Object.hasOwn(reset.data.values.channels.msteams, "groupAllowFrom"), false);
  await page.reload();
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).waitFor();

  // Changing the channel people sets channel access separately from then on.
  dialog = await openEditor();
  await setDirectorySelection(channelPeople(dialog), teamsUser("2"));
  assert.equal(await accessHint(dialog, inherited).count(), 0);
  // Another editor saves the same people through inheritance. The explicit choice still differs.
  await setDirectorySelection(personalPeople(dialog), teamsUser("2"));
  const concurrent = structuredClone(reset.data.values);
  concurrent.channels.msteams.allowFrom = [teamsUser("2")];
  assert.equal(
    (
      await fixture.request("PATCH", path, {
        body: { values: concurrent, expectedGeneration: reset.data.generation },
      })
    ).status,
    200,
  );
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.getByRole("button", { name: "Reload draft", exact: true }).click();
  await dialog.waitFor();
  assert.equal(await accessHint(dialog, inherited).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Save configuration" }).isEnabled(), true);
  await setDirectorySelection(personalPeople(dialog), teamsUser("1"));
  saved = await save(dialog);
  assert.deepEqual(saved.groupAllowFrom, [teamsUser("2")]);
  assert.deepEqual(saved.allowFrom, [teamsUser("1")]);
});

test("Teams editor persists separate personal and channel access with an app password Credential Source binding", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Teams channels",
    {
      channelDrivers: createChannelProviders(),
    },
  );
  const { source: password, secret: passwordValue } = await enroll("Teams app password", "teams");
  const agent = await fixture.createAgent(
    namespace.id,
    "Teams Agent",
    nativeValues("teams", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const { page } = await newPage(t, fixture);
  await openDraft(page, fixture, agent, "Teams Agent");
  await page.getByRole("button", { name: "Configure Microsoft Teams" }).click();
  const dialog = page.getByRole("dialog", { name: "Configure Microsoft Teams" });
  // A new configuration has personal messages off, so no personal list is shown to inherit from.
  assert.equal(await dialog.locator("#msteams-channel-access-hint").textContent(), "");
  await dialog.getByLabel("App ID", { exact: true }).fill(teamsDirectoryContext.appId);
  await dialog.getByLabel("Tenant ID", { exact: true }).fill(teamsDirectoryContext.tenantId);
  await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(`  ${sharePointSiteId}  `);
  await dialog.getByLabel("Teams app password", { exact: true }).selectOption(password.id);
  await dialog.getByLabel("Team ID or link", { exact: true }).fill(teamsNativeId);
  await setDirectorySelection(dialog.getByLabel("Channels", { exact: true }), teamsNativeId);
  await dialog.locator("#msteams-channel-access").selectOption("everyone");
  await dialog.locator("#msteams-dm-policy").selectOption("allowlist");
  await setDirectorySelection(
    dialog.getByLabel("Allowed people in personal messages", { exact: true }),
    teamsMemberId,
  );
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByText(/Configuration .*generation 2/).waitFor();
  const saved = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(saved.status, 200);
  assert.equal(saved.data.values.channels.msteams.sharePointSiteId, sharePointSiteId);
  // The Driver refuses Teams without this setting, so the editor writes it for a new bot.
  assert.equal(saved.data.values.channels.msteams.authType, "secret");
  assert.equal(saved.data.values.channels.msteams.dmPolicy, "allowlist");
  assert.deepEqual(saved.data.values.channels.msteams.allowFrom, [teamsMemberId]);
  assert.equal(saved.data.values.channels.msteams.groupPolicy, "allowlist");
  assert.deepEqual(saved.data.values.channels.msteams.groupAllowFrom, ["*"]);
  assert.deepEqual(saved.data.values.channels.msteams.teams, {
    [teamsNativeId]: { channels: { [teamsNativeId]: { requireMention: true } } },
  });
  assert.deepEqual(saved.data.secretBindings.MSTEAMS_APP_PASSWORD, {
    source: password.ref,
    delivery: { type: "env" },
  });
  assert.equal(saved.data.values.plugins.entries.msteams.enabled, true);
  // The Source value stays in TokenService; the page shows only its metadata.
  await expectNoText(page, passwordValue);
  // Disabling channel conversations and clearing file storage must retain
  // the independent personal allowlist across editor saves.
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
  let edit = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
  assert.equal(
    await edit.getByLabel("SharePoint site ID", { exact: true }).inputValue(),
    sharePointSiteId,
  );
  await edit.getByLabel("Enable channel conversations", { exact: true }).uncheck();
  await edit.getByRole("button", { name: "Save configuration", exact: true }).click();
  await edit.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
  edit = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
  assert.equal(
    await edit.getByLabel("SharePoint site ID", { exact: true }).inputValue(),
    sharePointSiteId,
  );
  await edit.getByLabel("SharePoint site ID", { exact: true }).fill("");
  assert.equal(
    await edit.getByLabel("Enable channel conversations", { exact: true }).isChecked(),
    false,
  );
  await edit.getByRole("button", { name: "Save configuration", exact: true }).click();
  await edit.waitFor({ state: "hidden" });
  const personalOnly = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(Object.hasOwn(personalOnly.data.values.channels.msteams, "sharePointSiteId"), false);
  assert.equal(personalOnly.data.values.channels.msteams.groupPolicy, "disabled");
  assert.equal(personalOnly.data.values.channels.msteams.dmPolicy, "allowlist");
  assert.deepEqual(
    personalOnly.data.values.channels.msteams.allowFrom,
    saved.data.values.channels.msteams.allowFrom,
  );
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const credentialsPassword = page.getByLabel("Teams app password", { exact: true });
  await credentialsPassword.waitFor();
  assert.equal(await credentialsPassword.isDisabled(), false);
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();

  // An imported Teams draft can need its first binding, not only a replacement.
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const beforeUnbind = await fixture.request("GET", path);
  assert.equal(
    (
      await fixture.request("PATCH", path, {
        body: {
          values: beforeUnbind.data.values,
          secretBindings: {},
          expectedGeneration: beforeUnbind.data.generation,
        },
      })
    ).status,
    200,
  );
  await page.reload();
  await page.getByLabel("Teams app password", { exact: true }).waitFor();
  await page.getByLabel("Teams app password", { exact: true }).selectOption(password.id);
  await page.getByRole("button", { name: "Save channel credentials", exact: true }).click();
  await page.getByText(CHANNEL_SECRETS_SAVED_DEPLOY).waitFor();
  const rebound = await fixture.request("GET", path);
  assert.deepEqual(rebound.data.secretBindings.MSTEAMS_APP_PASSWORD, {
    source: password.ref,
    delivery: { type: "env" },
  });
});

// Real Console/Fastify/OCC/Drivers and HTTP Microsoft protocol fixture: not live RSC proof. The
// shared directory field's search, paging and keyboard mechanics are covered by the Slack cases.
test("Teams directory selects names, saves native IDs and preserves manual entry after consent denial", async (t) => {
  const provider = await teamsDirectoryProvider(t);
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Teams directory UI",
    { channelDrivers: createChannelProviders(undefined, { request: provider.request }) },
  );
  // Engineering is beyond the Graph pages one lookup reads, so reaching it needs the lookup's
  // cursor, which the Teams Driver binds to the same app, tenant and Team.
  const channelPages = [
    ["general", "General"],
    ["design", "Design"],
    ["marketing", "Marketing"],
    ["engineering", "Engineering"],
  ];
  for (const [index, [id, name]] of channelPages.entries()) {
    provider.routes.set(`${provider.path}/channels${index ? `?page-${index}` : ""}`, {
      body: {
        value: [{ id: `19:${id}@thread.tacv2`, displayName: name!, membershipType: "standard" }],
        ...(index + 1 < channelPages.length
          ? {
              "@odata.nextLink": `https://graph.microsoft.com${provider.path}/channels?$skiptoken=page-${index + 1}`,
            }
          : {}),
      },
    });
  }
  const { source: password, secret: passwordValue } = await enroll("Teams password", "teams");
  const agent = await fixture.createAgent(
    namespace.id,
    "Teams directory Agent",
    nativeValues("teams-directory", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const { page } = await newPage(t, fixture);
  const lookups: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/channel-directory/lookup")) {
      lookups.push(request.postDataJSON());
    }
  });
  await openDraft(page, fixture, agent, "Teams directory Agent");
  await page.getByRole("button", { name: "Configure Microsoft Teams" }).click();
  const dialog = page.getByRole("dialog", { name: "Configure Microsoft Teams" });
  await dialog.getByLabel("App ID", { exact: true }).fill(teamsDirectoryContext.appId);
  await dialog.getByLabel("Tenant ID", { exact: true }).fill(teamsDirectoryContext.tenantId);
  await dialog.getByLabel("Teams app password", { exact: true }).selectOption(password.id);
  // A group UUID must be resolved to the bot's native Team ID before saving.
  await dialog.getByLabel("Team ID or link", { exact: true }).fill(teamsDirectoryContext.teamId);
  const channels = dialog.getByLabel("Channels", { exact: true });
  const channelIds = dialog.locator("#msteams-channel-ids");
  await channels.fill("general");
  await dialog.getByRole("option", { name: /General/ }).click();
  assert.equal(await channelIds.inputValue(), "19:general@thread.tacv2");
  // Pointer selection keeps focus in the search box, so no browser closes the panel first.
  assert.equal(await hasFocus(channels), true);
  await channels.fill("engineering");
  await dialog.getByRole("button", { name: "Next page", exact: true }).click();
  await dialog.getByRole("option", { name: /Engineering/ }).click();
  const selectedChannels = "19:general@thread.tacv2, 19:engineering@thread.tacv2";
  assert.equal(await channelIds.inputValue(), selectedChannels);
  await dialog.getByLabel("Allowed people in these channels", { exact: true }).fill("alex");
  await dialog.getByRole("option", { name: /Alex Chen/ }).click();
  assert.equal(await dialog.locator("#msteams-group-users").inputValue(), teamsMemberId);
  await dialog.locator("#msteams-dm-policy").selectOption("allowlist");
  await dialog.getByLabel("Allowed people in personal messages", { exact: true }).fill("alex");
  await dialog.getByRole("option", { name: /Alex Chen/ }).click();
  assert.equal(await dialog.locator("#msteams-dm-users").inputValue(), teamsMemberId);
  // Every lookup names the Team by its group UUID, with the app and tenant it searches as.
  assert.ok(lookups.length > 0);
  for (const body of lookups) {
    assert.equal(body.provider, "msteams");
    assert.deepEqual(body.context, teamsDirectoryContext);
  }
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await dialog.waitFor({ state: "hidden" }).catch(async (error) => {
    throw new Error(`${error.message} ${await dialog.getByRole("alert").allTextContents()}`);
  });
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const saved = await fixture.request("GET", path);
  assert.deepEqual(saved.data.values.channels.msteams.teams, {
    "19:general@thread.tacv2": {
      channels: {
        "19:general@thread.tacv2": { requireMention: true },
        "19:engineering@thread.tacv2": { requireMention: true },
      },
    },
  });
  assert.deepEqual(saved.data.values.channels.msteams.groupAllowFrom, [teamsMemberId]);
  assert.deepEqual(saved.data.values.channels.msteams.allowFrom, [teamsMemberId]);
  assert.doesNotMatch(
    JSON.stringify(saved.body),
    /opaque-membership-id|synthetic-graph-access-token/,
  );
  assert.equal(JSON.stringify(saved.body).includes(passwordValue), false);

  // Reopening with the Team link resolves every saved native ID to its name.
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
  const reopened = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
  await reopened.getByLabel("Team ID or link", { exact: true }).fill(teamsLink);
  for (const [id, name] of [
    ["msteams-channel-ids", "General"],
    ["msteams-group-users", "Alex Chen"],
    ["msteams-dm-users", "Alex Chen"],
  ]) {
    await reopened
      .locator(`#${id}`)
      .locator("..")
      .locator(".channel-directory-chip")
      .getByText(name!, { exact: true })
      .first()
      .waitFor();
  }
  // A delayed answer for the previous Team must not label people after the Team changes.
  let release!: () => void;
  let started!: () => void;
  let completed!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const received = new Promise<void>((resolve) => {
    started = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    completed = resolve;
  });
  provider.routes.set(`${provider.path}/members`, {
    body: {
      value: [{ id: "old-membership", userId: teamsMemberId, displayName: "Former Team person" }],
    },
    wait,
    started,
    completed,
  });
  await reopened.getByLabel("Allowed people in these channels", { exact: true }).fill("former");
  await received;
  await reopened.getByLabel("Team ID or link", { exact: true }).fill("19:another@thread.tacv2");
  release();
  await finished;
  await assert.rejects(
    reopened.getByText("Former Team person").waitFor({ state: "visible", timeout: 300 }),
    /Timeout/,
  );
  assert.equal(await reopened.locator("#msteams-group-users").inputValue(), teamsMemberId);
  await reopened.getByRole("button", { name: "Cancel", exact: true }).click();

  // Consent loss cannot erase IDs or force tenant-wide directory permission.
  provider.routes.set(`${provider.path}/members`, {
    status: 403,
    body: { error: { code: "Forbidden" } },
  });
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
  await edit.getByLabel("Team ID or link", { exact: true }).fill(teamsLink);
  await edit.getByLabel("Allowed people in these channels", { exact: true }).fill("alex");
  await edit
    .getByText(/Directory consent is missing/)
    .first()
    .waitFor();
  assert.equal(await edit.locator("#msteams-group-users").inputValue(), teamsMemberId);
  // A Bot Framework delivery target cannot grant sender access. Entra IDs work without consent.
  const people = edit.getByLabel("Allowed people in personal messages", { exact: true });
  await setDirectorySelection(people, "29:manual-external-person");
  assert.equal(await edit.locator("#msteams-dm-users").inputValue(), "");
  await setDirectorySelection(people, teamsUser("7"));
  await edit.getByRole("button", { name: "Save configuration" }).click();
  await edit.waitFor({ state: "hidden" });
  const manual = await fixture.request("GET", path);
  assert.deepEqual(manual.data.values.channels.msteams.allowFrom, [teamsUser("7")]);
});

for (const [scenario, teamId, lookup, channelId = teamsNativeId] of [
  ["after lookup", teamsDirectoryContext.teamId, 200],
  ["without directory consent", teamsDirectoryContext.teamId, 403],
  ["with a prefixed Team ID", `msteams:${teamsNativeId}`, undefined],
  ["after pasting the same Team's link", `teams:conversation:${teamsNativeId}`, 200],
  ["with no selected channels", teamsNativeId, undefined, null],
  [
    "after reselecting a prefixed channel",
    teamsDirectoryContext.teamId,
    200,
    `msteams:conversation:${teamsNativeId}`,
  ],
] as const) {
  test(`Teams keeps saved tool rules ${scenario}`, async (t) => {
    const provider = await teamsDirectoryProvider(t);
    if (lookup === 403) {
      provider.routes.set(`${provider.path}/channels`, {
        status: 403,
        body: { error: { code: "Forbidden" } },
      });
    }
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      "Teams policy",
      {
        channelDrivers: createChannelProviders(undefined, { request: provider.request }),
      },
    );
    // The API can store a different Team key than the native ID returned by Graph.
    const teams = {
      [teamId]: {
        tools: { deny: ["exec"] },
        channels: channelId
          ? { [channelId]: { requireMention: true, tools: { deny: ["write"] } } }
          : {},
      },
    };
    const msteams = {
      enabled: true,
      appId: teamsDirectoryContext.appId,
      tenantId: teamsDirectoryContext.tenantId,
      appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
      authType: "secret",
      groupPolicy: channelId ? "allowlist" : "disabled",
      groupAllowFrom: ["*"],
      teams,
    };
    const agent = await fixture.createAgent(
      namespace.id,
      "Teams policy Agent",
      nativeValues("teams-policy", { harnessId: "codex", channels: { msteams } }),
      { executionMode: "dedicated", secretBindings: await teamsPasswordBinding(enroll) },
    );
    const { page } = await newPage(t, fixture);
    await openDraft(page, fixture, agent, "Teams policy Agent");
    await page.getByRole("button", { name: "Edit Microsoft Teams" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Microsoft Teams" });
    if (lookup === 200 && teamId !== teamsDirectoryContext.teamId) {
      await dialog.getByLabel("Team ID or link", { exact: true }).fill(teamsLink);
    }
    if (channelId && channelId !== teamsNativeId) {
      // The directory returns the bare ID, but this is still the same restricted channel.
      const channels = dialog.getByLabel("Channels", { exact: true });
      await setDirectorySelection(channels, "");
      await channels.fill("general");
      await dialog.getByRole("option", { name: /General/ }).click();
    } else if (lookup !== undefined) {
      await dialog
        .getByText(lookup === 200 ? /^General$/ : /Directory consent is missing/)
        .waitFor();
    }
    if (lookup === 403) {
      // Without a directory match the bare ID cannot prove this is the same Team.
      // The operator can restore the saved UUID without losing the tool rules.
      const team = dialog.getByLabel("Team ID or link", { exact: true });
      await team.fill(teamsNativeId);
      await dialog.getByRole("button", { name: "Save configuration" }).click();
      await dialog.getByText(/keep the saved Team ID/i).waitFor();
      await team.fill(teamId);
    }
    await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(sharePointSiteId);
    await dialog.getByRole("button", { name: "Save configuration" }).click();
    await page.getByText("Channels saved.", { exact: true }).waitFor();
    const saved = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assert.equal(saved.data.values.channels.msteams.sharePointSiteId, sharePointSiteId);
    assert.equal(saved.data.values.channels.msteams.groupPolicy, msteams.groupPolicy);
    assert.deepEqual(saved.data.values.channels.msteams.teams, teams);
  });
}

async function openTeamsPolicy(
  t: TestContext,
  groupPolicy: "allowlist" | "disabled",
  access: OpenClawConfigurationDocument,
) {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Teams channel defaults",
    { channelDrivers: createChannelProviders() },
  );
  const msteams = {
    enabled: true,
    appId: teamsDirectoryContext.appId,
    tenantId: teamsDirectoryContext.tenantId,
    appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
    authType: "secret",
    ...access,
  };
  const defaults = { groupPolicy };
  const agent = await fixture.createAgent(
    namespace.id,
    "Teams defaults Agent",
    nativeValues("teams-defaults", { harnessId: "codex", channels: { defaults, msteams } }),
    { executionMode: "dedicated", secretBindings: await teamsPasswordBinding(enroll) },
  );
  const { page } = await newPage(t, fixture, { browser });
  await openDraft(page, fixture, agent, "Teams defaults Agent");
  const edit = page.getByRole("button", { name: "Edit Microsoft Teams" });
  const dialog = page.getByRole("dialog", { name: "Edit Microsoft Teams" });
  const conversations = dialog.getByLabel("Enable channel conversations");
  const save = async () => {
    await dialog.getByRole("button", { name: "Save configuration" }).click();
    await dialog.waitFor({ state: "hidden" });
    const saved = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    assert.deepEqual(saved.data.values.channels.defaults, defaults);
    return saved.data.values.channels.msteams;
  };
  await edit.click();
  return { dialog, edit, conversations, save };
}

test("Teams inherits disabled channel conversations until the operator enables them", async (t) => {
  const { dialog, edit, conversations, save } = await openTeamsPolicy(t, "disabled", {
    groupAllowFrom: [teamsMemberId],
    teams: { [teamsNativeId]: { channels: { [teamsNativeId]: { requireMention: true } } } },
  });
  // An unrelated edit must not override the shared policy, even with a channel and sender.
  assert.equal(await conversations.isChecked(), false);
  await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(sharePointSiteId);
  const saved = await save();
  assert.equal(saved.sharePointSiteId, sharePointSiteId);
  assert.equal(saved.groupPolicy, undefined);
  await edit.click();
  await conversations.check();
  assert.equal((await save()).groupPolicy, "allowlist");
  await edit.click();
  assert.equal(await conversations.isChecked(), true);
  // Removing the last channel must not turn its sender list into access across Teams.
  await setDirectorySelection(dialog.getByLabel("Channels", { exact: true }), "");
  assert.equal((await save()).groupPolicy, "disabled");
});

test("Teams keeps the inherited allowlist on a site-only edit with no channels", async (t) => {
  const { dialog, edit, conversations, save } = await openTeamsPolicy(t, "allowlist", {
    dmPolicy: "pairing",
    teams: {},
    groupAllowFrom: [],
  });
  assert.equal(await conversations.isChecked(), true);
  await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(sharePointSiteId);
  const saved = await save();
  assert.equal(saved.sharePointSiteId, sharePointSiteId);
  assert.equal(saved.groupPolicy, undefined);
  await edit.click();
  assert.equal(await conversations.isChecked(), true);
  await conversations.uncheck();
  assert.equal((await save()).groupPolicy, "disabled");
});

test("Teams keeps personal senders out of channels when none are selected", async (t) => {
  const { dialog, save } = await openTeamsPolicy(t, "allowlist", { dmPolicy: "pairing" });
  await setDirectorySelection(
    dialog.getByLabel("Allowed people in personal messages", { exact: true }),
    teamsMemberId,
  );
  const saved = await save();
  assert.deepEqual(saved.allowFrom, [teamsMemberId]);
  assert.equal(saved.groupPolicy, "disabled");
});

// Reloading a conflict must not restore channel or sender access another editor revoked.
test("Teams conflict recovery preserves concurrent channel and sender revocations", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Teams concurrent access",
    {
      channelDrivers: createChannelProviders(),
    },
  );
  const team = "19:team@thread.tacv2";
  const channel = (name: string) => `19:${name}@thread.tacv2`;
  const teams = {
    enabled: true,
    appId: teamsDirectoryContext.appId,
    tenantId: teamsDirectoryContext.tenantId,
    appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
    authType: "secret",
    dmPolicy: "allowlist",
    allowFrom: [teamsUser("1"), teamsUser("2")],
    groupPolicy: "allowlist",
    groupAllowFrom: [teamsUser("1"), teamsUser("2")],
    requireMention: true,
    teams: {
      [team]: {
        channels: {
          [channel("keep")]: { requireMention: true },
          [channel("revoke")]: { requireMention: true },
        },
      },
    },
  };
  const agent = await fixture.createAgent(
    namespace.id,
    "Concurrent Teams Agent",
    nativeValues("teams-conflict", { harnessId: "codex", channels: { msteams: teams } }),
    { executionMode: "dedicated", secretBindings: await teamsPasswordBinding(enroll) },
  );
  const { page } = await newPage(t, fixture);
  await openDraft(page, fixture, agent, "Concurrent Teams Agent");
  await page.getByRole("button", { name: "Edit Microsoft Teams", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Microsoft Teams", exact: true });
  await setDirectorySelection(
    dialog.getByLabel("Channels", { exact: true }),
    [channel("keep"), channel("revoke"), channel("add")].join(", "),
  );
  for (const label of ["Allowed people in these channels", "Allowed people in personal messages"]) {
    await setDirectorySelection(
      dialog.getByLabel(label, { exact: true }),
      [teamsUser("1"), teamsUser("2"), teamsUser("3")].join(", "),
    );
  }
  await dialog.getByLabel("SharePoint site ID", { exact: true }).fill(sharePointSiteId);
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const current = (await fixture.request("GET", path)).data;
  const elsewhere = structuredClone(current.values);
  elsewhere.channels.msteams.allowFrom = [teamsUser("1")];
  elsewhere.channels.msteams.groupAllowFrom = [teamsUser("1")];
  delete elsewhere.channels.msteams.teams[team].channels[channel("revoke")];
  assert.equal(
    (
      await fixture.request("PATCH", path, {
        body: { values: elsewhere, expectedGeneration: current.generation },
      })
    ).status,
    200,
  );
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.getByRole("button", { name: "Reload draft", exact: true }).click();
  await dialog
    .getByRole("status")
    .filter({ hasText: "Your edits are applied over the reloaded settings:" })
    .waitFor();
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  const saved = (await fixture.request("GET", path)).data.values.channels.msteams;
  assert.deepEqual(Object.keys(saved.teams[team].channels).sort(), [
    channel("add"),
    channel("keep"),
  ]);
  assert.deepEqual(saved.groupAllowFrom, [teamsUser("1"), teamsUser("3")]);
  assert.deepEqual(saved.allowFrom, [teamsUser("1"), teamsUser("3")]);
  assert.equal(saved.sharePointSiteId, sharePointSiteId);
});
