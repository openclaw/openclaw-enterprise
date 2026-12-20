import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:https";
import test, { type TestContext } from "node:test";
import type { Locator, Page } from "playwright";

import { bindGitHubApp } from "../../apps/controller/src/composition/token-service.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import type { GitHubAppIssuerOptions } from "../../apps/controller/src/connections/github-app-issuer.ts";
import { OpenClawController, type PlatformStateStore } from "../../packages/occ/src/index.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import { sharedRsaKeyPair } from "../fixtures/repository-credentials/shared-keys.ts";

import type { NamespaceWire } from "../../packages/contracts/src/api/resources.ts";
import { grantRole, restrict } from "../helpers/iam-grants.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { loopbackOAuthIssuer } from "../helpers/oauth-issuer.ts";
import defaultCodexPreset from "../../deploy/presets/default-codex.json" with { type: "json" };
import { useDefaultPreset } from "./console-agents-ui-test-support.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { createCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import {
  apiRequests,
  fileBrowser,
  hasFocus,
  login,
  MEMBER_WRITE,
  newPage,
  pathRequests,
} from "./console-agents-browser-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";

const browser = fileBrowser();
type Namespace = Pick<NamespaceWire, "id">;
const credentialsUrl = (namespace: Namespace) => `/console/credentials?namespace=${namespace.id}`;
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });

async function fillDirectoryTemplate(editor: Locator) {
  await editor.getByLabel("Template name").fill("Directory OAuth");
  await editor.getByLabel("Issuer URL", { exact: true }).fill("https://identity.example.test");
  await editor.getByLabel("Authorization URL").fill("https://identity.example.test/authorize");
  await editor.getByLabel("Token URL").fill("https://identity.example.test/token");
  await editor.getByRole("textbox", { name: "Host", exact: true }).fill("directory.example.test");
}

async function clientConsoleFixture(
  t: TestContext,
  options: NonNullable<Parameters<typeof createConsoleAppFixture>[1]> = {},
  github?: { custody: "occ"; issuer: GitHubAppIssuerOptions } | { custody: "openshell" },
) {
  let state: PlatformStateStore | undefined;
  let runtime;
  if (github?.custody === "openshell") {
    const installation = createCredentialProxyInstallationConfiguration();
    installation.drivers.token_service.id = "openshell";
    Object.assign(installation.backend[0].drivers, { token_service: "openshell" });
    Object.assign(installation.backend[0].configuration, {
      operatorTls: { certificatePath: "/operator.crt", privateKeyPath: "/operator.key" },
    });
    runtime = await loadInstallationFile(t, installation);
  }
  const fixture = await createConsoleAppFixture(t, {
    ...(runtime && installationControllerOptions(runtime)),
    ...options,
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  await fixture.bootstrap();
  const controller = fixture.controller;
  assert.ok(controller instanceof OpenClawController);
  assert.ok(state);
  const store = controller.selectedDriver("secret");
  const driverId = runtime?.installation.drivers.token_service?.id ?? "console-clients";
  const instance = await controller.activateTokenServiceInstance(driverId, randomUUID());
  const enrollment = {
    registry: {
      version: 1,
      backendId: "console-repository",
      providerInstanceId: "console-github",
      appId: fixtureAppId,
      githubInstallationId: fixtureInstallationId,
      maximumDurationSeconds: 600,
      repositories: [],
    },
    repositoryNetworkPolicyCeiling: [],
  } as const;
  let owner;
  if (github?.custody === "openshell") {
    // Listing capabilities uses the selected Driver's actual operator configuration.
    // This test never contacts the Gateway or sends a key.
    const backend = runtime?.openShellTokenServiceBackend;
    assert.ok(backend);
    t.after(() => backend.client.close());
    owner = new OpenShellTokenServiceDriver({
      driverId,
      tokenServiceInstanceId: instance,
      backend,
      storeIdentity: "console-gateway",
      state,
      resolveNamespace: async (namespace) => namespace,
      githubApp: enrollment,
    });
  } else {
    owner = new OCCTokenServiceDriver(
      driverId,
      controller.installation.id,
      store,
      instance,
      state,
      undefined,
      undefined,
      github?.issuer,
      github && enrollment,
    );
  }
  controller.registerDriver(owner);
  controller.selectDriver("token_service", owner.id);
  bindGitHubApp(
    controller,
    owner,
    github && enrollment,
    github?.custody === "occ" ? github.issuer : undefined,
  );
  return fixture;
}

// A manually imported Template can contain several paths on a single host.
const googleExample = {
  displayName: "Google OAuth",
  mode: "oauth",
  oauthMetadata: {
    grantType: "authorization_code",
    setup: "manual",
    issuer: "https://accounts.google.com",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [],
  },
  destinations: [
    { host: "gmail.googleapis.com", path: "/gmail/**" },
    { host: "www.googleapis.com", path: "/calendar/**" },
    { host: "www.googleapis.com", path: "/drive/**" },
  ],
};

test("Credentials opens the unified inventory and lets an Installation administrator manage shared templates", async (t) => {
  const fixture = await clientConsoleFixture(t, { publicOrigin: true });
  const namespace = await fixture.createNamespace("Template editors", { ready: true });
  const { page } = await newPage(t, fixture, {
    browser,
    context: { permissions: ["clipboard-read", "clipboard-write"] },
  });
  await login(page, fixture, "/console/settings");
  await page.getByRole("heading", { name: "Signed-in account" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Create connection template" }).count(), 0);
  await page.getByRole("link", { name: "Credentials", exact: true }).click();
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  await sections
    .getByRole("link", { name: "Credentials", exact: true })
    .and(page.locator('[aria-current="page"]'))
    .waitFor();
  await sections.getByRole("link", { name: "Connection templates" }).click();
  await page.getByRole("button", { name: "Create connection template" }).click();
  const create = dialog(page, "Create connection template");
  assert.equal(await create.getByLabel("Start from").count(), 0);
  await create.getByRole("button", { name: "Import JSON" }).click();
  await create.getByLabel("Template JSON").fill(JSON.stringify(googleExample));
  await create.getByRole("button", { name: "Use JSON" }).click();
  await create.getByText("API destinations (3)", { exact: true }).waitFor();
  // Importing JSON leaves a fresh installation empty until the administrator saves.
  assert.deepEqual((await fixture.request("GET", "/connection-templates")).data, []);
  assert.equal(await create.getByLabel("Template availability").inputValue(), namespace.id);
  await create.getByLabel("Template availability").selectOption({ label: "Installation-wide" });
  await create.getByRole("button", { name: "Create template", exact: true }).click();
  await page.getByText("Saved Google OAuth, version 1.", { exact: true }).waitFor();
  const registerGoogle = page.getByRole("button", { name: "Register client using Google OAuth" });
  await registerGoogle.click();
  const registration = dialog(page, "Register credential client");
  const registeredCallback = await registration
    .getByLabel("Callback URL", { exact: true })
    .inputValue();
  await registration.getByLabel("Client name").fill("Shared Google client");
  await registration.getByLabel("Client ID", { exact: true }).fill("google-test-client");
  await registration
    .getByLabel("Token endpoint authentication method", { exact: true })
    .selectOption("none");
  const registered = responseTo(page, "POST", fixture.origin + "/credential-clients");
  await registration.getByRole("button", { name: "Register client" }).click();
  const created = await registered;
  assert.equal(created.status(), 201, await created.text());
  const client = (await created.json()).data;
  assert.equal(client.issuer, "https://accounts.google.com");
  assert.deepEqual(client.allowedTokenUrls, ["https://oauth2.googleapis.com/token"]);
  await page
    .getByText("Registered Shared Google client. Manage it in Credential clients.")
    .waitFor();
  const editGoogle = page.getByRole("button", { name: "Edit Google OAuth", exact: true });
  await editGoogle.click();
  const googleEditor = dialog(page, "Edit connection template");
  assert.equal(
    await googleEditor.getByLabel("Template availability").locator("option:checked").textContent(),
    "Installation-wide",
  );
  assert.equal(await googleEditor.getByLabel("Use shared callback URL").isChecked(), false);
  // Editing the saved template must not append another Google template or change the callback.
  const summary = googleEditor.locator("summary").filter({ hasText: /^API destinations \(3\)$/ });
  const table = googleEditor.getByRole("table", { name: "HTTPS destinations" });
  assert.equal(await table.isVisible(), false);
  await summary.press("Enter");
  const gmail = table
    .getByRole("row")
    .filter({ has: page.locator('input[value="gmail.googleapis.com"]') });
  await gmail.getByRole("button", { name: "Remove destination" }).click();
  await googleEditor.getByText("API destinations (2)", { exact: true }).waitFor();
  assert.equal(await googleEditor.getByLabel("Scope selection").inputValue(), "unrestricted");
  const patch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname.startsWith("/connection-templates/"),
  );
  await googleEditor.getByRole("button", { name: "Save new version", exact: true }).click();
  const result = await patch;
  assert.equal(result.status(), 200, await result.text());
  const template = (await result.json()).data;
  const savedDestinations: { host: string; path: string }[] = template.current.destinations;
  assert.equal(
    savedDestinations.some(({ host }) => host === "gmail.googleapis.com"),
    false,
  );
  assert.ok(
    savedDestinations.some(
      ({ host, path }) => host === "www.googleapis.com" && path === "/calendar/**",
    ),
  );
  assert.ok(
    savedDestinations.some(
      ({ host, path }) => host === "www.googleapis.com" && path === "/drive/**",
    ),
  );
  assert.equal(template.current.oauthClientId, undefined);
  assert.equal(template.current.oauthMetadata.configured, true);
  assert.equal(template.current.oauthMetadata.useSharedCallback, false);
  const callback = template.current.oauthMetadata.redirectUri;
  assert.equal(callback, registeredCallback);
  assert.equal(new URL(callback).origin, fixture.origin);
  assert.match(new URL(callback).pathname, /^\/oauth\/callback\/[A-Za-z0-9_-]{22}$/);
  assert.equal(template.current.version, 2);
  await page.getByText("Saved Google OAuth, version 2.", { exact: true }).waitFor();
  const googleRow = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Google OAuth", exact: true }),
  });
  await googleRow.getByRole("cell", { name: "2", exact: true }).waitFor();
  await registerGoogle.waitFor();
  await editGoogle.click();
  const redirect = googleEditor.getByLabel("Callback URL", { exact: true });
  assert.equal(await redirect.inputValue(), callback);
  assert.equal(await redirect.isEditable(), false);
  const copy = googleEditor.getByRole("button", { name: "Copy callback URL" });
  await copy.click();
  await googleEditor.getByRole("status").filter({ hasText: "Callback URL copied." }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), callback);
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: () => Promise.reject(new Error("Clipboard unavailable")),
    }),
  );
  await copy.click();
  await googleEditor.getByRole("status").filter({ hasText: "Use your copy shortcut" }).waitFor();
  assert.deepEqual(
    await redirect.evaluate((input: HTMLTextAreaElement) => [
      input.selectionStart,
      input.selectionEnd,
    ]),
    [0, callback.length],
  );
  // A new token URL can change the callback. Never offer the previous URL for unsaved edits.
  await googleEditor
    .getByLabel("Token URL", { exact: true })
    .fill("https://tokens.example.test/new");
  assert.equal(await redirect.count(), 0);
  await googleEditor.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = dialog(page, "Create connection template");
  // Changing the grant hides browser consent without losing the discovery draft.
  const grant = editor.getByLabel("Grant type");
  const configuration = editor.getByLabel("OAuth configuration");
  await configuration.selectOption("mcp_discovery");
  assert.equal(await grant.inputValue(), "authorization_code");
  await grant.selectOption({ label: "JWT Bearer" });
  await editor.getByLabel("Audience", { exact: true }).waitFor();
  assert.equal(await configuration.isVisible(), false);
  await grant.selectOption({ label: "Authorization Code" });
  assert.equal(await configuration.inputValue(), "mcp_discovery");
  const availability = editor.getByLabel("Template availability");
  assert.equal(await availability.inputValue(), namespace.id);
  assert.equal(await editor.getByLabel("OAuth client", { exact: true }).count(), 0);
  await editor.getByRole("button", { name: "Cancel" }).click();
  await page.goBack();
  await sections
    .getByRole("link", { name: "Credentials", exact: true })
    .and(page.locator('[aria-current="page"]'))
    .waitFor();
  // A bookmark naming an unavailable Namespace must not silently select the readable one.
  await page.goto(
    fixture.origin +
      "/console/credentials/connection-templates?namespace=ns_00000000-0000-4000-8000-000000000999",
  );
  await page.getByRole("button", { name: "Create connection template" }).click();
  assert.equal(await editor.getByLabel("Template availability").inputValue(), "");
});

test("a manual OAuth template shares its callback only when the administrator selects it", async (t) => {
  const fixture = await clientConsoleFixture(t, { publicOrigin: true });
  const namespace = await fixture.createNamespace("Callback setup", { ready: true });
  const other = await fixture.createNamespace("Directory owners", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  const issuer = "https://identity.example.test";
  const prefill = new URLSearchParams({
    namespace: namespace.id,
    create: "1",
    issuer,
    tokenUrl: issuer + "/token",
    useSharedCallback: "true",
  });
  await login(page, fixture, "/console/credentials/connection-templates?" + prefill);
  const create = dialog(page, "Create connection template");
  const toggle = page.getByRole("checkbox", { name: "Use shared callback URL" });
  const callback = page.getByLabel("Callback URL", { exact: true });

  // A link can suggest endpoints. Only the administrator can opt into a shared callback.
  assert.equal(await create.getByLabel("Issuer URL", { exact: true }).inputValue(), issuer);
  assert.equal(await create.getByLabel("Token URL").inputValue(), issuer + "/token");
  assert.equal(await toggle.isChecked(), false);
  await create.getByText(/every authorization response, including errors/).waitFor();
  await create.getByLabel("Template name").fill("Directory OAuth");
  await create.getByLabel("Template availability").selectOption(other.id);
  await create.getByLabel("Authorization URL").fill(issuer + "/authorize");
  await create.getByRole("textbox", { name: "Host", exact: true }).fill("directory.example.test");
  await toggle.check();
  // The same entries are required in manual mode and limit the account owner's choices in MCP.
  await create.getByLabel("Scope selection").selectOption({ label: "Use fixed scopes" });
  await create.getByLabel("Requested scopes").fill("directory.read");
  const mode = create.getByLabel("OAuth configuration");
  await mode.selectOption("mcp_discovery");
  assert.equal(await toggle.isVisible(), false);
  assert.equal(
    await create.getByLabel("OAuth scope limit").locator("option:checked").textContent(),
    "Limit to allowed scopes",
  );
  assert.equal(await create.getByLabel("Allowed OAuth scopes").inputValue(), "directory.read");
  await mode.selectOption("manual");
  assert.equal(await create.getByLabel("Requested scopes").inputValue(), "directory.read");
  assert.equal(await toggle.isChecked(), true);
  await create.getByRole("button", { name: "Create template", exact: true }).click();

  // The new registration action belongs to the saved template's Namespace.
  await page.getByText(/Select Directory owners in the Namespace menu/).waitFor();
  await page.getByRole("combobox", { name: "Namespace", exact: true }).selectOption(other.id);
  const edit = page.getByRole("button", { name: "Edit Directory OAuth" });
  await edit.click();
  assert.equal(
    await dialog(page, "Edit connection template").getByLabel("Grant type").isDisabled(),
    true,
  );
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await callback.inputValue(), fixture.origin + "/oauth/callback");

  // A callback change must hide the old URL and pass the newly saved URL into registration.
  await toggle.uncheck();
  assert.equal(await callback.count(), 0);
  await page.getByRole("button", { name: "Save new version" }).click();
  const register = page.getByRole("button", { name: "Register client using Directory OAuth" });
  await register.click();
  const registration = dialog(page, "Register credential client");
  const updated = await registration.getByLabel("Callback URL", { exact: true }).inputValue();
  assert.match(new URL(updated).pathname, /^\/oauth\/callback\/[A-Za-z0-9_-]{22}$/);
  await registration.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await hasFocus(register), true);
  await edit.click();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await callback.inputValue(), updated);
});

test("a saved JWT Bearer Template reopens without browser consent fields", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Signing Clients", {
    defaultPresets: [defaultCodexPreset],
  });
  const issuer = await loopbackOAuthIssuer(t);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/credentials/connection-templates?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = dialog(page, "Create connection template");
  await editor.getByLabel("Template name").fill("Reporting service");
  await editor.getByLabel("Template availability").selectOption("installation-wide");
  await editor.getByLabel("Grant type").selectOption("jwt_bearer");
  await editor.getByRole("button", { name: "Use Google service account settings" }).click();
  const scope = "https://www.googleapis.com/auth/cloud-platform";
  await editor.getByLabel("Requested scopes").fill(scope);
  await editor
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("aiplatform.googleapis.com");
  await editor
    .getByRole("textbox", { name: "Path", exact: true })
    .fill("/v1/projects/demo/locations/global/endpoints/openapi/chat/completions");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  // Omitting methods still permits Plugin-declared HTTP, not a direct API binding.
  const register = page.getByRole("button", { name: "Register client using Reporting service" });
  const registration = dialog(page, "Register credential client");
  await register.click();
  await registration.getByText(/Direct API access requires methods/).waitFor();
  await registration.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Edit Reporting service" }).click();
  const edit = dialog(page, "Edit connection template");
  const grant = edit.getByLabel("Grant type");
  assert.equal(await grant.inputValue(), "jwt_bearer");
  assert.equal(await edit.getByLabel("Requested scopes").inputValue(), scope);
  await edit.getByRole("checkbox", { name: "POST" }).check();
  assert.equal(await grant.isDisabled(), true);
  assert.equal(await edit.getByLabel("Authorization URL").count(), 0);
  assert.equal(
    await edit.getByLabel("Token URL").inputValue(),
    "https://oauth2.googleapis.com/token",
  );

  // Use a controlled token endpoint. Registration must approve the saved version, not the preset.
  await edit.getByLabel("Token URL").fill(issuer.tokenUrl);
  await edit.getByLabel("Audience").fill(issuer.tokenUrl);
  await edit.getByLabel("Subject").selectOption("client");
  await edit.getByRole("button", { name: "Save new version" }).click();
  await page.getByText("Saved Reporting service, version 2.").waitFor();
  await register.click();
  await registration.getByText(/API destinations/).click();
  await registration.getByText(/POST aiplatform\.googleapis\.com/).waitFor();
  await registration.getByLabel("Client name").fill("Reporting service account");
  await registration.getByLabel("Availability").selectOption(namespace.id);
  await registration.getByLabel("Subject", { exact: true }).fill("finance");
  await registration.getByLabel("Issuer", { exact: true }).fill("reports@example.test");
  await registration.getByLabel("Private key file").setInputFiles({
    name: "reports.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(
      sharedRsaKeyPair("reports").privateKey.export({ type: "pkcs8", format: "pem" }),
    ),
  });
  const registering = responseTo(page, "POST", fixture.origin + "/credential-clients");
  await registration.getByRole("button", { name: "Register client" }).click();
  const registered = await registering;
  const client = (await registered.json()).data;
  assert.equal(client.namespaceId, namespace.id);
  await page
    .getByText("Registered Reporting service account. Manage it in Credential clients.")
    .waitFor();
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  await sections.getByRole("link", { name: "Credential clients", exact: true }).click();
  const row = page.getByRole("row", { name: /Reporting service account/ });
  await row.getByText("Template version 2").waitFor();
  await row.getByRole("button", { name: "Rotate Reporting service account" }).click();
  const rotation = dialog(page, "Rotate JWT Bearer key");
  assert.equal(await rotation.getByLabel("New private key file").getAttribute("type"), "file");
  await rotation.getByRole("button", { name: "Cancel" }).click();

  // A second key can have the same issuer, subject and name. Distinguish them by Client ID.
  const other = await fixture.request("POST", "/credential-clients", {
    body: { ...registered.request().postDataJSON(), keyId: "alternate" },
  });
  assert.equal(other.status, 201);
  await sections.getByRole("link", { name: "Credentials", exact: true }).click();
  await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
  const source = dialog(page, "Create Credential Source");
  await source
    .getByLabel("Preset or Connection Template")
    .selectOption({ label: "Reporting service" });
  await source.getByLabel("Source name").fill("Reports");
  const signing = source.getByLabel("Signing client");
  const label =
    "Reporting service account · reports@example.test · Subject: finance · Version 2 · ";
  await signing.selectOption({ label: label + client.id });
  const submit = source.getByRole("button", { name: "Create Source" });
  // The issuer rejects the first grant before publication. Correcting it permits an inline retry.
  await submit.click();
  await source.getByText("Source not created").waitFor();
  issuer.setTokenHandler(() =>
    Response.json({ access_token: randomUUID(), token_type: "Bearer", expires_in: 3600 }),
  );
  await submit.click();
  await page
    .getByText("Reports is ready. Agent access and deployment are separate steps.")
    .waitFor();
  const saved = await fixture.request("GET", `/namespaces/${namespace.id}/credential-sources`);
  assert.equal(saved.data[0].credentialClientId, client.id);
  assert.equal(saved.data[0].connectionTemplateVersion, 2);

  // A direct API binding can reuse this Source even though no Model Provider exists.
  await page.goto(fixture.origin + `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByRole("button", { name: "Add API credential", exact: true }).click();
  const direct = page
    .locator("section.direct-credentials-section")
    .getByLabel("Credential Source", { exact: true });
  await direct.selectOption(saved.data[0].id);
  assert.match(await direct.locator("option:checked").innerText(), /Reports · JWT Bearer/);
});

test("an administrator manages Static Templates without OAuth client registration", async (t) => {
  const fixture = await clientConsoleFixture(t, {}, { custody: "openshell" });
  const namespace = await fixture.createNamespace("Static template owners", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/credentials?namespace=${namespace.id}`);
  await page
    .getByRole("navigation", { name: "Credential sections" })
    .getByRole("link", { name: "Connection templates" })
    .click();
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = dialog(page, "Create connection template");
  const authentication = editor.getByLabel("Authentication method");
  await authentication.selectOption({ label: "Static Template" });
  await editor.getByLabel("Template name").fill("Reports API");
  const destinations = editor.getByRole("table", { name: "HTTP destinations" });
  await destinations.getByLabel("Host", { exact: true }).fill("reports.example.test");
  await destinations.getByLabel("Path", { exact: true }).fill("/reports/**");
  const get = destinations.getByRole("checkbox", { name: "GET", exact: true });
  await get.uncheck();
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const missing = editor.getByText("Select at least one HTTP method for each destination.");
  await missing.waitFor();
  await get.check();
  await missing.waitFor({ state: "hidden" });
  await destinations.getByLabel("Other HTTP methods").fill("REPORT-1");
  assert.equal(await editor.getByLabel("OAuth client", { exact: true }).isVisible(), false);
  const posted = responseTo(page, "POST", fixture.origin + "/connection-templates");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const created = await posted;
  assert.equal(created.status(), 201, await created.text());
  const template = (await created.json()).data;
  assert.equal(template.current.mode, "static");
  assert.deepEqual(template.current.destinations, [
    { methods: ["GET", "REPORT-1"], host: "reports.example.test", port: 443, path: "/reports/**" },
  ]);
  await page.getByText("Saved Reports API, version 1.", { exact: true }).waitFor();
  const row = () =>
    page
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: "Reports API", exact: true }) });
  await row().getByRole("cell", { name: "Static Template", exact: true }).waitFor();
  assert.equal(
    await row()
      .getByRole("button", { name: /Register client/ })
      .count(),
    0,
  );

  // A rename preserves the template version; editing a destination advances it.
  await row().getByRole("button", { name: "Edit Reports API" }).click();
  const edit = dialog(page, "Edit connection template");
  await edit.getByLabel("Template name").fill("Reporting service");
  await edit.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved Reporting service, version 1.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Reporting service" }).click();
  await edit
    .getByRole("table", { name: "HTTP destinations" })
    .getByLabel("Path", { exact: true })
    .fill("/reports/export");
  await edit.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved Reporting service, version 2.", { exact: true }).waitFor();

  // OpenShell TokenService can enroll the static key, but not a Google account.
  const google = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Vertex",
      mode: "gcp-workload-identity",
      destinations: [
        { methods: ["POST"], host: "models.example.test", port: 443, path: "/responses" },
      ],
    },
  });
  assert.equal(google.status, 201);
  const refused = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      name: "Vertex",
      type: "gcp-workload-identity",
      connectionTemplateId: google.data.id,
      serviceAccountEmail: "vertex@project.iam.gserviceaccount.com",
    },
  });
  assert.equal(refused.status, 409);
  assert.equal(
    refused.body.error.message,
    "The selected TokenService does not support registering this Source type.",
  );
  await page.goto(fixture.origin + credentialsUrl(namespace));
  await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
  const source = dialog(page, "Create Credential Source");
  const choices = source.getByLabel("Preset or Connection Template");
  await choices.selectOption(`template:${template.id}`);
  await source.getByLabel("Credential value", { exact: true }).waitFor();
  assert.equal(await choices.getByRole("option", { name: /Vertex/ }).count(), 0);
  await page.keyboard.press("Escape");

  // Client registration is independent of both OAuth and static Templates.
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  await sections.getByRole("link", { name: "Credential clients", exact: true }).click();
  await page.getByRole("button", { name: "Register client" }).click();
  const registration = dialog(page, "Register credential client");
  assert.equal(await registration.getByLabel("Connection template").count(), 0);
  await registration.getByRole("button", { name: "Cancel" }).click();
  await sections.getByRole("link", { name: "Connection templates", exact: true }).click();
  await page.getByRole("button", { name: /Delete Reporting service/ }).click();
  const deletion = dialog(page, "Delete connection template");
  await deletion
    .getByText("This permanently deletes the template and its saved versions.", { exact: true })
    .waitFor();
  assert.equal(await deletion.getByText(/Registered OAuth clients stay available/).count(), 0);
  await deletion.getByRole("button", { name: "Delete connection template", exact: true }).click();
  await page.getByText("Deleted Reporting service.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Reporting service" }).count(), 0);
});

test("a template needs an explicit availability when the administrator has no Namespace", async (t) => {
  const fixture = await clientConsoleFixture(t);
  restrict(fixture.policy, "read", "namespace");
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials");
  await page
    .getByRole("navigation", { name: "Credential sections" })
    .getByRole("link", { name: "Connection templates" })
    .click();
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = dialog(page, "Create connection template");
  const availability = editor.getByLabel("Template availability");
  assert.equal(await availability.inputValue(), "");
  assert.equal(
    await availability.getByRole("option", { name: "Choose availability" }).isDisabled(),
    true,
  );
  await editor.getByLabel("Template name").fill("Company tools");
  await editor.getByLabel("Issuer URL", { exact: true }).fill("https://identity.example.test");
  await editor.getByLabel("Authorization URL").fill("https://identity.example.test/authorize");
  await editor.getByLabel("Token URL").fill("https://identity.example.test/token");
  await editor.getByRole("textbox", { name: "Host", exact: true }).fill("tools.example.test");
  await editor.getByRole("button", { name: "Add destination" }).click();
  const archive = editor.getByRole("row").last();
  await archive.getByLabel("Host", { exact: true }).fill("archive.example.test");
  await archive.getByLabel("Port", { exact: true }).fill("8443");
  await archive.getByLabel("Path", { exact: true }).fill("/reports/**");
  const save = editor.getByRole("button", { name: "Create template", exact: true });
  const requests = apiRequests(page, fixture.origin);
  await save.click();
  assert.equal(await hasFocus(availability), true);
  assert.deepEqual(pathRequests(requests, "POST", "/connection-templates"), []);
  // Only the administrator's explicit selection permits saving an Installation-wide client.
  await availability.selectOption({ label: "Installation-wide" });
  const policy = editor.getByLabel("Scope selection");
  assert.equal(await policy.locator("option:checked").textContent(), "Choose when connecting");
  await policy.selectOption({ label: "Use fixed scopes" });
  // A blank fixed list must not silently let the account owner choose scopes.
  const scopes = editor.getByLabel("Requested scopes");
  await scopes.fill("   ");
  await save.click();
  assert.equal(await scopes.evaluate((el) => el === document.activeElement), true);
  assert.deepEqual(pathRequests(requests, "POST", "/connection-templates"), []);
  await policy.selectOption({ label: "Choose when connecting" });
  const created = responseTo(page, "POST", fixture.origin + "/connection-templates");
  await save.click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
  const template = (await response.json()).data;
  assert.deepEqual(template.current.oauthMetadata.scopes, []);
  assert.deepEqual(template.current.destinations, [
    { host: "archive.example.test", port: 8443, path: "/reports/**" },
    { host: "tools.example.test", port: 443, path: "/**" },
  ]);
  assert.equal(template.namespaceId, undefined);
  const register = page.getByRole("button", { name: "Register client using Company tools" });
  await register.click();
  const registration = dialog(page, "Register credential client");
  assert.equal(await registration.getByLabel("Availability").inputValue(), "installation");
  assert.equal(
    await registration.getByLabel("Issuer URL").inputValue(),
    template.current.oauthMetadata.issuer,
  );
  assert.equal(await registration.getByLabel("Issuer URL").isEditable(), false);
  const fixedUrl = registration.getByLabel("Template token URL");
  assert.equal(await fixedUrl.inputValue(), template.current.oauthMetadata.tokenUrl);
  assert.equal(await fixedUrl.isEditable(), false);
  const additionalUrl = "https://identity.example.test/other/token";
  await registration.getByLabel("Additional allowed token URLs").fill(additionalUrl);
  assert.equal(
    await registration.getByLabel("Callback URL", { exact: true }).inputValue(),
    template.current.oauthMetadata.redirectUri,
  );
  assert.equal(await registration.getByLabel("Revocation URL").count(), 0);
  await registration.getByLabel("Client name").fill("Tools client");
  await registration.getByLabel("Client ID", { exact: true }).fill("tools-client");
  const publicMethod = registration.getByLabel("Token endpoint authentication method", {
    exact: true,
  });
  await publicMethod.selectOption("none");
  assert.equal(await publicMethod.inputValue(), "none");
  assert.equal(await registration.getByLabel("Client secret", { exact: true }).isVisible(), false);
  const registered = responseTo(page, "POST", fixture.origin + "/credential-clients");
  await registration.getByRole("button", { name: "Register client" }).click();
  const regResult = await registered;
  assert.equal(regResult.status(), 201, await regResult.text());
  assert.deepEqual(pathRequests(requests, "POST", "/credential-clients")[0]?.body, {
    kind: "oauth2",
    displayName: "Tools client",
    issuer: template.current.oauthMetadata.issuer,
    allowedTokenUrls: [template.current.oauthMetadata.tokenUrl, additionalUrl],
    clientId: "tools-client",
    tokenEndpointAuthMethod: "none",
  });
  // Client registration leaves the template unchanged and returns to its row.
  await page.getByText("Registered Tools client. Manage it in Credential clients.").waitFor();
  assert.equal(await hasFocus(register), true);
  assert.deepEqual(pathRequests(requests, "PATCH", `/connection-templates/${template.id}`), []);
  await page.getByRole("button", { name: "Edit Company tools" }).click();
  const editing = dialog(page, "Edit connection template");
  assert.equal(await editing.getByLabel("OAuth client", { exact: true }).count(), 0);
  assert.equal(await editing.getByLabel("Template availability").isDisabled(), true);
  assert.equal(
    await editing.getByLabel("Template availability").locator("option:checked").textContent(),
    "Installation-wide",
  );
  const savedPolicy = editing.getByLabel("Scope selection");
  assert.equal(await savedPolicy.locator("option:checked").textContent(), "Choose when connecting");
  await savedPolicy.selectOption({ label: "Use fixed scopes" });
  await editing.getByLabel("Requested scopes").fill("tools.read");
  const updated = responseTo(
    page,
    "PATCH",
    fixture.origin + "/connection-templates/" + template.id,
  );
  await editing.getByRole("button", { name: "Save new version" }).click();
  const patch = await updated;
  assert.equal(patch.status(), 200, await patch.text());
  assert.deepEqual((await patch.json()).data.current.oauthMetadata.scopes, ["tools.read"]);
  await page.getByRole("button", { name: "Edit Company tools" }).click();
  const reopened = dialog(page, "Edit connection template");
  assert.equal(await reopened.getByLabel("Scope selection").inputValue(), "restricted");
  assert.equal(await reopened.getByLabel("Requested scopes").inputValue(), "tools.read");
});

test("editing a manual OAuth template in Console preserves saved destination HTTP methods", async (t) => {
  const fixture = await clientConsoleFixture(t);
  const namespace = await fixture.createNamespace("Manual OAuth methods", { ready: true });
  const created = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Read-only API",
      namespaceId: namespace.id,
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        issuer: "https://identity.example.test",
        authorizationUrl: "https://identity.example.test/authorize",
        tokenUrl: "https://identity.example.test/token",
        scopes: [],
      },
      destinations: [{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] }],
    },
  });
  assert.equal(created.status, 201);
  const template = created.data;
  assert.equal(template.current.version, 1);
  assert.deepEqual(template.current.destinations, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
  ]);

  const { page } = await newPage(t, fixture, { browser });
  await login(
    page,
    fixture,
    `/console/credentials/connection-templates?namespace=${encodeURIComponent(namespace.id)}`,
  );
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Edit Read-only API" }).click();
  const editor = dialog(page, "Edit connection template");

  // Renaming only the display name must preserve destination methods and keep version 1.
  await editor.getByLabel("Template name").fill("Renamed read-only API");
  const renamedPatch = responseTo(
    page,
    "PATCH",
    `${fixture.origin}/connection-templates/${template.id}`,
  );
  await editor.getByRole("button", { name: "Save new version" }).click();
  const renamedResponse = await renamedPatch;
  assert.equal(renamedResponse.status(), 200, await renamedResponse.text());
  const renamedPayload = pathRequests(requests, "PATCH", `/connection-templates/${template.id}`)[0]
    ?.body as { destinations?: unknown };
  assert.deepEqual(renamedPayload?.destinations, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
  ]);
  const renamedSaved = (await renamedResponse.json()).data;
  assert.equal(renamedSaved.displayName, "Renamed read-only API");
  assert.equal(renamedSaved.current.version, 1);
  assert.deepEqual(renamedSaved.current.destinations, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
  ]);
  await page.getByText("Saved Renamed read-only API, version 1.", { exact: true }).waitFor();

  // Editing an unrelated OAuth setting that bumps the version must still preserve methods.
  await page.getByRole("button", { name: "Edit Renamed read-only API" }).click();
  const secondEditor = dialog(page, "Edit connection template");
  await secondEditor.getByLabel("Scope selection").selectOption({ label: "Use fixed scopes" });
  await secondEditor.getByLabel("Requested scopes").fill("items.read");
  const scopedPatch = responseTo(
    page,
    "PATCH",
    `${fixture.origin}/connection-templates/${template.id}`,
  );
  await secondEditor.getByRole("button", { name: "Save new version" }).click();
  const scopedResponse = await scopedPatch;
  assert.equal(scopedResponse.status(), 200, await scopedResponse.text());
  const scopedSaved = (await scopedResponse.json()).data;
  assert.equal(scopedSaved.current.version, 2);
  assert.deepEqual(scopedSaved.current.oauthMetadata.scopes, ["items.read"]);
  assert.deepEqual(scopedSaved.current.destinations, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
  ]);
  const persisted = await fixture.request("GET", `/connection-templates/${template.id}`);
  assert.equal(persisted.status, 200);
  assert.equal(persisted.data.current.version, 2);
  assert.deepEqual(persisted.data.current.destinations, [
    { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
  ]);
});

test("an administrator publishes a model provider with a matching static template for Agent creators to browse", async (t) => {
  const { fixture, namespace: team } = await createProxyModelFixture(t, "Research", {
    computeDriver: createReadyComputeDriver("provider-picker"),
  });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/model-providers");
  await page.getByRole("button", { name: "Add model provider" }).click();
  assert.equal(await page.locator("#namespace-selector").count(), 0);
  const editor = dialog(page, "Add model provider");
  await editor.getByLabel("Provider name").fill("Team gateway");
  await editor.getByLabel("Inference base URL").fill("https://10.42.0.12:8443/team/ai/");
  assert.ok(await editor.getByRole("radio", { name: "All discovered models" }).isChecked());
  const discoveryPreview = editor.getByText("GET https://10.42.0.12:8443/team/ai/models");
  await discoveryPreview.waitFor();
  for (const mode of ["static", "gcp-workload-identity"]) {
    await editor.getByRole("button", { name: "Create connection template" }).click();
    const template = dialog(page, "Create connection template");
    const method = template.getByLabel("Authentication method");
    assert.equal(await method.locator("option:checked").textContent(), "Static Template");
    if (mode !== "static") {
      await method.selectOption({ label: "Google workload identity" });
      await template.getByRole("checkbox", { name: "PUT", exact: true }).check();
    }
    const creatingTemplate = responseTo(page, "POST", fixture.origin + "/connection-templates");
    await template.getByRole("button", { name: "Create template" }).click();
    const created = await creatingTemplate;
    assert.equal(created.status(), 201, await created.text());
    const approved = (await created.json()).data;
    assert.equal(approved.namespaceId, undefined);
    assert.equal(approved.current.mode, mode);
    assert.deepEqual(approved.current.destinations, [
      {
        methods: mode === "static" ? ["POST"] : ["POST", "PUT"],
        host: "10.42.0.12",
        port: 8443,
        path: "/team/ai/responses",
      },
    ]);
    await template.waitFor({ state: "hidden" });
  }

  // Chat Completions on the same host needs a different request authorization.
  const format = editor.getByLabel("API format", { exact: true });
  const selected = editor.getByRole("checkbox", { name: "Team gateway · API key" });
  await format.selectOption("openai-completions");
  assert.equal(await selected.count(), 0);
  await editor.getByText("POST https://10.42.0.12:8443/team/ai/chat/completions").waitFor();
  await format.selectOption("openai-responses");
  assert.ok(await selected.isChecked());

  // Discovery is an optional control-plane request, never an extra template destination.
  await editor.getByRole("radio", { name: "Specific models" }).check();
  const filter = editor.getByRole("checkbox", { name: /Show only models/ });
  await filter.uncheck();
  assert.equal(await discoveryPreview.isVisible(), false);
  await filter.check();
  await editor.getByLabel("Model ID", { exact: true }).fill("qwen3-8b");
  await editor.getByRole("button", { name: "Add model" }).click();
  await editor.getByLabel("Model ID", { exact: true }).last().fill("qwen3-32b");
  await editor.getByLabel("Default model", { exact: true }).selectOption("qwen3-32b");
  const creatingProvider = responseTo(page, "POST", fixture.origin + "/model-providers");
  await editor.getByRole("button", { name: "Save provider" }).click();
  const provider = await creatingProvider;
  assert.equal(provider.status(), 201, await provider.text());
  await page.getByRole("button", { name: "Edit Team gateway" }).click();
  const edit = dialog(page, "Edit model provider");
  assert.ok(await edit.getByRole("radio", { name: "Specific models" }).isChecked());
  assert.ok(await edit.getByRole("checkbox", { name: /Show only models/ }).isChecked());
  assert.equal(await edit.getByLabel("Default model", { exact: true }).inputValue(), "qwen3-32b");
  for (const name of ["Team gateway · API key", "Team gateway · Google workload identity"]) {
    const choice = edit.getByRole("checkbox", { name });
    assert.ok(await choice.isChecked());
    await choice.uncheck();
  }
  await edit.getByRole("button", { name: "Save provider" }).click();
  await edit.getByText("Choose at least one matching connection template.").waitFor();

  // Both Templates inherit the provider name. An admin must be able to tell them apart.
  await page.goto(fixture.origin + credentialsUrl(team));
  await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
  const source = dialog(page, "Create Credential Source");
  const method = source.getByLabel("Preset or Connection Template");
  await method.selectOption({ label: "Team gateway · Google workload identity" });
  await source.getByLabel("Google service account email").waitFor();
  await method.selectOption({ label: "Team gateway · API key" });
  await source.getByLabel("Credential value", { exact: true }).waitFor();

  // The same member can create Agents in only one of two readable Namespaces.
  const other = await fixture.createNamespace("Operations", { ready: true });
  const member = await fixture.createNamespaceMember("provider-reader", team.id, MEMBER_WRITE);
  grantRole(fixture.policy, member.principal.id, {
    id: "operations-reader",
    namespaceId: other.id,
    permissions: { namespace: ["read"], agent: ["read"] },
  });
  const { page: reader } = await newPage(t, fixture, { browser });
  await login(reader, fixture, `/console/agents?namespace=${team.id}`, member.credentials);
  const requests = apiRequests(reader, fixture.origin);
  const link = reader
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Model providers" });
  await link.click();
  const row = reader.getByRole("row", { name: /Team gateway/ });
  await row.waitFor();
  assert.equal(await link.getAttribute("aria-current"), "page");
  assert.match(await row.innerText(), /qwen3-8b/);
  assert.match(await row.innerText(), /qwen3-32b \(default\)/);
  assert.equal(
    await reader.getByRole("button", { name: /Add model provider|Edit Team gateway/ }).count(),
    0,
  );
  assert.ok(pathRequests(requests, "GET", `/namespaces/${team.id}/model-providers`).length);
  assert.equal(pathRequests(requests, "GET", "/model-providers").length, 0);
  assert.equal(pathRequests(requests, "GET", "/connection-templates").length, 0);

  // A denied switch must clear the previous Namespace's rows, even though providers are shared.
  await reader.locator("#namespace-selector").selectOption(other.id);
  await reader
    .getByText(
      "You need permission to create Agents in this Namespace to view its model providers.",
    )
    .waitFor();
  assert.equal(await row.count(), 0);
});

test("an administrator configures manual OAuth destination HTTP methods, Plugin-only templates, and sees the GitHub hint", async (t) => {
  const fixture = await clientConsoleFixture(t);
  const namespace = await fixture.createNamespace("Manual OAuth UI methods", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(
    page,
    fixture,
    `/console/credentials/connection-templates?namespace=${encodeURIComponent(namespace.id)}`,
  );

  // Create a manual OAuth template with explicit GET and POST methods, and verify the GitHub hint is non-blocking.
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = dialog(page, "Create connection template");
  await editor.getByLabel("Template name").fill("Reports OAuth");
  await editor.getByLabel("Issuer URL", { exact: true }).fill("https://identity.example.test");
  await editor.getByLabel("Authorization URL").fill("https://identity.example.test/authorize");
  await editor.getByLabel("Token URL").fill("https://identity.example.test/token");

  const githubHint = editor.getByText(
    "For GitHub repository workflows, prefer GitHub App Repository Access for short-lived, repo-scoped tokens.",
    { exact: true },
  );
  assert.equal(await githubHint.isVisible(), false);
  const hostInput = editor.getByRole("textbox", { name: "Host", exact: true });
  await hostInput.fill("API.GITHUB.COM");
  await githubHint.waitFor({ state: "visible" });
  await hostInput.fill("reports.example.org");
  await githubHint.waitFor({ state: "hidden" });

  await editor.getByRole("textbox", { name: "Path", exact: true }).fill("/v1/**");
  const methodsGroup = editor.getByRole("group", { name: "HTTP methods" });
  await methodsGroup.getByRole("checkbox", { name: "GET", exact: true }).check();
  await methodsGroup.getByRole("checkbox", { name: "POST", exact: true }).check();

  const createdPost = responseTo(page, "POST", `${fixture.origin}/connection-templates`);
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const createdRes = await createdPost;
  assert.equal(createdRes.status(), 201, await createdRes.text());
  const createdTemplate = (await createdRes.json()).data;
  assert.equal(createdTemplate.current.version, 1);
  assert.deepEqual(createdTemplate.current.destinations, [
    { host: "reports.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
  ]);

  const row = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Reports OAuth", exact: true }),
  });
  await row.getByText("Methods: GET, POST", { exact: true }).waitFor();

  // Edit the template: existing methods are pre-checked; changing them bumps to version 2.
  await row.getByRole("button", { name: "Edit Reports OAuth" }).click();
  const edit = dialog(page, "Edit connection template");
  await edit
    .getByRole("group", { name: "OAuth provider" })
    .locator("summary")
    .filter({ hasText: /^API destinations \(1\)$/ })
    .click();
  const editMethods = edit.getByRole("group", { name: "HTTP methods" });
  assert.equal(
    await editMethods.getByRole("checkbox", { name: "GET", exact: true }).isChecked(),
    true,
  );
  assert.equal(
    await editMethods.getByRole("checkbox", { name: "POST", exact: true }).isChecked(),
    true,
  );
  assert.equal(
    await editMethods.getByRole("checkbox", { name: "DELETE", exact: true }).isChecked(),
    false,
  );
  await editMethods.getByRole("checkbox", { name: "POST", exact: true }).uncheck();
  await editMethods.getByRole("checkbox", { name: "DELETE", exact: true }).check();

  const updatedPatch = responseTo(
    page,
    "PATCH",
    `${fixture.origin}/connection-templates/${createdTemplate.id}`,
  );
  await edit.getByRole("button", { name: "Save new version", exact: true }).click();
  const updatedRes = await updatedPatch;
  assert.equal(updatedRes.status(), 200, await updatedRes.text());
  const updatedTemplate = (await updatedRes.json()).data;
  assert.equal(updatedTemplate.current.version, 2);
  assert.deepEqual(updatedTemplate.current.destinations, [
    { host: "reports.example.org", port: 443, path: "/v1/**", methods: ["GET", "DELETE"] },
  ]);
  await row.getByText("Methods: GET, DELETE", { exact: true }).waitFor();

  // Creating a manual OAuth template with no methods checked omits methods (Plugin-only),
  // and targeting github.com shows the inline hint without blocking save.
  await page.getByRole("button", { name: "Create connection template" }).click();
  const pluginOnlyEditor = dialog(page, "Create connection template");
  await pluginOnlyEditor.getByLabel("Template name").fill("Plugin-only OAuth");
  await pluginOnlyEditor
    .getByLabel("Issuer URL", { exact: true })
    .fill("https://identity.example.test");
  await pluginOnlyEditor
    .getByLabel("Authorization URL")
    .fill("https://identity.example.test/authorize");
  await pluginOnlyEditor.getByLabel("Token URL").fill("https://identity.example.test/token");
  await pluginOnlyEditor.getByRole("textbox", { name: "Host", exact: true }).fill("github.com");
  await pluginOnlyEditor
    .getByText(
      "For GitHub repository workflows, prefer GitHub App Repository Access for short-lived, repo-scoped tokens.",
      { exact: true },
    )
    .waitFor({ state: "visible" });
  const pluginOnlyPost = responseTo(page, "POST", `${fixture.origin}/connection-templates`);
  await pluginOnlyEditor.getByRole("button", { name: "Create template", exact: true }).click();
  const pluginOnlyRes = await pluginOnlyPost;
  assert.equal(pluginOnlyRes.status(), 201, await pluginOnlyRes.text());
  const pluginOnlyTemplate = (await pluginOnlyRes.json()).data;
  assert.deepEqual(pluginOnlyTemplate.current.destinations, [
    { host: "github.com", port: 443, path: "/**" },
  ]);
  const pluginOnlyRow = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Plugin-only OAuth", exact: true }),
  });
  await pluginOnlyRow.getByText("Plugin-only", { exact: true }).waitFor();
});

test("a manual OAuth template with methods on only some destinations reads as not direct", async (t) => {
  const fixture = await clientConsoleFixture(t);
  const namespace = await fixture.createNamespace("Manual OAuth partial methods", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(
    page,
    fixture,
    `/console/credentials/connection-templates?namespace=${encodeURIComponent(namespace.id)}`,
  );
  await page.getByRole("button", { name: "Create connection template" }).click();
  const form = dialog(page, "Create connection template");
  await form.getByRole("button", { name: "Import JSON" }).click();
  const draft = {
    displayName: "Partial API",
    mode: "oauth",
    oauthMetadata: {
      grantType: "authorization_code",
      setup: "manual",
      authorizationParameters: { custom_hint: "report " },
      issuer: "https://identity.example.test",
      authorizationUrl: "https://identity.example.test/authorize",
      tokenUrl: "https://identity.example.test/token",
      scopes: [],
    },
    destinations: [
      { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] },
      { host: "files.example.org", port: 443, path: "/**" },
    ],
  };
  const json = form.getByLabel("Template JSON");
  // A portable draft must not choose its own availability.
  await json.fill(JSON.stringify({ ...draft, namespaceId: namespace.id }));
  await form.getByRole("button", { name: "Use JSON" }).click();
  await form.getByText(/Remove credentials, namespaceId/).waitFor();
  await json.fill(JSON.stringify(draft));
  await form.getByRole("button", { name: "Use JSON" }).click();
  assert.equal(await form.getByLabel("Template availability").inputValue(), namespace.id);
  await form.getByRole("button", { name: "Create template", exact: true }).click();
  const row = page.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "Partial API", exact: true }),
  });
  await row.getByText("Not direct (1/2 destinations have methods)", { exact: true }).waitFor();
  assert.equal(await row.getByText(/^Methods:/).count(), 0);

  await row.getByRole("button", { name: "Edit Partial API" }).click();
  const edit = dialog(page, "Edit connection template");
  assert.equal(
    await edit.getByLabel("Authorization parameters (optional)").inputValue(),
    "custom_hint=report ",
  );
  await edit
    .getByText(
      /To attach a credential without a plugin, select at least one method on every destination\.$/,
    )
    .waitFor({ state: "attached" });
});

test("an administrator registers independent OAuth clients with exact availability", async (t) => {
  const fixture = await clientConsoleFixture(t, { publicOrigin: true });
  const namespace = await fixture.createNamespace("OAuth client owners", { ready: true });
  const other = await fixture.createNamespace("Other client owners", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, credentialsUrl(namespace));
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  await sections.getByRole("link", { name: "Credential clients", exact: true }).click();
  await page.getByRole("button", { name: "Register client" }).click();
  const form = dialog(page, "Register credential client");
  // Without a repository registry the administrator can still register OAuth clients.
  await form.getByLabel("Client type").selectOption("github-app");
  await form.getByText(/GitHub App registration requires GitHub repository access/).waitFor();
  assert.equal(await form.getByRole("button", { name: "Register client" }).isDisabled(), true);
  assert.equal(await form.getByLabel("Private key file").count(), 0);
  await form.getByLabel("Client type").selectOption("oauth2");
  assert.equal(await form.getByLabel("Connection template").count(), 0);
  assert.equal(await form.getByLabel("Callback URL").count(), 0);
  await form.getByLabel("Availability").selectOption(namespace.id);
  await form.getByLabel("Client name").fill("Engineering directory");
  await form.getByLabel("Issuer URL").fill("https://identity.example.test");
  const urls = ["https://tokens.example.test/directory", "https://tokens.example.test/reports"];
  await form.getByLabel("Allowed token URLs").fill(urls.join("\n"));
  await form.getByLabel("Client ID", { exact: true }).fill("engineering-directory");
  const privateValue = "browser-write-only-client-material";
  await form.getByLabel("Client secret", { exact: true }).fill(privateValue);
  const registered = responseTo(page, "POST", fixture.origin + "/credential-clients");
  await form.getByRole("button", { name: "Register client" }).click();
  const response = await registered;
  assert.equal(response.status(), 201, await response.text());
  const client = (await response.json()).data;
  assert.equal(client.kind, "oauth2");
  assert.deepEqual(client.allowedTokenUrls, urls);
  assert.equal(client.namespaceId, namespace.id);
  assert.equal(Object.hasOwn(client, "clientSecret"), false);
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: "Engineering directory", exact: true }) });
  await row.getByRole("cell", { name: "OAuth 2.0", exact: true }).waitFor();
  await row.getByRole("cell", { name: "Namespace · OAuth client owners", exact: true }).waitFor();
  await row.getByText("Allowed token URLs (2)").click();
  for (const url of urls) {
    await row.getByText(url, { exact: true }).waitFor();
  }
  assert.equal((await page.locator("body").innerText()).includes(privateValue), false);

  // A Client retained without allowed token URLs needs replacement. Rotation cannot enable it.
  await page.route(
    fixture.origin + "/credential-clients",
    async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      payload.data = [{ ...client, allowedTokenUrls: [] }];
      await route.fulfill({ response, json: payload });
    },
    { times: 1 },
  );
  await page.reload();
  await row.getByText(/This client has no allowed token URLs/).waitFor();
  assert.equal(await row.getByRole("button", { name: /Rotate/ }).count(), 0);

  // Client availability is independent of Template storage and follows the selected Namespace.
  const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
  await selector.selectOption(other.id);
  await page
    .getByText("No credential clients are available for this selection.", { exact: true })
    .waitFor();
  assert.equal(await row.count(), 0);
  restrict(fixture.policy, "administer", "installation");
  await page.goto(
    fixture.origin + "/console/credentials/credential-clients?namespace=" + namespace.id,
  );
  await page.getByRole("heading", { name: "Installation administrator access required" }).waitFor();
  assert.equal(
    await sections.getByRole("link", { name: "Credential clients", exact: true }).count(),
    0,
  );
  assert.equal(await page.getByRole("button", { name: "Register client" }).count(), 0);
});

test("a Template neither assigns nor fences an independent credential client", async (t) => {
  const fixture = await clientConsoleFixture(t);
  const namespace = await fixture.createNamespace("Customer support", { ready: true });
  const created = await fixture.request("POST", "/connection-templates", { body: googleExample });
  assert.equal(created.status, 201);
  const google = created.data;
  const registered = await fixture.request("POST", "/credential-clients", {
    body: {
      kind: "oauth2",
      displayName: "Google app",
      clientId: "google-app",
      issuer: google.current.oauthMetadata.issuer,
      allowedTokenUrls: [google.current.oauthMetadata.tokenUrl],
      tokenEndpointAuthMethod: "none",
    },
  });
  assert.equal(registered.status, 201);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  await login(page, fixture, credentialsUrl(namespace));
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  await sections.getByRole("link", { name: "Credential clients", exact: true }).click();
  await page
    .getByRole("button", { name: "Delete Google app (Installation-wide)", exact: true })
    .click();
  const deletion = dialog(page, "Delete credential client");
  assert.match(await deletion.innerText(), /Installation-wide/);
  const removed = responseTo(
    page,
    "DELETE",
    fixture.origin + "/credential-clients/" + registered.data.id,
  );
  await deletion.getByRole("button", { name: "Delete credential client", exact: true }).click();
  assert.equal((await removed).status(), 204);
  await page.getByText("Deleted Google app.", { exact: true }).waitFor();
  await sections.getByRole("link", { name: "Connection templates", exact: true }).click();
  await page.getByRole("button", { name: "Edit Google OAuth" }).waitFor();
  const current = await fixture.request("GET", "/connection-templates/" + google.id);
  assert.equal(current.data.current.version, google.current.version);
  assert.equal(Object.hasOwn(current.data.current, "oauthClientId"), false);
});

test("OpenShell GitHub registration offers only ready Namespace scopes", async (t) => {
  const fixture = await clientConsoleFixture(t, {}, { custody: "openshell" });
  const namespace = await fixture.createNamespace("engineering", { ready: true });
  await fixture.createNamespace("pending", { ready: false });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials/credential-clients?namespace=" + namespace.id);
  await page.getByRole("button", { name: "Register client" }).click();
  const form = dialog(page, "Register credential client");
  await form.getByLabel("Client type").selectOption("github-app");
  await form.getByLabel("Private key file").waitFor();
  assert.deepEqual(await form.getByLabel("Availability").locator("option").allTextContents(), [
    "Namespace · engineering",
  ]);
});

test("an administrator registers a GitHub App, rotates its key and sees a pending Source", async (t) => {
  // Exercise the real TokenService verifier against the existing signed TLS issuer fixture.
  const clock = createControlledClock();
  const tls = await createTlsMaterial(t);
  const github = createGitHubProtocol({ clock });
  let current = github;
  const apiOrigin = await listen(
    t,
    createServer(tls, (request, response) => current.handleRequest(request, response)),
  );
  const fixture = await clientConsoleFixture(
    t,
    {},
    { custody: "occ", issuer: { apiOrigin, ca: tls.cert, clock } },
  );
  const namespace = await fixture.createNamespace("Git client owners", { ready: true });
  const other = await fixture.createNamespace("Other Git clients", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, credentialsUrl(namespace));
  await page
    .getByRole("navigation", { name: "Credential sections" })
    .getByRole("link", { name: "Credential clients", exact: true })
    .click();
  await page.getByRole("button", { name: "Register client" }).click();
  const form = dialog(page, "Register credential client");
  await form.getByLabel("Client type").selectOption("github-app");
  const availability = form.getByLabel("Availability");
  assert.equal(await availability.inputValue(), namespace.id);
  assert.equal(await availability.getByRole("option", { name: "Installation-wide" }).count(), 1);
  await form.getByLabel("Client name").fill("Repository App");
  const endpoint = `${apiOrigin}/app/installations/${fixtureInstallationId}/access_tokens`;
  const appId = form.getByLabel("GitHub App ID");
  const tokenUrl = form.getByLabel("Installation token URL");
  assert.equal(await appId.inputValue(), fixtureAppId);
  assert.equal(await tokenUrl.inputValue(), endpoint);
  assert.equal(await appId.isEditable(), false);
  assert.equal(await tokenUrl.isEditable(), false);
  github.setAppIdentityId(Number(fixtureAppId) + 1);
  const privateKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  await form.getByLabel("Private key file").setInputFiles({
    name: "app.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(privateKey),
  });
  // A real signing-key verification refusal leaves the form retryable without a catalog refresh.
  const refused = responseTo(page, "POST", fixture.origin + "/credential-clients");
  const submit = form.getByRole("button", { name: "Register client" });
  await submit.click();
  assert.equal((await refused).status(), 404);
  await form
    .getByText(
      "GitHub App verification failed. Check that the key belongs to the configured App and that OCC can reach GitHub.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await submit.isEnabled(), true);
  assert.equal(await form.getByRole("button", { name: /Refresh/i }).count(), 0);
  github.setAppIdentityId(Number(fixtureAppId));
  await form.getByLabel("Private key file").setInputFiles({
    name: "app.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(privateKey),
  });
  const registration = responseTo(page, "POST", fixture.origin + "/credential-clients");
  await form.getByRole("button", { name: "Register client" }).click();
  const response = await registration;
  assert.equal(response.status(), 201, await response.text());
  const client = (await response.json()).data;
  assert.deepEqual(
    { kind: client.kind, appId: client.appId, namespaceId: client.namespaceId },
    { kind: "github-app", appId: fixtureAppId, namespaceId: namespace.id },
  );
  assert.equal(Object.hasOwn(client, "privateKey"), false);
  assert.deepEqual(client.allowedTokenUrls, [endpoint]);
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: "Repository App", exact: true }) });
  await row.getByRole("cell", { name: "GitHub App", exact: true }).waitFor();
  const scope = row.getByRole("cell", { name: "Namespace · Git client owners", exact: true });
  await scope.waitFor();
  const namespaceSelector = page.getByRole("combobox", { name: "Namespace", exact: true });
  await namespaceSelector.selectOption(other.id);
  await page
    .getByText("No credential clients are available for this selection.", { exact: true })
    .waitFor();
  assert.equal(await row.count(), 0);
  await namespaceSelector.selectOption(namespace.id);
  await scope.waitFor();
  await row.getByRole("button", { name: "Rotate Repository App" }).click();
  const rotation = dialog(page, "Rotate GitHub App key");
  // The issuer now recognizes a second real key for the same App; rotation must verify it.
  current = createGitHubProtocol({ clock, keyPair: sharedRsaKeyPair("github-app-rotation") });
  const replacement = current.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  assert.notEqual(replacement, privateKey);
  await rotation.getByLabel("New private key file").setInputFiles({
    name: "rotated.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(replacement),
  });
  const replaced = responseTo(
    page,
    "POST",
    fixture.origin + "/credential-clients/" + client.id + "/rotate",
  );
  await rotation.getByRole("button", { name: "Rotate", exact: true }).click();
  const rotated = await replaced;
  assert.equal(rotated.status(), 200);
  assert.equal((await rotated.json()).data.namespaceId, namespace.id);
  await page.getByText("Rotated Repository App.", { exact: true }).waitFor();
  assert.equal((await page.locator("body").innerText()).includes("BEGIN PRIVATE KEY"), false);

  // Simulate the interval between saving the Provider identity and receiving the first token.
  const controller = fixture.controller;
  assert.ok(controller instanceof OpenClawController);
  const id = `cs_${randomUUID()}`;
  await controller.transact(({ credentialSources }) =>
    credentialSources.createCredentialSource({
      id,
      namespaceId: namespace.id,
      name: "Repository access",
      type: "github-app-installation",
      state: "registering",
      tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
      createdAt: new Date().toISOString(),
      credentialClientId: client.id,
      scope: {
        appId: fixtureAppId,
        installationId: fixtureInstallationId,
        repositories: [{ repository: "example/widgets", repositoryId: "42" }],
        permissions: { metadata: "read", contents: "read" },
      },
    }),
  );
  const pending = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/credential-sources/${id}`,
  );
  assert.equal(pending.status, 200);
  assert.equal(pending.data.state, "registering");
  await page.goto(fixture.origin + credentialsUrl(namespace));
  const source = page.getByRole("row").filter({ hasText: id });
  await source.getByText("GitHub App installation", { exact: true }).waitFor();
  await source.getByText("Registering", { exact: true }).waitFor();
});

for (const outcome of [
  "is lost",
  "omits the version",
  "changes the token URL",
  "changes the callback policy",
]) {
  test(`the administrator can recover a template save if its response ${outcome}`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Registration recovery");
    const { page } = await newPage(t, fixture, { browser });
    await login(page, fixture, credentialsUrl(namespace));
    await page
      .getByRole("navigation", { name: "Credential sections" })
      .getByRole("link", { name: "Connection templates", exact: true })
      .click();
    await page.getByRole("button", { name: "Create connection template" }).click();
    const editor = dialog(page, "Create connection template");
    await fillDirectoryTemplate(editor);
    await page.route(fixture.origin + "/connection-templates", async (route) => {
      if (route.request().method() !== "POST") {
        return route.continue();
      }
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      if (outcome === "is lost") {
        return route.abort("failed");
      }
      const payload: {
        data: {
          current: {
            version?: number;
            mode: "oauth";
            oauthMetadata: { tokenUrl: string; useSharedCallback: boolean };
          };
        };
      } = await response.json();
      if (outcome === "omits the version") {
        delete payload.data.current.version;
      } else if (outcome === "changes the callback policy") {
        payload.data.current.oauthMetadata.useSharedCallback = true;
      } else {
        payload.data.current.oauthMetadata.tokenUrl = "https://identity.example.test/other-token";
      }
      await route.fulfill({ response, json: payload });
    });
    await editor.getByRole("button", { name: "Create template", exact: true }).click();
    await editor.getByText(/The template may have been saved/).waitFor();
    const reloaded = responseTo(page, "GET", fixture.origin + "/connection-templates");
    await editor.getByRole("button", { name: "Close" }).click();
    const committed = (await (await reloaded).json()).data.filter(
      (template: { namespaceId?: string }) => template.namespaceId === namespace.id,
    );
    assert.equal(committed.length, 1);
    await page.getByRole("button", { name: "Register client using Directory OAuth" }).waitFor();
  });
}
