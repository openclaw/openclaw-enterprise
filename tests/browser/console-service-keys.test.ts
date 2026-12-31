import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { Locator } from "playwright";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { grantRole } from "../helpers/iam-grants.ts";
import { apiRequests, fileBrowser, login, newPage } from "./console-agents-browser-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";

const browser = fileBrowser();
const keysPath = "/api/auth/service-keys";
const settingsPath = "/console/settings";

async function keyManagerFixture(t: TestContext) {
  const fixture = await createConsoleAppFixture(t, { publicOrigin: true, stateOwnedIAM: true });
  const installation = await fixture.bootstrap();
  const namespace = await fixture.createNamespace("CLI access", { ready: true });
  const created = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/iam/service-principals`,
    { body: {} },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const servicePrincipalId: string = created.data.id;
  grantRole(fixture.policy, servicePrincipalId, {
    id: "console-key-agent-reader",
    namespaceId: namespace.id,
    permissions: { namespace: ["read"], agent: ["read"] },
  });
  return { fixture, installation, namespace, servicePrincipalId };
}

const loadKeysButton = (section: Locator) =>
  section.getByRole("button", { name: "Load keys", exact: true });
const principalPicker = (section: Locator) =>
  section.getByRole("combobox", { name: "ServicePrincipal", exact: true });

async function selectOnlyPrincipal(
  section: Locator,
  servicePrincipalId: string,
  namespaceId: string,
) {
  await section.getByLabel("Scope", { exact: true }).selectOption(namespaceId);
  const selected = principalPicker(section).locator("option:checked");
  await selected.filter({ hasText: servicePrincipalId }).waitFor({ state: "attached" });
  await loadKeysButton(section).click();
}

test("an administrator downloads a scoped service key and revokes its Agent API access from Settings", async (t) => {
  const { fixture, namespace, servicePrincipalId } = await keyManagerFixture(t);
  grantRole(fixture.policy, fixture.principal.id, {
    id: "console-key-agent-creator",
    namespaceId: namespace.id,
    permissions: { configuration: ["create", "read"], agent: ["create", "read"] },
  });
  const agent = await fixture.createAgent(namespace.id, "CLI-visible Agent");
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, settingsPath);
  const section = page.getByRole("region", { name: "Service API keys" });
  await selectOnlyPrincipal(section, servicePrincipalId, namespace.id);
  await section.getByText("No service API keys found.").waitFor();
  await section.getByRole("button", { name: "Issue service API key" }).click();
  const issue = page.getByRole("dialog", { name: "Issue service API key" });
  await issue.getByLabel("Key name").fill("Agent reader");
  await issue.getByLabel("Lifetime (days)").fill("1");
  const issuance = responseTo(page, "POST", fixture.origin + keysPath);
  const start = Date.now();
  await issue.getByRole("button", { name: "Issue key", exact: true }).click();
  assert.equal((await issuance).status(), 201);

  // The downloaded file is the existing CLI envelope. Its key can read the actual Agent and
  // expires at the configured interval. The metadata read after reload cannot recover the key.
  const issued = page.getByRole("dialog", { name: "Service API key issued" });
  const downloading = page.waitForEvent("download");
  await issued.getByRole("button", { name: "Download key file" }).click();
  const download = await downloading;
  const file = JSON.parse(await readFile(await download.path(), "utf8"));
  await download.delete();
  assert.equal(file.data.servicePrincipalId, servicePrincipalId);
  assert.equal(file.data.namespaceId, namespace.id);
  assert.ok(Math.abs(Date.parse(file.data.expiresAt) - (start + 86_400_000)) < 5_000);
  const agentsPath = `/namespaces/${namespace.id}/agents`;
  const keyRequest = { session: null, headers: { "x-api-key": file.data.key } } as const;
  const agents = await fixture.request("GET", agentsPath, keyRequest);
  assert.equal(agents.status, 200);
  assert.ok(agents.data.some(({ id }: { id: string }) => id === agent.id));

  await issued.getByRole("button", { name: "Done" }).click();
  // Revocation must refresh the list without changing another key for the same principal.
  const other = await fixture.request("POST", keysPath, {
    body: { servicePrincipalId, namespaceId: namespace.id, name: "Reporting reader" },
  });
  assert.equal(other.status, 201);
  await page.reload();
  const keysQuery = `${keysPath}?${new URLSearchParams({ servicePrincipalId, namespaceId: namespace.id })}`;
  const listing = responseTo(page, "GET", fixture.origin + keysQuery);
  await selectOnlyPrincipal(section, servicePrincipalId, namespace.id);
  const { data } = await (await listing).json();
  assert.equal(data.keys.length, 2);
  assert.deepEqual(
    data.keys.find(({ id }: { id: string }) => id === file.data.id),
    {
      id: file.data.id,
      name: "Agent reader",
      servicePrincipalId,
      namespaceId: namespace.id,
      expiresAt: file.data.expiresAt,
    },
  );
  assert.equal(await page.getByRole("button", { name: "Download key file" }).count(), 0);

  await section.getByRole("button", { name: "Revoke Agent reader" }).click();
  const revoke = page.getByRole("dialog", { name: "Revoke service API key" });
  const revocation = responseTo(page, "DELETE", `${fixture.origin}${keysPath}/${file.data.id}`);
  await revoke.getByRole("button", { name: "Revoke key" }).click();
  assert.equal((await revocation).status(), 200);
  await section.getByText("Revoked Agent reader.").waitFor();
  await section.getByRole("button", { name: "Revoke Reporting reader" }).waitFor();
  assert.equal(await section.getByRole("button", { name: "Revoke Agent reader" }).count(), 0);
  assert.equal((await fixture.request("GET", agentsPath, keyRequest)).status, 401);
});

test("Settings requires Installation administration and coverage of the target ServicePrincipal", async (t) => {
  const { fixture, installation, namespace, servicePrincipalId } = await keyManagerFixture(t);
  const member = await fixture.createNamespaceMember("namespace-reader", namespace.id, [
    ["read", "namespace"],
  ]);
  const delegatedAdmin = await fixture.createAccountWithPolicy(
    "installation-admin",
    (principal) => {
      // Installation administer alone does not cover the Namespace reader's grants.
      grantRole(fixture.policy, principal.id, {
        id: "console-key-delegated-admin",
        permissions: { installation: ["administer"] },
        resource: { kind: "installation", id: installation.id },
      });
    },
  );
  const memberTab = await newPage(t, fixture, { browser });
  const requests = apiRequests(memberTab.page, fixture.origin);
  await login(memberTab.page, fixture, settingsPath, member.credentials);
  await memberTab.page.getByRole("heading", { name: "Signed-in account" }).waitFor();
  assert.equal(await memberTab.page.getByRole("region", { name: "Service API keys" }).count(), 0);
  assert.ok(!requests.some((request) => request.path === keysPath));

  const adminTab = await newPage(t, fixture, { browser });
  await login(adminTab.page, fixture, settingsPath, delegatedAdmin.credentials);
  const section = adminTab.page.getByRole("region", { name: "Service API keys" });
  const adminRequests = apiRequests(adminTab.page, fixture.origin);
  await section
    .getByLabel("Scope", { exact: true })
    .selectOption({ label: "Enter a Namespace ID" });
  await section.getByLabel("Namespace ID", { exact: true }).fill(namespace.id);
  await section.getByLabel("ServicePrincipal ID", { exact: true }).fill(servicePrincipalId);
  await loadKeysButton(section).click();
  await section
    .getByRole("alert")
    .getByText("The caller does not hold every grant of the target ServicePrincipal.")
    .waitFor();
  assert.equal(await section.getByRole("button", { name: "Issue service API key" }).count(), 0);
  assert.ok(!adminRequests.some(({ path }) => path.endsWith("/iam/service-principals")));
  const session = await fixture.signIn(delegatedAdmin.credentials);
  const attempted = await fixture.request("POST", keysPath, {
    session,
    body: { servicePrincipalId, namespaceId: namespace.id, name: "Denied" },
  });
  assert.equal(attempted.status, 403);
});

test("Settings searches ServicePrincipals by direct IAM role and validates a manually entered scope", async (t) => {
  const { fixture, namespace, servicePrincipalId } = await keyManagerFixture(t);
  const iamPath = `/namespaces/${namespace.id}/iam`;
  const other = await fixture.request("POST", `${iamPath}/service-principals`, { body: {} });
  assert.equal(other.status, 201);
  for (const [id, name] of [
    [servicePrincipalId, "CI reader"],
    [other.data.id, "Reporting reader"],
  ] as const) {
    const role = await fixture.request("POST", `${iamPath}/roles`, {
      body: { name, permissions: [{ action: "read", resourceKind: "namespace" }] },
    });
    assert.equal(role.status, 201);
    const binding = await fixture.request("POST", `${iamPath}/access-bindings`, {
      body: {
        subjectKind: "identity",
        subjectId: id,
        roleId: role.data.id,
        resourceKind: "namespace",
        resourceId: namespace.id,
      },
    });
    assert.equal(binding.status, 201, JSON.stringify(binding.body));
  }
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, settingsPath);
  const section = page.getByRole("region", { name: "Service API keys" });
  const scope = section.getByLabel("Scope", { exact: true });
  await scope.selectOption({ label: namespace.name });
  const picker = principalPicker(section);
  const ci = picker.getByRole("option", { name: `CI reader · ${servicePrincipalId}` });
  const reporting = picker.getByRole("option", { name: `Reporting reader · ${other.data.id}` });
  // Search operates on role names read from the real IAM policy, along with the exact ID.
  await ci.waitFor({ state: "attached" });
  await reporting.waitFor({ state: "attached" });
  await section.getByRole("searchbox").fill("reporting");
  assert.equal(await ci.count(), 0);
  await picker.selectOption({ label: `Reporting reader · ${other.data.id}` });
  await loadKeysButton(section).click();
  await section.getByText("No service API keys found.").waitFor();

  // Changing scope clears the selected identity and the actions that were admitted for it.
  await scope.selectOption({ label: "Installation" });
  assert.equal(await section.getByLabel("Namespace ID", { exact: true }).isVisible(), false);
  assert.equal(await section.getByRole("button", { name: "Issue service API key" }).count(), 0);
  await loadKeysButton(section).click();
  await section.getByText("ServicePrincipal ID is required.").waitFor();
  await scope.selectOption({ label: "Enter a Namespace ID" });
  await section.getByLabel("Namespace ID", { exact: true }).fill("engineering");
  await section.getByLabel("ServicePrincipal ID", { exact: true }).fill(servicePrincipalId);
  await loadKeysButton(section).click();
  await section.getByText("Enter a valid Namespace ID.").waitFor();
});
