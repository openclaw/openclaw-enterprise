import {
  enterModelCredential,
  focusedDescription,
  focusedText,
  LIVE_BUTTON,
  openCreateTab,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import test, { type TestContext } from "node:test";
import {
  OpenClawController,
  type PlatformStateStore,
  type NamespaceLifecycleBinding,
} from "../../packages/occ/src/index.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import type { OpenShellProviderResponse } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { openShellWorkspaceProtocol } from "../helpers/openshell-workspace-protocol.ts";
import { loadedProxyInstallation } from "../helpers/loaded-proxy-installation.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import type { Locator, Page, Response } from "playwright";
import type { SandboxPolicyViewWire } from "../../packages/contracts/src/api/sandbox-policy.ts";
import type {
  Agent,
  AgentRevision,
  Configuration,
  Namespace,
  Permission,
  RepositoryAccess,
  RepositoryOptionListResponse,
  ResourceKind,
  ComputeDriver,
  SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { bindGitHubApp } from "../../apps/controller/src/composition/token-service.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import { sharedRsaKeyPair } from "../fixtures/repository-credentials/shared-keys.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import {
  createConsoleAppFixture,
  backendFixtures,
  denialsDuring,
} from "../helpers/console-app.mjs";
import { createConsoleRepositoryLaunchFixture } from "../helpers/console-repository-launch.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  routeFailedDeployment,
  accessibleDescription,
  accessBindingPostRequests,
  AGENT_READ,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  hasFocus,
  holdRequests,
  login,
  loginThroughForm,
  MEMBER_WRITE,
  memberWriteWithout,
  nativeValues,
  newPage,
  nextFrames,
  pathRequests,
  recordFocusTrail,
  repositoryCheckbox,
  setSlackSelection,
  settlePageRequests,
  stopFocusTrail,
  waitForCondition,
  waitForEnabled,
  waitForInputValue,
  writeRequests,
} from "./console-agents-browser-helpers.ts";

import {
  createRepositoryLaunchFixture,
  withholdPermissionSummary,
} from "./console-agents-test-support.ts";
import { responseTo } from "./console-action-helpers.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { createPolicyConsole } from "./console-sandbox-policy-fixture.ts";
import {
  AGENT_SAVE_DENIED,
  agentPrincipalDenied,
  callerDenied,
  CHANNEL_SECRETS_CONFIGURATION_CHANGED,
  DEPENDENCY_UNAVAILABLE,
  GENERIC_DENIAL,
  NAMESPACE_NOT_READY,
  READ_UNAVAILABLE,
  REPOSITORY_EDITS_PENDING,
  RESOURCE_CONFLICT,
  notIncluded,
  POLICY_EDITING_SETTING_REFUSED,
  GRANT_EXCEEDS_CEILING,
  MODEL_CREDENTIAL_REJECTED_RECORDED,
  NO_SANDBOX_DRIVER_NETWORK_POLICY,
} from "../helpers/refusal-text.mjs";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

// Legacy resource fields enter the suite as unknown; the checks below narrow them.
type NamespaceFixture = {
  fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>;
  namespace: unknown;
};

type PolicyConsoleFixture = Omit<
  Awaited<ReturnType<typeof createPolicyConsole>>,
  "namespace" | "agent"
> & { namespace: unknown; agent: unknown };

type RepositoryConsoleFixture = Omit<
  Awaited<ReturnType<typeof createConsoleRepositoryLaunchFixture>>,
  "namespace" | "modelSource"
> & { namespace: unknown; modelSource: unknown };

// Legacy fixtures return untyped JSON. Check only the fields these scenarios consume.
function record(value: unknown): Record<string, unknown> {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    typeof input === "object" && input !== null && !Array.isArray(input);
  assert.ok(isRecord(value));
  return value;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

function items(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function resource(value: unknown): Pick<Namespace, "id"> {
  const data = record(value);
  return { id: text(data.id) };
}

function policyFields(value: unknown): Pick<SandboxPolicyViewWire["policy"], "version"> & {
  additions: unknown[];
  application: unknown;
} {
  const data = record(value);
  assert.ok(typeof data.version === "number");
  return { version: data.version, additions: items(data.additions), application: data.application };
}

function checkedController(value: unknown): OpenClawController {
  assert.ok(value instanceof OpenClawController);
  return value;
}

function configurationFields(
  value: unknown,
): Pick<Configuration, "id"> & { secretBindings: unknown } {
  const data = record(value);
  return { id: text(data.id), secretBindings: data.secretBindings };
}

function revisionFields(value: unknown): Pick<AgentRevision, "id" | "revision"> {
  const data = record(value);
  assert.ok(typeof data.revision === "number");
  return { id: text(data.id), revision: data.revision };
}

function agentFields(value: unknown): Pick<
  Agent,
  "id" | "name" | "namespaceId" | "configurationId" | "servicePrincipalId"
> & {
  harnessAuth: unknown;
} {
  const data = record(value);
  return {
    id: text(data.id),
    name: text(data.name),
    namespaceId: text(data.namespaceId),
    configurationId: text(data.configurationId),
    servicePrincipalId: text(data.servicePrincipalId),
    harnessAuth: data.harnessAuth,
  };
}

function sourceFields(value: unknown): { id: string } {
  const data = record(value);
  const ref = record(data.ref);
  assert.equal(ref.kind, "credential_source");
  assert.equal(ref.id, data.id);
  return { id: text(data.id) };
}

for (const width of [1440, 390]) {
  test(`Agent policy keyboard focus follows added and removed port ranges at ${width}px`, async (t) => {
    const {
      fixture,
      namespace: rawNamespace,
      agent: rawAgent,
      base,
    }: PolicyConsoleFixture = await createPolicyConsole(t, [
      {
        id: "policy-focus-control",
        binary: "/usr/bin/python3.11",
        host: "example.org",
        ports: [{ from: 443, to: 443 }],
      },
    ]);
    const namespace = resource(rawNamespace);
    const agent = agentFields(rawAgent);
    const original = await fixture.request("GET", base);
    assert.equal(original.status, 200);
    const { page } = await newPage(t, fixture, {
      context: { viewport: { width, height: 844 } },
    });
    await loginThroughForm(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "policy").href,
    );
    const requests = apiRequests(page, fixture.origin);
    function isFocused(control: Locator) {
      return control.evaluate((node) => node === document.activeElement);
    }

    // Reach controls through native Tab navigation; a missing focus repair must fail
    // immediately after activation, before navigation can conceal the lost focus.
    async function tabTo(control: Locator) {
      await control.waitFor();
      for (let step = 0; step < 64; step += 1) {
        if (await isFocused(control)) {
          return;
        }
        await page.keyboard.press("Tab");
      }
      assert.fail("The policy control was not reachable with Tab");
    }
    await tabTo(page.getByRole("button", { name: "Manage rules", exact: true }));
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await tabTo(dialog.getByRole("button", { name: "Add rule", exact: true }));
    await page.keyboard.press("Enter");
    const executable = dialog.getByRole("textbox", { name: "Executable path", exact: true });
    assert.equal(await isFocused(executable), true, "Add rule focuses Executable path");
    const add = dialog.getByRole("button", { name: "Add Port ranges", exact: true });
    const starts = dialog.getByRole("spinbutton", { name: "Start port", exact: true });
    const ends = dialog.getByRole("spinbutton", { name: "End port", exact: true });
    await tabTo(add);
    await page.keyboard.press("Enter");
    assert.equal(await starts.count(), 1);
    assert.equal(await isFocused(starts.first()), true, "first Add focuses the new range");
    // Typing already preserves focus; structural edits must not change that path.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("443");
    assert.equal(await starts.first().inputValue(), "443");
    assert.equal(await isFocused(starts.first()), true);
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(ends.first()), true);
    await tabTo(add);
    await page.keyboard.press("Space");
    assert.equal(await starts.count(), 2);
    assert.equal(await isFocused(starts.nth(1)), true, "second Add focuses the new range");
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(ends.nth(1)), true);
    await tabTo(dialog.getByRole("button", { name: "Remove Port ranges 1", exact: true }));
    await page.keyboard.press("Enter");
    assert.equal(await starts.count(), 1);
    assert.equal(await starts.first().inputValue(), "1", "the next range survives removal");
    assert.equal(await isFocused(starts.first()), true, "Remove focuses the next range");
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(ends.first()), true);
    // Removing the last of two ranges selects the preceding range instead.
    await tabTo(add);
    await page.keyboard.press("Enter");
    await tabTo(dialog.getByRole("button", { name: "Remove Port ranges 2", exact: true }));
    await page.keyboard.press("Space");
    assert.equal(await starts.count(), 1);
    assert.equal(await isFocused(starts.first()), true, "Remove last focuses the previous range");
    assert.equal(
      await dialog.getByRole("button", { name: "Remove Port ranges 1", exact: true }).isDisabled(),
      true,
      "the real schema requires at least one range",
    );
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(ends.first()), true);
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(add), true, "Tab skips the disabled minimum-range removal");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(
      requests.filter(({ method, path }) => path.startsWith(base) && method !== "GET"),
      [],
      "the focus journey neither previews nor saves nor applies policy",
    );
    const unchanged = await fixture.request("GET", base);
    assert.equal(unchanged.status, 200);
    assert.deepEqual(record(unchanged.data).policy, record(original.data).policy);
  });
}

test("Agent policy ceiling rejection is announced in view and preserves unsaved additions", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  // No operator ceiling delegates access. The actual OCC admission path must reject the preview;
  // no response interception or provider behavior is substituted for that decision.
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1440, height: 600 } },
  });
  // Through the sign-in form: a cold deep link to a draft's tab keeps its Namespace, revision
  // and tab across password sign-in.
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "policy");
  await loginThroughForm(page, fixture, url.href);
  await page.waitForURL(url.href);
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page.getByRole("button", { name: "Back to rules", exact: true }).click();
  await page.getByLabel("Actions for network rule 1", { exact: true }).click();
  await page.getByRole("button", { name: "Remove rule", exact: true }).click();
  assert.equal(
    await page.getByRole("textbox", { name: "Executable path", exact: true }).count(),
    0,
  );
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Executable path", exact: true })
    .fill("/usr/bin/python3.11");
  await page
    .getByRole("textbox", { name: "Destination hostname", exact: true })
    .fill("outside.example.org");
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill("outside");
  await page.getByRole("button", { name: "Add Port ranges", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Start port", exact: true }).fill("443");
  await page.getByRole("spinbutton", { name: "End port", exact: true }).fill("443");
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`${base}/validate`),
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  assert.equal(pathRequests(requests, "PUT", base).length, 0, "proposing rules does not save");
  assert.equal(pathRequests(requests, "POST", `${base}/apply`).length, 0);
  assert.equal((await rejected).status(), 200);
  const message = "Review the configuration errors. Your proposal has not been saved or applied.";
  const alert = page.getByText(message, { exact: true });
  await alert.waitFor();
  const displayed = await alert.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    return {
      inView: bounds.top >= 0 && bounds.bottom <= globalThis.innerHeight,
      focused: globalThis.document.activeElement === node,
      role: node.getAttribute("role"),
    };
  });
  assert.equal(
    displayed.inView,
    true,
    "a rejected preview must show its reason without manual scrolling",
  );
  assert.equal(displayed.role, "alert");
  assert.equal(displayed.focused, true);
  // The list names the setting as a dotted path, as the API's refusals do, never a JSON pointer
  // (finding 2538).
  await page
    .locator(".sandbox-policy-form")
    .getByText(`Configuration setting additions[0]: ${GRANT_EXCEEDS_CEILING}`, { exact: true })
    .waitFor();
  assert.equal(await page.getByText(/^\/additions/).count(), 0);
  assert.equal(
    await page.getByRole("textbox", { name: "Destination hostname", exact: true }).inputValue(),
    "outside.example.org",
  );
  const unchanged = await fixture.request("GET", base);
  const unchangedPolicy = record(record(unchanged.data).policy);
  assert.equal(unchangedPolicy.version, 1);
  assert.deepEqual(unchangedPolicy.additions, []);
});

// Without a Sandbox Driver that supports per-Agent network policy there is no Sandbox log source
// and no suggestions. The tab read both, showed their refusals and a full editor (finding 2060).
test("Policy denials says once that the Installation selects no Sandbox Driver", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("No policy driver", { ready: true }));
  const created = agentFields(
    await fixture.createAgent(
      namespace.id,
      "No policy driver",
      createHarnessConfiguration("codex", "gpt-5.1"),
      { executionMode: "dedicated" },
    ),
  );
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    created.id,
  );
  const revision = revisionFields(rawRevision);
  const base = `/namespaces/${namespace.id}/agents/${created.id}/sandbox-policy/networking`;
  // The real API answers the policy read with no capability and its cause, and every policy
  // change gives the same cause: turning editing on is refused up front (D774).
  const view = record((await fixture.request("GET", base)).data);
  assert.deepEqual(
    [view.capability, view.unavailableReason],
    [null, NO_SANDBOX_DRIVER_NETWORK_POLICY],
  );
  const refusals = [
    await fixture.request("PATCH", `${base}/editing`, { body: { enabled: true } }),
    await fixture.request("POST", `${base}/validate`, {
      body: { expectedVersion: 1, additions: [] },
    }),
    await fixture.request("PUT", base, { body: { expectedVersion: 1, additions: [] } }),
    await fixture.request("POST", `${base}/apply`, {
      body: { expectedVersion: 1, revisionId: revision.id },
    }),
  ];
  for (const refused of refusals) {
    assert.deepEqual(
      [refused.status, record(record(refused.body).error).message],
      [409, NO_SANDBOX_DRIVER_NETWORK_POLICY],
    );
  }
  assert.equal(record((await fixture.request("GET", base)).data).editingEnabled, false);
  // Turning editing off stays allowed.
  assert.equal(
    (await fixture.request("PATCH", `${base}/editing`, { body: { enabled: false } })).status,
    200,
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, created.id, revision.id, "policy"));
  const tab = page.locator(".sandbox-policy");
  await tab.getByRole("status").filter({ hasText: NO_SANDBOX_DRIVER_NETWORK_POLICY }).waitFor();
  assert.equal(await page.getByText(NO_SANDBOX_DRIVER_NETWORK_POLICY).count(), 1);
  // No editor entry point: the editing switch, Manage or View rules, and the window's refreshes.
  // Add rule and Refresh policy live in the rule dialog, which the tab no longer contains.
  assert.equal(await tab.getByRole("switch", { name: "Policy editing" }).count(), 0);
  for (const name of ["Manage rules", "View rules", "Refresh denials", "Refresh suggestions"]) {
    assert.equal(await tab.getByRole("button", { name }).count(), 0, name);
  }
  assert.equal(await tab.locator("dialog").count(), 0);
  assert.equal(await tab.getByRole("alert").count(), 0);
  // Neither unavailable read is made.
  assert.deepEqual(
    requests
      .map(({ path }) => path)
      .filter((path) => path.includes("/runtime/logs") || path.endsWith("/recommendations")),
    [],
  );
  // The draft tab reads neither, but says the same instead of offering the editor.
  await page.goto(detailUrl(fixture, namespace.id, created.id, "draft", "policy").href);
  await tab.getByRole("status").filter({ hasText: NO_SANDBOX_DRIVER_NETWORK_POLICY }).waitFor();
  assert.equal(await tab.getByRole("switch", { name: "Policy editing" }).count(), 0);
  assert.equal(await tab.getByRole("button", { name: /^(Manage|View) rules$/ }).count(), 0);
  assert.equal(await page.getByText(NO_SANDBOX_DRIVER_NETWORK_POLICY).count(), 1);
});

// A version a Sandbox Driver provisioned names it in its snapshot, so the Policy denials tab reads
// its Sandbox log. Only a version without one skips the read (finding 2484).
test("Policy denials reads the Sandbox log of a version a Sandbox Driver provisioned", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const snapshot = await fixture.request("GET", `${agentPath}/revisions/${revision.id}`);
  assert.equal(record(snapshot.data).sandboxDriverId, "policy-openshell");
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  await waitForCondition(
    () =>
      requests.some(({ path }) =>
        path.startsWith(`${agentPath}/deployments/${revision.id}/runtime/logs?source=sandbox`),
      ),
    "the Sandbox log is read",
  );
  assert.equal(await page.getByText(/runs without a Sandbox/).count(), 0);
  // Its denial window keeps its controls (finding 2497 hides them only without a Sandbox). They
  // render after the log read, so wait for each instead of sampling once.
  const tab = page.locator(".sandbox-policy");
  for (const control of [
    tab.getByRole("button", { name: "Refresh denials" }),
    tab.getByRole("checkbox", { name: "Follow policy denials" }),
    tab.getByRole("searchbox", { name: "Filter loaded denials" }),
  ]) {
    await control.waitFor({ state: "visible" });
  }
});

// The editing setting needs Installation administer and Agent administer, which no Namespace Role
// grants. An administrator whose Restriction denies Agent administer on this Agent is told who
// can change it, not "You do not have permission" (finding D753).
test("A refused policy editing change says who can change it", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  restrict(fixture.policy, "administer", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  const tab = page.locator(".sandbox-policy");
  const refused = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/agents/${agent.id}/sandbox-policy/networking/editing`) &&
      response.request().method() === "PATCH",
  );
  await tab.getByRole("switch", { name: "Policy editing", checked: true }).click();
  assert.equal((await refused).status(), 403);
  await tab.getByText(POLICY_EDITING_SETTING_REFUSED, { exact: true }).waitFor();
});

// A member whose grants do not include the Agent's SandboxPolicy gets a refusal; Retry would only
// ask again for the same answer (finding 2060). With a permission answer the console skips the
// read instead (finding 2454), so the answer is withheld here to reach the API's refusal.
test("A refused policy read offers no Retry", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const member = await fixture.createAccountWithPolicy("policy-member", (principal) => {
    fixture.policy.roles.push({
      id: "role-policy-member",
      permissions: [
        { action: "read", resourceKind: "namespace" },
        { action: "read", resourceKind: "agent" },
      ],
    });
    fixture.policy.bindings.push({
      id: "binding-policy-member",
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: "role-policy-member",
    });
  });
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"),
    member.credentials,
  );
  const tab = page.locator(".sandbox-policy");
  await tab
    .getByRole("alert")
    .filter({
      hasText: notIncluded("reading this Agent’s policy", "SandboxPolicy read on it"),
    })
    .waitFor();
  await tab
    .getByText(notIncluded("reading policy suggestions", "SandboxPolicy read on it"))
    .waitFor();
  assert.equal(await tab.getByRole("button", { name: "Retry policy read" }).count(), 0);
  assert.equal(await tab.getByRole("button", { name: "Refresh suggestions" }).count(), 0);
  // No policy descriptor is visible, but the independent log read must not wait forever.
  await waitForCondition(
    () => requests.some(({ path }) => path.includes("/runtime/logs")),
    "Independent log reads must continue without a policy descriptor.",
  );
  // Only the refusals stand in for the omitted controls.
  assert.equal(await tab.getByText("null", { exact: true }).count(), 0);
});

// The page read its answer before a policy read grant. Opening Policy denials compares the
// remembered denial with a fresh answer, which is not audited, so the policy shows on the first
// visit instead of only after a reload (finding 2454).
test("A policy read grant after the page loaded shows the policy on the first visit", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const role: { id: string; namespaceId: string; permissions: Permission[] } = {
    id: "role-policy-granted-later",
    namespaceId: namespace.id,
    permissions: (
      [
        "namespace",
        "agent",
        "agent_revision",
        "configuration",
      ] satisfies Permission["resourceKind"][]
    ).map((resourceKind): Permission => ({
      action: "read",
      resourceKind,
    })),
  };
  const member = await fixture.createAccountWithPolicy("policy-granted-later", (principal) => {
    fixture.policy.roles.push(role);
    fixture.policy.bindings.push({
      id: "binding-policy-granted-later",
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: role.id,
    });
  });
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const answer = page.waitForResponse((r) => r.url().endsWith(`/agents/${agent.id}/permissions`));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
    member.credentials,
  );
  assert.equal(record(record(await (await answer).json()).data).sandboxPolicyRead, false);
  await settlePageRequests(page);

  const policy = page.getByRole("tab", { name: "Policy denials", exact: true });
  assert.equal(await policy.count(), 0);
  role.permissions.push({ action: "read", resourceKind: "sandbox_policy" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await policy.click();
  const tab = page.locator(".sandbox-policy");
  await tab.getByText("0 explicit rules", { exact: true }).waitFor();
  await settlePageRequests(page);
  assert.equal(await tab.getByText(/Your access does not include reading/).count(), 0);
  assert.equal(
    pathRequests(
      requests,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`,
    ).length,
    1,
  );
});

// The draft has no deployment of its own. With a current version, its denials and suggestions
// are on that version; without one (never deployed, stopped, or first deployment running) the
// tab says so instead of telling every reader to deploy. It reads no Sandbox log, so the denial
// window's count and controls, which could only show nothing, are hidden (finding 2509).
test("Policy denials on the draft says where denials and suggestions come from", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
  }: PolicyConsoleFixture = await createPolicyConsole(t);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "policy"));
  const tab = page.locator(".sandbox-policy");
  const assertNoWindowControls = async () => {
    assert.equal(await tab.getByText(/Denials in the loaded window/).isVisible(), false);
    for (const name of ["Refresh denials", "Refresh suggestions"]) {
      assert.equal(await tab.getByRole("button", { name }).count(), 0, name);
    }
    assert.equal(await tab.getByRole("checkbox", { name: "Follow policy denials" }).count(), 0);
    assert.equal(await tab.getByRole("searchbox", { name: "Filter loaded denials" }).count(), 0);
    // Suggestions now precede the log. With no deployed source, the log retains only its
    // heading and explanation; hidden window controls must not reserve space below it.
    for (const selector of [
      ".sandbox-decisions",
      ".sandbox-denials-toolbar",
      ".sandbox-log-pager",
      ".sandbox-window-details",
    ]) {
      const node = tab.locator(selector);
      assert.equal(await node.isVisible(), false, selector);
    }
  };
  await tab
    .getByText("Policy denials come from deployed versions. This Agent has no current version.")
    .waitFor();
  await tab
    .getByText("Suggestions come from deployed versions. This Agent has no current version.")
    .waitFor();
  assert.equal(await tab.getByText(/^Deploy an Agent/).count(), 0);
  await assertNoWindowControls();

  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.reload();
  await tab
    .getByText("Policy denials come from deployed versions. Open the current version to see them.")
    .waitFor();
  await tab
    .getByText("Suggestions come from deployed versions. Open the current version to see them.")
    .waitFor();
  await assertNoWindowControls();
});

const delegatedPolicyGrant = {
  id: "python-demo",
  binary: "/usr/bin/python3.11",
  host: "example.org",
  ports: [{ from: 443, to: 443 }],
};

test("Agent policy proposals save separately or atomically request application to the current revision", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t, [delegatedPolicyGrant]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  // A real admitted revision is activated for presentation. This proves browser/HTTP/IAM
  // admission and the pending application record, not worker dispatch or provider enforcement.
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Executable path", exact: true })
    .fill(delegatedPolicyGrant.binary);
  await page
    .getByRole("textbox", { name: "Destination hostname", exact: true })
    .fill(delegatedPolicyGrant.host);
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill(delegatedPolicyGrant.id);
  await page.getByRole("button", { name: "Add Port ranges", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Start port", exact: true }).fill("443");
  await page.getByRole("spinbutton", { name: "End port", exact: true }).fill("443");
  assert.equal(
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Apply saved rules", exact: true })
      .count(),
    0,
  );
  // Delay a real successful preview while the user edits; the old response must not replace the draft.
  const preview = await holdRequests(t, page, `${fixture.origin}${base}/validate`, {
    once: true,
    method: "POST",
    afterServer: true,
  });
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await preview.requested;
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill("newer-draft");
  const previewResponse = page.waitForResponse((response) =>
    response.url().endsWith(`${base}/validate`),
  );
  preview.release();
  await previewResponse;
  await page.getByText(/rule change to review/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save for later", exact: true }).count(), 0);
  assert.equal(
    await page.getByRole("textbox", { name: "Rule ID", exact: true }).inputValue(),
    "newer-draft",
  );
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill(delegatedPolicyGrant.id);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  // Returning from review must retain the proposal and permit further edits.
  await page.getByRole("button", { name: "Back to editing", exact: true }).click();
  assert.equal(
    await page.getByRole("textbox", { name: "Destination hostname", exact: true }).inputValue(),
    delegatedPolicyGrant.host,
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("button", { name: "Save for later", exact: true }).click();
  await page.getByText(/Policy v2 saved\. The current revision is unchanged\./).waitFor();
  const saved = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.additions, [delegatedPolicyGrant]);
  assert.equal(saved.application, undefined);
  assert.equal(
    pathRequests(requests, "POST", `${base}/apply`).length,
    0,
    "Save must not enqueue live application",
  );

  // Only Save for later should send a PUT. The combined action carries the edited rule.
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByLabel("Actions for network rule 1", { exact: true }).click();
  await page.getByRole("button", { name: "Edit rule", exact: true }).click();
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill("python-reviewed");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page
    .getByRole("button", { name: "Save and apply to current revision", exact: true })
    .click();
  await page
    .locator(".sandbox-application-feedback")
    .getByText("Applying…", { exact: true })
    .waitFor();
  const applied = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(applied.version, 3);
  assert.equal(record(applied.additions[0]).id, "python-reviewed");
  const application = record(applied.application);
  assert.equal(application.state, "pending");
  assert.equal(application.policyVersion, 3);
  assert.equal(application.revisionId, revision.id);
  assert.deepEqual(
    pathRequests(requests, "POST", `${base}/apply`).map(({ body }) => body),
    [
      {
        expectedVersion: 2,
        revisionId: revision.id,
        additions: [{ ...delegatedPolicyGrant, id: "python-reviewed" }],
      },
    ],
  );
  assert.equal(pathRequests(requests, "PUT", base).length, 1);
  // This fixture has no policy worker. Deliver its terminal observation through the pending poll.
  await page.route(fixture.origin + base, async (route) => {
    const response = await route.fetch();
    const body = record(await response.json());
    const policy = record(record(body.data).policy);
    const pending = record(policy.application);
    assert.equal(pending.id, application.id);
    policy.application = { ...pending, state: "applied", providerVersion: "browser-v3" };
    policy.applied = {
      revisionId: revision.id,
      policyVersion: 3,
      providerVersion: "browser-v3",
      appliedAt: new Date().toISOString(),
    };
    await route.fulfill({ response, json: body });
  });
  await page.getByText("Applied to the running Agent", { exact: true }).waitFor();
  assert.equal(pathRequests(requests, "POST", `${base}/apply`).length, 1);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`).length,
    0,
  );
});

test("Agent policy proposals preserve valid Unicode executable paths through review and save", async (t) => {
  // JSON Schema counts Unicode code points. Each path segment also fits the native
  // filesystem byte limit, although this valid path exceeds 512 UTF-16 code units.
  const grant = {
    ...delegatedPolicyGrant,
    id: "unicode-tool",
    binary: `/${Array(6).fill("𐐀".repeat(45)).join("/")}/tool`,
  };
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t, [grant]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const initial = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(initial.version, 1);
  const accepted = await fixture.request("POST", `${base}/validate`, {
    body: { expectedVersion: initial.version, additions: [grant] },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.data, { success: true, data: { additions: [grant] } });

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "policy"));
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill(grant.id);
  await page.getByRole("textbox", { name: "Destination hostname", exact: true }).fill(grant.host);
  await page.getByRole("button", { name: "Add Port ranges", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Start port", exact: true }).fill("443");
  await page.getByRole("spinbutton", { name: "End port", exact: true }).fill("443");
  const executable = page.getByRole("textbox", { name: "Executable path", exact: true });
  await executable.click();
  // Keyboard insertion exercises native maxlength handling; fill() can bypass it.
  await page.keyboard.insertText(grant.binary);
  const entered = await executable.inputValue();
  t.diagnostic(
    `Executable path: expected ${[...grant.binary].length} code points / ${grant.binary.length} UTF-16 units; entered ${[...entered].length} code points / ${entered.length} UTF-16 units.`,
  );
  assert.equal(entered, grant.binary, "the editor must retain the complete accepted path");

  const preview = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`${base}/validate`),
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const previewResponse = await preview;
  assert.equal(previewResponse.status(), 200);
  assert.deepEqual(record(await previewResponse.json()).data, {
    success: true,
    data: { additions: [grant] },
  });
  const saved = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith(base),
  );
  await page.getByRole("button", { name: "Save for later", exact: true }).click();
  assert.equal((await saved).status(), 200);
  await page.getByText(/Policy v2 saved\. The current revision is unchanged\./).waitFor();
  const persisted = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(persisted.version, initial.version + 1);
  assert.deepEqual(persisted.additions, [grant]);
  assert.equal(persisted.application, undefined);
  for (const [method, path] of [
    ["POST", `${base}/validate`],
    ["PUT", base],
  ]) {
    assert.deepEqual(
      pathRequests(requests, method, path).map(({ body }) => body),
      [{ expectedVersion: initial.version, additions: [grant] }],
    );
  }

  // Keep the schema owner's limit: exceeding 512 code points is an explicit
  // validation refusal, not a truncated input or a second saved policy.
  const tooLong = grant.binary + "a".repeat(232);
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByLabel("Actions for network rule 1", { exact: true }).click();
  await page.getByRole("button", { name: "Edit rule", exact: true }).click();
  await executable.click();
  await executable.press("ControlOrMeta+A");
  await page.keyboard.insertText(tooLong);
  assert.equal(await executable.inputValue(), tooLong);
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`${base}/validate`),
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const rejectedResponse = await rejected;
  assert.equal(rejectedResponse.status(), 200);
  const refusal = record(record(await rejectedResponse.json()).data);
  assert.equal(refusal.success, false);
  assert.deepEqual(record(refusal.error).details, [
    {
      path: "/additions/0/binary",
      code: "TOO_LONG",
      message: "Configuration does not satisfy maxLength.",
    },
  ]);
  await page.getByText("Configuration does not satisfy maxLength.", { exact: true }).waitFor();
  assert.equal(await executable.inputValue(), tooLong);
  for (const name of ["Save for later", "Save and apply to current revision"]) {
    assert.equal(await page.getByRole("button", { name, exact: true }).count(), 0, name);
  }
  assert.equal(pathRequests(requests, "PUT", base).length, 1);
  const unchanged = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(unchanged.version, 2);
  assert.deepEqual(unchanged.additions, [grant]);
});

async function repositoryPolicyConsole(
  t: TestContext,
  {
    appId = "123",
    issuer,
    live = false,
    stateOwnedIAM = live,
    agentProvisioning = true,
    modelCredentialSourcePresets,
  }: {
    appId?: string;
    live?: boolean;
    stateOwnedIAM?: boolean;
    agentProvisioning?: boolean;
    issuer?: ConstructorParameters<typeof OCCTokenServiceDriver>[7];
    modelCredentialSourcePresets?: ReturnType<
      typeof installationControllerOptions
    >["modelCredentialSourcePresets"];
  } = {},
) {
  const namespaceId = `ns_${crypto.randomUUID()}`;
  const app = { repository: "example/application", access: "read" } as const;
  const tooling = { repository: "example/tooling", access: "write" } as const;
  const grants = [app, tooling];
  const limited = { repository: "example/limited", access: "write" } as const;
  const registryGrants = [...grants, limited, { repository: "example/outside" }];
  const registry = {
    version: 1,
    backendId: "console-repository",
    providerInstanceId: "console-test",
    appId,
    githubInstallationId: "456",
    maximumDurationSeconds: 3600,
    repositories: registryGrants.map(({ repository }, index) => ({
      repositoryRef: repository.split("/")[1],
      repositoryId: String(789 + index),
      repository,
      namespaces: [
        {
          namespaceId,
          profiles: ["github-repository"],
          nativeGit: "v1",
          permissions: {
            contents: repository === limited.repository ? "read" : "write",
            metadata: "read",
            issues: "write",
            pull_requests: "write",
          },
        },
      ],
    })),
  };
  const sandboxId = "console-repository-sandbox";
  const workspaceProtocol = openShellWorkspaceProtocol();
  const providers = new Map<string, OpenShellProviderResponse>();
  const installation = await loadedProxyInstallation(t, {
    id: sandboxId,
    ...(live ? { liveBackendId: registry.backendId } : { registry }),
    createOpenShellBackend: (definition) =>
      createOpenShellBackend(definition, {
        gatewayClient: completeOpenShellGatewayClient({
          ...workspaceProtocol,
          async getGatewayInfo() {
            return {
              gateway_version: "0.1.8",
              extensions: [{ configured_name: "oce-prepared-git", kind: 4, protocol_major: 1 }],
            };
          },
          // The Console uses the real enrollment route and Driver. Simulate only the
          // external Gateway storage for each newly registered model Source.
          async getProvider(workspace, name) {
            return providers.get(`${workspace}/${name}`);
          },
          async getProviderProfile() {
            return undefined;
          },
          async importProviderProfile() {},
          async createProvider(request) {
            const provider = {
              id: crypto.randomUUID(),
              workspace: request.workspace,
              name: request.name,
              type: request.type,
              labels: request.labels,
              config: request.config ?? {},
              resourceVersion: "1",
            };
            providers.set(`${request.workspace}/${request.name}`, provider);
            return provider;
          },
        }),
      }),
  });
  const owner = installation.credentialDeliveryRegistration;
  const repositoryRegistry = installation.repositoryRegistry;
  const { repositoryAdmission } = installation;
  assert.ok(owner && repositoryAdmission);
  t.after(() => owner.close());
  const sandbox = owner.require("sandbox");
  // The controller checks repository permissions, computes admission and saves through HTTP.
  let createdNamespaces = 0;
  const prefixes: Partial<Record<ResourceKind, string>> = {
    namespace: "ns",
    agent: "agt",
    agent_revision: "rev",
    configuration: "cfg",
    credential_source: "cs",
    sandbox_policy: "sbp",
  };
  const namespaceLifecycleBindings: NamespaceLifecycleBinding[] = [];
  let state: PlatformStateStore | undefined;
  const fixture = await createConsoleAppFixture(t, {
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
    createId(kind: ResourceKind) {
      if (kind === "namespace" && createdNamespaces++ === 1) {
        return namespaceId;
      }
      const prefix = prefixes[kind];
      assert.ok(prefix, `Unexpected resource kind: ${kind}`);
      return `${prefix}_${crypto.randomUUID()}`;
    },
    backends: [...backendFixtures, ...installation.installation.backend],
    repositoryAdmission: live
      ? repositoryAdmission
      : {
          backendId: repositoryAdmission.backendId,
          policy: repositoryAdmission.policy,
        },
    ...installationControllerOptions(installation, repositoryRegistry),
    ...(modelCredentialSourcePresets && { modelCredentialSourcePresets }),
    ...(!live && { repositoryNetworkPolicyCeiling: [...grants, limited] }),
    sandboxNetworkPolicyCeiling: [
      {
        id: "console-codex-model",
        binary: OPEN_SHELL_CODEX_BINARIES[0],
        host: "api.openai.com",
        ports: [{ from: 443, to: 443 }],
      },
    ],
    agentProvisioning,
    stateOwnedIAM,
    recordOperations: live,
    provisionedPeople: [],
    configurationDriver: createTestConfigurationDriver({
      id: "console-configuration",
      exact: true,
    }),
    namespaceLifecycleBindings,
    driverConfigurations: [
      {
        capability: "sandbox",
        driverId: sandbox.id,
        implementation: sandbox.implementation,
        definition: OpenShellSandboxDriver,
      },
    ],
  });
  await fixture.bootstrap();
  const controller = checkedController(fixture.controller);
  assert.ok(state);
  const compute = controller.selectedDriver("compute");
  namespaceLifecycleBindings.push(sandboxNamespaceLifecycleBinding(compute, sandbox, owner));
  installSelectedSandboxDrivers(controller, installation);
  if (!live) {
    controller.registerDriver(repositoryAdmission.policy);
    controller.selectDriver("repo", repositoryAdmission.policy.id);
  }
  const store = controller.selectedDriver("secret");
  const instance = await controller.activateTokenServiceInstance(
    "console-model-owner",
    crypto.randomUUID(),
  );
  const githubApp = repositoryRegistry && {
    registry: repositoryRegistry,
    repositoryNetworkPolicyCeiling: [...grants, limited],
  };
  const tokenService = new OCCTokenServiceDriver(
    "console-model-owner",
    controller.installation.id,
    store,
    instance,
    state,
    undefined,
    undefined,
    issuer,
    githubApp ?? repositoryAdmission.live,
  );
  controller.registerDriver(tokenService);
  controller.selectDriver("token_service", tokenService.id);
  const configure = (githubInstallationId?: string) =>
    bindGitHubApp(
      controller,
      tokenService,
      githubApp && githubInstallationId
        ? { ...githubApp, registry: { ...githubApp.registry, githubInstallationId } }
        : githubApp,
      issuer,
    );
  configure();
  Object.assign(compute, {
    validateRepositoryCredentialSupport() {},
    validateWorkspaceSetup() {},
  });
  // Admission is real; the test does not start a Compute runtime.
  Object.defineProperty(compute, "requiresAgentRuntimeCredentials", { value: undefined });
  Object.assign(compute, {
    validateRepositoryCredentials() {},
    validateHarnessAuth() {},
    validateExecutionAdmission() {},
    // This custom Compute fixture has no bundled native Git runtime inputs to freeze.
    snapshotRuntimeInputs() {
      return undefined;
    },
  } satisfies Pick<
    ComputeDriver,
    | "validateRepositoryCredentials"
    | "validateHarnessAuth"
    | "validateExecutionAdmission"
    | "snapshotRuntimeInputs"
  >);
  Object.assign(sandbox, {
    admitRepositoryNetworkPolicy: (_policy, network) => network.defaults,
  } satisfies Pick<SandboxDriver, "admitRepositoryNetworkPolicy">);

  const namespace = await fixture.createNamespace("Repository grants", { ready: true });
  assert.equal(namespace.id, namespaceId);
  return {
    live,
    fixture,
    namespaceId,
    app,
    tooling,
    configure,
  };
}

async function openRepositoryCreate(
  t: TestContext,
  suppliedSetup?: Awaited<ReturnType<typeof repositoryPolicyConsole>>,
  agentName = "Scoped assistant",
) {
  const setup = suppliedSetup ?? (await repositoryPolicyConsole(t));
  const { fixture, namespaceId } = setup;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const agents = `/namespaces/${namespaceId}/agents`;
  await login(page, fixture, `/console/agents/new?namespace=${namespaceId}`);
  // The tabbed form opens at once with No Preset.
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name", { exact: true }).fill(agentName);
  await enterModelCredential(page, "synthetic-console-model");
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.fill("gpt-5.1");
  await model.press("Tab");
  await openCreateTab(page, "repositories");
  const mode = page.getByLabel("Repository access mode");
  if (!setup.live) {
    await mode.waitFor();
  }
  return { ...setup, page, requests, agents, mode };
}

const firstRepositoryDeploymentWarning =
  /Deploying without a repository policy can require a new Agent to add per-repository access later\./;

test("Create Agent keeps the Runtime details focus ring above the deployment warning", async (t) => {
  // Service Accounts use a stored Source in this installation. With no repository selected,
  // Create Agent offers deployment and the warning wraps in a short window.
  const { fixture, namespaceId, tooling } = await repositoryPolicyConsole(t, {
    modelCredentialSourcePresets: ["openai"],
  });
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1024, height: 360 } },
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespaceId}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name", { exact: true }).fill("Scoped assistant");
  await openCreateTab(page, "repositories");
  await repositoryCheckbox(page, tooling.repository).waitFor();
  await openCreateTab(page, "basics");
  await page
    .getByLabel("Authentication method", { exact: true })
    .selectOption({ label: "Service Accounts" });
  await page.getByText(firstRepositoryDeploymentWarning).waitFor();
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.click();
  await model.fill("gpt-4.1");
  await settlePageRequests(page);

  // Wheel until the next control is just behind the sticky bar. Tab must reveal
  // its whole focus ring, even when the control is already inside the viewport.
  const runtime = page.locator("summary").filter({ hasText: "Runtime details" });
  const actions = page.locator("#create-agent-form ~ .form-actions");
  const bar = await actions.boundingBox();
  const summary = await runtime.boundingBox();
  assert.ok(bar && summary);
  await page.mouse.move(bar.x - 1, bar.y / 2);
  // The summary can start behind the bar's last pixels, so wait for the wheel itself: a wheel
  // that lands after Tab would move the summary again.
  const wheeled = (await page.evaluate(() => globalThis.scrollY)) + Math.floor(summary.y - bar.y);
  await page.mouse.wheel(0, summary.y - bar.y);
  await waitForCondition(async () => {
    const box = await runtime.boundingBox();
    return (
      (await page.evaluate(() => globalThis.scrollY)) >= wheeled &&
      box &&
      box.y < bar.y + bar.height &&
      box.y + box.height > bar.y
    );
  }, "the wheel moves Runtime details behind the action bar");
  assert.equal(await hasFocus(model), true);

  await page.keyboard.press("Tab");
  await nextFrames(page);
  assert.equal(await hasFocus(runtime), true);
  const ring = await runtime.evaluate((node) => {
    const style = getComputedStyle(node);
    const outset = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
    const { top, bottom } = node.getBoundingClientRect();
    return { top: top - outset, bottom: bottom + outset, outset };
  });
  const footer = await actions.boundingBox();
  assert.ok(footer && ring.outset > 0 && ring.top >= 0);
  assert.ok(ring.bottom <= footer.y, "the focus ring must clear the deployment warning");
});

test("Console requires a registered GitHub App Client for per-repository Agent access", async (t) => {
  const { page, requests, fixture, namespaceId, tooling } = await openRepositoryCreate(t);
  assert.equal(pathRequests(requests, "GET", "/credential-clients").length, 0);
  const url = fixture.origin + "/credential-clients";
  await page.route(
    url,
    (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    { times: 1 },
  );
  const refused = responseTo(page, "GET", url);
  await repositoryCheckbox(page, tooling.repository).click();
  assert.equal((await refused).status(), 403);
  const save = page.getByRole("button", { name: "Save Agent draft" });
  const retry = page.getByRole("button", { name: "Retry GitHub App Clients" });
  await retry.waitFor();
  assert.equal(
    await accessibleDescription(save),
    "Retry the GitHub App Client list in Repositories.",
  );

  const pending = await holdRequests(t, page, url, { method: "GET", once: true });
  await retry.press("Enter");
  await pending.requested;
  assert.equal(await accessibleDescription(save), "Waiting for the GitHub App Client list.");
  const catalog = responseTo(page, "GET", url);
  pending.release();
  assert.equal((await catalog).status(), 200);
  await page
    .getByText("Register a GitHub App Client in Credentials before saving repository access.")
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(
    await accessibleDescription(save),
    "No GitHub App Client is available for this draft. See Repositories for setup.",
  );
  assert.equal(await page.getByLabel("GitHub Source", { exact: true }).count(), 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespaceId}/credential-sources`).length,
    1,
    "only the model Source was created",
  );
});

test("Console saves, reopens, and edits GitHub repository access through Agent-scoped options", async (t) => {
  // Register through the real Client route and TokenService signing-key verifier; no live credentials are used.
  const clock = createControlledClock();
  const tls = await createTlsMaterial(t);
  const github = createGitHubProtocol({ clock });
  const apiOrigin = await listen(
    t,
    createServer(tls, (request, response) => github.handleRequest(request, response)),
  );
  const setup = await repositoryPolicyConsole(t, {
    appId: fixtureAppId,
    issuer: { apiOrigin, ca: tls.cert, clock },
  });
  const { fixture, namespaceId, tooling } = setup;
  const otherNamespace = await fixture.createNamespace("Other repository Apps", { ready: true });
  const privateKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  async function registerClient(displayName: string, ownerNamespaceId?: string) {
    const result = await fixture.request("POST", "/credential-clients", {
      body: {
        kind: "github-app",
        displayName,
        appId: fixtureAppId,
        privateKey,
        ...(ownerNamespaceId !== undefined && { namespaceId: ownerNamespaceId }),
      },
    });
    assert.equal(result.status, 201);
    return String(resource(result.data).id);
  }
  const clientId = await registerClient("Repository App", namespaceId);
  const sharedClientId = await registerClient("Shared repository App");
  const otherClientId = await registerClient("Other repository App", otherNamespace.id);
  // A Client registered before the operator changed installations still belongs to the
  // same App and Namespace. Neither the picker nor a direct draft write may use it.
  setup.configure("999");
  const oldClientId = await registerClient("Previous installation", namespaceId);
  setup.configure();
  const { page, agents, mode } = await openRepositoryCreate(t, setup);
  await repositoryCheckbox(page, tooling.repository).check();
  const clientSelect = page.getByLabel("GitHub App Client");
  async function checkScopedClientOptions() {
    const option = (id: string) => clientSelect.locator(`option[value="${id}"]`);
    await option(clientId).waitFor({ state: "attached" });
    assert.match((await option(clientId).textContent()) ?? "", /This Namespace/);
    assert.match((await option(sharedClientId).textContent()) ?? "", /Installation-wide/);
    assert.equal(await option(otherClientId).count(), 0);
    assert.equal(await option(oldClientId).count(), 0);
  }
  await checkScopedClientOptions();
  await page.getByLabel(`GitHub access for ${tooling.repository}`).selectOption("read");
  const save = page.getByRole("button", { name: "Save Agent draft" });
  const reason = "Select a GitHub App Client in Repositories to save this draft.";
  assert.equal(await save.isDisabled(), true);
  assert.equal(await accessibleDescription(save), reason);
  assert.equal(await page.getByText(reason, { exact: true }).isVisible(), true);
  // Switching back can retain a repository that only supports profiles.
  await mode.selectOption("profiles");
  await repositoryCheckbox(page, "example/outside").check();
  await mode.selectOption("scoped");
  const repair = "Fix or remove unavailable selections in Repositories.";
  assert.equal(await accessibleDescription(save), `${repair} ${reason}`);
  await clientSelect.selectOption(clientId);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await accessibleDescription(save), repair);
  await page.getByRole("button", { name: "Remove example/outside", exact: true }).press("Enter");
  await waitForEnabled(save);
  assert.equal(await accessibleDescription(save), "");
  const created = responseTo(page, "POST", `${fixture.origin}${agents}`);
  await save.click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
  const agent = (await response.json()).data;
  assert.equal(agent.repositoryAccess.githubAppClientId, clientId);
  const stale = await fixture.request("PATCH", agents + "/" + agent.id, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: { ...agent.repositoryAccess, githubAppClientId: oldClientId },
    },
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(agent.repositoryAccess.repositories, [
    { repositoryRef: "tooling", access: "read" },
  ]);
  // Reopening uses Agent-scoped options; omitting GitHub metadata here made the saved grant uneditable.
  const optionsPath = `${fixture.origin}${agents}/${agent.id}/repository-options`;
  const options = responseTo(page, "GET", optionsPath);
  await page.goto(String(detailUrl(fixture, namespaceId, agent.id, "draft", "repositories")));
  const exactOptions = await options;
  assert.equal(exactOptions.status(), 200);
  const optionData = (await exactOptions.json()).data;
  assert.ok(
    optionData.some(
      (entry: { repositoryRef: string; githubAccess?: unknown }) =>
        entry.repositoryRef === "tooling" && entry.githubAccess,
    ),
  );
  await checkScopedClientOptions();
  assert.equal(await clientSelect.inputValue(), clientId);
  const access = page.getByLabel(`GitHub access for ${tooling.repository}`);
  assert.equal(await access.inputValue(), "read");
  await access.selectOption("write");
  const saved = responseTo(page, "PATCH", `${fixture.origin}${agents}/${agent.id}`);
  await page.getByRole("button", { name: "Save repository access" }).click();
  const update = await saved;
  assert.equal(update.status(), 200, await update.text());
  const savedAccess = (await update.json()).data.repositoryAccess;
  assert.equal(savedAccess.githubAppClientId, clientId);
  assert.deepEqual(savedAccess.repositories, [{ repositoryRef: "tooling", access: "write" }]);
  await page.reload();
  assert.equal(
    await page.getByLabel(`GitHub access for ${tooling.repository}`).inputValue(),
    "write",
  );
});

async function discoveryConsole(t: TestContext) {
  const clock = createControlledClock();
  const tls = await createTlsMaterial(t);
  const github = createGitHubProtocol({
    clock,
    repository: "acme/site",
    repositoryId: "73",
    additionalPermissions: [
      { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
    ],
    additionalRepositories: [{ repository: "acme/payroll", repositoryId: "74" }],
  });
  const account = github.installations[0]!;
  github.installations.push({
    ...account,
    id: 42,
    account: { ...account.account, id: 2, login: "example" },
    target_id: 2,
  });
  const githubServer = createServer(tls, github.handleRequest);
  const apiOrigin = await listen(t, githubServer);
  const setup = await repositoryPolicyConsole(t, {
    live: true,
    // Clearing the account should still save a model-only draft when guided deployment is unavailable.
    agentProvisioning: false,
    issuer: { apiOrigin, ca: tls.cert, clock },
  });
  return { ...setup, github, githubServer, apiOrigin };
}

async function initialAssignmentConsole(t: TestContext) {
  const setup = await discoveryConsole(t);
  const { fixture, namespaceId, github } = setup;
  const key = {
    appId: fixtureAppId,
    privateKey: github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const preview = await fixture.request("POST", "/credential-clients/github-app/preview", {
    body: key,
  });
  assert.equal(preview.status, 200);
  const client = await fixture.request("POST", "/credential-clients", {
    body: {
      kind: "github-app",
      displayName: "Initial assignment fixture",
      namespaceId,
      ...key,
      registrationId: crypto.randomUUID(),
      installations: [preview.data.installations[0]],
    },
  });
  assert.equal(client.status, 201);
  const clientId = client.data.id;
  const policyPath = `/credential-clients/${clientId}/github-app/installations/${fixtureInstallationId}/repositories`;
  const policy = await fixture.request("GET", policyPath + "?savedOnly=true");
  assert.equal(policy.status, 200);
  const grant = await fixture.request("PUT", policyPath, {
    body: {
      version: policy.data.version,
      changes: [
        {
          repositoryId: "73",
          repository: "acme/site",
          namespaces: [{ namespaceId, access: "read" }],
        },
      ],
    },
  });
  assert.equal(grant.status, 200);

  return { ...setup, clientId };
}

test("Console refuses a stale initial GitHub assignment from an administrator tab", async (t) => {
  const setup = await initialAssignmentConsole(t);
  const { fixture, namespaceId, clientId } = setup;
  const { page: creator, agents } = await openRepositoryCreate(t, setup);
  const account = creator.getByLabel("GitHub account and Client");
  await account.waitFor();
  await account.selectOption({ label: "No GitHub account" });
  await openCreateTab(creator, "basics");
  const create = creator.getByRole("button", { name: "Create Agent", exact: true });
  await waitForEnabled(create);
  const creation = responseTo(creator, "POST", fixture.origin + agents);
  await create.click();
  const created = await creation;
  assert.equal(created.status(), 201, await created.text());
  const { id } = (await created.json()).data;
  const agentPath = agents + "/" + id;
  const agentUrl = fixture.origin + agentPath;
  const draft = String(detailUrl(fixture, namespaceId, id, "draft", "repositories"));
  const before = await fixture.request("GET", agentPath);
  assert.equal(before.status, 200);
  assert.equal(before.data.repositoryAccess?.githubInstallationId, undefined);
  assert.equal(before.data.repositoryAssignmentVersion, undefined);

  const { page: first } = await newPage(t, fixture);
  const { page: second } = await newPage(t, fixture);
  assert.notEqual(first.context(), second.context());
  for (const page of [first, second]) {
    await loginThroughForm(page, fixture, draft);
    await page.getByLabel("GitHub account and Client").selectOption("0");
  }
  await repositoryCheckbox(first, "acme/site").check();
  await second.getByLabel(/Assign this account to the Agent/).check();
  const saveButton = (page: Page) =>
    page.getByRole("button", { name: "Save repository access", exact: true });
  const held = await holdRequests(t, first, agentUrl, { method: "PATCH", once: true });
  const preflight = responseTo(first, "GET", agentUrl);
  const lateSave = responseTo(first, "PATCH", agentUrl);
  let winner: { repositoryAssignmentVersion: string; repositoryAccess: RepositoryAccess };
  let winningExpectation: unknown;
  try {
    await saveButton(first).click();
    await held.requested;
    const read = await preflight;
    assert.equal(read.status(), 200, await read.text());
    const unassigned = (await read.json()).data;
    assert.equal(unassigned.repositoryAccess?.githubInstallationId, undefined);
    assert.equal(unassigned.repositoryAssignmentVersion, undefined);

    const winningSave = responseTo(second, "PATCH", agentUrl);
    await saveButton(second).click();
    const saved = await winningSave;
    assert.equal(saved.status(), 200, await saved.text());
    winningExpectation = saved.request().postDataJSON().expectedRepositoryAssignmentVersion;
    const stored = await fixture.request("GET", agentPath);
    assert.equal(stored.status, 200);
    winner = stored.data;
    assert.deepEqual(winner.repositoryAccess, (await saved.json()).data.repositoryAccess);
    assert.match(winner.repositoryAssignmentVersion, /^[a-f0-9]{32}$/);
    assert.equal(winner.repositoryAccess.githubAppClientId, clientId);
    assert.equal(winner.repositoryAccess.githubInstallationId, fixtureInstallationId);
    assert.deepEqual(winner.repositoryAccess.repositories, []);
  } finally {
    held.release();
  }

  const late = await lateSave;
  const after = await fixture.request("GET", agentPath);
  assert.equal(after.status, 200);
  const repositories = (access: RepositoryAccess) =>
    access.repositories.map(({ repository }) => repository).join(",") || "none";
  t.diagnostic(
    `first-assignment stale HTTP=${late.status()}; saved=${repositories(after.data.repositoryAccess)}`,
  );
  assert.equal(late.status(), 409, await late.text());
  assert.equal(late.request().postDataJSON().expectedRepositoryAssignmentVersion, null);
  assert.equal(winningExpectation, null);
  const { error } = await late.json();
  assert.equal(error.code, "RESOURCE_CONFLICT");
  assert.deepEqual(error.details, [
    { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
  ]);
  assert.equal(after.data.repositoryAssignmentVersion, winner.repositoryAssignmentVersion);
  assert.deepEqual(after.data.repositoryAccess, winner.repositoryAccess);

  const reload = first.getByRole("button", { name: "Reload draft", exact: true });
  await reload.waitFor({ state: "visible" });
  assert.equal(await saveButton(first).isDisabled(), true);
  const reread = responseTo(first, "GET", agentUrl);
  await reload.click();
  const refreshed = await reread;
  assert.equal(refreshed.status(), 200, await refreshed.text());
  assert.equal(
    (await refreshed.json()).data.repositoryAssignmentVersion,
    winner.repositoryAssignmentVersion,
  );
  // The Agent GET can finish before the previous editor is replaced.
  await first.getByRole("status").filter({ hasText: "Draft reloaded." }).waitFor();
  const site = repositoryCheckbox(first, "acme/site");
  await site.waitFor();
  assert.equal(await site.isChecked(), false);
  await site.check();
  const retry = responseTo(first, "PATCH", agentUrl);
  await saveButton(first).click();
  const resaved = await retry;
  assert.equal(resaved.status(), 200, await resaved.text());
  assert.equal(
    resaved.request().postDataJSON().expectedRepositoryAssignmentVersion,
    winner.repositoryAssignmentVersion,
  );
  const selected = await fixture.request("GET", agentPath);
  assert.equal(selected.status, 200);
  assert.equal(repositories(selected.data.repositoryAccess), "acme/site");
  assert.notEqual(selected.data.repositoryAssignmentVersion, winner.repositoryAssignmentVersion);
  t.diagnostic("first-assignment Reload draft HTTP=200; deliberate versioned retry HTTP=200");
});

test("Agent PATCH checks first GitHub assignment expectations and skips discovery for malformed or unauthorized requests", async (t) => {
  const { fixture, namespaceId, github, clientId } = await initialAssignmentConsole(t);
  const namespace = `/namespaces/${namespaceId}`;
  const modelSource = await fixture.request("POST", namespace + "/credential-sources", {
    body: {
      name: "Initial assignment model",
      type: "static",
      config: { provider_preset: "openai" },
      secret: "synthetic-initial-assignment-model",
    },
  });
  assert.equal(modelSource.status, 201, JSON.stringify(modelSource.body));
  const sourceId = modelSource.data.id;
  const configuration = await fixture.createConfiguration(
    namespaceId,
    createHarnessConfiguration("openclaw", "gpt-4.1"),
  );
  const configurationId = configuration.id;
  const created = await fixture.request("POST", namespace + "/agents", {
    body: {
      name: "Initial assignment API",
      configurationId,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId },
      credentialSources: [{ sourceId }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agentPath = namespace + "/agents/" + created.data.id;
  const pair = { githubAppClientId: clientId, githubInstallationId: fixtureInstallationId };
  const options = await fixture.request(
    "GET",
    agentPath + "/repository-options?" + new URLSearchParams(pair),
  );
  assert.equal(options.status, 200);
  const [site] = options.data;
  assert.equal(site.githubSelection.repository, "acme/site");
  const assignment: RepositoryAccess = {
    ...pair,
    defaultProfile: "github-repository",
    repositories: [],
  };
  const accountOnly = { configurationId, repositoryAccess: assignment };
  const selectedRepository = {
    configurationId,
    repositoryAccess: {
      ...assignment,
      repositories: [
        {
          repositoryRef: site.repositoryRef,
          repository: site.githubSelection.repository,
          review: site.githubSelection.review,
          access: "read",
        },
      ],
    },
  };
  const initial = await fixture.request("PATCH", agentPath, {
    body: { ...selectedRepository, expectedRepositoryAssignmentVersion: null },
  });
  assert.equal(initial.status, 200);
  assert.match(initial.data.repositoryAssignmentVersion, /^[a-f0-9]{32}$/);
  const selected = await fixture.request("GET", agentPath);
  assert.equal(selected.status, 200);
  assert.deepEqual(selected.data.repositoryAccess, initial.data.repositoryAccess);
  // Re-saving the same selection still checks live policy. A removal would skip discovery.
  const beforeReview = github.issuesOfTokens.length;
  const reviewed = await fixture.request("PATCH", agentPath, {
    body: {
      ...selectedRepository,
      expectedRepositoryAssignmentVersion: selected.data.repositoryAssignmentVersion,
    },
  });
  assert.equal(reviewed.status, 200);
  assert.deepEqual(reviewed.data.repositoryAccess, selected.data.repositoryAccess);
  assert.equal(
    reviewed.data.repositoryAssignmentVersion,
    selected.data.repositoryAssignmentVersion,
  );
  const tokenIssues = github.issuesOfTokens.length;
  assert.ok(tokenIssues > beforeReview, "a valid non-shrinking edit must start discovery");

  for (const malformed of [false, 42, "0".repeat(31), {}]) {
    const refused = await fixture.request("PATCH", agentPath, {
      body: { ...selectedRepository, expectedRepositoryAssignmentVersion: malformed },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, "INVALID_REQUEST");
  }
  assert.equal(github.issuesOfTokens.length, tokenIssues);
  const afterMalformed = await fixture.request("GET", agentPath);
  assert.equal(afterMalformed.status, 200);
  assert.equal(
    afterMalformed.data.repositoryAssignmentVersion,
    selected.data.repositoryAssignmentVersion,
  );
  assert.deepEqual(afterMalformed.data.repositoryAccess, selected.data.repositoryAccess);

  // Omitting the condition still allows existing API clients to edit the assignment.
  const legacy = await fixture.request("PATCH", agentPath, { body: accountOnly });
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.data.repositoryAccess, assignment);
  const clear = {
    configurationId,
    repositoryAccess: { defaultProfile: assignment.defaultProfile, repositories: [] },
  };
  const missingClear = await fixture.request("PATCH", agentPath, { body: clear });
  assert.equal(missingClear.status, 409);
  const nullClear = await fixture.request("PATCH", agentPath, {
    body: { ...clear, expectedRepositoryAssignmentVersion: null },
  });
  assert.equal(nullClear.status, 409);
  const nullWithoutRepositoryAccess = await fixture.request("PATCH", agentPath, {
    body: { configurationId, expectedRepositoryAssignmentVersion: null },
  });
  assert.equal(nullWithoutRepositoryAccess.status, 409);
  assert.equal(nullWithoutRepositoryAccess.body.error.code, "RESOURCE_CONFLICT");
  assert.deepEqual(nullWithoutRepositoryAccess.body.error.details, [
    { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
  ]);
  const cleared = await fixture.request("PATCH", agentPath, {
    body: {
      ...clear,
      expectedRepositoryAssignmentVersion: legacy.data.repositoryAssignmentVersion,
    },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.repositoryAssignmentVersion, undefined);
  assert.equal(cleared.data.repositoryAccess.githubInstallationId, undefined);
  const nullUnassignedWithoutRepositoryAccess = await fixture.request("PATCH", agentPath, {
    body: { configurationId, expectedRepositoryAssignmentVersion: null },
  });
  assert.equal(nullUnassignedWithoutRepositoryAccess.status, 200);
  assert.equal(nullUnassignedWithoutRepositoryAccess.data.repositoryAssignmentVersion, undefined);

  // An absence expectation never grants authority to assign the account.
  const member = await fixture.createNamespaceMember(
    "initial-assignment-reader",
    namespaceId,
    memberWriteWithout(["update", "agent"]),
  );
  const memberSession = await fixture.signIn(member.credentials);
  const beforeDenial = github.issuesOfTokens.length;
  const { response: denied, denials } = await denialsDuring(fixture.auditSink, () =>
    fixture.request("PATCH", agentPath, {
      session: memberSession,
      body: { ...accountOnly, expectedRepositoryAssignmentVersion: null },
    }),
  );
  assert.equal(denied.status, 403);
  assert.deepEqual(denials, [{ action: "update", kind: "agent", id: created.data.id }]);
  assert.equal(github.issuesOfTokens.length, beforeDenial);
  const unassigned = await fixture.request("GET", agentPath);
  assert.equal(unassigned.status, 200);
  assert.equal(unassigned.data.repositoryAssignmentVersion, undefined);
  assert.equal(unassigned.data.repositoryAccess.githubInstallationId, undefined);
  const legacyAssignment = await fixture.request("PATCH", agentPath, { body: accountOnly });
  assert.equal(legacyAssignment.status, 200);
  assert.deepEqual(legacyAssignment.data.repositoryAccess, assignment);
  t.diagnostic(
    `initial-assignment API valid edit=200 with discovery (+${tokenIssues - beforeReview}); malformed=400 and no-authority=403 with zero discovery; legacy and versioned Clear preserved`,
  );
});

test("Console approves a discovered GitHub account and saves only assigned repositories by stable identity", async (t) => {
  const setup = await discoveryConsole(t);
  const { github, githubServer, apiOrigin } = setup;
  const { fixture, namespaceId } = setup;
  const { page } = await newPage(t, fixture);
  await login(page, fixture, "/console/credentials/credential-clients?namespace=" + namespaceId);
  await page.getByRole("button", { name: "Register client", exact: true }).waitFor();
  await page.clock.install();
  const form = page.getByRole("dialog", { name: "Register credential client" });
  const file = form.getByLabel("Private key file");
  const verify = async () => {
    await file.setInputFiles({
      name: "app.pem",
      mimeType: "application/x-pem-file",
      buffer: Buffer.from(github.privateKey.export({ type: "pkcs8", format: "pem" })),
    });
    await form.getByRole("button", { name: "Verify App" }).click();
    await form.getByLabel("acme installation " + fixtureInstallationId).waitFor();
  };
  const open = async () => {
    await page.getByRole("button", { name: "Register client", exact: true }).click();
    await form.getByLabel("Client type").selectOption("github-app");
    await form.getByLabel("GitHub App ID").fill(fixtureAppId);
    await verify();
  };
  await open();
  const register = form.getByRole("button", { name: "Register client", exact: true });
  assert.equal(await register.isDisabled(), true);
  await page.clock.fastForward(300_001);
  await form.getByText(/key selection expired/).waitFor();
  assert.equal(await file.inputValue(), "");
  await verify();
  await form.getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual((await fixture.request("GET", "/credential-clients")).data, []);

  await open();
  await form.getByLabel("acme installation " + fixtureInstallationId).check();
  assert.equal(await form.getByLabel("example installation 42").isChecked(), false);
  // Lose the reply after the real server commits. Reconcile by registration ID
  // without resending the key or creating a duplicate Client.
  await page.route(
    fixture.origin + "/credential-clients",
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      await route.abort();
    },
    { times: 1 },
  );
  await register.click();
  const access = page.getByRole("dialog", { name: "GitHub repository access" });
  await access.getByRole("button", { name: /acme\/site/ }).click();
  const clients = (await fixture.request("GET", "/credential-clients")).data;
  assert.equal(clients.length, 1);
  assert.deepEqual(clients[0].allowedTokenUrls, [
    apiOrigin + "/app/installations/" + fixtureInstallationId + "/access_tokens",
  ]);
  assert.equal(clients[0].namespaceId, namespaceId);
  assert.equal(await access.getByRole("combobox").count(), 1);
  await access.getByLabel("Repository grants", { exact: true }).selectOption("read");
  await access.getByRole("button", { name: "Save repository access" }).click();
  await access.getByText("Saved access for acme/site.").waitFor();
  await access.getByRole("button", { name: "Close" }).click();

  const { page: editor, agents } = await openRepositoryCreate(t, setup);
  // The administrator can assign the account without selecting any repository.
  await editor.getByLabel("GitHub account and Client").selectOption("0");
  await editor.getByLabel(/Assign this account to the Agent/).check();
  const created = responseTo(editor, "POST", fixture.origin + agents);
  await editor.getByRole("button", { name: "Save Agent draft" }).click();
  const reply = await created;
  assert.equal(reply.status(), 201, await reply.text());
  const agent = (await reply.json()).data;
  assert.equal(agent.repositoryAccess.githubAppClientId, clients[0].id);
  assert.equal(agent.repositoryAccess.githubInstallationId, fixtureInstallationId);
  assert.deepEqual(agent.repositoryAccess.repositories, []);
  await editor.waitForURL(/\/console\/agents\/[^/?]+\?revision=draft/);

  await t.test("an assigned account alone cannot retry a rejected repository save", async (t) => {
    const { page, requests } = await openRepositoryCreate(t, setup, "Site editor");
    const account = page.getByLabel("GitHub account and Client");
    await account.selectOption("0");
    const assign = page.getByLabel(/Assign this account to the Agent/);
    await assign.check();
    const site = repositoryCheckbox(page, "acme/site");
    await site.check();
    const save = page.getByRole("button", { name: "Save Agent draft" });

    // Refuse the real Agent POST only after the Configuration has been saved.
    const configs = `/namespaces/${namespaceId}/configurations`;
    const url = fixture.origin + agents;
    const held = await holdRequests(t, page, url, { method: "POST", once: true });
    const refused = responseTo(page, "POST", url);
    const [config] = await Promise.all([
      responseTo(page, "POST", fixture.origin + configs),
      save.click(),
    ]);
    assert.equal(config.status(), 201);
    const configurationId = resource(record(await config.json()).data).id;
    await held.requested;
    const denial = restrict(fixture.policy, "create", "agent", { namespaceId });
    try {
      held.release();
      assert.equal((await refused).status(), 403);
    } finally {
      liftRestriction(fixture.policy, denial);
    }
    await page.getByRole("button", { name: "Reload repository choices" }).click();
    await page.getByText(/Repository choices reloaded/).waitFor();
    await openCreateTab(page, "repositories");
    await page.getByRole("button", { name: "Remove acme/site" }).click();
    assert.equal(await save.isDisabled(), true);
    assert.equal(await assign.isVisible(), false);
    assert.equal(await account.inputValue(), "0");
    const reason = await accessibleDescription(save);
    assert.match(
      reason,
      /Choose at least one approved repository.*without repository grants.*Start a new draft/,
    );
    assert.equal(await page.getByText(reason, { exact: true }).isVisible(), true);
    await save.press("Enter");
    assert.ok(await hasFocus(save));
    await openCreateTab(page, "basics");
    await page
      .locator("#create-agent-form")
      .evaluate((form: HTMLFormElement) => form.requestSubmit());
    assert.ok(await hasFocus(page.locator(".repository-selection")));
    await settlePageRequests(page);
    assert.equal(pathRequests(requests, "POST", agents).length, 1);

    await site.check();
    await waitForEnabled(save);
    assert.equal(await accessibleDescription(save), "");
    const retry = responseTo(page, "POST", url);
    await save.press("Enter");
    const saved = await retry;
    assert.equal(saved.status(), 201);
    const draft = record(record(await saved.json()).data);
    assert.equal(draft.name, "Site editor");
    assert.equal(draft.configurationId, configurationId);
    const rows = items(record(draft.repositoryAccess).repositories);
    assert.deepEqual(
      rows.map((row) => record(row).repositoryRef),
      ["73"],
    );
    assert.equal(pathRequests(requests, "POST", configs).length, 1);
    assert.equal(pathRequests(requests, "POST", agents).length, 2);
  });

  await t.test("a stale GitHub Clear offers Reload draft on the first refused Save", async () => {
    const agentPath = agents + "/" + agent.id;
    const agentUrl = fixture.origin + agentPath;
    const assigned = await fixture.request("GET", agentPath);
    assert.equal(assigned.status, 200);
    assert.deepEqual(assigned.data.repositoryAccess, agent.repositoryAccess);
    const originalVersion = assigned.data.repositoryAssignmentVersion;
    assert.match(originalVersion, /^[a-f0-9]{32}$/);

    await editor.goto(String(detailUrl(fixture, namespaceId, agent.id, "draft", "repositories")));
    const account = editor.getByLabel(/Assign this account to the Agent/);
    assert.equal(await account.isChecked(), true);
    await account.uncheck();
    const saveAccess = editor.getByRole("button", { name: "Save repository access" });
    const requests = apiRequests(editor, fixture.origin);
    let replacementVersion: string | undefined;

    // The preflight GET reaches OCC normally. Pause the first PATCH before sending it and
    // replace the saved assignment through the real API with the same Client and account.
    await editor.route(agentUrl, async (route) => {
      if (route.request().method() === "PATCH" && replacementVersion === undefined) {
        const body = route.request().postDataJSON();
        assert.equal(body.expectedRepositoryAssignmentVersion, originalVersion);
        assert.equal(body.repositoryAccess.githubInstallationId, undefined);
        const clear = await fixture.request("PATCH", agentPath, { body });
        assert.equal(clear.status, 200);
        const replace = await fixture.request("PATCH", agentPath, {
          body: {
            configurationId: assigned.data.configurationId,
            repositoryAccess: assigned.data.repositoryAccess,
          },
        });
        assert.equal(replace.status, 200);
        assert.deepEqual(replace.data.repositoryAccess, assigned.data.repositoryAccess);
        replacementVersion = replace.data.repositoryAssignmentVersion;
        assert.match(replace.data.repositoryAssignmentVersion, /^[a-f0-9]{32}$/);
        assert.notEqual(replacementVersion, originalVersion);
      }
      await route.continue();
    });
    const refused = responseTo(editor, "PATCH", agentUrl);
    await saveAccess.click();
    const conflict = await refused;
    assert.equal(conflict.status(), 409, await conflict.text());
    assert.ok(replacementVersion);
    await editor.unroute(agentUrl);
    const after = await fixture.request("GET", agentPath);
    assert.equal(after.status, 200);
    assert.deepEqual(after.data.repositoryAccess, assigned.data.repositoryAccess);
    assert.equal(after.data.repositoryAssignmentVersion, replacementVersion);

    const reload = editor.getByRole("button", { name: "Reload draft", exact: true });
    await reload.waitFor({ state: "visible", timeout: 5_000 });
    await editor
      .getByRole("alert")
      .filter({ hasText: "The GitHub account assignment changed." })
      .waitFor();
    assert.equal(await saveAccess.isDisabled(), true);
    assert.deepEqual((await conflict.json()).error.details, [
      { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
    ]);
    await reload.click();
    await editor.getByRole("status").filter({ hasText: "Draft reloaded." }).waitFor();
    assert.equal(await account.isChecked(), true);
    assert.equal(pathRequests(requests, "PATCH", agentPath).length, 1);
  });

  // An ordinary editor can choose from the assignment without managing Clients.
  const member = await fixture.createNamespaceMember(
    "repository-editor",
    namespaceId,
    MEMBER_WRITE,
  );
  const { page: memberPage } = await newPage(t, fixture);
  const draft = String(detailUrl(fixture, namespaceId, agent.id, "draft", "repositories"));
  // Vary only the presentation label on OCC's actual option. The saved path
  // and review must still pass the server's identity checks at save and deploy.
  await memberPage.route(
    (url) =>
      url.pathname === agents + "/" + agent.id + "/repository-options" &&
      url.searchParams.has("githubInstallationId"),
    async (route) => {
      const response = await route.fetch();
      const catalog: RepositoryOptionListResponse = await response.json();
      assert.equal(catalog.data[0]!.githubSelection?.issueCreation, false);
      catalog.data[0]!.displayName = "Website";
      await route.fulfill({ response, json: catalog });
    },
    { times: 1 },
  );
  await login(memberPage, fixture, draft, member.credentials);
  await memberPage.getByRole("checkbox", { name: /Website.*acme\/site/ }).check();
  assert.equal(await repositoryCheckbox(memberPage, "acme/payroll").count(), 0);
  assert.deepEqual(
    await memberPage.getByLabel("GitHub access for acme/site").locator("option").allTextContents(),
    ["Read-only Git"],
  );
  const saved = responseTo(memberPage, "PATCH", fixture.origin + agents + "/" + agent.id);
  await memberPage.getByRole("button", { name: "Save repository access" }).click();
  const assignment = await saved;
  assert.equal(assignment.status(), 200, await assignment.text());
  await memberPage.getByText("Repository access saved.").waitFor();
  // Live selection already fixes the Git grant. A second network editor would
  // offer conflicting permissions the deployment cannot accept.
  assert.equal(await memberPage.getByRole("button", { name: "Manage permissions" }).count(), 0);
  const selections = (await assignment.json()).data.repositoryAccess.repositories;
  assert.equal(selections.length, 1);
  const selected = selections[0];
  assert.equal(selected.repositoryRef, "73");
  assert.equal(selected.repository, "acme/site");
  assert.equal(selected.access, "read");

  // Reach real admission through Deploy. This fixture stops before Worker activation.
  const beforeDeploy = github.issuesOfTokens.length;
  await editor.reload();
  const deployment = responseTo(
    editor,
    "POST",
    fixture.origin + agents + "/" + agent.id + "/deploy",
  );
  await editor.getByLabel("Development mode").check();
  await editor.getByRole("button", { name: "Deploy new version", exact: true }).click();
  const admitted = await deployment;
  assert.equal(admitted.status(), 202, await admitted.text());
  const issued = github.issuesOfTokens
    .slice(beforeDeploy)
    .filter(({ permissions }) => permissions.contents);
  assert.equal(issued.length, 1);
  assert.deepEqual(issued[0]!.repositoryIds, [73]);
  assert.deepEqual(issued[0]!.permissions, {
    metadata: "read",
    contents: "read",
    checks: "read",
    statuses: "read",
    issues: "read",
    pull_requests: "read",
  });
  await editor.getByText("Read-only admitted snapshot.").waitFor();
  await editor.getByText("acme/site · Read-only Git", { exact: true }).waitFor();

  // Both repositories now permit pushes, but only payroll permits opening pull
  // requests. One installation token cannot express those two Write grants.
  const path = `/credential-clients/${clients[0].id}/github-app/installations/${fixtureInstallationId}/repositories`;
  const policy = await fixture.request("GET", path + "?savedOnly=true");
  const expanded = await fixture.request("PUT", path, {
    body: {
      version: policy.data.version,
      changes: [
        {
          repositoryId: "73",
          repository: "acme/site",
          namespaces: [{ namespaceId, access: "write" }],
        },
        {
          repositoryId: "74",
          repository: "acme/payroll",
          namespaces: [{ namespaceId, access: "write", apiLimits: { pull_requests: "write" } }],
        },
      ],
    },
  });
  assert.equal(expanded.status, 200);
  await memberPage.goto(draft);
  const siteChoice = repositoryCheckbox(memberPage, "acme/site");
  const payrollChoice = repositoryCheckbox(memberPage, "acme/payroll");
  const siteAccess = memberPage.getByLabel("GitHub access for acme/site");
  const payrollAccess = memberPage.getByLabel("GitHub access for acme/payroll");
  const save = memberPage.getByRole("button", { name: "Save repository access" });
  const undo = memberPage.getByRole("button", { name: "Undo", exact: true });

  // Undo restores the old review. Explicitly choosing the site again accepts
  // the new review without widening its saved Read grant.
  const stale = memberPage.getByText(/GitHub policy is unavailable or the repository changed/);
  await stale.waitFor();
  await siteChoice.uncheck();
  await undo.click();
  await stale.waitFor();
  await siteChoice.uncheck();
  await siteChoice.check();
  assert.equal(await siteAccess.inputValue(), "read");

  // Only the new choice starts at its reviewed limit. Neither mixed Git
  // levels nor matching Write levels with different API permissions can save.
  await payrollChoice.check();
  assert.equal(await payrollAccess.inputValue(), "write");
  await memberPage.getByText(/Choose the same Git access for every repository/).waitFor();

  // Describe the chosen level, even when a broader grant is available.
  assert.equal(
    await accessibleDescription(siteAccess),
    "Clone and fetch code without pushing changes.",
  );
  assert.equal(
    await accessibleDescription(payrollAccess),
    "Read and push code. File issues and open PRs if the runtime and GitHub allow it for every selected repository. Issue edits, PR reviews, approvals and merges also require issue and PR reads.",
  );
  assert.equal(await save.isDisabled(), true);
  await siteAccess.selectOption("write");
  assert.equal(
    await accessibleDescription(siteAccess),
    "Read and push code. File issues if the runtime and GitHub allow it for every selected repository.",
  );
  await memberPage
    .getByRole("alert")
    .filter({ hasText: /pull request writes/ })
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  await siteAccess.selectOption("read");
  await payrollAccess.selectOption("read");
  await memberPage.getByRole("button", { name: "Remove acme/payroll" }).click();
  await undo.click();
  assert.equal(await payrollAccess.inputValue(), "read");

  // Rechecking keeps both choices, even after the second removal replaces Undo.
  await payrollChoice.uncheck();
  await siteChoice.uncheck();
  await siteChoice.check();
  await payrollChoice.check();
  assert.equal(await siteAccess.inputValue(), "read");
  assert.equal(await payrollAccess.inputValue(), "read");
  const both = responseTo(memberPage, "PATCH", fixture.origin + agents + "/" + agent.id);
  await save.click();
  const read = await both;
  assert.equal(read.status(), 200, await read.text());
  const reviewed: RepositoryAccess = (await read.json()).data.repositoryAccess;
  const site = reviewed.repositories.find((item) => item.repository === "acme/site");
  const payroll = reviewed.repositories.find((item) => item.repository === "acme/payroll");
  assert.ok(site && payroll);
  assert.equal(site.access, "read");
  assert.equal(payroll.access, "read");
  assert.notEqual(site.review, selected.review);
  assert.deepEqual(record(record(read.request().postDataJSON()).repositoryAccess).repositories, [
    { repositoryRef: "73", repository: "acme/site", review: site.review, access: "read" },
    { repositoryRef: "74", repository: "acme/payroll", review: payroll.review, access: "read" },
  ]);
  await memberPage.getByText("Repository access saved.").waitFor();
  assert.equal(await payrollAccess.inputValue(), "read");

  await t.test("Create Agent keeps Read on recheck after Refresh", async (child) => {
    const { page: createPage } = await openRepositoryCreate(child, setup, "Site only");
    await createPage.getByLabel("GitHub account and Client").selectOption("0");
    const kept = repositoryCheckbox(createPage, "acme/site");
    const removed = repositoryCheckbox(createPage, "acme/payroll");
    const grant = createPage.getByLabel("GitHub access for acme/payroll");
    await kept.check();
    await removed.check();
    assert.equal(await grant.inputValue(), "write");
    await grant.selectOption("read");
    await removed.uncheck();

    // Keep the account through the site selection. Refresh rebuilds the form from the draft.
    const original = await createPage.locator("#create-agent-form").elementHandle();
    assert.ok(original);
    await createPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await createPage.waitForFunction((node) => !node.isConnected, original);
    await openCreateTab(createPage, "repositories");
    assert.equal(await kept.isChecked(), true);
    assert.equal(await removed.isChecked(), false);
    await removed.check();
    assert.equal(await grant.inputValue(), "read");
    await removed.uncheck();

    // Refresh preserves the saved Source. Only the checked site belongs in the draft.
    await openCreateTab(createPage, "basics");
    const post = responseTo(createPage, "POST", fixture.origin + agents);
    await createPage.getByRole("button", { name: "Save Agent draft" }).click();
    const response = await post;
    assert.equal(response.status(), 201, await response.text());
    const sent = record(record(response.request().postDataJSON()).repositoryAccess);
    assert.deepEqual(sent.repositories, [
      { repositoryRef: "73", repository: "acme/site", review: site.review, access: "write" },
    ]);
    const savedAgent = record(record(await response.json()).data);
    assert.deepEqual(record(savedAgent.repositoryAccess).repositories, sent.repositories);
  });

  await t.test(
    "a stale repository edit cannot overwrite another member's saved selection",
    async (t) => {
      const secondMember = await fixture.createNamespaceMember(
        "repository-editor-two",
        namespaceId,
        MEMBER_WRITE,
      );
      const { page: secondPage } = await newPage(t, fixture);
      await login(secondPage, fixture, draft, secondMember.credentials);
      assert.notEqual(memberPage.context(), secondPage.context());
      const agentPath = agents + "/" + agent.id;
      const agentUrl = fixture.origin + agentPath;
      const before = await fixture.request("GET", agentPath);
      assert.equal(before.status, 200);
      assert.match(before.data.repositoryAssignmentVersion, /^[a-f0-9]{32}$/);
      assert.deepEqual(before.data.repositoryAccess, reviewed);

      await memberPage.getByRole("button", { name: "Remove acme/payroll" }).click();
      await secondPage.getByRole("button", { name: "Remove acme/site" }).click();
      const held = await holdRequests(t, memberPage, agentUrl, {
        method: "PATCH",
        once: true,
      });
      const preflight = responseTo(memberPage, "GET", agentUrl);
      const staleSave = responseTo(memberPage, "PATCH", agentUrl);
      async function saveSecondMember() {
        try {
          await save.click();
          await held.requested;
          const fresh = await preflight;
          assert.equal(fresh.status(), 200, await fresh.text());
          assert.equal(
            (await fresh.json()).data.repositoryAssignmentVersion,
            before.data.repositoryAssignmentVersion,
          );

          const secondSave = responseTo(secondPage, "PATCH", agentUrl);
          await secondPage.getByRole("button", { name: "Save repository access" }).click();
          const response = await secondSave;
          assert.equal(response.status(), 200, await response.text());
          const winner = await fixture.request("GET", agentPath);
          assert.equal(winner.status, 200);
          assert.notEqual(
            winner.data.repositoryAssignmentVersion,
            before.data.repositoryAssignmentVersion,
          );
          assert.equal(winner.data.repositoryAccess.githubAppClientId, reviewed.githubAppClientId);
          assert.equal(
            winner.data.repositoryAccess.githubInstallationId,
            reviewed.githubInstallationId,
          );
          assert.deepEqual(winner.data.repositoryAccess.repositories, [payroll]);
          return winner.data;
        } finally {
          held.release();
        }
      }
      const winner = await saveSecondMember();
      const stale = await staleSave;
      const actual = await fixture.request("GET", agentPath);
      assert.equal(actual.status, 200);
      const stored = actual.data.repositoryAccess.repositories.map(
        (repository: { repository: string }) => repository.repository,
      );
      t.diagnostic(
        `assigned-save HTTP=${stale.status()}; winner=acme/payroll; stored=${stored.join(",")}; sent-old-version=${stale.request().postDataJSON().expectedRepositoryAssignmentVersion === before.data.repositoryAssignmentVersion}`,
      );
      assert.equal(stale.status(), 409, await stale.text());
      assert.equal(
        stale.request().postDataJSON().expectedRepositoryAssignmentVersion,
        before.data.repositoryAssignmentVersion,
      );
      const conflict = (await stale.json()).error;
      assert.equal(conflict.code, "RESOURCE_CONFLICT");
      assert.deepEqual(conflict.details, [
        { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
      ]);
      assert.equal(actual.data.repositoryAssignmentVersion, winner.repositoryAssignmentVersion);
      assert.deepEqual(actual.data.repositoryAccess, winner.repositoryAccess);

      const reload = memberPage.getByRole("button", {
        name: "Reload draft",
        exact: true,
      });
      await reload.waitFor({ state: "visible" });
      assert.equal(await save.isDisabled(), true);
      const reread = responseTo(memberPage, "GET", agentUrl);
      await reload.click();
      const refreshed = await reread;
      assert.equal(refreshed.status(), 200, await refreshed.text());
      assert.equal(
        (await refreshed.json()).data.repositoryAssignmentVersion,
        winner.repositoryAssignmentVersion,
      );
      // Reload keeps the member’s Read choice even though Write is still available.
      assert.equal(await payrollAccess.inputValue(), "read");
      assert.equal(await repositoryCheckbox(memberPage, "acme/payroll").isChecked(), true);
      assert.equal(
        await accessibleDescription(payrollAccess),
        "Clone and fetch code without pushing changes.",
      );
      await siteChoice.check();
      await siteAccess.selectOption("read");
      const retry = responseTo(memberPage, "PATCH", agentUrl);
      await save.click();
      const retried = await retry;
      assert.equal(retried.status(), 200, await retried.text());
      assert.equal(
        retried.request().postDataJSON().expectedRepositoryAssignmentVersion,
        winner.repositoryAssignmentVersion,
      );
      const settled = await fixture.request("GET", agentPath);
      assert.equal(settled.status, 200);
      assert.deepEqual(
        settled.data.repositoryAccess.repositories
          .map((repository: { repository: string }) => repository.repository)
          .sort(),
        ["acme/payroll", "acme/site"],
      );
      t.diagnostic("assigned-save Reload draft HTTP=200; deliberate fresh retry HTTP=200");
    },
  );

  // An API client can specify the inherited profile explicitly. After a rename,
  // the editor can still remove payroll if the stale site entry stays identical.
  const retained = { ...site, profile: "github-repository" };
  const explicit = await fixture.request("PATCH", agents + "/" + agent.id, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: { ...reviewed, repositories: [retained, payroll] },
    },
  });
  assert.equal(explicit.status, 200);
  github.setRepositories([{ repositoryId: "73", repository: "acme/renamed" }]);
  await memberPage.goto(draft);
  await memberPage.getByRole("button", { name: "Remove acme/payroll" }).click();
  const reduced = responseTo(memberPage, "PATCH", fixture.origin + agents + "/" + agent.id);
  await save.click();
  const partial = await reduced;
  assert.equal(partial.status(), 200, await partial.text());
  assert.deepEqual((await partial.json()).data.repositoryAccess.repositories, [retained]);
  await t.test(
    "overlapping removals offer Reload draft on the first refused Save",
    async (child) => {
      const agentPath = agents + "/" + agent.id;
      const controller = checkedController(fixture.controller);
      const prepare = controller.prepareUpdateAgent.bind(controller);
      // Let a second editor commit the same removal between the real preparation and save.
      const pause = child.mock.method(
        controller,
        "prepareUpdateAgent",
        async (...args: Parameters<typeof prepare>) => {
          const commit = await prepare(...args);
          pause.mock.restore();
          const winner = await fixture.request("PATCH", agentPath, {
            body: {
              configurationId: agent.configurationId,
              repositoryAccess: agent.repositoryAccess,
            },
          });
          assert.equal(winner.status, 200);
          assert.deepEqual(winner.data.repositoryAccess, agent.repositoryAccess);
          return commit;
        },
      );
      await memberPage.getByRole("button", { name: "Remove acme/site" }).click();
      const refused = responseTo(memberPage, "PATCH", fixture.origin + agentPath);
      await save.click();
      const conflict = await refused;
      assert.equal(conflict.status(), 409, await conflict.text());
      const { error } = await conflict.json();
      assert.equal(error.code, "RESOURCE_CONFLICT");
      assert.deepEqual(error.details, [
        { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
      ]);
      const reload = memberPage.getByRole("button", { name: "Reload draft", exact: true });
      await reload.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await save.isDisabled(), true);
      await reload.click();
      await memberPage.getByText("Draft reloaded.", { exact: true }).waitFor();
      const current = await fixture.request("GET", agentPath);
      assert.deepEqual(current.data.repositoryAccess, agent.repositoryAccess);
    },
  );

  // The old assignment was withdrawn. Explicitly approve the renamed path.
  const manage = page.getByRole("button", { name: /Manage repositories for/ });
  await manage.click();
  await access.getByRole("button", { name: /acme\/renamed/ }).click();
  const level = access.getByLabel("Repository grants", { exact: true });
  assert.equal(await level.inputValue(), "none");
  await level.selectOption("write");
  await access.getByRole("button", { name: "Save repository access" }).click();
  await access.getByText("Saved access for acme/renamed.").waitFor();
  await access.getByRole("button", { name: "Close" }).click();

  await t.test(
    "a changed GitHub approval offers current choices without resubmitting",
    async () => {
      const agentPath = agents + "/" + agent.id;
      const agentUrl = fixture.origin + agentPath;
      const before = await fixture.request("GET", agentPath);
      assert.equal(before.status, 200);
      const version = before.data.repositoryAssignmentVersion;
      assert.match(version, /^[a-f0-9]{32}$/);
      const requests = apiRequests(memberPage, fixture.origin);
      const account = new URLSearchParams({
        githubAppClientId: clients[0].id,
        githubInstallationId: fixtureInstallationId,
      });
      async function nextReview() {
        const response = await responseTo(
          memberPage,
          "GET",
          agentUrl + "/repository-options?" + account,
        );
        assert.equal(response.status(), 200, await response.text());
        const catalog: RepositoryOptionListResponse = await response.json();
        const option = catalog.data.find((item) => item.repositoryRef === "73")?.githubSelection;
        assert.ok(option);
        assert.equal(option.repository, "acme/renamed");
        assert.equal(option.apiLimits?.pull_requests, "write");
        assert.equal(option.access, "write");
        assert.match(option.review, /^[a-f0-9]{64}$/);
        return option.review;
      }
      const loaded = nextReview();
      await memberPage.goto(draft);
      const original = await loaded;
      const choice = repositoryCheckbox(memberPage, "acme/renamed");
      const git = memberPage.getByLabel("GitHub access for acme/renamed");
      await choice.check();
      await git.selectOption("write");

      // The administrator refreshes the Client while the member is editing. Only Issues
      // narrows. Git still permits writes, but the member's review no longer covers the grant.
      const installation = github.installations[0]!;
      assert.equal(installation.permissions.issues, "write");
      installation.permissions = { ...installation.permissions, issues: "read" };
      const approvals = await fixture.request(
        "GET",
        `/credential-clients/${clients[0].id}/github-app/installations`,
      );
      assert.equal(approvals.status, 200);
      assert.deepEqual(approvals.data.approved[0].permissions, installation.permissions);
      const refused = responseTo(memberPage, "PATCH", agentUrl);
      await save.click();
      const stale = await refused;
      assert.equal(stale.status(), 409, await stale.text());
      const conflict = (await stale.json()).error;
      assert.equal(conflict.code, "RESOURCE_CONFLICT");
      assert.equal(conflict.details, undefined);
      const sent = stale.request().postDataJSON();
      assert.equal(sent.expectedRepositoryAssignmentVersion, version);
      assert.equal(sent.repositoryAccess.repositories[0].review, original);
      const unchanged = await fixture.request("GET", agentPath);
      assert.equal(unchanged.status, 200);
      assert.equal(unchanged.data.repositoryAssignmentVersion, version);
      assert.deepEqual(unchanged.data.repositoryAccess, before.data.repositoryAccess);

      const editor = memberPage.locator(".agent-card:has(> .repository-selection)");
      assert.equal(
        await editor.getByRole("alert").innerText(),
        "Repository access was not saved. Your edits are still here. Cancel discards them and reloads the GitHub account and repository choices.",
      );
      assert.equal(await choice.isChecked(), true);
      assert.equal(await choice.isEnabled(), true);
      assert.equal(await git.inputValue(), "write");
      const options = nextReview();
      await editor.getByRole("button", { name: "Cancel", exact: true }).click();
      const current = await options;
      assert.notEqual(current, original);
      await choice.and(memberPage.locator("input:enabled")).waitFor();
      assert.equal(await choice.isChecked(), false);
      await choice.check();
      await git.selectOption("write");
      await settlePageRequests(memberPage);
      assert.equal(pathRequests(requests, "PATCH", agentPath).length, 1);
      const retry = responseTo(memberPage, "PATCH", agentUrl);
      await save.click();
      const saved = await retry;
      assert.equal(saved.status(), 200, await saved.text());
      assert.equal(saved.request().postDataJSON().repositoryAccess.repositories[0].review, current);
      await memberPage.getByText("Repository access saved.", { exact: true }).waitFor();
      assert.equal(await git.inputValue(), "write");
      assert.equal(pathRequests(requests, "PATCH", agentPath).length, 2);
      const stored = await fixture.request("GET", agentPath);
      assert.equal(stored.status, 200);
      assert.deepEqual(stored.data.repositoryAccess.repositories, [
        {
          repositoryRef: "73",
          repository: "acme/renamed",
          access: "write",
          review: current,
        },
      ]);
    },
  );

  // Stop GitHub. Remove the Namespace grant and account approval independently.
  githubServer.close();
  githubServer.closeAllConnections();

  // Even the only available account is optional. A failed live check blocks
  // a Git assignment, but clearing it lets the administrator save a model-only draft.
  const { page: draftPage, requests } = await openRepositoryCreate(t, setup, "Model only");
  const account = draftPage.getByLabel("GitHub account and Client");
  const saveDraft = draftPage.getByRole("button", { name: "Create Agent", exact: true });
  await account.waitFor();
  await waitForEnabled(saveDraft);
  assert.deepEqual(
    requests
      .filter(({ path }) => path.startsWith(agents + "/repository-options"))
      .map(({ path }) => path),
    [agents + "/repository-options"],
  );
  await account.selectOption("0");
  await draftPage.getByText(/Repository choices could not be loaded/).waitFor();
  assert.equal(await saveDraft.isDisabled(), true);
  await account.selectOption({ label: "No GitHub account" });
  await openCreateTab(draftPage, "basics");
  const modelOnly = responseTo(draftPage, "POST", fixture.origin + agents);
  await saveDraft.click();
  const result = await modelOnly;
  assert.equal(result.status(), 201, await result.text());
  const modelAgent = (await result.json()).data;
  assert.equal(modelAgent.harnessAuth.method, "credential_source");
  assert.equal(modelAgent.repositoryAccess.githubAppClientId, undefined);
  assert.equal(modelAgent.repositoryAccess.githubInstallationId, undefined);
  assert.deepEqual(modelAgent.repositoryAccess.repositories, []);

  await manage.click();
  await access.getByRole("button", { name: "Review saved access" }).click();
  await access.getByText(/GitHub was not checked/).waitFor();
  await access.getByRole("button", { name: /acme\/renamed/ }).click();
  await level.selectOption("none");
  await access.getByRole("button", { name: "Save repository access" }).click();
  await access.getByText("No Namespace access is saved for this account.").waitFor();
  await access.getByRole("button", { name: "All installations" }).click();
  await access.getByRole("button", { name: "Review installations" }).click();
  await access.getByRole("button", { name: "Review saved access" }).click();
  await access.getByLabel("acme installation " + fixtureInstallationId).uncheck();
  await access.getByRole("button", { name: "Save installations" }).click();
  await access.getByText("This Client has no approved GitHub installations.").waitFor();
});

test("Shared GitHub Client edits preserve other grants and respect a separate Installation limit", async (t) => {
  const { fixture, namespaceId, github } = await discoveryConsole(t);
  const operations = await fixture.createNamespace("Operations", { ready: true });
  const key = {
    appId: fixtureAppId,
    privateKey: github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const preview = await fixture.request("POST", "/credential-clients/github-app/preview", {
    body: key,
  });
  assert.equal(preview.status, 200);
  async function register(displayName: string, scope?: string) {
    const result = await fixture.request("POST", "/credential-clients", {
      body: {
        kind: "github-app",
        displayName,
        namespaceId: scope,
        ...key,
        registrationId: crypto.randomUUID(),
        installations: [preview.data.installations[0]],
      },
    });
    assert.equal(result.status, 201);
    return text(result.data.id);
  }
  const repositories = (id: string) =>
    `/credential-clients/${id}/github-app/installations/${fixtureInstallationId}/repositories`;
  const scoped = repositories(await register("Scoped", namespaceId));
  const sharedId = await register("Shared");
  const shared = repositories(sharedId);
  const site = { repositoryId: "73", repository: "acme/site" };
  const payroll = { repositoryId: "74", repository: "acme/payroll" };
  // Open a searchable account so a save must preserve the administrator's filter.
  github.setRepositories([
    site,
    payroll,
    ...[75, 76, 77, 78].map((id) => ({
      repositoryId: String(id),
      repository: "acme/project-" + id,
    })),
  ]);
  const read = async (path: string) =>
    (await fixture.request("GET", path + "?savedOnly=true")).data;
  // An existing Client grants Write on site. A separate administrator action
  // limits payroll to Read. The shared Client must not change either decision.
  const original = { ...site, namespaces: [{ namespaceId, access: "write" }] };
  const grant = await fixture.request("PUT", scoped, {
    body: { version: (await read(scoped)).version, changes: [original] },
  });
  assert.equal(grant.status, 200);
  const cap = await fixture.request("PUT", scoped, {
    body: { version: grant.data.version, installationLimits: [{ ...payroll, access: "read" }] },
  });
  assert.equal(cap.status, 200);
  // A Write grant saved through the API can be narrower than a new Console grant.
  const existing = await fixture.request("PUT", shared, {
    body: { version: (await read(shared)).version, changes: [original] },
  });
  assert.equal(existing.status, 200);

  const { page } = await newPage(t, fixture);
  await login(page, fixture, "/console/credentials/credential-clients?namespace=" + namespaceId);
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Manage repositories for Shared" }).click();
  const access = page.getByRole("dialog", { name: "GitHub repository access" });
  const search = access.getByLabel("Find a repository");
  const assign = access.getByLabel("Assign a Namespace");
  const engineering = access.getByLabel("Repository grants", { exact: true });
  const save = access.getByRole("button", { name: "Save repository access" });
  await search.fill("site");
  await access.getByRole("button", { name: /acme\/site.*Repository grants/ }).click();
  assert.equal(await engineering.inputValue(), "write");
  assert.equal(
    await accessibleDescription(engineering),
    "Read and push code. File issues if the runtime and GitHub allow it for every selected repository. No PR writes. Choosing Read then Write can add PR access, including approvals and merges where the runtime supports issue and PR reads.",
  );
  await assign.selectOption(operations.id);
  const operationsAccess = access.getByLabel("Operations", { exact: true });
  assert.equal(
    await accessibleDescription(operationsAccess),
    "No repository access through this account.",
  );
  await operationsAccess.selectOption("read");
  assert.equal(
    await accessibleDescription(operationsAccess),
    "Clone and fetch code without pushing changes.",
  );
  await operationsAccess.selectOption("write");
  assert.equal(await access.getByRole("checkbox").count(), 0);
  assert.equal(
    await accessibleDescription(operationsAccess),
    "Read and push code. File issues and open PRs if the runtime and GitHub allow it for every selected repository. Issue edits, PR reviews, approvals and merges also require issue and PR reads.",
  );
  await save.click();
  await access.getByRole("button", { name: /acme\/site.*2 Namespaces/ }).click();
  const added = {
    namespaceId: operations.id,
    access: "write",
    apiLimits: { pull_requests: "write" },
  };
  assert.deepEqual((await read(shared)).limits[0].namespaces, [...original.namespaces, added]);
  await engineering.selectOption("none");
  await save.click();
  await access.getByRole("button", { name: /acme\/site.*Operations/ }).waitFor();
  assert.equal(await search.inputValue(), "site");
  await search.clear();
  await access.getByRole("button", { name: /acme\/payroll/ }).click();
  await access.getByText(/Installation policy limits this repository to Read/).waitFor();
  await assign.selectOption(namespaceId);
  await engineering.selectOption("read");
  await save.click();
  await access.getByRole("button", { name: /acme\/payroll.*Read/ }).click();
  assert.deepEqual(await engineering.locator("option").allTextContents(), ["No grant", "Read"]);
  assert.equal(
    await accessibleDescription(engineering),
    "Clone and fetch code without pushing changes.",
  );
  await engineering.selectOption("none");
  await save.click();
  await access.getByRole("button", { name: /acme\/payroll.*No grant/ }).waitFor();
  // OCC checks GitHub on new grants. Returning to this list needs no second discovery.
  assert.equal(pathRequests(requests, "GET", shared).length, 1);

  // The saved view lists this Client's grants. A limit alone gives it no access.
  await access.getByRole("button", { name: "Review saved access" }).click();
  await access.getByRole("button", { name: /acme\/site.*Operations.*Saved only/ }).waitFor();
  assert.equal(await access.getByRole("button", { name: /acme\/payroll/ }).count(), 0);
  github.setRepositories([site, payroll, { repositoryId: "79", repository: "acme/docs" }]);
  await access.getByRole("button", { name: "Check GitHub again" }).click();
  await access.getByRole("button", { name: /acme\/docs.*No grant/ }).waitFor();
  const restricted = { ...payroll, installationLimit: "read", namespaces: [] };
  assert.deepEqual((await read(scoped)).limits, [original, restricted]);
  assert.deepEqual((await read(shared)).limits, [
    {
      ...site,
      namespaces: [added],
    },
    restricted,
  ]);

  // Discovery records the loss even though it refuses the new Namespace grant.
  const savedSite = access.getByRole("button", { name: /acme\/site.*Operations/ });
  await savedSite.click();
  await assign.selectOption(namespaceId);
  await engineering.selectOption("write");
  github.installations[0]!.permissions.issues = "read";
  const refused = responseTo(page, "PUT", fixture.origin + shared);
  await save.click();
  assert.equal((await refused).status(), 409);
  await access.getByText(/Reopen the list/).waitFor();
  assert.equal(
    await accessibleDescription(operationsAccess),
    "Read and push code. File issues and open PRs if the runtime and GitHub allow it for every selected repository. Issue edits, PR reviews, approvals and merges also require issue and PR reads.",
  );
  await access.getByRole("button", { name: "Close" }).click();

  // A broader GitHub permission does not restore this Client's narrower approval.
  github.installations[0]!.permissions.issues = "write";
  await page.getByRole("button", { name: "Manage repositories for Shared" }).click();
  await savedSite.click();
  assert.equal(
    await accessibleDescription(operationsAccess),
    "Read and push code. Open PRs if the runtime and GitHub allow it for every selected repository. PR reviews, approvals and merges also require issue and PR reads.",
  );
  const pair = new URLSearchParams({
    githubAppClientId: sharedId,
    githubInstallationId: fixtureInstallationId,
  });
  const choices = await fixture.request(
    "GET",
    `/namespaces/${operations.id}/agents/repository-options?${pair}`,
  );
  assert.equal(choices.status, 200);
  const { githubSelection } = choices.data[0];
  assert.equal(githubSelection.access, "write");
  assert.equal(githubSelection.apiLimits.pull_requests, "write");
  assert.equal(githubSelection.issueCreation, false);
});

test("GitHub saved-only edits preserve narrower Write grants after key rotation and respect caps and suspension", async (t) => {
  const { fixture, namespaceId, github } = await discoveryConsole(t);
  const operations = await fixture.createNamespace("Operations", { ready: true });
  const key = {
    appId: fixtureAppId,
    privateKey: github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const preview = await fixture.request("POST", "/credential-clients/github-app/preview", {
    body: key,
  });
  assert.equal(preview.status, 200);
  const created = await fixture.request("POST", "/credential-clients", {
    body: {
      kind: "github-app",
      displayName: "Shared",
      ...key,
      registrationId: crypto.randomUUID(),
      installations: preview.data.installations,
    },
  });
  assert.equal(created.status, 201);
  const clientPath = `/credential-clients/${text(created.data.id)}`;
  const installations = clientPath + "/github-app/installations";
  const shared = `${installations}/${fixtureInstallationId}/repositories`;
  const site = { repositoryId: "73", repository: "acme/site" };
  github.setRepositories([site]);
  const read = async () => (await fixture.request("GET", shared + "?savedOnly=true")).data;
  const savedWrite = { namespaceId, access: "write" };
  const initial = await fixture.request("PUT", shared, {
    body: {
      version: (await read()).version,
      changes: [
        {
          ...site,
          namespaces: [savedWrite, { namespaceId: operations.id, access: "read" }],
        },
      ],
    },
  });
  assert.equal(initial.status, 200);

  const { page } = await newPage(t, fixture);
  await login(page, fixture, "/console/credentials/credential-clients?namespace=" + namespaceId);

  // A second session removes one approval while the rotation dialog is open. The new
  // list of token URLs in the successful response must not make the rotation fail.
  await page.getByText("Allowed installation token URLs (2)", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Rotate Shared" }).click();
  const rotation = page.getByRole("dialog", { name: "Rotate GitHub App key" });
  const updated = await fixture.request("PUT", installations, {
    body: { version: initial.data.version, installations: [preview.data.installations[0]] },
  });
  assert.equal(updated.status, 200);
  const replacement = sharedRsaKeyPair("github-app-rotation");
  github.setAppPublicKey(replacement.publicKey);
  await rotation.getByLabel("New private key file").setInputFiles({
    name: "replacement.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(replacement.privateKey.export({ type: "pkcs8", format: "pem" })),
  });
  const rotated = responseTo(page, "POST", fixture.origin + clientPath + "/rotate");
  await rotation.getByRole("button", { name: "Rotate", exact: true }).click();
  assert.equal((await rotated).status(), 200);
  await page.getByText("Rotated Shared.", { exact: true }).waitFor();
  await page.getByText("Allowed installation token URLs (1)", { exact: true }).waitFor();

  const manage = page.getByRole("button", { name: "Manage repositories for Shared" });
  await manage.click();
  const access = page.getByRole("dialog", { name: "GitHub repository access" });
  const engineering = access.getByLabel("Repository grants", { exact: true });
  const operationsAccess = access.getByLabel("Operations", { exact: true });
  const save = access.getByRole("button", { name: "Save repository access" });

  // Restoring Write offline must preserve the restriction on PR writes, even when
  // the editor then removes access for another Namespace.
  await access.getByRole("button", { name: "Review saved access" }).click();
  await access.getByText(/GitHub was not checked/).waitFor();
  await access.getByRole("button", { name: /acme\/site.*Saved only/ }).click();
  assert.equal(await engineering.inputValue(), "write");
  assert.equal(
    await accessibleDescription(engineering),
    "Saved access only. You can reduce or remove it.",
  );
  assert.equal(await save.isDisabled(), true);
  await engineering.selectOption("read");
  assert.equal(await save.isDisabled(), false);
  await engineering.selectOption("write");
  assert.equal(await save.isDisabled(), true);
  assert.equal(
    await accessibleDescription(engineering),
    "Saved access only. You can reduce or remove it.",
  );
  await operationsAccess.selectOption("none");
  const savedOnlyPut = responseTo(page, "PUT", fixture.origin + shared);
  await save.click();
  assert.equal((await savedOnlyPut).status(), 200);
  await access.getByText("Saved access for acme/site.").waitFor();
  assert.deepEqual((await read()).limits[0].namespaces, [savedWrite]);
  await access.getByRole("button", { name: "Close" }).click();

  // An Installation cap narrows the saved grant. Reopening it cannot offer Write.
  const capped = await fixture.request("PUT", shared, {
    body: {
      version: (await read()).version,
      installationLimits: [{ ...site, access: "read" }],
    },
  });
  assert.equal(capped.status, 200);
  await manage.click();
  await access.getByRole("button", { name: /acme\/site.*Repository grants/ }).click();
  assert.equal(await engineering.inputValue(), "read");
  assert.deepEqual(await engineering.locator("option").allTextContents(), ["No grant", "Read"]);
  assert.equal(await save.isDisabled(), true);
  assert.deepEqual((await read()).limits[0].namespaces, [{ namespaceId, access: "read" }]);
  await access.getByRole("button", { name: "Close" }).click();

  // Suspension invalidates the approval. Discovery must refuse the list before any edit.
  github.installations[0]!.suspended_at = new Date().toISOString();
  const discovery = responseTo(page, "GET", fixture.origin + shared);
  await manage.click();
  assert.equal((await discovery).status(), 409);
  await access.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(await engineering.count(), 0);
  assert.equal(await save.count(), 0);
  const approvals = await fixture.request("GET", installations + "?savedOnly=true");
  assert.equal(approvals.status, 200);
  assert.deepEqual(approvals.data.approved, []);
});

test("Without guided deployment, Create Agent saves a Source-backed draft with no repositories selected", async (t) => {
  const setup = await repositoryPolicyConsole(t, { agentProvisioning: false });
  const { fixture, page, mode, agents, namespaceId, requests } = await openRepositoryCreate(
    t,
    setup,
  );
  assert.equal(await mode.inputValue(), "scoped");
  const created = responseTo(page, "POST", `${fixture.origin}${agents}`);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
  const saved = agentFields(record(await response.json()).data);
  const auth = record(saved.harnessAuth);
  assert.equal(auth.method, "credential_source");
  const sources = `/namespaces/${namespaceId}/credential-sources`;
  assert.equal(pathRequests(requests, "POST", sources).length, 1);
  assert.equal(pathRequests(requests, "POST", `${agents}/provision`).length, 0);
  const source = await fixture.request("GET", `${sources}/${text(auth.sourceId)}`);
  assert.equal(source.status, 200);
  assert.equal(record(source.data).type, "static");
  assert.deepEqual(
    record(record(response.request().postDataJSON()).repositoryAccess).repositories,
    [],
  );
});

test("a Namespace member enrolls a TokenService model credential before saving a deployable draft", async (t) => {
  const { fixture, namespaceId } = await repositoryPolicyConsole(t, { stateOwnedIAM: true });
  const member = await fixture.createNamespaceMember("source-member", namespaceId, [
    ...MEMBER_WRITE,
    ["read", "sandbox_policy"],
  ]);
  const { page } = await newPage(t, fixture);
  const namespace = `/namespaces/${namespaceId}`;
  const agents = `${namespace}/agents`;
  const sources = `${namespace}/credential-sources`;
  const requests = apiRequests(page, fixture.origin);
  const enrollments: Response[] = [];
  page.on("response", (response) => {
    if (
      response.url() === `${fixture.origin}${sources}` &&
      response.request().method() === "POST"
    ) {
      enrollments.push(response);
    }
  });
  const installationRead = responseTo(page, "GET", `${fixture.origin}/installation`);
  const namespaceRead = responseTo(page, "GET", `${fixture.origin}${namespace}/agent-capabilities`);
  await login(page, fixture, `/console/agents/new?namespace=${namespaceId}`, member.credentials);
  await page.locator("#create-agent-form").waitFor();
  assert.equal((await installationRead).status(), 403);
  const answer = await namespaceRead;
  assert.equal(answer.status(), 200);
  const data = record(record(await answer.json()).data);
  const capabilities = record(data.capabilities);
  assert.equal(capabilities.agentProvisioning, undefined);
  assert.deepEqual(capabilities.modelCredentialSourcePresets, ["openai", "codex-pat"]);
  // The same credential field offers Source enrollment to the Namespace-scoped member.
  const credential = page.getByLabel("Model credential", { exact: true });
  assert.equal(await credential.isVisible(), true);
  await page.getByLabel("Agent name", { exact: true }).fill("Member model Agent");
  await enterModelCredential(page, "synthetic-console-member-model");
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.fill("gpt-4.1");
  await model.press("Tab");
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  await waitForEnabled(create);
  const preflight = responseTo(page, "POST", `${fixture.origin}${agents}/validate`);
  const created = responseTo(page, "POST", `${fixture.origin}${agents}`);
  await create.click();
  assert.equal((await preflight).status(), 204);
  const draft = await created;
  assert.equal(draft.status(), 201, await draft.text());
  const agent = agentFields(record(await draft.json()).data);
  await page.waitForURL(/\/console\/agents\/[^/?]+\?revision=draft/);

  assert.equal(enrollments.length, 1);
  const [enrolled] = enrollments;
  assert.ok(enrolled);
  assert.equal(enrolled.status(), 201, await enrolled.text());
  const source = record(record(await enrolled.json()).data);
  const sourceId = text(source.id);
  assert.equal(Object.hasOwn(source, "ownerCapability"), false);
  assert.equal(source.type, "static");
  assert.equal(record(source.config).provider_preset, "openai");
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  const [placement, validation] = pathRequests(requests, "POST", `${agents}/validate`);
  const [registration] = pathRequests(requests, "POST", sources);
  assert.ok(placement && validation && registration);
  assert.deepEqual(record(placement.body).harnessAuth, { method: "api_key" });
  assert.ok(requests.indexOf(placement) < requests.indexOf(registration));
  assert.deepEqual(record(validation.body).harnessAuth, { method: "credential_source", sourceId });
  assert.ok(requests.indexOf(registration) < requests.indexOf(validation));
  assert.equal(pathRequests(requests, "POST", `${agents}/provision`).length, 0);

  const bindingsPath = `${namespace}/iam/access-bindings`;
  const exactGrant = (binding: unknown) => {
    const granted = record(binding);
    return (
      granted.subjectId === agent.servicePrincipalId &&
      granted.resourceKind === "credential_source" &&
      granted.resourceId === sourceId
    );
  };
  const before = await fixture.request("GET", bindingsPath);
  assert.equal(before.status, 200);
  assert.ok(Array.isArray(before.data));
  assert.equal(before.data.some(exactGrant), false);

  // Deployment admission, rather than the Console or another browser IAM mutation,
  // delegates the caller's exact Source authority to the Agent principal.
  const deploy = page.getByRole("button", { name: "Deploy new version", exact: true });
  await waitForEnabled(deploy);
  const admitted = responseTo(page, "POST", `${fixture.origin}${agents}/${agent.id}/deploy`);
  await page.getByLabel("Development mode").check();
  await deploy.click();
  const result = await admitted;
  assert.equal(result.status(), 202, await result.text());
  const after = await fixture.request("GET", bindingsPath);
  assert.equal(after.status, 200);
  assert.ok(Array.isArray(after.data));
  assert.equal(after.data.some(exactGrant), true);
  assert.equal(pathRequests(requests, "POST", bindingsPath).length, 0);
});

test("Create Agent retains per-repository choices and requires a GitHub App Client before save", async (t) => {
  const { fixture, namespaceId, app, tooling, page, requests, agents, mode } =
    await openRepositoryCreate(t);
  // A retained draft may rebuild its form; the selected policy mode and narrower choices survive.
  const originalMode = await mode.elementHandle();
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.waitForURL(/\/console\/agents(\?|$)/);
  await fixture.createStaticSource(namespaceId, "additional-model", "synthetic-additional-model");
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await openCreateTab(page, "repositories");
  await mode.waitFor();
  assert.equal(await originalMode!.evaluate((node) => node.isConnected), false);
  assert.equal(
    await page.getByLabel("Agent name", { exact: true }).inputValue(),
    "Scoped assistant",
  );

  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  await waitForEnabled(create);
  const warning = page.getByText(firstRepositoryDeploymentWarning).filter({ visible: true });
  await repositoryCheckbox(page, tooling.repository).check();
  const access = page.getByLabel(`GitHub access for ${tooling.repository}`);
  assert.equal(await mode.inputValue(), "scoped");
  assert.deepEqual(await access.locator("option").allTextContents(), [
    "Read-only Git",
    "Read/write Git",
  ]);
  assert.equal(await access.inputValue(), "write");
  const save = page.getByRole("button", { name: "Save Agent draft" });
  // The line that says why Save waits shows on Repositories too: it is outside the tab panels.
  await page
    .getByText("No GitHub App Client is available for this draft. See Repositories for setup.")
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(await warning.count(), 0);

  await access.selectOption("read");
  const remove = page.getByRole("button", { name: `Remove ${tooling.repository}`, exact: true });
  await remove.press("Enter");
  await waitForEnabled(create);
  // Removing the last repository switches back to guided deployment without a repository policy.
  await warning.waitFor();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  assert.equal(await undo.evaluate((button) => button === document.activeElement), true);
  await undo.press("Enter");
  assert.equal(await warning.count(), 0);
  assert.equal(await remove.evaluate((button) => button === document.activeElement), true);
  assert.equal(await access.inputValue(), "read");
  await repositoryCheckbox(page, app.repository).check();
  await repositoryCheckbox(page, "example/limited").check();
  for (const name of [app.repository, "example/limited"]) {
    const select = page.getByLabel(`GitHub access for ${name}`);
    assert.equal(await select.inputValue(), "read");
    assert.deepEqual(await select.locator("option").allTextContents(), ["Read-only Git"]);
  }
  await repositoryCheckbox(page, "example/limited").uncheck();
  assert.equal(await repositoryCheckbox(page, "example/outside").isDisabled(), true);
  await mode.selectOption("profiles");
  await page.getByText(/After deploying with access profiles, you need a new Agent/).waitFor();
  await mode.selectOption("scoped");
  assert.equal(await access.inputValue(), "read");

  // The narrower choices remain selected, but no Agent can be created without a registered Client.
  assert.equal(await save.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", agents).length, 0);
  assert.equal(pathRequests(requests, "POST", `${agents}/provision`).length, 0);
  assert.deepEqual((await fixture.request("GET", agents)).data, []);
});

test("Agent policy combined save preserves the original policy when the revision stops after review", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t, [delegatedPolicyGrant]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Executable path", exact: true })
    .fill(delegatedPolicyGrant.binary);
  await page
    .getByRole("textbox", { name: "Destination hostname", exact: true })
    .fill("outside.example.org");
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill(delegatedPolicyGrant.id);
  await page.getByRole("button", { name: "Add Port ranges", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Start port", exact: true }).fill("443");
  await page.getByRole("spinbutton", { name: "End port", exact: true }).fill("443");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: GRANT_EXCEEDS_CEILING }).first().waitFor();
  assert.equal(
    pathRequests(requests, "POST", `${base}/apply`).length,
    0,
    "a rejected save must never apply the previous policy",
  );
  assert.equal(record(record((await fixture.request("GET", base)).data).policy).version, 1);

  await page
    .getByRole("textbox", { name: "Destination hostname", exact: true })
    .fill(delegatedPolicyGrant.host);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  // Another operator stops the Agent after review, so neither the change nor its application is admitted.
  const stopped = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
  );
  assert.equal(stopped.status, 202);
  const refused = page.waitForResponse(
    (response) => response.url() === fixture.origin + base + "/apply",
  );
  await page
    .getByRole("button", { name: "Save and apply to current revision", exact: true })
    .click();
  const response = await refused;
  assert.equal(response.status(), 409);
  const message = text(record(record(await response.json()).error).message);
  await page.getByRole("alert").filter({ hasText: message }).waitFor();
  const persisted = policyFields(record((await fixture.request("GET", base)).data).policy);
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.additions, []);
  assert.equal(pathRequests(requests, "PUT", base).length, 0);
  assert.equal(persisted.application, undefined);
  assert.equal(pathRequests(requests, "POST", `${base}/apply`).length, 1);
});

test("Agent policy conflict reload retains the draft and revalidates the new version", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t, [delegatedPolicyGrant]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "policy"));
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page.getByRole("textbox", { name: "Rule ID", exact: true }).fill(delegatedPolicyGrant.id);
  await page
    .getByRole("textbox", { name: "Executable path", exact: true })
    .fill(delegatedPolicyGrant.binary);
  await page
    .getByRole("textbox", { name: "Destination hostname", exact: true })
    .fill(delegatedPolicyGrant.host);
  await page.getByRole("button", { name: "Add Port ranges", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Start port", exact: true }).fill("443");
  await page.getByRole("spinbutton", { name: "End port", exact: true }).fill("443");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("button", { name: "Save for later", exact: true }).waitFor();
  // A separate supported API save advances the version after this browser's successful preview.
  assert.equal(
    (await fixture.request("PUT", base, { body: { expectedVersion: 1, additions: [] } })).status,
    200,
  );
  await page.getByRole("button", { name: "Save for later", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "The policy changed" }).waitFor();
  await page.getByRole("button", { name: "Refresh policy", exact: true }).click();
  await page.getByText(/Policy v2 reloaded. Your draft is retained/).waitFor();
  assert.equal(
    await page.getByRole("textbox", { name: "Rule ID", exact: true }).inputValue(),
    delegatedPolicyGrant.id,
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("button", { name: "Save for later", exact: true }).click();
  await page.getByText(/Policy v3 saved/).waitFor();
  assert.deepEqual(record(record((await fixture.request("GET", base)).data).policy).additions, [
    delegatedPolicyGrant,
  ]);
});

test("overlapping policy refreshes retain the newest read and continue pending polling", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    agent: rawAgent,
    base,
  }: PolicyConsoleFixture = await createPolicyConsole(t, [delegatedPolicyGrant]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(rawAgent);
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
  await page.getByRole("button", { name: "Manage rules", exact: true }).click();
  // The fresh deploy runs the saved v1: nothing awaits application (D773).
  await page.getByText("No unsaved changes", { exact: true }).waitFor();
  const url = `${fixture.origin}${base}`;
  const first = await holdRequests(t, page, url, { once: true, method: "GET", afterServer: true });
  await page.getByRole("button", { name: "Refresh policy", exact: true }).click();
  await first.requested;
  // Another operator saves between the two reads. The older successful response arrives
  // first and must not invalidate the later read or overwrite its version.
  assert.equal(
    (
      await fixture.request("PUT", base, {
        body: { expectedVersion: 1, additions: [delegatedPolicyGrant] },
      })
    ).status,
    200,
  );
  const second = await holdRequests(t, page, url, { once: true, method: "GET", afterServer: true });
  await page.getByRole("button", { name: "Refresh policy", exact: true }).click();
  await second.requested;
  const firstResponse = page.waitForResponse((response) => response.url() === url);
  first.release();
  await (await firstResponse).finished();
  await page.evaluate(() => new Promise(globalThis.requestAnimationFrame));
  const secondResponse = page.waitForResponse((response) => response.url() === url);
  second.release();
  await secondResponse;
  await page.getByText("Saved rules awaiting application", { exact: false }).waitFor();
  await page.getByLabel("Actions for network rule 1", { exact: true }).click();
  await page.getByRole("button", { name: "Edit rule", exact: true }).click();
  assert.equal(
    await page.getByRole("textbox", { name: "Rule ID", exact: true }).inputValue(),
    delegatedPolicyGrant.id,
  );

  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Apply saved rules", exact: true })
    .click();
  await page.getByText(/Application to the current revision is pending/).waitFor();
  assert.deepEqual(
    pathRequests(requests, "POST", `${base}/apply`).map(({ body }) => body),
    [{ expectedVersion: 2, revisionId: revision.id }],
  );
  const reads = pathRequests(requests, "GET", base).length;
  // This fixture has no worker: real admission stays pending, so observing multiple polls
  // proves refresh continues rather than claiming provider enforcement or confirmation.
  await waitForCondition(
    () => pathRequests(requests, "GET", base).length >= reads + 2,
    "pending policy stopped polling",
    10_000,
  );
  assert.equal(
    record(record(record((await fixture.request("GET", base)).data).policy).application).state,
    "pending",
  );
});

// A failed live application says why and what to do next instead of showing only its reason
// code; only an unconfirmed one keeps the "may have accepted part" notice (finding 2537). The
// fixture has no worker, so the reads after a real apply answer with the failure the worker
// records for that application (worker/sandbox-policy.ts).
for (const c of [
  {
    reason: "SANDBOX_POLICY_CEILING_CHANGED",
    // The worker repeats this check after it sent the policy, so the text never claims that
    // nothing was applied (finding 2570).
    text: "The Installation delegation ceiling changed and no longer covers every saved rule. The controller does not send this policy again, and it did not confirm whether the Sandbox runs it. Remove the rules outside the ceiling, save, then apply again.",
  },
  {
    reason: "SANDBOX_POLICY_UNCONFIRMED",
    text: "Application was not confirmed. The provider may have accepted part of the request; refresh and retry explicitly. No redeployment was started.",
  },
]) {
  test(`a failed policy application (${c.reason}) says why and what to do next`, async (t) => {
    const {
      fixture,
      namespace: rawNamespace,
      agent: rawAgent,
      base,
    }: PolicyConsoleFixture = await createPolicyConsole(t, [delegatedPolicyGrant]);
    const namespace = resource(rawNamespace);
    const agent = agentFields(rawAgent);
    const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
      namespace.id,
      agent.id,
    );
    const revision = revisionFields(rawRevision);
    assert.equal(
      (
        await fixture.request("PUT", base, {
          body: { expectedVersion: 1, additions: [delegatedPolicyGrant] },
        })
      ).status,
      200,
    );
    const { page } = await newPage(t, fixture);
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "policy"));
    await page.getByRole("button", { name: "Manage rules", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Manage network rules", exact: true })
      .getByRole("button", { name: "Apply saved rules", exact: true })
      .click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.getByText(/Application to the current revision is pending/).waitFor();
    await page.route(`${fixture.origin}${base}`, async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      const body = record(await response.json());
      const application = record(record(record(body.data).policy).application);
      assert.equal(application.state, "pending");
      record(record(body.data).policy).application = {
        ...application,
        state: "failed",
        reason: c.reason,
      };
      await route.fulfill({ response, json: body });
    });
    // The pending application's poll reads the failure.
    const notice = page.locator(".sandbox-application-feedback").getByText(c.text, { exact: true });
    await notice.waitFor();
    assert.equal(await notice.textContent(), c.text);
    // The explanation stays prominent; the full reason code is available in Policy details.
    await page.getByText("Policy details", { exact: true }).click();
    await page.getByText(new RegExp(`Application: failed .*${c.reason}`)).waitFor();
  });
}

test("Agent deployment requires a reload after repository access changes", async (t) => {
  const { fixture, namespace: rawNamespace }: NamespaceFixture =
    await createRepositoryLaunchFixture(t, (namespaceId) => [
      {
        repositoryRef: "application",
        repositoryId: "1600",
        repository: "example/application",
        namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
      },
    ]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(
    await fixture.createAgent(
      namespace.id,
      "Repository deploy review",
      nativeValues("repository-deploy-review"),
    ),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const initial = await fixture.request("PATCH", path, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: {
        defaultProfile: "git-write",
        repositories: [{ repositoryRef: "application", profile: "git-read" }],
      },
    },
  });
  assert.equal(initial.status, 200);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.getByText("application · Read-only", { exact: true }).waitFor();
  await waitForEnabled(deploy);

  // A second operator changes effective access after this draft was loaded.
  const bindingChange = await fixture.request("PATCH", path, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: {
        defaultProfile: "git-write",
        repositories: [{ repositoryRef: "application", profile: "git-full" }],
      },
    },
  });
  assert.equal(bindingChange.status, 200);
  const staleMessage = "Repository access changed. Reload this draft before deploying.";
  const staleOutcome = Promise.race([
    page
      .getByText(staleMessage, { exact: true })
      .waitFor()
      .then(() => "blocked"),
    page
      .waitForRequest(
        (request) => request.method() === "POST" && request.url().endsWith(`${path}/deploy`),
      )
      .then(() => "deployed"),
  ]);
  await deploy.click();
  assert.equal(await staleOutcome, "blocked", "stale access must not be deployed");
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);

  await page.reload();
  await page.getByText("application · Contributor", { exact: true }).waitFor();
  await waitForEnabled(deploy);
  // Intent can change even when the resolved permissions stay the same.
  const intentChange = await fixture.request("PATCH", path, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: {
        defaultProfile: "git-full",
        repositories: [{ repositoryRef: "application" }],
      },
    },
  });
  assert.equal(intentChange.status, 200);
  assert.deepEqual(record(intentChange.data).repositoryAccess, {
    defaultProfile: "git-full",
    repositories: [{ repositoryRef: "application" }],
  });
  await deploy.click();
  await page.getByText(staleMessage, { exact: true }).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);

  await page.reload();
  await page.getByText("application · Contributor", { exact: true }).waitFor();
  await waitForEnabled(deploy);
});

test("Agent deployment reports preflight errors and requires reload for changed draft state", async (t) => {
  const { fixture, namespace: rawNamespace }: NamespaceFixture = await createRuntimeAuthFixture(
    t,
    "Deployment preflight",
  );
  const namespace = resource(rawNamespace);
  const agent = agentFields(
    await fixture.createAgent(
      namespace.id,
      "Deployment preflight",
      nativeValues("before-preflight"),
      { harnessAuth: { method: "runtime" } },
    ),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.getByText("Configured on the runtime host", { exact: false }).waitFor();
  await page.route(`${fixture.origin}${path}`, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "Read unavailable" },
      }),
    }),
  );
  await deploy.click();
  await page.getByText(READ_UNAVAILABLE).waitFor();
  await waitForEnabled(deploy);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
  await page.unroute(`${fixture.origin}${path}`);

  // Changes to Configuration and authentication each require a fresh review.
  await fixture.updateConfiguration(namespace.id, agent.configurationId, nativeValues("changed"));
  await deploy.click();
  const stale = "Configuration or authentication changed. Reload this draft before deploying.";
  await page.getByText(stale, { exact: true }).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
  await page.reload();
  await page.getByText(/generation 2/).waitFor();
  await waitForEnabled(deploy);
  const authChange = await fixture.request("PATCH", path, {
    body: { configurationId: agent.configurationId, harnessAuth: null },
  });
  assert.equal(authChange.status, 200);
  await deploy.click();
  // Removed authentication is reported before the stale-draft comparison.
  await page
    .getByText("Select a harness authentication source in Credentials before deployment.", {
      exact: true,
    })
    .first()
    .waitFor();
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
});

// Deploy new version disabled the pressed button, dropping keyboard focus to the document, and
// flashed "Checking Configuration…" then "Requesting deployment…" for a frame each (finding 1619).
// One delayed status now covers the request and holds focus until the outcome is known.
test("Deploy new version keeps keyboard focus and shows one delayed status", async (t) => {
  const { fixture, namespace: rawNamespace }: NamespaceFixture = await createRuntimeAuthFixture(
    t,
    "Deployment focus",
  );
  const namespace = resource(rawNamespace);
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Deployment focus", nativeValues("deployment-focus"), {
      harnessAuth: { method: "runtime" },
    }),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  const status = page.locator(".agent-draft-actions p[role=status]");
  await page.getByText("Configured on the runtime host", { exact: false }).waitFor();
  const focusedRole = () =>
    page.evaluate(() => globalThis.document.activeElement?.getAttribute("role") ?? null);
  const pressDeploy = async () => {
    await deploy.focus();
    await page.keyboard.press("Enter");
  };

  // A failed read re-enables Deploy: focus returns to it, described by the failure.
  const unavailable = READ_UNAVAILABLE;
  const failedRead = await holdRequests(t, page, `${fixture.origin}${path}`, {
    once: true,
    fulfill: {
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "Read unavailable" },
      }),
    },
  });
  await pressDeploy();
  await failedRead.requested;
  assert.equal(await focusedRole(), "status");
  failedRead.release();
  await page.getByText(unavailable).waitFor();
  assert.equal(await focusedText(page), "Deploy new version");
  assert.equal(await focusedDescription(page), unavailable);

  // A reader who moved on while the read ran keeps their place.
  const movedOn = await holdRequests(t, page, `${fixture.origin}${path}`, {
    once: true,
    fulfill: {
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "Read unavailable" },
      }),
    },
  });
  await pressDeploy();
  await movedOn.requested;
  await page.evaluate(() => {
    const active = globalThis.document.activeElement;
    if (active !== null) {
      if (!(active instanceof HTMLElement)) {
        throw new Error("Expected focused HTML element");
      }
      active.blur();
    }
  });
  movedOn.release();
  await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.tagName), "BODY");

  // A stale draft keeps Deploy disabled, so the refusal itself takes focus.
  await fixture.updateConfiguration(namespace.id, agent.configurationId, nativeValues("changed"));
  await pressDeploy();
  const stale = "Configuration or authentication changed. Reload this draft before deploying.";
  await page.getByText(stale, { exact: true }).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(await focusedRole(), "status");
  assert.equal(await focusedText(page), stale);

  // A submitted request whose outcome is unknown keeps Deploy disabled, so the failure takes
  // focus. The API's catch-all outage names no refusal (finding 1638).
  await page.reload();
  await page.getByText(/generation 2/).waitFor();
  const unknownOutcome = await holdRequests(t, page, `${fixture.origin}${path}/deploy`, {
    once: true,
    method: "POST",
    fulfill: {
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          message: DEPENDENCY_UNAVAILABLE,
        },
      }),
    },
  });
  await pressDeploy();
  await unknownOutcome.requested;
  unknownOutcome.release();
  const failure = page.locator(".agent-draft-actions p[role=alert]");
  await page.waitForFunction(
    () => globalThis.document.activeElement?.getAttribute("role") === "alert",
  );
  assert.ok(text(await failure.textContent()).length > 0);
  assert.equal(await focusedText(page), await failure.textContent());
  assert.equal(await status.textContent(), "");
  assert.equal(await deploy.isDisabled(), true);

  // An admitted deployment shows one status while its request runs, and the status keeps
  // focus until the new version opens.
  await page.reload();
  await page.getByText(/generation 2/).waitFor();
  await page.evaluate(() => {
    const shown: string[] = [];
    const node = globalThis.document.querySelector(".agent-draft-actions p[role=status]");
    if (node === null) {
      throw new Error("Expected deployment status");
    }
    new globalThis.MutationObserver(() => {
      if (node.textContent && node.textContent !== shown.at(-1)) {
        shown.push(node.textContent);
      }
    }).observe(node, { childList: true, characterData: true, subtree: true });
    Object.assign(globalThis, { deployStatusTexts: shown });
  });
  const admitted = await holdRequests(t, page, `${fixture.origin}${path}/deploy`, {
    method: "POST",
  });
  await page.getByLabel("Development mode").check();
  await pressDeploy();
  await admitted.requested;
  assert.equal(await focusedRole(), "status");
  assert.equal(await focusedText(page), "Deploying…");
  // The text sits in the 250 ms delayed-status span, so a quick request never shows it.
  assert.equal(await status.locator(".delayed-status").textContent(), "Deploying…");
  admitted.release();
  await page.waitForURL(/revision=rev_/);
  assert.deepEqual(
    await page.evaluate(() => {
      const browserGlobal: object = globalThis;
      if (!("deployStatusTexts" in browserGlobal)) {
        throw new Error("Missing deployment status observations");
      }
      return browserGlobal.deployStatusTexts;
    }),
    ["Deploying…"],
  );
});

// After an admitted deployment the draft page stays on screen, inert, while the new version
// loads. Focus fell from the Deploying… status to the page body for 100-580 ms until the new
// version's heading took it (finding 1626). The held page's heading now keeps it, through the
// loading page when admission or the Agent read outlasts 250 ms, and hands it to the new
// version's heading as the page shows, even while the version is still being read. Going Back
// during the load keeps it too, until the draft's heading takes it. A reader who left the status
// during the request is not pulled back while the page is held.
for (const [scenario, heldRead, heldMs, reader] of [
  ["a quick Agent read", "agent", 100, "stays"],
  ["a slow Agent read", "agent", 700, "stays"],
  ["a slow Namespace access check", "namespaces", 700, "stays"],
  ["a version read that outlasts the 2 s reveal wait", "revision", 2600, "stays"],
  ["a reader who goes Back during a slow Agent read", "agent", 700, "goes back"],
  ["a reader who moved on", "agent", 700, "moves on"],
] satisfies [string, "agent" | "namespaces" | "revision", number, string][]) {
  test(`An admitted deployment keeps keyboard focus until the new version opens: ${scenario}`, async (t) => {
    const { fixture, namespace: rawNamespace }: NamespaceFixture = await createRuntimeAuthFixture(
      t,
      "Deployment hand-off",
    );
    const namespace = resource(rawNamespace);
    const agent = agentFields(
      await fixture.createAgent(
        namespace.id,
        "Deployment hand-off",
        nativeValues("deployment-hand-off"),
        { harnessAuth: { method: "runtime" } },
      ),
    );
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const { page } = await newPage(t, fixture);
    await login(
      page,
      fixture,
      `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
    );
    await page.getByText("Configured on the runtime host", { exact: false }).waitFor();
    const admitted = await holdRequests(t, page, `${fixture.origin}${path}/deploy`, {
      method: "POST",
    });
    await page.getByLabel("Development mode").check();
    await page.getByRole("button", { name: "Deploy new version" }).focus();
    await page.keyboard.press("Enter");
    await admitted.requested;
    assert.equal(await focusedText(page), "Deploying…");
    if (reader === "moves on") {
      await page.evaluate(() => {
        const active = globalThis.document.activeElement;
        if (active !== null) {
          if (!(active instanceof HTMLElement)) {
            throw new Error("Expected focused HTML element");
          }
          active.blur();
        }
      });
    }
    // Every focused node from admission until the new version shows (numbered, so a replaced
    // heading counts as a new one), and whether the loading page stood in.
    await recordFocusTrail(page, ["Reading this Agent.", "Checking Namespace access."]);
    const heldPath = {
      agent: path,
      namespaces: "/namespaces",
      revision: `${path}/revisions/rev_*`,
    }[heldRead];
    const versionRead = await holdRequests(t, page, `${fixture.origin}${heldPath}`, {
      once: true,
      method: "GET",
    });
    admitted.release();
    await versionRead.requested;
    if (reader === "goes back") {
      // Once the Loading page has replaced the held draft, Back returns to the draft.
      await page.waitForFunction(() => globalThis.focusFrames.loadingShown);
      await page.goBack({ waitUntil: "commit" });
      versionRead.release();
      await page.waitForURL(/revision=draft/);
    } else {
      await new Promise((resolve) => setTimeout(resolve, heldMs));
      versionRead.release();
      await page.waitForURL(/revision=rev_/);
    }
    await page.waitForFunction(
      () =>
        globalThis.document.activeElement?.tagName === "H1" &&
        globalThis.document.activeElement.isConnected &&
        !globalThis.document.querySelector(".agent-detail-pending, .holding, [aria-busy=true]") &&
        globalThis.document.querySelector(".agent-tabs [aria-selected=true]") !== null,
    );
    const { trail, loadingShown } = await stopFocusTrail(page);
    if (heldRead !== "revision" && heldMs > 250) {
      assert.ok(loadingShown, trail.join(" | "));
    }
    assert.match(text(trail.at(-1)), /^H1#\d+: Deployment hand-off$/, trail.join(" | "));
    if (reader === "moves on") {
      // Nothing takes focus while the page is held; the new version's heading takes it once shown.
      assert.deepEqual(trail.slice(0, -1), ["BODY"], trail.join(" | "));
    } else {
      assert.match(text(trail[0]), /^P#\d+: Deploying…$/, trail.join(" | "));
      assert.ok(!trail.includes("BODY"), trail.join(" | "));
      // The held heading shows the same name: the focused heading at the end is a later one.
      assert.notEqual(
        trail.at(-1),
        trail.find((entry) => entry.startsWith("H1#")),
        trail.join(" | "),
      );
    }
  });
}

for (const [field, change] of [
  ["execution mode", { executionMode: "dedicated" }],
  ["Backend", { backendId: text(backendFixtures.at(0)?.id) }],
  [
    "plugin policy",
    {
      plugins: {
        "occ-plugin:diffs": {
          enabled: true,
          toolDefaults: { approval: "none" },
        },
      },
    },
  ],
] satisfies [string, object][]) {
  test(`Agent deployment requires a reload after ${field} changes`, async (t) => {
    // SSH Compute runs only embedded Agents, and Agent save refuses a change to dedicated, so
    // the execution mode case runs on Kubernetes Compute with a Source-backed key.
    const kubernetes = field === "execution mode";
    const { fixture, namespace: rawNamespace }: NamespaceFixture = kubernetes
      ? await (async () => {
          const created = await createConsoleAppFixture(t);
          await created.bootstrap();
          return {
            fixture: created,
            namespace: resource(
              await created.createNamespace(`Deployment ${field}`, { ready: true }),
            ),
          };
        })()
      : await createRuntimeAuthFixture(t, `Deployment ${field}`);
    const namespace = resource(rawNamespace);
    const pluginDriver = new OCCPluginDriver();
    checkedController(fixture.controller).registerDriver(pluginDriver);
    checkedController(fixture.controller).selectDriver("plugin", pluginDriver.id);
    const agent = agentFields(
      await fixture.createAgent(
        namespace.id,
        `Deployment ${field}`,
        nativeValues("deployment-settings"),
        kubernetes ? {} : { harnessAuth: { method: "runtime" } },
      ),
    );
    const ready = () =>
      kubernetes
        ? page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor()
        : page.getByText("Configured on the runtime host", { exact: false }).waitFor();
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const { page } = await newPage(t, fixture);
    await login(
      page,
      fixture,
      `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
    );
    const deploy = page.getByRole("button", { name: "Deploy new version" });
    await ready();
    await waitForEnabled(deploy);

    // A second operator changes the desired Agent state without editing its Configuration.
    const updated = await fixture.request("PATCH", path, {
      body: { configurationId: agent.configurationId, ...change },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const result = Promise.race([
      page
        .getByText("Agent settings changed. Reload this draft before deploying.", { exact: true })
        .waitFor()
        .then(() => "blocked"),
      page
        .waitForRequest(
          (request) => request.method() === "POST" && request.url().endsWith(`${path}/deploy`),
        )
        .then(() => "submitted"),
    ]);
    // Stop an unguarded candidate from creating a revision during the regression check.
    await page.route(`${fixture.origin}${path}/deploy`, (route) => route.abort());
    await deploy.click();
    assert.equal(await result, "blocked", `stale ${field} must not be submitted`);
    assert.equal(await deploy.isDisabled(), true);
    await page.reload();
    await ready();
    await waitForEnabled(deploy);
  });
}

async function deployableRepositoryAgent(t: TestContext, name: string) {
  const {
    fixture,
    namespace: rawNamespace,
    modelSource: rawModelSource,
    grantModelAccess,
  }: RepositoryConsoleFixture = await createConsoleRepositoryLaunchFixture(t);
  const namespace = resource(rawNamespace);
  const modelSource = sourceFields(rawModelSource);
  const configuration = configurationFields(
    await fixture.createConfiguration(namespace.id, createHarnessConfiguration("codex", "gpt-5.1")),
  );
  const created = await fixture.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name,
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agent = agentFields(created.data);
  await grantModelAccess(agent);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const provisioned = await fixture.request("POST", `${path}/runtime-credentials`, {
    headers: { origin: fixture.origin },
    body: {},
  });
  assert.equal(provisioned.status, 200, JSON.stringify(provisioned.body));
  return { fixture, namespace, agent, path };
}

test("A recovery link refused by unsaved repository changes preserves Back and Forward", async (t) => {
  const { fixture, namespace, agent } = await deployableRepositoryAgent(t, "Recovery Agent");
  const revision = revisionFields(await fixture.deployAgent(namespace.id, agent.id));
  const { page } = await newPage(t, fixture);
  // The controller admitted this revision. Supply its failed status so the real recovery link
  // is available while the reader edits the draft; no worker or external service runs.
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: revision.id,
    code: "RUNTIME_MODEL_PROBE_FAILED",
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "channels"));
  const channels = page.getByRole("tab", { name: "Channels", selected: true });
  await channels.waitFor();
  const channelsUrl = page.url();
  const requests = apiRequests(page, fixture.origin);
  const repositories = page.getByRole("tab", { name: "Repositories" });
  await repositories.click();
  const choice = repositoryCheckbox(page, "example/application");
  await choice.check();
  const repositoriesUrl = page.url();

  await page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByRole("link", { name: "Open Configuration draft", exact: true })
    .click();
  await page.getByText(REPOSITORY_EDITS_PENDING).waitFor();
  assert.equal(page.url(), repositoriesUrl);
  assert.equal(await hasFocus(repositories), true);
  assert.equal(await choice.isChecked(), true);

  // Cancel rereads the saved selection in place. Back should not revisit a duplicate entry.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await choice.and(page.locator("input:enabled:not(:checked)")).waitFor();
  await page.goBack();
  assert.equal(page.url(), channelsUrl, "one Back after Cancel returns to Channels");
  await channels.waitFor();
  await page.goForward();
  await page.getByRole("tab", { name: "Repositories", selected: true }).waitFor();
  assert.equal(page.url(), repositoriesUrl);
  await settlePageRequests(page);
  assert.deepEqual(writeRequests(requests), []);
});

for (const tab of ["configuration", "repositories"]) {
  test(`Agent deployment keeps ${tab} edits unavailable until the request finishes`, async (t) => {
    const { fixture, namespace, agent, path } = await deployableRepositoryAgent(
      t,
      `Deploying from ${tab}`,
    );
    const { page } = await newPage(t, fixture);
    await login(
      page,
      fixture,
      `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft&tab=${tab}`,
    );
    const edit =
      tab === "configuration"
        ? page.getByRole("button", { name: "Edit Configuration", exact: true })
        : repositoryCheckbox(page, "example/application");
    await edit.waitFor();
    const deploy = page.getByRole("button", { name: "Deploy new version" });
    await waitForEnabled(deploy);
    const preflight = await holdRequests(t, page, `${fixture.origin}${path}`, {
      method: "GET",
      timeout: 0,
    });
    const deployment = await holdRequests(t, page, `${fixture.origin}${path}/deploy`, {
      afterServer: true,
      timeout: 0,
    });
    const admitted = page.waitForResponse(
      (response) =>
        response.url() === `${fixture.origin}${path}/deploy` &&
        response.request().method() === "POST",
    );
    await page.getByLabel("Development mode").check();
    await deploy.click();
    await preflight.requested;
    // Edits made during an admitted deployment would otherwise block its revision navigation.
    await assert.rejects(edit.click({ timeout: 500 }), /Timeout/);
    preflight.release();
    const committed = await deployment.requested;
    assert.ok(committed);
    const committedBody: unknown = await committed.json();
    assert.equal(committed.status(), 202, JSON.stringify(committedBody));
    await assert.rejects(edit.click({ timeout: 500 }), /Timeout/);
    deployment.release();
    assert.equal((await admitted).status(), 202);
    await page.waitForURL(/revision=rev_/);
  });
}

// A caller may read a model Source but not operate it. Admission checks the exact bound Source
// even though the Agent permission summary cannot name an individual denied Harness Source.
test("Deploy refuses a readable model Source without exact operate and retries after the grant", async (t) => {
  const { fixture, namespace, agent, path } = await deployableRepositoryAgent(
    t,
    "Operator Source Agent",
  );
  const sourceId = text(record(agent.harnessAuth).sourceId);
  const operator = await fixture.createNamespaceMember("source-operator", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["operate", "agent"],
    ["read", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    operator.credentials,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  const refused = responseTo(page, "POST", `${fixture.origin}${path}/deploy`);
  await page.getByLabel("Development mode").check();
  await deploy.click();
  const denial = await refused;
  assert.equal(denial.status(), 403);
  const message = callerDenied("CredentialSource operate", `CredentialSource ${sourceId}`);
  assert.equal(record(record(await denial.json()).error).message, message);
  await page.getByText(message, { exact: true }).waitFor();
  assert.equal(items((await fixture.request("GET", `${path}/revisions`)).data).length, 0);

  grantRole(fixture.policy, operator.principal.id, {
    id: `source-operate-${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: sourceId },
  });
  await waitForEnabled(deploy);
  const admitted = responseTo(page, "POST", `${fixture.origin}${path}/deploy`);
  await page.getByLabel("Development mode").check();
  await deploy.click();
  assert.equal((await admitted).status(), 202);
});

// Discovery read is separate from using a known saved Source. Exact operate alone is enough to
// redeploy the existing binding; denying read must not create a new use requirement.
test("Deploy uses a known model Source with operate and no discovery read", async (t) => {
  const { fixture, namespace, agent, path } = await deployableRepositoryAgent(
    t,
    "Unlisted Source Agent",
  );
  const sourceId = text(record(agent.harnessAuth).sourceId);
  const operator = await fixture.createNamespaceMember("unlisted-source-operator", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["operate", "agent"],
  ]);
  grantRole(fixture.policy, operator.principal.id, {
    id: `source-operate-${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: sourceId },
  });
  const session = await fixture.signIn(operator.credentials);
  const inventory = await fixture.request("GET", `/namespaces/${namespace.id}/credential-sources`, {
    session,
  });
  assert.equal(inventory.status, 200);
  assert.deepEqual(inventory.data, []);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    operator.credentials,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  const admitted = responseTo(page, "POST", `${fixture.origin}${path}/deploy`);
  await page.getByLabel("Development mode").check();
  await deploy.click();
  assert.equal((await admitted).status(), 202);
});

test("Agent deployment shows the API's typed 403 and 409 refusals", async (t) => {
  const { NAMESPACE_NOT_READY_MESSAGE } = await importConsoleModule("agents/list.mjs");
  const {
    fixture,
    namespace: rawNamespace,
    modelSource: rawModelSource,
    grantModelAccess,
  }: RepositoryConsoleFixture = await createConsoleRepositoryLaunchFixture(t);
  const namespace = resource(rawNamespace);
  const modelSource = sourceFields(rawModelSource);
  // A loopback listener cannot serve the Gateway Service's Pod-IP traffic, so deployment
  // refuses it. The Configuration itself saves, as it does for an operator.
  const values = createHarnessConfiguration("codex", "gpt-5.1");
  values.gateway.bind = "loopback";
  const configuration = configurationFields(
    await fixture.createConfiguration(namespace.id, values),
  );
  const created = await fixture.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name: "Typed deploy refusals",
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agent = agentFields(created.data);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft`,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).waitFor();
  await waitForEnabled(deploy);
  const deployResponse = () =>
    page.waitForResponse(
      (response) =>
        response.url() === `${fixture.origin}${path}/deploy` &&
        response.request().method() === "POST",
    );
  async function refusal(status: number) {
    const response = deployResponse();
    await page.getByLabel("Development mode").check();
    await deploy.click();
    const body = record(await (await response).json());
    assert.equal((await response).status(), status, JSON.stringify(body));
    return text(record(body.error).message);
  }

  // This fixture IAM exposes committed policy rather than admission-managed delegation. The first
  // deployment names the exact Source use missing from the Agent principal.
  const denied = await refusal(403);
  assert.equal(
    denied,
    agentPrincipalDenied(
      `Agent ${agent.id}`,
      `CredentialSource ${modelSource.id}`,
      "CredentialSource operate",
    ),
  );
  await page.getByText(denied, { exact: true }).waitFor();
  await waitForEnabled(deploy);

  // With that grant in place, the next refusal is the Configuration setting itself.
  await grantModelAccess(agent);
  const conflict = await refusal(409);
  assert.match(conflict, /^Configuration setting gateway\.bind /);
  await page.getByText(conflict, { exact: true }).waitFor();
  await waitForEnabled(deploy);
  const revisions = await fixture.request("GET", `${path}/revisions`);
  assert.equal(revisions.status, 200);
  assert.equal(items(revisions.data).length, 0, "a refused deployment creates no version");

  // An older API's generic denial names nothing, so the console keeps its guidance about the
  // grants deploy needs. Granting them writes IAM policy, which only an Installation
  // administrator can do (finding 2260).
  await page.route(`${fixture.origin}${path}/deploy`, (route) =>
    route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
  );
  await deploy.click();
  await page
    .getByText(
      "Deployment denied. Check Agent deploy permission and access to selected Credential Sources. First deployment also needs Agent read and operate permissions to create connection credentials. Ask an Installation administrator to check these grants.",
      { exact: true },
    )
    .waitFor();
  await page.unroute(`${fixture.origin}${path}/deploy`);
  await waitForEnabled(deploy);

  // Deploys against a routed 409 with `body` and waits for `text`, with Deploy enabled again.
  async function routedConflict(body: string, text: string, exact: boolean) {
    await page.route(`${fixture.origin}${path}/deploy`, (route) =>
      route.fulfill({ status: 409, contentType: "application/json", body }),
    );
    await deploy.click();
    await page.getByText(text, { exact }).waitFor();
    await waitForEnabled(deploy);
    await page.unroute(`${fixture.origin}${path}/deploy`);
  }

  // An untyped conflict, or a proxy reply with no error envelope, also names nothing to fix.
  for (const body of [
    JSON.stringify({
      error: {
        code: "RESOURCE_CONFLICT",
        message: RESOURCE_CONFLICT,
      },
    }),
    "",
  ]) {
    await routedConflict(body, "Deployment conflicts with the saved Agent state.", false);
  }

  // A Namespace that isn't ready gets the console's pointer to the Namespaces page, not the
  // API's bare sentence.
  await routedConflict(
    JSON.stringify({
      error: { code: "NAMESPACE_NOT_READY", message: NAMESPACE_NOT_READY },
    }),
    NAMESPACE_NOT_READY_MESSAGE,
    true,
  );

  // The caller's own denial names the grant deploy checked on the Agent the request named, and
  // who grants it (finding 2534); a Restriction reads as a missing grant. The console shows it.
  restrict(fixture.policy, "deploy", "agent", { namespaceId: namespace.id, resourceId: agent.id });
  const ownDenial = await refusal(403);
  assert.equal(ownDenial, callerDenied("Agent deploy", `Agent ${agent.id}`));
  await page.getByText(ownDenial, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Deploy new version", disabled: true }).waitFor();
});

test("Agent deployment waits for authentication writes and their recovery", async (t) => {
  const {
    fixture,
    namespace: rawNamespace,
    modelSource: rawModelSource,
    grantModelAccess,
  }: RepositoryConsoleFixture = await createConsoleRepositoryLaunchFixture(t);
  const namespace = resource(rawNamespace);
  const modelSource = sourceFields(rawModelSource);
  const configuration = configurationFields(
    await fixture.createConfiguration(namespace.id, createHarnessConfiguration("codex", "gpt-5.1")),
  );
  const created = await fixture.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name: "Credential race authentication",
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agent = agentFields(created.data);
  await grantModelAccess(agent);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const provisioned = await fixture.request("POST", `${path}/runtime-credentials`, {
    headers: { origin: fixture.origin },
    body: {},
  });
  assert.equal(provisioned.status, 200, JSON.stringify(provisioned.body));
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByText("Credentials ready.", { exact: true }).waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  const denied = restrict(fixture.policy, "update", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  await page.getByRole("button", { name: "Save authentication source" }).click();
  await page.getByText(AGENT_SAVE_DENIED).waitFor();
  await waitForEnabled(deploy);
  liftRestriction(fixture.policy, denied);
  // The server applies the write, but the browser loses its answer.
  const write = await holdRequests(t, page, `${fixture.origin}${path}`, {
    method: "PATCH",
    afterServer: true,
    loseResponse: true,
    timeout: 0,
  });
  await page.getByRole("button", { name: "Save authentication source" }).click();
  assert.equal((await write.requested)?.status(), 200);
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(
    await page.getByRole("tab", { name: "Configuration", exact: true }).isDisabled(),
    true,
  );
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
  write.release();
  await page
    .getByText(/Outcome unknown/)
    .first()
    .waitFor();
  assert.equal(await deploy.isDisabled(), true);
  await page.unroute(`${fixture.origin}${path}`);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  assert.equal(await deploy.isDisabled(), true);
  await page.getByRole("button", { name: "Reload authentication source" }).click();
  await page
    .getByText("Outcome unknown. Reload authentication source before saving again.")
    .waitFor({ state: "hidden" });
  await page.getByText("Credentials ready.", { exact: true }).waitFor();
  await waitForEnabled(deploy);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
});

test("Agent deployment waits for a Channel Source save and its lost-response recovery", async (t) => {
  const setup = await createSlackSourceConsoleFixture(t, "Channel credential write");
  const { fixture, namespace, enroll } = setup;
  const agent = await createSlackBoundAgent(setup, "Channel credential Agent", "channel-write");
  const replacement = (await enroll("Replacement app", "xapp")).source;
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const configPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  await page.getByLabel("Slack app token", { exact: true }).selectOption(replacement.id);
  const write = await holdRequests(t, page, `${fixture.origin}${configPath}`, {
    method: "PATCH",
    afterServer: true,
    loseResponse: true,
    timeout: 0,
  });
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  assert.equal((await write.requested)?.status(), 200);
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(await page.getByRole("tab", { name: "Channels", exact: true }).isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", `${path}/deploy`).length, 0);
  write.release();
  const uncertain = "Outcome unknown. Reload this Agent to confirm the saved credential bindings.";
  await page.locator(".channel-secrets").getByRole("alert").getByText(uncertain).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  for (const label of ["Slack app token", "Slack bot token"]) {
    assert.equal(await page.getByLabel(label, { exact: true }).isDisabled(), true);
  }
  await page.unroute(`${fixture.origin}${configPath}`);
  await page.getByRole("button", { name: "Reload draft", exact: true }).click();
  await waitForInputValue(page.getByLabel("Slack app token", { exact: true }), replacement.id);
  await waitForEnabled(deploy);
  assert.equal(pathRequests(requests, "PATCH", configPath).length, 1);
  assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
});

for (const changed of ["generation", "identity"]) {
  test(`Channel Source save rejects a stale Configuration ${changed} before writing`, async (t) => {
    const setup = await createSlackSourceConsoleFixture(t, `Stale channel ${changed}`);
    const { fixture, namespace, enroll } = setup;
    const agent = await createSlackBoundAgent(setup, "Stale channel Agent", "stale-channel");
    const replacementSource = (await enroll("Replacement app token", "xapp")).source;
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const configPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const original = (await fixture.request("GET", configPath)).data;
    const { page } = await newPage(t, fixture);
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
    const deploy = page.getByRole("button", { name: "Deploy new version" });
    await waitForEnabled(deploy);
    await page.getByLabel("Slack app token", { exact: true }).selectOption(replacementSource.id);
    const newerValues = structuredClone(original.values);
    record(record(newerValues.channels).slack).channels = { CNEW: { requireMention: false } };
    if (changed === "generation") {
      const updated = await fixture.request("PATCH", configPath, { body: { values: newerValues } });
      assert.equal(updated.status, 200);
    } else {
      const replacement = await fixture.createConfiguration(namespace.id, newerValues, {
        secretBindings: original.secretBindings,
      });
      const updated = await fixture.request("PATCH", path, {
        body: { configurationId: replacement.id },
      });
      assert.equal(updated.status, 200);
    }
    const requests = apiRequests(page, fixture.origin);
    await page.getByRole("button", { name: "Save channel credentials" }).click();
    await page
      .getByRole("alert")
      .getByText(CHANNEL_SECRETS_CONFIGURATION_CHANGED, { exact: true })
      .waitFor();
    assert.equal(pathRequests(requests, "PATCH", configPath).length, 0);
    assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
    await waitForInputValue(
      page.getByLabel("Slack app token", { exact: true }),
      replacementSource.id,
    );
    assert.equal(await deploy.isDisabled(), true);
    const saved = (await fixture.request("GET", configPath)).data;
    assert.deepEqual(saved.values, changed === "generation" ? newerValues : original.values);
    assert.notEqual(saved.secretBindings.SLACK_APP_TOKEN.source.id, replacementSource.id);
    await page.getByRole("button", { name: "Reload draft", exact: true }).click();
    if (changed === "generation") {
      await page
        .getByText(
          "Save the channel Credential Source choices before deploying, or reload the page to discard unsaved changes.",
          { exact: true },
        )
        .waitFor();
      const patch = page.waitForResponse(
        (response) =>
          response.url() === fixture.origin + configPath && response.request().method() === "PATCH",
      );
      await page.getByRole("button", { name: "Save channel credentials" }).click();
      assert.equal((await patch).status(), 200);
      const current = (await fixture.request("GET", configPath)).data;
      assert.deepEqual(current.values, newerValues);
      assert.equal(current.secretBindings.SLACK_APP_TOKEN.source.id, replacementSource.id);
    }
    await waitForEnabled(deploy);
  });
}

// A dedicated Codex Agent whose Slack tokens are bound, so its draft is ready to deploy.
async function createSlackBoundAgent(
  { fixture, namespace, enroll }: Awaited<ReturnType<typeof createSlackSourceConsoleFixture>>,
  name: string,
  marker: string,
) {
  const app = (await enroll(`${name} app token`, "xapp")).source;
  const bot = (await enroll(`${name} bot token`, "xoxb")).source;
  const agent = agentFields(
    await fixture.createAgent(
      namespace.id,
      name,
      nativeValues(marker, {
        harnessId: "codex",
        channels: {
          slack: {
            enabled: true,
            mode: "socket",
            appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
            botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
            channels: {},
          },
        },
      }),
      {
        executionMode: "dedicated",
        secretBindings: {
          SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
          SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
        },
      },
    ),
  );
  return agent;
}

for (const action of ["disable", "drawer"]) {
  test(`Channel ${action} blocks deployment and navigation while its Configuration write is pending`, async (t) => {
    const setup = await createSlackSourceConsoleFixture(t, `Pending channel ${action}`);
    const { fixture, namespace } = setup;
    const otherNamespace = resource(
      await fixture.createNamespace(`Other ${action}`, { ready: true }),
    );
    const agent = await createSlackBoundAgent(
      setup,
      `Pending channel ${action} Agent`,
      "pending-channel",
    );
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const patch = await holdRequests(t, page, `**${configurationPath}`, {
      method: "PATCH",
      timeout: 0,
    });
    const url = detailUrl(fixture, namespace.id, agent.id, "draft", "channels");
    await login(page, fixture, url);
    await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
    assert.equal(
      await page.locator(".channels-section").evaluate((section) =>
        [...section.childNodes].some((node) => {
          if (node.nodeType !== globalThis.Node.TEXT_NODE) {
            return false;
          }
          if (node.textContent === null) {
            throw new Error("Expected text node content");
          }
          return node.textContent.trim() === "null";
        }),
      ),
      false,
    );
    const deploy = page.getByRole("button", { name: "Deploy new version" });
    await waitForEnabled(deploy);
    if (action === "disable") {
      await page.getByRole("button", { name: "Disable Slack" }).click();
    } else {
      await page.getByRole("button", { name: "Edit Slack" }).click();
      await setSlackSelection(
        page.getByRole("combobox", { name: "Channels", exact: true }),
        "CPENDING123",
      );
      await setSlackSelection(
        page.getByRole("combobox", { name: "Allowed people in these channels", exact: true }),
        "UPENDING123",
      );
      await page.getByRole("button", { name: "Save configuration" }).click();
    }
    await patch.requested;
    // The write has not reached the server; Deploy must not capture the old draft.
    try {
      assert.equal(await deploy.isDisabled(), true);
      assert.equal(
        await page.getByRole("tab", { name: "Configuration", exact: true }).isDisabled(),
        true,
      );
      assert.equal(
        pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`)
          .length,
        0,
      );
      await page.evaluate(() => {
        const next = new URL(globalThis.location.href);
        next.searchParams.set("tab", "configuration");
        globalThis.history.pushState(globalThis.history.state, "", next);
        globalThis.dispatchEvent(new globalThis.PopStateEvent("popstate"));
      });
      assert.equal(new URL(page.url()).searchParams.get("tab"), "channels");
      // The same note holds ← Agents and the Namespace selector (finding 1902). The open
      // drawer is modal, so only the disable path can reach them.
      if (action === "disable") {
        const pageUrl = page.url();
        await page.getByRole("link", { name: "← Agents" }).click();
        await page
          .getByText("Wait for channel settings save to finish before leaving the editor.")
          .waitFor();
        assert.equal(page.url(), pageUrl);
        const selector = page.getByLabel("Namespace", { exact: true });
        await selector.selectOption(otherNamespace.id);
        assert.equal(await selector.inputValue(), namespace.id);
        assert.equal(page.url(), pageUrl);
        assert.equal(await page.getByRole("heading", { name: "Agents", exact: true }).count(), 0);
      }
    } finally {
      patch.release();
    }
    await page.getByText(/Configuration .*generation 2/).waitFor();
    await waitForEnabled(deploy);
  });
}

test("Channel save with a lost response blocks deployment until the draft is reloaded", async (t) => {
  const setup = await createSlackSourceConsoleFixture(t, "Uncertain channel save");
  const { fixture, namespace } = setup;
  const agent = await createSlackBoundAgent(setup, "Uncertain channel Agent", "uncertain-channel");
  const { page } = await newPage(t, fixture);
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    // The API commits, but the browser cannot know that the response was lost.
    assert.equal((await route.fetch()).status(), 200);
    await route.abort("failed");
  });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "channels");
  await login(page, fixture, url);
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version" }));
  await page.getByRole("button", { name: "Disable Slack" }).click();
  await page
    .getByText(/Outcome unknown/)
    .first()
    .waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.equal(
    await page.getByRole("tab", { name: "Configuration", exact: true }).isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page.getByText(/Configuration .*generation 2/).waitFor();
  const saved = await fixture.request("GET", configurationPath);
  assert.equal(record(record(record(record(saved.data).values).channels).slack).enabled, false);
});

test("Channel credentials do not confirm a Source binding when the save response contains other bindings", async (t) => {
  const setup = await createSlackSourceConsoleFixture(t, "Unconfirmed channel bindings");
  const { fixture, namespace, enroll } = setup;
  const agent = await createSlackBoundAgent(setup, "Unconfirmed Agent", "unconfirmed");
  const replacement = (await enroll("Replacement app token", "xapp")).source;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const original = await fixture.request("GET", path);
  assert.equal(original.status, 200);
  await page.route(`**${path}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      return route.continue();
    }
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const body = record(await response.json());
    const bindings = record(body.data).secretBindings;
    assert.equal(record(record(record(bindings).SLACK_APP_TOKEN).source).id, replacement.id);
    // Keep the new generation but replace the returned bindings with those from before the save.
    record(body.data).secretBindings = record(original.data).secretBindings;
    await route.fulfill({ response, json: body });
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Slack app token", { exact: true }).selectOption(replacement.id);
  const save = page.getByRole("button", { name: "Save channel credentials" });
  await save.click();
  await page
    .getByText("Outcome unknown. Reload this Agent to confirm the saved credential bindings.", {
      exact: true,
    })
    .waitFor({ timeout: 5_000 });
  assert.equal(await save.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.getByRole("button", { name: "Reload draft" }).click();
  await waitForInputValue(page.getByLabel("Slack app token"), replacement.id);
  assert.equal(pathRequests(requests, "PATCH", path).length, 1);
  assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
});

test("Agent deployment guides a rejected model credential and gates unsaved authentication edits", async (t) => {
  const { fixture, namespace, agent, path } = await deployableRepositoryAgent(
    t,
    "Rejected credential",
  );
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model key",
    "synthetic-replacement",
  );
  const { revision: rawRevision }: { revision: unknown } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
  );
  const revision = revisionFields(rawRevision);
  const { page } = await newPage(t, fixture);
  const failure = await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: revision.id,
    code: "RUNTIME_AUTHENTICATION_FAILED",
  });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "credentials");
  await login(page, fixture, url);

  const activity = page.locator(".deployment-status");
  // The API's message carries the next step, so occ and HTTP clients get it too (finding
  // 1393); the console shows it once, in the failure's card, and adds only the link to
  // Credentials. The card folds Deployment details, which repeat it (finding 2094).
  assert.ok(failure);
  assert.equal(failure.message, MODEL_CREDENTIAL_REJECTED_RECORDED);
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.getByText(failure.message, { exact: false }).waitFor();
  assert.equal(
    await activity
      .getByText(`RUNTIME_AUTHENTICATION_FAILED: ${failure.message}`, { exact: true })
      .isVisible(),
    false,
  );
  assert.match(
    text(await recovery.getByRole("link", { name: "Open Credentials" }).getAttribute("href")),
    /tab=credentials/,
  );
  // The draft has no Logs tab, so the failure links to the failed version's output.
  assert.match(
    text(
      await recovery
        .getByRole("link", { name: `Open v${revision.revision} Logs` })
        .getAttribute("href"),
    ),
    new RegExp(`revision=${revision.id}&tab=logs`),
  );
  // The draft still uses the rejected Source; replacement remains a separate operator action.
  // Keep the credentials step open without blocking deployment (UX spec 3.7).
  await page
    .getByText(
      "Model authentication failed during a previous deployment. Check the model credential. If needed, update or replace it in Credentials before deploying again.",
      { exact: true },
    )
    .waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  const nextStep = page.locator(".agent-draft-actions");
  assert.equal(await nextStep.getByText("Credentials ready.").count(), 0);
  const credentialStep = nextStep.getByRole("listitem").filter({
    hasText: "Check authentication and credentials",
  });
  assert.equal(await credentialStep.getAttribute("data-state"), "pending");
  assert.equal(
    await credentialStep.locator(".checklist-detail").textContent(),
    "Model authentication failed during a previous deployment",
  );

  // Choosing a different saved Source stages the new binding and blocks deployment until saved.
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  await page
    .getByText("Save or reload the authentication source in Credentials before deploying.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await deploy.isDisabled(), true);

  const saved = page.waitForResponse(
    (response) => response.url().endsWith(path) && response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save authentication source" }).click();
  assert.equal((await saved).status(), 200);
  // The saved binding differs from the rejected version's, so the warning clears.
  await page.getByText("Credentials ready.", { exact: true }).waitFor();
  await waitForEnabled(deploy);
  assert.equal(await credentialStep.getAttribute("data-state"), "done");
});

test("a reload asks first while an Agent editor holds unsaved work", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Unsaved reload", { ready: true }));
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Unsaved reload Agent", nativeValues("unsaved-reload")),
  );
  const { page } = await newPage(t, fixture);
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.type());
    await dialog.accept();
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const edit = page.getByRole("button", { name: "Edit Configuration" });
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  await edit.click();
  await editor.waitFor();
  // An open but unchanged editor has nothing to lose (finding 1902).
  await page.reload();
  await edit.waitFor();
  assert.deepEqual(dialogs, []);

  await edit.click();
  await editor.fill('{"edited": true}');
  // The edit stays a draft while another page is shown; a reload would still lose it.
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  assert.deepEqual(dialogs, ["beforeunload"]);
});

// Configuration permissions identify denied binding names, so a focus recheck can update the
// exact Source advice without inventing a Harness-specific permission endpoint.
test("a refocus after an exact Configuration Source operate grant updates the Deploy note", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Regranted Source",
  );
  const bound = (await enroll("Configuration token")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Regranted Source Agent",
    nativeValues("source"),
    {
      secretBindings: { EXTERNAL_API_TOKEN: { source: bound.ref, delivery: { type: "env" } } },
    },
  );
  const auth = record(agent.harnessAuth);
  assert.equal(auth.method, "credential_source");
  const operator = await fixture.createNamespaceMember("regranted-source-operator", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["operate", "agent"],
  ]);
  grantRole(fixture.policy, operator.principal.id, {
    id: `model-source-operate-${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: text(auth.sourceId) },
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const reason = `Deploying needs Credential Source operate on ${bound.id}, which your access does not include. Ask an Installation administrator to grant it.`;
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "channels"),
    operator.credentials,
  );
  const note = page.getByText(reason, { exact: true });
  await note.waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  assert.equal(await deploy.isDisabled(), true);
  await settlePageRequests(page);
  const refocus = async () => {
    const answered = responseTo(page, "GET", `${fixture.origin}${path}/permissions`);
    await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    assert.equal((await answered).status(), 200);
    await settlePageRequests(page);
  };
  const recheck = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    once: true,
    method: "GET",
  });
  const rechecked = refocus();
  await recheck.requested;
  assert.equal(await note.isVisible(), true);
  assert.equal(await deploy.isDisabled(), true);
  recheck.release();
  await rechecked;
  grantRole(fixture.policy, operator.principal.id, {
    id: `configuration-source-operate-${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: bound.id },
  });
  await refocus();
  await note.waitFor({ state: "detached" });
  await waitForEnabled(deploy);
});
