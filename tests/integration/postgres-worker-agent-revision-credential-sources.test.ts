import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import type { V1PodTemplateSpec } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { asRecord } from "../../packages/utils/src/index.ts";
import { revisionCredentialSourceSnapshot } from "../../packages/contracts/src/index.ts";
import type {
  AgentRevision,
  ComputeDriver,
  CredentialProxyDriver,
  CredentialSourceMetadata,
  DeploymentCredentialBinding,
  Namespace,
  ResolvedCredential,
} from "../../packages/contracts/src/index.ts";
import {
  ActivationPendingError,
  OpenClawController,
  CredentialDeploymentFailedError,
  PersistedStateInvalidError,
  PostgresPlatformState,
  ResourceStateConflictError,
  repositoryRetirementWorkKey,
  type PlatformReadView,
} from "../../packages/occ/src/index.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  createOpenShellBackend,
  openShellProviderName,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { BUILTIN_CODEX_OAUTH_PRESET } from "../../apps/controller/src/backends/token-service/codex-oauth-preset.ts";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import type { KubernetesChannelEgress } from "../../apps/controller/src/drivers/compute/kubernetes/channel-egress.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  KubernetesManifestPlatformDriver,
  digest,
} from "../../apps/controller/src/drivers/platform/manifest.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import { prepareOccTokenServiceProviderCopy } from "../../apps/controller/src/drivers/credential-proxy/openshell/pushed-provider.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import type {
  OpenShellGatewayClient,
  OpenShellProviderCreateRequest,
  OpenShellProviderResponse,
  OpenShellSandboxCreateRequest,
  OpenShellSandboxProviderStatus,
  OpenShellStoredProviderProfile,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { channelEgressOptions } from "../helpers/channel-egress.ts";
import { managedBoxSelection, selection as strandsBoxOptions } from "../fixtures/strands-box.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { createPostgresControllerAuth } from "../helpers/password-hasher.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import type { RevisionFixture } from "../helpers/postgres-worker-refused-candidate.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { redirectProviderFetch, startProviderServer } from "../helpers/provider-http-transport.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { waitForAuditRows } from "../helpers/wait-for-audit.ts";
import { auditEvent } from "./postgres-namespace-iam-fixture.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";
import { runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";
import {
  createCredentialSourceRevisionCases,
  gatewaySourceWorkerFixture,
  reportGatewayReady,
  removeSourceGrant,
} from "./postgres-worker-credential-scenarios.ts";

// The lane prepares one migrated template for this entry. Every case clones it
// through the shared fixture and the process owns its teardown backstop.
const cases = createCredentialSourceRevisionCases(import.meta.url);
after(cases.cleanup);

async function enrollSlack(worker: Awaited<ReturnType<typeof gatewaySourceWorkerFixture>>) {
  const { controller, core, enroll, beforeEnrollment } = worker;
  const configurationDriver = createTestConfigurationDriver({
    id: `slack-configuration-${randomUUID()}`,
    exact: true,
  });
  controller.registerDriver(configurationDriver);
  controller.selectDriver("configuration", configurationDriver.id);
  const effects = { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 };
  const channel = new SlackChannelDriver((async (url, init) => {
    assert.equal(String(url), "https://slack.com/api/auth.test");
    assert.match((init?.headers as Record<string, string>).authorization!, /^Bearer xoxb-/);
    effects.providerCalls += 1;
    return Response.json({ ok: true, bot_id: "B0123456789", team_id: "T0123456789" });
  }) satisfies typeof fetch);
  controller.installChannelDrivers([{ provider: "slack", driver: channel }]);

  const bot = await enroll(`xoxb-${randomUUID()}`, null);
  const app = await enroll(`xapp-${randomUUID()}`, null);
  const custodyKeys = [...core.secrets.keys()].filter((key) => !beforeEnrollment.has(key));
  assert.equal(custodyKeys.length, 2);
  const configuration = {
    kind: "agent" as const,
    values: {
      ...createHarnessConfiguration("codex", "gpt-5"),
      channels: {
        slack: {
          enabled: true,
          appToken: "${SLACK_APP_TOKEN}",
          botToken: "${SLACK_BOT_TOKEN}",
        },
      },
    },
    secretBindings: {
      SLACK_APP_TOKEN: { source: app.ref },
      SLACK_BOT_TOKEN: { source: bot.ref },
    },
  };
  return { configurationDriver, channel, effects, bot, app, custodyKeys, configuration };
}

async function slackChannelSourceFixture(fixture: RevisionFixture, context: TestContext) {
  const worker = await gatewaySourceWorkerFixture(fixture, context, { channelRuntime: true });
  const { controller, core, namespaceId } = worker;
  const { configurationDriver, channel, effects, bot, app, custodyKeys, configuration } =
    await enrollSlack(worker);
  const model = await worker.enroll(randomUUID(), "codex-pat");
  const harnessAuth = { method: "credential_source" as const, sourceId: model.id };
  const callerId = `slack-source-caller-${randomUUID()}`;
  await fixture.copyActorGrants(callerId, { withoutActions: ["operate", "create"] });
  const targetGrants = {} as Record<"agent" | "configuration", { id: string; roleId: string }>;
  for (const resourceKind of ["agent", "configuration"] as const) {
    // Collection create grants are Installation policy, not Namespace AccessBindings.
    const roleId = `role-slack-target-${randomUUID()}`;
    const bindingId = `binding-slack-target-${randomUUID()}`;
    await fixture.observerPool.query(
      "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, NULL, $2, $3::jsonb)",
      [
        roleId,
        `Slack target ${randomUUID()}`,
        JSON.stringify([{ action: "create", resourceKind }]),
      ],
    );
    await fixture.observerPool.query(
      "INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id) VALUES ($1, NULL, $2, $3)",
      [bindingId, callerId, roleId],
    );
    targetGrants[resourceKind] = { id: bindingId, roleId };
  }
  const credentialRole = await controller.createIAMRole(fixture.actor.id, {
    namespaceId,
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  });
  const grant = (resourceId: string) =>
    controller.createIAMAccessBinding(fixture.actor.id, {
      namespaceId,
      subjectKind: "identity",
      subjectId: callerId,
      roleId: credentialRole.id,
      resourceKind: "credential_source",
      resourceId,
    });
  await grant(model.id);
  await grant(app.id);
  const botGrant = await grant(bot.id);
  const request = () => ({
    namespaceId,
    development: true,
    requestId: `req_${randomUUID()}`,
    name: `Slack Gateway Source ${randomUUID()}`,
    configuration,
    executionMode: "dedicated" as const,
    harnessAuth,
  });

  let paused:
    { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  const pauseBot = () => {
    paused = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    return paused;
  };
  const read = core.readNamespacedSecret.bind(core);
  context.mock.method(
    core,
    "readNamespacedSecret",
    async (input: { namespace: string; name: string }) => {
      const value = await read(input);
      const key = `${input.namespace}/${input.name}`;
      if (key === custodyKeys[1]) {
        effects.appCustodyReads += 1;
      }
      if (key === custodyKeys[0]) {
        effects.botCustodyReads += 1;
        if (paused !== undefined) {
          const gate = paused;
          paused = undefined;
          gate.entered.resolve();
          await gate.release.promise;
        }
      }
      return value;
    },
  );
  return {
    ...worker,
    channel,
    bot,
    model,
    configuration,
    harnessAuth,
    callerId,
    botGrant,
    targetGrants,
    configurationDriver,
    request,
    effects,
    pauseBot,
  };
}

cases.revisionTest(
  "Slack Sources validate app and bot and bind Gateway-only fields during provisioning and deployment",
  async (fixture, context) => {
    const { controller, namespaceId, bot, configuration, harnessAuth, callerId, request, effects } =
      await slackChannelSourceFixture(fixture, context);
    // Gateway-only Slack fields use the same binding contract as app/bot. Explicit Source reuse
    // is allowed by IAM; this fixture proves admission and delivery metadata, not Slack semantics.
    const allFields = {
      ...configuration,
      values: {
        ...configuration.values,
        channels: {
          slack: {
            ...configuration.values.channels.slack,
            signingSecret: "${SLACK_SIGNING_SECRET}",
            userToken: "${SLACK_USER_TOKEN}",
            relay: { authToken: "${SLACK_RELAY_AUTH_TOKEN}" },
          },
        },
      },
      secretBindings: {
        ...configuration.secretBindings,
        SLACK_SIGNING_SECRET: { source: bot.ref },
        SLACK_USER_TOKEN: { source: bot.ref },
        SLACK_RELAY_AUTH_TOKEN: { source: bot.ref },
      },
    };
    // Preflight and Configuration save check structure and exact bindings without provider IO.
    await controller.validateAgentCreate(
      fixture.actor.id,
      { namespaceId, configuration: allFields, executionMode: "dedicated", harnessAuth },
      resolveApprovedHarness,
    );
    const saved = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      ...allFields,
    });
    assert.equal(effects.providerCalls, 0);
    const provisioningRequest = {
      ...request(),
      configuration: allFields,
    };
    const accepted = await controller.provisionAgent(callerId, provisioningRequest);
    assert.ok(accepted.provisioning.workId);
    assert.equal(effects.providerCalls, 1);
    assert.ok(effects.appCustodyReads > 0, "the xapp Source is resolved and validated locally");
    // An accepted replay reuses the original work rather than authenticating with Slack again.
    const replay = await controller.provisionAgent(callerId, provisioningRequest);
    assert.equal(replay.provisioning.workId, accepted.provisioning.workId);
    await assert.rejects(
      controller.provisionAgent(callerId, { ...provisioningRequest, development: false }),
      /different plan/,
    );
    assert.equal(effects.providerCalls, 1, "accepted replay does not repeat Slack provider I/O");
    const agent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Slack Source deploy ${randomUUID()}`,
        configurationId: saved.id,
        executionMode: "dedicated",
        harnessAuth,
        credentialSources: [{ sourceId: harnessAuth.sourceId }],
      },
      resolveApprovedHarness,
    );
    const before = { ...effects };
    await assert.rejects(
      controller.deployAgent(
        fixture.actor.id,
        { namespaceId, agentId: agent.id },
        resolveApprovedHarness,
      ),
      /development: true/,
    );
    assert.deepEqual(
      effects,
      before,
      "refuse before reading either Slack token or contacting Slack",
    );

    const revision = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    assert.equal(revision.secretBindings?.SLACK_BOT_TOKEN?.source.id, bot.id);
    for (const key of ["SLACK_SIGNING_SECRET", "SLACK_USER_TOKEN", "SLACK_RELAY_AUTH_TOKEN"]) {
      assert.equal(revision.secretBindings?.[key]?.source.id, bot.id);
    }
    assert.equal(effects.providerCalls, 2, "ordinary deployment runs Slack bot authentication");
  },
);

cases.revisionTest(
  "Slack Source provisioning refuses unsupported Harness topology and delivery before custody",
  async (fixture, context) => {
    const {
      controller,
      compute,
      namespaceId,
      bot,
      model,
      configuration,
      callerId,
      request,
      effects,
    } = await slackChannelSourceFixture(fixture, context);
    // The authenticated HTTP caller receives the existing 409 before either Slack Source is read.
    const {
      app: api,
      principalId: apiCallerId,
      headers,
    } = await authenticatedSourceOperator(fixture, controller);
    try {
      await copyProvisioningActorBindings(fixture, apiCallerId);
      // Old public Secret bindings must fail at provisioning admission before custody or Slack.
      const legacyBinding = await api.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/agents/provision`,
        headers,
        payload: {
          requestId: `req_${randomUUID()}`,
          name: `Legacy Slack binding ${randomUUID()}`,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: model.id },
          configuration: {
            ...configuration,
            secretBindings: {
              ...configuration.secretBindings,
              SLACK_BOT_TOKEN: {
                source: { kind: "secret", namespaceId, id: `sec_${randomUUID()}` },
              },
            },
          },
        },
      });
      assert.equal(legacyBinding.statusCode, 400, legacyBinding.body);
      assert.deepEqual(legacyBinding.json().error.details, [
        {
          path: "/configuration/secretBindings/SLACK_BOT_TOKEN/source/kind",
          code: "INVALID_VALUE",
        },
      ]);
      assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });
      const refused = await api.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/agents/provision`,
        headers,
        payload: {
          requestId: `req_${randomUUID()}`,
          development: true,
          name: `Unsupported managed Harness ${randomUUID()}`,
          configuration,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: bot.id },
        },
      });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json().error.code, "RESOURCE_CONFLICT");
      assert.equal(
        refused.json().error.message,
        "A Dedicated startup model Source cannot also be bound to the separate Gateway.",
      );
      assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });
      // Dedicated OpenClaw without a provisioning Sandbox is already known to be impossible.
      // Refuse it before resolving either Slack Source or contacting Slack.
      const unsupportedNative = await api.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/agents/provision`,
        headers,
        payload: {
          requestId: `req_${randomUUID()}`,
          development: true,
          name: `Unsupported native Harness ${randomUUID()}`,
          configuration: {
            ...configuration,
            values: {
              ...createHarnessConfiguration("openclaw", "gpt-4.1"),
              channels: configuration.values.channels,
            },
          },
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: model.id },
        },
      });
      assert.equal(unsupportedNative.statusCode, 409, unsupportedNative.body);
      assert.equal(unsupportedNative.json().error.code, "RESOURCE_CONFLICT");
      assert.match(
        unsupportedNative.json().error.message,
        /^Dedicated OpenClaw requires a provisioning SandboxDriver with networking, filesystem, and process containment\./,
      );
      assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });
    } finally {
      await api.close();
    }
    const otherCompute = createTestKubernetesComputeDriver(`other-${randomUUID()}`, {
      gatewayRuntime: true,
      channelRuntime: true,
      privateStatus: true,
    });
    const delivery = async () =>
      (await controller.getNamespaceAgentCapabilities(fixture.actor.id, namespaceId))
        .dedicatedModelDelivery;
    assert.equal(await delivery(), "direct");
    controller.registerDriver(otherCompute);
    controller.selectDriver("compute", otherCompute.id);
    try {
      assert.equal(
        await delivery(),
        undefined,
        "do not offer a startup copy that admission will refuse",
      );
      await assert.rejects(controller.provisionAgent(callerId, request()), {
        message: /do not support direct Source delivery/,
      });
      assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });
    } finally {
      controller.selectDriver("compute", compute.id);
    }
  },
);

cases.revisionTest(
  "Slack Source provisioning rechecks exact grants after custody",
  async (fixture, context) => {
    const { controller, namespaceId, botGrant, callerId, request, effects, pauseBot } =
      await slackChannelSourceFixture(fixture, context);
    const gate = pauseBot();
    const denied = controller.provisionAgent(callerId, request());
    try {
      await Promise.race([
        gate.entered.promise,
        denied.then(
          () => assert.fail("provisioning completed before custody read"),
          (error: unknown) => Promise.reject(error),
        ),
      ]);
      // Revocation commits while TokenService awaits the actual Kubernetes custody read.
      await controller.deleteIAMAccessBinding(fixture.actor.id, namespaceId, botGrant.id);
      gate.release.resolve();
      await assert.rejects(denied, (error: Error) => error.name === "AuthorizationDeniedError");
      assert.equal(effects.providerCalls, 0);
      await assert.rejects(
        controller.provisionAgent(callerId, request()),
        (error: Error) => error.name === "AuthorizationDeniedError",
      );
      assert.equal(
        effects.botCustodyReads,
        1,
        "a denied Source must not reach TokenService custody",
      );
      const work = await fixture.observerPool.query(
        "SELECT count(*)::int AS count FROM occ.agent_provisioning_work WHERE namespace_id=$1",
        [namespaceId],
      );
      assert.equal(work.rows[0].count, 0);
    } finally {
      gate.release.resolve();
      await denied.catch(() => undefined);
    }
  },
);

cases.revisionTest(
  "Slack Source provisioning rechecks target authority before custody and provider use",
  async (fixture, context) => {
    const {
      controller,
      namespaceId,
      callerId,
      targetGrants,
      configurationDriver,
      request,
      effects,
      pauseBot,
    } = await slackChannelSourceFixture(fixture, context);
    const configurationEntered = Promise.withResolvers<void>();
    const configurationRelease = Promise.withResolvers<void>();
    const validate = configurationDriver.validate.bind(configurationDriver);
    let holdConfiguration = true;
    context.mock.method(
      configurationDriver,
      "validate",
      async (configuration: Parameters<typeof configurationDriver.validate>[0]) => {
        await validate(configuration);
        if (holdConfiguration) {
          holdConfiguration = false;
          configurationEntered.resolve();
          await configurationRelease.promise;
        }
      },
    );

    // The Agent create grant can disappear while Configuration validation is outside the transaction.
    const beforeCustody = controller.provisionAgent(callerId, request());
    try {
      await Promise.race([configurationEntered.promise, beforeCustody]);
      const revokedAgent = await fixture.observerPool.query(
        "DELETE FROM occ.iam_access_bindings WHERE id=$1",
        [targetGrants.agent.id],
      );
      assert.equal(revokedAgent.rowCount, 1);
      configurationRelease.resolve();
      await assert.rejects(
        beforeCustody,
        (error: Error) => error.name === "AuthorizationDeniedError",
      );
      assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });
      await fixture.observerPool.query(
        "INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id) VALUES ($1, NULL, $2, $3)",
        [targetGrants.agent.id, callerId, targetGrants.agent.roleId],
      );

      // A Configuration create grant revoked during the actual custody read must fence Slack dispatch.
      const gate = pauseBot();
      const beforeProvider = controller.provisionAgent(callerId, request());
      try {
        await Promise.race([gate.entered.promise, beforeProvider]);
        const revokedConfiguration = await fixture.observerPool.query(
          "DELETE FROM occ.iam_access_bindings WHERE id=$1",
          [targetGrants.configuration.id],
        );
        assert.equal(revokedConfiguration.rowCount, 1);
        gate.release.resolve();
        await assert.rejects(
          beforeProvider,
          (error: Error) => error.name === "AuthorizationDeniedError",
        );
        assert.equal(effects.providerCalls, 0);
      } finally {
        gate.release.resolve();
        await beforeProvider.catch(() => undefined);
      }
      const work = await fixture.observerPool.query(
        "SELECT count(*)::int AS count FROM occ.agent_provisioning_work WHERE namespace_id=$1",
        [namespaceId],
      );
      assert.equal(work.rows[0].count, 0);
    } finally {
      configurationRelease.resolve();
      await beforeCustody.catch(() => undefined);
    }
  },
);

cases.revisionTest(
  "Slack Source provisioning refuses a Source deleted during custody before provider use",
  async (fixture, context) => {
    const { controller, namespaceId, bot, request, effects, pauseBot } =
      await slackChannelSourceFixture(fixture, context);
    const gate = pauseBot();
    // The administrator keeps broad Source authority after deletion, so this checks Source
    // currentness itself rather than the removal of the caller's exact Source grant.
    const pending = controller.provisionAgent(fixture.actor.id, request());
    try {
      await Promise.race([gate.entered.promise, pending]);
      await controller.deleteCredentialSource(
        fixture.actor.id,
        namespaceId,
        bot.id,
        (_removed, phase) => ({
          ...auditEvent(
            fixture.installation.id,
            namespaceId,
            fixture.actor.id,
            "openclaw.credential_sources.delete",
            bot.ref,
          ),
          ...(phase === undefined ? {} : { details: { phase } }),
        }),
      );
      gate.release.resolve();
      await assert.rejects(pending, {
        message: "Channel credentials require a ready static TokenService Credential Source.",
      });
      assert.equal(effects.providerCalls, 0);
      const work = await fixture.observerPool.query(
        "SELECT count(*)::int AS count FROM occ.agent_provisioning_work WHERE namespace_id=$1",
        [namespaceId],
      );
      assert.equal(work.rows[0].count, 0);
    } finally {
      gate.release.resolve();
      await pending.catch(() => undefined);
    }
  },
);

cases.revisionTest(
  "Slack Source deployment fences embedded topology and changed Configuration",
  async (fixture, context) => {
    const { controller, namespaceId, model, configuration, harnessAuth, effects, pauseBot } =
      await slackChannelSourceFixture(fixture, context);
    // This Agent exists before its Configuration gains Slack Source bindings; deployment must
    // refuse the unsupported embedded topology before Source custody or Slack HTTP.
    const embeddedValues = createHarnessConfiguration("openclaw", "gpt-4.1");
    const embeddedConfiguration = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      kind: "agent",
      values: embeddedValues,
    });
    const embeddedAgent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Embedded OpenClaw ${randomUUID()}`,
        configurationId: embeddedConfiguration.id,
        executionMode: "embedded",
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
      },
      resolveApprovedHarness,
    );
    await controller.updateConfiguration(fixture.actor.id, {
      namespaceId,
      configurationId: embeddedConfiguration.id,
      values: { ...embeddedValues, channels: configuration.values.channels },
      secretBindings: configuration.secretBindings,
    });
    await assert.rejects(
      controller.deployAgent(
        fixture.actor.id,
        { namespaceId, agentId: embeddedAgent.id, development: true },
        resolveApprovedHarness,
      ),
      { message: "Channel Source bindings require a dedicated Agent workload." },
    );
    assert.deepEqual(effects, { providerCalls: 0, botCustodyReads: 0, appCustodyReads: 0 });

    const saved = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      ...configuration,
    });
    const agent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Slack Source deploy ${randomUUID()}`,
        configurationId: saved.id,
        executionMode: "dedicated",
        harnessAuth,
        credentialSources: [{ sourceId: harnessAuth.sourceId }],
      },
      resolveApprovedHarness,
    );
    const gate = pauseBot();
    const changedDeploy = controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    try {
      await Promise.race([
        gate.entered.promise,
        changedDeploy.then(
          () => assert.fail("deployment completed before custody read"),
          (error: unknown) => Promise.reject(error),
        ),
      ]);
      // Configuration update commits while owner I/O waits. The stale prepared binding must not reach Slack.
      await controller.updateConfiguration(fixture.actor.id, {
        namespaceId,
        configurationId: saved.id,
        values: createHarnessConfiguration("codex", "gpt-5"),
        secretBindings: {},
      });
      gate.release.resolve();
      await assert.rejects(changedDeploy, {
        message: "The Agent or Configuration changed after Channel validation was prepared.",
      });
      assert.equal(effects.providerCalls, 0);
    } finally {
      gate.release.resolve();
      await changedDeploy.catch(() => undefined);
    }
  },
);

cases.revisionTest(
  "the Worker rechecks the exact Source grant after OCC TokenService reads custody and before Gateway launch",
  async (fixture, context) => {
    const {
      compute,
      controller,
      core,
      runtime,
      transport,
      namespaceId,
      placeholder,
      stagedWrites,
      enroll,
      beforeEnrollment,
    } = await gatewaySourceWorkerFixture(fixture, context);
    const source = await enroll();
    const secondSource = await enroll();
    const custodyKeys = [...core.secrets.keys()].filter((key) => !beforeEnrollment.has(key));
    assert.equal(custodyKeys.length, 2);
    const model = await enroll(randomUUID(), "codex-pat");
    const configuration = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      kind: "agent",
      values: {
        ...createHarnessConfiguration("codex", "gpt-5"),
        cron: { webhookToken: "${GW_HOOK_TOKEN}" },
      },
      secretBindings: {
        GW_HOOK_ALIAS: { source: source.ref },
        GW_HOOK_TOKEN: { source: source.ref },
        GW_SECOND_TOKEN: { source: secondSource.ref },
      },
    });
    const agent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Gateway grant race ${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
      },
      resolveApprovedHarness,
    );
    const revision = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    placeholder.id = revision.id;
    const grant = await fixture.observerPool.query<{ id: string }>(
      `SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id = $1
       AND resource_kind = 'credential_source' AND resource_id = $2`,
      [agent.servicePrincipalId, secondSource.id],
    );
    assert.equal(grant.rowCount, 1);

    // Pause the real Kubernetes Secret Driver's custody read after the API supplied bytes.
    // PostgreSQL IAM remains live, so revocation can commit during owner I/O.
    let reached = false;
    let firstSourceReads = 0;
    const release = Promise.withResolvers<void>();
    const read = core.readNamespacedSecret.bind(core);
    context.mock.method(
      core,
      "readNamespacedSecret",
      async (request: { namespace: string; name: string }) => {
        const secret = await read(request);
        const key = `${request.namespace}/${request.name}`;
        if (key === custodyKeys[0]) {
          firstSourceReads += 1;
        }
        if (key === custodyKeys[1]) {
          reached = true;
          await release.promise;
        }
        return secret;
      },
    );
    const events: unknown[] = [];
    try {
      await fixture.start(compute, {
        transformDrivers: () => runtime,
        emit: (event) => events.push(event),
      });
      await waitFor("the OCC TokenService custody read", async () => {
        if (reached) {
          return true;
        }
        const result = await fixture.workResult({
          id: revision.id,
          idempotencyKey: `agent_revision:${revision.id}:reconcile`,
        });
        assert.equal(
          result.rows[0]?.reason_code,
          null,
          `Worker failed before reading custody: ${JSON.stringify(events.slice(-2))}`,
        );
        return undefined;
      });
      await controller.deleteIAMAccessBinding(fixture.actor.id, namespaceId, grant.rows[0]!.id);
    } finally {
      release.resolve();
    }
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "failed_permanent");
    assert.equal((await fixture.workResult(work)).rows[0]?.reason_code, "AUTHORIZATION_DENIED");
    const audit = await waitForAuditRows(
      fixture.waitForAudit,
      "revoked credential source denial audit",
      async () => {
        const result = await fixture.observerPool.query(
          `SELECT actor_id, details->'__occAuditMetadata'->'authorization' AS authorization,
                  details - '__occAuditMetadata' AS details
           FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND kind='authorization_denial'`,
          [namespaceId, agent.id],
        );
        return result.rows.length > 0 ? result : undefined;
      },
    );
    assert.deepEqual(audit.rows, [
      {
        actor_id: fixture.actor.id,
        authorization: {
          principalId: agent.servicePrincipalId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: secondSource.id },
        },
        details: { revisionId: revision.id },
      },
    ]);
    assert.equal(firstSourceReads, 1, "the first Source's alias must not cause another owner read");
    assert.deepEqual(
      stagedWrites,
      [],
      "revoked material must never be written, even if cleanup runs",
    );
    assert.equal(
      transport.templates.some(({ name }) => name.startsWith("gateway-")),
      false,
    );
  },
);

cases.revisionTest(
  "the Worker permanently refuses Gateway credentials that exceed one Kubernetes Secret",
  async (fixture, context) => {
    const {
      compute,
      controller,
      core,
      runtime,
      transport,
      namespaceId,
      placeholder,
      stagedWrites,
      enroll,
      beforeEnrollment,
    } = await gatewaySourceWorkerFixture(fixture, context);
    const source = await enroll("x".repeat(65_000));
    const custodyKeys = [...core.secrets.keys()].filter((key) => !beforeEnrollment.has(key));
    assert.equal(custodyKeys.length, 1);
    const model = await enroll(randomUUID(), "codex-pat");
    // Each alias is legal; their combined decoded values exceed the one-Secret limit.
    const secretBindings = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`GW_LARGE_${index}`, { source: source.ref }]),
    );
    const configuration = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5"),
      secretBindings,
    });
    const agent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Gateway size refusal ${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
      },
      resolveApprovedHarness,
    );
    const revision = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    placeholder.id = revision.id;
    await fixture.start(compute, { transformDrivers: () => runtime });
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    assert.equal((await fixture.work(work, "failed_permanent")).attempt_count, 1);
    assert.equal(
      (await fixture.workResult(work)).rows[0]?.reason_code,
      "GATEWAY_CREDENTIAL_DELIVERY_REFUSED",
    );
    assert.deepEqual(stagedWrites, [], "oversized values must never be staged");
    assert.equal(
      transport.templates.some(({ name }) => name.startsWith("gateway-")),
      false,
    );
    assert.ok(core.secrets.has(custodyKeys[0]!), "refusal must preserve owner custody");
  },
);

async function gatewaySourceCandidate(
  fixture: RevisionFixture,
  scenario: Awaited<ReturnType<typeof gatewaySourceWorkerFixture>>,
  { bindGateway = true } = {},
) {
  const { controller, core, namespaceId } = scenario;
  const source = await scenario.enroll();
  const custodyKey = [...core.secrets.keys()].find((key) => !scenario.beforeEnrollment.has(key));
  assert.ok(custodyKey);
  const custody = structuredClone(core.secrets.get(custodyKey));
  const model = await scenario.enroll(randomUUID(), "codex-pat");
  const configuration = await controller.createConfiguration(fixture.actor.id, {
    namespaceId,
    kind: "agent",
    values: createHarnessConfiguration("codex", "gpt-5"),
    ...(bindGateway && { secretBindings: { GW_HOOK_TOKEN: { source: source.ref } } }),
  });
  const agent = await controller.createAgent(
    fixture.actor.id,
    {
      namespaceId,
      name: `Gateway abandonment ${randomUUID()}`,
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: model.id },
      credentialSources: [{ sourceId: model.id }],
    },
    resolveApprovedHarness,
  );
  const revision = await controller.deployAgent(
    fixture.actor.id,
    { namespaceId, agentId: agent.id, development: true },
    resolveApprovedHarness,
  );
  scenario.placeholder.id = revision.id;
  return { source, custodyKey, custody, agent, revision };
}

for (const timing of ["before", "during"] as const) {
  cases.revisionTest(
    `the Worker resumes direct Harness delivery when a newer deployment loses access ${timing} preparation`,
    async (fixture, context) => {
      const scenario = await gatewaySourceWorkerFixture(fixture, context);
      const { controller, compute, runtime, namespaceId, harnessWrites } = scenario;
      const actor = fixture.actor.id;
      const { source, agent, revision } = await gatewaySourceCandidate(fixture, scenario, {
        bindGateway: false,
      });
      const target = { namespaceId, agentId: agent.id };
      const next = await controller.createConfiguration(actor, {
        namespaceId,
        kind: "agent",
        values: createHarnessConfiguration("openclaw", "gpt-4.1"),
      });

      const prepare = compute.prepareRevision.bind(compute);
      let newer: Readonly<AgentRevision> | undefined;
      const outcomes: (string | null | undefined)[] = [];
      let snapshot: string | undefined;
      if (timing === "during") {
        // The API applied the new Gateway snapshot, but the Worker lost the reply.
        // Revoke before retry so the Worker must stop the partially prepared version.
        const clients = (await Reflect.get(
          compute,
          "apiClients",
        )) as typeof scenario.transport.clients;
        const apply = clients.core.patchNamespacedConfigMap!;
        clients.core.patchNamespacedConfigMap = async (request) => {
          const result = await apply(request);
          const { name, annotations } = request.body.metadata;
          if (asRecord(annotations)?.["openclaw.dev/configuration-id"] === next.id) {
            snapshot = scenario.transport.key("ConfigMap", name, scenario.namespace);
            assert.ok(scenario.transport.objects.has(snapshot));
            await removeSourceGrant(fixture, agent, source.id);
            throw new Error("controlled ConfigMap apply failure");
          }
          return result;
        };
      }
      // Admit a competing Embedded deployment during the retry, after the first pass
      // staged Codex's key. Only signal simulated Pod readiness after Compute prepares
      // again. The other deployment must already have failed by then.
      context.mock.method(compute, "prepareRevision", (async (candidate, credentials) => {
        if (!newer && harnessWrites.length > 0) {
          await controller.updateAgent(
            actor,
            {
              ...target,
              configurationId: next.id,
              executionMode: "embedded",
              harnessAuth: { method: "credential_source", sourceId: source.id },
              credentialSources: [{ sourceId: source.id }],
            },
            resolveApprovedHarness,
          );
          newer = await controller.deployAgent(
            actor,
            { ...target, development: true },
            resolveApprovedHarness,
          );
          if (timing === "before") {
            await removeSourceGrant(fixture, agent, source.id);
          }
        }
        const observed = await prepare(candidate, credentials);
        if (!newer || candidate.id === newer.id) {
          return observed;
        }
        const result = await fixture.workResult({
          id: newer.id,
          idempotencyKey: `agent_revision:${newer.id}:reconcile`,
        });
        outcomes.push(result.rows[0]?.reason_code);
        return { ...observed, ready: true };
      }) satisfies ComputeDriver["prepareRevision"]);
      context.mock.method(compute, "activateRevision", async () => {});
      await fixture.start(compute, { transformDrivers: () => runtime });
      await fixture.work(
        { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
        "succeeded",
      );
      assert.equal(outcomes[0], "AUTHORIZATION_DENIED");
      if (timing === "during") {
        assert.ok(snapshot);
        assert.equal(
          scenario.transport.objects.has(snapshot),
          false,
          "the refused version was retired",
        );
      }
      assert.equal(harnessWrites.length, 1, "the Worker creates the Harness copy only once");
      assert.equal(
        (await controller.getAgent(actor, namespaceId, agent.id)).activeRevisionId,
        revision.id,
      );
    },
  );
}

cases.revisionTest(
  "the Worker denies reuse of a staged Gateway credential after Source authority is revoked",
  async (fixture, context) => {
    const scenario = await gatewaySourceWorkerFixture(fixture, context);
    const { compute, controller, core, runtime, transport, namespaceId, namespace, stagedWrites } =
      scenario;
    const { source, custodyKey, custody, agent, revision } = await gatewaySourceCandidate(
      fixture,
      scenario,
    );
    const grant = await fixture.observerPool.query<{ id: string }>(
      `SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id = $1
       AND resource_kind = 'credential_source' AND resource_id = $2`,
      [agent.servicePrincipalId, source.id],
    );
    assert.equal(grant.rowCount, 1);

    const clients = (await Reflect.get(compute, "apiClients")) as typeof transport.clients;
    const readSecret = clients.core.readNamespacedSecret!;
    let applies = 0;
    let gatewayDeploymentName: string | undefined;
    let reuseReads = 0;
    for (const method of ["createNamespacedDeployment", "patchNamespacedDeployment"] as const) {
      const write = clients.apps[method]!;
      clients.apps[method] = async (request) => {
        if (!request.body.metadata.name.startsWith("gateway-")) {
          return write(request);
        }
        applies += 1;
        gatewayDeploymentName = request.body.metadata.name;
        const applied = await write(request);
        if (applies === 1) {
          assert.ok(
            transport.objects.has(transport.key("Deployment", gatewayDeploymentName, namespace)),
          );
          // An uncertain write creates the real candidate Deployment and stage, then causes a retry.
          throw new Error("controlled Gateway Deployment apply failure");
        }
        return applied;
      };
    }
    clients.core.readNamespacedSecret = async (request) => {
      const secret = await readSecret(request);
      if (applies === 1 && request.name === stagedWrites[0] && reuseReads === 0) {
        reuseReads += 1;
        assert.ok(transport.objects.has(transport.key("Secret", request.name, namespace)));
        // The retry passed earlier IAM checks. Revoke only after Compute finds the existing stage,
        // so denial now depends on the authorization callback immediately before Deployment apply.
        await controller.deleteIAMAccessBinding(fixture.actor.id, namespaceId, grant.rows[0]!.id);
      }
      return secret;
    };

    await fixture.start(compute, { transformDrivers: () => runtime });
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "failed_permanent");
    assert.equal((await fixture.workResult(work)).rows[0]?.reason_code, "AUTHORIZATION_DENIED");
    assert.equal(reuseReads, 1, "the denial must follow the existing stage read");
    assert.equal(applies, 1, "revocation must prevent the retry's Gateway Deployment mutation");
    assert.equal(stagedWrites.length, 1, "the retry must reuse the already staged revision copy");
    assert.ok(gatewayDeploymentName);
    assert.equal(
      transport.objects.has(transport.key("Deployment", gatewayDeploymentName, namespace)),
      false,
      "the refused candidate Gateway Deployment must be removed",
    );
    assert.equal(
      transport.objects.has(transport.key("Secret", stagedWrites[0]!, namespace)),
      false,
      "the refused candidate's staged credential must be removed",
    );
    assert.deepEqual(core.secrets.get(custodyKey), custody, "the Source owner retains custody");
    const denial = await waitForAuditRows(
      fixture.waitForAudit,
      "staged credential denial audit",
      async () => {
        const result = await fixture.observerPool.query(
          `SELECT actor_id, details->'__occAuditMetadata'->'authorization' AS authorization,
                  details - '__occAuditMetadata' AS details
           FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND kind='authorization_denial'`,
          [namespaceId, agent.id],
        );
        return result.rows.length > 0 ? result : undefined;
      },
    );
    assert.deepEqual(denial.rows, [
      {
        actor_id: fixture.actor.id,
        authorization: {
          principalId: agent.servicePrincipalId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: source.id },
        },
        details: { revisionId: revision.id },
      },
    ]);
  },
);

cases.revisionTest(
  "the Worker reports a withdrawn Gateway Source before resolving or staging credentials",
  async (fixture, context) => {
    const scenario = await gatewaySourceWorkerFixture(fixture, context);
    const { controller, namespaceId, stagedWrites, transport } = scenario;
    const {
      source,
      custodyKey,
      agent,
      revision: serving,
    } = await gatewaySourceCandidate(fixture, scenario);
    await activateFixtureGateway(fixture, context, scenario, serving);
    await fixture.stop();

    // Withdraw while the previous revision is serving and its successor is queued.
    const revision = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    const withdrawal = await controller.withdrawAgentCredentialSource(fixture.actor.id, {
      namespaceId,
      agentId: agent.id,
      credentialSourceId: source.id,
    });
    assert.equal(withdrawal.revisionId, serving.id);
    assert.equal(withdrawal.state, "pending");
    const queued = await fixture.state.read((view) =>
      view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, source.id),
    );
    assert.equal(queued?.state, "pending");
    const reads = context.mock.method(scenario.core, "readNamespacedSecret");
    const staged = stagedWrites.length;
    const launched = transport.templates.length;
    await fixture.start(scenario.compute, { transformDrivers: () => scenario.runtime });
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    assert.equal((await fixture.work(work, "failed_permanent")).attempt_count, 1);
    assert.equal(
      (await fixture.workResult(work)).rows[0]?.reason_code,
      "CREDENTIAL_SOURCE_UNAVAILABLE",
    );
    assert.ok(
      !reads.mock.calls.some(
        ({ arguments: [input] }) => `${input.namespace}/${input.name}` === custodyKey,
      ),
      "the Worker must refuse before reading the withdrawn Source value",
    );
    assert.equal(stagedWrites.length, staged, "the withdrawn Source must not be staged again");
    assert.equal(transport.templates.length, launched, "the successor must not launch");
  },
);

// Compute writes the real Gateway spec. Only Pod readiness and activation I/O are controlled.
async function activateFixtureGateway(
  fixture: RevisionFixture,
  context: TestContext,
  scenario: Awaited<ReturnType<typeof gatewaySourceWorkerFixture>>,
  revision: Readonly<AgentRevision>,
  configurationDriver = scenario.runtime.configurationDriver,
) {
  const { compute, runtime, transport, placeholder } = scenario;
  placeholder.id = revision.id;
  const prepare = compute.prepareRevision.bind(compute);
  context.mock.method(
    compute,
    "prepareRevision",
    (async (candidate, revisionContext) => {
      const observed = await prepare(candidate, revisionContext);
      assert.ok(transport.templates.some(({ name }) => name.startsWith("gateway-")));
      return { ...observed, ready: true };
    }) satisfies ComputeDriver["prepareRevision"],
    { times: 1 },
  );
  context.mock.method(compute, "activateRevision", async () => {}, { times: 1 });
  await fixture.start(compute, { transformDrivers: () => ({ ...runtime, configurationDriver }) });
  await fixture.work(
    { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
    "succeeded",
  );
}

test(
  "the Worker refuses Gateway launch when the Envoy Source is withdrawn after preparation",
  requiresPostgres,
  async (context) => {
    const fixture = await cases.setup(context, { maxAttempts: 1 });
    const scenario = await slackChannelSourceFixture(fixture, context);
    const {
      compute,
      controller,
      transport,
      configurationDriver,
      configuration,
      harnessAuth,
      enroll,
      namespace,
      namespaceId,
      placeholder,
    } = scenario;
    const basic = `Basic ${Buffer.from(`fixture:${randomUUID()}`).toString("base64")}`;
    const source = await enroll(basic, null);
    const egress = Reflect.get(compute, "channelEgress") as KubernetesChannelEgress;
    assert.ok(egress);
    // Control Envoy and workload readiness. OCC and Kubernetes Compute still own
    // admission, Source resolution, withdrawal, and the Gateway Deployment request.
    context.mock.method(egress, "available", async () => true);
    context.mock.method(egress, "admitProxy", async () => "approved-proxy-fixture");
    context.mock.method(egress, "retire", async () => {});
    const saved = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      ...configuration,
    });
    const agent = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: `Withdrawn upstream credential ${randomUUID()}`,
        configurationId: saved.id,
        executionMode: "dedicated",
        harnessAuth,
        credentialSources: [{ sourceId: harnessAuth.sourceId }],
        networkProxy: { url: "https://proxy.example:8443", credentialSourceId: source.id },
      },
      resolveApprovedHarness,
    );
    const prior = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    let preparationCompleted = false;
    context.mock.method(egress, "prepare", (async (
      preparedRevision,
      gatewayNamespace,
      routing,
      revisionContext,
      signal,
    ) => {
      const credential = revisionContext?.networkProxyCredential;
      assert.ok(credential);
      assert.equal((await credential.resolve(signal)).value, basic);
      await credential.authorize(signal);
      const { serviceName, envoyNamespace, listenerPortStart } = channelEgressOptions;
      routing.proxyUrl = `http://${serviceName}.${envoyNamespace}.svc:${listenerPortStart}`;
      routing.binding = {
        id: "fixture-channel-egress",
        namespaceId,
        namespace: gatewayNamespace,
        agentId: agent.id,
        revisionId: preparedRevision.id,
        policyHash: "prepared-fixture",
        port: listenerPortStart,
        state: "active",
      };
      if (preparedRevision.id !== prior.id) {
        // Withdraw from the serving revision while the successor is between Envoy
        // preparation and Gateway creation. OCC also withdraws the admitted successor.
        const withdrawal = await controller.withdrawAgentCredentialSource(fixture.actor.id, {
          namespaceId,
          agentId: agent.id,
          credentialSourceId: source.id,
        });
        assert.equal(withdrawal.revisionId, prior.id);
        assert.equal(withdrawal.state, "pending");
        const successor = await fixture.state.read((view) =>
          view.credentialSources.findCredentialWithdrawal(
            namespaceId,
            preparedRevision.id,
            source.id,
          ),
        );
        assert.equal(successor?.state, "pending");
        preparationCompleted = true;
      }
    }) satisfies KubernetesChannelEgress["prepare"]);
    await activateFixtureGateway(fixture, context, scenario, prior, configurationDriver);
    // A lost Gateway is recreated during successor preparation. Keep the active
    // OCC revision and remove only the fixture Deployment before admitting again.
    const gatewayName = transport.templates.find(({ name }) => name.startsWith("gateway-"))?.name;
    assert.ok(gatewayName);
    await transport.clients.apps.deleteNamespacedDeployment!({ name: gatewayName, namespace });
    const priorLaunches = transport.templates.filter(({ name }) => name === gatewayName).length;
    const revision = await controller.deployAgent(
      fixture.actor.id,
      { namespaceId, agentId: agent.id, development: true },
      resolveApprovedHarness,
    );
    placeholder.id = revision.id;
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "failed_permanent");
    assert.ok(
      preparationCompleted,
      "withdrawal followed successful authorization in Envoy preparation",
    );
    assert.equal(
      transport.templates.filter(({ name }) => name === gatewayName).length,
      priorLaunches,
      "a withdrawn Envoy Source must block the Gateway write",
    );
    assert.equal((await fixture.workResult(work)).rows[0]?.reason_code, "DEPENDENCY_UNAVAILABLE");
  },
);

test(
  "the Worker removes an abandoned Gateway Source copy after Deployment retries and Pod termination",
  requiresPostgres,
  async (context) => {
    const fixture = await cases.setup(context, { maxAttempts: 2 });
    const scenario = await gatewaySourceWorkerFixture(fixture, context);
    const { compute, core, runtime, transport, namespaceId, namespace, stagedWrites } = scenario;
    const { custodyKey, custody, agent, revision } = await gatewaySourceCandidate(
      fixture,
      scenario,
    );
    const clients = (await Reflect.get(compute, "apiClients")) as typeof transport.clients;
    const deleteDeployment = clients.apps.deleteNamespacedDeployment!;
    const deleteSecret = clients.core.deleteNamespacedSecret!;
    const order: string[] = [];
    let applies = 0;
    let gatewayDeleted = false;
    let podObserved = false;
    for (const method of ["createNamespacedDeployment", "patchNamespacedDeployment"] as const) {
      const write = clients.apps[method]!;
      clients.apps[method] = async (request) => {
        if (!request.body.metadata.name.startsWith("gateway-")) {
          return write(request);
        }
        applies += 1;
        // An uncertain write can create the Deployment even though the client receives an error.
        await write(request);
        throw new Error("controlled Gateway Deployment apply failure");
      };
    }
    clients.apps.deleteNamespacedDeployment = async (request) => {
      if (request.name.startsWith("gateway-")) {
        gatewayDeleted = true;
        order.push("deployment-deleted");
      }
      await deleteDeployment(request);
    };
    clients.core.listNamespacedPod = async (request) => {
      if (
        gatewayDeleted &&
        request.labelSelector?.includes(`openclaw.dev/revision=${revision.id}`) &&
        request.labelSelector.includes("openclaw.dev/workload-role=gateway")
      ) {
        if (!podObserved) {
          podObserved = true;
          assert.ok(transport.objects.has(transport.key("Secret", stagedWrites[0]!, namespace)));
          order.push("pod-present");
          return {
            items: [
              {
                apiVersion: "v1" as const,
                kind: "Pod" as const,
                metadata: {
                  name: "terminating-gateway",
                  namespace,
                  labels: {
                    "openclaw.dev/namespace": namespaceId,
                    "openclaw.dev/agent": agent.id,
                    "openclaw.dev/revision": revision.id,
                    "openclaw.dev/workload-role": "gateway",
                  },
                },
                status: {},
              },
            ],
          };
        }
        order.push("pods-absent");
      }
      return { items: [] };
    };
    clients.core.deleteNamespacedSecret = async (request) => {
      if (request.name.startsWith("gateway-secrets-")) {
        order.push("staged-secret-deleted");
      }
      await deleteSecret(request);
    };
    await fixture.start(compute, { transformDrivers: () => runtime });
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "failed_permanent");
    assert.equal((await fixture.workResult(work)).rows[0]?.reason_code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(applies, 2);
    assert.equal(stagedWrites.length, 1);
    assert.equal(
      transport.objects.has(transport.key("Secret", stagedWrites[0]!, namespace)),
      false,
    );
    assert.deepEqual(order, [
      "deployment-deleted",
      "pod-present",
      "pods-absent",
      "staged-secret-deleted",
    ]);
    assert.deepEqual(core.secrets.get(custodyKey), custody, "owner custody survives abandonment");
  },
);

test(
  "the Worker retains failed-preparation cleanup while an abandoned Gateway Source revision cannot be read",
  requiresPostgres,
  async (context) => {
    const fixture = await cases.setup(context, { maxAttempts: 1 });
    const scenario = await gatewaySourceWorkerFixture(fixture, context);
    const { compute, core, runtime, transport, namespace, stagedWrites } = scenario;
    const { custodyKey, custody, revision } = await gatewaySourceCandidate(fixture, scenario);

    // Admitted revisions are immutable. Inject the established reader refusal only after
    // staging and uncertain apply, rather than manufacturing invalid persisted state.
    let invalid = false;
    const read = PostgresPlatformState.prototype.read;
    PostgresPlatformState.prototype.read = function <T>(
      work: (view: PlatformReadView) => Promise<T>,
    ): Promise<T> {
      return (read<T>).call(this, (view) =>
        work({
          ...view,
          revisions: {
            ...view.revisions,
            async findRevision(ns, owner, id) {
              if (invalid && id === revision.id) {
                throw new PersistedStateInvalidError("Persisted AgentRevision summary is invalid.");
              }
              return view.revisions.findRevision(ns, owner, id);
            },
          },
        }),
      );
    };
    try {
      const clients = (await Reflect.get(compute, "apiClients")) as typeof transport.clients;
      let gatewayName: string | undefined;
      for (const method of ["createNamespacedDeployment", "patchNamespacedDeployment"] as const) {
        const write = clients.apps[method]!;
        clients.apps[method] = async (request) => {
          if (!request.body.metadata.name.startsWith("gateway-")) {
            return write(request);
          }
          gatewayName = request.body.metadata.name;
          await write(request);
          invalid = true;
          throw new Error("controlled Gateway Deployment apply failure");
        };
      }
      await fixture.start(compute, { transformDrivers: () => runtime });
      const deployment = {
        id: revision.id,
        idempotencyKey: `agent_revision:${revision.id}:reconcile`,
      };
      await fixture.work(deployment, "failed_permanent");
      assert.equal(
        (await fixture.workResult(deployment)).rows[0]?.reason_code,
        "DEPENDENCY_UNAVAILABLE",
      );

      // The terminal deployment and cleanup ownership are committed together. The cleanup
      // must defer, preserving the staged copy, until the exact immutable revision is readable.
      const cleanupKey = await waitFor("failed-preparation cleanup deferral", async () => {
        const result = await fixture.observerPool.query<{ idempotency_key: string; state: string }>(
          `SELECT idempotency_key, state FROM occ.controller_work
           WHERE revision_id = $1 AND idempotency_key <> $2`,
          [revision.id, deployment.idempotencyKey],
        );
        const cleanup = result.rows[0];
        if (result.rows.length !== 1 || cleanup?.state !== "queued") {
          return undefined;
        }
        const attempt = await fixture.state.read((view) =>
          view.operations.findWorkAttempt(cleanup.idempotency_key),
        );
        return attempt?.code === "REPOSITORY_CLEANUP_PENDING" ? cleanup.idempotency_key : undefined;
      });
      assert.equal(stagedWrites.length, 1);
      assert.ok(transport.objects.has(transport.key("Secret", stagedWrites[0]!, namespace)));
      assert.ok(gatewayName);
      assert.ok(transport.objects.has(transport.key("Deployment", gatewayName, namespace)));

      invalid = false;
      // Advance only this deferred cleanup; do not wait on the production backoff clock.
      await fixture.observerPool.query(
        `UPDATE occ.controller_work SET available_at = clock_timestamp()
         WHERE idempotency_key = $1 AND state = 'queued'`,
        [cleanupKey],
      );
      await fixture.work({ id: revision.id, idempotencyKey: cleanupKey }, "succeeded");
      assert.equal(
        transport.objects.has(transport.key("Deployment", gatewayName, namespace)),
        false,
      );
      assert.equal(
        transport.objects.has(transport.key("Secret", stagedWrites[0]!, namespace)),
        false,
      );
      assert.deepEqual(core.secrets.get(custodyKey), custody, "owner custody survives cleanup");
    } finally {
      PostgresPlatformState.prototype.read = read;
    }
  },
);

// Admission and stop run on the real KubernetesComputeDriver. Workload readiness is controlled,
// and each lifecycle call is recorded in order.
function recordingCompute(
  fixture: RevisionFixture,
  events: string[],
  realCompute: KubernetesComputeDriver,
) {
  return Object.assign(Object.create(realCompute), {
    async prepareRevision(revision: AgentRevision) {
      realCompute.validateExecutionAdmission(revision, "stored");
      events.push(`prepare:${revision.id}`);
      return {
        ...(await fixture.compute.prepareRevision(revision)),
        ready: true,
      };
    },
    async activateRevision(revision: AgentRevision) {
      realCompute.validateExecutionAdmission(revision, "stored");
      events.push(`activate:${revision.id}`);
    },
    async deactivateRevision(revision: AgentRevision) {
      events.push(`deactivate:${revision.id}`);
    },
    async stopRevision(revision: AgentRevision) {
      events.push(`stop:${revision.id}`);
      await realCompute.stopRevision(revision);
    },
    async retireRevision(revision: AgentRevision) {
      events.push(`retire:${revision.id}`);
      await realCompute.retireRevision(revision);
    },
  }) as ComputeDriver;
}

function recordingActiveGateway(
  namespaceId: string,
  workspace: string,
  sandboxId: string,
  sourceId: string,
  options?: {
    readonly sandboxName?: string;
    readonly annotations?: Record<string, string>;
  },
) {
  const sandboxName = options?.sandboxName ?? "active-source-sandbox";
  const providerName = openShellProviderName(sourceId);
  const workspaceId = randomUUID();
  const attachmentEpoch = randomUUID();
  const networkInstanceId = randomUUID();
  const policyHash = "a".repeat(64);
  const updates: OpenShellProviderCreateRequest[] = [];
  const receiptReads: (string | undefined)[] = [];
  let profile: OpenShellStoredProviderProfile | undefined;
  let provider: OpenShellProviderResponse | undefined;
  let status: OpenShellSandboxProviderStatus | undefined;
  let stale = false;
  const sandbox = {
    id: sandboxId,
    name: sandboxName,
    workspace,
    labels: {},
    annotations: { ...(options?.annotations ?? {}) },
    serviceUrls: {},
    spec: { providers: [] as string[], provider_attachment_epoch: attachmentEpoch },
    configurationActivated: true,
    configurationAdmission: {
      state: 2,
      provider_env_revision: "2",
      config_revision: "2",
      policy_hash: policyHash,
    },
    mainProcessInstanceId: networkInstanceId,
  };
  const client = {
    async getWorkspace(name) {
      assert.equal(name, workspace);
      return {
        id: workspaceId,
        name: workspace,
        labels: { [MANAGED_BY_LABEL]: MANAGED_BY, "openclaw.dev/namespace-id": namespaceId },
      };
    },
    async getProviderProfile(requestWorkspace, id) {
      assert.equal(requestWorkspace, workspace);
      assert.equal(id, providerName);
      return profile;
    },
    async importProviderProfile(requestWorkspace, supplied) {
      assert.equal(requestWorkspace, workspace);
      assert.equal(supplied.id, providerName);
      profile = {
        id: supplied.id,
        resourceVersion: "1",
        annotations: supplied.annotations,
        definition: {
          credentials: supplied.credentials.map((credential) => ({
            name: credential.name,
            env_vars: credential.envVars,
            required: credential.required,
            auth_style: credential.authStyle,
            header_name: credential.headerName,
            stable_placeholder: credential.stablePlaceholder,
          })),
        },
      };
    },
    async getProvider(requestWorkspace, name) {
      assert.equal(requestWorkspace, workspace);
      assert.equal(name, providerName);
      return provider;
    },
    async listProviders(requestWorkspace) {
      assert.equal(requestWorkspace, workspace);
      return provider ? [provider] : [];
    },
    async createProvider(request) {
      assert.equal(request.workspace, workspace);
      assert.equal(request.name, providerName);
      assert.equal(request.type, providerName);
      provider = {
        id: randomUUID(),
        workspace,
        profileWorkspace: workspace,
        name: request.name,
        type: request.type,
        labels: request.labels,
        config: request.config ?? {},
        resourceVersion: "1",
      };
      return provider;
    },
    async updateProviderCredentialsConditionally(request, expectedVersion) {
      assert.ok(provider);
      assert.equal(request.workspace, workspace);
      assert.equal(request.name, providerName);
      assert.deepEqual(sandbox.spec.providers, [providerName]);
      assert.equal(expectedVersion, provider.resourceVersion);
      updates.push(request);
      const resourceVersion = String(BigInt(provider.resourceVersion!) + 1n);
      provider = { ...provider, config: request.config ?? {}, resourceVersion };
      sandbox.configurationAdmission.provider_env_revision = resourceVersion;
      const mutationId = randomUUID();
      const receiptId = randomUUID();
      const desired = {
        sandboxId,
        sandbox: sandboxName,
        attachmentEpoch,
        providerId: provider.id!,
        providerResourceVersion: provider.resourceVersion,
        providerEnvRevision: resourceVersion,
        configRevision: "2",
        policyHash,
      };
      const time = new Date().toISOString();
      status = {
        state: "PROVIDER_READINESS_STATE_READY",
        completedOperationId: receiptId,
        receipt: {
          receiptId,
          kind: "PROVIDER_MUTATION_KIND_UPDATE",
          workspace,
          provider: provider.name,
          desired,
        },
        observed: {
          sessionId: randomUUID(),
          sequence: "1",
          attachmentEpoch,
          providerEnvRevision: stale ? String(BigInt(resourceVersion) - 1n) : resourceVersion,
          configRevision: "2",
          policyHash,
          credentialsInstalled: true,
          policyActive: true,
          launchEnvironmentInstalled: true,
          processInstanceId: randomUUID(),
          reason: "",
        },
        networkInstanceId,
        observedTime: time,
        evaluatedTime: time,
      };
      return {
        ...provider,
        mutationId,
        targetReceipts: [
          {
            receipt_id: receiptId,
            mutation_id: mutationId,
            kind: "PROVIDER_MUTATION_KIND_UPDATE",
            workspace,
            provider: provider.name,
            desired: {
              sandbox_id: sandboxId,
              sandbox: sandboxName,
              provider_id: provider.id,
              provider_resource_version: provider.resourceVersion,
            },
          },
        ],
      };
    },
    async getSandbox(request) {
      assert.equal(request.workspace, workspace);
      assert.equal(request.name, sandboxName);
      return sandbox;
    },
    async listSandboxes(requestWorkspace) {
      assert.equal(requestWorkspace, workspace);
      return [sandbox];
    },
    async getSandboxProviderStatus(
      requestWorkspace,
      requestedSandbox,
      requestedProvider,
      _signal,
      receiptId,
    ) {
      assert.equal(requestWorkspace, workspace);
      assert.equal(requestedSandbox, sandboxName);
      assert.equal(requestedProvider, providerName);
      assert.ok(status?.receipt);
      receiptReads.push(receiptId);
      if (receiptId === undefined) {
        const observationId = randomUUID();
        status = {
          ...status,
          completedOperationId: observationId,
          receipt: {
            ...status.receipt,
            receiptId: observationId,
            kind: "PROVIDER_MUTATION_KIND_OBSERVE",
          },
        };
      } else {
        assert.equal(receiptId, status.receipt.receiptId);
      }
      return status;
    },
  } satisfies Partial<OpenShellGatewayClient>;
  return {
    client,
    updates,
    receiptReads,
    sandbox,
    provider: () => provider,
    status: () => status,
    setStale: (value: boolean) => {
      stale = value;
    },
    observeCurrentEnvironment: () => {
      assert.ok(status?.observed);
      status = {
        ...status,
        observed: {
          ...status.observed,
          providerEnvRevision: sandbox.configurationAdmission.provider_env_revision,
        },
      };
    },
  };
}

async function enrollOAuthModel(
  controller: OpenClawController,
  namespaceId: string,
  actorId: string,
  accessToken: string,
  signal: AbortSignal,
) {
  // Supply a synthetic grant at the device flow's post-exchange boundary.
  const source = await controller.selectedDriver("token_service").createSource(
    {
      type: "oauth2-refresh-token",
      namespaceId,
      name: `OAuth model ${randomUUID()}`,
      consent: {
        kind: "builtin_codex",
        ownerPrincipalId: actorId,
        account: { accountId: "fixture-account", planType: "plus", isFedramp: false },
      },
      grant: {
        accessToken,
        refreshToken: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        requestedScopes: ["openid"],
        grantedScopes: ["openid"],
      },
    },
    signal,
  );
  return controller.readCredentialSource(actorId, namespaceId, source.id);
}

async function stagedCredentialScenario(
  fixture: RevisionFixture,
  context: TestContext,
  extendCompute: (compute: ComputeDriver) => ComputeDriver,
  credential: "static" | "builtin_codex" = "static",
  proxyId?: string,
  platformDrivers: readonly KubernetesManifestPlatformDriver[] = [],
) {
  const grant = {
    id: "model-egress",
    binary: credential === "builtin_codex" ? OPEN_SHELL_CODEX_BINARIES[0] : "/app/bin/model-client",
    host: credential === "builtin_codex" ? "chatgpt.com" : "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const installation = buildSandboxInstallation();
  const { core, driver: secretDriver } = useInstallationSecretDriver(fixture.controller);
  const placedName = core.addNamespace(fixture.namespace.id);
  const baseline = installation.drivers.sandbox.configuration.policy.networkPolicies[0]!;
  baseline.name = "baseline";
  baseline.endpoints[0]!.host = "baseline.example.test";
  const gatewayTransport: Partial<OpenShellGatewayClient> = {};
  const runtime = await loadSelectedOpenShellAgentInstallation(context, {
    installation,
    computeId: fixture.compute.id,
    tokenServiceId: "occ",
    ...(proxyId && { proxyId }),
    core,
    gatewayClient: completeOpenShellGatewayClient(gatewayTransport),
  });
  const apiCompute = runtime.computeDriver;
  assert.ok(apiCompute instanceof KubernetesComputeDriver);
  assert.ok(runtime.credentialDeliveryRegistration && runtime.sandboxDriver);
  const registration = runtime.credentialDeliveryRegistration;
  const sandbox = runtime.sandboxDriver;
  // The API and Worker share the installed Proxy. Only its initial deployment
  // is controlled here. Source notification and Gateway receipt handling stay real.
  const deliveries: {
    namespace: Readonly<Namespace>;
    targetRef: Parameters<CredentialProxyDriver["configureDeployment"]>[1]["targetRef"];
    configurationId: string;
    binding: DeploymentCredentialBinding;
    credential: ResolvedCredential;
  }[] = [];
  let configureCalls = 0;
  const proxy = registration.require("credential_proxy");
  proxy.configureDeployment = async (deploymentContext, input) => {
    configureCalls += 1;
    const supplied = input.bindings[0];
    assert.ok(supplied && input.bindings.length === 1);
    const binding = deploymentContext.revision.credentialDeployment?.bindings.find(
      ({ bindingRef }) => bindingRef === supplied.bindingRef,
    );
    assert.ok(binding);
    deliveries.push({
      namespace: deploymentContext.namespace,
      targetRef: input.targetRef,
      configurationId: input.configurationId,
      binding,
      credential: await supplied.resolveCredential(),
    });
    return {
      credentialProjections: [
        {
          bindingRef: supplied.bindingRef,
          environment: binding.projection.environment,
          placeholder: { kind: "runtime" },
        },
      ],
    };
  };
  // Let Kubernetes Compute freeze and recheck its cluster exclusions on the
  // same API instance that owns delivery. Control only the transport and Worker effects.
  const transport = createRuntimeComputeDriver();
  context.mock.method(
    apiCompute,
    "getAgentRuntimeCredentialStatus",
    transport.getAgentRuntimeCredentialStatus,
  );
  context.mock.method(
    apiCompute,
    "provisionAgentRuntimeCredentials",
    transport.provisionAgentRuntimeCredentials,
  );
  const compute = extendCompute({
    ...fixture.compute,
    implementation: apiCompute.implementation,
    resolveHarnessConfiguration: apiCompute.resolveHarnessConfiguration.bind(apiCompute),
    validateExecutionAdmission: apiCompute.validateExecutionAdmission.bind(apiCompute),
    resolveSandboxNamespace: apiCompute.resolveSandboxNamespace.bind(apiCompute),
    async prepareRevision(revision) {
      return {
        ...(await fixture.compute.prepareRevision(revision)),
        ready: false,
        pendingReason: "CREDENTIAL_ACTIVATION_PENDING",
        preparedForCredentialActivation: true,
      };
    },
  });
  const controller = new OpenClawController(fixture.installation, {
    state: fixture.state,
    ...installationControllerOptions(runtime),
    nativeWorkerSupport: "custom-image",
    sandboxNetworkPolicyCeiling: [grant],
    namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
    backends: runtime.installation.backend,
    recordOperations: true,
  });
  for (const capability of ["iam", "configuration", "secret"] as const) {
    const selected = fixture.controller.selectedDriver(capability);
    controller.registerDriver(selected);
    controller.selectDriver(capability, selected.id);
  }
  controller.registerDriver(apiCompute);
  controller.selectDriver("compute", apiCompute.id);
  controller.installPlatformDrivers(platformDrivers);
  installSelectedSandboxDrivers(controller, runtime);
  await installTokenServiceDriver(controller, { ...runtime, secretDriver }, fixture.state);
  const namespaceId = fixture.namespace.id;
  const actorId = fixture.actor.id;
  // The base fixture has already initialized an empty ceiling. This administrator
  // explicitly delegates the model route; a new controller's seed cannot overwrite it.
  const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(actorId);
  await controller.updateInstallationSandboxNetworkPolicyCeiling(actorId, ceiling.version, [grant]);
  const enrolledCredential = randomUUID();
  const source =
    credential === "builtin_codex"
      ? await enrollOAuthModel(controller, namespaceId, actorId, enrolledCredential, context.signal)
      : await controller.createManagedCredentialSource(
          actorId,
          namespaceId,
          {
            type: "static",
            name: `Activation source ${randomUUID()}`,
            lifecycleConfig: { settings: {} },
            secret: enrolledCredential,
            providerPreset: "openai",
          },
          (ref, phase) => ({
            ...auditEvent(
              fixture.installation.id,
              namespaceId,
              actorId,
              phase
                ? "openclaw.credential_sources.create.started"
                : "openclaw.credential_sources.create",
              ref,
            ),
            ...(phase ? { details: { phase } } : {}),
          }),
        );
  const configuration = await controller.createConfiguration(actorId, {
    namespaceId,
    kind: "agent",
    values: createHarnessConfiguration(
      credential === "builtin_codex" ? "codex" : "openclaw",
      "gpt-4.1",
    ),
  });
  const owner = await controller.createAgent(
    actorId,
    {
      namespaceId,
      name: `Activation race ${randomUUID()}`,
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    },
    resolveApprovedHarness,
  );
  await controller.TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing(
    actorId,
    namespaceId,
    owner.id,
    "networking",
    true,
  );
  await controller.updateAgentSandboxPolicy(
    actorId,
    namespaceId,
    owner.id,
    "networking",
    1,
    [grant],
    resolveApprovedHarness,
  );

  const workerOptions = {
    transformDrivers: (drivers) => ({
      ...drivers,
      installation: {
        ...runtime.installation,
        drivers: {
          ...runtime.installation.drivers,
          secret: { ...runtime.installation.drivers.secret, id: secretDriver.id },
        },
      },
      secretDriver,
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
      sandboxRegistration: runtime.sandboxRegistration,
      credentialDeliveryRegistration: registration,
      sandboxDriver: sandbox,
      platformDrivers,
    }),
  } satisfies NonNullable<Parameters<RevisionFixture["start"]>[1]>;
  await fixture.start(compute, workerOptions);
  return {
    controller,
    apiCompute,
    owner,
    source,
    namespaceId,
    actorId,
    enrolledCredential,
    deliveries,
    placedName,
    gatewayTransport,
    secretDriver,
    core,
    sandbox,
    configureCalls: () => configureCalls,
    currentAgent: () => fixture.currentAgent(owner),
  };
}

type StagedCredentialScenario = Awaited<ReturnType<typeof stagedCredentialScenario>>;

async function attachActiveSource(
  scenario: Pick<
    StagedCredentialScenario,
    "controller" | "source" | "namespaceId" | "placedName" | "gatewayTransport"
  >,
  revision: Readonly<AgentRevision>,
  sandboxId: string,
  signal: AbortSignal,
) {
  const { controller, source, namespaceId, placedName, gatewayTransport } = scenario;
  const nativeProxy = controller.selectedDriver("credential_proxy");
  assert.ok(nativeProxy instanceof OpenShellCredentialProxyDriver);
  const tokenService = controller.selectedDriver("token_service");
  const sourceInstance = {
    sourceRef: source.ref,
    tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
  };
  const sandboxDriver = controller.selectedDriver("sandbox");
  const sandboxName = sandboxDriver.harnessResource?.({
    namespace: {
      id: namespaceId,
      name: placedName,
      status: "ready",
      createdAt: new Date(0).toISOString(),
    },
    revision,
  })?.resourceName;
  const gateway = recordingActiveGateway(namespaceId, placedName, sandboxId, source.id, {
    ...(sandboxName ? { sandboxName } : {}),
    annotations: {
      "openclaw.dev/agent-id": revision.agentId,
      "openclaw.dev/revision-id": revision.id,
    },
  });
  Object.assign(gatewayTransport, gateway.client);
  const preparedProvider = await prepareOccTokenServiceProviderCopy({
    client: gateway.client,
    workspace: placedName,
    namespaceId,
    binding: revision.credentialDeployment!.bindings[0]!,
    requireCurrentVersion:
      revisionCredentialSourceSnapshot(revision, source.id)?.sourceType === "oauth2-refresh-token",
    resolveCredential: () => tokenService.resolveCredential(sourceInstance, signal),
    signal,
  });
  // Worker deployment is controlled in this fixture; explicitly model its existing attachment.
  gateway.sandbox.spec.providers.push(preparedProvider.name);
  return { nativeProxy, tokenService, sourceInstance, gateway, preparedProvider };
}

async function authenticatedSourceOperator(
  fixture: RevisionFixture,
  controller: OpenClawController,
  logs?: unknown[],
) {
  const origin = "https://console.oce.localhost";
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: fixture.installation.id,
    baseURL: origin,
    agentDomain: "agents.oce.localhost",
    secret: "active-source-update-integration-session-secret",
    pool: fixture.observerPool,
  });
  const credentials = {
    email: `source-updater-${randomUUID()}@example.test`,
    password: randomUUID(),
  };
  const iam = await fixture.state.loadNativeIAMState(fixture.installation.id);
  const roleId = iam.bindings.find((binding) => binding.subjectId === fixture.actor.id)?.roleId;
  assert.ok(roleId);
  const account = await auth.createAccount({ ...credentials, name: "Source updater" });
  const seed = auth.principalSeed(account, { roleId });
  await fixture.state.appendNativeIAMPrincipal(seed);
  const app = createFastifyApp({
    controller,
    iamDriver: controller.selectedDriver("iam"),
    resolveHarness: resolveApprovedHarness,
    auditSink: fixture.state.auditSink,
    auth,
    development: { enabled: false },
    ...(logs && {
      logger: createOccLogger({
        component: "credential-push-test",
        destination: jsonLineDestination(logs),
      }),
    }),
  });
  const session = await signInToControllerApp(app, credentials, { origin });
  return {
    app,
    principalId: seed.principal.id,
    headers: {
      host: new URL(origin).host,
      ...authenticatedHeaders(session),
      "content-type": "application/json",
    },
  };
}

async function grantOperator(
  controller: OpenClawController,
  actorId: string,
  namespaceId: string,
  principalId: string,
  action: "operate" | "update" | "read" | "deploy",
  resourceKind: "agent" | "credential_source" | "configuration",
  resourceId: string,
) {
  const role = await controller.createIAMRole(actorId, {
    namespaceId,
    permissions: [{ action, resourceKind }],
  });
  return controller.createIAMAccessBinding(actorId, {
    namespaceId,
    subjectKind: "identity",
    subjectId: principalId,
    roleId: role.id,
    resourceKind,
    resourceId,
  });
}

async function copyProvisioningActorBindings(fixture: RevisionFixture, principalId: string) {
  await fixture.observerPool.query(
    `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
     SELECT 'binding-' || gen_random_uuid(), namespace_id, $1, role_id,
            resource_kind, resource_id FROM occ.iam_access_bindings WHERE identity_subject_id = $2`,
    [principalId, fixture.actor.id],
  );
}

async function enrollTemplateModel(
  {
    app,
    headers,
  }: Pick<Awaited<ReturnType<typeof authenticatedSourceOperator>>, "app" | "headers">,
  namespaceId: string,
  secret: string,
) {
  const route = { methods: ["POST"], host: "api.openai.com", port: 443, path: "/v1/responses" };
  const template = await app.inject({
    method: "POST",
    url: "/connection-templates",
    headers,
    payload: {
      displayName: "Model",
      namespaceId,
      mode: "static",
      destinations: [route],
    },
  });
  assert.equal(template.statusCode, 201, template.body);
  const connectionTemplateId = template.json<{ data: { id: string } }>().data.id;
  const model = await app.inject({
    method: "POST",
    url: `/namespaces/${namespaceId}/credential-sources`,
    headers,
    payload: { name: "Model", type: "static", connectionTemplateId, secret },
  });
  assert.equal(model.statusCode, 201, model.body);
  return {
    route,
    connectionTemplateId,
    source: model.json<{ data: CredentialSourceMetadata }>().data,
  };
}

cases.revisionTest(
  "embedded OpenClaw refuses an authorized OAuth model Source before queuing deployment",
  async (fixture, context) => {
    const { controller, namespaceId } = await gatewaySourceWorkerFixture(fixture, context);
    const actorId = fixture.actor.id;
    const source = await enrollOAuthModel(
      controller,
      namespaceId,
      actorId,
      randomUUID(),
      context.signal,
    );
    const configuration = await controller.createConfiguration(actorId, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    const agent = await controller.createAgent(
      actorId,
      {
        namespaceId,
        name: `Embedded OAuth model ${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "embedded",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        credentialSources: [{ sourceId: source.id }],
      },
      resolveApprovedHarness,
    );
    const { app, headers, principalId } = await authenticatedSourceOperator(fixture, controller);
    context.after(() => app.close());
    await copyProvisioningActorBindings(fixture, principalId);
    const deployed = await app.inject({
      method: "POST",
      url: `/namespaces/${namespaceId}/agents/${agent.id}/deploy`,
      headers,
      payload: { development: true },
    });
    assert.equal(deployed.statusCode, 409, deployed.body);
    assert.equal(
      deployed.json().error.message,
      "Embedded OpenClaw requires a static TokenService Source.",
    );
    assert.deepEqual(
      await fixture.state.read((view) => view.revisions.listRevisions(namespaceId, agent.id)),
      [],
    );
    const work = await fixture.observerPool.query(
      "SELECT idempotency_key FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, agent.id],
    );
    assert.deepEqual(work.rows, []);
  },
);

cases.revisionTest(
  "an embedded Gateway stages its static model Source per revision and confirms withdrawal after Stop",
  async (fixture, context) => {
    const {
      compute,
      controller,
      runtime,
      transport,
      namespace,
      namespaceId,
      placeholder,
      stagedWrites,
      enroll,
    } = await gatewaySourceWorkerFixture(fixture, context);
    const { app, headers, principalId } = await authenticatedSourceOperator(fixture, controller);
    context.after(() => app.close());
    await copyProvisioningActorBindings(fixture, principalId);
    const { "content-type": _contentType, ...readHeaders } = headers;
    const request = async <T>(
      method: "POST" | "PATCH",
      path: string,
      status: number,
      payload?: Record<string, unknown>,
    ) => {
      const response = await app.inject({
        method,
        url: `/namespaces/${namespaceId}${path}`,
        ...(payload === undefined ? { headers: readHeaders } : { headers, payload }),
      });
      assert.equal(response.statusCode, status, response.body);
      return response.json<{ data: T }>().data;
    };

    // The Template limits proxy requests. Embedded OpenClaw receives the key directly
    // and can use it with the different model endpoint below.
    const firstKey = randomUUID();
    const { source } = await enrollTemplateModel({ app, headers }, namespaceId, firstKey);
    const model = "router/vendor/model";
    const variable = "OCE_MODEL_API_KEY";
    const values = {
      agents: { defaults: { model, models: { [model]: { agentRuntime: { id: "openclaw" } } } } },
      models: {
        providers: {
          router: {
            baseUrl: "https://models.example.test/v1",
            api: "openai-responses",
            apiKey: { source: "env", provider: "default", id: variable },
            models: [{ id: "vendor/model", name: "Configured model" }],
          },
        },
      },
    };
    const configuration = await request<{ id: string }>("POST", "/configurations", 201, {
      kind: "agent",
      values,
    });
    const agent = await request<{ id: string }>("POST", "/agents", 201, {
      name: "Embedded model Source",
      configurationId: configuration.id,
      executionMode: "embedded",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    });
    const agentPath = `/agents/${agent.id}`;
    const clients = await reportGatewayReady(compute, transport);
    const deploy = async () => {
      const revision = await request<AgentRevision>("POST", `${agentPath}/deploy`, 202, {
        development: true,
      });
      assert.equal(revision.development, true);
      placeholder.id = revision.id;
      return revision.id;
    };
    const active = (id: string) =>
      fixture.work({ id, idempotencyKey: `agent_revision:${id}:reconcile` }, "succeeded");
    const encoded = (value: string) => Buffer.from(value).toString("base64");
    await request("POST", `${agentPath}/deploy`, 409, {});
    const first = await deploy();
    // Editing the next draft does not change this revision's placement or withdraw its Source.
    const draft = await request<{ id: string }>("POST", "/configurations", 201, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5"),
    });
    await request("PATCH", agentPath, 200, {
      configurationId: draft.id,
      executionMode: "dedicated",
    });
    await fixture.start(compute, { transformDrivers: () => runtime });
    await active(first);
    const firstStage = stagedWrites[0]!;
    const staged = (name: string) => transport.read("Secret", name, namespace).data;
    assert.deepEqual(staged(firstStage), { [variable]: encoded(firstKey) });
    const gatewayPod = () => {
      const gateway = transport.templates.findLast(({ name }) => name.startsWith("gateway-"));
      const pod = (gateway?.template as V1PodTemplateSpec | undefined)?.spec;
      assert.ok(pod);
      return pod;
    };
    // Compute fixes the model variable. Only a user-configured binding disables
    // signing the ownership record used for recovery after a container restart.
    const signsOwner = () =>
      gatewayPod().initContainers?.some(({ name }) => name === "prepare-embedded-gateway-owner");
    assert.equal(signsOwner(), true);
    const env = gatewayPod().containers.find(({ name }) => name === "gateway")!.env!;
    assert.deepEqual(env.find(({ name }) => name === variable)?.valueFrom, {
      secretKeyRef: { name: firstStage, key: variable, optional: false },
    });

    // A Source update leaves the active copy pinned. The next revision combines the
    // current model key with a separately authorized Gateway binding.
    await request("PATCH", agentPath, 200, {
      configurationId: configuration.id,
      executionMode: "embedded",
    });
    const nextKey = randomUUID();
    await request("PATCH", `/credential-sources/${source.id}`, 200, { secret: nextKey });
    assert.deepEqual(staged(firstStage), { [variable]: encoded(firstKey) });
    const hookValue = randomUUID();
    const hook = await enroll(hookValue, null);
    // Check the shared webhook with no model credential. A draft is allowed, but
    // a proposed Embedded deployment must explicitly accept the shared process.
    const webhook = {
      namespaceId,
      executionMode: "embedded" as const,
      configuration: {
        kind: "agent" as const,
        values: { cron: { webhookToken: "${GW_HOOK_TOKEN}" } },
        secretBindings: { GW_HOOK_TOKEN: { source: hook.ref } },
      },
    };
    await controller.validateAgentCreate(fixture.actor.id, webhook, resolveApprovedHarness);
    await assert.rejects(
      controller.validateAgentCreate(
        fixture.actor.id,
        { ...webhook, development: false },
        resolveApprovedHarness,
      ),
      /Embedded Agents share the Gateway/,
    );
    await controller.validateAgentCreate(
      fixture.actor.id,
      { ...webhook, development: true },
      resolveApprovedHarness,
    );
    await controller.updateConfiguration(fixture.actor.id, {
      namespaceId,
      configurationId: configuration.id,
      values: { ...values, ...webhook.configuration.values },
      secretBindings: webhook.configuration.secretBindings,
    });
    // A new deployment cannot inherit the serving revision's opt-in. The shared
    // webhook and model key go to the next Gateway only after an explicit choice.
    await request("POST", `${agentPath}/deploy`, 409, { development: false });
    assert.deepEqual(stagedWrites, [firstStage]);
    assert.deepEqual(staged(firstStage), { [variable]: encoded(firstKey) });
    assert.equal(
      (await controller.getAgent(fixture.actor.id, namespaceId, agent.id)).activeRevisionId,
      first,
    );
    await fixture.stop();
    const next = await deploy();
    await fixture.start(compute, { transformDrivers: () => runtime });
    await active(next);
    assert.equal(signsOwner(), false);
    const nextStage = stagedWrites[1]!;
    assert.deepEqual(staged(nextStage), {
      [variable]: encoded(nextKey),
      GW_HOOK_TOKEN: encoded(hookValue),
    });
    assert.equal(transport.objects.has(transport.key("Secret", firstStage, namespace)), false);

    const withdrawalPath = `${agentPath}/credential-sources/${source.id}`;
    await request("POST", `${withdrawalPath}/withdraw`, 202);
    const withdrawal = () =>
      fixture.state.read((view) =>
        view.credentialSources.findCredentialWithdrawal(namespaceId, next, source.id),
      );
    await waitFor("withdrawal to require runtime retirement", async () => {
      const status = await withdrawal();
      return status?.lastReason === "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT"
        ? status
        : undefined;
    });
    // Kubernetes can accept deletion while a finalizer keeps the usable copy.
    const deleteSecret = clients.core.deleteNamespacedSecret!;
    let deleting = false;
    clients.core.deleteNamespacedSecret = async (input) => {
      if (input.name === nextStage) {
        const copy = transport.read("Secret", nextStage, namespace);
        copy.metadata.deletionTimestamp = new Date().toISOString();
        transport.save(copy);
        deleting = true;
        return;
      }
      await deleteSecret(input);
    };
    await request("POST", `${agentPath}/stop`, 202);
    await waitFor("Stop to observe the retained copy", async () => {
      if (!deleting) {
        return undefined;
      }
      const { rows } = await fixture.observerPool.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE agent_id=$1 AND agent_target='stopped'",
        [agent.id],
      );
      return rows[0]?.state === "running" ? undefined : rows[0]?.state;
    });
    assert.equal((await withdrawal())?.state, "pending");
    transport.objects.delete(transport.key("Secret", nextStage, namespace));
    await waitFor(
      "withdrawal after cleanup",
      async () => (await withdrawal())?.state === "revoked" || undefined,
    );
    const canonical = await controller.selectedDriver("token_service").resolveCredential(
      {
        sourceRef: source.ref,
        tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
      },
      context.signal,
    );
    assert.equal(canonical.credential, nextKey);
  },
);

cases.revisionTest(
  "queued model provisioning rechecks the caller grant on replay and the Template before Worker effects",
  async (fixture, context) => {
    const worker = await gatewaySourceWorkerFixture(fixture, context, { sandbox: true });
    const { controller, compute, runtime, namespaceId } = worker;
    const {
      configuration,
      configurationDriver,
      channel,
      effects,
      bot,
      app: slackApp,
    } = await enrollSlack(worker);
    const { app, headers, principalId } = await authenticatedSourceOperator(fixture, controller);
    context.after(() => app.close());
    await copyProvisioningActorBindings(fixture, principalId);
    const { route, connectionTemplateId, source } = await enrollTemplateModel(
      { app, headers },
      namespaceId,
      randomUUID(),
    );
    const sourceId = source.id;
    const caller = randomUUID();
    await fixture.copyActorGrants(caller, { withoutActions: ["operate"] });
    const grant = (id: string) =>
      grantOperator(
        controller,
        fixture.actor.id,
        namespaceId,
        caller,
        "operate",
        "credential_source",
        id,
      );
    await grant(bot.id);
    await grant(slackApp.id);
    const access = await grant(sourceId);
    const request = {
      namespaceId,
      requestId: `req_${randomUUID()}`,
      name: "Queued model",
      executionMode: "dedicated" as const,
      configuration,
      harnessAuth: { method: "credential_source" as const, sourceId },
    };
    const { provisioning } = await controller.provisionAgent(caller, request);
    await controller.deleteIAMAccessBinding(fixture.actor.id, namespaceId, access.id);
    await assert.rejects(controller.provisionAgent(caller, request), {
      name: "AuthorizationDeniedError",
    });
    const jobs = await fixture.observerPool.query(
      "SELECT work_id FROM occ.agent_provisioning_work WHERE namespace_id = $1",
      [namespaceId],
    );
    assert.deepEqual(jobs.rows, [{ work_id: provisioning.workId }]);
    assert.equal(effects.providerCalls, 1);
    await grant(sourceId);

    // The caller is authorized again, but the administrator removed the admitted route.
    const changed = await app.inject({
      method: "PATCH",
      url: `/connection-templates/${connectionTemplateId}`,
      headers,
      payload: {
        mode: "static",
        destinations: [{ ...route, path: "/v1/other" }],
      },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    await fixture.start(compute, {
      transformDrivers: () => ({
        ...runtime,
        configurationDriver,
        channelDrivers: [{ provider: "slack", driver: channel }],
      }),
    });
    const status = await waitFor("refusal before provisioning effects", async () => {
      const result = await controller.getAgentProvisioning(
        caller,
        namespaceId,
        provisioning.workId,
      );
      return result.provisioning.status === "failed" ? result.provisioning : undefined;
    });
    assert.equal(status.error?.code, "PROVISIONING_REJECTED");
    assert.equal(status.phase, "admitted");
    assert.equal(status.configurationId, undefined);
    assert.equal(status.agentId, undefined);
  },
);

cases.revisionTest(
  "guided provisioning admits a dedicated model Source through the Worker handoff",
  async (fixture, context) => {
    const worker = await gatewaySourceWorkerFixture(fixture, context, { sandbox: true });
    const { controller, compute, runtime, namespaceId, enroll, core } = worker;
    const { channel, configuration, configurationDriver, effects } = await enrollSlack(worker);
    const before = new Set(core.secrets.keys());
    const model = await enroll(randomUUID(), "codex-pat");
    const modelKey = [...core.secrets.keys()].find((key) => !before.has(key));
    assert.ok(modelKey);
    const read = core.readNamespacedSecret.bind(core);
    let modelRead = false;
    context.mock.method(
      core,
      "readNamespacedSecret",
      (input: { namespace: string; name: string }) => {
        modelRead ||= `${input.namespace}/${input.name}` === modelKey;
        return read(input);
      },
    );
    const { app, headers, principalId } = await authenticatedSourceOperator(fixture, controller);
    context.after(() => app.close());
    await copyProvisioningActorBindings(fixture, principalId);
    // Control only external provisioning and readiness. OCC and the Worker own the handoff.
    const transport = createRuntimeComputeDriver();
    context.mock.method(compute, "preflight", async () => ({ warnings: [] }));
    context.mock.method(
      compute,
      "getAgentRuntimeCredentialStatus",
      transport.getAgentRuntimeCredentialStatus,
    );
    context.mock.method(
      compute,
      "provisionAgentRuntimeCredentials",
      transport.provisionAgentRuntimeCredentials,
    );
    context.mock.method(compute, "prepareRevision", async (revision: AgentRevision) => ({
      ...(await fixture.compute.prepareRevision(revision)),
      ready: false,
      pendingReason: "CREDENTIAL_ACTIVATION_PENDING",
    }));
    await fixture.start(compute, {
      transformDrivers: () => ({
        ...runtime,
        configurationDriver,
        channelDrivers: [{ provider: "slack", driver: channel }],
      }),
    });
    const harnessAuth = { method: "credential_source", sourceId: model.id };
    const input = {
      requestId: `req_${randomUUID()}`,
      name: `Guided model Source ${randomUUID()}`,
      executionMode: "dedicated",
      harnessAuth,
      configuration,
    };
    const provision = (payload: typeof input & { development?: boolean }) =>
      app.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/agents/provision`,
        headers,
        payload,
      });
    const accepted = await provision(input);
    assert.equal(accepted.statusCode, 202, accepted.body);
    const { workId } = accepted.json().data.provisioning;
    assert.ok(workId);

    // Omission and an explicit false identify the same request. Opting in changes the plan.
    const replay = await provision({ ...input, development: false });
    assert.equal(replay.statusCode, 202, replay.body);
    assert.equal(replay.json().data.provisioning.workId, workId);
    const changed = await provision({ ...input, development: true });
    assert.equal(changed.statusCode, 409, changed.body);

    // The regular Worker must use ordinary deployment admission to save the first revision.
    const revision = await waitFor("guided Source deployment admission", () =>
      fixture.state.read(async (view) => {
        const record = await view.provisioning.findByWorkId(workId);
        assert.notEqual(record?.status, "failed", JSON.stringify(record?.progress));
        return record?.agentId && record.revisionId
          ? view.revisions.findRevision(namespaceId, record.agentId, record.revisionId)
          : undefined;
      }),
    );
    assert.equal(revision.development, false, "the isolated Harness needs no opt-in");
    assert.deepEqual(revision.credentialDeployment?.bindings[0]?.sourceRef, model.ref);
    assert.deepEqual(revision.harnessAuth, harnessAuth);
    assert.deepEqual(revisionCredentialSourceSnapshot(revision, model.id), {
      sourceId: model.id,
      sourceType: "static",
      tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
    });
    for (const key of ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"] as const) {
      assert.deepEqual(
        revision.secretBindings?.[key]?.source,
        configuration.secretBindings[key].source,
      );
    }
    assert.ok(effects.providerCalls > 0, "the approved Slack bot reaches controlled auth.test");
    assert.equal(modelRead, false, "provisioning and admission use only model Source metadata");
  },
);

cases.revisionTest(
  "the Worker activates an eligible OAuth grant but refuses expired custody without renewing it",
  async (fixture, context) => {
    const sandboxId = randomUUID();
    let activations = 0;
    // A forbidden issuer request must fail locally instead of sending synthetic grant material.
    const issuer = context.mock.method(globalThis, "fetch", async () => {
      throw new Error("The Worker must not contact the OAuth issuer.");
    });
    const scenario = await stagedCredentialScenario(
      fixture,
      context,
      (compute) => ({
        ...compute,
        maintenanceIntervalMs: 3_600_000,
        async prepareRevision(revision, revisionContext) {
          assert.ok(revisionContext?.configureCredentialDeployment);
          try {
            await revisionContext.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId: revision.namespaceId,
                  agentId: revision.agentId,
                  revisionId: revision.id,
                  sandboxId,
                },
                configurationId: revision.configurationId,
              },
              context.signal,
            );
          } catch (error) {
            if (
              !(error instanceof ActivationPendingError) ||
              error.code !== "CREDENTIAL_ACTIVATION_PENDING"
            ) {
              throw error;
            }
            // Kubernetes reports incomplete readiness without the preparation marker when
            // credential configuration is pending; the Worker must not release activation.
            return {
              namespaceId: revision.namespaceId,
              agentId: revision.agentId,
              revisionId: revision.id,
              ready: false,
              pendingReason: error.code,
            };
          }
          return compute.prepareRevision(revision, revisionContext);
        },
        async activateRevision() {
          activations += 1;
        },
      }),
      "builtin_codex",
      "openshell-worker-delivery",
    );
    const { controller, source, owner, namespaceId, actorId, secretDriver, core } = scenario;
    const compareAndSwap = context.mock.method(
      secretDriver,
      "compareAndSwap",
      secretDriver.compareAndSwap.bind(secretDriver),
    );
    assert.equal(source.type, "oauth2-refresh-token");
    const custody = await fixture.state.read((view) =>
      view.oauthCredentials.findTokenCustody(namespaceId, source.id),
    );
    assert.ok(custody);
    assert.deepEqual(custody.secret, {
      installationId: fixture.installation.id,
      id: JSON.stringify([
        "token_service",
        controller.currentTokenServiceInstanceId(),
        "credential_source",
        namespaceId,
        source.id,
      ]),
    });
    const registeredGrant = await secretDriver.withValue(
      custody.secret,
      async (value) => JSON.parse(value) as Record<string, unknown>,
    );
    assert.equal(registeredGrant.accessToken, scenario.enrolledCredential);
    // Renewal is due in both custody and PostgreSQL, but the access grant is still
    // eligible. Worker activation must read it without claiming API-owned renewal.
    await secretDriver.update(
      custody.secret,
      JSON.stringify({ ...registeredGrant, renewAt: new Date(Date.now() - 1_000).toISOString() }),
    );
    await fixture.state.transact((unit) =>
      unit.oauthCredentials.recordTokenSchedule(namespaceId, source.id, "due"),
    );
    const writesAfterEnrollment = core.calls.replaceNamespacedSecret;

    const first = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(first.credentialDeployment?.proxyDriverId, "openshell-worker-delivery");
    assert.notEqual(first.sandboxDriverId, first.credentialDeployment?.proxyDriverId);
    await fixture.work(
      { id: first.id, idempotencyKey: `agent_revision:${first.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await scenario.currentAgent())?.activeRevisionId, first.id);
    assert.equal(activations, 1);
    assert.equal(scenario.configureCalls(), 1);
    assert.equal(scenario.deliveries[0]?.credential.credential, scenario.enrolledCredential);
    assert.equal(core.calls.replaceNamespacedSecret, writesAfterEnrollment);
    assert.equal(compareAndSwap.mock.callCount(), 0);
    assert.equal(issuer.mock.callCount(), 0);
    assert.equal(
      (
        await fixture.state.read((view) =>
          view.oauthCredentials.findTokenCustody(namespaceId, source.id),
        )
      )?.due,
      true,
    );

    const expiredOwner = await controller.createAgent(
      actorId,
      {
        namespaceId,
        name: `Expired OAuth activation ${randomUUID()}`,
        configurationId: owner.configurationId,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        credentialSources: [{ sourceId: source.id }],
      },
      resolveApprovedHarness,
    );
    await controller.TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing(
      actorId,
      namespaceId,
      expiredOwner.id,
      "networking",
      true,
    );
    await controller.updateAgentSandboxPolicy(
      actorId,
      namespaceId,
      expiredOwner.id,
      "networking",
      1,
      [
        {
          id: "model-egress",
          binary: OPEN_SHELL_CODEX_BINARIES[0],
          host: "chatgpt.com",
          ports: [{ from: 443, to: 443 }],
        },
      ],
      resolveApprovedHarness,
    );
    // Move only the already-registered private grant's clock state; the API scheduler is
    // absent, so the queued Worker must refuse rather than claim or renew it.
    const expiredGrant = JSON.stringify({
      ...registeredGrant,
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      renewAt: new Date(Date.now() - 2_000).toISOString(),
    });
    await secretDriver.update(custody.secret, expiredGrant);
    const writesAfterExpiry = core.calls.replaceNamespacedSecret;
    const waitForPending = (key: string) =>
      waitFor("expired OAuth Work to be refused", async () => {
        const { rows } = await fixture.observerPool.query<{ state: string; reason_code: string }>(
          `SELECT work.state, event.details->>'reasonCode' AS reason_code
           FROM occ.controller_work work JOIN occ.audit_events event
             ON event.details->>'workId'=work.idempotency_key
           WHERE work.idempotency_key=$1 AND event.action='reconcile'
             AND event.details->>'reasonCode'='CREDENTIAL_ACTIVATION_PENDING'`,
          [key],
        );
        const row = rows[0];
        return row?.state === "claimed" ? undefined : row;
      });
    const maintenance = (await fixture.advanceMaintenance(first)).rows[0];
    assert.ok(maintenance, "activation scheduled ordinary revision maintenance");
    assert.equal((await waitForPending(maintenance.idempotency_key)).state, "failed_permanent");
    const continued = await fixture.observerPool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM occ.controller_work
       WHERE revision_id=$1 AND state='queued' AND idempotency_key LIKE $2 AND idempotency_key<>$3`,
      [first.id, `agent_revision:${first.id}:maintenance:%`, maintenance.idempotency_key],
    );
    assert.equal(continued.rows[0]?.count, 1);
    assert.equal((await scenario.currentAgent())?.activeRevisionId, first.id);
    assert.equal(activations, 1, "active repair cannot reactivate expired OAuth custody");
    const refused = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: expiredOwner.id },
      resolveApprovedHarness,
    );
    const key = `agent_revision:${refused.id}:reconcile`;
    const attempted = await waitForPending(key);
    assert.equal(attempted.state, "queued");
    assert.equal(attempted.reason_code, "CREDENTIAL_ACTIVATION_PENDING");
    assert.equal((await fixture.currentAgent(expiredOwner))?.activeRevisionId, undefined);
    assert.equal(activations, 1);
    assert.equal(scenario.configureCalls(), 1);
    assert.equal(core.calls.replaceNamespacedSecret, writesAfterExpiry);
    assert.equal(compareAndSwap.mock.callCount(), 0);
    assert.equal(issuer.mock.callCount(), 0);
    assert.equal(
      await secretDriver.withValue(custody.secret, async (value) => value),
      expiredGrant,
    );
  },
);

for (const stage of ["preparation", "activation"] as const) {
  cases.revisionTest(
    `the Worker reports an OAuth reconnect requirement during ${stage}`,
    async (fixture, context) => {
      const code = "OAUTH_RECONNECT_REQUIRED";
      const calls: string[] = [];
      const { controller, owner, namespaceId, actorId, currentAgent } =
        await stagedCredentialScenario(
          fixture,
          context,
          (compute) => ({
            ...compute,
            activationOrder: "afterCommit",
            async prepareRevision(revision, revisionContext) {
              calls.push("prepare");
              if (stage === "preparation") {
                throw new CredentialDeploymentFailedError(code);
              }
              return compute.prepareRevision(revision, revisionContext);
            },
            async activateRevision() {
              calls.push("activate");
              throw new CredentialDeploymentFailedError(code);
            },
          }),
          "builtin_codex",
        );
      const revision = await controller.deployAgent(
        actorId,
        { namespaceId, agentId: owner.id },
        resolveApprovedHarness,
      );
      const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
      await fixture.work(work, "failed_permanent");
      const status = await controller.getDeploymentStatus(
        actorId,
        namespaceId,
        owner.id,
        revision.id,
      );
      assert.equal(status.status, "failed");
      assert.ok(status.error);
      assert.equal(status.error.code, code);
      assert.match(status.error.message, /^Reconnect required\./);
      assert.deepEqual(calls, stage === "preparation" ? ["prepare"] : ["prepare", "activate"]);
      assert.equal(
        (await currentAgent())?.activeRevisionId,
        stage === "preparation" ? undefined : revision.id,
      );
    },
  );
}

cases.revisionTest(
  "Worker contract keeps a published revision active on maintenance credential failure when the Credential Proxy does not require runtime retirement",
  async (fixture, context) => {
    const sandboxId = randomUUID();
    let failCredential = false;
    const { controller, owner, namespaceId, actorId, currentAgent } =
      await stagedCredentialScenario(
        fixture,
        context,
        // Substitute Compute supplies a maintenance interval to exercise the Worker contract
        // against a Credential Proxy that leaves requiresRuntimeRetirementForWithdrawal unset.
        (compute) => ({
          ...compute,
          maintenanceIntervalMs: 3_600_000,
          async prepareRevision(revision, revisionContext) {
            if (failCredential) {
              throw new CredentialDeploymentFailedError("OAUTH_RECONNECT_REQUIRED");
            }
            assert.ok(revisionContext?.configureCredentialDeployment);
            await revisionContext.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId: revision.namespaceId,
                  agentId: revision.agentId,
                  revisionId: revision.id,
                  sandboxId,
                },
                configurationId: revision.configurationId,
              },
              context.signal,
            );
            return compute.prepareRevision(revision, revisionContext);
          },
          async activateRevision() {},
        }),
        "builtin_codex",
      );
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    await fixture.work(
      { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    failCredential = true;
    const maintenance = (await fixture.advanceMaintenance(revision)).rows[0];
    assert.ok(maintenance, "activation scheduled revision maintenance");
    await fixture.work(
      { id: revision.id, idempotencyKey: maintenance.idempotency_key },
      "failed_permanent",
    );
    // Without CredentialProxyDriver.requiresRuntimeRetirementForWithdrawal, maintenance failure
    // does not queue terminal-runtime retirement and keeps the published revision selected.
    const retirement = await fixture.observerPool.query(
      "SELECT 1 FROM occ.controller_work WHERE idempotency_key = $1",
      [repositoryRetirementWorkKey(revision.id)],
    );
    assert.equal(retirement.rowCount, 0);
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
  },
);

cases.revisionTest(
  "deployment admission keeps the Stop requirement for a running managed-credential revision with a Platform Driver",
  async (fixture, context) => {
    const sandboxId = randomUUID();
    const directory = mkdtempSync(join(tmpdir(), "platform-managed-credentials-"));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const manifestPath = join(directory, "reports.yaml");
    writeFileSync(
      manifestPath,
      "version: 1\ngateway:\n  env:\n    - {name: REPORT_REGION, value: east}\n",
      { mode: 0o600 },
    );
    const platform = new KubernetesManifestPlatformDriver({ id: "reports", manifestPath });
    // Snapshot the Platform manifest without a cluster read. The refusal under test depends
    // only on the saved revision having a Platform contribution.
    const admitPlatform: NonNullable<ComputeDriver["admitPlatform"]> = async (_id, inputs) =>
      inputs.map((input) => ({ ...input, digest: digest(input.manifest), configMaps: [] }));
    const { controller, apiCompute, owner, namespaceId, actorId, currentAgent } =
      await stagedCredentialScenario(
        fixture,
        context,
        (compute) => ({
          ...compute,
          validatePlatform() {},
          admitPlatform,
          async prepareRevision(revision, revisionContext) {
            assert.ok(revisionContext?.configureCredentialDeployment);
            await revisionContext.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId: revision.namespaceId,
                  agentId: revision.agentId,
                  revisionId: revision.id,
                  sandboxId,
                },
                configurationId: revision.configurationId,
              },
              context.signal,
            );
            return compute.prepareRevision(revision, revisionContext);
          },
          async activateRevision() {},
        }),
        "builtin_codex",
        undefined,
        [platform],
      );
    context.mock.method(apiCompute, "validatePlatform", () => {});
    context.mock.method(apiCompute, "admitPlatform", admitPlatform);
    // The selected Compute promises exclusive replacement, so only the Platform contribution
    // of the running revision can keep the refusal.
    const selectedCompute: ComputeDriver = apiCompute;
    assert.equal(typeof selectedCompute.requiresStoppedPredecessors, "function");
    assert.equal(selectedCompute.maintenanceIntervalMs, undefined);
    const agent = await currentAgent();
    assert.ok(agent);
    await controller.updateAgent(
      actorId,
      {
        namespaceId,
        agentId: owner.id,
        configurationId: agent.configurationId,
        platformDrivers: [platform.id],
      },
      resolveApprovedHarness,
    );
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(revision.platform?.length, 1);
    assert.ok(revision.credentialDeployment);
    await fixture.work(
      { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    assert.equal((await currentAgent())?.desiredRuntimeState, "running");

    // The Worker ends the Platform maintenance of a running revision when a newer revision
    // exists. So a replacement without a completed Stop must stay refused, and admission must
    // save no successor revision and no work.
    await assert.rejects(
      controller.deployAgent(actorId, { namespaceId, agentId: owner.id }, resolveApprovedHarness),
      (error: unknown) =>
        error instanceof ResourceStateConflictError &&
        /select Stop Agent in Danger zone/.test(error.message),
    );
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    const revisions = await fixture.observerPool.query(
      `SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2`,
      [namespaceId, owner.id],
    );
    assert.deepEqual(revisions.rows, [{ id: revision.id }]);
    const successorWork = await fixture.observerPool.query(
      `SELECT idempotency_key FROM occ.controller_work
       WHERE namespace_id=$1 AND agent_id=$2 AND revision_id<>$3`,
      [namespaceId, owner.id, revision.id],
    );
    assert.deepEqual(successorWork.rows, []);
  },
);

cases.revisionTest(
  "Worker fails closed before prepareRevision on retained maintenance with a non-retiring Proxy and substitute ComputeDriver",
  async (fixture, context) => {
    const sandboxId = randomUUID();
    let maintenancePrepareCalls = 0;
    let enteredMaintenance = false;
    const { controller, owner, namespaceId, actorId, currentAgent, sandbox, source } =
      await stagedCredentialScenario(
        fixture,
        context,
        (compute) => ({
          ...compute,
          maintenanceIntervalMs: 3_600_000,
          async prepareRevision(revision, revisionContext) {
            if (enteredMaintenance) {
              maintenancePrepareCalls += 1;
              return compute.prepareRevision(revision, revisionContext);
            }
            assert.ok(revisionContext?.configureCredentialDeployment);
            await revisionContext.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId: revision.namespaceId,
                  agentId: revision.agentId,
                  revisionId: revision.id,
                  sandboxId,
                },
                configurationId: revision.configurationId,
              },
              context.signal,
            );
            return compute.prepareRevision(revision, revisionContext);
          },
          async activateRevision() {},
        }),
        "builtin_codex",
      );
    // Enable existingHarnessOnly maintenance on the Sandbox Driver while keeping
    // CredentialProxyDriver.requiresRuntimeRetirementForWithdrawal unset.
    Object.assign(sandbox, { maintenanceIntervalMs: 3_600_000 });
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    await fixture.work(
      { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    // Revoke the Agent's Source operate grant so pre-prepareRevision authorization must fail closed.
    await removeSourceGrant(fixture, owner, source.id);
    enteredMaintenance = true;
    const maintenance = (await fixture.advanceMaintenance(revision)).rows[0];
    assert.ok(maintenance, "activation scheduled revision maintenance");
    await fixture.work(
      { id: revision.id, idempotencyKey: maintenance.idempotency_key },
      "failed_permanent",
    );
    assert.equal(
      maintenancePrepareCalls,
      0,
      "prepareAfterPredecessors must run authorizedCredentialDeployment before prepareRevision whenever existingHarnessOnly is set",
    );
  },
);

cases.revisionTest(
  "manual Agent push fully preflights deployed Source authority and recovers a stale serving copy",
  async (fixture, context) => {
    const sandboxId = randomUUID();
    const scenario = await stagedCredentialScenario(
      fixture,
      context,
      (compute) => ({
        ...compute,
        async prepareRevision(revision, revisionContext) {
          assert.ok(revisionContext?.configureCredentialDeployment);
          await revisionContext.configureCredentialDeployment(
            {
              targetRef: {
                namespaceId: revision.namespaceId,
                agentId: revision.agentId,
                revisionId: revision.id,
                sandboxId,
              },
              configurationId: revision.configurationId,
            },
            context.signal,
          );
          return compute.prepareRevision(revision, revisionContext);
        },
        async activateRevision() {},
      }),
      "builtin_codex",
    );
    const { controller, owner, source, namespaceId, actorId } = scenario;
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    await fixture.work(
      { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await scenario.currentAgent())?.activeRevisionId, revision.id);
    await fixture.stop();
    const { nativeProxy, tokenService, sourceInstance, gateway, preparedProvider } =
      await attachActiveSource(scenario, revision, sandboxId, context.signal);
    assert.ok(tokenService instanceof OCCTokenServiceDriver);
    const initial = await tokenService.resolveCredential(sourceInstance, context.signal);
    const unbound = await controller.createManagedCredentialSource(
      actorId,
      namespaceId,
      {
        type: "static",
        name: `Unbound source ${randomUUID()}`,
        lifecycleConfig: { settings: {} },
        secret: randomUUID(),
        providerPreset: "openai",
      },
      (ref, phase) => ({
        ...auditEvent(
          fixture.installation.id,
          namespaceId,
          actorId,
          phase
            ? "openclaw.credential_sources.create.started"
            : "openclaw.credential_sources.create",
          ref,
        ),
        ...(phase ? { details: { phase } } : {}),
      }),
    );
    const logs: unknown[] = [];
    const { app, principalId, headers } = await authenticatedSourceOperator(
      fixture,
      controller,
      logs,
    );
    const pushPath = `/namespaces/${namespaceId}/agents/${owner.id}/credentials/push`;
    const push = (sources: "all" | string[]) =>
      app.inject({ method: "POST", url: pushPath, headers, payload: { sources } });
    let notifications = 0;
    const receivedNotifications: Parameters<typeof nativeProxy.notifyCredentialUpdated>[0][] = [];
    let resolutions = 0;
    let resolutionFailure: Error | undefined;
    const notify = nativeProxy.notifyCredentialUpdated.bind(nativeProxy);
    const resolve = tokenService.resolveCredential.bind(tokenService);
    nativeProxy.notifyCredentialUpdated = (...args) => {
      notifications += 1;
      receivedNotifications.push(args[0]);
      return notify(...args);
    };
    tokenService.resolveCredential = (...args) => {
      resolutions += 1;
      if (resolutionFailure) {
        return Promise.reject(resolutionFailure);
      }
      return resolve(...args);
    };
    const assertNoDelivery = () => {
      assert.equal(notifications, 0, "authorization preflight must precede every notification");
      assert.equal(resolutions, 0, "authorization preflight must precede every resolution");
      assert.equal(gateway.updates.length, 0);
    };
    const expectResult = (response: Awaited<ReturnType<typeof push>>, outcome: string) => {
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json().data, { results: [{ sourceId: source.id, outcome }] });
      assert.equal(response.json().meta.requestId, response.headers["x-request-id"]);
    };
    try {
      // Installation access does not grant operation of this deployed Agent.
      assert.equal((await push([source.id])).statusCode, 403);
      assertNoDelivery();
      await grantOperator(
        controller,
        actorId,
        namespaceId,
        principalId,
        "operate",
        "agent",
        owner.id,
      );
      await grantOperator(
        controller,
        actorId,
        namespaceId,
        principalId,
        "operate",
        "credential_source",
        source.id,
      );
      // Source operate is not Source update, even when the caller can operate the Agent.
      const callerDenied = await push([source.id]);
      assert.equal(callerDenied.statusCode, 403);
      assert.equal(callerDenied.json().error.code, "FORBIDDEN");
      assert.equal(callerDenied.json().error.message.includes(source.id), true);
      assertNoDelivery();
      await grantOperator(
        controller,
        actorId,
        namespaceId,
        principalId,
        "update",
        "credential_source",
        source.id,
      );
      await grantOperator(
        controller,
        actorId,
        namespaceId,
        principalId,
        "update",
        "credential_source",
        unbound.id,
      );
      // The first Source is valid, but the entire batch must fail before it is delivered.
      assert.equal((await push([source.id, unbound.id])).statusCode, 409);
      assertNoDelivery();

      const privateFailure = randomUUID();
      resolutionFailure = new Error(`Controlled resolver failure ${privateFailure}`);
      const failedResolution = await push([source.id]);
      expectResult(failedResolution, "resolution_failed");
      assert.deepEqual(receivedNotifications.at(-1)?.recipient, {
        agentId: owner.id,
        revisionId: revision.id,
      });
      resolutionFailure = undefined;
      assert.equal(gateway.updates.length, 0);

      // The API maintenance pass commits the replacement grant before Proxy delivery.
      // The controlled issuer and supervisor let it persist without a live readiness receipt.
      const expiry = { exp: Math.floor(Date.now() / 1_000) + 3_600 };
      const replacement = `e30.${Buffer.from(JSON.stringify(expiry)).toString("base64url")}.${randomUUID()}`;
      const issuer = await startProviderServer(context, (request, response) => {
        assert.equal(request.method, "POST");
        request.resume();
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ access_token: replacement, refresh_token: randomUUID() }));
      });
      redirectProviderFetch(
        context,
        new Set([BUILTIN_CODEX_OAUTH_PRESET.tokenUrl]),
        `http://127.0.0.1:${issuer.port}`,
      );
      const schedule = () =>
        fixture.state.read((view) =>
          view.oauthCredentials.findTokenCustody(namespaceId, source.id),
        );
      await fixture.state.transact((unit) =>
        unit.oauthCredentials.recordTokenSchedule(namespaceId, source.id, "due"),
      );
      gateway.setStale(true);
      const failedRenewal = await tokenService.maintainAccessTokenSources(4);
      assert.equal(failedRenewal.deliveryFailed, true);
      assert.equal(receivedNotifications.at(-1)?.recipient, undefined);
      const committed = await resolve(sourceInstance, context.signal);
      assert.equal(committed.credential, replacement);
      assert.notEqual(committed.version, initial.version);
      assert.equal(gateway.provider()?.id, preparedProvider.id);
      assert.equal(gateway.provider()?.config.oce_source_version, committed.version);
      const providerVersion = gateway.provider()?.resourceVersion;
      assert.notEqual(
        gateway.status()?.observed?.providerEnvRevision,
        gateway.status()?.receipt?.desired?.providerEnvRevision,
      );
      assert.equal(gateway.updates.length, 1);

      // The next pass must keep stale delivery due without rewriting the already-current Provider.
      assert.deepEqual(await tokenService.maintainAccessTokenSources(4), failedRenewal);
      assert.equal((await schedule())?.due, true);
      assert.equal(gateway.updates.length, 1);
      gateway.observeCurrentEnvironment();
      assert.equal((await tokenService.maintainAccessTokenSources(4)).deliveryFailed, false);
      const observedSchedule = await schedule();
      assert.equal(observedSchedule?.due, false);
      assert.equal(observedSchedule?.scheduledVersion, committed.version);
      assert.deepEqual(issuer.requests, ["/oauth/token"]);
      assert.equal(gateway.updates.length, 1);
      assert.equal(gateway.provider()?.resourceVersion, providerVersion);
      assert.equal(gateway.status()?.receipt?.kind, "PROVIDER_MUTATION_KIND_OBSERVE");

      const failedDelivery = await push([source.id]);
      expectResult(failedDelivery, "delivery_failed");
      assert.equal(gateway.updates.length, 2);
      // Clear the draft's model selection. Retry must use the deployed binding
      // without rewriting the already committed Source secret.
      await controller.updateAgent(
        actorId,
        {
          namespaceId,
          agentId: owner.id,
          configurationId: owner.configurationId,
          harnessAuth: null,
          credentialSources: [],
        },
        resolveApprovedHarness,
      );
      gateway.setStale(false);
      const recovered = await push("all");
      expectResult(recovered, "succeeded");
      assert.deepEqual(receivedNotifications.at(-1)?.recipient, {
        agentId: owner.id,
        revisionId: revision.id,
      });
      assert.equal(gateway.updates.length, 3);
      assert.equal(gateway.provider()?.id, preparedProvider.id);
      assert.equal(gateway.provider()?.config.oce_source_version, committed.version);
      assert.equal(
        gateway.status()?.observed?.providerEnvRevision,
        gateway.status()?.receipt?.desired?.providerEnvRevision,
      );
      assert.equal((await resolve(sourceInstance, context.signal)).version, committed.version);
      assert.equal((await scenario.currentAgent())?.activeRevisionId, revision.id);

      for (const [response, event, code] of [
        [failedResolution, "credential.resolution_failed", "CREDENTIAL_RESOLUTION_FAILED"],
        [failedDelivery, "credential.delivery_failed", "CREDENTIAL_DELIVERY_FAILED"],
      ] as const) {
        const warning = logs.find((entry) => {
          const record = entry as Record<string, unknown>;
          return record.event === event && record.requestId === response.headers["x-request-id"];
        }) as Record<string, unknown> | undefined;
        assert.ok(warning);
        assert.deepEqual(
          {
            namespaceId: warning.namespaceId,
            credentialSourceId: warning.credentialSourceId,
            code: warning.code,
          },
          { namespaceId, credentialSourceId: source.id, code },
        );
        const audit = await waitForAuditRows(
          fixture.waitForAudit,
          "failed credential push audit",
          async () => {
            const result = await fixture.observerPool.query(
              `SELECT outcome,details->>'agentId' AS agent_id,
                      details->'__occAuditMetadata'->>'reasonCode' AS reason_code,
                      to_jsonb(a)::text AS event
               FROM occ.audit_events AS a WHERE namespace_id=$1 AND resource_kind='credential_source'
                 AND resource_id=$2 AND action='openclaw.agents.credentials.push'
                 AND details->'__occAuditMetadata'->>'requestId'=$3`,
              [namespaceId, source.id, response.headers["x-request-id"]],
            );
            return result.rows.length > 0 ? result : undefined;
          },
        );
        assert.equal(audit.rows.length, 1);
        assert.deepEqual(
          {
            outcome: audit.rows[0].outcome,
            agent_id: audit.rows[0].agent_id,
            reason_code: audit.rows[0].reason_code,
          },
          { outcome: "failure", agent_id: owner.id, reason_code: code },
        );
        assert.equal(audit.rows[0].event.includes(privateFailure), false);
        assert.equal(audit.rows[0].event.includes(replacement), false);
        assert.equal(response.body.includes(privateFailure), false);
        assert.equal(response.body.includes(replacement), false);
      }
      assert.equal(JSON.stringify(logs).includes(privateFailure), false);
      assert.equal(JSON.stringify(logs).includes(replacement), false);

      // A deployed binding is no longer eligible once the Agent principal loses Source use.
      await removeSourceGrant(fixture, owner, source.id);
      notifications = 0;
      resolutions = 0;
      const explicitlyDenied = await push([source.id]);
      assert.equal(explicitlyDenied.statusCode, 403);
      assert.deepEqual(explicitlyDenied.json().error, {
        code: "FORBIDDEN",
        message: `Agent ${owner.id} cannot use CredentialSource ${source.id}. Ask an Installation administrator to grant its service principal credential_source:operate, then retry credential delivery.`,
      });
      // The caller can operate this Agent and update its Source, but cannot read either.
      // Selecting all must not disclose the stored binding's Source ID in the denial.
      const allDenied = await push("all");
      assert.equal(allDenied.statusCode, 403);
      assert.deepEqual(allDenied.json().error, {
        code: "FORBIDDEN",
        message: `Agent ${owner.id} cannot use one of its bound CredentialSources. Ask an Installation administrator to grant its service principal credential_source:operate, then retry credential delivery.`,
      });
      assert.equal(allDenied.body.includes(source.id), false);
      const denialAudit = await waitForAuditRows(
        fixture.waitForAudit,
        "denied credential push audit",
        async () => {
          const result = await fixture.observerPool.query(
            `SELECT details->'__occAuditMetadata'->>'decisionReason' AS decision_reason
             FROM occ.audit_events WHERE namespace_id=$1 AND action='openclaw.agents.credentials.push'
               AND kind='authorization_denial' AND details->'__occAuditMetadata'->>'requestId'=$2`,
            [namespaceId, explicitlyDenied.headers["x-request-id"]],
          );
          return result.rows.length > 0 ? result : undefined;
        },
      );
      assert.deepEqual(denialAudit.rows, [
        {
          decision_reason:
            "Grant the Agent service principal credential_source:operate on the Source, then retry credential delivery.",
        },
      ]);
      assert.equal(notifications, 0);
      assert.equal(resolutions, 0);

      // Once withdrawal is recorded for the deployed revision, even pending work must
      // prevent a manual retry from delivering the Source back to that Agent.
      const { "content-type": _contentType, ...withdrawalHeaders } = headers;
      const withdrawal = await app.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/agents/${owner.id}/credential-sources/${source.id}/withdraw`,
        headers: withdrawalHeaders,
      });
      assert.equal(withdrawal.statusCode, 202, withdrawal.body);
      assert.equal(withdrawal.json().data.state, "pending");
      assert.equal((await push([source.id])).statusCode, 409);
      const remaining = await push("all");
      assert.equal(remaining.statusCode, 200, remaining.body);
      assert.deepEqual(remaining.json().data.results, []);
      assert.equal(notifications, 0);
      assert.equal(resolutions, 0);
    } finally {
      nativeProxy.notifyCredentialUpdated = notify;
      tokenService.resolveCredential = resolve;
      await app.close();
    }
  },
);

cases.revisionTest(
  "staged activation commits the prepared revision and delivers an active Source PATCH",
  async (fixture, context) => {
    let preparations = 0;
    let activations = 0;
    let configurationError: unknown;
    const sandboxId = randomUUID();
    const {
      controller,
      owner,
      source,
      namespaceId,
      actorId,
      enrolledCredential,
      deliveries,
      placedName,
      currentAgent,
      gatewayTransport,
    } = await stagedCredentialScenario(fixture, context, (compute) => ({
      ...compute,
      async prepareRevision(revision, revisionContext) {
        preparations += 1;
        assert.equal(activations, 0, "activation succeeds without another preparation");
        assert.deepEqual(revisionContext?.harnessAuth, revision.harnessAuth);
        assert.ok(revisionContext?.configureCredentialDeployment);
        const configured = await revisionContext
          .configureCredentialDeployment(
            {
              targetRef: { namespaceId, agentId: owner.id, revisionId: revision.id, sandboxId },
              configurationId: revision.configurationId,
            },
            AbortSignal.timeout(5_000),
          )
          .catch((error: unknown) => {
            configurationError = error;
            throw error;
          });
        assert.deepEqual(configured, {
          credentialProjections: [
            {
              bindingRef: "model",
              environment: "OPENAI_API_KEY",
              placeholder: { kind: "runtime" },
            },
          ],
        });
        return compute.prepareRevision(revision, revisionContext);
      },
      async activateRevision(revision) {
        assert.equal((await currentAgent())?.activeRevisionId, revision.id);
        activations += 1;
      },
    }));
    const tokenService = controller.selectedDriver("token_service");
    const sourceInstance = {
      sourceRef: source.ref,
      tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
    };
    const canonical = await tokenService.resolveCredential(
      sourceInstance,
      AbortSignal.timeout(5_000),
    );
    assert.equal(canonical.credential, enrolledCredential);
    assert.ok(canonical.version);
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.ok(revision.credentialDeployment);
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "succeeded").catch((error: unknown) => {
      throw configurationError ?? error;
    });
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    assert.equal(preparations, 1);
    assert.equal(activations, 1);
    assert.deepEqual(revision.credentialDeployment.bindings, [
      {
        bindingRef: "model",
        sourceRef: source.ref,
        consumer: { kind: "model", providerId: "openai" },
        projection: { environment: "OPENAI_API_KEY" },
        injectionPolicy: {
          allowedRequests: [
            {
              binary: "/**",
              host: "api.openai.com",
              ports: [{ from: 443, to: 443 }],
              presentation: { header: "authorization" },
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
            },
          ],
        },
      },
    ]);
    assert.deepEqual(deliveries, [
      {
        namespace: { ...fixture.namespace, name: placedName },
        targetRef: { namespaceId, agentId: owner.id, revisionId: revision.id, sandboxId },
        configurationId: revision.configurationId,
        binding: revision.credentialDeployment!.bindings[0],
        credential: { credential: enrolledCredential, version: canonical.version },
      },
    ]);
    // Worker shutdown closes its database pool. Source PATCH must retain the API-bound placement
    // resolver instead of depending on a resolver installed by the Worker.
    await fixture.stop();

    // The Worker has committed a real active staged binding. Control only the Gateway transport:
    // the selected native Proxy must push the committed Source version and acknowledge the
    // attached target's UPDATE receipt before the authenticated Source PATCH succeeds.
    const { gateway, preparedProvider } = await attachActiveSource(
      { controller, source, namespaceId, placedName, gatewayTransport },
      revision,
      sandboxId,
      context.signal,
    );
    const { app, principalId, headers } = await authenticatedSourceOperator(fixture, controller);
    // Additional password accounts receive an Installation-only grant; update is exact to the Source.
    await grantOperator(
      controller,
      actorId,
      namespaceId,
      principalId,
      "update",
      "credential_source",
      source.id,
    );
    const replacement = randomUUID();
    try {
      const updated = await app.inject({
        method: "PATCH",
        url: `/namespaces/${namespaceId}/credential-sources/${source.id}`,
        headers,
        payload: { secret: replacement },
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(updated.body.includes(replacement), false);
    } finally {
      await app.close();
    }
    const current = await tokenService.resolveCredential(sourceInstance, context.signal);
    assert.equal(current.credential, replacement);
    assert.notEqual(current.version, canonical.version);
    assert.equal(gateway.updates.length, 1);
    const { workspace, name, credentials: delivered, config } = gateway.updates[0]!;
    assert.deepEqual(
      { workspace, name, credentials: delivered, config },
      {
        workspace: placedName,
        name: preparedProvider.name,
        credentials: { OPENAI_API_KEY: replacement },
        config: { oce_source_version: current.version },
      },
    );
    assert.equal(gateway.provider()?.config.oce_source_version, current.version);
    assert.deepEqual(gateway.receiptReads, [gateway.status()?.receipt?.receiptId]);
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    assert.deepEqual(
      (
        await fixture.observerPool.query(
          "SELECT state,config FROM occ.credential_sources WHERE id=$1",
          [source.id],
        )
      ).rows,
      [{ state: "ready", config: { provider_preset: "openai" } }],
    );

    // A draft without a model credential is not deployable. The refusal must leave the active
    // managed-credential revision selected, with no new revision or work that could replace it.
    await controller.updateAgent(
      actorId,
      {
        namespaceId,
        agentId: owner.id,
        configurationId: owner.configurationId,
        harnessAuth: null,
        credentialSources: [],
      },
      resolveApprovedHarness,
    );
    await assert.rejects(
      controller.deployAgent(actorId, { namespaceId, agentId: owner.id }, resolveApprovedHarness),
      (error: unknown) =>
        error instanceof ResourceStateConflictError &&
        /explicit Harness authentication binding/.test(error.message),
    );
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    assert.equal(preparations, 1);
    assert.equal(activations, 1);
    const successorRevisions = await fixture.observerPool.query(
      `SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2 AND id<>$3`,
      [namespaceId, owner.id, revision.id],
    );
    const successorWork = await fixture.observerPool.query(
      `SELECT idempotency_key FROM occ.controller_work
       WHERE namespace_id=$1 AND agent_id=$2 AND revision_id<>$3`,
      [namespaceId, owner.id, revision.id],
    );
    assert.deepEqual(successorRevisions.rows, []);
    assert.deepEqual(successorWork.rows, []);
  },
);

cases.revisionTest(
  "staged activation refuses a source grant removed during preparation",
  async (fixture, context) => {
    let activations = 0;
    const { controller, owner, source, namespaceId, actorId, currentAgent } =
      await stagedCredentialScenario(fixture, context, (compute) => ({
        ...compute,
        async prepareRevision(revision) {
          const observation = await compute.prepareRevision(revision);
          // Preparation was authorized. Remove the exact Agent grant before it returns so
          // only the ordinary release authorization can prevent activation.
          await removeSourceGrant(fixture, owner, source.id);
          return observation;
        },
        async activateRevision() {
          activations += 1;
        },
      }));
    const revision = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    const work = { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    await fixture.work(work, "failed_permanent");
    assert.equal((await currentAgent())?.activeRevisionId, revision.id);
    assert.equal(activations, 0);
    assert.equal((await fixture.workResult(work)).rows[0]?.reason_code, "AUTHORIZATION_DENIED");
    const audit = await waitForAuditRows(
      fixture.waitForAudit,
      "reconcile credential denial audit",
      async () => {
        const result = await fixture.observerPool.query(
          `SELECT details->'__occAuditMetadata'->'authorization' AS authorization
           FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND kind='authorization_denial'`,
          [namespaceId, owner.id],
        );
        return result.rows.length > 0 ? result : undefined;
      },
    );
    assert.deepEqual(audit.rows, [
      {
        authorization: {
          principalId: owner.servicePrincipalId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: source.id },
        },
      },
    ]);
  },
);

cases.revisionTest(
  "Deploy rechecks the proxy grant and Stop settles a late model withdrawal",
  async (fixture, context) => {
    const scenario = await gatewaySourceWorkerFixture(fixture, context, { channelRuntime: true });
    const { compute, controller, transport, namespace, namespaceId, enroll } = scenario;
    const egress = Reflect.get(compute, "channelEgress") as KubernetesChannelEgress;
    context.mock.method(egress, "available", async () => true);
    // The Installation accepts this endpoint. With no enabled channels, Compute never stages it.
    context.mock.method(egress, "admitProxy", async () => "approved-proxy-fixture");
    const prepare = context.mock.method(egress, "prepare");
    const actorId = fixture.actor.id;
    const source = await enroll(randomUUID(), null);
    const modelToken = randomUUID();
    const model = await enroll(modelToken, "codex-pat");
    const configuration = await controller.createConfiguration(actorId, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5"),
    });
    const agent = await controller.createAgent(
      actorId,
      {
        namespaceId,
        name: `Dormant channel proxy ${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
      },
      resolveApprovedHarness,
    );
    const { app, headers, principalId } = await authenticatedSourceOperator(fixture, controller);
    context.after(() => app.close());
    const grant = grantOperator.bind(null, controller, actorId, namespaceId, principalId);
    await grant("update", "agent", agent.id);
    await grant("read", "agent", agent.id);
    await grant("operate", "agent", agent.id);
    await grant("deploy", "agent", agent.id);
    await grant("read", "configuration", configuration.id);
    await grant("operate", "credential_source", model.id);
    const sourceGrant = await grant("operate", "credential_source", source.id);
    const path = `/namespaces/${namespaceId}/agents/${agent.id}`;
    const saved = await app.inject({
      method: "PATCH",
      url: path,
      headers,
      payload: {
        networkProxy: { url: "https://proxy.example:8443", credentialSourceId: source.id },
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);

    // Keep the Agent authorized so its own denial cannot mask a missing caller check.
    await grantOperator(
      controller,
      actorId,
      namespaceId,
      agent.servicePrincipalId,
      "operate",
      "credential_source",
      source.id,
    );
    const deploy = () =>
      app.inject({
        method: "POST",
        url: `${path}/deploy`,
        headers,
        payload: { development: true },
      });
    await controller.deleteIAMAccessBinding(actorId, namespaceId, sourceGrant.id);
    const denied = await deploy();
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.json<{ error: { code: string } }>().error.code, "FORBIDDEN");
    assert.deepEqual(
      await fixture.state.read((view) => view.revisions.listRevisions(namespaceId, agent.id)),
      [],
    );
    const work = await fixture.observerPool.query(
      "SELECT idempotency_key FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, agent.id],
    );
    assert.deepEqual(work.rows, []);
    await grant("operate", "credential_source", source.id);
    const accepted = await deploy();
    assert.equal(accepted.statusCode, 202, accepted.body);
    // A timed-out first deployment must retire the model copy even without an Envoy route.
    const failed = accepted.json<{ data: AgentRevision }>().data;
    scenario.placeholder.id = failed.id;
    await fixture.start(compute, {
      transformDrivers: () => scenario.runtime,
      convergenceTimeoutMs: 1,
    });
    const candidate = { id: failed.id, idempotencyKey: `agent_revision:${failed.id}:reconcile` };
    await fixture.work(candidate, "failed_permanent");
    await fixture.stop();
    assert.equal(
      (await fixture.workResult(candidate)).rows[0]?.reason_code,
      "CONVERGENCE_DEADLINE_EXCEEDED",
    );
    const gateway = transport.templates.find(({ name }) => name.startsWith("gateway-"));
    assert.ok(gateway);
    assert.equal(
      transport.objects.has(transport.key("Deployment", gateway.name, namespace)),
      false,
    );
    const modelCopy = () => {
      const harness = transport.templates.findLast(({ name }) => name.startsWith("agent-"));
      const pod = (harness?.template as V1PodTemplateSpec | undefined)?.spec;
      const env = pod?.containers.flatMap(({ env }) => env ?? []);
      assert.equal(env?.find(({ name }) => name === "CODEX_LOGIN_MODE")?.value, "codex_pat");
      const ref = env?.find(({ name }) => name === "CODEX_ACCESS_TOKEN")?.valueFrom?.secretKeyRef;
      assert.ok(ref?.name);
      return ref.name;
    };
    const abandoned = modelCopy();
    assert.equal(transport.objects.has(transport.key("Secret", abandoned, namespace)), false);

    const retry = await deploy();
    assert.equal(retry.statusCode, 202, retry.body);
    const revision = retry.json<{ data: AgentRevision }>().data;
    assert.equal(revision.networkProxy?.credentialSourceId, source.id);
    await activateFixtureGateway(fixture, context, scenario, revision);
    const current = modelCopy();
    assert.notEqual(current, abandoned);
    const staged = transport.read("Secret", current, namespace).data;
    assert.partialDeepStrictEqual(staged, {
      CODEX_ACCESS_TOKEN: Buffer.from(modelToken).toString("base64"),
    });
    const separateGateway = transport.templates.findLast(({ name }) => name.startsWith("gateway-"));
    assert.ok(separateGateway);
    assert.equal(JSON.stringify(separateGateway.template).includes(current), false);
    assert.equal(prepare.mock.callCount(), 0, "the active revision must have no Envoy route");

    const target = { namespaceId, agentId: agent.id, credentialSourceId: source.id };
    await controller.withdrawAgentCredentialSource(actorId, target);
    const status = await waitFor("proxy Source withdrawal to settle", async () => {
      const result = await controller.readAgentCredentialWithdrawal(actorId, target);
      return result.withdrawalInProgress ? undefined : result;
    });
    assert.equal(status.state, "revoked", status.lastReason ?? "withdrawal did not finish");
    assert.equal(
      (await controller.getAgent(actorId, namespaceId, agent.id)).activeRevisionId,
      revision.id,
    );

    // Stop removes the serving model copy before it retires older revisions. During
    // that cleanup OCC still accepts withdrawals against the serving revision.
    const stop = compute.stopRevision.bind(compute);
    context.mock.method(compute, "stopRevision", async (retiring: AgentRevision) => {
      if (retiring.id === failed.id) {
        await controller.withdrawAgentCredentialSource(actorId, {
          ...target,
          credentialSourceId: model.id,
        });
      }
      await stop(retiring);
    });
    await controller.stopAgent(actorId, namespaceId, agent.id, revision.id);
    const late = await waitFor("Stop and the withdrawal to finish", () =>
      fixture.state.read(async (view) => {
        if (
          (await view.agents.findAgent(namespaceId, agent.id))?.activeRevisionId ||
          (await view.operations.hasOutstandingCredentialWithdrawalWork(namespaceId, revision.id))
        ) {
          return undefined;
        }
        return view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, model.id);
      }),
    );
    assert.equal(transport.objects.has(transport.key("Secret", current, namespace)), false);
    assert.equal(late.state, "revoked");
    const audit = await waitForAuditRows(
      fixture.waitForAudit,
      "late model withdrawal audit",
      async () => {
        const result = await fixture.observerPool.query(
          `SELECT outcome FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'
             AND details->>'revisionId'=$3 AND details->'credentialSourceIds' ? $4`,
          [namespaceId, agent.id, revision.id, model.id],
        );
        return result.rows.length > 0 ? result : undefined;
      },
    );
    assert.deepEqual(audit.rows, [{ outcome: "success" }]);
  },
);

cases.revisionTest(
  "a running direct-delivery revision moves to managed credentials without Stop only with exclusive replacement",
  async (fixture, context) => {
    // The two Installations below are the same except for what adding the Strands Box Sandbox
    // and Credential Proxy changes.
    const installation = buildSandboxInstallation();
    const { network } = installation.drivers.compute.configuration;
    Reflect.deleteProperty(network, "gatewayClients");
    Object.assign(network, { excludedCidrs: managedBoxSelection.excludedCidrs });
    Object.assign(installation.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    installation.drivers.compute.id = fixture.compute.id;
    const loadWith = (
      box: { sandbox?: object; credential_proxy?: object },
      servicePrincipalCredentials: object = { mode: "disabled" },
    ) =>
      loadInstallationFile(context, {
        ...installation,
        backend: [],
        drivers: {
          ...installation.drivers,
          compute: {
            ...installation.drivers.compute,
            configuration: {
              ...installation.drivers.compute.configuration,
              servicePrincipalCredentials,
            },
          },
          token_service: { id: "occ", configuration: {} },
          sandbox: undefined,
          ...box,
        },
      });

    // Without a Sandbox Driver, a Dedicated Codex Harness reads a copy of the model key directly.
    // A production Installation without a Sandbox Driver must project the Agent's identity token.
    const unsandboxed = await loadWith(
      {},
      createInstallationDriverConfiguration().drivers.compute.configuration
        .servicePrincipalCredentials,
    );
    assert.ok(unsandboxed?.computeDriver instanceof KubernetesComputeDriver);
    const direct = await gatewaySourceWorkerFixture(fixture, context, {
      compute: unsandboxed.computeDriver,
    });
    const { namespaceId, namespace, core, transport, harnessWrites } = direct;
    const actorId = fixture.actor.id;
    const { agent, revision: revision1 } = await gatewaySourceCandidate(fixture, direct, {
      bindGateway: false,
    });
    assert.equal(revision1.credentialDeployment, undefined);
    // Real Compute stages the revision, including the Harness key copy. Only readiness and
    // activation are controlled.
    const prepare = direct.compute.prepareRevision.bind(direct.compute);
    context.mock.method(direct.compute, "prepareRevision", (async (candidate, credentials) => ({
      ...(await prepare(candidate, credentials)),
      ready: true,
    })) satisfies ComputeDriver["prepareRevision"]);
    context.mock.method(direct.compute, "activateRevision", async () => {});
    await fixture.start(direct.compute, { transformDrivers: () => direct.runtime });
    await fixture.work(
      { id: revision1.id, idempotencyKey: `agent_revision:${revision1.id}:reconcile` },
      "succeeded",
    );
    await fixture.stop();
    assert.equal((await fixture.currentAgent(agent))?.activeRevisionId, revision1.id);
    assert.equal(harnessWrites.length, 1);
    const directKeyCopy = transport.key("Secret", harnessWrites[0]!, namespace);
    assert.ok(transport.objects.has(directKeyCopy));

    // The operator then adds the Strands Box Sandbox and Credential Proxy to the Installation,
    // so the Agent's next revision receives its model key as a managed credential instead.
    const managed = await loadWith({
      sandbox: { id: "strands-box-sandbox", configuration: strandsBoxOptions(namespace) },
      credential_proxy: { id: "strands-box-sandbox", implementation: "strands-box" },
    });
    assert.ok(managed?.secretDriver && managed.credentialDeliveryRegistration);
    const realCompute = managed.computeDriver;
    assert.ok(realCompute instanceof KubernetesComputeDriver);
    Reflect.set(realCompute, "apiClients", Reflect.get(direct.compute, "apiClients"));
    Reflect.set(managed.secretDriver, "client", Promise.resolve(core));
    const wireController = async (compute: ComputeDriver) => {
      const controller = new OpenClawController(fixture.installation, {
        state: fixture.state,
        ...installationControllerOptions(managed),
        nativeWorkerSupport: "custom-image",
        namespaceLifecycleBindings: managed.namespaceLifecycleBindings,
        backends: managed.installation.backend,
        recordOperations: true,
      });
      for (const capability of ["iam", "configuration"] as const) {
        const selected = fixture.controller.selectedDriver(capability);
        controller.registerDriver(selected);
        controller.selectDriver(capability, selected.id);
      }
      controller.registerDriver(compute);
      controller.selectDriver("compute", compute.id);
      controller.registerDriver(managed.secretDriver!);
      controller.selectDriver("secret", managed.secretDriver!.id);
      installSelectedSandboxDrivers(controller, managed);
      await installTokenServiceDriver(controller, managed, fixture.state);
      return controller;
    };
    const events: string[] = [];
    const compute = recordingCompute(fixture, events, realCompute);
    const controller = await wireController(compute);
    // The managed Proxy delivers only a static API key Source with the OpenAI preset.
    const managedSource = await direct.enroll();
    await controller.updateAgent(
      actorId,
      {
        namespaceId,
        agentId: agent.id,
        configurationId: agent.configurationId,
        harnessAuth: { method: "credential_source", sourceId: managedSource.id },
        credentialSources: [{ sourceId: managedSource.id }],
      },
      resolveApprovedHarness,
    );

    // Moving a running Agent to managed credentials is safe only when Compute promises exclusive
    // replacement. A Driver that offers none, or declines it for the new revision, keeps the
    // refusal and saves nothing.
    const declinedRevisionIds: string[] = [];
    for (const requiresStoppedPredecessors of [
      undefined,
      (revision: AgentRevision) => {
        declinedRevisionIds.push(revision.id);
        return false;
      },
    ]) {
      const declining = await wireController(
        Object.assign(recordingCompute(fixture, events, realCompute), {
          requiresStoppedPredecessors,
        }),
      );
      await assert.rejects(
        declining.deployAgent(actorId, { namespaceId, agentId: agent.id }, resolveApprovedHarness),
        (error: unknown) =>
          error instanceof ResourceStateConflictError &&
          /^Stop the current version before the new version can use managed credentials\..*select Stop Agent in Danger zone/.test(
            error.message,
          ),
      );
      assert.equal((await fixture.currentAgent(agent))?.activeRevisionId, revision1.id);
      const revisions = await fixture.observerPool.query(
        `SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2`,
        [namespaceId, agent.id],
      );
      assert.deepEqual(revisions.rows, [{ id: revision1.id }]);
      const successorWork = await fixture.observerPool.query(
        `SELECT idempotency_key FROM occ.controller_work
         WHERE namespace_id=$1 AND agent_id=$2 AND revision_id<>$3`,
        [namespaceId, agent.id, revision1.id],
      );
      assert.deepEqual(successorWork.rows, []);
    }
    assert.ok(declinedRevisionIds.length > 0);
    assert.ok(!declinedRevisionIds.includes(revision1.id));

    // With exclusive replacement the running Agent needs no Stop. The Worker removes the
    // predecessor's direct key copy before it prepares the managed successor.
    assert.equal((await fixture.currentAgent(agent))?.desiredRuntimeState, "running");
    const revision2 = await controller.deployAgent(
      actorId,
      { namespaceId, agentId: agent.id },
      resolveApprovedHarness,
    );
    assert.ok(revision2.credentialDeployment);
    await fixture.start(compute, {
      transformDrivers: (drivers) => ({
        ...drivers,
        installation: managed.installation,
        secretDriver: managed.secretDriver,
        namespaceLifecycleBindings: managed.namespaceLifecycleBindings,
        sandboxRegistration: managed.sandboxRegistration,
        credentialDeliveryRegistration: managed.credentialDeliveryRegistration,
        sandboxDriver: managed.sandboxDriver,
      }),
    });
    await fixture.work(
      { id: revision2.id, idempotencyKey: `agent_revision:${revision2.id}:reconcile` },
      "succeeded",
    );
    assert.equal((await fixture.currentAgent(agent))?.activeRevisionId, revision2.id);
    assert.equal(transport.objects.has(directKeyCopy), false);
    assert.ok(events.includes(`stop:${revision1.id}`));
    assert.ok(events.includes(`activate:${revision2.id}`));
    assert.ok(events.indexOf(`stop:${revision1.id}`) < events.indexOf(`prepare:${revision2.id}`));
  },
);

cases.revisionTest(
  "staged predecessor replacement stops and retires an earlier revision after Sandbox Driver reconfiguration and replaces a running managed-credential revision without Stop",
  async (fixture, context) => {
    const grant = {
      id: "model-egress",
      binary: "/app/bin/model-client",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    const buildConfig = (baselineHost: string) => {
      const installation = buildSandboxInstallation();
      Object.assign(installation.drivers, {
        credential_proxy: { id: installation.drivers.sandbox.id, implementation: "openshell" },
        token_service: { id: "occ", configuration: {} },
      });
      installation.drivers.compute.id = fixture.compute.id;
      Reflect.deleteProperty(installation.drivers.compute.configuration.network, "gatewayClients");
      Object.assign(installation.drivers.compute.configuration, {
        gatewayRouting: {
          hostname: "agents.example.test",
          gatewayName: "gateways",
          gatewayNamespace: "occ-system",
          envoyNamespace: "envoy",
        },
      });
      const baseline = installation.drivers.sandbox.configuration.policy.networkPolicies[0]!;
      baseline.name = "baseline";
      baseline.endpoints[0]!.host = baselineHost;
      return installation;
    };
    // A controlled gateway that keeps the Sandbox requests it receives and returns them on reads.
    const gatewayTransport = Object.assign(workspaceGatewayClient(), {
      async createSandbox(request: OpenShellSandboxCreateRequest) {
        const created = storedSandbox(structuredClone(request), {
          id: randomUUID(),
          resourceVersion: "1",
        });
        gatewayTransport.sandboxes.set(created.name, created);
        return created;
      },
      async updateSandbox(request: OpenShellSandboxCreateRequest) {
        const { id, resourceVersion, phase } = gatewayTransport.sandboxes.get(request.name)!;
        const updated = storedSandbox(structuredClone(request), {
          ...(id && { id }),
          resourceVersion: String(Number(resourceVersion) + 1),
          ...(phase !== undefined && { phase }),
        });
        gatewayTransport.sandboxes.set(updated.name, updated);
      },
      async startSandbox({ name }: { readonly name: string }) {
        const stopped = gatewayTransport.sandboxes.get(name)!;
        gatewayTransport.sandboxes.set(name, { ...stopped, phase: "SANDBOX_PHASE_READY" });
      },
      async stopSandbox({ name }: { readonly name: string }) {
        const running = gatewayTransport.sandboxes.get(name)!;
        gatewayTransport.sandboxes.set(name, { ...running, phase: "SANDBOX_PHASE_STOPPED" });
      },
    });
    const runtimeA = await loadInstallationFile(context, buildConfig("baseline-a.example.test"), {
      createOpenShellBackend: (definition) =>
        createOpenShellBackend(definition, {
          gatewayClient: completeOpenShellGatewayClient(gatewayTransport),
        }),
    });
    const runtimeB = await loadInstallationFile(context, buildConfig("baseline-b.example.test"), {
      createOpenShellBackend: (definition) =>
        createOpenShellBackend(definition, {
          gatewayClient: completeOpenShellGatewayClient(gatewayTransport),
        }),
    });
    assert.ok(
      runtimeA?.credentialDeliveryRegistration &&
        runtimeA.sandboxDriver &&
        runtimeB?.credentialDeliveryRegistration &&
        runtimeB.sandboxDriver,
    );
    const registrationA = runtimeA.credentialDeliveryRegistration;
    const registrationB = runtimeB.credentialDeliveryRegistration;
    assert.equal(registrationA.ref.id, registrationB.ref.id);
    assert.equal(registrationA.ref.implementation, registrationB.ref.implementation);
    assert.notEqual(registrationA.ref.configurationId, registrationB.ref.configurationId);
    assert.ok(runtimeA.computeDriver instanceof KubernetesComputeDriver);
    assert.ok(runtimeB.computeDriver instanceof KubernetesComputeDriver);

    const namespaceId = fixture.namespace.id;
    const actorId = fixture.actor.id;
    const { core, driver: secretDriver } = useInstallationSecretDriver(fixture.controller);
    core.addNamespace(namespaceId);

    const namespaceManifest = Reflect.apply(
      Reflect.get(runtimeB.computeDriver, "gatewayNamespaceManifest") as (
        ownership: Record<string, string>,
      ) => {
        apiVersion: string;
        kind: string;
        metadata: { name: string; [key: string]: unknown };
        [key: string]: unknown;
      },
      runtimeB.computeDriver,
      [{ namespaceId }],
    );
    const k8sNamespace = namespaceManifest.metadata.name;
    const transport = createDedicatedDeployKubernetesFixture(
      {
        namespace: k8sNamespace,
        gatewayName: "pending",
        state: { gatewayAppliesBinding: false },
        revision: { id: "pending" },
        sandboxDriver: undefined,
        clock: undefined,
      },
      (save) => {
        save({
          ...namespaceManifest,
          status: { phase: "Active" },
        });
      },
    );
    const k8sClients = {
      ...transport.clients,
      core: {
        ...transport.clients.core,
        async listNamespace() {
          return { items: [] };
        },
        async listNamespacedPod() {
          return { items: [] };
        },
      },
      apps: {
        ...transport.clients.apps,
        async listNamespacedDeployment() {
          return { items: [] };
        },
      },
      version: {
        async getCode() {
          return { gitVersion: "v1.35.0" };
        },
      },
    };
    Reflect.set(runtimeA.computeDriver, "apiClients", Promise.resolve(k8sClients));
    Reflect.set(runtimeB.computeDriver, "apiClients", Promise.resolve(k8sClients));

    const events: string[] = [];
    const wireController = async (runtime: typeof runtimeA, compute: ComputeDriver) => {
      const controller = new OpenClawController(fixture.installation, {
        state: fixture.state,
        ...installationControllerOptions(runtime),
        nativeWorkerSupport: "custom-image",
        sandboxNetworkPolicyCeiling: [grant],
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        backends: runtime.installation.backend,
        recordOperations: true,
      });
      for (const capability of ["iam", "configuration"] as const) {
        const selected = fixture.controller.selectedDriver(capability);
        controller.registerDriver(selected);
        controller.selectDriver(capability, selected.id);
      }
      controller.registerDriver(compute);
      controller.selectDriver("compute", compute.id);
      installSelectedSandboxDrivers(controller, runtime);
      controller.registerDriver(secretDriver);
      controller.selectDriver("secret", secretDriver.id);
      assert.ok(runtime.installation.drivers.secret);
      await installTokenServiceDriver(
        controller,
        {
          ...runtime,
          secretDriver,
          installation: {
            ...runtime.installation,
            drivers: {
              ...runtime.installation.drivers,
              secret: { ...runtime.installation.drivers.secret, id: secretDriver.id },
            },
          },
        },
        fixture.state,
      );
      return controller;
    };

    const wrapCompute = (realCompute: KubernetesComputeDriver) =>
      Object.assign(recordingCompute(fixture, events, realCompute), {
        // Record the Worker's check before the stop, then run the real check.
        async verifyRetainedWorkload(revision: AgentRevision, signal: AbortSignal) {
          events.push(`verify:${revision.id}`);
          await realCompute.verifyRetainedWorkload(revision, signal);
        },
      });

    const computeA = wrapCompute(runtimeA.computeDriver);
    const controllerA = await wireController(runtimeA, computeA);
    // Both controller versions share saved Installation state. An administrator
    // delegates this route before either version admits the staged model.
    const reconfigurationCeiling =
      await controllerA.getInstallationSandboxNetworkPolicyCeiling(actorId);
    await controllerA.updateInstallationSandboxNetworkPolicyCeiling(
      actorId,
      reconfigurationCeiling.version,
      [grant],
    );
    const source = await controllerA.createManagedCredentialSource(
      actorId,
      namespaceId,
      {
        type: "static",
        name: `Reconfig source ${randomUUID()}`,
        lifecycleConfig: { settings: {} },
        secret: randomUUID(),
        providerPreset: "openai",
      },
      (ref, phase) => ({
        ...auditEvent(
          fixture.installation.id,
          namespaceId,
          actorId,
          phase
            ? "openclaw.credential_sources.create.started"
            : "openclaw.credential_sources.create",
          ref,
        ),
        ...(phase ? { details: { phase } } : {}),
      }),
    );
    const configuration = await controllerA.createConfiguration(actorId, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    const owner = await controllerA.createAgent(
      actorId,
      {
        namespaceId,
        name: `Reconfig predecessor ${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        credentialSources: [{ sourceId: source.id }],
      },
      resolveApprovedHarness,
    );
    await controllerA.TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing(
      actorId,
      namespaceId,
      owner.id,
      "networking",
      true,
    );
    await controllerA.updateAgentSandboxPolicy(
      actorId,
      namespaceId,
      owner.id,
      "networking",
      1,
      [grant],
      resolveApprovedHarness,
    );

    const workerOptionsFor = (runtime: typeof runtimeA) =>
      ({
        transformDrivers: (drivers) => ({
          ...drivers,
          installation: {
            ...runtime.installation,
            drivers: {
              ...runtime.installation.drivers,
              secret: { ...runtime.installation.drivers.secret, id: secretDriver.id },
            },
          },
          secretDriver,
          namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
          sandboxRegistration: runtime.sandboxRegistration,
          credentialDeliveryRegistration: runtime.credentialDeliveryRegistration,
          sandboxDriver: runtime.sandboxDriver,
        }),
      }) satisfies NonNullable<Parameters<RevisionFixture["start"]>[1]>;

    // Deploy and activate Revision 1 under Sandbox Driver configuration A.
    await fixture.start(computeA, workerOptionsFor(runtimeA));
    const revision1 = await controllerA.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(
      revision1.credentialDeployment?.driver.configurationId,
      registrationA.ref.configurationId,
    );
    const work1 = { id: revision1.id, idempotencyKey: `agent_revision:${revision1.id}:reconcile` };
    await fixture.work(work1, "succeeded");
    assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, revision1.id);

    // A staged target ConfigMap is what tells the real KubernetesComputeDriver.stopRevision that
    // a revision has a Proxy deployment to remove.
    const seedStagedTarget = (revision: AgentRevision, uid: string, sandboxId: string) => {
      const name = Reflect.apply(
        Reflect.get(runtimeB.computeDriver, "credentialDeploymentTargetName") as (
          revision: AgentRevision,
        ) => string,
        runtimeB.computeDriver,
        [revision],
      );
      const manifest = Reflect.apply(
        Reflect.get(runtimeB.computeDriver, "manifest") as (
          apiVersion: string,
          kind: string,
          name: string,
          ownership: Record<string, string>,
          namespace: { readonly name: string; readonly plane: "control" | "execution" },
        ) => Parameters<typeof transport.save>[0],
        runtimeB.computeDriver,
        [
          "v1",
          "ConfigMap",
          name,
          {
            namespaceId,
            agentId: owner.id,
            servicePrincipalId: owner.servicePrincipalId,
            revisionId: revision.id,
          },
          { name: k8sNamespace, plane: "control" },
        ],
      );
      transport.save({
        ...manifest,
        immutable: true,
        metadata: { ...manifest.metadata, uid, resourceVersion: "1" },
        data: { sandboxId },
      });
      return name;
    };

    // Seed Revision 1's target so stopRevision exercises both Sandbox cleanup and staged Proxy
    // deployment removal under config B.
    const targetName = seedStagedTarget(revision1, "target-uid-1", "sandbox-rev-1");

    // Restart the Controller & Worker with Sandbox Driver configuration B (new configurationId).
    await fixture.stop();
    const cleanedRevisions: string[] = [];
    const removedTargets: string[] = [];
    runtimeB.sandboxDriver.cleanup = async ({ revision }) => {
      if (revision) {
        cleanedRevisions.push(revision.id);
      }
    };
    const proxyB = registrationB.require("credential_proxy");
    // While this names a revision, the Proxy cannot remove that revision's managed credential
    // delivery.
    let failingRemovalRevisionId: string | undefined;
    const failedRemovals: string[] = [];
    proxyB.removeDeployment = async (_context, removal) => {
      if ("targetRef" in removal) {
        const target = `${removal.targetRef.revisionId}:${removal.targetRef.sandboxId}`;
        if (removal.targetRef.revisionId === failingRemovalRevisionId) {
          failedRemovals.push(target);
          throw new Error("Credential Proxy deployment removal is unavailable.");
        }
        removedTargets.push(target);
        events.push(`remove:${removal.targetRef.revisionId}`);
      }
    };
    const computeB = wrapCompute(runtimeB.computeDriver);
    const controllerB = await wireController(runtimeB, computeB);
    await fixture.start(computeB, workerOptionsFor(runtimeB));

    // Stopping the active Agent under configuration B must cleanly stop Revision 1
    // (from configuration A) and tear down its Sandbox and staged Proxy deployment.
    await controllerB.stopAgent(actorId, namespaceId, owner.id);
    const stopWorkRows = await fixture.observerPool.query(
      `SELECT idempotency_key FROM occ.controller_work
       WHERE namespace_id = $1 AND agent_id = $2 AND agent_target = 'stopped'
       ORDER BY created_at DESC LIMIT 1`,
      [namespaceId, owner.id],
    );
    assert.equal(stopWorkRows.rowCount, 1);
    await fixture.work(
      { id: owner.id, idempotencyKey: stopWorkRows.rows[0].idempotency_key },
      "succeeded",
    );
    assert.deepEqual(removedTargets, [`${revision1.id}:sandbox-rev-1`]);
    assert.equal(transport.objects.has(transport.key("ConfigMap", targetName)), false);

    // Deploying Revision 2 under configuration B must run stopPredecessors on
    // Revision 1 (from configuration A), prepare & activate Revision 2, and retire Revision 1.
    const eventsBeforeDeploy2 = events.length;
    const revision2 = await controllerB.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(
      revision2.credentialDeployment?.driver.configurationId,
      registrationB.ref.configurationId,
    );
    const work2 = { id: revision2.id, idempotencyKey: `agent_revision:${revision2.id}:reconcile` };
    await fixture.work(work2, "succeeded");

    const deploy2Events = events.slice(eventsBeforeDeploy2);
    assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, revision2.id);
    // The Agent was stopped, so no version serves and the Worker makes no check before the stop.
    assert.equal(deploy2Events.includes(`verify:${revision2.id}`), false);
    assert.ok(deploy2Events.includes(`stop:${revision1.id}`));
    assert.ok(deploy2Events.includes(`prepare:${revision2.id}`));
    assert.ok(deploy2Events.includes(`activate:${revision2.id}`));
    assert.ok(deploy2Events.includes(`retire:${revision1.id}`));
    assert.ok(
      deploy2Events.indexOf(`stop:${revision1.id}`) <
        deploy2Events.indexOf(`prepare:${revision2.id}`),
    );
    assert.ok(cleanedRevisions.includes(revision1.id));

    // Replacing the running Revision 2 without Stop is safe only when Compute promises exclusive
    // replacement. A Driver that offers none, or declines it for the new revision, keeps the
    // refusal, and a revision saved before the Driver's answer must roll back with it.
    const assertOnlyExistingRevisions = async () => {
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, revision2.id);
      const revisions = await fixture.observerPool.query(
        `SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2`,
        [namespaceId, owner.id],
      );
      assert.deepEqual(
        revisions.rows.map((row) => row.id).sort(),
        [revision1.id, revision2.id].sort(),
      );
      const successorWork = await fixture.observerPool.query(
        `SELECT idempotency_key FROM occ.controller_work
         WHERE namespace_id=$1 AND agent_id=$2 AND revision_id<>ALL($3)`,
        [namespaceId, owner.id, [revision1.id, revision2.id]],
      );
      assert.deepEqual(successorWork.rows, []);
    };
    // Admission uses a separate configuration B process: a Compute Driver that has already run
    // lifecycle operations cannot be wired into another Controller.
    const admissionRuntime = await loadInstallationFile(
      context,
      buildConfig("baseline-b.example.test"),
      {
        createOpenShellBackend: (definition) =>
          createOpenShellBackend(definition, {
            gatewayClient: completeOpenShellGatewayClient(gatewayTransport),
          }),
      },
    );
    assert.ok(admissionRuntime?.computeDriver instanceof KubernetesComputeDriver);
    Reflect.set(admissionRuntime.computeDriver, "apiClients", Promise.resolve(k8sClients));
    const declinedRevisionIds: string[] = [];
    for (const requiresStoppedPredecessors of [
      undefined,
      (revision: AgentRevision) => {
        declinedRevisionIds.push(revision.id);
        return false;
      },
    ]) {
      const compute = Object.assign(wrapCompute(admissionRuntime.computeDriver), {
        requiresStoppedPredecessors,
      });
      const controller = await wireController(admissionRuntime, compute);
      await assert.rejects(
        controller.deployAgent(actorId, { namespaceId, agentId: owner.id }, resolveApprovedHarness),
        (error: unknown) =>
          error instanceof ResourceStateConflictError &&
          /select Stop Agent in Danger zone/.test(error.message),
      );
      await assertOnlyExistingRevisions();
    }
    // The declining Driver was asked about a real new revision, so the rollback above is proved.
    assert.ok(declinedRevisionIds.length > 0);
    assert.ok(
      declinedRevisionIds.every((id) => id !== revision1.id && id !== revision2.id),
      "the Driver must be asked about the new revision",
    );

    // The controlled prepareRevision creates no Sandbox. The real Driver of configuration B
    // provisions the one that a revision serves from, and the gateway keeps that exact request.
    // Only the workload requirements are fixture values.
    const servingCompute = runtimeB.computeDriver;
    const servingDriver = runtimeB.sandboxDriver;
    const provisionSandbox = async (revision: AgentRevision) => {
      const { requirements } = runtimeSandboxFixture(
        { id: servingDriver.id, admitNetworkPolicy: () => revision.sandboxPolicy! },
        { harnessId: "openclaw" },
      );
      const target = {
        ...(await servingCompute.resolveSandboxNamespaceContext(
          fixture.namespace,
          new AbortController().signal,
        )),
        revision,
        requirements: {
          ...requirements,
          // This harness holds no Secret and no node CA, so drop the entries that need them.
          environment: requirements.environment.filter(
            (entry) => !("valueFrom" in entry) && entry.name !== "OPENCLAW_NODE_CA_PEM",
          ),
          labels: { "openclaw.dev/revision": revision.id },
        },
      };
      // The replaced cleanup stops no Sandbox, so stop the predecessor's one here.
      for (const name of gatewayTransport.sandboxes.keys()) {
        await gatewayTransport.stopSandbox({ name });
      }
      await servingDriver.ensureNamespace!(target);
      return (await servingDriver.provisionStagedHarness!(target)).sandboxId;
    };

    // With exclusive replacement, and no periodic maintenance of the running revision, the Agent
    // needs no Stop. The Worker must remove the predecessor's managed credential delivery before
    // it prepares the successor, so a removal that fails must block the successor.
    // Revision 3 has the same Sandbox settings, so the check before the stop accepts it.
    const sandbox2Id = await provisionSandbox(revision2);
    const target2Name = seedStagedTarget(revision2, "target-uid-2", sandbox2Id);
    failingRemovalRevisionId = revision2.id;
    const eventsBeforeDeploy3 = events.length;
    const revision3 = await controllerB.deployAgent(
      actorId,
      { namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(revision3.revision, revision2.revision + 1);
    assert.ok(revision3.credentialDeployment);
    const work3 = { id: revision3.id, idempotencyKey: `agent_revision:${revision3.id}:reconcile` };
    await waitFor("the failed predecessor removal to requeue Revision 3", async () => {
      const { rows } = await fixture.observerPool.query(
        `SELECT state, attempt_count FROM occ.controller_work WHERE idempotency_key=$1`,
        [work3.idempotencyKey],
      );
      return rows[0]?.state === "queued" && rows[0].attempt_count > 0 ? rows[0] : undefined;
    });
    assert.ok(failedRemovals.includes(`${revision2.id}:${sandbox2Id}`));
    const failedEvents = events.slice(eventsBeforeDeploy3);
    assert.ok(failedEvents.includes(`stop:${revision2.id}`));
    assert.equal(failedEvents.includes(`prepare:${revision3.id}`), false);
    assert.equal(failedEvents.includes(`activate:${revision3.id}`), false);
    assert.equal(transport.objects.has(transport.key("ConfigMap", target2Name)), true);
    const blocked = await fixture.currentAgent(owner);
    assert.equal(blocked?.activeRevisionId, revision2.id);
    assert.equal(blocked?.desiredRuntimeState, "running");

    // Once the Proxy can remove the delivery, the same work completes the replacement. Advance
    // only this retry; do not wait on the production backoff clock.
    failingRemovalRevisionId = undefined;
    await fixture.observerPool.query(
      `UPDATE occ.controller_work SET available_at = clock_timestamp()
       WHERE idempotency_key = $1 AND state = 'queued'`,
      [work3.idempotencyKey],
    );
    await fixture.work(work3, "succeeded");

    const deploy3Events = events.slice(eventsBeforeDeploy3);
    assert.ok(removedTargets.includes(`${revision2.id}:${sandbox2Id}`));
    assert.equal(transport.objects.has(transport.key("ConfigMap", target2Name)), false);
    assert.ok(deploy3Events.includes(`prepare:${revision3.id}`));
    // Revision 2 serves, so the Worker makes the check, and makes it before the stop.
    assert.ok(deploy3Events.includes(`verify:${revision3.id}`));
    assert.ok(
      deploy3Events.indexOf(`verify:${revision3.id}`) <
        deploy3Events.indexOf(`stop:${revision2.id}`),
      "the check must run before the stop of the serving revision",
    );
    assert.ok(deploy3Events.includes(`activate:${revision3.id}`));
    assert.ok(deploy3Events.includes(`retire:${revision2.id}`));
    assert.ok(
      deploy3Events.indexOf(`stop:${revision2.id}`) <
        deploy3Events.indexOf(`prepare:${revision3.id}`),
    );
    // The successful removal, not only the stop request, precedes the successor's preparation.
    assert.ok(
      deploy3Events.indexOf(`remove:${revision2.id}`) <
        deploy3Events.indexOf(`prepare:${revision3.id}`),
    );
    assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, revision3.id);

    // Issue 8997: an operator then changes the Sandbox memory request while Revision 3 serves.
    // OpenShell cannot resize a Sandbox that exists, so the Worker must refuse the next version
    // before it stops Revision 3. Admission, the Worker, Compute's check and stop, and the
    // OpenShell Driver are real. The gateway and Kubernetes transports are controlled, and so are
    // prepareRevision and activateRevision. The fixture has no serving Gateway process, so
    // "Revision 3 serves" means: it stays selected and running, nothing stops it, and no gateway
    // or Kubernetes object changes.
    await fixture.stop();
    const target3Name = seedStagedTarget(
      revision3,
      "target-uid-3",
      await provisionSandbox(revision3),
    );

    const resized = buildConfig("baseline-b.example.test");
    Object.assign(resized.drivers.sandbox.configuration.kubernetes, {
      agentResources: { requests: { memory: "2Gi" } },
    });
    // Record each gateway operation of the resized Installation, so a write cannot pass unseen.
    const gatewayCalls: string[] = [];
    const runtimeC = await loadInstallationFile(context, resized, {
      createOpenShellBackend: (definition) =>
        createOpenShellBackend(definition, {
          gatewayClient: new Proxy(completeOpenShellGatewayClient(gatewayTransport), {
            get(client, member) {
              gatewayCalls.push(String(member));
              return Reflect.get(client, member);
            },
          }),
        }),
    });
    assert.ok(runtimeC?.computeDriver instanceof KubernetesComputeDriver);
    Reflect.set(runtimeC.computeDriver, "apiClients", Promise.resolve(k8sClients));
    const computeC = wrapCompute(runtimeC.computeDriver);
    const controllerC = await wireController(runtimeC, computeC);
    await fixture.start(computeC, workerOptionsFor(runtimeC));

    const eventsBeforeResize = events.length;
    const objectsBeforeResize = structuredClone(transport.objects);
    const sandboxesBeforeResize = structuredClone(gatewayTransport.sandboxes);
    const deployResized = async () => {
      gatewayCalls.length = 0;
      const revision = await controllerC.deployAgent(
        actorId,
        { namespaceId, agentId: owner.id },
        resolveApprovedHarness,
      );
      return { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    };
    const assertRevision3Serves = async () => {
      const agent = await fixture.currentAgent(owner);
      assert.equal(agent?.activeRevisionId, revision3.id);
      assert.equal(agent?.desiredRuntimeState, "running");
      // The Worker stops the oldest retained revision first, so any of these stops shows that it
      // went past the check. It can stop only the refused candidate itself.
      const earlier = [revision1, revision2, revision3].map(({ id }) => `stop:${id}`);
      assert.deepEqual(
        events.slice(eventsBeforeResize).filter((event) => earlier.includes(event)),
        [],
      );
      assert.ok(events.slice(eventsBeforeResize).some((event) => event.startsWith("verify:")));
      assert.ok(gatewayCalls.includes("getSandbox"), "the Driver must read the retained Sandbox");
      // The Worker's independent exposure sweep can also read, but nothing may write.
      assert.deepEqual(
        gatewayCalls.filter((operation) => !/^(?:get|list)[A-Z]/.test(operation)),
        [],
      );
      assert.deepEqual(gatewayTransport.sandboxes, sandboxesBeforeResize);
      assert.ok(transport.objects.has(transport.key("ConfigMap", target3Name)));
      assert.deepEqual(transport.objects, objectsBeforeResize);
    };

    const refused = await deployResized();
    await fixture.work(refused, "failed_permanent");
    const status = await controllerC.getDeploymentStatus(
      actorId,
      namespaceId,
      owner.id,
      refused.id,
    );
    assert.equal(status.status, "failed");
    assert.equal(status.error?.code, "SANDBOX_WORKLOAD_IMMUTABLE");
    await assertRevision3Serves();

    // The gateway also reports no Sandbox when the controller cannot see the Workspace. A
    // Workspace that the gateway reports missing does not prove the Sandbox is gone, so the
    // Worker retries and still stops nothing.
    gatewayTransport.getSandbox = async () => undefined;
    gatewayTransport.getWorkspace = async () => undefined;
    const unconfirmed = await deployResized();
    await waitFor("the first attempt with an unconfirmed Sandbox absence to end", async () => {
      const { rows } = await fixture.observerPool.query(
        "SELECT state, attempt_count FROM occ.controller_work WHERE idempotency_key=$1",
        [unconfirmed.idempotencyKey],
      );
      return rows[0]?.state === "queued" && rows[0].attempt_count > 0 ? rows[0] : undefined;
    });
    assert.ok(gatewayCalls.includes("getWorkspace"), "the absence must be confirmed");
    await assertRevision3Serves();
  },
);
