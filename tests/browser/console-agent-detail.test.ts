import { openAdvancedSettings, LIVE_BUTTON } from "./console-agents-ui-test-support.ts";
import "./console-agent-detail-deployment.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import type { Locator, Page, Request, Response } from "playwright";
import type { TSchema } from "typebox";
import { IsSchema } from "typebox/schema";
import { Check } from "typebox/value";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import type { ControllerWorkspaceFileReadRequest } from "../../apps/controller/src/gateway/contracts.ts";
import {
  AgentResponse,
  AgentRevisionResponse,
  AgentRevisionListResponse,
  AgentCallerPermissionsResponse,
  AgentDeviceAuthorizationResponse,
  ConfigurationResponse,
  CredentialSourceResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { SandboxPolicyViewResponse } from "../../packages/contracts/src/api/sandbox-policy.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture, fileConsoleApp } from "../helpers/console-app.mjs";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { controlDeviceIssuer } from "../helpers/device-token-service.ts";
import {
  persistedDeploymentError,
  accessBindingPostRequests,
  accessibleDescription,
  AGENT_READ,
  apiRequests,
  CHANNEL_SECRETS_SAVED,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectNoText,
  expectReachableReason,
  expireSessionsWhenSettled,
  hasFocus,
  grantInstallationAdministration,
  holdRequests,
  inViewport,
  login,
  loginThroughForm,
  MEMBER_WRITE,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  pathRequests,
  recordLayoutShifts,
  revokeAdministratorGrant,
  revealNativeConfiguration,
  revokeMemberGrant,
  settlePageRequests,
  settledView,
  statusTone,
  takeLayoutShifts,
  versionChooser,
  waitForChosenVersion,
  waitForEnabled,
  waitForInputValue,
  waitForShownInputValue,
} from "./console-agents-browser-helpers.ts";

import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { responseTo } from "./console-action-helpers.ts";
import { fulfillPatchedJson } from "./console-patched-response.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import { refocus, refocusHeld, taggedView, tagView, viewTag } from "./console-refocus-helpers.ts";
import {
  withholdPermissionSummary,
  agentStopRequests,
  replyWithDifferentAgentId,
  configurationPatchRequests,
  repositoryFixtureOptions,
  repositoryPolicyDriver,
} from "./console-agents-test-support.ts";
import {
  AGENT_DEPLOY_NOT_INCLUDED,
  AGENT_SOURCES_DENIED,
  AGENT_UPDATE_DENIED,
  CONFIGURATION_EDITS_PENDING,
  GENERIC_DENIAL,
  RELOAD_DRAFT_BEFORE_SAVING,
  STOP_CONFIRMATION,
  STOP_REPEAT_CONFIRMATION,
  STOP_REQUESTED,
  STOP_RUNNING_VERSION,
  STOP_STATUS_REFRESH_FAILED,
  STOPPED_NO_VERSION,
  WORKSPACE_FILES_UNAVAILABLE,
  notIncluded,
  stopRefused,
  stopStatusRefreshFailed,
  READ_ONLY_DRAFT_NOTICE,
} from "../helpers/refusal-text.mjs";
import {
  AGENT_CREATE_DENIED,
  CONFIGURATION_UPDATE_DENIED,
  PLUGINS_READ_ONLY,
} from "../helpers/refusal-access.ts";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

function wireBody<T extends TSchema>(fixture: ConsoleFixture, schema: T, value: unknown) {
  const schemas = Object.fromEntries(
    Object.entries(fixture.app.getSchemas()).map(([id, entry]): [string, TSchema] => {
      assert.ok(IsSchema(entry));
      return [id, entry];
    }),
  );
  assert.ok(Check(schemas, schema, value), "Expected the controller response schema");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(isObject(value));
  return value;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

declare global {
  interface Window {
    reloadedText?: (string | null)[];
    __createStates?: ("disabled" | "enabled")[];
  }
}

test("Agent credentials replace a saved Credential Source and retain a known binding without discovery read", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Harness Source picker", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Original model credential",
    "synthetic-first",
  );
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model credential",
    "synthetic-replacement",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Harness Picker Agent",
    nativeValues("harness-picker"),
    {
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
      executionMode: "dedicated",
    },
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(replacement.id);
  // The save checks the replacement Source itself, rather than treating its readable listing
  // as permission to bind it. A refusal leaves the persisted Agent and staged choice intact.
  const operateDenial = restrict(fixture.policy, "operate", "credential_source", {
    namespaceId: namespace.id,
    resourceId: replacement.id,
  });
  const refused = responseTo(page, "PATCH", fixture.origin + path);
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await save.click();
  assert.equal((await refused).status(), 403);
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: first.id,
  });
  assert.equal(await picker.inputValue(), replacement.id);
  liftRestriction(fixture.policy, operateDenial);
  const saved = responseTo(page, "PATCH", fixture.origin + path);
  await save.click();
  assert.equal((await saved).status(), 200);
  const current = wireBody(fixture, AgentResponse, (await fixture.request("GET", path)).body).data;
  assert.deepEqual(current.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.deepEqual(current.credentialSources, [{ sourceId: replacement.id }]);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // Source read controls discovery, while an admitted known ID with exact operate remains saveable.
  const denial = restrict(fixture.policy, "read", "credential_source", {
    namespaceId: namespace.id,
  });
  await page.reload();
  await waitForInputValue(picker, replacement.id);
  assert.equal(
    await picker.locator(`option[value="${replacement.id}"]`).textContent(),
    `Current Credential Source · ${replacement.id}`,
  );
  assert.equal(await picker.locator(`option[value="${first.id}"]`).count(), 0);
  const knownSave = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await knownSave).status(), 200);
  liftRestriction(fixture.policy, denial);
});

test("an update-only Agent editor replaces a direct model Source without Create or Installation APIs", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Update-only model editor", { ready: true });
  const current = await fixture.createStaticSource(
    namespace.id,
    "Current model key",
    "synthetic-current",
  );
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model key",
    "synthetic-replacement",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Update-only Agent",
    nativeValues("update-only", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: current.id },
      credentialSources: [{ sourceId: current.id }],
    },
  );
  const editor = await fixture.createNamespaceMember("update-only-model-editor", namespace.id, [
    ...AGENT_READ,
    ["create", "credential_source"],
    ["read", "credential_source"],
  ]);
  grantRole(fixture.policy, editor.principal.id, {
    id: `agent-update-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { agent: ["update"] },
    resource: { kind: "agent", id: agent.id },
  });
  for (const source of [current, replacement]) {
    grantRole(fixture.policy, editor.principal.id, {
      id: `source-operate-${randomUUID()}`,
      namespaceId: namespace.id,
      permissions: { credential_source: ["operate"] },
      resource: { kind: "credential_source", id: source.id },
    });
  }
  const session = await fixture.signIn(editor.credentials);
  const capabilityPath = `/namespaces/${namespace.id}/agent-capabilities`;
  assert.equal((await fixture.request("GET", capabilityPath, { session })).status, 403);

  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const permissions = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    editor.credentials,
  );
  const advice = object(object(await (await permissions).json()).data);
  assert.equal(advice.update, true);
  assert.equal(object(advice.modelDelivery).dedicatedModelDelivery, "direct");
  const picker = page.getByLabel("Model credential", { exact: true });
  // Permissions can arrive before the editor mounts. Refocus needs a visible view to hold.
  await waitForShownInputValue(picker, current.id);
  // Returning to the tab revalidates the permission summary, including the placement hint.
  const reread = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await refocusHeld(t, page);
  const refreshed = object(object(await (await reread).json()).data);
  assert.equal(object(refreshed.modelDelivery).dedicatedModelDelivery, "direct");
  assert.equal(await picker.isEnabled(), true);
  // An update-only caller loses the delivery hint on revocation. Restoring it must
  // preserve both an explicit clear and an incompatible key cleared by switching to PAT.
  const method = page.getByLabel("Authentication source", { exact: true });
  const submit = page.getByRole("button", { name: "Save authentication source", exact: true });
  const refresh = async (allowed: boolean) => {
    const reply = responseTo(page, "GET", fixture.origin + path + "/permissions");
    await refocusHeld(t, page);
    const response = await reply;
    assert.equal(response.status(), 200);
    const { data } = wireBody(fixture, AgentCallerPermissionsResponse, await response.json());
    assert.equal(data.update, allowed);
    assert.equal(data.modelDelivery?.dedicatedModelDelivery, allowed ? "direct" : undefined);
    if (allowed) {
      await waitForEnabled(picker);
    } else {
      assert.equal(await picker.isDisabled(), true);
    }
    assert.equal(await picker.inputValue(), "");
  };
  for (const choice of ["api_key", "codex_pat"]) {
    await method.selectOption("api_key");
    await picker.locator(`option[value="${replacement.id}"]`).waitFor({ state: "attached" });
    await picker.selectOption(current.id);
    if (choice === "api_key") {
      await picker.selectOption("");
    } else {
      await method.selectOption(choice);
    }
    assert.equal(await picker.inputValue(), "");
    const restriction = restrict(fixture.policy, "update", "agent", {
      namespaceId: namespace.id,
      resourceId: agent.id,
    });
    await refresh(false);
    liftRestriction(fixture.policy, restriction);
    await refresh(true);
    assert.equal(await method.inputValue(), choice);
    await submit.click();
    await waitForIdleFetches(page);
    await settlePageRequests(page);
    assert.equal(await picker.evaluate((node) => node.matches(":invalid")), true);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  }
  await method.selectOption("api_key");
  await picker.selectOption(replacement.id);
  const save = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await save).status(), 200);
  assert.equal(pathRequests(requests, "PATCH", path).length, 1);
  const saved = (await fixture.request("GET", path)).data;
  assert.deepEqual(saved.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.deepEqual(saved.credentialSources, [{ sourceId: replacement.id }]);

  // A real later revocation must close credential custody as well as the Agent PATCH path.
  await page.getByLabel("Authentication source", { exact: true }).selectOption("api_key");
  await picker.selectOption("new");
  await page.getByLabel("Source name", { exact: true }).fill("Not admitted");
  await page.getByLabel("Credential value", { exact: true }).fill("synthetic-unsent-value");
  const create = page.getByRole("button", { name: "Create Source", exact: true });
  assert.equal(await create.isEnabled(), true);
  const denial = restrict(fixture.policy, "update", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const revoked = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await refocusHeld(t, page);
  assert.equal(object(object(await (await revoked).json()).data).update, false);
  assert.equal(await picker.isDisabled(), true);
  await create.waitFor({ state: "hidden" });
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );
  liftRestriction(fixture.policy, denial);
  assert.equal(pathRequests(requests, "GET", capabilityPath).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`).length,
    0,
  );
  assert.equal(
    requests.filter(({ path }) => path === "/installation" || path.startsWith("/installation/"))
      .length,
    0,
  );
});

for (const [staged, initial, changed, scenario] of [
  ["codex_pat", "direct", "interceptor", ""],
  ["device_login", "proxy", "direct", ""],
  ["device_login", "proxy", "direct", " after a denied poll"],
] as const) {
  const title = `losing ${staged} on a delivery change does not clear saved authentication`;
  test(title + scenario, async (t) => {
    const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Model delivery change", { ready: true });
    const key = await fixture.createStaticSource(namespace.id, "Current key", "synthetic-key");
    const binding = { method: "credential_source", sourceId: key.id } as const;
    const agent = await fixture.createAgent(
      namespace.id,
      "Model delivery Agent",
      nativeValues("delivery-change", { harnessId: "codex" }),
      {
        executionMode: "dedicated",
        harnessAuth: binding,
        credentialSources: [{ sourceId: key.id }],
      },
    );
    const { page } = await newPage(t, fixture);
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const permissions = fixture.origin + path + "/permissions";
    const requests = apiRequests(page, fixture.origin);
    await trackSettledFetches(page);
    if (scenario) {
      await page.clock.install();
    }
    // Vary the editor hint. Agent reads and saves still go to the controller.
    let delivery: typeof initial | typeof changed = initial;
    await page.route(permissions, async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const body = wireBody(fixture, AgentCallerPermissionsResponse, await response.json());
      assert.equal(body.data.update, true);
      const modelDelivery = {
        dedicatedModelDelivery: delivery,
        ...(delivery === "proxy" ? { deviceAuthorization: true } : {}),
      };
      await route.fulfill({ response, json: { ...body, data: { ...body.data, modelDelivery } } });
    });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
    const method = page.getByLabel("Authentication source", { exact: true });
    const save = page.getByRole("button", { name: "Save authentication source", exact: true });
    await waitForShownInputValue(method, "credential_source");
    await method.selectOption(staged);
    // Exercise the real login timer with a synthetic challenge and a refused check.
    const start = path + "/device-authorizations";
    const session = { id: `sec_${randomUUID()}`, namespaceId: namespace.id };
    const poll = `${start}/${session.id}/poll`;
    if (scenario) {
      const data = {
        status: "pending",
        session,
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "TEST-CODE",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        intervalSeconds: 5,
      };
      const json = wireBody(fixture, AgentDeviceAuthorizationResponse, {
        data,
        meta: { requestId: `req_${randomUUID()}` },
      });
      await page.route(fixture.origin + start, (route) => route.fulfill({ json }));
      await page.route(fixture.origin + poll, (route) =>
        route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
      );
      await page.getByRole("button", { name: "Sign in with OAuth" }).click();
      await page.getByText(data.userCode, { exact: true }).waitFor();
      await page.clock.fastForward(5_000);
      await page.getByRole("button", { name: "Retry login check" }).waitFor();
    }
    const unavailable = page.getByText(
      "Choose another authentication source or reload the saved binding.",
      { exact: true },
    );
    const writesBeforeRefresh = nonAuthWriteRequests(requests);
    assert.deepEqual(
      writesBeforeRefresh.map((write) => [write.method, write.path]),
      scenario
        ? [
            ["POST", start],
            ["POST", poll],
          ]
        : [],
    );
    for (const hint of [changed, changed, initial]) {
      delivery = hint;
      const reply = responseTo(page, "GET", permissions);
      await refocusHeld(t, page);
      const response = await reply;
      assert.equal(response.status(), 200);
      const { data } = wireBody(fixture, AgentCallerPermissionsResponse, await response.json());
      assert.equal(data.modelDelivery?.dedicatedModelDelivery, hint);
      const restored = hint === initial;
      await method.locator(`option[value="${staged}"]`).waitFor({
        state: restored ? "attached" : "detached",
      });
      if (restored && scenario) {
        await page.clock.fastForward(6_000);
        await settlePageRequests(page);
        assert.deepEqual(nonAuthWriteRequests(requests), writesBeforeRefresh);
      }
      await waitForEnabled(save);
      await save.click();
      await waitForIdleFetches(page);
      await settlePageRequests(page);
      assert.deepEqual(nonAuthWriteRequests(requests), writesBeforeRefresh);
      assert.equal(await method.inputValue(), "unavailable");
      await unavailable.waitFor();
      assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, binding);
    }

    if (scenario) {
      await method.selectOption(staged);
      assert.equal(await unavailable.count(), 0);
      await page.clock.fastForward(6_000);
      await settlePageRequests(page);
      await waitForIdleFetches(page);
      assert.deepEqual(nonAuthWriteRequests(requests), writesBeforeRefresh);
      assert.equal(await page.getByRole("button", { name: "Retry login check" }).isVisible(), true);
    }

    // Only an explicit None may remove the model binding.
    await method.selectOption("");
    assert.equal(await unavailable.count(), 0);
    const saving = responseTo(page, "PATCH", fixture.origin + path);
    await save.click();
    assert.equal((await saving).status(), 200);
    await waitForIdleFetches(page);
    await settlePageRequests(page);
    const writes = nonAuthWriteRequests(requests).slice(writesBeforeRefresh.length);
    assert.deepEqual(
      writes.map((write) => [write.method, write.path]),
      [["PATCH", path]],
    );
    const [write] = writes;
    assert.ok(write);
    assert.equal(object(write.body).harnessAuth, null);
    assert.deepEqual(object(write.body).credentialSources, []);
    const read = await fixture.request("GET", path);
    assert.equal(read.status, 200);
    const saved = wireBody(fixture, AgentResponse, read.body).data;
    assert.equal(saved.harnessAuth ?? null, null);
    assert.deepEqual(saved.credentialSources ?? [], []);
  });
}

test("A rebuilt OAuth login resumes pending checks but preserves a refused poll", async (t) => {
  let ahead = 0;
  const { fixture, namespace } = await createProxyModelFixture(t, "Login recovery", {
    now: () => new Date(Date.now() + ahead),
  });
  let approved = false;
  const issuer = controlDeviceIssuer(t, { approve: async () => approved });
  const agent = await fixture.createAgent(
    namespace.id,
    "Login recovery",
    nativeValues("login-recovery", { harnessId: "codex" }),
    { executionMode: "dedicated", harnessAuth: null },
  );
  const { page } = await newPage(t, fixture);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const start = path + "/device-authorizations";
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  await page.clock.install();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const method = page.getByLabel("Authentication source", { exact: true });
  const retry = page.getByRole("button", { name: "Retry login check", exact: true });
  const cancel = page.getByRole("button", { name: "Cancel login", exact: true });
  const code = page.getByText("CODE-12345", { exact: true });
  await method.selectOption("device_login");
  const starting = responseTo(page, "POST", fixture.origin + start);
  await page.getByRole("button", { name: "Sign in with OAuth" }).click();
  const started = await starting;
  assert.equal(started.status(), 200);
  const { data } = wireBody(fixture, AgentDeviceAuthorizationResponse, await started.json());
  assert.equal(data.status, "pending");
  const session = `${start}/${data.session.id}`;
  const poll = session + "/poll";
  await code.waitFor();

  const tick = async () => {
    ahead += 6_000;
    await page.clock.fastForward(6_000);
    await settlePageRequests(page);
    await waitForIdleFetches(page);
  };
  const scope = { namespaceId: namespace.id, resourceId: agent.id };
  const refresh = async (allowed: boolean) => {
    const reading = responseTo(page, "GET", fixture.origin + path + "/permissions");
    await refocusHeld(t, page);
    const response = await reading;
    assert.equal(response.status(), 200);
    const { data } = wireBody(fixture, AgentCallerPermissionsResponse, await response.json());
    assert.equal(data.update, allowed);
    assert.equal(data.deploy, allowed);
    assert.equal(data.modelDelivery?.dedicatedModelDelivery, allowed ? "proxy" : undefined);
    await waitForShownInputValue(method, "unavailable");
  };
  // This Installation stays on Proxy. Only the permission to see delivery changes.
  const rebuild = async () => {
    const update = restrict(fixture.policy, "update", "agent", scope);
    const deploy = restrict(fixture.policy, "deploy", "agent", scope);
    try {
      await refresh(false);
    } finally {
      liftRestriction(fixture.policy, deploy);
      liftRestriction(fixture.policy, update);
    }
    await refresh(true);
    await waitForEnabled(method);
    await method.selectOption("device_login");
    await code.waitFor();
    await tick();
  };

  const pending = responseTo(page, "POST", fixture.origin + poll);
  await rebuild();
  const checked = await pending;
  assert.equal(checked.status(), 200);
  const answer = wireBody(fixture, AgentDeviceAuthorizationResponse, await checked.json());
  assert.equal(answer.data.status, "pending");
  assert.deepEqual(answer.data.session, data.session);
  assert.deepEqual(issuer.operations, ["start", "poll"]);
  assert.equal(await retry.isVisible(), false);
  const denied = restrict(fixture.policy, "update", "agent", scope);
  const checking = responseTo(page, "POST", fixture.origin + poll);
  await tick();
  assert.equal((await checking).status(), 403);
  await retry.waitFor();
  const cancelling = responseTo(page, "DELETE", fixture.origin + session);
  await cancel.click();
  assert.equal((await cancelling).status(), 403);
  await retry.waitFor();
  await waitForEnabled(retry);
  liftRestriction(fixture.policy, denied);

  const stopped = nonAuthWriteRequests(requests);
  await rebuild();
  assert.deepEqual(nonAuthWriteRequests(requests), stopped);
  assert.equal(await retry.isVisible(), true);

  // Retry once. A refusal during Source creation consumes the pending login.
  approved = true;
  const restore = revokeAdministratorGrant(fixture, ["create", "credential_source"]);
  const finishing = responseTo(page, "POST", fixture.origin + poll);
  await retry.click();
  assert.equal((await finishing).status(), 403);
  await page
    .getByText(/Cancel this login and start a new login after access is restored/)
    .waitFor();
  restore();
  await rebuild();
  assert.equal(await retry.isVisible(), false);
  assert.equal(await cancel.isVisible(), true);
  assert.deepEqual(
    nonAuthWriteRequests(requests).map((write) => [write.method, write.path]),
    [
      ["POST", start],
      ["POST", poll],
      ["POST", poll],
      ["DELETE", session],
      ["POST", poll],
    ],
  );
  const count = await fixture.controller.transact(
    async (state) => (await state.credentialSources.listCredentialSources(namespace.id)).length,
  );
  assert.equal(count, 0);
  const cancelled = responseTo(page, "DELETE", fixture.origin + session);
  await cancel.click();
  assert.equal((await cancelled).status(), 204);
  await page.getByRole("button", { name: "Sign in with OAuth" }).waitFor();
});

test("canceling model credential creation clears the key before switching to a PAT", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Authentication method switch", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Original model credential",
    "synthetic-first",
  );
  const enrolled = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      name: "Saved Codex PAT",
      type: "static",
      secret: "synthetic-pat",
      config: { provider_preset: "codex-pat" },
    },
  });
  assert.equal(enrolled.status, 201);
  const pat = wireBody(fixture, CredentialSourceResponse, enrolled.body).data;
  const agent = await fixture.createAgent(
    namespace.id,
    "Method switch Agent",
    nativeValues("switch", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
    },
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const method = page.getByLabel("Authentication source", { exact: true });
  await method.selectOption("api_key");
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  const value = page.getByLabel("Credential value", { exact: true });
  await value.fill("synthetic-api-key-that-must-not-be-reused");
  const oldInput = await value.evaluateHandle((node) => node as HTMLInputElement);

  const modal = page.getByRole("dialog", { name: "Create Credential Source" });
  assert.equal(await modal.getByLabel("Preset or Connection Template").inputValue(), "plain");
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "detached" });
  // The pending key cannot carry over, and the saved PAT must still be selectable.
  await method.selectOption("codex_pat");
  assert.equal(await oldInput.evaluate((node) => node.value), "");
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption("new");
  assert.equal(
    await modal.getByLabel("Preset or Connection Template").inputValue(),
    "model:codex-pat",
  );
  assert.equal(await value.inputValue(), "");
  await modal.getByRole("button", { name: "Cancel" }).click();
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // A create receipt can arrive before this Source is listed. It only applies to its own method.
  await method.selectOption("api_key");
  await picker.selectOption("new");
  // Reopen before the browser delivers the previous dialog's queued close event.
  // The submit button must target the visible form even in that same turn.
  const submitsToOpenDialog = await picker.evaluate((select: HTMLSelectElement) => {
    document.querySelector<HTMLDialogElement>("dialog[open]")!.requestClose();
    select.value = "new";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]");
    return submit?.form?.closest("dialog")?.open;
  });
  assert.equal(submitsToOpenDialog, true);
  await modal.getByLabel("Source name").fill("New API key");
  await value.fill("synthetic-new-api-key");
  await modal.getByRole("button", { name: "Create Source", exact: true }).click();
  await modal.waitFor({ state: "detached" });
  assert.match(await picker.inputValue(), /^cs_/);
  await method.selectOption("codex_pat");
  assert.equal(await picker.locator("option:checked").getAttribute("value"), "");
  await picker.selectOption(pat.id);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saving = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await saving).status(), 200);
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: pat.id,
  });
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );

  // A saved PAT must not seed the new API key picker when delivery drops PAT support.
  await waitForShownInputValue(method, "credential_source");
  await method.selectOption("codex_pat");
  await picker.selectOption(pat.id);
  await picker.selectOption("new");
  await value.fill("synthetic-unsent-pat");
  const unsent = await value.evaluateHandle((node) => node as HTMLInputElement);
  const before = nonAuthWriteRequests(requests);
  const permissions = fixture.origin + path + "/permissions";
  await page.route(permissions, async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const body = wireBody(fixture, AgentCallerPermissionsResponse, await response.json());
    const modelDelivery = { dedicatedModelDelivery: "interceptor" };
    await route.fulfill({ response, json: { ...body, data: { ...body.data, modelDelivery } } });
  });
  await refocusHeld(t, page);
  await modal.waitFor({ state: "detached" });
  assert.equal(await unsent.evaluate((node) => node.value), "");
  await waitForShownInputValue(method, "unavailable");
  await method.selectOption("api_key");
  assert.equal(await picker.inputValue(), "");
  await picker.selectOption(first.id);
  assert.equal(await picker.inputValue(), first.id);
  await settlePageRequests(page);
  assert.deepEqual(nonAuthWriteRequests(requests), before);
  const replacing = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await replacing).status(), 200);
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: first.id,
  });
});

test("Automation deep link survives sign-in and session expiry", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation sign-in return", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const destination = detailUrl(fixture, namespace.id, agent.id, revision.id, "automations");
  const { page } = await newPage(t, fixture);
  const tab = page.getByRole("tab", { name: "Automations", selected: true, exact: true });
  await trackSettledFetches(page);

  await loginThroughForm(page, fixture, destination);
  await page.waitForURL(destination.href, { timeout: 5_000 });
  await tab.waitFor();

  // Expire the actual Console session. The next job-list read must prompt sign-in again.
  await expireSessionsWhenSettled(page, fixture);
  await page.getByRole("button", { name: "Refresh automations", exact: true }).click();
  await page.getByText("Your session has expired").waitFor();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(destination.href, { timeout: 5_000 });
  await tab.waitFor();
});

test("Automation schedule switch ignores inactive fields", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation schedule change", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/automations`;
  const endpoint = fixture.origin + path;
  // Supply the empty Gateway-backed list so the editor opens. The save still goes to OCC.
  await page.route(
    (url) => url.pathname === path && url.searchParams.has("offset"),
    (route) => route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "automations"),
  );
  await page.getByRole("button", { name: "New automation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New automation", exact: true });
  await dialog.getByLabel("Name", { exact: true }).fill("Shift handoff");
  await dialog.getByLabel("Prompt", { exact: true }).fill("Summarize the shift notes.");
  const interval = dialog.getByLabel("Repeat every", { exact: true });
  await interval.fill("-1");
  const schedule = dialog.getByLabel("Schedule", { exact: true });
  await schedule.selectOption("cron");
  await dialog.getByLabel("Cron expression", { exact: true }).fill("0 9 * * 1-5");
  await dialog.getByLabel("Time zone (optional)", { exact: true }).fill("America/New_York");
  await schedule.selectOption("every");
  assert.equal(await interval.inputValue(), "-1", "switching kinds keeps the entered interval");
  const create = dialog.getByRole("button", { name: "Create automation", exact: true });
  await create.click();
  assert.equal(await interval.evaluate((input) => input.matches(":invalid:focus")), true);
  await schedule.selectOption("cron");
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url() === endpoint && request.method() === "POST", {
      timeout: 5_000,
    }),
    create.click(),
  ]);
  assert.deepEqual(request.postDataJSON(), {
    name: "Shift handoff",
    prompt: "Summarize the shift notes.",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
  });
  assert.equal((await request.response())?.status(), 503, "no native Gateway is configured here");
});

async function automationBrowser(t: TestContext, timezoneId?: string) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation browser", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(
    t,
    fixture,
    timezoneId === undefined ? {} : { context: { timezoneId } },
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const endpoint = fixture.origin + path + "/automations";
  const listUrl = endpoint + "?offset=0&limit=20";
  async function open() {
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revision.id, "automations"),
    );
  }
  async function editor() {
    await page.getByRole("button", { name: "New automation", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New automation", exact: true });
    await dialog.getByLabel("Name", { exact: true }).fill("Shift handoff");
    await dialog.getByLabel("Prompt", { exact: true }).fill("Summarize the shift notes.");
    return {
      dialog,
      create: dialog.getByRole("button", { name: "Create automation", exact: true }),
    };
  }
  return { fixture, namespace, agent, revision, page, path, endpoint, listUrl, open, editor };
}

test("Automation editor rejects a local daylight-saving gap without shifting the time", async (t) => {
  const { page, listUrl, endpoint, open, editor } = await automationBrowser(t, "America/New_York");
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await open();
  const { dialog, create } = await editor();
  await dialog.getByLabel("Schedule", { exact: true }).selectOption("at");
  const date = dialog.getByLabel("Date and time", { exact: true });
  await date.fill("2027-03-14T02:30");
  await create.click();
  await dialog
    .getByText("That date and time does not exist in your time zone. Choose another time.")
    .waitFor({ timeout: 5_000 });
  assert.equal(await date.inputValue(), "2027-03-14T02:30");

  await date.fill("2027-03-14T03:30:15.125");
  const [saved] = await Promise.all([responseTo(page, "POST", endpoint), create.click()]);
  assert.deepEqual(saved.request().postDataJSON().schedule, {
    kind: "at",
    at: "2027-03-14T07:30:15.125Z",
  });
  assert.equal(saved.status(), 503, "the fixture does not run a Gateway");
});

test("Automation editor converts decimal intervals to exact safe whole milliseconds", async (t) => {
  const { page, listUrl, endpoint, open, editor } = await automationBrowser(t);
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await open();
  const { dialog, create } = await editor();
  const interval = dialog.getByLabel("Repeat every", { exact: true });
  const unit = dialog.getByLabel("Interval unit", { exact: true });
  const error = dialog.getByText("Enter a positive interval in whole milliseconds.", {
    exact: true,
  });
  for (const [value, label] of [
    ["1.0001", "Seconds"],
    ["9007199254740992", "Milliseconds"],
  ] as const) {
    await unit.selectOption({ label });
    await interval.fill(value);
    await create.click();
    await error.waitFor({ timeout: 5_000 });
  }

  await unit.selectOption({ label: "Seconds" });
  await interval.fill("1.001");
  const [saved] = await Promise.all([responseTo(page, "POST", endpoint), create.click()]);
  assert.deepEqual(saved.request().postDataJSON().schedule, { kind: "every", everyMs: 1001 });
  assert.equal(saved.status(), 503, "the fixture does not run a Gateway");
});

test("Automation edit preserves an unchanged name and releases navigation before the list refresh", async (t) => {
  const { page, listUrl, endpoint, open } = await automationBrowser(t);
  const job = {
    id: "handoff-job",
    name: "  Shift handoff  ",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * 1-5" },
    payload: { kind: "agentTurn", message: "Summarize the shift notes." },
    configRevision: "before-edit",
  };
  const nativeJob = {
    ...job,
    id: "native-job",
    name: "Native reminder",
    payload: { kind: "systemEvent", text: "Check the shift notes." },
  };
  const edited = {
    ...job,
    payload: { kind: "agentTurn", message: "Summarize notes and list open follow-ups." },
    configRevision: "after-edit",
  };
  const jobUrl = endpoint + "/" + job.id;
  // The browser executes the actual Console and its edit flow. These replies stand in for the
  // Gateway’s records; the assertions below check what the editor sends and when it lets us leave.
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [job, nativeJob], nextOffset: null } } }),
  );
  await page.route(jobUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { data: job } }) : route.fallback(),
  );
  await open();
  const nativeRow = page.locator(".automation-row").filter({ hasText: "Native reminder" });
  await nativeRow.getByText("The Console can only edit jobs that run a prompt.").waitFor();
  assert.equal(await nativeRow.getByRole("button", { name: /^Edit/ }).count(), 0);
  await nativeRow.getByRole("button", { name: "Pause Native reminder", exact: true }).waitFor();
  await nativeRow.getByText("0 9 * * 1-5 (Gateway time zone)", { exact: false }).waitFor();

  await page.getByRole("button", { name: "New automation", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New automation", exact: true });
  await create.getByText(/does not send a run notification/).waitFor();
  const unit = create.getByLabel("Interval unit", { exact: true });
  assert.equal(await unit.inputValue(), "60000");
  assert.deepEqual(await unit.getByRole("option").allTextContents(), [
    "Hours",
    "Minutes",
    "Seconds",
    "Milliseconds",
  ]);
  await create.getByLabel("Schedule", { exact: true }).selectOption("at");
  await create.getByText("Choose a future date and time in your browser’s time zone.").waitFor();
  await create.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByRole("button", { name: "Edit Shift handoff", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit automation", exact: true });
  await edit.getByText("Leave blank to use the Gateway’s time zone.").waitFor();
  assert.equal(await edit.getByLabel("Name", { exact: true }).inputValue(), job.name);
  await edit.getByLabel("Prompt", { exact: true }).fill(edited.payload.message);
  const saving = await holdRequests(t, page, jobUrl, {
    method: "PATCH",
    once: true,
    fulfill: { json: { data: edited } },
  });
  const reloading = await holdRequests(t, page, listUrl, {
    once: true,
    fulfill: { json: { data: { jobs: [edited, nativeJob], nextOffset: null } } },
  });
  const patch = page.waitForRequest(
    (request) => request.method() === "PATCH" && request.url() === jobUrl,
  );
  await edit.getByRole("button", { name: "Save changes", exact: true }).click();
  await saving.requested;
  await edit.getByText("Saving…", { exact: true }).waitFor();
  assert.deepEqual((await patch).postDataJSON(), {
    prompt: edited.payload.message,
    expectedConfigRevision: job.configRevision,
  });
  saving.release();
  await reloading.requested;
  await page.getByText("Automation updated.", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Deployment", exact: true }).click({ timeout: 5_000 });
  await page.waitForURL((url) => url.searchParams.get("tab") === "deployment");
  const refreshed = responseTo(page, "GET", listUrl);
  reloading.release();
  assert.equal((await refreshed).status(), 200);
  await page.getByRole("tab", { name: "Deployment", selected: true, exact: true }).waitFor();
});

test("Mounted Automations retires stale reads and preserves a pending save across runtime changes", async (t) => {
  const { fixture, namespace, agent, revision, page, path, endpoint, listUrl, open, editor } =
    await automationBrowser(t);
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  const jobs = (name: string) => ({
    json: { data: { jobs: [{ id: "job-1", name, enabled: true }], nextOffset: null } },
  });
  let list = jobs("Old shift job");
  await page.route(listUrl, (route) => route.fulfill(list));
  await open();
  const panel = page.getByRole("region", { name: "Agent automations", exact: true });
  const original = await panel.elementHandle();
  assert.ok(original);
  const refresh = panel.getByRole("button", { name: "Refresh automations", exact: true });
  const newJob = panel.getByRole("button", { name: "New automation", exact: true });
  const stopped = panel.getByText("Start the Agent to manage its automations.", { exact: true });
  await panel.getByText("Old shift job", { exact: true }).waitFor();

  // Hold an answer from the old runtime across another actor's stop request.
  const late = await holdRequests(t, page, listUrl, { once: true, fulfill: list });
  await refresh.click();
  await late.requested;
  assert.equal((await fixture.request("POST", path + "/stop")).status, 202);
  await refocusHeld(t, page);
  await stopped.waitFor({ timeout: 5_000 });
  for (const button of [newJob, refresh]) {
    assert.equal(await button.getAttribute("aria-disabled"), "true");
  }
  late.release();
  await waitForIdleFetches(page);
  assert.equal(await panel.getByText("Old shift job", { exact: true }).count(), 0);

  list = jobs("Current shift job");
  const controller: unknown = fixture.controller;
  assert.ok(controller instanceof OpenClawController);
  assert.ok(
    await controller.transact((unit) =>
      unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, revision.id),
    ),
  );
  const restarted = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await refocusHeld(t, page);
  await panel.getByText("Current shift job", { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await original.evaluate((element) => element.isConnected), true);
  await waitForEnabled(newJob);

  // Refocus starts a revision-list read for an unknown serving version. Open the editor from
  // the still-mounted list, then let the runtime update settle before the write response.
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, restarted.revision.id);
  let admissionRead = true;
  const newer = await holdRequests(
    t,
    page,
    (url) => {
      if (url.pathname !== path + "/revisions") {
        return false;
      }
      if (admissionRead) {
        admissionRead = false;
        return false;
      }
      return true;
    },
    { once: true },
  );
  await refocusHeld(t, page);
  await newer.requested;
  const { dialog, create } = await editor();
  const saving = await holdRequests(t, page, endpoint, {
    method: "POST",
    once: true,
    afterServer: true,
  });
  await create.click();
  assert.equal((await saving.requested)?.status(), 503);
  list = jobs("Replacement shift job");
  newer.release();
  await panel.getByText("Replacement shift job", { exact: true }).waitFor({ timeout: 5_000 });
  await dialog.getByText("Saving…", { exact: true }).waitFor();
  saving.release();
  await dialog.getByText("Could not save automation", { exact: true }).waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", path + "/automations").length, 1);
});

test("session expiry clears an unsent model credential value without creating a Source", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Source session expiry", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Saved credential",
    "synthetic-saved",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Expiring Source Agent",
    nativeValues("expiry", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
    },
  );
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/credential-sources`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Authentication source", { exact: true }).selectOption("api_key");
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  const field = page.getByLabel("Credential value", { exact: true });
  await field.fill("synthetic-unsent-value");
  const input = await field.evaluateHandle((node) => node as HTMLInputElement);
  await expireSessionsWhenSettled(page, fixture);
  await refocus(page);
  await page.getByText("Your session has expired").waitFor();
  assert.equal(await input.evaluate((node) => node.value), "");
  assert.equal(pathRequests(requests, "POST", path).length, 0);
});

test("the Agent Network proxy editor sends a Source reference and refuses URL credentials", async (t) => {
  const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Network proxy editor");
  const agent = await fixture.createAgent(
    namespace.id,
    "Proxy editor Agent",
    nativeValues("proxy-editor"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const input = page.getByLabel("Network proxy URL");
  await input.waitFor();
  const help = await accessibleDescription(input);
  assert.ok(help.includes("Gateway channel traffic"));

  // A narrow window and enlarged text must leave the full format example readable.
  const viewport = page.viewportSize();
  assert.ok(viewport);
  await page.setViewportSize({ width: 360, height: 844 });
  const example = await page
    .getByText(/^For Basic authentication, select a Credential Source/)
    .evaluate((hint) => {
      const fontSize = hint.style.fontSize;
      hint.style.fontSize = "24px";
      const selection = hint.ownerDocument.getSelection();
      selection?.selectAllChildren(hint);
      const root = hint.ownerDocument.documentElement;
      const result = {
        selected: selection?.toString(),
        hintWidth: hint.clientWidth,
        textWidth: hint.scrollWidth,
        pageWidth: root.scrollWidth,
        viewportWidth: root.clientWidth,
      };
      selection?.removeAllRanges();
      hint.style.fontSize = fontSize;
      return result;
    });
  await page.setViewportSize(viewport);
  assert.ok(example.selected?.includes("Basic <base64(username:password)>"));
  assert.ok(
    example.hintWidth > 0 && example.textWidth <= example.hintWidth,
    JSON.stringify(example),
  );
  assert.ok(example.pageWidth <= example.viewportWidth, JSON.stringify(example));

  const password = randomUUID();
  const unsafe = syntheticCredentialUrl({
    protocol: "https",
    username: "proxy-user",
    password,
    host: "proxy.example",
  });

  // A URL can contain a password before server validation runs. The browser must refuse it locally.
  await input.fill(unsafe);
  await page.getByRole("button", { name: "Save Network proxy for next deployment" }).press("Enter");
  const message = "Use an HTTP or HTTPS proxy endpoint without credentials.";
  const error = page.getByRole("status").filter({ hasText: message });
  await error.waitFor();
  assert.equal(await hasFocus(input), true);
  assert.equal(
    requests.some(
      ({ method, path }) =>
        method === "PATCH" && path === `/namespaces/${namespace.id}/agents/${agent.id}`,
    ),
    false,
  );
  assert.equal(await accessibleDescription(input), `${message} ${help}`);
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  const nativeError = () =>
    input.evaluate((field: HTMLInputElement) => [
      field.validity.customError,
      field.validationMessage,
    ]);
  assert.deepEqual(await nativeError(), [true, message]);

  await input.fill("https://proxy.example:8443");
  await error.waitFor({ state: "hidden" });
  assert.equal(await accessibleDescription(input), help);
  assert.equal(await input.getAttribute("aria-invalid"), null);
  assert.deepEqual(await nativeError(), [false, ""]);

  const picker = page.getByLabel("Proxy credential", { exact: true });
  const sourcesPath = `/namespaces/${namespace.id}/credential-sources`;
  // Opening the draft and editing the endpoint do not discover unrelated credentials.
  assert.ok(!requests.some(({ method, path }) => method === "GET" && path === sourcesPath));
  // A member can create and operate on a known Source without discovering any Sources.
  const denial = restrict(fixture.policy, "read", "credential_source", {
    namespaceId: namespace.id,
  });
  const listing = responseTo(page, "GET", fixture.origin + sourcesPath);
  await picker.focus();
  const listed = await listing;
  assert.equal(listed.status(), 200);
  assert.deepEqual((await listed.json()).data, []);
  await page.getByRole("button", { name: "Refresh proxy credential list", exact: true }).waitFor();
  await picker.selectOption("new");
  await page.getByLabel("Source name").fill("Proxy Basic authentication");
  const credential = `Basic ${Buffer.from(`proxy-user:${password}`).toString("base64")}`;
  await page.getByLabel("Credential value").fill(credential);
  // The pending response will select the created Source. Keep the editor locked until then.
  const enrollment = await holdRequests(t, page, fixture.origin + sourcesPath, {
    method: "POST",
    afterServer: true,
    once: true,
  });
  await page.getByRole("button", { name: "Create Source", exact: true }).click();
  await enrollment.requested;
  assert.equal(await picker.isDisabled(), true);
  enrollment.release();
  await page.getByText(/^Credential Source created:/).waitFor();
  assert.doesNotMatch(
    await page.locator("#agent-network-proxy-credential-status").innerText(),
    /Listing confirms read access/,
  );
  liftRestriction(fixture.policy, denial);
  assert.equal(await picker.isEnabled(), true);
  const sourceId = await picker.inputValue();
  assert.match(sourceId, /^cs_/);
  assert.equal(await page.locator("#credential-source-value").count(), 0);

  // Inspect the request the Console sends. The enforcing Kubernetes lane covers proxy admission.
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saving = page.waitForRequest(
    (request) => request.method() === "PATCH" && request.url().endsWith(agentPath),
  );
  await page.getByRole("button", { name: "Save Network proxy for next deployment" }).click();
  assert.deepEqual((await saving).postDataJSON(), {
    networkProxy: { url: "https://proxy.example:8443", credentialSourceId: sourceId },
  });
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 0);
});

// Proxy placement still needs an explicit exact Source grant to the Agent principal. The
// TokenService and IAM routes use the selected production Drivers; Kubernetes and the Gateway
// client are fixtures, so these cases do not establish a running proxy or a model turn.
async function proxyHarnessFixture(t: TestContext, name: string) {
  const { fixture, namespace } = await createProxyModelFixture(t, name);
  async function enroll(name: string) {
    const result = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
      body: {
        name,
        type: "static",
        secret: "synthetic-model-value",
        config: { provider_preset: "openai" },
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return wireBody(fixture, CredentialSourceResponse, result.body).data;
  }
  async function createAgent(name: string, source: Awaited<ReturnType<typeof enroll>>) {
    return fixture.createAgent(namespace.id, name, nativeValues(name), {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    });
  }
  return { fixture, namespace, enroll, createAgent };
}

const HARNESS_GRANT_REFUSED =
  "Authentication source saved, but the request to grant this Agent access to the selected credential source was refused. Granting it needs Installation administration access: ask an Installation administrator to open this Agent's Credentials and select Save authentication source. Select Retry credential access once you have that access.";
const HARNESS_GRANT_MISSING =
  "This Agent has no access to its authentication credential source, so deploying it would be refused. Select Save authentication source to grant it.";
const HARNESS_SAVED_FOR_MEMBER =
  "Authentication source saved. Deployment checks exact Credential Source operate permission and the Agent's access.";

test("Proxy authentication retains the saved Source after a grant refusal and retries only the exact access grant", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy grant retry",
  );
  const first = await enroll("Original proxy credential");
  const replacement = await enroll("Replacement proxy credential");
  const agent = await createAgent("Proxy grant Agent", first);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const iamPath = `/namespaces/${namespace.id}/iam/access-bindings`;
  await page.route(fixture.origin + iamPath, (route) =>
    route.request().method() === "POST"
      ? route.fulfill(
          apiErrorResponse(403, "FORBIDDEN", "masked IAM denial", {
            requestId: "req_00000000-0000-4000-8000-000000000633",
          }),
        )
      : route.continue(),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saved = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await saved).status(), 200);
  const warning = page.getByRole("alert").filter({
    hasText: `${HARNESS_GRANT_REFUSED} Request ID: req_00000000-0000-4000-8000-000000000633`,
  });
  await warning.waitFor();
  assert.deepEqual(await statusTone(warning), {
    className: "status",
    tone: "warning",
    role: "alert",
  });
  assert.equal(await hasFocus(warning), true);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const keptWarning = page.getByRole("alert").filter({ hasText: HARNESS_GRANT_REFUSED });
  await keptWarning.waitFor();
  assert.deepEqual(await statusTone(keptWarning), {
    className: "status",
    tone: "warning",
    role: "alert",
  });
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });
  assert.deepEqual(
    accessBindingPostRequests(requests, namespace.id).map(({ body }) => {
      const { subjectId, resourceKind, resourceId } = object(body);
      return [subjectId, resourceKind, resourceId];
    }),
    [[agent.servicePrincipalId, "credential_source", replacement.id]],
  );
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);

  // Refresh rebuilds the saved form without a delivery hint. An explicit retry must keep
  // the receipt and leave IAM alone until the Console can confirm delivery.
  const [originalGrant] = accessBindingPostRequests(requests, namespace.id);
  requests.length = 0;
  const permissions = fixture.origin + path + "/permissions";
  const retry = page.getByRole("button", { name: "Retry credential access", exact: true });
  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await tagView(page);
  const unavailable = responseTo(page, "GET", permissions);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  assert.equal((await unavailable).status(), 503);
  await taggedView(page).waitFor({ state: "detached" });
  await keptWarning.waitFor();
  await retry.click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Model credential delivery could not be confirmed." })
    .waitFor();
  await waitForEnabled(retry);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  // Refocus restores proxy delivery in place. Only the next explicit retry may grant access.
  await page.unroute(permissions);
  await tagView(page);
  const restored = responseTo(page, "GET", permissions);
  await refocusHeld(t, page);
  const answer = await restored;
  assert.equal(answer.status(), 200);
  const { data } = wireBody(fixture, AgentCallerPermissionsResponse, await answer.json());
  assert.equal(data.modelDelivery?.dedicatedModelDelivery, "proxy");
  assert.equal(await viewTag(page), "kept");
  await waitForEnabled(retry);
  await settlePageRequests(page);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  const [checked, iamRead, retryRefusal] = await Promise.all([
    responseTo(page, "GET", fixture.origin + path),
    page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname.startsWith(`/namespaces/${namespace.id}/iam/`),
    ),
    responseTo(page, "POST", fixture.origin + iamPath),
    retry.click(),
  ]);
  assert.equal(checked.status(), 200);
  const current = wireBody(fixture, AgentResponse, await checked.json()).data;
  assert.equal(current.servicePrincipalId, agent.servicePrincipalId);
  assert.deepEqual(current.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.equal(iamRead.status(), 200);
  assert.equal(retryRefusal.status(), 403);
  await keptWarning.waitFor();
  await waitForEnabled(retry);
  await settlePageRequests(page);
  assert.deepEqual(nonAuthWriteRequests(requests), [originalGrant]);
  assert.equal(pathRequests(requests, "PATCH", path).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // A denied retry read must retain the truthful save receipt but discard protected Agent metadata.
  const restriction = restrict(fixture.policy, "read", "agent", { resourceId: agent.id });
  requests.length = 0;
  const refused = responseTo(page, "GET", fixture.origin + path);
  await page.getByRole("button", { name: "Retry credential access", exact: true }).click();
  assert.equal((await refused).status(), 403);
  await page
    .getByText(
      "Authentication source saved. Could not read the Agent before retrying credential access. No access grant was sent.",
      { exact: true },
    )
    .waitFor();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  assert.equal((await page.content()).includes(replacement.name), false);
  liftRestriction(fixture.policy, restriction);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.unroute(fixture.origin + iamPath);
  requests.length = 0;
  // Freshly opening the saved Source offers the grant step without reenrolling it.
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Authentication source saved." }).waitFor();
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );
  assert.deepEqual(
    accessBindingPostRequests(requests, namespace.id).map(({ body }) => object(body).resourceId),
    [replacement.id],
  );
});

test("a Proxy member saves a Source without probing IAM; an administrator can grant exact Agent access", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy member grant",
  );
  const first = await enroll("Original member credential");
  const replacement = await enroll("Member credential");
  const agent = await createAgent("Member Harness Agent", first);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, [
    ...MEMBER_WRITE.filter(([, kind]) => kind !== "credential_source"),
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    writer.credentials,
  );
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await page.getByText(HARNESS_SAVED_FOR_MEMBER, { exact: true }).waitFor();
  assert.deepEqual(
    requests.filter(({ path }) => path.includes("/iam/")),
    [],
  );
  assert.equal(await page.getByRole("button", { name: "Retry credential access" }).count(), 0);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });

  const { page: admin } = await newPage(t, fixture);
  const adminRequests = apiRequests(admin, fixture.origin);
  await login(admin, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await admin.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  await admin.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await admin.getByRole("status").filter({ hasText: "Authentication source saved." }).waitFor();
  assert.deepEqual(
    accessBindingPostRequests(adminRequests, namespace.id).map(({ body }) => {
      const { subjectId, resourceKind, resourceId } = object(body);
      return [subjectId, resourceKind, resourceId];
    }),
    [[agent.servicePrincipalId, "credential_source", replacement.id]],
  );
});

test("the Proxy missing-grant warning follows the saved Source across tab and selection changes", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy parked grant",
  );
  const saved = await enroll("Saved proxy credential");
  const other = await enroll("Other proxy credential");
  const agent = await createAgent("Parked Grant Agent", saved);
  const account = await fixture.createNamespaceMember(
    "parked-source-administrator",
    namespace.id,
    AGENT_READ,
  );
  const revoke = grantInstallationAdministration(fixture, account.principal);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const held = await holdRequests(t, page, `**/namespaces/${namespace.id}/iam/**`);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    account.credentials,
  );
  await held.requested;
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  held.release();
  await page.getByText("Confirm authentication access in Credentials before deploying.").waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(other.id);
  await expectNoText(page, HARNESS_GRANT_MISSING, () => picker.inputValue());
  await picker.selectOption(saved.id);
  await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await waitForEnabled(save);

  // After administration and Agent update are revoked, this reader cannot refresh IAM.
  // The rebuilt card must report current authority rather than carry an unverified grant claim.
  await waitForIdleFetches(page);
  revoke();
  // Access was visible under the prior permission answer. The real IAM route refuses this read
  // after revocation, and the Console must discard the unverified missing-grant claim.
  const rolesRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/iam/roles`,
  );
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  assert.equal((await rolesRead).status(), 403);
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const updateDenied =
    "Your access does not include saving these settings. Ask an Installation administrator for Agent update on this Agent.";
  await page.getByText(updateDenied, { exact: true }).waitFor();
  assert.equal(await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).count(), 0);
  assert.equal(await save.isDisabled(), true);
});

test("a refused Proxy grant read does not falsely hold Deploy", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Unread proxy grant",
  );
  const source = await enroll("Ungranted proxy credential");
  const agent = await createAgent("Unread Grant Agent", source);
  const { page } = await newPage(t, fixture);
  const roles = `${fixture.origin}/namespaces/${namespace.id}/iam/roles`;
  await page.route(roles, (route) =>
    route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied.")),
  );
  const refused = responseTo(page, "GET", roles);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  assert.equal((await refused).status(), 403);
  await settlePageRequests(page);
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version" }));
  assert.equal(await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).count(), 0);
});

const configurationFocusApp = fileConsoleApp();

test("Returning from Plugins preserves the reading position of a Configuration selection", async (t) => {
  const fixture = await configurationFocusApp(t);
  const namespace = await fixture.createNamespace("Reading position", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Reading position Agent",
    nativeValues("base"),
  );
  const { page } = await newPage(t, fixture);
  await page.setViewportSize({ width: 540, height: 900 });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const marker = "here";
  const trailingLines = Array<string>(24).fill("trailing line");
  const draft = JSON.stringify(
    { notes: ["Plan details ".repeat(72), marker, ...trailingLines] },
    null,
    2,
  );
  await editor.fill(draft);
  await page.keyboard.press("Control+End");
  // Move past the closing object, the closing array, and its trailing entries.
  for (let i = 0; i < trailingLines.length + 2; i++) {
    await page.keyboard.press("ArrowUp");
  }
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < marker.length; i++) {
    await page.keyboard.press("Shift+ArrowLeft");
  }

  const position = () =>
    editor.evaluate((node) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Configuration JSON must be a textarea");
      }
      return {
        selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
        scroll: node.scrollTop,
        maxScroll: node.scrollHeight - node.clientHeight,
      };
    });
  const before = await position();
  const start = draft.lastIndexOf(marker);
  assert.deepEqual(before.selection, [start, start + marker.length, "backward"]);
  assert.ok(before.scroll > 0 && before.scroll < before.maxScroll);

  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  for (const widen of [false, true]) {
    await page.getByRole("tab", { name: "Plugins", exact: true }).click();
    await editor.waitFor({ state: "hidden" });
    if (widen) {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await configuration.click();
    await editor.waitFor();
    assert.ok(await hasFocus(configuration));
    const returned = await position();
    if (widen) {
      // The shorter wrapped entry now puts the selection on the first screen.
      assert.ok(returned.maxScroll < before.maxScroll);
      assert.deepEqual(returned.selection, before.selection);
      assert.equal(returned.scroll, 0);
    } else {
      assert.deepEqual(returned, before);
    }
    for (let i = 0; i < 20 && !(await hasFocus(editor)); i++) {
      await page.keyboard.press("Tab");
    }
    await nextFrames(page);
    assert.ok(await hasFocus(editor));
    assert.deepEqual(await position(), returned);
  }
  await page.keyboard.type("X");
  assert.equal(
    await editor.inputValue(),
    draft.slice(0, start) + "X" + draft.slice(start + marker.length),
  );

  // Select at the end, then wheel away without changing the selection.
  const edited = await editor.inputValue();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Shift+ArrowLeft");
  await editor.hover();
  assert.ok((await position()).scroll > 0);
  await page.mouse.wheel(0, -2000);
  await page.waitForFunction(
    () => document.querySelector<HTMLTextAreaElement>("#configuration-json")?.scrollTop === 0,
  );
  await page.keyboard.press("Shift+Tab");
  await configuration.hover();
  await page.mouse.wheel(0, -20000);
  await page.waitForFunction(() => window.scrollY === 0);
  await nextFrames(page);
  assert.ok(!(await hasFocus(editor)));
  assert.equal((await position()).scroll, 0);
  assert.ok(await editor.evaluate((node) => node.getBoundingClientRect().top >= innerHeight));

  await page.keyboard.press("Tab");
  await nextFrames(page);
  assert.ok(await hasFocus(editor));
  assert.equal(await editor.inputValue(), edited);
  assert.deepEqual((await position()).selection, [edited.length - 1, edited.length, "backward"]);
  assert.ok(
    await inViewport(editor),
    "Tab should reveal the focused Configuration JSON editor before typing",
  );
  await page.keyboard.type("Y");
  assert.equal(await editor.inputValue(), edited.slice(0, -1) + "Y");
});

test("Returning from v1 resumes typing at the active end of an unsaved Configuration selection", async (t) => {
  const fixture = await configurationFocusApp(t);
  const namespace = await fixture.createNamespace("Draft caret", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Draft caret Agent", nativeValues("v1"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const notes = JSON.stringify(Array<string>(60).fill("note"), null, 2);
  const draft = `{ "notes": ${notes},\n"note": "first draft here" }`;
  const start = draft.indexOf("draft");
  await editor.fill(draft);
  // Moving the selection after the last edit changes where typing should resume.
  await editor.evaluate((node, offset) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    node.setSelectionRange(offset, offset + "draft".length, "backward");
  }, start);

  const chooser = versionChooser(page);
  await chooser.selectOption(revision.id);
  await editor.waitFor({ state: "detached" });
  await waitForChosenVersion(page, 1);
  await chooser.selectOption("draft");
  await editor.waitFor();
  await nextFrames(page);
  assert.ok(await hasFocus(page.getByRole("heading", { level: 1 })));
  for (let i = 0; i < 20 && !(await hasFocus(editor)); i++) {
    await page.keyboard.press("Tab");
  }
  assert.ok(await hasFocus(editor));
  assert.equal(await editor.inputValue(), draft);
  const range = await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    return [node.selectionStart, node.selectionEnd];
  });
  assert.deepEqual(range, [start, start]);
  await page.keyboard.type("X");
  assert.equal(await editor.inputValue(), draft.replace("draft", "Xdraft"));

  // Refocusing the rebuilt editor must respect a new, deliberate selection.
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.ok(await hasFocus(editor));
  await page.keyboard.type("Y");
  assert.equal(await editor.inputValue(), draft.replace("draft", "Ydraft"));

  // The direct action must reveal the caret before typing scrolls it into view.
  await chooser.selectOption(revision.id);
  await editor.waitFor({ state: "detached" });
  await waitForChosenVersion(page, 1);
  await page
    .getByRole("button", { name: "Edit current Configuration", exact: true })
    .press("Enter");
  await editor.waitFor();
  await nextFrames(page);
  assert.ok(await hasFocus(editor));
  const returned = await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    // The insertion point is on the last short line, just above the bottom padding.
    const style = getComputedStyle(node);
    const top = node.getBoundingClientRect().top + node.clientTop;
    const lineBottom = top + node.scrollHeight - node.scrollTop - parseFloat(style.paddingBottom);
    return {
      selection: [node.selectionStart, node.selectionEnd],
      lineTop: lineBottom - parseFloat(style.lineHeight),
      lineBottom,
      visibleTop: Math.max(top, 0),
      visibleBottom: Math.min(top + node.clientHeight, window.innerHeight),
    };
  });
  assert.deepEqual(returned.selection, [start + 1, start + 1]);
  assert.ok(
    returned.lineTop >= returned.visibleTop && returned.lineBottom <= returned.visibleBottom,
    `Restored caret line must be visible: ${JSON.stringify(returned)}`,
  );
  await page.keyboard.type("Z");
  assert.equal(await editor.inputValue(), draft.replace("draft", "YZdraft"));
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

for (const [focus, refocus] of [
  ["status", false],
  ["editor", false],
  ["navigation", false],
  ["status", true],
  ["navigation", true],
] as const) {
  const when = refocus ? " during a tab return" : "";
  test(`Configuration save conflict preserves ${focus} focus${when}`, async (t) => {
    const fixture = await configurationFocusApp(t);
    const namespace = await fixture.createNamespace(`Conflict ${focus}${when}`, { ready: true });
    const agent = await fixture.createAgent(
      namespace.id,
      "Conflict focus Agent",
      nativeValues("base"),
    );
    const { page } = await newPage(t, fixture);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    );
    await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
    await openAdvancedSettings(page);
    const editor = page.getByLabel("Configuration JSON", { exact: true });
    const draft = JSON.stringify(nativeValues("local draft"), null, 2);
    await editor.fill(draft);
    const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const url = new URL(path, fixture.origin).href;
    const held = await holdRequests(t, page, url, { method: "PATCH", once: true });
    const save = page.getByRole("button", { name: "Save Configuration", exact: true });
    await waitForEnabled(save);
    await save.focus();
    await page.keyboard.press("Enter");
    await held.requested;
    assert.equal(await hasFocus(page.getByText("Checking Configuration…", { exact: true })), true);
    const navigation = page.getByRole("link", { name: "Agents", exact: true });
    if (focus === "editor") {
      // Read-only JSON must still support keyboard selection while the write is pending.
      await editor.click();
      await editor.press("ControlOrMeta+a");
    } else if (focus === "navigation" && !refocus) {
      await navigation.focus();
    }
    const selection = () =>
      editor.evaluate((node) => {
        if (!(node instanceof HTMLTextAreaElement)) {
          throw new Error("Configuration JSON must be a textarea");
        }
        return [node.selectionStart, node.selectionEnd, node.selectionDirection];
      });
    const selected = await selection();
    if (focus === "editor") {
      assert.deepEqual(selected.slice(0, 2), [0, draft.length]);
    }
    const scroll = await page.evaluate(() => [scrollX, scrollY]);
    // A real concurrent write wins after preflight, before the held PATCH reaches OCC.
    await fixture.updateConfiguration(
      namespace.id,
      agent.configurationId,
      nativeValues("concurrent edit"),
    );
    const before = await fixture.request("GET", path);
    assert.equal(before.status, 200);
    const releaseConflict = async () => {
      const response = responseTo(page, "PATCH", url);
      held.release();
      assert.equal((await response).status(), 409);
      // The alert's DOM updates while the inert view is absent from the accessibility tree.
      await page.locator('#configuration-editor-feedback[role="alert"]').waitFor();
    };
    if (refocus) {
      await tagView(page);
      const session = responseTo(page, "GET", `${fixture.origin}/api/auth/session`);
      await refocusHeld(t, page, async () => {
        if (focus === "navigation") {
          await navigation.focus();
          assert.equal(await hasFocus(navigation), true);
          // A later blur must not give the save permission to reclaim focus.
          await navigation.blur();
        }
        await releaseConflict();
      });
      assert.equal((await session).status(), 200);
      assert.equal(await viewTag(page), "kept");
    } else {
      await releaseConflict();
    }
    const reload = page.getByRole("button", { name: "Reload draft", exact: true });
    await reload.waitFor();
    const alert = page.getByRole("alert").filter({ hasText: RELOAD_DRAFT_BEFORE_SAVING });
    await alert.waitFor();
    assert.equal(await editor.inputValue(), draft);
    assert.equal(await editor.getAttribute("readonly"), "");
    assert.equal(await save.isDisabled(), true);
    const after = await fixture.request("GET", path);
    assert.equal(after.status, 200);
    assert.deepEqual(after.data, before.data);
    assert.deepEqual(after.data.values, nativeValues("concurrent edit"));
    if (focus === "status") {
      assert.equal(await reload.isEnabled(), true);
      assert.equal(await accessibleDescription(reload), RELOAD_DRAFT_BEFORE_SAVING);
      assert.equal(await hasFocus(reload), true);
      assert.equal(await inViewport(alert), true);
    } else if (focus === "navigation" && refocus) {
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    } else {
      assert.equal(await hasFocus(focus === "editor" ? editor : navigation), true);
      assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), scroll);
      if (focus === "editor") {
        assert.deepEqual(await selection(), selected);
      }
    }
  });
}

test("Configuration save protects unsaved Network proxy edits", async (t) => {
  const computeDriver = createReadyComputeDriver("configuration-and-proxy", {
    async admitGatewayChannelProxy() {
      return "synthetic-routing-intent";
    },
  });
  const fixture = await createConsoleAppFixture(t, { computeDriver });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Configuration and proxy drafts", {
    ready: true,
  });
  const agent = await fixture.createAgent(
    namespace.id,
    "Configuration and proxy Agent",
    nativeValues("original"),
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));

  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const proxy = page.getByLabel("Network proxy URL", { exact: true });
  const cancelProxy = page.getByRole("button", { name: "Cancel proxy edits", exact: true });
  const nextValues = nativeValues("edited");
  const draft = JSON.stringify(nextValues, null, 2);
  const proxyDraft = "https://saved-proxy.invalid:8443";
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  await editor.fill(draft);
  await waitForEnabled(save);
  await proxy.fill(proxyDraft);

  // Saving Configuration rebuilds the tab. Let the user resolve the proxy edit first.
  assert.equal(await save.isEnabled(), false, "Configuration save would discard the proxy draft");
  assert.match(await accessibleDescription(save), /Gateway channel proxy.*Cancel proxy edits/);
  await save.focus();
  assert.equal(await hasFocus(save), true);
  await page.keyboard.press("Enter");
  await settlePageRequests(page);
  assert.equal(pathRequests(requests, "PATCH", configurationPath).length, 0);
  assert.equal(await proxy.inputValue(), proxyDraft);
  assert.equal(await editor.inputValue(), draft);

  // The server has saved the proxy, but Configuration must wait until the tab knows that.
  const saveProxy = page.getByRole("button", { name: "Save Network proxy for next deployment" });
  const proxyPatch = await holdRequests(t, page, `${fixture.origin}${agentPath}`, {
    method: "PATCH",
    afterServer: true,
    once: true,
  });
  await saveProxy.dblclick();
  const proxyResponse = await proxyPatch.requested;
  assert.ok(proxyResponse);
  assert.equal(proxyResponse.status(), 200);
  assert.deepEqual(wireBody(fixture, AgentResponse, await proxyResponse.json()).data.networkProxy, {
    url: proxyDraft,
  });
  assert.equal(await saveProxy.isEnabled(), false);
  assert.equal(await save.isEnabled(), false);
  assert.match(await accessibleDescription(save), /Wait for the Network proxy save to finish/);
  const writes = () => nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]);
  assert.deepEqual(writes(), [["PATCH", agentPath]]);
  proxyPatch.release();
  const savedNotice = page.getByText("Network proxy saved. Deploy a new version to apply it.", {
    exact: true,
  });
  await savedNotice.waitFor();
  await waitForEnabled(save);
  assert.equal(await editor.inputValue(), draft);

  await proxy.fill("https://discarded-proxy.invalid:8443");
  assert.equal(await savedNotice.isVisible(), false);
  assert.equal(await save.isEnabled(), false);
  await cancelProxy.click();
  assert.equal(await proxy.inputValue(), proxyDraft);
  assert.equal(await editor.inputValue(), draft);
  const patch = await holdRequests(t, page, `${fixture.origin}${configurationPath}`, {
    method: "PATCH",
    afterServer: true,
    once: true,
  });
  await save.click();
  const response = await patch.requested;
  assert.ok(response);
  assert.equal(response.status(), 200);
  assert.deepEqual(
    wireBody(fixture, ConfigurationResponse, await response.json()).data.values,
    nextValues,
  );
  assert.equal(await save.evaluate((button: HTMLButtonElement) => button.disabled), true);
  assert.equal(await save.evaluate((button) => getComputedStyle(button).cursor), "progress");
  assert.equal(await proxy.isEditable(), false, "Proxy editing waits for the Configuration save");
  patch.release();
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  await proxy.waitFor();
  await waitForEnabled(proxy);
  assert.equal(await proxy.isEditable(), true);
  assert.equal(await proxy.inputValue(), proxyDraft);
  await settlePageRequests(page);
  assert.deepEqual(writes(), [
    ["PATCH", agentPath],
    ["PATCH", configurationPath],
  ]);
});

test("Agent detail blocks repeat Configuration saves after an uncertain draft update", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Uncertain Configuration", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Uncertain Configuration Agent",
    nativeValues("before-unknown"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  let interceptedPatches = 0;
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    interceptedPatches += 1;
    await route.fetch();
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked Configuration response" },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
      }),
    });
  });

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Uncertain Configuration Agent" }).waitFor();
  requests.length = 0;

  const nextValues = nativeValues("after-unknown");
  await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nextValues, null, 2));
  await page.getByText(CONFIGURATION_EDITS_PENDING).waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.getByRole("button", { name: "Save Configuration" }).click();

  await page.getByText("Outcome unknown. Configuration may have been saved.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).isDisabled(), true);
  assert.equal(await page.getByRole("tab", { name: "Channels" }).isDisabled(), true);
  await page.evaluate(() => {
    const next = new URL(globalThis.location.href);
    next.searchParams.set("tab", "channels");
    globalThis.history.pushState(globalThis.history.state, "", next);
    globalThis.dispatchEvent(new globalThis.PopStateEvent("popstate"));
  });
  await page.getByText("Outcome unknown. Reload this draft before leaving the editor.").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("tab"), "configuration");
  assert.match(
    await page.getByLabel("Configuration JSON").inputValue(),
    /"marker": "after-unknown"/,
  );
  assert.equal(interceptedPatches, 1);
  assert.equal(configurationPatchRequests(requests, namespace.id, agent.configurationId).length, 1);
  const saved = wireBody(
    fixture,
    ConfigurationResponse,
    (await fixture.request("GET", configurationPath)).body,
  );
  assert.equal(saved.data.generation, 2);
  assert.deepEqual(saved.data.values, nextValues);

  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  if (await navigation.isVisible()) {
    await navigation.click();
  }
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await page.getByLabel("Configuration JSON").waitFor();
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page.getByText(/generation 2/).waitFor();
  await revealNativeConfiguration(page, "View native Configuration");
  await page.getByText('"marker": "after-unknown"').waitFor();
  assert.equal(interceptedPatches, 1);

  // The controller accepts this next edit, but the 200 describes another Configuration.
  // Require the same no-repeat recovery as a lost reply; confirm exactly one write reached OCC.
  const otherValues = nativeValues("after-unconfirmed-success");
  await page.unroute(`**${configurationPath}`);
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      return route.continue();
    }
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const { data, meta } = wireBody(fixture, ConfigurationResponse, await response.json());
    assert.equal(data.id, agent.configurationId);
    assert.deepEqual(data.values, otherValues);
    await route.fulfill({ response, json: { data: { ...data, id: `cfg_${randomUUID()}` }, meta } });
  });
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const editor = page.getByLabel("Configuration JSON");
  requests.length = 0;
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await editor.fill(JSON.stringify(otherValues));
  await save.click();
  const unknown = page.getByText("Outcome unknown. Configuration may have been saved.");
  const incorrectlySaved = page.getByText("Configuration saved.", { exact: true });
  await unknown.or(incorrectlySaved).first().waitFor();
  assert.equal(await unknown.isVisible(), true);
  assert.equal(await save.isDisabled(), true);
  assert.equal(configurationPatchRequests(requests, namespace.id, agent.configurationId).length, 1);
  const confirmed = wireBody(
    fixture,
    ConfigurationResponse,
    (await fixture.request("GET", configurationPath)).body,
  );
  assert.equal(confirmed.data.generation, saved.data.generation + 1);
  assert.deepEqual(confirmed.data.values, otherValues);
});

test("Agent stop confirmation uses the real API, preserves Agent state, and deploy resumes", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop success");
  const agent = await fixture.createAgent(namespace.id, "Stop Candidate", nativeValues("stop"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
  );
  await page.getByRole("heading", { name: "Stop Candidate" }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  // A slow permission answer reveals the page at FIRST_ACTIVITY_WAIT_MS, before the native admin
  // status read it gates is sent. Clear the log only after that first read, so the reread below
  // is the only one after the stop.
  await waitForSettledFetches(
    page,
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
    1,
  );
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  let dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog
    .getByText(/Configuration, versions, Credentials, and workspace data are retained/i)
    .waitFor();
  // The dialog names its target Agent as text, and in its accessible description.
  await dialog.getByText("Stop Candidate", { exact: true }).waitFor();
  assert.equal(
    await accessibleDescription(dialog),
    `Agent: Stop Candidate Agent ID: ${agent.id} ${STOP_CONFIRMATION}`,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 0);
  await page.getByRole("button", { name: "Stop Agent" }).click();
  dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog
    .getByText(/Configuration, versions, Credentials, and workspace data are retained/i)
    .waitFor();
  const stopResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Stop Agent" }).click();
  const response = await stopResponse;
  assert.equal(response.status(), 202);
  const stoppedBody = wireBody(fixture, AgentResponse, await response.json());
  assert.equal(stoppedBody.data.desiredRuntimeState, "stopped");
  assert.equal(stoppedBody.data.activeRevisionId, active.revision.id);

  await page.getByRole("status").getByText("Stop requested.").waitFor();
  await page.getByText(STOP_REQUESTED, { exact: true }).waitFor();
  // The card names the version as the page does, and the overview reports the request
  // (finding 1899).
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByText("v1", { exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Stop requested", { exact: true }).waitFor();
  await summary
    .getByText(
      "Shutdown completion is not shown here. Deploy a new version to start this Agent again.",
    )
    .waitFor();
  // Only Request Stop again and Refresh remain; no disabled Stop beside them.
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.deepEqual(await stopRegion.getByRole("button").allTextContents(), [
    "Request Stop again",
    "Refresh stop status",
  ]);
  assert.deepEqual(
    agentStopRequests(requests, namespace.id, agent.id).map((request) => [
      request.method,
      request.path,
      request.body,
    ]),
    [["POST", `/namespaces/${namespace.id}/agents/${agent.id}/stop`, null]],
  );
  const stopped = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(stopped.data.desiredRuntimeState, "stopped");
  assert.equal(stopped.data.activeRevisionId, active.revision.id);
  assert.deepEqual(stopped.data.harnessAuth, { method: "runtime" });
  assert.equal(stopped.data.configurationId, agent.configurationId);
  // Changing only the requested runtime state must reload dependent panels,
  // even while the selected revision remains unchanged pending worker shutdown.
  const stopIndex = requests.findIndex((request) => request.path.endsWith("/stop"));
  assert.ok(
    requests.findIndex((request) => request.path.endsWith("/native-admin")) > stopIndex,
    "native admin status must be reread after stop admission",
  );
  const revisions = wireBody(
    fixture,
    AgentRevisionListResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}/revisions`)).body,
  );
  assert.deepEqual(
    revisions.data.map((revision) => revision.id),
    [active.revision.id],
  );
  await page.getByRole("tab", { name: "Workspace files" }).click();
  await page.getByRole("heading", { name: "Workspace files", exact: true }).waitFor();
  // The standing explainer is quiet: an info block that announces nothing.
  assert.deepEqual(
    await statusTone(page.getByText(/^These files belong to the Agent's live workspace\./)),
    { className: "status", tone: "info", role: null },
  );

  const cleared = await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  assert.ok(cleared);
  assert.equal(cleared.desiredRuntimeState, "stopped");
  assert.equal(cleared.activeRevisionId, undefined);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByText("No current version", { exact: true })
    .waitFor();
  await page.getByText(STOPPED_NO_VERSION).waitFor();
  // A completed stop also clears the selected version, but no deployment is in progress: a new
  // stop intent must not say it cancels one, nor report one cancelled (finding D691). No gateway
  // runs either, so it says it only repeats the stop request (finding D815).
  await page.getByRole("button", { name: "Request Stop again", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText(STOP_REPEAT_CONFIRMATION, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/runtime gateway/).count(), 0);
  assert.equal(await dialog.getByText(/deployment in progress/).count(), 0);
  const repeated = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Stop Agent" }).click();
  assert.equal((await repeated).status(), 202);
  await dialog.waitFor({ state: "hidden" });
  await page.getByText(STOPPED_NO_VERSION).waitFor();
  assert.equal(await page.getByText(/deployment in progress is cancelled/).count(), 0);

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Open draft", exact: true }).last().click();
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  await page.waitForURL(/revision=rev_/);
  const running = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(running.data.desiredRuntimeState, "running");
  assert.equal(running.data.configurationId, agent.configurationId);
  assert.deepEqual(running.data.harnessAuth, { method: "runtime" });
});

// Stop changes only the Agent's runtime state and current version, so the page updates those
// regions in place. Reloading the page for it collapsed the version detail to its loading state,
// scrolled the Stop result away and dropped focus to the page (finding 1419).
test("Agent stop and Refresh stop status update the page in place and keep focus", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop in place", {
    publicOrigin: true,
    workspaceFilesAccess: {
      async read({ filename }: ControllerWorkspaceFileReadRequest) {
        return { status: "ok", file: { name: filename, content: `Saved ${filename}` } };
      },
    },
  });
  const agent = await fixture.createAgent(namespace.id, "In Place Stop", nativeValues("in-place"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1280, height: 720 } },
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  await waitForChosenVersion(page);
  await page.waitForFunction(
    () => !globalThis.document.body.textContent.includes("Loading configuration…"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRegion.getByRole("button", { name: "Stop Agent", exact: true });
  await stop.scrollIntoViewIfNeeded();
  // Mark the rendered version detail and record any loading state the page shows again.
  await page.evaluate(() => {
    const doc = globalThis.document;
    const detail = doc.querySelector(".agent-version-detail");
    if (!(detail instanceof HTMLElement)) {
      throw new Error("Expected version detail");
    }
    detail.dataset.stopMarker = "kept";
    const reloadedText: (string | null)[] = [];
    globalThis.window.reloadedText = reloadedText;
    new globalThis.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (/Loading (version details|configuration)/.test(node.textContent ?? "")) {
            reloadedText.push(node.textContent);
          }
        }
      }
    }).observe(doc.body, { childList: true, subtree: true });
  });
  const requests = apiRequests(page, fixture.origin);
  const scrollBefore = await page.evaluate(() => globalThis.scrollY);
  assert.ok(scrollBefore > 0);
  const focusedText = () => page.evaluate(() => globalThis.document.activeElement?.textContent);
  const keptInPlace = () =>
    page.evaluate(() => {
      const detail = globalThis.document.querySelector(".agent-version-detail");
      if (detail !== null && !(detail instanceof HTMLElement)) {
        throw new Error("Expected version detail");
      }
      return { marker: detail?.dataset.stopMarker, reloadedText: globalThis.window.reloadedText };
    });

  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByRole("status").getByText("Stop requested.").waitFor();
  // A closed dialog has no dialog role, so wait for its close handler to remove the element.
  await page.locator("dialog.agent-stop-dialog").waitFor({ state: "detached" });
  assert.deepEqual(await keptInPlace(), { marker: "kept", reloadedText: [] });
  assert.equal(await focusedText(), "Refresh stop status");
  // The page did not jump back up to rebuild above the reader.
  assert.ok((await page.evaluate(() => globalThis.scrollY)) >= scrollBefore - 1);

  // Stop acceptance does not clear the current version. Open Workspace in the interval
  // before the worker clears it, and keep an unsaved edit in the mounted editor.
  const workspace = page.getByRole("tab", { name: "Workspace files", exact: true });
  const file = page.getByLabel("AGENTS.md", { exact: true });
  const draft = "Unsaved workspace edit during Stop";
  await workspace.click();
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await file.fill(draft);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();

  // The worker clears the current version; Refresh stop status shows it without a reload too.
  await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await stopRegion.getByText("No current version", { exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("None", { exact: true }).waitFor();
  // The overview still reports the stop request once no version is selected.
  await summary
    .getByText("Deploy a new version to start this Agent again.", { exact: true })
    .waitFor();
  assert.equal(await summary.getByText("Stop requested", { exact: true }).isVisible(), true);
  assert.deepEqual(await keptInPlace(), { marker: "kept", reloadedText: [] });
  assert.equal(await focusedText(), "Refresh stop status");
  // The viewed version is no longer current, and tabs built from the old state are rebuilt.
  const unavailable = page.getByText(WORKSPACE_FILES_UNAVAILABLE, { exact: true });

  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  assert.equal(
    await page
      .getByRole("combobox", { name: "Viewing version", exact: true })
      .getByRole("option")
      .filter({ hasText: "Selected for service" })
      .count(),
    0,
  );
  await workspace.click();
  await unavailable.waitFor();
  assert.equal(await file.count(), 0, "returning must not resurrect the old editor");

  // Files are live Agent data, not a revision snapshot. A later serving revision restores
  // the unsaved draft, but must not silently write it to the workspace.
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await workspace.click();
  await page
    .getByText("Unsaved edits restored. Reload replaces them with the current file.")
    .waitFor();
  assert.equal(await file.inputValue(), draft);
  assert.equal(
    requests.filter((r) => r.method === "PUT" && r.path.includes("/workspace/files/")).length,
    0,
  );
});

test("Refresh stop status switches to deletion recovery when another actor starts deletion", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Deletion discovered");
  const agent = await fixture.createAgent(
    namespace.id,
    "Deletion Candidate",
    nativeValues("deletion"),
    { harnessAuth: { method: "runtime" } },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await state.transact((unit) =>
    unit.agents.transitionAgentDesiredRuntimeState(namespace.id, agent.id, "running", "stopped"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, active.revision.id));
  const refreshStop = page.getByRole("button", { name: "Refresh stop status" });
  await refreshStop.waitFor();
  requests.length = 0;

  // Another actor changes lifecycle state after this page loads; the operator only reads it.
  const deleting = await state.transact((unit) =>
    unit.agents.transitionAgentStatus(namespace.id, agent.id, "active", "deleting"),
  );
  assert.ok(deleting);
  assert.equal(deleting.status, "deleting");
  await refreshStop.click();
  await page.getByText(/Deletion was requested\./).waitFor();
  assert.equal(await page.getByRole("button", { name: "Delete Agent", exact: true }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Request deletion again" }).isVisible(),
    true,
  );
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.textContent),
    "Refresh deletion status",
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// An Agent created through the API starts with desiredRuntimeState stopped and no version,
// so no stop was ever requested and nothing runs to stop (finding 1394). The page shows no
// Stop card and reports no stop request until a deploy creates a version (finding 1899).
test("Agent detail has no Stop row for an Agent that was never deployed", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Never deployed");
  const agent = await fixture.createAgent(namespace.id, "Never Deployed", nativeValues("never"), {
    harnessAuth: { method: "runtime" },
  });
  assert.equal(agent.desiredRuntimeState, "stopped");
  assert.equal(agent.activeRevisionId, undefined);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Never Deployed" }).waitFor();
  // The version list loaded empty, so the console knows there is no version to stop.
  await page.getByText(/^No readable versions\. Creating an Agent alone does not create/).waitFor();
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await page.locator("section.stop-note").waitFor({ state: "hidden" });
  assert.equal(await stopRegion.count(), 0);
  assert.equal(await page.getByText("Requested runtime state").isVisible(), false);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  assert.equal(await summary.getByText("Stop requested").isVisible(), false);
  // The danger zone keeps its Delete row (UX spec 3.9).
  await waitForDangerZoneRows(page, { stop: false, delete: true });
  assert.deepEqual(
    await page
      .getByRole("region", { name: "Danger zone", exact: true })
      .getByRole("heading", { level: 3 })
      .allTextContents(),
    ["Delete Agent"],
  );

  // Once a deployed version is selected for service, something runs, so Stop returns.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href);
  await waitForChosenVersion(page);
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).waitFor();
  assert.equal(await stopRegion.getByText("No version is selected.").count(), 0);
});

// A viewer who reads no version of a deployed Agent sees the Stop card while a version is
// selected. Once the worker clears it, that viewer cannot tell the Agent from a never-deployed
// one, but a card they just used stays in place with focus on its heading (finding 1899).
test("Agent stop keeps a used card for a viewer who reads no version", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop unreadable");
  const agent = await fixture.createAgent(namespace.id, "Unreadable Stop", nativeValues("unread"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const operator = await fixture.createNamespaceMember("agent-stop-unreadable", namespace.id, [
    ["read", "namespace"],
    ["read", "agent"],
    ["read", "configuration"],
    ["operate", "agent"],
  ]);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}`,
    operator.credentials,
  );
  await page.getByText("Operator access", { exact: true }).waitFor();
  const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
  // Agent operate keeps the live workspace and Stop available without AgentRevision read.
  await tabs.getByRole("tab", { name: "Workspace files", selected: true }).waitFor();
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "Workspace files",
    "Automations",
  ]);
  assert.equal(await page.getByRole("button", { name: "Open draft" }).count(), 0);
  assert.equal(await page.getByLabel("Viewing version", { exact: true }).isVisible(), false);
  assert.equal(
    await page.getByText("A version you cannot read", { exact: true }).isVisible(),
    false,
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByRole("status").getByText("Stop requested.").waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Stop requested", { exact: true }).waitFor();

  await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await stopRegion.getByText("No current version", { exact: true }).waitFor();
  assert.equal(await stopRegion.getByRole("button").count(), 0);
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "agent-stop-title",
  );
  assert.equal(await summary.getByText("Stop requested", { exact: true }).count(), 0);
});

test("Agent stop uncertainty requires refresh before another stop request", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Stop uncertainty");
  const agent = await fixture.createAgent(
    namespace.id,
    "Uncertain Stop Candidate",
    nativeValues("uncertain-stop"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const stopPath = `${agentPath}/stop`;
  await trackSettledFetches(page);
  let interceptedStops = 0;
  await page.route(`**${stopPath}`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.continue();
      return;
    }
    interceptedStops += 1;
    await replyWithDifferentAgentId(route, agent.id, 202);
  });

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  await page.getByRole("heading", { name: "Uncertain Stop Candidate" }).waitFor();
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await page.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  // Only Refresh is offered until a readback settles the outcome.
  const stopControls = page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByRole("button");
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);
  assert.equal(interceptedStops, 1);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  const stopped = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(stopped.data.desiredRuntimeState, "stopped");

  // A read for a different Agent cannot unlock another destructive request either.
  await page.route(
    fixture.origin + agentPath,
    (route) => replyWithDifferentAgentId(route, agent.id, 200),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page.getByText(STOP_STATUS_REFRESH_FAILED).waitFor();
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);

  // A refused status read names the Agent read it checks, not a bare denial (finding 2538).
  await page.route(
    fixture.origin + agentPath,
    (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page
    .getByText(
      stopStatusRefreshFailed(notIncluded("reading this Agent's status", "Agent read on it")),
      { exact: true },
    )
    .waitFor();
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);

  // Even this Agent's active status cannot tell us whether it is requested to run or stop.
  // Omit only the desired state from the controller's real, committed Stop readback.
  await page.route(
    fixture.origin + agentPath,
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const { data, meta } = wireBody(fixture, AgentResponse, await response.json());
      const { desiredRuntimeState, ...rest } = data;
      assert.equal(rest.id, agent.id);
      assert.equal(rest.namespaceId, namespace.id);
      assert.equal(rest.status, "active");
      assert.equal(desiredRuntimeState, "stopped");
      await route.fulfill({ response, json: { data: rest, meta } });
    },
    { times: 1 },
  );
  const reads = await settledFetches(page, agentPath);
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await waitForSettledFetches(page, agentPath, reads + 1);
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);

  const refresh = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}` &&
      response.request().method() === "GET",
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  assert.equal((await refresh).status(), 200);
  await page.getByRole("status").getByText("Stop requested.").waitFor();
  assert.equal(interceptedStops, 1);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  // Readback permits an explicit new intent; it never resends the masked request.
  await waitForEnabled(page.getByRole("button", { name: "Request Stop again" }));
});

test("An uncertain repeated Stop offers only Refresh stop status", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Repeat uncertainty");
  const agent = await fixture.createAgent(namespace.id, "Repeat Unknown", nativeValues("rep-unk"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const stopPath = `/namespaces/${namespace.id}/agents/${agent.id}/stop`;
  assert.equal((await fixture.request("POST", stopPath)).status, 202);
  const { page } = await newPage(t, fixture);
  await page.route(`**${stopPath}`, (route, request) =>
    request.method() === "POST"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked stop response" },
            meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
          }),
        })
      : route.continue(),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Request Stop again", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  // No disabled Request Stop again beside Refresh (finding 1899).
  assert.deepEqual(await stopRegion.getByRole("button").allTextContents(), ["Refresh stop status"]);
});

// A Stop whose answer was lost before it reached the API leaves the Agent running; the readback
// says so as information, not a warning, and offers Stop again (finding 2035).
test("an uncertain Stop the API never received reads back as still requested to run", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Unsent stop");
  const agent = await fixture.createAgent(namespace.id, "Unsent Stop", nativeValues("unsent"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const stopPath = `/namespaces/${namespace.id}/agents/${agent.id}/stop`;
  const { page } = await newPage(t, fixture);
  await page.route(`**${stopPath}`, (route, request) =>
    request.method() === "POST"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked stop response" },
            meta: { requestId: "req_00000000-0000-4000-8000-000000002035" },
          }),
        })
      : route.continue(),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  const current = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(current.data.desiredRuntimeState, "running");
  await stopRegion.getByRole("button", { name: "Refresh stop status", exact: true }).click();
  const notice = stopRegion.getByText("The Agent is still requested to run.", { exact: true });
  await notice.waitFor();
  assert.deepEqual(await statusTone(notice), { className: "status", tone: "info", role: "status" });
  await waitForEnabled(stopRegion.getByRole("button", { name: "Stop Agent", exact: true }));
});

test("Agent stop denial keeps the Agent running with permission feedback", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Stop denial");
  const agent = await fixture.createAgent(
    namespace.id,
    "Denied Stop Candidate",
    nativeValues("stop-denied"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const limited = await fixture.createNamespaceMember(
    "agent-stop-denied",
    namespace.id,
    AGENT_READ,
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    limited.credentials,
  );
  await page.getByRole("heading", { name: "Denied Stop Candidate" }).waitFor();
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  const denied = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  assert.equal((await denied).status(), 403);

  await page.getByText(stopRefused("Denied Stop Candidate")).waitFor();
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  // Stop stays reachable but unavailable: the API would refuse it again (finding 2955).
  assert.equal(
    await page.getByRole("button", { name: "Stop Agent" }).getAttribute("aria-disabled"),
    "true",
  );
  const current = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(current.data.desiredRuntimeState, "running");
  assert.equal(current.data.activeRevisionId, active.revision.id);
});

test("a read-only principal sees Agent mutation controls disabled or absent before any denial", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Read-only controls", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Read-only Agent", nativeValues("ro"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const viewer = await fixture.createNamespaceMember(
    "agent-controls-viewer",
    namespace.id,
    AGENT_READ,
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, viewer.credentials);
  await page.getByText(AGENT_CREATE_DENIED).waitFor();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);

  const current = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  await page.goto(current.href);
  await page.getByRole("heading", { name: "Read-only Agent" }).waitFor();
  await page.getByText("View access", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open draft" }).count(), 0);
  // The answer denies operate and delete, so the page has no danger zone at all (UX spec 3.9):
  // a reader is not offered Stop or Delete, disabled or not.
  await waitForDangerZoneRows(page, { stop: false, delete: false });
  assert.equal(await page.getByRole("region", { name: "Danger zone" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Delete Agent" }).count(), 0);
  for (const reason of ["stopping", "deleting"]) {
    const text = page.getByText(`Your access does not include ${reason} this Agent.`);
    assert.equal(await text.isVisible(), false, reason);
  }

  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await page.goto(draft.href);
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "Turn off managed mode for next deployment" }).count(),
    0,
  );
  // A caller without the control learns who can change the setting (finding 2690).
  await page
    .getByText("Only an Installation administrator can change Gateway managed mode.", {
      exact: true,
    })
    .waitFor();

  // The summary is a probe, not an attempted operation: no write was sent and nothing was
  // audited as a denial for the summary or the gated operations.
  assert.equal(nonAuthWriteRequests(requests).length, 0);
  const auditSink: unknown = fixture.auditSink;
  assert.ok(auditSink instanceof InMemoryAuditSink);
  const auditEvents = auditSink.list();
  const deniedActions = auditEvents
    .filter((event) => event.kind === "authorization_denial")
    .map((event) => event.action);
  for (const action of [
    "openclaw.namespaces.permissions.read",
    "openclaw.agents.permissions.read",
    "openclaw.agents.delete",
    "openclaw.agents.stop",
    "openclaw.agents.deploy",
  ]) {
    assert.equal(deniedActions.includes(action), false, action);
  }
});

// Waits until the danger zone shows exactly the given rows. The zone is attached at the end of
// the page build and the view is held back while it loads, so neither a missing zone nor a
// pending view counts: a row is judged by the hidden flag its component sets, the zone by
// whether it renders.
async function waitForDangerZoneRows(page: Page, rows: { stop: boolean; delete: boolean }) {
  await page.waitForFunction(({ stop, delete: remove }) => {
    const zone = globalThis.document.querySelector("section.danger-zone");
    const stopRow = zone?.querySelector("section.stop-note");
    const deleteRow = zone?.querySelector("section.deletion-note");
    if (
      !zone ||
      !(stopRow instanceof HTMLElement) ||
      !(deleteRow instanceof HTMLElement) ||
      zone.closest(".agent-detail-pending")
    ) {
      return false;
    }
    return (
      !stopRow.hidden === stop &&
      !deleteRow.hidden === remove &&
      zone.getClientRects().length > 0 === (stop || remove)
    );
  }, rows);
}

// Stop and Delete were two full cards, each a heading, a paragraph and one button (finding
// 1910). They are now the two rows of one danger zone card; the paragraphs moved into the
// confirmations, and only a confirmation's own button is filled (UX spec 3.9, plan D2).
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Only Configuration shows the Stop and Delete danger zone at ${viewport.width}px`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Danger zone", { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Danger Zone Agent", nativeValues("dz"));
    const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, { context: { viewport } });
    const requests = apiRequests(page, fixture.origin);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
    );
    await page.getByRole("heading", { name: "Danger Zone Agent" }).first().waitFor();
    const zone = page.getByRole("region", { name: "Danger zone", exact: true });
    await page.getByRole("heading", { name: "Workspace files", exact: true }).waitFor();
    assert.equal(await zone.count(), 0);
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await zone.waitFor();
    const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
    for (const name of await tabs.getByRole("tab", { selected: false }).allTextContents()) {
      await tabs.getByRole("tab", { name, exact: true }).click();
      await tabs.getByRole("tab", { name, selected: true, exact: true }).waitFor();
      assert.equal(await zone.count(), 0, name);
    }
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await waitForDangerZoneRows(page, { stop: true, delete: true });
    assert.equal(await page.locator(".card--danger").count(), 1);
    assert.equal(await zone.locator(".card--danger").count(), 1);
    assert.deepEqual(await zone.getByRole("heading", { level: 3 }).allTextContents(), [
      "Stop Agent",
      "Delete Agent",
    ]);
    // The zone closes the page: nothing renders below it.
    assert.equal(await zone.evaluate((node) => node.nextElementSibling === null), true);

    const rows = [
      {
        name: "Stop Agent",
        sentence: STOP_RUNNING_VERSION,
        dialog: "Stop this Agent?",
        confirm: "Stop Agent",
        prose: /Configuration, versions, Credentials, and workspace data are retained\./,
      },
      {
        name: "Delete Agent",
        sentence:
          "Permanently deletes this Agent, its versions and its workspace data. Cannot be undone.",
        dialog: "Delete Danger Zone Agent?",
        confirm: "Permanently delete Agent",
        prose:
          /This permanently deletes the Agent, its version history, and its workspace data\. This cannot be undone\./,
      },
    ];
    const danger = "rgb(185, 28, 28)";
    for (const row of rows) {
      const region = zone.getByRole("region", { name: row.name, exact: true });
      // One sentence under the title, and the confirmation's prose is not on the page.
      assert.deepEqual(await region.locator(".danger-zone-text p").allTextContents(), [
        row.sentence,
      ]);
      assert.equal(await page.getByText(row.prose).count(), 0);
      const action = region.getByRole("button", { name: row.name, exact: true });
      const [title, button] = await Promise.all([
        region.getByRole("heading", { name: row.name, exact: true }).boundingBox(),
        action.boundingBox(),
      ]);
      assert.ok(title);
      assert.ok(button);
      if (viewport.width >= 1440) {
        // Title and sentence at the left, the button at the right of the same row.
        assert.ok(button.x > title.x + title.width, `${row.name} button beside its text`);
        assert.ok(button.y < title.y + 60, `${row.name} button on the title's row`);
      } else {
        assert.ok(button.y > title.y + title.height, `${row.name} button under its text`);
      }
      // The row's button is outlined; only the confirmation's is filled.
      const paint = (locator: Locator) =>
        locator.evaluate((node) => {
          const style = globalThis.getComputedStyle(node);
          return { color: style.color, border: style.borderTopColor, fill: style.backgroundColor };
        });
      const outlined = await paint(action);
      assert.equal(outlined.color, danger);
      assert.equal(outlined.border, danger);
      assert.notEqual(outlined.fill, danger);

      await action.click();
      const dialog = page.getByRole("dialog", { name: row.dialog });
      await dialog.getByText(row.prose).waitFor();
      const confirm = dialog.getByRole("button", { name: row.confirm, exact: true });
      assert.deepEqual(await paint(confirm), {
        color: "rgb(255, 255, 255)",
        border: danger,
        fill: danger,
      });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await page.locator("dialog[open]").waitFor({ state: "detached" });
    }
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });
}

// A viewer the answer allows to delete but not to operate gets the Delete row only.
test("the danger zone offers only the rows the caller's permission answer allows", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Delete only", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Delete Only Agent", nativeValues("do"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const deleter = await fixture.createNamespaceMember("danger-zone-deleter", namespace.id, [
    ...AGENT_READ,
    ["delete", "agent"],
  ]);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    deleter.credentials,
  );
  await page.getByRole("heading", { name: "Delete Only Agent" }).first().waitFor();
  await waitForDangerZoneRows(page, { stop: false, delete: true });
  const zone = page.getByRole("region", { name: "Danger zone", exact: true });
  assert.deepEqual(await zone.getByRole("heading", { level: 3 }).allTextContents(), [
    "Delete Agent",
  ]);
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.equal(
    await zone.getByRole("button", { name: "Delete Agent", exact: true }).isEnabled(),
    true,
  );
  // The lone row has no divider above it.
  assert.equal(
    await zone
      .locator("section.deletion-note")
      .evaluate((node) => globalThis.getComputedStyle(node).borderTopStyle),
    "none",
  );
});

// Only a negative answer hides a row: without an answer the page keeps both, and the API decides.
test("the danger zone keeps both rows when the permission answer fails", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("No permission answer", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Unanswered Agent", nativeValues("ua"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const permissionPath = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`;
  await page.route(permissionPath, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "Unavailable." } }),
    }),
  );
  const answered = page.waitForResponse((response) => response.url() === permissionPath);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  assert.equal((await answered).status(), 503);
  await page.getByRole("heading", { name: "Unanswered Agent" }).first().waitFor();
  await waitForDangerZoneRows(page, { stop: true, delete: true });
  await settlePageRequests(page);
  const zone = page.getByRole("region", { name: "Danger zone", exact: true });
  for (const name of ["Stop Agent", "Delete Agent"]) {
    assert.equal(await zone.getByRole("button", { name, exact: true }).isEnabled(), true, name);
  }
});

// A member's full load of Agents painted Create Agent enabled, then disabled it and put the note
// above the table: 59 px at 390x844, 36 px on desktop (finding 1517). In an empty Namespace the
// copy then invited creating, and Create Agent by URL refused only at submit (finding 1521).
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`a member without Agent create is refused from the first paint at ${viewport.width}x${viewport.height}`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const listed = await fixture.createNamespace("Member list", { ready: true });
    const empty = await fixture.createNamespace("Member empty", { ready: true });
    await fixture.createAgent(listed.id, "Member visible Agent", nativeValues("m1"));
    const member = await fixture.createAccountWithPolicy("agent-list-member", (principal) => {
      for (const namespace of [listed, empty]) {
        fixture.policy.roles.push({
          id: `role-agent-list-member-${namespace.id}`,
          namespaceId: namespace.id,
          permissions: [
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
          ],
        });
        fixture.policy.bindings.push({
          id: `binding-agent-list-member-${namespace.id}`,
          namespaceId: namespace.id,
          subjectKind: "identity",
          subjectId: principal.id,
          roleId: `role-agent-list-member-${namespace.id}`,
        });
      }
    });
    const { page } = await newPage(t, fixture, { context: { viewport } });
    await login(page, fixture, `/console/agents?namespace=${listed.id}`, member.credentials);
    await page.getByText("Member visible Agent", { exact: true }).waitFor();

    // A full load has no recent input to excuse a shift.
    await page.addInitScript(recordLayoutShifts);
    await page.addInitScript(() => {
      const states: ("disabled" | "enabled")[] = [];
      globalThis.window.__createStates = states;
      new globalThis.MutationObserver(() => {
        const create = [...globalThis.document.querySelectorAll("button")].find(
          (node) => node.textContent === "Create Agent",
        );
        // An unavailable Create Agent with its reason is aria-disabled (finding 2899).
        const unavailable = create?.disabled || create?.getAttribute("aria-disabled") === "true";
        const state = create ? (unavailable ? "disabled" : "enabled") : null;
        if (state && states.at(-1) !== state) {
          states.push(state);
        }
      }).observe(globalThis.document, { subtree: true, childList: true, attributes: true });
    });
    await page.reload();
    const note = page.getByText(AGENT_CREATE_DENIED);
    await note.waitFor();
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    await page.getByText("Reading deployment…").first().waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => globalThis.window.__createStates), ["disabled"]);
    const { shifts } = await takeLayoutShifts(page);
    // Headless Chromium reports a body entry when the page gets shorter; the list must not move.
    const listShifts = shifts.filter((entry) =>
      entry.sources.some((source) => !source.node.startsWith("BODY")),
    );
    assert.deepEqual(listShifts, []);

    // With no readable Agents in this Namespace, the list scope is clear under the note.
    await page.goto(`${fixture.origin}/console/agents?namespace=${empty.id}`);
    assert.equal(
      await page.getByRole("heading", { name: /^No Agents/ }).textContent(),
      "No Agents to show",
    );
    await note.waitFor();
    await page
      .getByText("Agents you can read in this Namespace appear here.", { exact: true })
      .waitFor();
    assert.equal(await page.getByText(/Create an Agent in this Namespace/).count(), 0);

    // Create Agent by URL refuses up front instead of at submit.
    await page.goto(`${fixture.origin}/console/agents/new?namespace=${empty.id}`);
    await page.getByRole("heading", { name: "Creating Agents is not available" }).waitFor();
    await page.getByText(AGENT_CREATE_DENIED).waitFor();
    assert.equal(await page.getByRole("button", { name: "Start over" }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "← Agents" }).isVisible(), true);
  });
}

test("a version editor without Agent update can recover a failed deployment from the draft", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Version editor");
  const agent = await fixture.createAgent(
    namespace.id,
    "Version editor Agent",
    nativeValues("v1"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const editor = await fixture.createNamespaceMember("version-editor", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["update", "configuration"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  // The fixture has no deployment worker; supply its persisted failure record for v2.
  await page.route(`${fixture.origin}${path}/deployments/${failed.id}`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        data: {
          deploymentId: failed.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: "failed",
          error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED"),
          warnings: [],
          progress: null,
        },
        meta: { requestId: "req_test_version_editor_failure" },
      },
    }),
  );
  const requests = apiRequests(page, fixture.origin);
  // Hold the permission answer until the Versions list is built: the draft entry and the chooser
  // option must be labelled again when it lands (finding 2405).
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    editor.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  await versionChooser(page).waitFor();
  const summary = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  firstPermissions.release();
  const response = await summary;
  assert.equal(response.status(), 200);
  assert.deepEqual(wireBody(fixture, AgentCallerPermissionsResponse, await response.json()).data, {
    update: false,
    deploy: true,
    operate: false,
    delete: false,
    administer: false,
    configurationUpdate: true,
    configurationRead: true,
    configurationSecretsOperate: true,
    configurationSecretsOperateDeniedBindings: [],
    agentSourcesOperate: false,
    sandboxPolicyRead: false,
    readLogs: false,
  });

  // The header label confirms the page applied the permission answer before recovery is used.
  await page
    .locator(".agent-toolbar-actions")
    .getByRole("button", { name: "Open draft" })
    .waitFor();
  // Without Agent update the Versions list's draft entry is not called editable, nor read-only:
  // this caller can save the Configuration (finding 2405).
  await versionChooser(page).locator('option[value="draft"]').waitFor({ state: "attached" });
  // The narrow-width version chooser names the draft the same way.
  assert.equal(
    await page.locator("#revision-selector option[value=draft]").textContent(),
    "Draft · Editable Configuration",
  );
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText("v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", { exact: false })
    .waitFor();
  // This caller may edit the Configuration, so recovery opens it as such (finding 2450).
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).click();
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("edited")));
  // Hold the save's permission reread before it reaches the API, so the refreshed details render
  // first and the reread sees Configuration update revoked after the save.
  const permission = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    once: true,
  });
  const saving = page.waitForResponse(
    (r) =>
      r.request().method() === "PATCH" &&
      r.url().endsWith("/configurations/" + agent.configurationId),
  );
  await page.getByRole("button", { name: "Save Configuration" }).click();
  const saved = await saving;
  assert.equal(saved.status(), 200);
  assert.deepEqual(
    wireBody(fixture, ConfigurationResponse, await saved.json()).data.values,
    nativeValues("edited"),
  );
  await permission.requested;
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).isVisible(),
    true,
  );
  const restoreGrants = revokeMemberGrant(fixture, "version-editor", ["update", "configuration"]);
  const reread = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  permission.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await reread).json()).data
      .configurationUpdate,
    false,
  );
  // The reread applies to recovery: the Configuration is now read-only, so this deployer is
  // offered the draft to read and deploy.
  await recovery.getByRole("link", { name: "Open Configuration" }).waitFor({ state: "detached" });
  await recovery.getByRole("link", { name: "Open draft", exact: true }).waitFor();

  restoreGrants();
  await page.reload();

  const deploying = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith(path + "/deploy"),
  );
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  const deployed = await deploying;
  assert.equal(deployed.status(), 202);
  assert.equal(
    wireBody(fixture, AgentRevisionResponse, await deployed.json()).data.agentId,
    agent.id,
  );
  assert.equal(pathRequests(requests, "PATCH", path).length, 0);
});

// The Agent page's copy for a caller without Configuration update (finding 2421).
const CONFIGURATION_READ_ONLY = CONFIGURATION_UPDATE_DENIED;
const CHANNELS_READ_ONLY = `These are the version draft’s channel settings. ${CONFIGURATION_READ_ONLY}`;
// Slack Socket Mode reading its tokens from SLACK_APP_TOKEN and SLACK_BOT_TOKEN, which a test
// binds to Credential Sources or leaves unbound.
const SOCKET_SLACK = {
  enabled: true,
  mode: "socket",
  appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
  botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
  dmPolicy: "allowlist",
  groupPolicy: "allowlist",
  allowFrom: ["U123"],
  channels: { C123: { requireMention: true } },
};

// A member who can only read the Agent views its draft: the saved JSON with no editor whose
// Save answers 403, and no editor's copy or checklist (finding 2421).
test("a reader without update views the version draft read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Draft reader");
  const agent = await fixture.createAgent(namespace.id, "Draft reader Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const reader = await fixture.createNamespaceMember("draft-reader", namespace.id, AGENT_READ);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    reader.credentials,
  );
  assert.deepEqual(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data,
    {
      update: false,
      deploy: false,
      operate: false,
      delete: false,
      administer: false,
      configurationUpdate: false,
      configurationRead: true,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      sandboxPolicyRead: false,
      readLogs: false,
    },
  );
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  await page.getByText("View native Configuration", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Enable gateway password access" }).count(),
    0,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  assert.equal(await page.getByText(/New version\. Changes affect/).count(), 0);
  // The draft card names the draft; Deploy says why it is disabled, with no editor's steps.
  await page
    .getByRole("heading", { name: "Version draft", exact: true, includeHidden: true })
    .waitFor({ state: "attached" });
  assert.equal(await page.getByRole("heading", { name: "Prepare this version" }).count(), 0);
  assert.equal(
    await page.getByText("Edit and save Configuration, plugins, or Channels").isVisible(),
    false,
  );
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();
  const entry = versionChooser(page).locator('option[value="draft"]');
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });

  // Plugin selections are an Agent-side save. The reader reads them, with no editor's copy, and
  // the page does not ask for the policy capabilities, a read that needs Agent update and would
  // answer 403 (finding 2436).
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  // The version notice addresses the reader too, not an editor whose changes reach the next
  // deployment (finding 2455).
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  assert.equal(await page.getByText(/^Plugin changes to this Agent appear/).count(), 0);
  // A read-only summary: no editor, no disabled Save or Discard, no instructions (finding 2455).
  assert.equal(await page.getByLabel("Plugin selections JSON", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /Save plugin|Discard/ }).count(), 0);
  await expectNoText(
    page,
    /remains editable|Save selections on this Agent|No plugin changes|Select plugins/,
  );
  assert.deepEqual(pathRequests(requests, "GET", `${path}/plugins/capabilities`), []);

  // A viewer can inspect the admitted version and its deployment independently of draft access.
  await page.goto(
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration").href,
  );
  await page.getByText("View access", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open draft", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: /^Draft / }).count(), 0);
  const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "Configuration",
    "Plugins",
    "Channels",
    "Workspace files",
    "Automations",
    "Deployment",
  ]);
  await tabs.getByRole("tab", { name: "Workspace files" }).click();
  await page.getByRole("tab", { name: /AGENTS.md/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save AGENTS.md" }).count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// The permission answer can land after a version's page or the Plugins tab is drawn. A reader's
// Edit current Configuration disappears in place, and the Plugins tab waits
// for the answer before it reads the policy capabilities, which need Agent update (finding 2436).
test("a late permission answer hides a reader's draft entry and skips plugin capabilities", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Late plugin reader");
  const agent = await fixture.createAgent(namespace.id, "Late plugin Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const reader = await fixture.createNamespaceMember(
    "late-plugin-reader",
    namespace.id,
    AGENT_READ,
  );
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const capabilities = () => pathRequests(requests, "GET", `${path}/plugins/capabilities`);
  const firstAnswer = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    reader.credentials,
  );
  await firstAnswer.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  const snapshot = page
    .locator("section.agent-card")
    .filter({ has: page.getByRole("heading", { name: "Configuration snapshot" }) });
  const settings = page
    .locator("section.agent-card")
    .filter({ has: page.getByRole("heading", { name: "Settings", exact: true }) });
  // While permissions are pending, the snapshot is readable without exposing draft actions.
  await snapshot.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(
    await settings.getByRole("button", { name: "Edit current Configuration" }).count(),
    0,
  );
  const draftLinks = snapshot.getByRole("link", { name: /^Draft (credentials|repositories)$/ });
  assert.equal(await draftLinks.count(), 0);
  firstAnswer.release();
  await page.getByText("View access", { exact: true }).waitFor();
  assert.equal(await settings.getByRole("button", { name: "Open draft", exact: true }).count(), 0);
  assert.equal(
    await settings.getByRole("button", { name: "Edit current Configuration" }).count(),
    0,
  );
  assert.equal(await draftLinks.count(), 0);

  const secondAnswer = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "plugins").href);
  await secondAnswer.requested;
  await page.getByLabel("Plugin selections JSON", { exact: true }).waitFor({ state: "attached" });
  assert.deepEqual(capabilities(), []);
  secondAnswer.release();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  assert.deepEqual(capabilities(), []);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("Agent Refresh restores draft navigation after Configuration read is regranted", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Restored draft read");
  const agent = await fixture.createAgent(namespace.id, "Draft read Agent", nativeValues("draft"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("restored-draft-read", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
  ]);
  const restore = revokeMemberGrant(fixture, "restored-draft-read", ["read", "configuration"]);
  const { page } = await newPage(t, fixture);
  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await login(page, fixture, draft, member.credentials);
  await page.getByRole("heading", { name: "Configuration unavailable" }).waitFor();

  // Regrant read while this browser tab still remembers the refusal.
  restore();
  await page.goto(
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration").href,
  );
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  const openDraft = page.getByRole("button", { name: "Open draft", exact: true });
  assert.equal(await openDraft.count(), 0);

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await openDraft.waitFor();
  const configUrl = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const read = responseTo(page, "GET", configUrl);
  await openDraft.click();
  assert.equal((await read).status(), 200);
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).waitFor();
});

// Agent update and Configuration update are separate grants. A member with only Agent update
// keeps the Agent's own editors, but the draft's Configuration, its Versions entry and Channels
// say they are read-only, so no Save answers 403 (finding 2421).
test("an Agent editor without Configuration update sees the Configuration read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Agent-only editor");
  const agent = await fixture.createAgent(namespace.id, "Agent-only Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("agent-only-editor", namespace.id, [
    ...AGENT_READ,
    ["update", "agent"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    member.credentials,
  );
  assert.deepEqual(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data,
    {
      update: true,
      deploy: false,
      operate: false,
      delete: false,
      administer: false,
      configurationUpdate: false,
      configurationRead: true,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: true,
      sandboxPolicyRead: false,
      readLogs: false,
    },
  );
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
  // The draft stays a new version (this member can change the Agent's own settings), but its
  // Configuration is not called editable.
  const entry = page.locator("#revision-selector option[value=draft]");
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });
  assert.equal(
    await page.locator("#revision-selector option[value=draft]").textContent(),
    "Draft · Read-only Configuration",
  );
  // Agent update alone keeps the draft a member can change, so the notice is not a reader's.
  await page
    .getByText(
      "New version. Changes affect future deployments using this Configuration. Admitted versions stay unchanged.",
      { exact: true },
    )
    .waitFor();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// Deploy is its own grant. A member who can deploy the draft but change none of it reads it, and
// keeps the checklist of what the next deployment needs. Deploy's status says what is missing and
// that this member cannot change the draft to fix it (finding 2421).
test("a deployer without update keeps the draft checklist", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Draft deployer", { ready: true });
  // Slack is on and its token Sources are not bound, so the draft is not ready to deploy.
  const agent = await fixture.createAgent(
    namespace.id,
    "Draft deployer Agent",
    nativeValues("slack", { harnessId: "codex", channels: { slack: SOCKET_SLACK } }),
    { executionMode: "dedicated" },
  );
  // Exact Source operate is sufficient for a known startup binding; discovery read is absent.
  const deployer = await fixture.createNamespaceMember("draft-deployer", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
  ]);
  assert.equal(agent.harnessAuth?.method, "credential_source");
  grantRole(fixture.policy, deployer.principal.id, {
    id: `source-operate-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: agent.harnessAuth.sourceId },
  });
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    deployer.credentials,
  );
  const answer = wireBody(
    fixture,
    AgentCallerPermissionsResponse,
    await (await permissions).json(),
  ).data;
  assert.equal(answer.deploy, true);
  assert.equal(answer.update, false);
  assert.equal(answer.configurationUpdate, false);
  assert.equal(answer.modelDelivery?.dedicatedModelDelivery, "direct");
  await page.getByText("Harness destination", { exact: true }).click();
  await page
    .getByText(
      "Startup API keys use the Installation-configured provider destination. Codex PATs use their fixed destination. Model provider overrides are unavailable.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Harness settings", { exact: true }).isVisible(), false);
  assert.equal(
    requests.some(({ method, path }) => method === "GET" && path.includes("/credential-sources/")),
    false,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Prepare this version", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Version draft", exact: true }).count(), 0);
  await page
    .locator(".agent-draft-actions")
    .getByText(/\. Your access does not include changing this version draft\.$/)
    .waitFor();
});

// The permission answer can land after the draft is drawn; nothing waits for it. When it denies
// Configuration update, the Channels tab, the draft card and the Credentials tab's Channel
// credentials panel turn read-only in place (findings 2421, 2432).
test("a late permission answer turns a reader's Channels and channel credentials read-only", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Late reader answer", { ready: true });
  // Slack is on and its token Sources are not bound yet, so an editor's draft offers to set them.
  const agent = await fixture.createAgent(
    namespace.id,
    "Late reader Agent",
    nativeValues("slack", { harnessId: "codex", channels: { slack: SOCKET_SLACK } }),
    { executionMode: "dedicated" },
  );
  const reader = await fixture.createNamespaceMember("late-reader", namespace.id, [
    ...AGENT_READ,
    ["read", "credential_source"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "channels"),
    reader.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  // Until the answer lands the page assumes an editor.
  await page.getByText(/^Save and Disable update only the shared Configuration draft\./).waitFor();
  await page.getByRole("button", { name: "Set up credentials", exact: true }).waitFor();
  const answer = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  firstPermissions.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await answer).json()).data
      .configurationUpdate,
    false,
  );
  await page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor();
  await page.getByText("Read-only with your access.", { exact: true }).waitFor();
  // A reader's card offers no editor's action; Deploy says why it is disabled.
  await page
    .getByRole("button", { name: "Set up credentials", exact: true })
    .waitFor({ state: "hidden" });
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();

  // The Channel credentials panel was built before the answer, with enabled pickers.
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByRole("heading", { name: "Channel credentials" }).waitFor();
  await page
    .getByText(
      "Your access does not include editing this Configuration, so its channel credentials are read-only.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Slack app token").isDisabled(), true);
  assert.equal(await page.getByLabel("Slack bot token").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Save channel credentials" }).count(), 0);
  // A disabled picker says what is bound, not how to choose or create a credential (finding 2438).
  const channelSecrets = page.locator("section.channel-secrets");
  assert.equal(
    await channelSecrets.getByRole("option", { name: "Choose a Credential Source" }).count(),
    2,
  );
  assert.equal(
    await channelSecrets.getByText("Choose an existing Secret or create a new one.").count(),
    0,
  );
  // At desktop width the Channel credentials card is as wide as the Harness authentication card
  // above it (finding 2438).
  await page.setViewportSize({ width: 1440, height: 900 });
  const width = (locator: Locator) =>
    locator.evaluate((node) => node.getBoundingClientRect().width);
  assert.equal(
    await width(channelSecrets),
    await width(page.locator("form:has(#harness-auth-method)")),
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// Agent PATCH checks its Harness Source independently from the Configuration's Source.
test("Agent save hints report a denied Harness Source without making Configuration read-only", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(t, "Harness names");
  const bound = (await enroll("Plugin token", "synthetic")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Harness names Agent",
    nativeValues("${EXTERNAL_PLUGIN_A}", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      secretBindings: { EXTERNAL_PLUGIN_A: { source: bound.ref, delivery: { type: "env" } } },
    },
  );
  const member = await fixture.createNamespaceMember("harness-names", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
    ["update", "agent"],
    ["read", "credential_source"],
  ]);
  // The caller operates exactly the Configuration Source, but not the separate Harness Source.
  grantRole(fixture.policy, member.principal.id, {
    id: `source-operate-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: bound.id },
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const auth = wireBody(fixture, AgentResponse, (await fixture.request("GET", path)).body).data
    .harnessAuth;
  assert.equal(auth?.method, "credential_source");
  assert.ok(auth && auth.method === "credential_source");
  const session = await fixture.signIn(member.credentials);
  for (const body of [{ plugins: {} }, { harnessAuth: auth }]) {
    const refused = await fixture.request("PATCH", path, {
      session,
      body: { configurationId: agent.configurationId, ...body },
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
  }
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"),
    member.credentials,
  );
  const reason = AGENT_SOURCES_DENIED;
  await page.getByText(reason, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByText(reason, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const configuration = page.locator(".configuration-document");
  const edit = configuration.getByRole("button", { name: "Edit Configuration", exact: true });
  await waitForEnabled(edit);
  assert.equal(await configuration.getByText(reason, { exact: true }).count(), 0);

  assert.equal(await page.getByLabel("Network proxy URL", { exact: true }).isDisabled(), true);
  const proxy = page.getByRole("button", { name: "Save Network proxy for next deployment" });
  await expectReachableReason(page, proxy, reason);

  await edit.click();
  await openAdvancedSettings(page);
  const editor = configuration.getByLabel("Configuration JSON", { exact: true });
  await editor.waitFor();
  assert.equal(await editor.isEditable(), true);
  assert.equal(await configuration.getByText(reason, { exact: true }).count(), 0);
});

// A tab parked before the answer landed is shown again with the answer applied (finding 2421).
test("a Channels tab parked before a reader's permission answer returns read-only", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Parked reader tab");
  const agent = await fixture.createAgent(namespace.id, "Parked reader Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const reader = await fixture.createNamespaceMember("parked-reader", namespace.id, AGENT_READ);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "channels"),
    reader.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  await page.getByText(/^Save and Disable update only the shared Configuration draft\./).waitFor();
  // Park the editor's Channels view, then let the answer land on the Configuration tab.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  firstPermissions.release();
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await expectNoText(page, /^Save and Disable update only the shared Configuration draft\./, () =>
    page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor(),
  );
});

// A draft refresh reads the permission answer again. When the reread revokes Configuration
// update after the rebuilt tab was drawn, the notice, the Versions entry and the Configuration
// tab turn read-only without a page Refresh (finding 2421).
test("a permission reread after a save turns the draft read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Reread revocation");
  const agent = await fixture.createAgent(namespace.id, "Reread Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const editor = await fixture.createNamespaceMember("reread-editor", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    editor.credentials,
  );
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data
      .configurationUpdate,
    true,
  );
  const entry = versionChooser(page).locator('option[value="draft"]');
  await entry.filter({ hasText: "Editable Configuration" }).waitFor({ state: "attached" });
  // Configuration update alone keeps the draft editable, so the notice is not a reader's.
  await page
    .getByText(
      "New version. Changes affect future deployments using this Configuration. Admitted versions stay unchanged.",
      { exact: true },
    )
    .waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("edited")));
  // The save reaches the API with the grant; the grant is revoked before its answer returns, so
  // the draft refresh's reread denies Configuration update.
  const patch = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    { method: "PATCH", afterServer: true, once: true },
  );
  const reread = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await patch.requested;
  revokeMemberGrant(fixture, "reread-editor", ["update", "configuration"]);
  patch.release();
  await reread.requested;
  // The rebuilt tab is drawn from the previous answer while the reread is held.
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  const answer = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  reread.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await answer).json()).data
      .configurationUpdate,
    false,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
});

test("a negative permission answer reaching an open Stop or Delete dialog prevents submission", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Open confirmation");
  const agent = await fixture.createAgent(
    namespace.id,
    "Confirmation race Agent",
    nativeValues("race"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const viewer = await fixture.createNamespaceMember(
    "confirmation-viewer",
    namespace.id,
    AGENT_READ,
  );
  const url = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  const permissionPath =
    fixture.origin + "/namespaces/" + namespace.id + "/agents/" + agent.id + "/permissions";
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await page.clock.install();
  for (const action of ["Stop", "Delete"]) {
    // Delay delivery, not authorization: these are the controller's actual flags for this viewer.
    const permissions = await holdRequests(t, page, permissionPath, {
      afterServer: true,
      timeout: 0,
    });
    if (action === "Stop") {
      await login(page, fixture, url, viewer.credentials);
    } else {
      await page.goto(url.href);
    }
    const received = await permissions.requested;
    assert.ok(received);
    // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
    // out; run it out rather than wait for it.
    await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
    assert.deepEqual(
      {
        status: received.status(),
        data: wireBody(fixture, AgentCallerPermissionsResponse, await received.json()).data,
      },
      {
        status: 200,
        data: {
          update: false,
          deploy: false,
          operate: false,
          delete: false,
          administer: false,
          configurationUpdate: false,
          configurationRead: true,
          configurationSecretsOperate: false,
          configurationSecretsOperateDeniedBindings: [],
          agentSourcesOperate: false,
          sandboxPolicyRead: false,
          readLogs: false,
        },
      },
    );

    await page.getByRole("button", { name: action + " Agent", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const confirm = dialog.getByRole("button", {
      name: action === "Stop" ? "Stop Agent" : "Permanently delete Agent",
    });
    await confirm.focus();
    permissions.release();
    const refusal = dialog.getByText(/Your access does not include/);
    await refusal.waitFor();
    const reason = text(await refusal.textContent()).trim();
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(
      await page.evaluate(() => globalThis.document.activeElement?.textContent),
      "Cancel",
    );
    // The confirmation stays in the Tab order, described by the refusal, and sends nothing
    // (finding 2935).
    await expectReachableReason(page, confirm, reason);
    // Exercise the submit guard separately from the button's disabled behavior.
    await confirm.dispatchEvent("click");
    await settlePageRequests(page);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.locator("dialog[open]").waitFor({ state: "detached" });
    // The row this viewer used stays, with the reason, instead of vanishing under them.
    const row = page.getByRole("region", { name: action + " Agent", exact: true });
    await row
      .getByRole("status")
      .getByText(/Your access does not include/)
      .waitFor();
    const control = row.getByRole("button", { name: action + " Agent", exact: true });
    assert.equal(await control.isDisabled(), true);
    // Focus returns to the row's control, which stays focusable and says why, as on the Agents
    // list (findings 2926, 2935).
    await page
      .waitForFunction(
        (name) => {
          const active = globalThis.document.activeElement;
          return (
            active?.closest("section")?.querySelector("h3")?.textContent === name &&
            active.getAttribute("aria-disabled") === "true"
          );
        },
        action + " Agent",
        { timeout: 3000 },
      )
      .catch(async (error) => {
        const active = await page.evaluate(() => globalThis.document.activeElement?.outerHTML);
        throw new Error(`focus is on ${active?.slice(0, 200)}`, { cause: error });
      });
    await expectReachableReason(page, control, reason);
    await page.unroute(permissionPath);
  }
});

test("a null revision-history rejection preserves the readable draft Configuration", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Rejected history", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Rejected History Agent",
    nativeValues("rejected-history"),
  );
  const { page }: { page: Page } = await newPage(t, fixture);
  await page.addInitScript((path: string) => {
    const originalFetch = globalThis.fetch.bind(globalThis);
    const target = new URL(path, globalThis.location.origin);
    let rejected = false;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, globalThis.location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (!rejected && method === "GET" && url.href === target.href) {
        rejected = true;
        // Inject a JS boundary rejection: falsy reasons must not look like empty history.
        return Promise.reject(null);
      }
      return originalFetch(input, init);
    };
  }, `/namespaces/${namespace.id}/agents/${agent.id}/revisions`);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByText(/Version history unavailable\./).waitFor({ state: "visible" });
  await page
    .locator(".configuration-draft-editor")
    .getByText("View native Configuration")
    .waitFor({ state: "visible" });
  assert.equal(await page.getByText(/No readable versions\./).count(), 0);
});

// A `null` passed to replaceChildren is painted as the text "null" (finding 1567).
test("the draft Configuration card paints no stray text beside its controls", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Configuration card", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Configuration Card Agent",
    nativeValues("card"),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Configuration Card Agent" }).waitFor();
  const card = page.locator(".configuration-draft-editor");
  const strayText = () =>
    card.evaluate((node) =>
      [...node.childNodes]
        .filter((child) => child.nodeType === child.TEXT_NODE)
        .map((child) => child.textContent),
    );

  await card.getByText("View native Configuration").waitFor();
  assert.deepEqual(await strayText(), []);

  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await card.getByText("View native Configuration").waitFor();
  assert.deepEqual(await strayText(), []);
});

const checkingAccess = "Checking access to the saved Credential Sources.";
const failedCheck =
  "Could not check access to the saved Credential Sources. Select Refresh to try again.";

const saveDenial = (id: string) =>
  `${AGENT_SOURCES_DENIED} Missing Credential Source operate on ${id}.`;
const deployDenial = (id: string) =>
  `Deploying needs Credential Source operate on ${id}, which your access does not include. Ask an Installation administrator to grant it.`;
const replaceHint = (id: string) =>
  `Your access does not include Credential Source operate on ${id} for Slack bot token.`;

type SourceReply = Pick<Response, "status" | "json"> | undefined;

async function openSlackSourceDraft(
  t: TestContext,
  denied?: "bot" | "update",
  {
    harnessId = "codex",
    repository = false,
    workspace = false,
  }: { harnessId?: "codex" | "openclaw"; repository?: boolean; workspace?: boolean } = {},
) {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Source refresh",
    repository ? repositoryFixtureOptions() : undefined,
  );
  if (harnessId === "openclaw") {
    const driver = new OCCPluginDriver();
    fixture.controller.registerDriver(driver);
    fixture.controller.selectDriver("plugin", driver.id);
  }
  const namespaceId = namespace.id;
  const app = (await enroll("App", "xapp")).source;
  const original = (await enroll("Original bot")).source;
  const replacement = (await enroll("Replacement bot")).source;
  const alternateApp = repository ? (await enroll("Alternate app", "xapp")).source : undefined;
  const agent = await fixture.createAgent(
    namespaceId,
    "Source permission Agent",
    nativeValues("source-permissions", { harnessId, channels: { slack: SOCKET_SLACK } }),
    {
      executionMode: "dedicated",
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        SLACK_BOT_TOKEN: { source: original.ref, delivery: { type: "env" } },
      },
    },
  );
  const deny = (resourceId: string) =>
    restrict(fixture.policy, "operate", "credential_source", { namespaceId, resourceId });
  if (denied === "bot") {
    deny(original.id);
  }
  if (denied === "update") {
    restrict(fixture.policy, "update", "agent", { namespaceId, resourceId: agent.id });
  }
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const root = `/namespaces/${namespaceId}`;
  const path = `${root}/agents/${agent.id}`;
  const configuration = `${root}/configurations/${agent.configurationId}`;
  const permissionPath = path + "/permissions";
  const permissions = fixture.origin + permissionPath;
  const hold = (url = permissions, method = "GET") =>
    holdRequests(t, page, url, { method, once: true, afterServer: true });
  const read = async (act: () => unknown) => {
    const [response] = await Promise.all([responseTo(page, "GET", permissions), act()]);
    return response;
  };
  async function expectAccess(answer: SourceReply, allowed: boolean) {
    assert.ok(answer);
    assert.equal(answer.status(), 200);
    const data = wireBody(fixture, AgentCallerPermissionsResponse, await answer.json()).data;
    assert.equal(data.update, denied !== "update");
    assert.equal(data.deploy, true);
    assert.equal(data.configurationRead, true);
    assert.equal(data.configurationUpdate, true);
    assert.equal(data.configurationSecretsOperate, allowed);
    assert.equal(data.agentSourcesOperate, allowed && denied !== "update");
    const keys = data.configurationSecretsOperateDeniedBindings;
    assert.deepEqual(keys, allowed ? [] : ["SLACK_BOT_TOKEN"]);
    return data;
  }

  async function savedConfiguration(response: SourceReply) {
    assert.ok(response);
    assert.equal(response.status(), 200);
    const saved = wireBody(fixture, ConfigurationResponse, await response.json()).data;
    assert.equal(saved.id, agent.configurationId);
    assert.equal(saved.namespaceId, namespaceId);
    assert.deepEqual(saved.secretBindings?.SLACK_APP_TOKEN?.source, app.ref);
    return saved;
  }

  await trackSettledFetches(page);
  const start = denied ? "plugins" : "credentials";
  const firstTab = workspace ? "workspace" : start;
  const url = detailUrl(fixture, namespaceId, agent.id, "draft", firstTab);
  await expectAccess(await read(() => login(page, fixture, url)), denied !== "bot");

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tab = (name: string) => page.getByRole("tab", { name, exact: true }).click();
  const auth = button("Save authentication source");
  const deploy = button("Deploy new version");
  const bot = page.getByLabel("Slack bot token", { exact: true });
  const channel = page.locator("form").filter({ has: bot });
  const receipt = channel.getByRole("status").filter({ hasText: CHANNEL_SECRETS_SAVED });
  async function holdBotSave() {
    await bot.selectOption(replacement.id);
    const patch = await hold(fixture.origin + configuration, "PATCH");
    await button("Save channel credentials").click();
    const saved = await savedConfiguration(await patch.requested);
    assert.equal(saved.generation, 2);
    assert.deepEqual(saved.secretBindings?.SLACK_BOT_TOKEN?.source, replacement.ref);
    return { saved, release: patch.release };
  }

  async function replaceBot(revoke = false) {
    const { saved, release } = await holdBotSave();
    // Revoke after OCC accepts the save but before the browser asks about the new binding.
    if (revoke) {
      deny(replacement.id);
    }
    release();
    await receipt.waitFor();
    return saved;
  }

  async function expectOnlySave() {
    await waitForIdleFetches(page, { except: permissionPath });
    await settlePageRequests(page);
    const writes = nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]);
    assert.deepEqual(writes, [["PATCH", configuration]]);
  }

  async function replaceAndHold(access: "allow" | "revoke" = "allow") {
    const answer = await hold();
    const saved = await replaceBot(access === "revoke");
    await expectAccess(await answer.requested, access === "allow");
    assert.equal(await settledFetches(page, permissionPath), 1);
    return { saved, release: answer.release };
  }

  return {
    ui: { page, tab, button, auth, deploy, bot, channel, receipt },
    fixture,
    agent,
    enroll,
    deny,
    requests,
    path,
    configuration,
    savedConfiguration,
    original: original.id,
    originalRef: original.ref,
    replacement: replacement.id,
    replacementRef: replacement.ref,
    alternateApp,
    holdBotSave,
    replaceBot,
    replaceAndHold,
    expectOnlySave,
    hold,
    read,
    expectAccess,
    permissions,
    settled: (count: number) => waitForSettledFetches(page, permissionPath, count),
    capabilities: () => pathRequests(requests, "GET", path + "/plugins/capabilities"),
  };
}

type SlackSourceDraft = Awaited<ReturnType<typeof openSlackSourceDraft>>;

async function changeBotInAnotherWindow(
  draft: SlackSourceDraft,
  saved: ConfigurationResponse["data"],
  source: SlackSourceDraft["replacementRef"],
) {
  const change = await draft.fixture.request("PATCH", draft.configuration, {
    body: {
      expectedGeneration: saved.generation,
      values: saved.values,
      secretBindings: {
        ...saved.secretBindings,
        SLACK_BOT_TOKEN: { source, delivery: { type: "env" } },
      },
    },
  });
  assert.equal(change.status, 200);
}

async function expectBlocked(draft: SlackSourceDraft, reason: string) {
  const { page, channel, button, bot, auth, deploy } = draft.ui;
  await expectNoText(page, /Credential Source operate on /, draft.expectOnlySave);
  await channel.getByText(reason, { exact: true }).waitFor();
  assert.equal(await bot.inputValue(), draft.replacement);
  assert.equal(await button("Save channel credentials").count(), 0);
  for (const control of [bot, auth, deploy]) {
    assert.equal(await control.isDisabled(), true);
    assert.equal(await accessibleDescription(control), reason);
  }
  // Implicit submission bypasses button activation.
  const form = page.locator("form").filter({ has: auth });
  await form.evaluate((node: HTMLFormElement) => node.requestSubmit());
}

async function expectRecovered(draft: SlackSourceDraft) {
  const { page, deploy, auth, bot } = draft.ui;
  for (const control of [deploy, auth, bot]) {
    await waitForEnabled(control);
  }
  assert.equal(await bot.inputValue(), draft.replacement);
  assert.equal(await page.getByText(failedCheck, { exact: true }).count(), 0);
  await expectNoText(page, /Credential Source operate on /, draft.expectOnlySave);
}

async function expectPluginSummary(page: Page, reason: string) {
  const plugins = page.getByRole("tabpanel", { name: "Plugins", exact: true });
  await plugins.getByText("No plugins are selected.", { exact: true }).waitFor();
  assert.equal(await plugins.getByText(reason, { exact: true }).isVisible(), true, reason);
  assert.equal(await plugins.getByLabel("Plugin selections JSON", { exact: true }).count(), 0);
  assert.equal(await plugins.getByRole("button", { name: "Save plugin selections" }).count(), 0);
}

const pluginEdit = JSON.stringify({ "codex-plugin:linear@openai-curated-remote": {} });

async function pluginEditor(page: Page) {
  const editor = page.getByLabel("Plugin selections JSON", { exact: true });
  await editor.waitFor({ state: "attached" });
  if (!(await editor.isVisible())) {
    await page.getByText("Plugin selections JSON", { exact: true }).click();
  }
  return editor;
}

test("a parked Plugins tab becomes editable after a denied Slack Source is replaced", async (t) => {
  const draft = await openSlackSourceDraft(t, "bot");
  const { page, tab, button, deploy, receipt } = draft.ui;
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  await expectPluginSummary(page, saveDenial(draft.original));
  assert.equal(await accessibleDescription(deploy), deployDenial(draft.original));
  await tab("Credentials");
  await page.getByText(replaceHint(draft.original)).waitFor();
  const { release } = await draft.replaceAndHold();
  assert.equal(await hasFocus(receipt), true);
  await expectBlocked(draft, checkingAccess);
  await tab("Plugins");
  await expectPluginSummary(page, checkingAccess);
  await expectNoText(page, /Credential Source operate on /, draft.expectOnlySave);
  assert.equal(await accessibleDescription(deploy), checkingAccess);
  assert.equal(await deploy.isDisabled(), true);
  assert.deepEqual(draft.capabilities(), []);
  release();

  await waitForEnabled(deploy);
  const editor = await pluginEditor(page);
  await editor.fill(pluginEdit);
  await waitForEnabled(button("Save plugin selections"));
  assert.equal(await page.getByText(checkingAccess, { exact: true }).count(), 0);
  await expectNoText(page, /Credential Source operate on /, () => draft.settled(2));
  await button("Discard changes").click();
  await tab("Credentials");
  await expectRecovered(draft);
});

test("Plugins keeps the Agent update denial while checking a saved Slack Source", async (t) => {
  const draft = await openSlackSourceDraft(t, "update");
  const { page, tab, deploy } = draft.ui;
  await expectPluginSummary(page, AGENT_UPDATE_DENIED);
  await tab("Credentials");
  const { release } = await draft.replaceAndHold();
  await tab("Plugins");
  await expectPluginSummary(page, AGENT_UPDATE_DENIED);
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  assert.equal(await accessibleDescription(deploy), checkingAccess);
  release();
  await draft.settled(2);
  await expectPluginSummary(page, AGENT_UPDATE_DENIED);
  await draft.expectOnlySave();
  assert.deepEqual(draft.capabilities(), []);
});

test("a late sharing denial closes Configure plugins and leaves it ready to reopen", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { fixture, agent } = draft;
  const { page, tab, button } = draft.ui;
  const configure = button("Configure plugins");
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const modal = dialog.and(page.locator(":modal:focus-within"));
  await tab("Plugins");
  await waitForEnabled(configure);
  await waitForIdleFetches(page);
  await tab("Access");
  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  await sharing.getByText("Current policy loaded.", { exact: true }).waitFor();

  // Refresh sharing can finish inside a picker that was opened after the check began.
  const denied = restrict(fixture.policy, "update", "agent", {
    namespaceId: agent.namespaceId,
    resourceId: agent.id,
  });
  const held = await draft.hold();
  try {
    await button("Refresh sharing").click();
    const answer = await held.requested;
    assert.ok(answer);
    assert.equal(answer.status(), 200);
    const { data } = wireBody(fixture, AgentCallerPermissionsResponse, await answer.json());
    assert.equal(data.update, false);
    await tab("Plugins");
    await configure.click();
    await modal.waitFor();
  } finally {
    held.release();
  }
  await expectPluginSummary(page, AGENT_UPDATE_DENIED);
  await nextFrames(page);
  const panel = page.getByRole("tabpanel", { name: "Plugins", exact: true });
  assert.equal(await panel.locator(":focus").filter({ hasText: AGENT_UPDATE_DENIED }).count(), 1);

  // A detached dialog can still be open when the same editor returns, without being modal.
  liftRestriction(fixture.policy, denied);
  const recheck = () => draft.read(() => refocusHeld(t, page));
  await tagView(page);
  await draft.expectAccess(await recheck(), true);
  assert.equal(await viewTag(page), "kept");
  await waitForEnabled(configure);
  const openBeforeEnter = await page.locator("dialog[open]").count();
  await configure.press("Enter");
  await nextFrames(page);
  assert.deepEqual(await page.pageErrors(), []);
  assert.equal(openBeforeEnter, 0, "Restoring access should leave the picker closed");
  await modal.waitFor();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await nextFrames(page);
  assert.equal(await hasFocus(configure), true);

  // An open dialog suppresses foreground checks.
  await draft.expectAccess(await recheck(), true);
  await settlePageRequests(page);
  assert.deepEqual(nonAuthWriteRequests(draft.requests), []);
});

test("Namespace plugin import stays available during a Source check", async (t) => {
  const draft = await openSlackSourceDraft(t, "bot", { harnessId: "openclaw" });
  const { page, tab, button } = draft.ui;
  const toggle = page.getByText("Import plugin", { exact: true });
  await toggle.waitFor();
  await tab("Credentials");
  const { release } = await draft.replaceAndHold();
  await tab("Plugins");
  await expectPluginSummary(page, checkingAccess);
  await toggle.click();
  await button("Preview package").waitFor();
  release();
  await draft.settled(2);
  await button("Save plugin selections").waitFor();
  assert.equal(await button("Preview package").isVisible(), true);
  await draft.expectOnlySave();
});

test("a late allow for the previous Slack Source cannot override a replacement check", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { page, tab, button, bot, auth, deploy } = draft.ui;
  await tab("Access");
  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  await sharing.getByText("Current policy loaded.", { exact: true }).waitFor();
  const previous = await draft.hold();
  await button("Refresh sharing").click();
  await draft.expectAccess(await previous.requested, true);
  await tab("Credentials");
  const { release } = await draft.replaceAndHold("revoke");
  assert.equal(await deploy.isDisabled(), true);
  // Deliver the old allow and let the page consume it while the current denial is still held.
  await draft.expectAccess(await draft.read(previous.release), true);
  await draft.settled(2);
  await expectBlocked(draft, checkingAccess);
  release();
  await page.getByText(replaceHint(draft.replacement)).waitFor();
  const reason = saveDenial(draft.replacement);
  assert.equal(await accessibleDescription(auth), reason);
  await expectReachableReason(page, deploy, deployDenial(draft.replacement));
  await tab("Configuration");
  const mode = page.getByRole("button", {
    name: /^Turn (on|off) managed mode for next deployment$/,
  });
  // Managed mode also describes what changing it would allow.
  const description = await accessibleDescription(mode);
  assert.ok(description.includes(reason), description);
  await expectReachableReason(page, mode, description);
  // A clean proxy form already disables Save. Its URL must also refuse edits.
  assert.equal(await page.getByLabel("Network proxy URL", { exact: true }).isDisabled(), true);
  await expectReachableReason(page, button("Save Network proxy for next deployment"), reason);
  await tab("Credentials");
  await bot.selectOption(draft.original);
  await waitForEnabled(button("Save channel credentials"));
  await draft.expectOnlySave();
});

async function addFirstRepository({ fixture, agent }: SlackSourceDraft) {
  const { namespaceId, configurationId } = agent;
  const driver = repositoryPolicyDriver([
    {
      repositoryRef: "app",
      repositoryId: "800",
      repository: "example/app",
      namespaces: [
        {
          namespaceId,
          profiles: ["github-repository"],
          permissions: { metadata: "read", contents: "write" },
        },
      ],
    },
  ]);
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("repo", driver.id);
  await fixture.updateAgent(namespaceId, agent.id, {
    configurationId,
    repositoryAccess: {
      defaultProfile: "git-read",
      repositories: [{ repositoryRef: "app", profile: "github-repository" }],
    },
  });
}

async function reloadSlackSource(t: TestContext, sequence: "single" | "overlap") {
  const draft = await openSlackSourceDraft(t, undefined, { repository: true });
  const { fixture, agent, configuration, requests } = draft;
  const { page, button, bot, channel, auth, deploy } = draft.ui;
  await waitForInputValue(bot, draft.original);
  await waitForEnabled(bot);
  // Give the original form a real edit. A clean form already refuses implicit submission.
  assert.ok(draft.alternateApp);
  const app = page.getByLabel("Slack app token", { exact: true });
  await app.selectOption(draft.alternateApp.id);
  await waitForEnabled(button("Save channel credentials"));

  // Adding the first repository makes Reload check policy after reading permissions,
  // while the original form still shows the bot that another editor just replaced.
  await addFirstRepository(draft);
  const before = await fixture.request("GET", configuration);
  assert.equal(before.status, 200);
  const saved = wireBody(fixture, ConfigurationResponse, before.body).data;
  await changeBotInAnotherWindow(draft, saved, draft.replacementRef);
  draft.deny(draft.replacement);

  const configurationUrl = fixture.origin + configuration;
  const earlier = sequence === "overlap" ? await draft.hold(configurationUrl) : null;
  const policyPath = draft.path + "/sandbox-policy/networking";
  const policy = await draft.hold(fixture.origin + policyPath);
  try {
    if (earlier) {
      await button("Reload direct API credentials").click();
      assert.ok(await earlier.requested);
    }
    const [snapshot, answer, held] = await Promise.all([
      responseTo(page, "GET", configurationUrl),
      draft.read(() => button("Reload authentication source").click()),
      policy.requested,
    ]);
    const seen = await draft.savedConfiguration(snapshot);
    assert.equal(seen.generation, saved.generation + 1);
    assert.deepEqual(seen.secretBindings?.SLACK_BOT_TOKEN?.source, draft.replacementRef);
    assert.equal((await draft.expectAccess(answer, false)).sandboxPolicyRead, true);
    assert.ok(held);
    assert.equal(held.status(), 200);
    const view = wireBody(fixture, SandboxPolicyViewResponse, await held.json()).data;
    assert.equal(view.policy.agentId, agent.id);
    assert.equal(view.policy.namespaceId, agent.namespaceId);
    await draft.settled(2);
    if (earlier) {
      // Both Reloads read the same draft. Deliver the older reply while the newer
      // one waits for policy. It must leave the newer editor able to replace the bot.
      const late = responseTo(page, "GET", configurationUrl);
      earlier.release();
      const previous = await draft.savedConfiguration(await late);
      assert.equal(previous.generation, seen.generation);
      assert.deepEqual(previous.secretBindings, seen.secretBindings);
      await waitForIdleFetches(page, { except: policyPath });
    }
    assert.equal(await page.getByRole("tab", { name: "Plugins", exact: true }).isDisabled(), true);
    assert.equal(await bot.isVisible(), true);
    assert.equal(await bot.inputValue(), draft.original);
    assert.equal(await app.inputValue(), draft.alternateApp.id);
    assert.deepEqual(await channel.getByText(/Credential Source operate on /).allInnerTexts(), []);
    for (const control of [bot, app, auth, deploy]) {
      assert.equal(await control.isDisabled(), true);
    }
    const save = channel.getByRole("button", { name: "Save channel credentials", disabled: false });
    assert.equal(await save.count(), 0);
    const reads = pathRequests(requests, "GET", configuration).length;
    await channel.evaluate((node: HTMLFormElement) => node.requestSubmit());
    await waitForIdleFetches(page, { except: policyPath });
    await settlePageRequests(page);
    assert.equal(pathRequests(requests, "GET", configuration).length, reads);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  } finally {
    earlier?.release();
    policy.release();
  }

  await waitForInputValue(bot, draft.replacement);
  await waitForIdleFetches(page);
  await waitForEnabled(page.getByRole("tab", { name: "Plugins", exact: true }));
  await waitForEnabled(bot);
  assert.equal(await hasFocus(button("Reload authentication source")), true);
  await channel.getByText(replaceHint(draft.replacement)).waitFor();
  assert.equal(await page.getByText(`Credential Source operate on ${draft.original}`).count(), 0);
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(await accessibleDescription(deploy), deployDenial(draft.replacement));
  await bot.selectOption(draft.original);
  await waitForEnabled(button("Save channel credentials"));
  await waitForIdleFetches(page);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
}

test("Reload keeps a new Slack denial off the previous bot while reading policy", (t) =>
  reloadSlackSource(t, "single"));

test("Overlapping Reloads keep the denied Slack bot replaceable", (t) =>
  reloadSlackSource(t, "overlap"));

test("a late Slack save keeps plugin edits when a different bot is denied", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { page, tab, button, receipt, channel, auth, deploy } = draft.ui;
  const current = (await draft.enroll("Concurrent bot")).source;
  await tab("Plugins");
  const editor = await pluginEditor(page);
  await editor.fill(pluginEdit);
  await waitForEnabled(button("Save plugin selections"));
  await tab("Credentials");

  // OCC has saved the replacement. Another window rebinds the same key before its receipt arrives.
  const { saved, release } = await draft.holdBotSave();
  await changeBotInAnotherWindow(draft, saved, current.ref);
  const denied = draft.deny(current.id);
  await draft.expectAccess(await draft.read(release), false);
  await draft.settled(2);
  await receipt.waitFor();
  await expectBlocked(draft, failedCheck);
  await tab("Plugins");
  await expectPluginSummary(page, failedCheck);
  await tab("Credentials");

  const refresh = () => draft.read(() => button("Refresh").click());
  await draft.expectAccess(await refresh(), false);
  await channel.getByText(replaceHint(current.id)).waitFor();
  assert.equal(await accessibleDescription(auth), saveDenial(current.id));
  assert.equal(await accessibleDescription(deploy), deployDenial(current.id));
  liftRestriction(draft.fixture.policy, denied);
  await draft.expectAccess(await refresh(), true);
  await waitForEnabled(auth);
  await tab("Plugins");
  const restored = await pluginEditor(page);
  assert.equal(await restored.inputValue(), pluginEdit);
  await waitForEnabled(button("Save plugin selections"));
  await button("Discard changes").click();
  await waitForEnabled(deploy);
  await draft.expectOnlySave();
});

async function holdChannelsRefresh(
  t: TestContext,
  original: "allow" | "deny",
  retryAfterOutage = false,
) {
  const originalAllowed = original === "allow";
  const draft = await openSlackSourceDraft(t);
  const { page, tab, button, bot, deploy } = draft.ui;
  await waitForShownInputValue(bot, draft.original);
  await waitForEnabled(deploy);
  if (!originalAllowed) {
    await tab("Plugins");
    const editor = await pluginEditor(page);
    await editor.fill(pluginEdit);
    await waitForEnabled(button("Save plugin selections"));
  }
  if (retryAfterOutage) {
    await tab("Credentials");
    await draft.fixture.withIamOutage(
      ({ action, resource }) =>
        action === "delete" && resource.kind === "agent" && resource.id === draft.agent.id,
      async () => {
        assert.equal((await draft.read(draft.replaceBot)).status(), 503);
      },
    );
    await expectBlocked(draft, failedCheck);
  }
  await tab("Channels");
  await waitForIdleFetches(page);
  await tagView(page);
  const { fixture, configuration, requests } = draft;
  if (retryAfterOutage) {
    // The browser knows the replacement, but the opening answer will describe
    // the original bot. Restore the replacement before releasing that answer.
    const latest = await fixture.request("GET", configuration);
    assert.equal(latest.status, 200);
    const bound = wireBody(fixture, ConfigurationResponse, latest.body).data;
    assert.deepEqual(bound.secretBindings?.SLACK_BOT_TOKEN?.source, draft.replacementRef);
    await changeBotInAnotherWindow(draft, bound, draft.originalRef);
  }
  const before = await fixture.request("GET", configuration);
  assert.equal(before.status, 200);
  const saved = wireBody(fixture, ConfigurationResponse, before.body).data;
  assert.deepEqual(saved.secretBindings?.SLACK_BOT_TOKEN?.source, draft.originalRef);

  // Channels waits for the opening permission answer before requesting the draft.
  const reads = () => pathRequests(requests, "GET", configuration).length;
  const previous = reads();
  const denial = originalAllowed ? undefined : draft.deny(draft.original);
  const opening = await draft.hold();
  await button("Refresh").click();
  await draft.expectAccess(await opening.requested, originalAllowed);
  async function release() {
    assert.equal(reads(), previous);
    const [response, answer] = await Promise.all([
      responseTo(page, "GET", fixture.origin + configuration),
      draft.read(opening.release),
    ]);
    await draft.expectAccess(answer, originalAllowed);
    const shown = await draft.savedConfiguration(response);
    await taggedView(page).waitFor({ state: "detached" });
    return shown;
  }
  return { draft, saved, denial, release };
}

async function refreshReplacedBot(
  t: TestContext,
  replacement: "allow" | "deny",
  retryAfterOutage = false,
) {
  const replacementAllowed = replacement === "allow";
  // Leave Deploy free of unsaved edits in the stale grant case.
  const original = replacementAllowed ? "deny" : "allow";
  const { draft, saved, release } = await holdChannelsRefresh(t, original, retryAfterOutage);
  const { page, tab, button, deploy, bot, auth } = draft.ui;
  await changeBotInAnotherWindow(draft, saved, draft.replacementRef);
  if (!replacementAllowed) {
    draft.deny(draft.replacement);
  }
  const current = await draft.hold();
  const shown = await release();
  assert.equal(shown.generation, saved.generation + 1);
  assert.deepEqual(shown.secretBindings?.SLACK_BOT_TOKEN?.source, draft.replacementRef);

  // The opening answer names only the key. Neither its denial nor its grant applies here.
  await page
    .locator(settledView)
    .getByRole("tab", { name: "Channels", exact: true, selected: true })
    .waitFor();
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(await accessibleDescription(deploy), checkingAccess);
  await draft.expectAccess(await current.requested, replacementAllowed);
  await tab("Plugins");
  await expectPluginSummary(page, checkingAccess);
  await tab("Credentials");
  await waitForShownInputValue(bot, draft.replacement);
  assert.equal(await auth.isDisabled(), true);
  assert.equal(await accessibleDescription(auth), checkingAccess);
  await expectNoText(page, /Credential Source operate on /, () =>
    draft.settled(retryAfterOutage ? 3 : 2),
  );

  const [verified, answer] = await Promise.all([
    responseTo(page, "GET", draft.fixture.origin + draft.configuration),
    draft.read(current.release),
  ]);
  await draft.expectAccess(answer, replacementAllowed);
  const confirmed = await draft.savedConfiguration(verified);
  assert.equal(confirmed.generation, shown.generation);
  assert.deepEqual(confirmed.secretBindings, shown.secretBindings);
  if (replacementAllowed) {
    await waitForEnabled(auth);
    await expectNoText(page, /Credential Source operate on /, () =>
      draft.settled(retryAfterOutage ? 4 : 3),
    );
    await tab("Plugins");
    const restored = await pluginEditor(page);
    assert.equal(await restored.inputValue(), pluginEdit);
    await waitForEnabled(button("Save plugin selections"));
    await button("Discard changes").click();
    await waitForEnabled(deploy);
  } else {
    await page.getByText(replaceHint(draft.replacement)).waitFor();
    assert.equal(await accessibleDescription(auth), saveDenial(draft.replacement));
    assert.equal(await deploy.isDisabled(), true);
    assert.equal(await accessibleDescription(deploy), deployDenial(draft.replacement));
  }
  await waitForIdleFetches(page);
  if (retryAfterOutage) {
    await draft.expectOnlySave();
  } else {
    assert.deepEqual(nonAuthWriteRequests(draft.requests), []);
  }
}

test("Channels Refresh keeps plugin edits when a denied Slack bot is replaced", (t) =>
  refreshReplacedBot(t, "allow"));

test("Channels Refresh cannot use an earlier grant for a replacement Slack bot", (t) =>
  refreshReplacedBot(t, "deny"));

test("Channels Refresh rejects an intervening denial after a failed Slack check", (t) =>
  refreshReplacedBot(t, "allow", true));

test("Channels Refresh can confirm a denial for the same Slack bot", async (t) => {
  const { draft, saved, denial, release } = await holdChannelsRefresh(t, "deny");
  const { page, tab, button, deploy } = draft.ui;
  const shown = await release();
  assert.equal(shown.generation, saved.generation);
  assert.deepEqual(shown.secretBindings, saved.secretBindings);
  await tab("Plugins");
  await expectPluginSummary(page, saveDenial(draft.original));
  assert.equal(await accessibleDescription(deploy), deployDenial(draft.original));
  assert.ok(denial);
  liftRestriction(draft.fixture.policy, denial);
  await draft.expectAccess(await draft.read(() => button("Refresh").click()), true);
  const editor = await pluginEditor(page);
  assert.equal(await editor.inputValue(), "{}");
  await waitForEnabled(deploy);
  await waitForIdleFetches(page);
  assert.deepEqual(nonAuthWriteRequests(draft.requests), []);
});

test("refocus cannot apply a Slack denial to a bot replaced after its snapshot", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { page, auth } = draft.ui;
  const current = (await draft.enroll("Concurrent bot")).source;
  const saved = await draft.replaceBot();
  await waitForEnabled(auth);
  await waitForIdleFetches(page);
  await tagView(page);

  // Hold the real refocus snapshot until its binding is stale, before OCC checks permissions.
  const snapshot = await draft.hold(draft.fixture.origin + draft.configuration);
  async function rebind() {
    try {
      const before = await draft.savedConfiguration(await snapshot.requested);
      assert.equal(before.generation, saved.generation);
      assert.deepEqual(before.secretBindings, saved.secretBindings);
      await changeBotInAnotherWindow(draft, saved, current.ref);
      draft.deny(current.id);
    } finally {
      snapshot.release();
    }
  }
  const [answer] = await Promise.all([draft.read(() => refocusHeld(t, page)), rebind()]);
  await draft.expectAccess(answer, false);
  assert.equal(await viewTag(page), "kept");
  await expectBlocked(draft, failedCheck);
  await draft.expectOnlySave();
});

async function recheckChangedSlackBot(
  t: TestContext,
  from: "Credentials" | "Workspace files" | "Access",
  currentAccess: "allow" | "deny",
) {
  const draft = await openSlackSourceDraft(t);
  const { page, tab, button, auth, bot, deploy } = draft.ui;
  const { fixture, configuration } = draft;
  const current = (await draft.enroll("Concurrent bot")).source;
  await tab("Plugins");
  const editor = await pluginEditor(page);
  await editor.fill(pluginEdit);
  await waitForEnabled(button("Save plugin selections"));
  await tab("Credentials");
  const allowCurrent = currentAccess === "allow";
  const { saved, release } = await draft.replaceAndHold(allowCurrent ? "revoke" : "allow");
  if (from !== "Credentials") {
    await tab(from);
    await page.getByRole("tab", { name: from, selected: true }).waitFor();
    await tagView(page);
  }

  if (from === "Access") {
    const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
    await sharing.getByText("Current policy loaded.", { exact: true }).waitFor();
  }

  // A second editor changes the same key while the first permission answer is in flight.
  await changeBotInAnotherWindow(draft, saved, current.ref);
  const denied = allowCurrent ? undefined : draft.deny(current.id);

  async function observeCurrent(act: () => Promise<void>, allowed: boolean) {
    const [snapshot, answer] = await Promise.all([
      responseTo(page, "GET", fixture.origin + configuration),
      draft.read(act),
    ]);
    const seen = await draft.savedConfiguration(snapshot);
    assert.equal(seen.generation, saved.generation + 1);
    assert.deepEqual(seen.secretBindings?.SLACK_BOT_TOKEN?.source, current.ref);
    await draft.expectAccess(answer, allowed);
  }

  async function expectMismatch(count: number) {
    await draft.settled(count);
    await expectNoText(page, /Credential Source operate on /, draft.expectOnlySave);
    assert.equal(await bot.inputValue(), draft.replacement);
    assert.equal(await bot.isDisabled(), true);
    assert.equal(await auth.isDisabled(), true);
    assert.match(await accessibleDescription(auth), /Refresh/);
    assert.equal(await button("Save channel credentials").count(), 0);
    assert.equal(await deploy.isDisabled(), true);
  }

  if (from === "Access") {
    const answer = await draft.read(() => button("Refresh sharing").click());
    await draft.expectAccess(answer, allowCurrent);
    await draft.expectOnlySave();
  } else {
    await observeCurrent(() => refocusHeld(t, page), allowCurrent);
  }
  if (from !== "Credentials") {
    assert.equal(await viewTag(page), "kept");
    await tab("Credentials");
  }
  await expectMismatch(2);
  await draft.expectAccess(await draft.read(release), !allowCurrent);
  await expectMismatch(3);

  if (from !== "Credentials") {
    // Opening Plugins with a stale refusal could discard the edit.
    await tab("Plugins");
    await expectPluginSummary(page, failedCheck);
    await tab("Credentials");
  }
  if (denied) {
    liftRestriction(fixture.policy, denied);
  }
  await observeCurrent(() => button("Refresh").click(), true);
  await waitForInputValue(bot, current.id);
  await waitForEnabled(bot);
  await waitForEnabled(auth);
  await tab("Plugins");
  const restored = await pluginEditor(page);
  assert.equal(await restored.inputValue(), pluginEdit);
  await waitForEnabled(button("Save plugin selections"));
  await button("Discard changes").click();
  await waitForEnabled(deploy);
  await draft.expectOnlySave();
}

test("refocus keeps a newer Slack denial separate from the displayed bot", (t) =>
  recheckChangedSlackBot(t, "Credentials", "deny"));

test("Workspace refocus keeps a new Slack denial off the parked bot despite a late allow", (t) =>
  recheckChangedSlackBot(t, "Workspace files", "deny"));

test("Workspace refocus cannot enable the parked Slack bot or apply its late denial", (t) =>
  recheckChangedSlackBot(t, "Workspace files", "allow"));

test("Refresh sharing keeps a new denial off the parked Slack bot despite a late allow", (t) =>
  recheckChangedSlackBot(t, "Access", "deny"));

test("Refresh sharing cannot enable the parked Slack bot or apply its late denial", (t) =>
  recheckChangedSlackBot(t, "Access", "allow"));

test("Refresh sharing can confirm a denial for the same saved Slack bot", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { page, tab, button, auth } = draft.ui;
  const { release } = await draft.replaceAndHold();
  await tab("Access");
  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  await sharing.getByText("Current policy loaded.", { exact: true }).waitFor();
  draft.deny(draft.replacement);
  await draft.expectAccess(await draft.read(() => button("Refresh sharing").click()), false);
  await tab("Credentials");
  await page.getByText(replaceHint(draft.replacement)).waitFor();
  await draft.expectAccess(await draft.read(release), true);
  await draft.settled(3);
  assert.equal(await accessibleDescription(auth), saveDenial(draft.replacement));
  await draft.expectOnlySave();
});

test("Credentials checks fresh access on first entry from Workspace", async (t) => {
  const draft = await openSlackSourceDraft(t, "bot", { workspace: true });
  const { page, tab, bot, auth, deploy } = draft.ui;
  const { fixture, configuration, requests } = draft;
  await page
    .locator(settledView)
    .getByRole("tab", { name: "Workspace files", exact: true, selected: true })
    .waitFor({ state: "visible" });
  await tagView(page);
  await draft.expectAccess(await draft.read(() => refocusHeld(t, page)), false);
  assert.deepEqual(pathRequests(requests, "GET", configuration), []);

  // The denied key now belongs to an allowed Source. Workspace has never seen either map.
  const before = await fixture.request("GET", configuration);
  assert.equal(before.status, 200);
  const saved = wireBody(fixture, ConfigurationResponse, before.body).data;
  await changeBotInAnotherWindow(draft, saved, draft.replacementRef);
  await draft.expectAccess(await draft.read(() => tab("Credentials")), true);
  await waitForInputValue(bot, draft.replacement);
  assert.equal(await viewTag(page), "kept");
  await expectNoText(page, /Credential Source operate on /, () => waitForIdleFetches(page));
  await waitForEnabled(auth);
  await waitForEnabled(deploy);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("Refresh keeps a saved Slack Source blocked after a second failed check", async (t) => {
  const draft = await openSlackSourceDraft(t);
  const { page, auth, deploy, bot, button, receipt } = draft.ui;
  await waitForEnabled(deploy);
  await draft.fixture.withIamOutage(
    ({ action, resource }) =>
      action === "delete" && resource.kind === "agent" && resource.id === draft.agent.id,
    async () => {
      assert.equal((await draft.read(draft.replaceBot)).status(), 503);
    },
  );
  await expectBlocked(draft, failedCheck);
  await receipt.waitFor();
  for (const control of [bot, auth, deploy]) {
    await expectReachableReason(page, control, failedCheck);
  }

  // The first Refresh rebuilds Credentials. A malformed success must keep the restriction.
  await page.route(
    draft.permissions,
    (route) =>
      fulfillPatchedJson(route, AgentCallerPermissionsResponse, (body) => ({
        ...body,
        data: { ...body.data, configurationSecretsOperateDeniedBindings: null },
      })),
    { times: 1 },
  );
  const refresh = () => button("Refresh").click();
  await tagView(page);
  const malformed = await draft.read(refresh);
  assert.equal(malformed.status(), 200);
  const data = object(object(await malformed.json()).data);
  assert.equal(data.agentSourcesOperate, true);
  assert.equal(data.configurationSecretsOperateDeniedBindings, null);
  await taggedView(page).waitFor({ state: "detached" });
  await expectBlocked(draft, failedCheck);
  await draft.expectOnlySave();
  await draft.expectAccess(await draft.read(refresh), true);
  await expectRecovered(draft);
});
