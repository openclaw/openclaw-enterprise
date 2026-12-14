import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  accessibleDescription,
  apiRequests,
  authorizationDenials,
  createSlackSourceConsoleFixture as sourceConsole,
  detailUrl,
  holdRequests,
  login,
  newPage,
  pathRequests,
  revokeAdministratorGrant,
  setSlackSelection,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import {
  enterManualModel,
  openAdvancedSettings,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import {
  startedFetches,
  trackSettledFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";

function grantExactSourceOperate(
  fixture: Awaited<ReturnType<typeof sourceConsole>>["fixture"],
  namespaceId: string,
  sourceIds: string[],
) {
  const administrator = fixture.policy.roles.find(
    ({ name }) => name === "Installation administrator",
  );
  const administratorBinding = fixture.policy.bindings.find(
    ({ roleId }) => roleId === administrator?.id,
  );
  assert.ok(administratorBinding);
  const roleId = `source-operate-${randomUUID()}`;
  fixture.policy.roles.push({
    id: roleId,
    namespaceId,
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  });
  for (const id of sourceIds) {
    fixture.policy.bindings.push({
      id: `${roleId}-${id}`,
      namespaceId,
      subjectKind: "identity",
      subjectId: administratorBinding.subjectId,
      roleId,
      resourceKind: "credential_source",
      resourceId: id,
    });
  }
}

// The editing steps share one saved Agent and advance its draft from simple to named Slack settings.
test("Edit Slack Channel credentials and Configuration with Credential Sources", async (t) => {
  const { fixture, namespace, enroll } = await sourceConsole(t, "Slack Source UI");

  let botCredential = "";
  const slackDriver = new SlackChannelDriver(
    async (input: URL | Request | string, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      assert.equal(url.origin, "https://slack.com");
      assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${botCredential}`);
      switch (url.pathname) {
        case "/api/auth.test":
          return Response.json({
            ok: true,
            bot_id: "B12345678",
            team_id: "T12345678",
            team: "Fixture workspace",
          });
        case "/api/conversations.list":
          return Response.json({
            ok: true,
            channels: [{ id: "C12345678", name: "platform" }],
            response_metadata: { next_cursor: "" },
          });
        case "/api/conversations.info":
          return Response.json({
            ok: true,
            channel: { id: url.searchParams.get("channel"), name: "platform" },
          });
        case "/api/users.info":
          return Response.json({
            ok: true,
            user: { id: url.searchParams.get("user"), name: "alex" },
          });
        default:
          throw new Error(`Unexpected controlled provider method ${url.pathname}`);
      }
    },
  );
  // The controlled Slack Driver replaces the Installation's bundled Slack provider.
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: slackDriver }]);
  const app = (await enroll("App credential", "xapp")).source;
  const botEnrollment = await enroll("Bot credential");
  const bot = botEnrollment.source;
  botCredential = botEnrollment.secret;
  const replacementEnrollment = await enroll("Replacement bot credential");
  const replacement = replacementEnrollment.source;
  const signing = (await enroll("Signing credential", "synthetic")).source;
  const namedBindings = {
    OPS_APP: { source: app.ref, delivery: { type: "env" } },
    OPS_BOT: { source: replacement.ref, delivery: { type: "env" } },
  };
  const agent = await fixture.createAgent(
    namespace.id,
    "Slack Source operator",
    {
      ...createHarnessConfiguration("openclaw", "gpt-5"),
      channels: {
        slack: {
          enabled: true,
          dmPolicy: "disabled",
          groupPolicy: "allowlist",
          channels: { C12345678: { requireMention: true, users: ["U12345678"] } },
          appToken: "${SLACK_APP_TOKEN}",
          botToken: "${SLACK_BOT_TOKEN}",
        },
      },
    },
    {
      executionMode: "dedicated",
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
      },
    },
  );
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const configurationUrl = fixture.origin + configurationPath;
  const advicePath = `/namespaces/${namespace.id}/agents/${agent.id}/permissions`;
  const adviceUrl = fixture.origin + advicePath;
  const directoryPath = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const configurationWrites = () => pathRequests(requests, "PATCH", configurationPath).length;
  const holdReply = (scenario: TestContext, method: string, url: string) =>
    holdRequests(scenario, page, url, { method, once: true, afterServer: true });
  const deploy = page.getByRole("button", { name: "Deploy new version", exact: true });
  const checking = "Checking access to the saved Credential Sources.";
  async function expectCheckingSources() {
    assert.equal(await deploy.isDisabled(), true);
    assert.equal(await accessibleDescription(deploy), checking);
  }

  const directoryResponse = (predicate: (body: Record<string, unknown>) => boolean) =>
    page.waitForResponse(
      (result) =>
        result.url() === fixture.origin + directoryPath &&
        result.request().method() === "POST" &&
        predicate(result.request().postDataJSON()),
    );
  await t.test(
    "directory uses the selected Source and checks Source and target permissions",
    async () => {
      await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "channels"));
      const editSlack = page.getByRole("button", { name: "Edit Slack", exact: true });
      await editSlack.waitFor();
      assert.equal(
        requests.filter(
          ({ method, path }) =>
            method === "GET" && path === `/namespaces/${namespace.id}/credential-sources`,
        ).length,
        0,
        "a closed Credentials panel does not discover Sources on the Channels tab",
      );
      await editSlack.click();
      const drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
      const browseResponse = directoryResponse((body) => body.query === "platform");
      await drawer.getByRole("combobox", { name: "Channels", exact: true }).fill("platform");
      const browse = await browseResponse;
      assert.equal(browse.status(), 200, await browse.text());
      assert.deepEqual(browse.request().postDataJSON(), {
        provider: "slack",
        sourceId: bot.id,
        kind: "channels",
        query: "platform",
        configurationId: agent.configurationId,
      });
      await drawer.getByRole("option", { name: /#platform.*C12345678/ }).waitFor();

      // Read discovery does not authorize using the selected Source for directory lookup.
      const sourceRestore = revokeAdministratorGrant(fixture, ["operate", "credential_source"]);
      const deniedResponse = directoryResponse((body) => body.query === "denied-source");
      await drawer.getByRole("combobox", { name: "Channels", exact: true }).fill("denied-source");
      const denied = await deniedResponse;
      assert.equal(denied.status(), 403);
      await drawer.getByText(new RegExp(`Credential ?Source.*operate.*${bot.id}`, "i")).waitFor();
      sourceRestore();
      const targetRestore = revokeAdministratorGrant(fixture, ["update", "configuration"]);
      const targetResponse = directoryResponse((body) => body.query === "denied-target");
      await drawer.getByRole("combobox", { name: "Channels", exact: true }).fill("denied-target");
      assert.equal((await targetResponse).status(), 403);
      await drawer
        .getByText(new RegExp(`Configuration.*update.*${agent.configurationId}`, "i"))
        .waitFor();
      targetRestore();
      await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
    },
  );
  await t.test(
    "denied saved binding blocks Disable and unchanged edits but permits replacement",
    async (scenario) => {
      // Give the administrator exact Source operate on app and the replacement, but not the saved bot.
      // The real permission advice must make Disable unavailable and allow replacing only that denied binding.
      grantExactSourceOperate(fixture, namespace.id, [app.id, replacement.id]);
      scenario.after(revokeAdministratorGrant(fixture, ["operate", "credential_source"]));
      await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "channels").href);
      const disable = page.getByRole("button", { name: "Disable Slack", exact: true });
      await page
        .getByText(
          new RegExp(
            `Disabling keeps Slack bot token unchanged.*Credential Source operate.*${bot.id}`,
            "i",
          ),
        )
        .waitFor();
      assert.equal(await disable.isDisabled(), true);
      const auditBefore = authorizationDenials(
        fixture.auditSink,
        "openclaw.channel_directory.lookup",
      ).length;
      const requestsBefore = requests.length;
      // Hold the first real refusal while the saved channel and person name lookups queue.
      // Replacing the denied bot must not let its refusal answer the replacement's lookups.
      const held = await holdReply(scenario, "POST", fixture.origin + directoryPath);
      await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
      assert.equal((await held.requested)?.status(), 403);
      await drawer.getByLabel("Require a mention").setChecked(false);
      const writesBefore = configurationWrites();
      await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
      await drawer
        .getByText(
          new RegExp(
            `This save keeps Slack bot token unchanged.*Credential Source operate.*${bot.id}`,
            "i",
          ),
        )
        .waitFor();
      assert.equal(
        configurationWrites(),
        writesBefore,
        "unchanged denied Source is refused locally with no PATCH",
      );
      const replacementLookup = directoryResponse(
        (body) => body.sourceId === replacement.id && Array.isArray(body.ids),
      );
      botCredential = replacementEnrollment.secret;
      await drawer.getByLabel("Slack bot token", { exact: true }).selectOption(replacement.id);
      held.release();
      assert.equal((await replacementLookup).status(), 200);
      const deniedLookups = requests.slice(requestsBefore).filter(({ method, path, body }) => {
        const lookup = body as { sourceId?: string; ids?: unknown } | null;
        return (
          method === "POST" &&
          path === directoryPath &&
          lookup?.sourceId === bot.id &&
          Array.isArray(lookup.ids)
        );
      });
      assert.equal(deniedLookups.length, 1, "queued saved names share the first Source refusal");
      assert.equal(
        authorizationDenials(fixture.auditSink, "openclaw.channel_directory.lookup").length -
          auditBefore,
        1,
        "the denied Source lookup is audited once",
      );
      // The saved draft arrives first. Keep its receipt and focus when the old denial clears.
      const permissions = await holdReply(scenario, "GET", adviceUrl);
      const channels = page.getByRole("tabpanel", { name: "Channels", exact: true });
      const receipt = channels.getByText("Channels saved.", { exact: true });
      const edit = channels.getByRole("button", { name: "Edit Slack", exact: true });
      const focusedOutcome = receipt.or(edit).and(page.locator(":focus"));
      const [saved] = await Promise.all([
        responseTo(page, "PATCH", configurationUrl),
        drawer.getByRole("button", { name: "Save configuration", exact: true }).click(),
      ]);
      assert.equal(saved.status(), 200);
      const answer = await permissions.requested;
      assert.ok(answer);
      assert.equal(answer.status(), 200);
      const { data } = await answer.json();
      assert.equal(data.configurationSecretsOperate, true);
      assert.deepEqual(data.configurationSecretsOperateDeniedBindings, []);
      await receipt.waitFor();
      await channels.getByText(replacement.id, { exact: true }).waitFor();
      assert.doesNotMatch(await channels.innerText(), /Credential Source operate on/);
      assert.equal(await focusedOutcome.count(), 1);
      assert.equal(
        await channels.getByRole("button", { name: "Disable Slack", disabled: false }).count(),
        0,
      );
      await expectCheckingSources();
      permissions.release();
      await waitForEnabled(disable);
      await waitForEnabled(deploy);
      assert.equal(await receipt.isVisible(), true);
      assert.equal(await focusedOutcome.count(), 1);
      assert.equal(await page.getByText(checking).filter({ visible: true }).count(), 0);
      assert.equal(configurationWrites(), writesBefore + 1);
      const persisted = await fixture.request("GET", configurationPath);
      assert.deepEqual(persisted.data.secretBindings.SLACK_BOT_TOKEN.source, replacement.ref);
    },
  );
  await t.test(
    "named Credential Source pickers share discovery and permit explicit refresh",
    async () => {
      const persisted = await fixture.request("GET", configurationPath);
      // Named Slack fields use the same Source selector and canonical binding through the actual Credentials panel.
      const namedValues = structuredClone(persisted.data.values);
      const {
        appToken: _defaultApp,
        botToken: _defaultBot,
        ...otherSlackSettings
      } = namedValues.channels.slack;
      namedValues.channels.slack = {
        ...otherSlackSettings,
        dmPolicy: "allowlist",
        allowFrom: ["U12345678"],
        accounts: {
          ops: {
            enabled: true,
            appToken: "${OPS_APP}",
            botToken: "${OPS_BOT}",
          },
        },
      };
      const namedPrepared = await fixture.request("PATCH", configurationPath, {
        body: {
          expectedGeneration: persisted.data.generation,
          values: namedValues,
          secretBindings: namedBindings,
        },
      });
      assert.equal(namedPrepared.status, 200);
      // Reload the Channels view to observe the externally staged named-account draft, then use
      // the tab strip rather than a new page load to activate the existing Credentials panel.
      await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "channels").href);
      await page.getByRole("button", { name: "Edit Slack", exact: true }).waitFor();
      const sourceListPath = `/namespaces/${namespace.id}/credential-sources`;
      let sourceListReads = 0;
      // A save in the preceding Channels view can finish its own inventory read as navigation
      // starts. Count only requests made by the Credentials view whose controls are under test.
      page.on("request", (request) => {
        if (
          request.method() === "GET" &&
          request.url() === fixture.origin + sourceListPath &&
          new URL(page.url()).searchParams.get("tab") === "credentials"
        ) {
          sourceListReads += 1;
        }
      });
      await page.getByRole("tab", { name: "Credentials", exact: true }).click();
      await page.getByLabel("OPS_APP", { exact: true }).waitFor();
      await page.getByLabel("OPS_BOT", { exact: true }).waitFor();
      const appSource = page.getByLabel("OPS_APP", { exact: true });
      await appSource.locator(`option[value="${app.id}"]`).waitFor({ state: "attached" });
      assert.equal(
        sourceListReads,
        1,
        "all visible Credential Source pickers share the pending inventory read",
      );
      const refreshed = page.waitForResponse(
        (result) =>
          result.url() === fixture.origin + sourceListPath && result.request().method() === "GET",
      );
      await appSource
        .locator("..")
        .getByRole("button", { name: "Refresh Source list", exact: true })
        .click();
      assert.equal((await refreshed).status(), 200);
      assert.equal(sourceListReads, 2, "explicit refresh issues a new inventory read");
    },
  );
  await t.test(
    "Detail adds a signing reference and carries its Source through reload",
    async (scenario) => {
      await trackSettledFetches(page);
      await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration").href);
      await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
      await openAdvancedSettings(page);
      // A pending generic enrollment loses this destination when the JSON assigns it to Slack.
      const held = await holdReply(
        scenario,
        "POST",
        `${fixture.origin}/namespaces/${namespace.id}/credential-sources`,
      );
      await page.getByLabel("Environment variable", { exact: true }).fill("SLACK_SIGNING_SECRET");
      await page.getByRole("button", { name: "Add binding", exact: true }).click();
      const field = "Credential Source for SLACK_SIGNING_SECRET";
      await page.getByLabel(field, { exact: true }).selectOption("new");
      await page.getByLabel("Source name", { exact: true }).fill("Other signing credential");
      await page.getByLabel("Credential value", { exact: true }).fill(randomUUID());
      await page.getByRole("button", { name: "Create Source", exact: true }).click();
      assert.equal((await held.requested)?.status(), 201);
      const save = page.getByRole("button", { name: "Save Configuration", exact: true });
      assert.equal(await save.isDisabled(), true);
      held.release();
      await page
        .getByRole("dialog", { name: "Create Credential Source" })
        .waitFor({ state: "hidden" });
      const editor = page.getByLabel("Configuration JSON", { exact: true });
      const editedValues = JSON.parse(await editor.inputValue());
      editedValues.channels.slack.accounts.ops.signingSecret = "${SLACK_SIGNING_SECRET}";
      await editor.fill(JSON.stringify(editedValues, null, 2));
      await page.locator("#slack-binding-slack-signing-secret").selectOption(signing.id);
      const current = await fixture.request("GET", configurationPath);
      const otherEditor = await fixture.request("PATCH", configurationPath, {
        body: {
          expectedGeneration: current.data.generation,
          values: editedValues,
          secretBindings: {
            ...current.data.secretBindings,
            SLACK_SIGNING_SECRET: { source: replacement.ref, delivery: { type: "env" } },
          },
        },
      });
      assert.equal(otherEditor.status, 200);
      const patchesBefore = configurationWrites();
      await save.click();
      const reload = page.getByRole("button", { name: "Reload draft", exact: true });
      await reload.waitFor();
      assert.equal(
        configurationWrites(),
        patchesBefore,
        "generation preflight refuses stale save without a PATCH",
      );
      // Reload discovers a binding saved elsewhere. The carried edit must wait for its check.
      const recheck = await holdRequests(scenario, page, adviceUrl, { method: "GET" });
      await reload.click();
      await recheck.requested;
      await reload.waitFor({ state: "hidden" });
      await expectCheckingSources();
      assert.equal(await save.isDisabled(), true);
      recheck.release();
      await page
        .getByText("Your edits are applied over the reloaded Configuration.", { exact: false })
        .waitFor();
      const carried = page.locator("#slack-binding-slack-signing-secret");
      await carried
        .locator("..")
        .getByText("Listing confirms read access", { exact: false })
        .waitFor();
      await carried.locator(`option[value="${signing.id}"]`).waitFor({ state: "attached" });
      assert.equal(
        await carried.inputValue(),
        signing.id,
        "staged Source A remains visible after Source B was saved elsewhere",
      );
      assert.deepEqual(
        (await fixture.request("GET", configurationPath)).data.secretBindings.SLACK_SIGNING_SECRET
          .source,
        replacement.ref,
        "Reload does not overwrite saved Source B",
      );
      // Let the write succeed, then remove operate on the new signing Source. The earlier
      // exact grants still cover both named tokens, including the previous signing Source.
      const settleStartedChecks = async () =>
        waitForSettledFetches(page, advicePath, await startedFetches(page, advicePath));
      await settleStartedChecks();
      const write = await holdReply(scenario, "PATCH", configurationUrl);
      await save.click();
      assert.equal((await write.requested)?.status(), 200);
      scenario.after(revokeAdministratorGrant(fixture, ["operate", "credential_source"]));
      const snapshot = await holdReply(scenario, "GET", configurationUrl);
      async function deliverSaveBeforeSnapshot() {
        write.release();
        assert.equal((await snapshot.requested)?.status(), 200);
        // If the page requested permissions alongside the draft, let it consume the denial.
        // It may also wait for the draft. Neither order should blame the old signing Source.
        await settleStartedChecks();
        await expectCheckingSources();
        snapshot.release();
      }
      const [saved, answer] = await Promise.all([
        responseTo(page, "PATCH", configurationUrl),
        responseTo(page, "GET", adviceUrl),
        deliverSaveBeforeSnapshot(),
      ]);
      assert.equal(saved.status(), 200);
      assert.equal(answer.status(), 200);
      assert.deepEqual((await answer.json()).data.configurationSecretsOperateDeniedBindings, [
        "SLACK_SIGNING_SECRET",
      ]);
      await page.getByText(`Deploying needs Credential Source operate on ${signing.id}`).waitFor();
      assert.equal(await deploy.isDisabled(), true);
      const payload = saved.request().postDataJSON();
      assert.equal(
        payload.values.channels.slack.accounts.ops.signingSecret,
        "${SLACK_SIGNING_SECRET}",
      );
      assert.deepEqual(payload.secretBindings.SLACK_SIGNING_SECRET.source, signing.ref);
      const committed = await fixture.request("GET", configurationPath);
      assert.equal(committed.status, 200);
      // Replacing a Channel credential must preserve the ordinary policy ID in Configuration.
      assert.deepEqual(committed.data.secretBindings, {
        ...namedBindings,
        SLACK_SIGNING_SECRET: { source: signing.ref, delivery: { type: "env" } },
      });
      assert.deepEqual(committed.data.values.channels.slack.allowFrom, ["U12345678"]);
      assert.equal(
        committed.data.values.channels.slack.accounts.ops.signingSecret,
        "${SLACK_SIGNING_SECRET}",
      );
    },
  );
  await t.test(
    "creating a Source in the dialog enables saving an unchanged disabled Channel",
    async () => {
      const disabledAgent = await fixture.createAgent(
        namespace.id,
        "Disabled Slack Channel",
        {
          ...createHarnessConfiguration("openclaw", "gpt-5"),
          channels: {
            slack: { enabled: false, mode: "socket", channels: {}, dmPolicy: "disabled" },
          },
        },
        { executionMode: "dedicated" },
      );
      await page.goto(detailUrl(fixture, namespace.id, disabledAgent.id, "draft", "channels").href);
      await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
      const save = drawer.getByRole("button", { name: "Save configuration", exact: true });
      const bot = drawer.getByLabel("Slack bot token", { exact: true });
      const field = bot.locator("..");
      assert.equal(await save.isDisabled(), true);
      await bot.selectOption("new");
      await page.getByLabel("Source name", { exact: true }).fill("Disabled Channel bot");
      await page.getByLabel("Credential value", { exact: true }).fill(`xoxb-${randomUUID()}`);
      const created = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" && response.url().endsWith("/credential-sources"),
      );
      await page.getByRole("button", { name: "Create Source", exact: true }).click();
      const response = await created;
      assert.equal(response.status(), 201);
      const source = (await response.json()).data;
      await field.getByText("Credential Source created:", { exact: false }).waitFor();
      assert.equal(await bot.inputValue(), source.id);
      assert.equal(
        await save.isDisabled(),
        false,
        "a new binding makes the Channel draft saveable",
      );
      const saved = page.waitForResponse(
        (result) =>
          result.request().method() === "PATCH" &&
          result.url().endsWith(`/configurations/${disabledAgent.configurationId}`),
      );
      await save.click();
      assert.equal((await saved).status(), 200);
      const persisted = await fixture.request(
        "GET",
        `/namespaces/${namespace.id}/configurations/${disabledAgent.configurationId}`,
      );
      assert.deepEqual(persisted.data.secretBindings.SLACK_BOT_TOKEN.source, source.ref);
    },
  );
});

// The Create steps share one unsaved form to verify approver follow and native binding admission.
test("Create an Agent with Slack Credential Sources and approvers", async (t) => {
  const preset = JSON.parse(
    await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
  );
  const { fixture, namespace, enroll } = await sourceConsole(t, "Approver Source follow", {
    defaultPresets: [preset],
    dedicatedModelDelivery: () => "direct",
  });
  const plugin = new CodexPluginDriver();
  fixture.controller.registerDriver(plugin);
  fixture.controller.selectDriver("plugin", plugin.id);
  const app = await enroll("App credential", "xapp");
  const hook = await enroll("Webhook credential", "synthetic");
  const newBotValue = `xoxb-${randomUUID()}`;
  const first = await enroll("First bot credential");
  let second: Awaited<ReturnType<typeof enroll>>;
  const signing = await enroll("Signing credential", "synthetic");
  const slack = new SlackChannelDriver(
    async (input: URL | Request | string, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      assert.equal(url.origin, "https://slack.com");
      const token = new Headers(options?.headers).get("authorization");
      assert.ok(token === `Bearer ${first.secret}` || token === `Bearer ${second.secret}`);
      if (url.pathname === "/api/auth.test") {
        return Response.json({ ok: true, bot_id: "B12345678", team_id: "T12345678" });
      }
      if (url.pathname === "/api/users.list") {
        return Response.json({
          ok: true,
          members: [
            {
              id: "U12345678",
              name: token === `Bearer ${first.secret}` ? "alpha" : "beta",
              profile: { display_name: "Fixture person" },
            },
          ],
          response_metadata: { next_cursor: "" },
        });
      }
      if (url.pathname === "/api/conversations.list") {
        return Response.json({
          ok: true,
          channels: [{ id: "C12345678", name: "platform" }],
          response_metadata: { next_cursor: "" },
        });
      }
      if (url.pathname === "/api/conversations.info") {
        return Response.json({
          ok: true,
          channel: { id: url.searchParams.get("channel"), name: "platform" },
        });
      }
      throw new Error(`Unexpected controlled provider method ${url.pathname}`);
    },
  );
  // The controlled Slack Driver replaces the Installation's bundled Slack provider.
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: slack }]);
  const { page } = await newPage(t, fixture);
  const lookupPath = `${fixture.origin}/namespaces/${namespace.id}/channel-directory/lookup`;
  const responseFor = (query: string) =>
    page.waitForResponse(
      (result) =>
        result.url() === lookupPath &&
        result.request().method() === "POST" &&
        result.request().postDataJSON().query === query,
    );
  await t.test("approver directory follows the selected channel bot Source", async () => {
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    // Applying Slack settings must preserve a Source chosen after the Channels tab rendered.
    await openCreateTab(page, "configuration");
    await page.getByLabel("Environment variable", { exact: true }).fill("GW_HOOK_TOKEN");
    await page.getByRole("button", { name: "Add binding", exact: true }).click();
    await page
      .getByLabel("Credential Source for GW_HOOK_TOKEN", { exact: true })
      .selectOption(hook.source.id);
    await openCreateTab(page, "channels");
    const unbound = page.getByText("No Credential Source bound", { exact: true });
    await unbound.first().waitFor();
    assert.equal(await unbound.count(), 2);
    await page.getByRole("button", { name: "Configure Slack", exact: true }).click();
    let drawer = page.getByRole("dialog", { name: "Configure Slack", exact: true });
    await drawer.getByLabel("Direct-message policy").selectOption("disabled");
    await drawer.getByLabel("Slack app token", { exact: true }).selectOption(app.source.id);
    await drawer.getByLabel("Slack bot token", { exact: true }).selectOption(first.source.id);
    await setSlackSelection(
      drawer.getByRole("combobox", { name: "Channels", exact: true }),
      "C12345678",
    );
    await drawer.getByLabel("Who can use the agent in these channels?").selectOption("everyone");
    await drawer.getByRole("button", { name: "Apply channel settings", exact: true }).click();
    await openCreateTab(page, "plugins");
    await page.getByLabel("Default plugin approvers mode", { exact: true }).selectOption("chosen");
    let directorySource = page.getByLabel("Slack bot Credential Source for people search", {
      exact: true,
    });
    await directorySource
      .locator(`option[value="${first.source.id}"]`)
      .waitFor({ state: "attached" });
    assert.equal(await directorySource.inputValue(), first.source.id);
    const people = page.getByRole("combobox", {
      name: "Default plugin approvers people",
      exact: true,
    });
    let response = responseFor("alpha");
    await people.fill("alpha");
    assert.equal((await response).status(), 200, await (await response).text());
    assert.equal((await response).request().postDataJSON().sourceId, first.source.id);
    const sourcePath = `${fixture.origin}/namespaces/${namespace.id}/credential-sources`;
    const listing = await holdRequests(t, page, sourcePath, {
      method: "GET",
      once: true,
      afterServer: true,
      timeout: 0,
    });
    await openCreateTab(page, "channels");
    await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
    drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
    const bot = drawer.getByLabel("Slack bot token", { exact: true });
    const botField = bot.locator("..");
    assert.equal((await listing.requested)?.status(), 200);
    const sourceResponse = () =>
      page.waitForResponse(
        (result) => result.url() === sourcePath && result.request().method() === "POST",
      );
    const modal = page.getByRole("dialog", { name: "Create Credential Source" });
    // Source creation has its own Namespace create permission. A refusal cannot create a
    // Configuration or reveal the submitted value, and Cancel discards the unsaved input.
    await bot.selectOption("new");
    await modal.getByLabel("Source name").fill("Second bot credential");
    const value = modal.getByLabel("Credential value", { exact: true });
    assert.equal(await modal.getByLabel("Preset or Connection Template").inputValue(), "plain");
    assert.equal(
      await modal.getByRole("button", { name: "Show value" }).getAttribute("aria-pressed"),
      "false",
    );
    await value.fill(newBotValue);
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    assert.equal(await bot.inputValue(), first.source.id);
    await bot.selectOption("new");
    assert.equal(await value.inputValue(), "", "canceling discards the typed token");
    await modal.getByLabel("Source name").fill("Second bot credential");
    await value.fill(newBotValue);
    const restoreCreate = revokeAdministratorGrant(fixture, ["create", "credential_source"]);
    try {
      const refused = sourceResponse();
      await modal.getByRole("button", { name: "Create Source", exact: true }).click();
      const denial = await refused;
      assert.equal(denial.status(), 403);
      assert.equal((await denial.text()).includes(newBotValue), false);
    } finally {
      restoreCreate();
    }
    await modal.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await bot.inputValue(), first.source.id);
    assert.equal(await botField.locator("p[role=status]").last().textContent(), "");
    await bot.selectOption("new");
    await modal.getByLabel("Source name").fill("Second bot credential");
    await modal.getByLabel("Credential value", { exact: true }).fill(newBotValue);
    assert.equal(
      await modal.evaluate((node) => node.matches(":modal")),
      true,
      "the Source dialog blocks Apply until dismissed",
    );
    const write = await holdRequests(t, page, sourcePath, {
      method: "POST",
      once: true,
      afterServer: true,
    });
    const created = sourceResponse();
    await modal.getByRole("button", { name: "Create Source", exact: true }).click();
    assert.equal((await write.requested)?.status(), 201);
    const listResponse = page.waitForResponse(
      (result) => result.url() === sourcePath && result.request().method() === "GET",
    );
    listing.release();
    assert.equal((await listResponse).status(), 200);
    assert.equal(await bot.isDisabled(), true, "a late list cannot reopen a pending picker");
    assert.equal(await drawer.getByLabel("Slack app token", { exact: true }).isDisabled(), true);
    await page.keyboard.press("Escape");
    assert.equal(await drawer.isVisible(), true, "a pending enrollment keeps its draft open");
    write.release();
    const enrolled = await created;
    assert.equal(enrolled.status(), 201);
    assert.deepEqual(enrolled.request().postDataJSON(), {
      name: "Second bot credential",
      type: "static",
      secret: newBotValue,
    });
    const enrollment = await enrolled.json();
    assert.equal(JSON.stringify(enrollment).includes(newBotValue), false);
    const source = enrollment.data as Awaited<ReturnType<typeof enroll>>["source"];
    second = { source, secret: newBotValue };
    assert.equal(await bot.inputValue(), source.id);
    const channels = drawer.getByRole("combobox", { name: "Channels", exact: true });
    const directory = responseFor("platform");
    await channels.fill("platform");
    const lookup = await directory;
    assert.equal(lookup.status(), 200);
    assert.equal(lookup.request().postDataJSON().sourceId, source.id);
    assert.equal(JSON.stringify(lookup.request().postDataJSON()).includes(newBotValue), false);
    // A 409 can arrive after custody has changed. Treat it as unconfirmed, as the Credentials
    // page does, and keep the existing app Source usable without offering another create.
    const appPicker = drawer.getByLabel("Slack app token", { exact: true });

    await appPicker.selectOption("new");
    await modal.getByLabel("Source name").fill("App credential");
    await modal.getByLabel("Credential value", { exact: true }).fill(`xapp-${randomUUID()}`);
    const duplicate = sourceResponse();
    await modal.getByRole("button", { name: "Create Source", exact: true }).click();
    assert.equal((await duplicate).status(), 409);
    await modal.getByText(/request outcome is unknown/).waitFor();
    assert.equal(await modal.getByRole("button", { name: "Create Source" }).isDisabled(), true);
    await modal.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await appPicker.inputValue(), app.source.id);
    await drawer.getByRole("button", { name: "Apply channel settings", exact: true }).click();
    await openCreateTab(page, "plugins");
    directorySource = page.getByLabel("Slack bot Credential Source for people search", {
      exact: true,
    });
    await directorySource
      .locator(`option[value="${second.source.id}"]`)
      .waitFor({ state: "attached" });
    assert.equal(await directorySource.inputValue(), second.source.id);
    response = responseFor("beta");
    await people.fill("beta");
    const secondLookup = await response;
    assert.equal(secondLookup.status(), 200);
    assert.equal(secondLookup.request().postDataJSON().sourceId, second.source.id);
    assert.equal("secretId" in secondLookup.request().postDataJSON(), false);
  });
  await t.test("known bot Source remains usable when discovery read is unavailable", async () => {
    // Discovery lists only readable Sources. A known channel binding remains usable with exact
    // operate authority even when the caller can no longer discover that Source.
    const roleCount = fixture.policy.roles.length;
    const bindingCount = fixture.policy.bindings.length;
    grantExactSourceOperate(fixture, namespace.id, [second.source.id]);
    const restoreOperate = revokeAdministratorGrant(fixture, ["operate", "credential_source"]);
    const restoreRead = revokeAdministratorGrant(fixture, ["read", "credential_source"]);
    try {
      const sourcePath = `${fixture.origin}/namespaces/${namespace.id}/credential-sources`;
      const list = page.waitForResponse(
        (result) => result.url() === sourcePath && result.request().method() === "GET",
      );
      const sourceField = page.locator("#approver-directory-source").locator("..");
      await sourceField.getByRole("button", { name: "Refresh Source list", exact: true }).click();
      const discovered = await list;
      assert.equal(discovered.status(), 200);
      assert.deepEqual((await discovered.json()).data, []);
      await sourceField
        .getByText("No ready static Credential Sources are readable", { exact: false })
        .waitFor();
      assert.equal(await page.locator("#approver-directory-source").inputValue(), second.source.id);
      const response = responseFor("known");
      await page
        .getByRole("combobox", { name: "Default plugin approvers people", exact: true })
        .fill("known");
      const lookup = await response;
      assert.equal(lookup.status(), 200, await lookup.text());
      assert.equal(lookup.request().postDataJSON().sourceId, second.source.id);
    } finally {
      restoreRead();
      restoreOperate();
      fixture.policy.roles.splice(roleCount);
      fixture.policy.bindings.splice(bindingCount);
    }
  });
  await t.test(
    "Create stages and removes native signing bindings, then names exact denial",
    async () => {
      // The operator adds a native signing reference and its Source in the same unsaved create plan.
      await openCreateTab(page, "basics");
      await page.getByLabel("Agent name", { exact: true }).fill("Signing Source Agent");
      const modelEnrollment = page.waitForResponse(
        (response) =>
          response.url().endsWith("/credential-sources") && response.request().method() === "POST",
      );
      await enterManualModel(page, "synthetic-model-key", "gpt-5");
      const runtime = page.locator(".launch-runtime:not([open]) > summary");
      if (await runtime.count()) {
        await runtime.click();
      }
      assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
      assert.equal(
        await page.getByLabel("Execution mode", { exact: true }).inputValue(),
        "dedicated",
      );
      const editor = page.getByLabel("Configuration JSON", { exact: true });
      // The JSON is on Configuration and the Slack bindings it stages are on Channels.
      const editJson = async (text: string) => {
        await openCreateTab(page, "configuration");
        await editor.fill(text);
      };
      const bindSigning = async () => {
        await openCreateTab(page, "channels");
        await page.locator("#slack-binding-slack-signing-secret").selectOption(signing.source.id);
      };
      const values = JSON.parse(await editor.inputValue());
      values.channels.slack.signingSecret = "${SLACK_SIGNING_SECRET}";
      await editJson(JSON.stringify(values, null, 2));
      await bindSigning();
      delete values.channels.slack.signingSecret;
      await editJson(JSON.stringify(values, null, 2));
      const enrolled = await modelEnrollment;
      assert.equal(enrolled.status(), 201);
      const { data: model } = await enrolled.json();
      grantExactSourceOperate(fixture, namespace.id, [app.source.id, hook.source.id, model.id]);
      const restore = revokeAdministratorGrant(fixture, ["operate", "credential_source"]);
      const validationPath = `/namespaces/${namespace.id}/agents/validate`;
      const configurationsPath = `/namespaces/${namespace.id}/configurations`;
      const before = await fixture.request("GET", configurationsPath);
      const waitFor = (path: string) =>
        page.waitForResponse(
          (result) =>
            result.url() === fixture.origin + path && result.request().method() === "POST",
        );

      const removedValidation = waitFor(validationPath);
      const missingBot = waitFor(configurationsPath);
      await page.getByRole("button", { name: "Create Agent", exact: true }).click();
      const removed = await removedValidation;
      assert.equal(removed.status(), 204);
      assert.equal(
        "SLACK_SIGNING_SECRET" in removed.request().postDataJSON().configuration.secretBindings,
        false,
        "removing the native reference also removes its staged Source binding",
      );
      assert.equal((await missingBot).status(), 403);
      await page
        .getByRole("alert")
        .filter({ hasText: new RegExp(`Credential ?Source.*operate.*${second.source.id}`, "i") })
        .waitFor();
      // Permit the new bot Source so only the signing credential is denied.
      grantExactSourceOperate(fixture, namespace.id, [second.source.id]);
      values.channels.slack.signingSecret = "${SLACK_SIGNING_SECRET}";
      await editJson(JSON.stringify(values, null, 2));
      await bindSigning();
      const validation = waitFor(validationPath);
      const refusedResponse = waitFor(configurationsPath);
      await page.getByRole("button", { name: "Create Agent", exact: true }).click();
      assert.equal((await validation).status(), 204);
      const refused = await refusedResponse;
      assert.equal(refused.status(), 403);
      const plan = refused.request().postDataJSON();
      assert.equal(plan.values.channels.slack.signingSecret, "${SLACK_SIGNING_SECRET}");
      assert.deepEqual(plan.secretBindings.SLACK_SIGNING_SECRET.source, signing.source.ref);
      await page
        .getByRole("alert")
        .filter({ hasText: new RegExp(`Credential ?Source.*operate.*${signing.source.id}`, "i") })
        .waitFor();
      assert.deepEqual(
        (await fixture.request("GET", configurationsPath)).data,
        before.data,
        "a refused Source binding creates no Configuration",
      );
      restore();
      const configurationCreated = page.waitForResponse(
        (result) =>
          result.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
          result.request().method() === "POST",
      );
      const agentCreated = page.waitForResponse(
        (result) =>
          result.url() === `${fixture.origin}/namespaces/${namespace.id}/agents` &&
          result.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Create Agent", exact: true }).click();
      const createdConfiguration = await configurationCreated;
      assert.equal(createdConfiguration.status(), 201);
      const createdAgent = await agentCreated;
      assert.equal(createdAgent.status(), 201);
      const saved = (await createdConfiguration.json()).data;
      assert.deepEqual(saved.secretBindings.GW_HOOK_TOKEN?.source, hook.source.ref);
      assert.deepEqual(saved.secretBindings.SLACK_SIGNING_SECRET.source, signing.source.ref);
      assert.deepEqual(saved.secretBindings.SLACK_APP_TOKEN.source, app.source.ref);
      assert.deepEqual(saved.secretBindings.SLACK_BOT_TOKEN.source, second.source.ref);
      assert.equal(JSON.stringify(saved).includes(newBotValue), false);
      assert.equal(
        JSON.stringify(createdAgent.request().postDataJSON()).includes(newBotValue),
        false,
      );
    },
  );
});
