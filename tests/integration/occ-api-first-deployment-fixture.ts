import { waitUntil } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";

import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import {
  ConfigurationResponse,
  type FirstDeploymentIntent,
} from "../../packages/contracts/src/index.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import { ensureStaticTokenService } from "../helpers/static-token-service.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  bindHarnessKey,
  bootstrapInstallation,
  checkedInjectedBody,
  createAgent,
  createInjectedControllerFixture,
  createNamespace,
  enrollStaticSource,
  grantAgentSourceOperate,
  injectedRequest,
  type FixtureRequest,
} from "./occ-api-injected-fixture.ts";

type FixtureRequestOptions = NonNullable<Parameters<FixtureRequest>[2]>;

export interface FirstDeploymentFixtureOptions {
  readonly ready?: boolean | undefined;
  readonly slackFetch?: ConstructorParameters<typeof SlackChannelDriver>[0] | undefined;
  readonly dedicated?: boolean | undefined;
}

export async function prepareFixture({
  ready = true,
  slackFetch,
  dedicated = false,
}: FirstDeploymentFixtureOptions = {}) {
  let providerCalls = 0;
  const channelDriver = new SlackChannelDriver(async (...args) => {
    providerCalls++;
    if (slackFetch) {
      return slackFetch(...args);
    }
    assert.fail("Guarded admission must never contact Slack");
  });
  const fixture = await createInjectedControllerFixture(
    {
      recordOperations: true,
      channelDrivers: [{ provider: "slack", driver: channelDriver }],
      gatewayStartupSourceDelivery: (compute, owner) =>
        compute.id === "compute-integration" && owner instanceof OCCTokenServiceDriver,
    },
    {
      wrapPlatformState: (state) => state,
      invokeApplication(factory, { backendSummaries, ...options }) {
        return factory(backendSummaries === undefined ? options : { ...options, backendSummaries });
      },
    },
  );
  const request: FixtureRequest = (method, pathname, options) =>
    injectedRequest(fixture.app, method, pathname, options);
  const controller = { fixture, request };
  await bootstrapInstallation(controller);
  const namespace = await createNamespace(controller, "first-deployment");
  if (ready) {
    await fixture.markNamespaceReady(namespace.id);
  }
  const values = dedicated ? createHarnessConfiguration("codex", "gpt-4.1") : {};
  const agent = await createAgent(controller, namespace.id, "first-deployment", values, {
    ...(dedicated ? { executionMode: "dedicated" } : {}),
  });
  if (ready) {
    await bindHarnessKey(fixture, namespace.id, agent);
  }
  const platformState = fixture.platformState;
  const occ = fixture.controller;
  const auditSink = fixture.auditSink;
  assert(platformState instanceof InMemoryPlatformState, "bootstrap must create in-memory state");
  assert(occ, "bootstrap must create the controller");
  assert(auditSink instanceof InMemoryAuditSink, "the fixture must use in-memory audit evidence");
  const owner = await ensureStaticTokenService(occ, platformState);
  let sourceReads = 0;
  const resolve = owner.resolveCredential.bind(owner);
  owner.resolveCredential = (...args) => {
    sourceReads++;
    return resolve(...args);
  };
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const intent: FirstDeploymentIntent = {
    key: "review-1",
    development: true,
    expectedConfigurationId: agent.configurationId,
    expectedGeneration: 1,
  };
  return {
    controller: { fixture: { ...fixture, platformState, controller: occ, auditSink }, request },
    namespace,
    agent,
    path,
    intent,
    sourceReads: () => sourceReads,
    channelDriver,
    providerCalls: () => providerCalls,
  };
}

export async function firstDeploymentFixture(options: FirstDeploymentFixtureOptions = {}) {
  const prepared = await prepareFixture(options);
  const { controller, namespace, agent, path, intent } = prepared;
  // Setup commits before external audit delivery finishes. Start each scenario
  // after that evidence arrives so later count assertions describe its own requests.
  const committed = await controller.fixture.platformState.transact((view) => view.audit.list());
  await waitUntil("first-deployment setup audit delivery", async () =>
    committed.every(({ id }) =>
      controller.fixture.auditSink.events.some((event) => event.id === id),
    ),
  );
  const recover = (
    body: FirstDeploymentIntent = intent,
    requestOptions: FixtureRequestOptions = {},
  ) =>
    controller.request(
      "GET",
      `${path}/deploy-first/${body.key}/${body.expectedConfigurationId}/${body.expectedGeneration}?development=${body.development === true}` +
        (body.expectedPlatformDrivers === undefined
          ? ""
          : "&expectedPlatformDrivers=" +
            encodeURIComponent(JSON.stringify(body.expectedPlatformDrivers))),
      requestOptions,
    );
  const listRevisions = () =>
    controller.fixture.platformState.read((state) =>
      state.revisions.listRevisions(namespace.id, agent.id),
    );
  const listRevisionMetadata = () =>
    controller.fixture.platformState.read((state) =>
      state.revisions.listRevisionMetadata(namespace.id, agent.id),
    );
  const work = () =>
    controller.fixture.platformState
      .pendingOperations()
      .filter((entry) => entry.kind === "agent_revision");
  return { ...prepared, recover, listRevisions, listRevisionMetadata, work };
}

export async function slackFirstDeploymentFixture(
  enabled = true,
  beforeResponse: () => Promise<void> = async () => {},
) {
  const fixture = await firstDeploymentFixture({
    dedicated: true,
    slackFetch: async (url, options) => {
      assert.equal(new URL(String(url)).href, "https://slack.com/api/auth.test");
      assert.equal(options?.method, "POST");
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer xoxb-synthetic-bot");
      await beforeResponse();
      return Response.json({ ok: true, bot_id: "B123", team_id: "T123" });
    },
  });
  const { controller, namespace, agent } = fixture;
  const { owner, source: bot } = await enrollStaticSource(
    controller.fixture,
    namespace.id,
    "slack-bot",
    "xoxb-synthetic-bot",
  );
  grantAgentSourceOperate(controller.fixture, namespace.id, agent, bot.id);
  const updated = checkedInjectedBody(
    await controller.request(
      "PATCH",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
      {
        body: {
          values: {
            ...createHarnessConfiguration("codex", "gpt-4.1"),
            channels: { slack: { enabled, mode: "http", botToken: "${SLACK_BOT_TOKEN}" } },
          },
          secretBindings: { SLACK_BOT_TOKEN: { source: bot.ref } },
        },
      },
    ),
    200,
    ConfigurationResponse,
  ).data;
  return {
    ...fixture,
    bot,
    sourceOwner: owner,
    intent: { ...fixture.intent, expectedGeneration: updated.generation },
  };
}
