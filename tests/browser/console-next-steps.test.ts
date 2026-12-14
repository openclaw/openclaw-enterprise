import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { Page } from "playwright";

import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import {
  DEPLOYED_VERSION_UNREADABLE,
  deployAcceptedVersionUnreadable,
  MODEL_CREDENTIAL_REJECTED_RECORDED,
  requestedVersionUnavailable,
  VERSION_READ_DENIED,
  VERSION_UNAVAILABLE,
  VERSION_READ_DENIED_HEADING,
  READ_ONLY_DRAFT_NOTICE,
} from "../helpers/refusal-text.mjs";
import {
  type CredentialRejectionAccess,
  MODEL_CREDENTIAL_REJECTED_REPLACED,
  modelCredentialRejectedAsk,
  modelCredentialRejectedReadOnly,
} from "../helpers/refusal-credential-admission.ts";
import {
  routeFailedDeployment,
  AGENT_READ,
  accessibleDescription,
  apiRequests,
  authorizationDenials,
  denyRevisionRead,
  deploymentStatusResponse,
  detailUrl,
  login,
  nativeValues,
  newPage,
  pathRequests,
  revokeMemberGrant,
  routeOneVersionPerPage,
  shortId,
  versionChooser,
  versionOption,
  waitForChosenVersion,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";

import { responseTo } from "./console-action-helpers.ts";
import { deploymentRecordUrl } from "./console-deployment-activity-helpers.ts";
import { refocusHeld } from "./console-refocus-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";

const stopAgentButton = (page: Page) =>
  page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByRole("button", { name: "Stop Agent", exact: true });

// Narrow raw responses and domain-specific values at their usages.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

// Keep the linked version off the first page. The Controller still filters each page
// for this reader and issues the real cursor. Refresh uses the ordinary page size.
async function limitFirstTwoHistoryPages(page: Page, list: string) {
  await page.route(
    (url) => url.origin + url.pathname === list,
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("limit", "1");
      return route.continue({ url: url.href });
    },
    { times: 2 },
  );
}

// A next step the reader cannot take is a dead end (finding D750). Each page below names what
// the reader can do: ask an Installation administrator, or accept that a version may not exist.

test("a version link the page cannot list says the version may not exist", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Edited version link", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Linked Agent", nativeValues("link"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, revision.id);
  const reader = await fixture.createNamespaceMember("link-reader", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  const list = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/revisions`;
  await limitFirstTwoHistoryPages(page, list);

  // A made-up version ID. With read on every version the API answers it as missing (404); a
  // reader granted read per version gets the answer a version they may not read gets (403,
  // console-agent-state.test.ts). Both say the version may not exist.
  const madeUp = `rev_${randomUUID()}`;
  const missing = responseTo(page, "GET", `${list}/${madeUp}`);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, madeUp, "configuration"),
    reader.credentials,
  );
  assert.equal((await missing).status(), 404);
  await page.getByRole("heading", { name: "Version not found or not shared" }).waitFor();
  // Even the last page says nothing about this made-up ID.
  await page.getByRole("button", { name: "Load older versions", exact: true }).click();
  await versionOption(page, 1).waitFor({ state: "attached" });
  assert.equal(await versionChooser(page).inputValue(), madeUp);
  assert.equal(await accessibleDescription(versionChooser(page)), "");
  await page.getByRole("heading", { name: "Version not found or not shared" }).waitFor();
  await page.getByText(VERSION_UNAVAILABLE, { exact: true }).waitFor();
  // The current version is readable, so the status line speaks only of the requested one.
  const statusLine = page.locator(".agent-status-line");
  await statusLine
    .getByText(requestedVersionUnavailable(shortId(madeUp)), { exact: true })
    .waitFor();
  assert.equal(await page.getByText(/after each deployment/).count(), 0);
  assert.equal(await page.getByText(VERSION_READ_DENIED_HEADING).count(), 0);
});

test("a version link stays hedged when the reader can read no version", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("No readable versions", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Unlisted Agent", nativeValues("none"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // Agent read without AgentRevision read: the Versions list is empty for this reader.
  const reader = await fixture.createNamespaceMember(
    "no-version-reader",
    namespace.id,
    AGENT_READ.filter(([, kind]) => kind !== "agent_revision"),
  );
  const { page } = await newPage(t, fixture);

  const madeUp = `rev_${randomUUID()}`;
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, madeUp, "configuration"),
    reader.credentials,
  );
  await page.getByRole("heading", { name: "Version not found or not shared" }).waitFor();
  // The requested version is not the current one, so it may not exist either.
  const statusLine = page.locator(".agent-status-line");
  await statusLine
    .getByText(requestedVersionUnavailable(shortId(madeUp)), { exact: true })
    .waitFor();
  assert.equal(await page.getByText(/after each deployment/).count(), 0);
});

// A version the page lists exists. When the reader's read on it is revoked between the list read
// and the version's own read, the page says the reader cannot read it, not that it may not exist.
test("a listed version the reader can no longer read is not called possibly missing", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked version", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Revoked Agent", nativeValues("rev"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const next = await fixture.deployAgent(namespace.id, agent.id);
  const reader = await fixture.createNamespaceMember("revoked-reader", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  const listPath = `/namespaces/${namespace.id}/agents/${agent.id}/revisions`;
  const snapshot = `${fixture.origin}${listPath}/${next.id}`;
  const listed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === listPath && response.request().method() === "GET",
  );
  let restriction: ReturnType<typeof restrict> | undefined;
  await page.route(
    snapshot,
    async (route) => {
      // The list still includes v2 when its own read is refused.
      await listed;
      restriction = restrict(fixture.policy, "read", "agent_revision", {
        namespaceId: namespace.id,
        resourceId: next.id,
      });
      await route.continue();
    },
    { times: 1 },
  );

  // At a split-window width the date fits beside the chooser, but another
  // full line would move the tabs when the read settles.
  await page.setViewportSize({ width: 865, height: 900 });
  const refused = responseTo(page, "GET", snapshot);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, next.id, "configuration"),
    reader.credentials,
  );
  assert.equal((await refused).status(), 403);
  await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).waitFor();
  assert.equal(await page.getByText("Version not found or not shared").count(), 0);
  const chooser = versionChooser(page);
  const toolbar = page.locator(".agent-version-toolbar");
  const notice = toolbar.getByText("Read denied", { exact: true });
  assert.equal(await chooser.inputValue(), next.id);
  assert.equal(await notice.isVisible(), true);
  assert.equal(await accessibleDescription(chooser), "Read denied");
  const date = await toolbar.locator(".agent-version-date").innerText();
  assert.ok(date);
  const height = await toolbar.evaluate((node) => node.getBoundingClientRect().height);

  // Page Refresh checks the same version again after the restriction is lifted.
  assert.ok(restriction);
  liftRestriction(fixture.policy, restriction);
  const restored = responseTo(page, "GET", snapshot);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  assert.equal((await restored).status(), 200);
  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
  assert.equal(await chooser.inputValue(), next.id);
  assert.equal(await toolbar.locator(".agent-version-date").innerText(), date);
  assert.equal(await toolbar.evaluate((node) => node.getBoundingClientRect().height), height);
  assert.equal(await notice.isVisible(), false);
  assert.equal(await accessibleDescription(chooser), "");
});

for (const tab of ["Configuration", "Deployment"]) {
  test(`older history identifies a refused version while ${tab} stays open`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const ns = await fixture.createNamespace("Older history", { ready: true });
    const agent = await fixture.createAgent(ns.id, "Paged Agent", nativeValues("paged"));
    const { revision: linked } = await fixture.seedActiveAgentRevision(ns.id, agent.id);
    // A readable v2 keeps a real cursor available while v1 is hidden.
    const { revision: middle } = await fixture.seedActiveAgentRevision(ns.id, agent.id, linked.id);
    await fixture.seedActiveAgentRevision(ns.id, agent.id, middle.id);
    const reader = await fixture.createNamespaceMember("paged-reader", ns.id, AGENT_READ);
    const denial = restrict(fixture.policy, "read", "agent_revision", {
      namespaceId: ns.id,
      resourceId: linked.id,
    });
    const { page } = await newPage(t, fixture);
    const list = `/namespaces/${ns.id}/agents/${agent.id}/revisions`;
    const snapshot = `${list}/${linked.id}`;
    await limitFirstTwoHistoryPages(page, fixture.origin + list);
    await trackSettledFetches(page);
    const requests = apiRequests(page, fixture.origin);
    const refused = responseTo(page, "GET", fixture.origin + snapshot);
    await login(
      page,
      fixture,
      detailUrl(fixture, ns.id, agent.id, linked.id, tab.toLowerCase()),
      reader.credentials,
    );
    assert.equal((await refused).status(), 403);
    const panel = page.getByRole("tabpanel", { name: tab, exact: true });
    const unknown = panel.getByRole("heading", { name: "Version not found or not shared" });
    await unknown.waitFor();
    await panel.getByText(VERSION_UNAVAILABLE, { exact: true }).waitFor();
    const chooser = versionChooser(page);
    const older = page.getByRole("button", { name: "Load older versions", exact: true });

    // Access has returned, but listing v2 still tells the page nothing about v1.
    liftRestriction(fixture.policy, denial);
    await older.click();
    await versionOption(page, 2).waitFor({ state: "attached" });
    assert.ok(await unknown.isVisible());
    assert.equal(await accessibleDescription(chooser), "");

    await older.click();
    await waitForChosenVersion(page, 1);
    await waitForIdleFetches(page);
    assert.equal(await chooser.inputValue(), linked.id);
    assert.ok(await chooser.evaluate((node) => node === document.activeElement));
    const badge = page.locator(".agent-version-toolbar").getByText("Read denied", { exact: true });
    assert.ok(await badge.isVisible());
    assert.equal(await accessibleDescription(chooser), "Read denied");
    assert.equal(await unknown.count(), 0);
    assert.ok(await panel.getByRole("heading", { name: VERSION_READ_DENIED_HEADING }).isVisible());
    assert.ok(await panel.getByText(VERSION_READ_DENIED, { exact: true }).isVisible());

    // Only Refresh checks access again. Switching tabs must keep the same explanation.
    if (tab === "Deployment") {
      for (const name of ["Configuration", "Deployment", "Configuration"]) {
        await page.getByRole("tab", { name, exact: true }).click();
        await page
          .getByRole("tabpanel", { name, exact: true })
          .getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true })
          .waitFor();
      }
      await waitForIdleFetches(page);
    }
    assert.equal(pathRequests(requests, "GET", snapshot).length, 1);
    const refreshed = responseTo(page, "GET", fixture.origin + snapshot);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    assert.equal((await refreshed).status(), 200);
    await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.equal(pathRequests(requests, "GET", snapshot).length, 2);
    assert.equal(await badge.isVisible(), false);
    assert.equal(
      await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).count(),
      0,
    );
    assert.equal(await chooser.inputValue(), linked.id);
    assert.equal(await accessibleDescription(chooser), "");
  });
}

test("a rejected model credential tells a member without Agent update which grants fix it", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Rejected for operator", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Rejected Agent", nativeValues("rej"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // An operator who may deploy and use the Agent's Source, but not change the Agent.
  const operator = await fixture.createNamespaceMember("rejected-operator", namespace.id, [
    ...AGENT_READ,
    ["operate", "agent"],
    ["deploy", "agent"],
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: revision.id,
    code: "RUNTIME_AUTHENTICATION_FAILED",
  });

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "deployment"),
    operator.credentials,
  );
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  // The Agent's credential is a Source; the advice must name only the Agent/Source
  // authority needed to choose another credential and deploy.
  assert.equal(record(agent.harnessAuth).method, "credential_source");
  const access: CredentialRejectionAccess = { gap: "update", deploy: true };
  await recovery.getByText(modelCredentialRejectedAsk(access)).waitFor();
  await page.getByText(modelCredentialRejectedReadOnly(access), { exact: true }).waitFor();
  // No step the operator cannot take: neither "update or replace" nor a link to Credentials.
  assert.doesNotMatch(await recovery.innerText(), /update or replace/);
  assert.doesNotMatch(await page.locator(".agent-draft-actions").innerText(), /update or replace/);
  assert.equal(await recovery.getByRole("link", { name: "Open Credentials" }).count(), 0);
  // The deployment record's alert and the Agents list say it in the same words (finding D752).
  const activity = page.getByRole("region", { name: "Deployment activity" });
  await activity
    .getByRole("alert", { includeHidden: true })
    .getByText(`RUNTIME_AUTHENTICATION_FAILED: ${modelCredentialRejectedAsk(access)}`, {
      exact: true,
    })
    .waitFor({ state: "attached" });
  const activityText = await activity.textContent();
  assert.ok(activityText !== null);
  assert.doesNotMatch(activityText, /update or replace/);
  await page.goto(new URL(`/console/agents?namespace=${namespace.id}`, page.url()).href);
  const row = page.getByRole("row").filter({ hasText: "Rejected Agent" });
  await row.getByText(modelCredentialRejectedAsk(access), { exact: true }).waitFor();
  assert.doesNotMatch(await row.innerText(), /update or replace/);

  // A newer version succeeds. The fixture has no worker, so supply its completed record.
  const { revision: next } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    revision.id,
  );
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, next.id), (route) =>
    route.fulfill(deploymentStatusResponse(next, { status: "succeeded" })),
  );
  await trackSettledFetches(page);
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "deployment").href);
  await activity
    .getByText("Recorded status: Completed", { exact: true })
    .waitFor({ state: "attached" });
  const historical = page
    .locator(".version-deployment-record")
    .filter({ hasText: `v${revision.revision} deployment record` });
  const advice = (deploy: boolean) => {
    const text = modelCredentialRejectedAsk({ ...access, deploy });
    return historical.getByRole("alert").getByText(`RUNTIME_AUTHENTICATION_FAILED: ${text}`, {
      exact: true,
    });
  };
  await advice(true).waitFor();
  // Let the success-triggered overview refresh settle before changing the grant.
  await waitForIdleFetches(page);
  const restoreDeploy = revokeMemberGrant(fixture, "rejected-operator", ["deploy", "agent"]);
  await refocusHeld(t, page);
  await advice(false).waitFor();
  restoreDeploy();
  await refocusHeld(t, page);
  await advice(true).waitFor();
});

// The answer allows Agent update but not the Source grant each Agent update checks, or denies
// Agent deploy: the text names the grant the member lacks and does not tell her to deploy when
// she cannot (finding D752). A member without Source read cannot see the bound Source, so no
// text names it, and one who holds every grant the fix needs deploys it.
test("a rejected credential names the grant a member lacks and what deploying needs", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Rejected grants", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Rejected grants", nativeValues("grants"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  assert.equal(record(agent.harnessAuth).method, "credential_source");
  // The fixture names the Agent's model Credential Source "Auth <Agent name>".
  const sourceId = record(agent.harnessAuth).sourceId;
  assert.ok(typeof sourceId === "string");
  const hidden = ["Auth Rejected grants", sourceId].filter(Boolean);
  const members: Record<
    string,
    Parameters<Awaited<ReturnType<typeof createConsoleAppFixture>>["createNamespaceMember"]>[2]
  > = {
    // Agent update, and Source update in place, but no Source operate on the bound Source.
    editor: [
      ...AGENT_READ,
      ["update", "agent"],
      ["update", "configuration"],
      ["deploy", "agent"],
      ["update", "credential_source"],
    ],
    // The binding can be saved even though a deployment would be refused.
    bindingEditor: [
      ...AGENT_READ,
      ["update", "agent"],
      ["read", "credential_source"],
      ["operate", "credential_source"],
    ],
    // Source update in place, without Agent deploy.
    updater: [...AGENT_READ, ["operate", "agent"], ["update", "credential_source"]],
    // Every grant replacing the value in place and deploying it needs.
    deployer: [
      ...AGENT_READ,
      ["deploy", "agent"],
      ["update", "credential_source"],
      ["operate", "credential_source"],
    ],
  };
  const expected: Record<"editor" | "updater" | "deployer", CredentialRejectionAccess> = {
    editor: { gap: "sources", deploy: true },
    updater: { gap: "update", deploy: false },
    deployer: { gap: "update", deploy: true },
  };
  for (const [label, grants] of Object.entries(members)) {
    const member = await fixture.createNamespaceMember(`rejected-${label}`, namespace.id, grants);
    const { page } = await newPage(t, fixture);
    await routeFailedDeployment(page, fixture, {
      namespaceId: namespace.id,
      agentId: agent.id,
      deploymentId: revision.id,
      code: "RUNTIME_AUTHENTICATION_FAILED",
    });
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "deployment"),
      member.credentials,
    );
    const recovery = page.getByRole("region", { name: "Deployment needs attention" });
    if (label === "bindingEditor") {
      const denied =
        "Model authentication failed when this version started. Check the authentication source in Credentials. Your access does not include deploying this Agent. Ask an Installation administrator for Agent deploy on it.";
      await recovery.getByText(denied, { exact: false }).waitFor();
      await page
        .getByRole("region", { name: "Deployment activity" })
        .getByText(`RUNTIME_AUTHENTICATION_FAILED: ${denied}`, { exact: true })
        .waitFor({ state: "attached" });
      assert.doesNotMatch(await recovery.innerText(), /then deploy/i);
      await recovery.getByRole("link", { name: "Open Credentials" }).click();
      const save = page.getByRole("button", { name: "Save authentication source", exact: true });
      await waitForEnabled(save);
      const saved = page.waitForResponse(
        (response) =>
          response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}` &&
          response.request().method() === "PATCH",
      );
      await save.click();
      assert.equal((await saved).status(), 200);
      continue;
    }
    assert.ok(label === "editor" || label === "updater" || label === "deployer");
    await recovery.getByText(modelCredentialRejectedAsk(expected[label])).waitFor();
    await page
      .getByRole("region", { name: "Deployment activity" })
      .getByText(`RUNTIME_AUTHENTICATION_FAILED: ${modelCredentialRejectedAsk(expected[label])}`, {
        exact: true,
      })
      .waitFor({ state: "attached" });
    assert.equal(await recovery.getByRole("link", { name: "Open Credentials" }).count(), 0);
    const text = await recovery.innerText();
    for (const value of hidden) {
      assert.ok(!text.includes(value), `${label}: the hidden Source is not named`);
    }
    if (label === "editor") {
      assert.doesNotMatch(text, /Agent update on this Agent, which your access does not include/);
      const draft = page.locator(".agent-draft-actions");
      await draft
        .getByText(modelCredentialRejectedReadOnly(expected.editor), { exact: false })
        .waitFor();
      assert.doesNotMatch(await draft.innerText(), /update or replace it in Credentials/);
      assert.equal(await draft.getByRole("button", { name: "Set up credentials" }).count(), 0);
      for (const value of hidden) {
        assert.ok(!(await draft.innerText()).includes(value));
      }
    }
    if (label === "updater") {
      assert.doesNotMatch(text, /Then deploy/);
    }
    if (label === "deployer") {
      const deploy = page.getByRole("button", { name: "Deploy new version" });
      await waitForEnabled(deploy);
      const deployResponse = page.waitForResponse(
        (response) =>
          response.url() ===
            `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy` &&
          response.request().method() === "POST",
      );
      await page.getByLabel("Development mode").check();
      await deploy.click();
      assert.equal((await deployResponse).status(), 202);
    }
  }
});

// The deployment record keeps the API's next step for a caller who may change the credential.
// Once the Agent binds another credential, the failure no longer asks for anything: it is not an
// alert next to "Credentials ready." (finding D752).
test("a rejected credential's record stops alerting once the Agent binds another credential", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Rebound credential", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Rebound Agent", nativeValues("rebound"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: revision.id,
    code: "RUNTIME_AUTHENTICATION_FAILED",
  });
  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "deployment");
  await login(page, fixture, draft);
  const activity = page.getByRole("region", { name: "Deployment activity" });
  const recorded = `RUNTIME_AUTHENTICATION_FAILED: ${MODEL_CREDENTIAL_REJECTED_RECORDED}`;
  await activity
    .getByRole("alert", { includeHidden: true })
    .getByText(recorded, { exact: true })
    .waitFor({ state: "attached" });

  // The administrator binds another Source; the next deployment uses it.
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "rebound-key",
    "synthetic-replacement",
  );
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    harnessAuth: { method: "credential_source", sourceId: replacement.id },
    credentialSources: [{ sourceId: replacement.id }],
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await activity
    .getByText(`RUNTIME_AUTHENTICATION_FAILED: ${MODEL_CREDENTIAL_REJECTED_REPLACED}`, {
      exact: true,
    })
    .waitFor({ state: "attached" });
  assert.equal(await activity.getByRole("alert", { includeHidden: true }).count(), 0);
  assert.equal(await activity.getByText(recorded).count(), 0);

  // Another tab restores the rejected binding. Refresh deployment rereads the Agent without
  // remounting the page; the recorded failure must become actionable again.
  async function refreshDeploymentWithBinding(expected: unknown) {
    const reread = page.waitForResponse(
      (response) =>
        response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}` &&
        response.request().method() === "GET",
    );
    await activity.getByRole("button", { name: "Refresh deployment", exact: true }).click();
    const response = await reread;
    assert.equal(response.status(), 200);
    assert.deepEqual(record(record(await response.json()).data).harnessAuth, expected);
  }

  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    harnessAuth: agent.harnessAuth,
    credentialSources: agent.credentialSources,
  });
  await refreshDeploymentWithBinding(agent.harnessAuth);
  await activity
    .getByRole("alert", { includeHidden: true })
    .getByText(recorded)
    .waitFor({ state: "attached" });
  assert.equal(
    await activity.getByText(MODEL_CREDENTIAL_REJECTED_REPLACED, { exact: false }).count(),
    0,
  );

  const rebound = await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    harnessAuth: { method: "credential_source", sourceId: replacement.id },
    credentialSources: [{ sourceId: replacement.id }],
  });
  await refreshDeploymentWithBinding(rebound.harnessAuth);
  await activity
    .getByText(MODEL_CREDENTIAL_REJECTED_REPLACED, { exact: false })
    .waitFor({ state: "attached" });
  assert.equal(await activity.getByRole("alert", { includeHidden: true }).count(), 0);

  // Detaching the source is not a replacement. No new credential is available to deploy.
  const detached = await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    harnessAuth: null,
    credentialSources: [],
  });
  assert.equal(detached.harnessAuth, null);
  await refreshDeploymentWithBinding(null);
  await activity
    .getByRole("alert", { includeHidden: true })
    .getByText(recorded)
    .waitFor({ state: "attached" });
  assert.equal(
    await activity.getByText(MODEL_CREDENTIAL_REJECTED_REPLACED, { exact: false }).count(),
    0,
  );
});

// A member who may deploy but holds AgentRevision read per version. The Deploy answer creates a
// version her read does not cover: the policy denies it before the console reads it, as when an
// administrator grants read on each version after it exists (docs/guides/topics/iam.md).
async function deployWithoutVersionRead(t: TestContext, name: string) {
  const auditSink = new InMemoryAuditSink();
  const { fixture, namespace } = await createRuntimeAuthFixture(t, name, { auditSink });
  const agent = await fixture.createAgent(namespace.id, name, nativeValues("accepted"), {
    harnessAuth: { method: "runtime" },
  });
  const deployer = await fixture.createNamespaceMember(`${agent.id}-deployer`, namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["operate", "agent"],
  ]);
  const { page } = await newPage(t, fixture);
  const deployed: string[] = [];
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
    async (route) => {
      const response = await route.fetch();
      const body = record(await response.json());
      const id = (body.data == null ? undefined : record(body.data).id) ?? body.id;
      assert.ok(typeof id === "string");
      deployed.push(id);
      denyRevisionRead(fixture, namespace, { id });
      await route.fulfill({ response });
    },
  );
  // Each refused version read is audited as a denial the member never attempted (finding D758).
  const versionReadDenials = (): unknown =>
    authorizationDenials(auditSink, "openclaw.agent_revisions.read");
  return { fixture, namespace, agent, deployer, page, deployed, versionReadDenials };
}

// The version a member just deployed exists: the API accepted it. #3721's hedge for edited links
// ("does not exist or your access does not include it", with Retry) told her otherwise (finding
// D751). A refused version is settled, so its panel offers no Retry or request ID; the page
// Refresh checks access again (finding D753). The version list, which audits nothing it leaves
// out, already shows she cannot read it, so the page never reads it (finding D758).
test("a member's own deploy of a version she cannot read is accepted, not possibly missing", async (t) => {
  const { fixture, namespace, agent, deployer, page, deployed, versionReadDenials } =
    await deployWithoutVersionRead(t, "Accepted unreadable");
  await trackSettledFetches(page);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    deployer.credentials,
  );
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  await page.waitForURL(/revision=rev_/);
  const [id] = deployed;
  assert.ok(id);
  await page
    .locator(".agent-status-line")
    .getByText(deployAcceptedVersionUnreadable(shortId(id)), { exact: true })
    .waitFor();
  // The summary card says the same as after a redeploy, not "None. No readable deployments."
  // (finding D755).
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("Deployment accepted", { exact: true }).waitFor();
  await summary.getByText(DEPLOYED_VERSION_UNREADABLE, { exact: true }).waitFor();
  assert.equal(await summary.getByText("No readable deployments.").count(), 0);
  const panel = page.locator(".state-panel");
  await panel.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).waitFor();
  await panel.getByText(VERSION_READ_DENIED, { exact: true }).waitFor();
  assert.equal(await page.getByText("Read denied", { exact: true }).isVisible(), false);
  assert.equal(await accessibleDescription(versionChooser(page)), "");
  assert.equal(await panel.getByRole("button", { name: "Retry" }).count(), 0);
  assert.equal(await panel.getByText(/^Request ID/).count(), 0);
  assert.equal(await page.getByText(/does not exist/).count(), 0);
  assert.equal(await page.getByText("Viewed version unavailable").count(), 0);
  // Nothing readable says what runs, so Stop stays: the API answers if nothing does.
  await stopAgentButton(page).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(versionReadDenials(), []);

  // The page Refresh checks the version list again, which still leaves the version out. The
  // rebuilt page replaces the panel.
  const shownPanel = await panel.elementHandle();
  assert.ok(shownPanel);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await shownPanel.waitForElementState("hidden");
  await panel.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).waitFor();
  await page
    .locator(".agent-status-line")
    .getByText(deployAcceptedVersionUnreadable(shortId(id)), { exact: true })
    .waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(versionReadDenials(), []);

  // Once read is granted, the page Refresh shows the version: the tab does not keep the denial.
  fixture.policy.restrictions.length = 0;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .getByLabel("Viewing version", { exact: true })
    .getByRole("option", { selected: true })
    .filter({ hasText: /^v1/ })
    .waitFor({ state: "attached" });
  assert.equal(await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING }).count(), 0);
});

// After a failed first deployment the member deploys again. The failure is the newest version she
// can read, but the version she just deployed is newer: the page leads with the accepted
// deployment instead of the old failure, and keeps Stop for it (findings D751, D691).
async function redeployUnreadable(t: TestContext, name: string, { paged = false } = {}) {
  const { fixture, namespace, agent, deployer, page, deployed } = await deployWithoutVersionRead(
    t,
    name,
  );
  const first = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: first.id,
  });
  if (paged) {
    // The first page lists v1 and says older versions exist; nothing here loads the older page.
    await routeOneVersionPerPage(page, fixture, namespace, agent);
  }
  await trackSettledFetches(page);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    deployer.credentials,
  );
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.waitFor();
  // A readable failure cannot rule out newer unreadable work. Agent-level Stop stays
  // available, but opening and cancelling its uncertain confirmation must not send Stop.
  const requests = apiRequests(page, fixture.origin);
  const stop = stopAgentButton(page);
  await waitForEnabled(stop);
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop this Agent?", exact: true });
  await dialog.getByText(`Agent: ${agent.name}`, { exact: true }).waitFor();
  await dialog
    .getByText(
      "This cancels a deployment in progress or, if a version already started, interrupts its runtime gateway and ends any reply in progress. Configuration, versions, Credentials, and workspace data are retained. Deploy a new version to start the Agent again.",
      { exact: true },
    )
    .waitFor();
  await waitForEnabled(dialog.getByRole("button", { name: "Stop Agent", exact: true }));
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await waitForIdleFetches(page);
  assert.equal(
    requests.filter(
      ({ method, path }) =>
        method === "POST" && path === `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
    ).length,
    0,
  );
  assert.equal(
    record((await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).data)
      .desiredRuntimeState,
    "running",
  );
  await waitForEnabled(stop);

  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  await page.waitForURL(/revision=rev_/);
  const [id] = deployed;
  assert.ok(id);
  assert.notEqual(id, first.id);
  await page
    .locator(".agent-status-line")
    .getByText(deployAcceptedVersionUnreadable(shortId(id)), { exact: true })
    .waitFor();
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("Deployment accepted", { exact: true }).waitFor();
  await summary
    .getByText(`${DEPLOYED_VERSION_UNREADABLE} v1 (Failed) is older.`, { exact: true })
    .waitFor();
  await stopAgentButton(page).waitFor();
  assert.equal(await recovery.count(), 0);
  assert.equal(await page.getByText(/does not exist/).count(), 0);
  // The older page is still unread, so the list is incomplete.
  assert.equal(
    await page.getByRole("button", { name: "Load older versions", exact: true }).count(),
    paged ? 1 : 0,
  );

  // The draft entry says the same: the accepted deployment, not v1's failure, and Stop stays.
  await page.getByRole("button", { name: "Open draft", exact: true }).click();
  await page.waitForURL(/revision=draft/);
  // The URL changes before the draft page replaces the version page.
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  await page
    .locator(".agent-status-line")
    .getByText(deployAcceptedVersionUnreadable(shortId(id)), { exact: true })
    .waitFor();
  await summary.getByText("Deployment accepted", { exact: true }).waitFor();
  await stopAgentButton(page).waitFor();
  assert.equal(await recovery.count(), 0);
}

test("a redeploy the member cannot read leads with the accepted deployment and keeps Stop", (t) =>
  redeployUnreadable(t, "Redeploy unreadable"));

// An Agent with more than one page of versions (the API lists 50 per page). The accepted version
// is newer than every listed one, so it cannot be on an older page that is not loaded yet: the
// page still leads with it and keeps Stop (finding 2615).
test("a redeploy the member cannot read leads with the accepted deployment with an older page of versions", (t) =>
  redeployUnreadable(t, "Redeploy unreadable paged", { paged: true }));
