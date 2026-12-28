import { managedRelease } from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import {
  enterManualModel,
  openAdvancedSettings,
  submitCreateAgent,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Locator, Page, Request, Response, Route } from "playwright";
import { responseTo } from "./console-action-helpers.ts";
import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import type { PluginFieldCatalog } from "../../apps/controller/src/console/agents/plugin-fields.mjs";
import { OpenClawController, type PlatformStateStore } from "../../packages/occ/src/index.ts";
import type { PluginApprovers, PluginCatalogEntry } from "../../packages/contracts/src/index.ts";

import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import {
  type LookupBody,
  directoryMeta,
  directoryResponse,
  lookupBody,
} from "../helpers/console-channel-directory.ts";
import { discoverMcpAuthorization } from "../../apps/controller/src/connections/mcp-discovery.ts";
import { oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";
import { createConsoleAppFixture, fileConsoleApp } from "../helpers/console-app.mjs";
import { importedPluginPackage, pluginArchive } from "../helpers/imported-plugin-package.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import {
  accessibleDescription,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  fileBrowser,
  finishPluginConsent,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nextFrames,
  pathRequests,
  publishPluginRelease,
  settlePageRequests,
  settledView,
  statusTone,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { callerDenied } from "../helpers/refusal-text.mjs";
import { refusedNamed, SLACK_LOOKUP_DENIED } from "../helpers/refusal-access.ts";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { within } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

function entity(value: unknown): Record<string, unknown> & { id: string } {
  const result = record(value);
  return { ...result, id: text(result.id) };
}

function agentEntity(value: unknown) {
  const result = entity(value);
  return { ...result, configurationId: text(result.configurationId) };
}

function responseData(value: unknown) {
  return record(record(value).data);
}

function controller(fixture: Fixture): OpenClawController {
  const value: unknown = fixture.controller;
  assert.ok(value instanceof OpenClawController);
  return value;
}

function lastBody(requests: ReturnType<typeof pathRequests>) {
  const request = requests.at(-1);
  assert.ok(request, "Expected an API request");
  return record(request.body);
}

declare global {
  var waitForPluginDetails: () => Promise<void>;
  var showPluginPage2: (selections?: string) => void;
  var liveWrites: (string | null)[];
  var liveRegions: (string | null)[];
  var setManagedMcpCatalog: (result: "error" | "missing" | "renamed" | "available") => void;
  var setManagedMcpBindingAvailability: (state: "ready" | "missing" | "stale") => void;
}

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();

async function googleWorkspaceFixture(
  t: TestContext,
  {
    gmailChallenge = false,
    issuer = "https://accounts.google.com",
    tokenUrl = "https://oauth2.googleapis.com/token",
  } = {},
) {
  // Control DNS and provider responses. The browser goes through OCC's
  // discovery, versioned template, client registration and consent routes.
  const resourceByServer = new Map<string, string>();
  const authorizationUrl = issuer + "/o/oauth2/v2/auth";
  const gmail = "https://gmailmcp.googleapis.com/mcp/v1";
  const drive = "https://drivemcp.googleapis.com/mcp/v1";
  const calendar = "https://calendarmcp.googleapis.com/mcp/v1";
  const scope = "https://www.googleapis.com/auth/";
  const scopes = new Map([
    [gmail, [scope + "gmail.messages.readonly", scope + "gmail.modify"]],
    [drive, [scope + "drive.readonly", scope + "drive"]],
    [calendar, [scope + "calendar.events.readonly", scope + "calendar.events"]],
  ]);
  const transport = {
    resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchMetadata(value: string | URL) {
      if (String(value) === tokenUrl) {
        return Response.json({
          access_token: crypto.randomUUID(),
          refresh_token: crypto.randomUUID(),
          token_type: "Bearer",
          expires_in: 3600,
          scope: scope + "gmail.messages.readonly " + scope + "drive.readonly",
        });
      }
      if (String(value) === issuer + "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer,
          authorization_endpoint: authorizationUrl,
          token_endpoint: tokenUrl,
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      for (const [resource, supported] of scopes) {
        if (String(value) === resource) {
          if (gmailChallenge && resource === gmail) {
            return new Response(null, {
              status: 401,
              headers: { "WWW-Authenticate": `Bearer scope="${scope}gmail.messages.readonly"` },
            });
          }
          return new Response(null, { status: 405 });
        }
        if (
          String(value) ===
          new URL(resource).origin + "/.well-known/oauth-protected-resource/mcp/v1"
        ) {
          return Response.json({
            resource: resourceByServer.get(resource) ?? resource,
            authorization_servers: [issuer + "/"],
            scopes_supported: supported,
          });
        }
      }
      return new Response(null, { status: 404 });
    },
  };
  let state: PlatformStateStore | undefined;
  const { fixture, namespace: resource } = await createReadyConsoleNamespace(
    t,
    "Workspace accounts",
    {
      publicOrigin: true,
      wrapState(store: PlatformStateStore) {
        state = store;
        return store;
      },
      oauthIssuer: oauthIssuerWithTransport(transport),
      discoverMcpAuthorization: (url: string, choice?: string) =>
        discoverMcpAuthorization(url, choice, undefined, transport),
    },
  );
  assert.ok(state);
  await installDeviceTokenService(
    fixture.controller,
    state,
    fixture.controller.selectedDriver("secret"),
  );
  return {
    fixture,
    namespace: entity(resource),
    issuer,
    authorizationUrl,
    gmail,
    drive,
    calendar,
    scope,
    scopes,
    resourceByServer,
  };
}

test("Credentials imports custom MCP servers and checks their issuer during discovery", async (t) => {
  const { fixture, namespace, issuer, scopes, resourceByServer } = await googleWorkspaceFixture(t, {
    issuer: "https://accounts.example.com",
    tokenUrl: "https://accounts.example.com/token",
  });
  const reports = "https://reports.example.com/mcp/v1";
  const files = "https://files.example.com/mcp/v1";
  scopes.set(reports, ["read"]);
  scopes.set(files, ["read", "upload"]);
  // The issuer protects the whole reports path, not only this exact MCP endpoint.
  const resource = "https://reports.example.com/mcp";
  resourceByServer.set(reports, resource);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials?namespace=" + namespace.id);
  await page.getByRole("link", { name: "Connection templates", exact: true }).click();
  await page.getByRole("button", { name: "Create connection template" }).click();
  const editor = page.getByRole("dialog", { name: "Create connection template" });
  async function load(issuer: string) {
    await editor.getByRole("button", { name: "Import JSON" }).click();
    await editor.getByLabel("Template JSON").fill(
      JSON.stringify({
        displayName: "Reports",
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "mcp_discovery",
          issuer,
          mcpServers: [
            { serverUrl: reports, scopes: ["read"] },
            { serverUrl: files, scopes: ["read", "upload"] },
          ],
        },
      }),
    );
    await editor.getByRole("button", { name: "Use JSON" }).click();
  }
  const save = async () => {
    const response = responseTo(page, "POST", fixture.origin + "/connection-templates");
    await editor.getByRole("button", { name: "Create template", exact: true }).click();
    return response;
  };
  // Imported URLs are suggestions for the administrator, not evidence of a common issuer.
  await load("https://other.example.com");
  assert.equal((await save()).status(), 400);
  await load(issuer);
  assert.ok(await editor.getByText(/same token with all granted scopes/).isVisible());
  assert.equal(await editor.getByRole("link", { name: "Configure OAuth scopes" }).count(), 0);
  for (const url of [reports, files]) {
    assert.ok(await editor.getByRole("checkbox", { name: url, exact: true }).isChecked());
  }
  await editor.getByRole("checkbox", { name: "upload", exact: true }).uncheck();
  const result = await save();
  assert.equal(result.status(), 201);
  const version = record(record(responseData(await result.json()).current).oauthMetadata);
  assert.deepEqual(version.mcpServers, [
    { serverUrl: reports, resource, scopes: ["read"], requestedScopes: [] },
    { serverUrl: files, resource: files, scopes: ["read"], requestedScopes: [] },
  ]);
  await page.getByText("Saved Reports, version 1.", { exact: true }).waitFor();
});

test("Google Workspace imports and edits independent scopes for each MCP server", async (t) => {
  const { fixture, namespace, issuer, gmail, drive, calendar, scope, scopes } =
    await googleWorkspaceFixture(t);
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, "/console/credentials?namespace=" + namespace.id);
  await page.getByRole("link", { name: "Connection templates", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Create connection template" });
  async function openImport() {
    await page.getByRole("button", { name: "Create connection template" }).click();
    await editor.getByRole("button", { name: "Import JSON" }).click();
  }
  await openImport();
  const file = join(
    import.meta.dirname,
    "../../apps/controller/plugins/oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json",
  );
  const example = record(JSON.parse(await readFile(file, "utf8")));
  const oauthMetadata = record(example.oauthMetadata);
  const servers = oauthMetadata.mcpServers;
  assert.ok(Array.isArray(servers));
  const json = editor.getByLabel("Template JSON");
  const use = editor.getByRole("button", { name: "Use JSON" });
  const replaceGmail = (change: Record<string, unknown>) => ({
    mcpServers: [{ ...record(servers[0]), ...change }, ...servers.slice(1)],
  });
  // Reject malformed templates before discovery rather than silently changing the grant.
  for (const change of [
    replaceGmail({ serverUrl: drive }),
    replaceGmail({ serverUrl: "http://other.example.com/mcp" }),
    replaceGmail({ scopes: [scope + "gmail.modify", scope + "gmail.modify"] }),
    { tokenUrl: "https://other.example.com/token" },
    { authorizationParameters: { client_secret: "private" } },
  ]) {
    await json.fill(JSON.stringify({ ...example, oauthMetadata: { ...oauthMetadata, ...change } }));
    await use.click();
    assert.ok(await json.isVisible(), JSON.stringify(change));
    assert.equal(await json.getAttribute("aria-invalid"), "true");
  }

  await editor.getByLabel("JSON file").setInputFiles(file);
  await use.click();
  const choice = (name: string) => editor.getByRole("checkbox", { name, exact: true });
  for (const [url, offered] of scopes) {
    assert.ok(await choice(url).isChecked());
    for (const name of offered) {
      assert.ok(await choice(name).isChecked());
    }
  }
  // Removing the first server changes the primary resource. The remaining servers
  // can each keep either scope without the editor restoring its paired scope.
  await choice(gmail).uncheck();
  await choice(scope + "drive").uncheck();
  await choice(scope + "calendar.events.readonly").uncheck();
  const saved = responseTo(page, "POST", fixture.origin + "/connection-templates");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const template = entity(responseData(await (await saved).json()));
  const persisted = responseData(
    await fixture.request("GET", "/connection-templates/" + template.id),
  );
  const version = record(record(persisted.current).oauthMetadata);
  assert.equal(version.issuer, issuer);
  assert.deepEqual(version.authorizationParameters, oauthMetadata.authorizationParameters);
  assert.equal(record(version.mcp).serverUrl, drive);
  const events = { serverUrl: calendar, scopes: [scope + "calendar.events"] };
  const selected = [{ serverUrl: drive, scopes: [scope + "drive.readonly"] }, events];
  assert.deepEqual(
    version.mcpServers,
    selected.map((server) => ({ ...server, resource: server.serverUrl, requestedScopes: [] })),
  );

  // Simulate both servers advertising scopes outside the bundled example.
  const custom = scope + "drive.file";
  const extra = scope + "calendar.readonly";
  scopes.get(drive)!.push(custom);
  scopes.get(calendar)!.push(extra);
  await openImport();
  const planning = [{ serverUrl: drive, scopes: [custom, scope + "drive"] }, events];
  const authorizationParameters = {
    ...record(oauthMetadata.authorizationParameters),
    hd: "example.com",
  };
  await json.fill(
    JSON.stringify({
      ...example,
      displayName: "Planning",
      oauthMetadata: { ...oauthMetadata, mcpServers: planning, authorizationParameters },
    }),
  );
  await use.click();
  assert.equal(await json.isVisible(), false);
  assert.equal(await editor.getByLabel("Template name").inputValue(), "Planning");
  assert.equal(await choice(gmail).isChecked(), false);
  assert.ok(await choice(custom).isChecked());
  assert.equal(await choice(scope + "drive.readonly").isChecked(), false);
  const create = responseTo(page, "POST", fixture.origin + "/connection-templates");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const { id } = entity(responseData(await (await create).json()));

  // A saved custom selection remains editable without resetting other servers.
  await page.getByRole("button", { name: "Edit Planning", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit connection template" });
  assert.ok(await edit.getByRole("checkbox", { name: custom, exact: true }).isChecked());
  const row = edit.getByRole("group", { name: calendar, exact: true });
  const more = row.locator("summary").filter({ hasText: "Additional scopes" });
  const additional = row.getByRole("textbox", { name: "Additional scopes", exact: true });
  await more.click();
  // Text cannot silently grant an unchecked permission when the field collapses.
  await additional.fill(scope + "calendar.events.readonly");
  await more.click();
  await row.getByText(/Use the checkbox above/).waitFor();
  // The list includes pending additions, not omitted servers or cleared checkboxes.
  await additional.fill(extra);
  const preview = edit.getByLabel("Selected scopes", { exact: true });
  assert.equal(
    await preview.inputValue(),
    [custom, scope + "drive", scope + "calendar.events", extra].join("\n"),
  );
  await more.click();
  await row.getByRole("checkbox", { name: extra, exact: true, checked: true }).waitFor();
  const update = responseTo(page, "PATCH", fixture.origin + "/connection-templates/" + id);
  await edit.getByRole("button", { name: "Save new version" }).click();
  const changed = record(record(responseData(await (await update).json()).current).oauthMetadata);
  assert.deepEqual(changed.mcpServers, [
    { serverUrl: drive, resource: drive, scopes: [custom, scope + "drive"], requestedScopes: [] },
    {
      serverUrl: calendar,
      resource: calendar,
      scopes: [scope + "calendar.events", extra],
      requestedScopes: [],
    },
  ]);

  // Removing a server leaves an ordinary single-server template. Expanding
  // it again must preserve the remaining server's custom scopes.
  const editPlanning = page.getByRole("button", { name: "Edit Planning", exact: true });
  await editPlanning.click();
  await edit.getByRole("checkbox", { name: calendar, exact: true }).uncheck();
  const path = fixture.origin + "/connection-templates/" + id;
  const narrow = responseTo(page, "PATCH", path);
  await edit.getByRole("button", { name: "Save new version" }).click();
  assert.equal((await narrow).status(), 200);
  await page.getByRole("button", { name: "Add MCP servers to Planning" }).click();
  assert.ok(await edit.getByRole("checkbox", { name: custom, exact: true }).isChecked());
  await edit.getByRole("checkbox", { name: gmail, exact: true }).check();
  await edit.getByRole("checkbox", { name: scope + "gmail.modify", exact: true }).check();
  const expand = responseTo(page, "PATCH", path);
  await edit.getByRole("button", { name: "Save new version" }).click();
  const expanded = record(record(responseData(await (await expand).json()).current).oauthMetadata);
  // A custom sign-in parameter must survive narrowing to one server and expanding again.
  assert.deepEqual(expanded.authorizationParameters, authorizationParameters);
  // The save request discovers all selected servers. There is no interactive preview here.
  assert.deepEqual(pathRequests(requests, "POST", "/connection-templates/discover"), []);
  assert.deepEqual(expanded.mcpServers, [
    { serverUrl: drive, resource: drive, scopes: [custom, scope + "drive"], requestedScopes: [] },
    { serverUrl: gmail, resource: gmail, scopes: [scope + "gmail.modify"], requestedScopes: [] },
  ]);
});

test("expanding an unlimited MCP template requires an explicit scope per server", async (t) => {
  const { fixture, namespace, issuer, gmail, drive, scope } = await googleWorkspaceFixture(t);
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Unlimited mail",
      namespaceId: namespace.id,
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        serverUrl: gmail,
        issuer,
        scopes: [],
      },
    },
  });
  assert.equal(template.status, 201);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials?namespace=" + namespace.id);
  await page.getByRole("link", { name: "Connection templates", exact: true }).click();
  await page.getByRole("button", { name: "Add MCP servers to Unlimited mail" }).click();
  const editor = page.getByRole("dialog", { name: "Edit connection template" });
  const choice = (name: string) => editor.getByRole("checkbox", { name, exact: true });
  const save = editor.getByRole("button", { name: "Save new version" });
  await choice(drive).check();
  await choice(scope + "drive.readonly").check();
  await save.click();
  await editor.getByText("Select at least one scope for this server.").waitFor();
  await choice(scope + "gmail.messages.readonly").check();
  const path = "/connection-templates/" + entity(template.data).id;
  const update = responseTo(page, "PATCH", fixture.origin + path);
  await save.click();
  const current = record(record(responseData(await (await update).json()).current).oauthMetadata);
  assert.deepEqual(current.scopes, [scope + "gmail.messages.readonly", scope + "drive.readonly"]);
  assert.deepEqual(current.authorizationParameters, {});
});

test("a stale single-server edit cannot restore scopes another administrator removed", async (t) => {
  const { fixture, namespace, gmail, issuer, scope, scopes } = await googleWorkspaceFixture(t);
  const provider = {
    grantType: "authorization_code",
    setup: "mcp_discovery",
    issuer,
    serverUrl: gmail,
  };
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Mail",
      namespaceId: namespace.id,
      mode: "oauth",
      oauthMetadata: { ...provider, scopes: scopes.get(gmail) },
    },
  });
  assert.equal(template.status, 201);
  const path = "/connection-templates/" + entity(template.data).id;
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials?namespace=" + namespace.id);
  await page.getByRole("link", { name: "Connection templates", exact: true }).click();
  await page.getByRole("button", { name: "Edit Mail", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit connection template" });
  assert.equal(await editor.getByLabel("MCP server URL", { exact: true }).inputValue(), gmail);

  // The Console still has the original permission list when the second edit commits.
  const reduced = [scope + "gmail.messages.readonly"];
  const other = await fixture.request("PATCH", path, {
    body: { expectedVersion: 1, mode: "oauth", oauthMetadata: { ...provider, scopes: reduced } },
  });
  assert.equal(other.status, 200);
  await editor.getByLabel("Template name").fill("My mail");
  const update = responseTo(page, "PATCH", fixture.origin + path);
  await editor.getByRole("button", { name: "Save new version" }).click();
  assert.equal((await update).status(), 409);
  const persisted = responseData(await fixture.request("GET", path));
  assert.deepEqual(record(record(persisted.current).oauthMetadata).scopes, reduced);
});

async function registerWorkspaceClient(fixture: Fixture, namespaceId: string, issuer: string) {
  const client = await fixture.request("POST", "/credential-clients", {
    body: {
      kind: "oauth2",
      namespaceId,
      displayName: "Workspace client",
      issuer,
      allowedTokenUrls: ["https://oauth2.googleapis.com/token"],
      clientId: crypto.randomUUID(),
      tokenEndpointAuthMethod: "client_secret_post",
      clientSecret: crypto.randomUUID(),
    },
  });
  assert.equal(client.status, 201);
  return entity(client.data).id;
}

async function workspaceConsentFixture(t: TestContext, { overlapping = true } = {}) {
  const workspace = await googleWorkspaceFixture(t, { gmailChallenge: true });
  const { fixture, namespace, issuer, gmail, calendar, scopes, scope } = workspace;
  // Both controlled servers advertise this scope. Gmail still requires its own read scope.
  const shared = scope + "userinfo.email";
  if (overlapping) {
    scopes.get(gmail)!.push(shared);
    scopes.get(calendar)!.push(shared);
  }
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Mail and events",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        issuer,
        mcpServers: [gmail, calendar].map((serverUrl) => ({
          serverUrl,
          scopes: scopes.get(serverUrl),
        })),
      },
    },
  });
  assert.equal(template.status, 201);
  const clientId = await registerWorkspaceClient(fixture, namespace.id, issuer);
  return {
    ...workspace,
    templateId: entity(template.data).id,
    clientId,
    shared,
  };
}

async function openWorkspaceConsent(t: TestContext) {
  const workspace = await workspaceConsentFixture(t);
  const { fixture, namespace, templateId, clientId } = workspace;
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console/credentials?namespace=" + namespace.id);
  await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Credential Source" });
  await dialog.getByLabel("Preset or Connection Template").selectOption("template:" + templateId);
  await dialog.getByLabel("Credential Client", { exact: true }).selectOption(clientId);
  const start = dialog.getByRole("button", { name: "Continue to sign in" });
  await page
    .context()
    .route(workspace.authorizationUrl + "**", (route) => route.fulfill({ body: "Consent" }));
  const started = () =>
    responseTo(page, "POST", fixture.origin + "/namespaces/" + namespace.id + "/connections");
  return { ...workspace, dialog, start, started };
}

test("Credentials cannot authorize a new recipient added to a shared scope after opening the form", async (t) => {
  const { fixture, issuer, gmail, calendar, drive, scopes, shared, templateId, start, started } =
    await openWorkspaceConsent(t);
  // The checked scopes stay identical, but the new version would also include Drive.
  scopes.set(drive, [shared]);
  const changed = await fixture.request("PATCH", "/connection-templates/" + templateId, {
    body: {
      expectedVersion: 1,
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        issuer,
        mcpServers: [gmail, calendar, drive].map((serverUrl) => ({
          serverUrl,
          scopes: scopes.get(serverUrl),
        })),
      },
    },
  });
  assert.equal(changed.status, 200);
  const response = started();
  await start.click();
  assert.equal((await response).status(), 409);
});

test("Credentials can omit the first Google Workspace server and its required scope", async (t) => {
  const { gmail, calendar, scope, shared, dialog, start, started } = await openWorkspaceConsent(t);
  const sharedChoice = dialog.getByRole("checkbox", { name: shared, exact: true });
  assert.equal(await sharedChoice.count(), 1);
  const recipients = await accessibleDescription(sharedChoice);
  assert.ok(recipients.includes(gmail) && recipients.includes(calendar));
  // The shared scope keeps Gmail selected even after its two Gmail-only scopes are cleared.
  await dialog
    .getByRole("checkbox", { name: scope + "gmail.messages.readonly", exact: true })
    .uncheck();
  assert.ok(await start.isDisabled());
  await dialog.getByRole("checkbox", { name: scope + "gmail.modify", exact: true }).uncheck();
  assert.ok(await start.isDisabled());
  await sharedChoice.uncheck();
  assert.ok(await start.isEnabled());
  await dialog.getByRole("button", { name: "Select all", exact: true }).click();
  await dialog.getByRole("button", { name: "Unselect all" }).click();
  assert.ok(await start.isDisabled());
  await dialog
    .getByRole("checkbox", { name: scope + "calendar.events.readonly", exact: true })
    .check();
  const response = started();
  await start.click();
  const params = new URL(text(responseData(await (await response).json()).authorizationUrl))
    .searchParams;
  assert.deepEqual(params.getAll("resource"), [calendar]);
  assert.equal(params.get("scope"), scope + "calendar.events.readonly");
});

test("an imported MCP slot can use a secondary template server and requires a scope for it", async (t) => {
  const { fixture, namespace, gmail, calendar, scope, templateId, clientId } =
    await workspaceConsentFixture(t, { overlapping: false });
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-shared-template"),
  ]) {
    fixture.controller.registerDriver(driver);
    fixture.controller.selectDriver(driver.capability, driver.id);
  }
  // Calendar is second in the saved template. It is the only server in this plugin.
  const archiveBase64 = await importedPluginPackage(t, "calendar", {
    mcpUrl: calendar,
    skillName: null,
  });
  const path = `/namespaces/${namespace.id}/plugin-releases`;
  const preview = await fixture.request("POST", path + "/preview", { body: { archiveBase64 } });
  assert.equal(preview.status, 200);
  const { digest, archiveSha256 } = record(preview.data);
  const published = await fixture.request("POST", path, {
    body: { archiveBase64, digest, archiveSha256 },
  });
  assert.equal(published.status, 200);
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Calendar",
      {},
      {
        executionMode: "dedicated",
        harnessAuth: null,
      },
    ),
  );
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const plugins = page.getByRole("dialog", { name: "Configure plugins" });
  const title = "import-probe";
  await plugins.getByRole("button", { name: title, exact: true }).click();
  await plugins.getByRole("button", { name: "Add " + title, exact: true }).click();
  await plugins.getByRole("button", { name: "Connect account", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect an account", exact: true });
  assert.equal(await dialog.getByLabel("Connection template for probe").inputValue(), templateId);
  assert.equal(await dialog.getByLabel("OAuth client for probe").inputValue(), clientId);
  const connect = dialog.getByRole("button", { name: "Connect and attach", exact: true });
  // Even disjoint scopes put both servers on the same grant. Clearing a server's
  // last scope must take it out of the recipient list before sign-in.
  const recipients = dialog
    .getByRole("list", { name: "Selected MCP servers" })
    .getByRole("listitem");
  assert.deepEqual(await recipients.allTextContents(), [gmail, calendar]);
  assert.ok(await dialog.getByText(/same token with all/).isVisible());
  await dialog.getByRole("button", { name: "Unselect all" }).click();
  assert.deepEqual(await recipients.allTextContents(), []);
  // A Gmail-only grant would leave this Agent's Calendar slot unusable.
  await dialog
    .getByRole("checkbox", { name: scope + "gmail.messages.readonly", exact: true })
    .check();
  assert.ok(await connect.isDisabled());
  assert.deepEqual(await recipients.allTextContents(), [gmail]);
  await dialog
    .getByText("Select at least one scope for " + calendar + ".", { exact: true })
    .waitFor();
  await dialog.getByRole("checkbox", { name: scope + "calendar.events", exact: true }).check();
  assert.ok(await connect.isEnabled());
  assert.deepEqual(await recipients.allTextContents(), [gmail, calendar]);
});

test("Google Workspace signs in once and saves independent Gmail and Drive tools", async (t) => {
  const { fixture, namespace, issuer, authorizationUrl, gmail, drive, calendar, scope } =
    await googleWorkspaceFixture(t);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-google-package"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "Workspace Agent", nativeValues("package"), {
      executionMode: "dedicated",
      harnessAuth: null,
    }),
  );
  const clientId = await registerWorkspaceClient(fixture, namespace.id, issuer);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Google Workspace").click();
  await button("Add Google Workspace").click();
  const servers = dialog.getByRole("group", { name: "MCP servers", exact: true });
  const useGmail = servers.getByRole("checkbox", { name: "Use Gmail", exact: true });
  const useDrive = servers.getByRole("checkbox", { name: "Use Google Drive", exact: true });
  assert.equal(await useGmail.isChecked(), false);
  assert.equal(await useDrive.isChecked(), false);
  assert.equal(
    await servers.getByRole("checkbox", { name: "Use Google Calendar", exact: true }).isChecked(),
    false,
  );
  await useGmail.check();
  await dialog.getByText(gmail, { exact: true }).waitFor();
  assert.equal(await button("Configure Gmail").getAttribute("aria-pressed"), "true");
  await button("Create connection template").click();
  const editor = page.getByRole("dialog", { name: "Create connection template" });
  const link = editor.getByRole("link", { name: "Enable required Google APIs" });
  const apis = async () => {
    const url = new URL(text(await link.getAttribute("href")));
    assert.equal(url.origin + url.pathname, "https://console.cloud.google.com/flows/enableapi");
    return url.searchParams.get("apiid")?.split(",");
  };
  const mailAndDrive = [
    "gmail.googleapis.com",
    "gmailmcp.googleapis.com",
    "drive.googleapis.com",
    "drivemcp.googleapis.com",
  ];
  assert.deepEqual(await apis(), [
    ...mailAndDrive,
    "calendar-json.googleapis.com",
    "calendarmcp.googleapis.com",
  ]);
  await editor.getByRole("checkbox", { name: calendar, exact: true }).uncheck();
  assert.deepEqual(await apis(), mailAndDrive);
  // The project links are navigation only. Copy the exact selection for Google's manual entry.
  for (const [name, section] of [
    ["Configure OAuth scopes", "scopes"],
    ["Configure OAuth client", "clients"],
  ] as const) {
    assert.equal(
      await editor.getByRole("link", { name, exact: true }).getAttribute("href"),
      "https://console.cloud.google.com/auth/" + section,
    );
  }
  await page
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin: fixture.origin });
  const modify = editor.getByRole("checkbox", { name: scope + "gmail.modify", exact: true });
  await modify.uncheck();
  await editor.getByRole("button", { name: "Copy selected scopes" }).click();
  const copied = editor.getByRole("status").filter({ hasText: "Selected scopes copied." });
  await copied.waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    [scope + "gmail.messages.readonly", scope + "drive.readonly", scope + "drive"].join("\n"),
  );
  await modify.check();
  assert.ok(await copied.isHidden());
  const save = responseTo(page, "POST", fixture.origin + "/connection-templates");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  const template = entity(responseData(await (await save).json()));
  const connect = page.getByRole("dialog", { name: "Connect an account" });
  const picker = connect.getByRole("combobox", { name: /Connection template/ });
  assert.equal(await picker.inputValue(), template.id);
  assert.equal(
    await connect.getByRole("combobox", { name: /OAuth client/ }).inputValue(),
    clientId,
  );
  for (const name of ["gmail.modify", "drive"]) {
    await connect.getByRole("checkbox", { name: scope + name, exact: true }).uncheck();
  }

  // The issuer is controlled. The Console must send only the two selected
  // scopes and save one account through its actual callback before attachment.
  await page.context().route(authorizationUrl + "**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const callback = new URL(text(params.get("redirect_uri")));
    assert.equal(callback.origin, fixture.origin);
    callback.searchParams.set("state", text(params.get("state")));
    callback.searchParams.set("iss", issuer);
    callback.searchParams.set("code", crypto.randomUUID());
    return route.fulfill({
      contentType: "text/html",
      body: '<a href="' + callback.href + '">Approve</a>',
    });
  });
  const popup = page.context().waitForEvent("page");
  await connect.getByRole("button", { name: "Connect and attach" }).click();
  const provider = await popup;
  const approve = provider.getByRole("link", { name: "Approve" });
  await approve.waitFor();
  const params = new URL(provider.url()).searchParams;
  assert.deepEqual(params.getAll("resource"), [gmail, drive]);
  assert.equal(params.get("scope"), scope + "gmail.messages.readonly " + scope + "drive.readonly");
  const closed = provider.waitForEvent("close");
  await approve.click();
  await closed;
  const connected = dialog.getByText(/Account connected. Save plugin selections/);
  await connected.waitFor();
  const gmailAccount = dialog.getByLabel("Gmail account", { exact: true });
  const sourceId = await gmailAccount.inputValue();
  assert.ok(sourceId);
  // Opening the server again must not imply the previous account is still attached.
  await useGmail.uncheck();
  await useGmail.check();
  assert.equal(await gmailAccount.inputValue(), "");
  assert.equal(await connected.count(), 0);
  await gmailAccount.selectOption(sourceId);
  const pathToSource = "/namespaces/" + namespace.id + "/credential-sources/" + sourceId;
  assert.equal(
    responseData(await fixture.request("GET", pathToSource)).connectionTemplateId,
    template.id,
  );

  // Simulate the two remote inventories. The picker must address each slot
  // separately and preserve Gmail's selection when switching to Drive.
  const details = new URL(path + "/plugins/details", fixture.origin).href;
  async function chooseTool(slot: string, tool: string) {
    await page.route(
      details,
      (route) =>
        route.fulfill({
          json: {
            data: {
              id: googlePluginId,
              name: "Google Workspace",
              tools: [{ id: tool, name: tool }],
            },
          },
        }),
      { times: 1 },
    );
    const loaded = await discoveryResponse(page, details, () =>
      button("Load tools for Google Workspace").click(),
    );
    assert.deepEqual(loaded.request().postDataJSON(), {
      pluginId: googlePluginId,
      managedConnection: { slot, sourceId },
    });
    await dialog.getByRole("checkbox", { name: tool + " enabled override", exact: true }).check();
  }
  await chooseTool("gmail", "get_message");
  await useDrive.check();
  assert.ok(await useGmail.isChecked());
  assert.equal(await button("Configure Gmail").getAttribute("aria-pressed"), "false");
  assert.equal(await button("Configure Google Drive").getAttribute("aria-pressed"), "true");
  await dialog.getByLabel("Google Drive account", { exact: true }).selectOption(sourceId);
  await chooseTool("drive", "search_files");
  await button("Configure Gmail").click();
  assert.ok(await useDrive.isChecked());
  assert.equal(await gmailAccount.inputValue(), sourceId);
  assert.ok(
    await dialog.getByRole("checkbox", { name: "get_message enabled override" }).isChecked(),
  );
  async function saveWorkspace() {
    await button("Done").click();
    const saved = responseTo(page, "PATCH", fixture.origin + path);
    await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
    assert.equal((await saved).status(), 200);
    await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
    const plugins = record(responseData(await fixture.request("GET", path)).plugins);
    const workspace = record(plugins[googlePluginId]);
    assert.equal(workspace.releaseSha256, managedRelease(googlePluginId)?.digest);
    return record(workspace.driverPolicy).servers;
  }
  const gmailSelection = { sourceId, tools: { get_message: {} } };
  assert.deepEqual(await saveWorkspace(), {
    gmail: gmailSelection,
    drive: { sourceId, tools: { search_files: {} } },
  });

  // Reopen the saved selection. Turning off Drive must leave Gmail's shared
  // account and tool intact in the next saved draft.
  await page.reload();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await button("Google Workspace").click();
  assert.ok(await useGmail.isChecked());
  assert.ok(await useDrive.isChecked());
  await useDrive.uncheck();
  assert.ok(await useGmail.isChecked());
  assert.deepEqual(await saveWorkspace(), { gmail: gmailSelection });

  // Opening a secondary server from Plugins must offer the same shared example.
  await page.getByRole("link", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "Google Workspace", exact: true }).click();
  const detailsDialog = page.getByRole("dialog", { name: "Google Workspace", exact: true });
  await detailsDialog.getByRole("button", { name: "drive", exact: true }).click();
  await detailsDialog
    .getByRole("button", { name: "Create connection template", exact: true })
    .click();
  for (const name of [gmail, drive, calendar]) {
    assert.ok(await editor.getByRole("checkbox", { name, exact: true }).isChecked());
  }
});

test("A dedicated OpenClaw Agent can enable and disable Microsoft Graph without a connection", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Package installation");
  const namespace = entity(namespaceValue);
  const other = await fixture.createNamespace("Other team", { ready: true });
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-graph-package"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  const options = { executionMode: "dedicated", harnessAuth: null };
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "Package Agent", nativeValues("package"), options),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const id = "occ-plugin:microsoft-graph@1.0.1";
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  async function checkPolicySupport(pluginName: string) {
    const policies = dialog.getByRole("group", { name: "Plugin policies" });
    for (const label of ["tools enabled by default", "require approval for", "default reviewer"]) {
      const field = policies.getByRole("combobox", { name: `${pluginName} ${label}`, exact: true });
      assert.equal(await field.isDisabled(), true);
      assert.equal(await field.locator("option:checked").textContent(), "Not supported");
    }
    await dialog
      .getByRole("group", { name: "Driver policy" })
      .getByText(/driver-specific settings are not supported/i)
      .waitFor();
    await dialog.getByRole("heading", { name: "Tools", exact: true }).waitFor();
    await dialog.getByText(/per-tool policies are not supported/i).waitFor();
    assert.equal(await dialog.locator("details.plugin-tool-row").count(), 0);
  }
  await dialog.getByRole("button", { name: "Microsoft Graph", exact: true }).click();
  assert.equal(
    await dialog
      .getByRole("button", {
        name: "Microsoft Graph",
        description: "Bundled Not selected",
        exact: true,
      })
      .count(),
    1,
  );
  await dialog.getByRole("button", { name: "Add Microsoft Graph", exact: true }).click();
  await dialog
    .getByRole("button", { name: "Microsoft Graph", description: "Bundled Enabled", exact: true })
    .waitFor();
  assert.equal(await dialog.getByLabel("Microsoft account", { exact: true }).inputValue(), "");
  await dialog
    .getByRole("option", { name: "Install without an account" })
    .waitFor({ state: "attached" });
  await checkPolicySupport("Microsoft Graph");
  // The bundled HTTP skill offers its manual OAuth examples without MCP discovery.
  await dialog.getByRole("button", { name: "Connect account", exact: true }).click();
  const connect = page.getByRole("dialog", { name: "Connect an account", exact: true });
  const examples = connect.getByRole("combobox", { name: /Connection template/ });
  await examples.waitFor();
  assert.deepEqual(
    await examples.locator('optgroup[label="Create from plugin"] option').allTextContents(),
    [
      "Microsoft Graph — Personal and work or school",
      "Microsoft Graph — Personal",
      "Microsoft Graph — Work or school",
      "Create manually",
    ],
  );
  await connect.getByRole("button", { name: "Cancel", exact: true }).click();
  async function save(enabled: boolean) {
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    const saved = page.waitForResponse(
      (response) => response.url().endsWith(path) && response.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
    assert.equal((await saved).status(), 200);
    assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, {
      [id]: { enabled, ...(enabled && { releaseSha256: managedRelease(id)?.digest }) },
    });
    await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  }
  await save(true);

  // Reopen the saved selection before its catalog entry (including the tool list) has arrived.
  const catalog = await holdRequests(t, page, `**${path}/plugins`, { method: "POST" });
  await page.reload();
  await catalog.requested;
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await dialog.getByRole("button", { name: id, exact: true }).click();
  const enabled = dialog.getByLabel(`Enable ${id}`, { exact: true });
  assert.equal(await enabled.isChecked(), true);
  await checkPolicySupport(id);
  assert.equal(await dialog.getByLabel(/plugin approvers mode/).count(), 0);
  assert.equal(await dialog.getByLabel("Filter tools").count(), 0);
  await enabled.uncheck();
  await dialog.getByRole("button", { name: id, description: "Disabled", exact: true }).waitFor();
  await save(false);
  catalog.release();

  // The Installation plugin is shared, but usage excludes the disabled selection and
  // Agents outside the selected Namespace.
  async function enableGraph(namespaceId: string, name: string) {
    const reader = await fixture.createAgent(namespaceId, name, {}, options);
    await fixture.updateAgent(namespaceId, reader.id, {
      configurationId: reader.configurationId,
      plugins: { [id]: { enabled: true, releaseSha256: managedRelease(id)?.digest } },
    });
    return reader;
  }
  const readers = ["Calendar", "Mail", "Teams"];
  for (const name of readers) {
    await enableGraph(namespace.id, name);
  }
  const files = await enableGraph(other.id, "Files");
  await page.goto(`${fixture.origin}/console/plugins?namespace=${namespace.id}`);
  const row = page.getByRole("listitem").filter({ hasText: "Microsoft Graph" });
  await row.getByRole("button", { name: "3 Agents" }).click();
  const usage = page.getByRole("dialog");
  assert.deepEqual((await usage.getByRole("link").allTextContents()).sort(), readers);
  await usage.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByLabel("Namespace", { exact: true }).selectOption(other.id);
  await row.getByRole("link", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/console/agents/${files.id}`);
});

async function marketplaceArchive() {
  return Buffer.from(
    await pluginArchive([
      [
        ".agents/plugins/marketplace.json",
        JSON.stringify({
          plugins: [
            { name: "reports", source: { source: "local", path: "./reports" } },
            { name: "reviews", source: { source: "local", path: "./reviews" } },
            { name: "external", source: { source: "url", url: "https://example.org/package" } },
          ],
        }),
      ],
      ["reviews/.codex-plugin/plugin.json", JSON.stringify({ name: "reviews" })],
      [
        "reviews/skills/review/SKILL.md",
        "---\ndescription: Review weekly changes.\n---\nReview the changes.\n",
      ],
      [
        "reports/.codex-plugin/plugin.json",
        JSON.stringify({
          name: "reports",
          description: "Summarize weekly reports.",
          mcpServers: { reports: { url: "https://reports.example.org/mcp" } },
          interface: {
            developerName: "Engineering",
            logo: "./logo.svg",
            defaultPrompt: ["Summarize this week's activity"],
          },
        }),
      ],
      [
        "reports/logo.svg",
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>',
      ],
      [
        "reports/skills/summary/SKILL.md",
        "---\ndescription: Summarize the report.\n---\n## Prepare a report\n\n<button>Run</button> ![chart](/chart.png)\n",
      ],
    ]),
    "base64",
  );
}

// One fixed catalog for these previews. Each case owns its Namespace and browser context.
const marketplaceApp = fileConsoleApp();
let marketplaceController: OpenClawController | undefined;

async function filteredMarketplace(t: TestContext, namespaceName: string) {
  const fixture = await marketplaceApp(t);
  const current = controller(fixture);
  if (current !== marketplaceController) {
    current.installPluginDrivers([new OCCPluginDriver()]);
    marketplaceController = current;
  }
  const namespace = await fixture.createNamespace(namespaceName, { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/plugins?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Import plugin", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import plugin", exact: true });
  await dialog.getByLabel("Publish to", { exact: true }).selectOption("namespace");
  const archive = await marketplaceArchive();
  await dialog.getByLabel("Package archive").setInputFiles({
    name: "plugins.tar",
    mimeType: "application/x-tar",
    buffer: archive,
  });
  await dialog.getByRole("button", { name: "Preview package" }).click();

  const check = (name: string) => dialog.getByRole("checkbox", { name, exact: true });
  const row = (name: string) =>
    dialog.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
  const details = (name: string) =>
    dialog.getByRole("button", { name: "Details for " + name, exact: true });
  const search = dialog.getByRole("searchbox", { name: "Search marketplace" });
  const matching = check("Select all matching");
  const publish = dialog.getByRole("button", { name: "Publish to Namespace", exact: true });
  async function preview(selection: object) {
    // Listen after inspection and submit even if the displayed count is wrong.
    const url = `${fixture.origin}/namespaces/${namespace.id}/plugin-releases/preview`;
    const reply = responseTo(page, "POST", url);
    await dialog.getByRole("button", { name: /^Preview / }).click();
    const response = await reply;
    assert.deepEqual(response.request().postDataJSON(), {
      archiveBase64: archive.toString("base64"),
      selections: [selection],
    });
    assert.equal(response.status(), 200, await response.text());
    await dialog.getByRole("heading", { name: "Review plugin", exact: true }).waitFor();
    await publish.waitFor();
  }

  await details("reports").click();
  await row("reports").getByLabel("Description").fill("weekly-set reports");
  await check("MCP server reports").uncheck();
  await check("reports").uncheck();
  await details("reviews").click();
  await row("reviews").getByLabel("Description").fill("weekly-set reviews");
  await check("Skill review").uncheck();
  await search.fill("weekly-set");
  return { page, dialog, check, row, details, search, matching, publish, preview };
}

async function expectMarketplaceFocus(page: Page, target: Locator) {
  await nextFrames(page);
  assert.ok(await target.isVisible(), "the focused control stays visible");
  assert.ok(
    await target.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return (
        node === document.activeElement &&
        node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      );
    }),
    "the control still has focus and is not covered",
  );
}

// Observe real focus before any locator action can put it back, and again after layout settles.
async function marketplaceTab(page: Page, key: "Tab" | "Shift+Tab", target: Locator) {
  await page.keyboard.press(key);
  assert.ok(await hasFocus(target), key + " reaches the expected control");
  await expectMarketplaceFocus(page, target);
  assert.ok(await target.evaluate((node) => node.matches(":focus-visible")));
}

test("Marketplace bulk selection follows edited names and descriptions", async (t) => {
  const { page, dialog, check, row, search, matching, publish, preview } =
    await filteredMarketplace(t, "Marketplace bulk actions");
  const reviews = row("reviews");
  const notes = reviews.getByLabel("Description");
  // Type through the first nonmatching character without refocusing the editor between keys.
  await notes.press("ControlOrMeta+a");
  await page.keyboard.type("New notes");
  assert.ok(await hasFocus(notes));
  assert.equal(await notes.inputValue(), "New notes");
  await marketplaceTab(page, "Tab", check("Skill review"));
  assert.equal(await check("Skill review").isChecked(), false);
  await matching.click();
  const reviewsHidden = await reviews.isHidden();
  const count = await dialog.getByText(/^\d+ selected$/).textContent();
  await preview({
    marketplaceEntry: "reports",
    description: "weekly-set reports",
    components: { skills: ["summary"], mcpServers: [] },
  });
  assert.ok(reviewsHidden);
  assert.equal(count, "1 selected");

  // Editing a reviewed entry invalidates approval, not the restriction to reviewed rows.
  const description = row("reports").getByLabel("Description");
  await search.fill("weekly-set");
  await description.fill("Morning reports");
  assert.ok(await hasFocus(description));
  assert.ok(await matching.isDisabled());
  assert.ok(await publish.isHidden());
  await marketplaceTab(page, "Tab", check("Skill summary"));
  assert.ok(await matching.isDisabled());
  await search.click();
  await nextFrames(page);
  assert.ok(await dialog.getByText("No matching plugins").isVisible());
  await search.fill("reviews");
  assert.ok(await dialog.getByText("No matching plugins").isVisible());
  await dialog.getByRole("button", { name: "Show all" }).click();
  assert.ok(await hasFocus(search));
  assert.ok(await check("external").isDisabled());
  assert.equal(await check("MCP server reports").isChecked(), false);
  assert.equal(await check("Skill review").isChecked(), false);

  // A direct click clears only current matches. Keep the separately chosen, renamed plugin.
  const reviewsName = reviews.getByLabel("Display name");
  await reviewsName.fill("Morning reviews");
  await search.fill("morning");
  assert.ok(await matching.evaluate((input: HTMLInputElement) => input.indeterminate));
  await check("reviews").check();
  await reviewsName.fill("Independent notes");
  assert.ok(await hasFocus(reviewsName));
  await matching.click();
  assert.ok(await reviews.isHidden());
  assert.ok(await dialog.getByText("1 selected", { exact: true }).isVisible());
  await preview({
    marketplaceEntry: "reviews",
    displayName: "Independent notes",
    description: "New notes",
  });
});

test("Marketplace edits keep Tab and Shift+Tab on visible controls", async (t) => {
  const { page, check, row, details, search, matching, preview } = await filteredMarketplace(
    t,
    "Marketplace keyboard",
  );
  await details("reviews").click();
  const reports = row("reports");
  const toggle = details("reports");
  const name = reports.getByLabel("Display name");
  const description = reports.getByLabel("Description");
  const summary = check("Skill summary");
  const server = check("MCP server reports");
  assert.ok(await summary.isEnabled());

  // A matching row keeps its normal Details, metadata and component tab stops.
  await reports.evaluate((node) => node.scrollIntoView({ block: "start" }));
  await name.focus();
  await marketplaceTab(page, "Shift+Tab", toggle);
  await marketplaceTab(page, "Tab", name);
  await marketplaceTab(page, "Tab", description);
  await marketplaceTab(page, "Tab", summary);

  // The focused row remains editable, but only reviews contributes to the bulk checkbox.
  await description.fill("Other reports");
  await marketplaceTab(page, "Tab", summary);
  await page.keyboard.press("Space");
  await expectMarketplaceFocus(page, summary);
  assert.equal(await summary.isChecked(), false);
  await marketplaceTab(page, "Tab", server);
  await page.keyboard.press("Space");
  await expectMarketplaceFocus(page, server);
  assert.ok(await server.isChecked());
  assert.ok(await check("reports").isChecked());
  assert.equal(await matching.isChecked(), false);
  assert.equal(await matching.evaluate((input: HTMLInputElement) => input.indeterminate), false);
  await marketplaceTab(page, "Tab", check("reviews"));
  assert.ok(await reports.isHidden());

  await search.clear();
  await name.fill("weekly-set reports");
  await search.fill("weekly-set");
  await name.fill("Report tools");
  await marketplaceTab(page, "Tab", description);
  await marketplaceTab(page, "Shift+Tab", name);
  await marketplaceTab(page, "Shift+Tab", toggle);
  await page.keyboard.press("Enter");
  await expectMarketplaceFocus(page, toggle);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await marketplaceTab(page, "Shift+Tab", check("reports"));
  await marketplaceTab(page, "Shift+Tab", matching);
  assert.ok(await reports.isHidden());
  await marketplaceTab(page, "Shift+Tab", search);
  await preview({
    marketplaceEntry: "reports",
    displayName: "Report tools",
    description: "Other reports",
    components: { skills: [], mcpServers: ["reports"] },
  });
});

test("A marketplace edit keeps the next checkbox under a single press", async (t) => {
  const { page, check, row, details, preview } = await filteredMarketplace(t, "Marketplace click");
  await details("reviews").click();
  const description = row("reports").getByLabel("Description");
  const reviews = check("reviews");

  // Never retry or follow a moving checkbox: both ends of the press use the same point.
  async function selectReviews() {
    await reviews.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await nextFrames(page);
    const box = await reviews.boundingBox();
    assert.ok(box);
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const hit = () =>
      reviews.evaluate((node, { x, y }) => document.elementFromPoint(x, y) === node, point);
    await page.mouse.move(point.x, point.y);
    assert.ok(await hasFocus(description));
    assert.ok(await hit(), "press on the reviews checkbox");
    await page.mouse.down();
    try {
      await nextFrames(page);
      assert.ok(await hit(), "release on the same checkbox");
    } finally {
      await page.mouse.up();
    }
    await nextFrames(page);
    assert.ok(await reviews.isChecked());
  }

  await description.fill("weekly-set updated");
  await selectReviews();
  await reviews.uncheck();
  await description.fill("Other reports");
  await selectReviews();
  assert.ok(await row("reports").isHidden());
  await preview({ marketplaceEntry: "reviews", description: "weekly-set reviews" });
});

async function inlineMarketplace(t: TestContext) {
  const { fixture, namespace, agent, path, page } = await savedOpenClawImportFixture(t);
  await page.setViewportSize({ width: 1440, height: 1300 });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByText("Import plugin", { exact: true }).click();
  const form = page.locator("details.plugin-import");
  const archive = await marketplaceArchive();
  await form.getByLabel("Package archive").setInputFiles({
    name: "plugins.tar",
    mimeType: "application/x-tar",
    buffer: archive,
  });
  const preview = form.getByRole("button", { name: "Preview package", exact: true });
  await preview.click();
  await form.getByRole("button", { name: "Details for reports" }).click();
  const reports = page.getByRole("checkbox", { name: "reports", exact: true });
  const description = form.getByRole("listitem").filter({ has: reports }).getByLabel("Description");
  await description.fill("weekly-set reports");
  await reports.check();
  await form.getByRole("checkbox", { name: "reviews", exact: true }).uncheck();
  await form.getByRole("searchbox", { name: "Search marketplace" }).fill("weekly-set");
  return { fixture, namespace, path, page, description, form, archive, preview };
}

async function pressFromDescription(page: Page, description: Locator, action: Locator) {
  await description.fill("Other reports");
  // Keep the pointer still from press to release, even if blur changes the layout.
  await action.evaluate((button) => button.scrollIntoView({ block: "end" }));
  await action.hover();
  assert.ok(await hasFocus(description));
  await page.mouse.down();
  await expectMarketplaceFocus(page, action);
  assert.ok(await action.evaluate((button) => button.matches(":hover")));
}

test("A single press previews the edited marketplace selection in Agent Plugins", async (t) => {
  const { fixture, namespace, page, form, archive, description, preview } =
    await inlineMarketplace(t);
  const url = `${fixture.origin}/namespaces/${namespace.id}/plugin-releases/preview`;
  const previews: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url() === url) {
      previews.push(request);
    }
  });
  await pressFromDescription(page, description, preview);
  const reply = responseTo(page, "POST", url);
  await page.mouse.up();
  const response = await reply;
  assert.equal(response.status(), 200, await response.text());
  await form.getByRole("heading", { name: "Review plugin", exact: true }).waitFor();
  assert.equal(previews.length, 1);
  assert.deepEqual(response.request().postDataJSON(), {
    archiveBase64: archive.toString("base64"),
    selections: [{ marketplaceEntry: "reports", description: "Other reports" }],
  });
});

test("An inline marketplace edit leaves Agent Save and Discard under the pointer", async (t) => {
  const { fixture, path, page, description, form } = await inlineMarketplace(t);
  const requests = apiRequests(page, fixture.origin);
  const writes = () => requests.filter((r) => r.method === "PATCH" && r.path === path);
  const draft = { "occ-plugin:google@2.0.0": { enabled: false } };
  const editor = page.getByLabel("Plugin selections JSON", { exact: true });
  await page.locator(".plugin-json > summary").click();
  const original = await editor.inputValue();
  await editor.fill(JSON.stringify(draft));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await pressFromDescription(page, description, button("Discard changes"));
  await page.mouse.up();
  assert.equal(await editor.inputValue(), original);
  assert.equal(writes().length, 0);

  await editor.fill(JSON.stringify(draft));
  await form.getByRole("searchbox", { name: "Search marketplace" }).clear();
  await description.fill("weekly-set reports");
  await form.getByRole("searchbox", { name: "Search marketplace" }).fill("weekly-set");
  await pressFromDescription(page, description, button("Save plugin selections"));
  const reply = responseTo(page, "PATCH", fixture.origin + path);
  await page.mouse.up();
  assert.equal((await reply).status(), 200);
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  assert.equal(writes().length, 1);
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, draft);
});

test("Canceling a marketplace press does not redirect later focus", async (t) => {
  const { page, check, row, search, matching, preview } = await filteredMarketplace(
    t,
    "Marketplace cancellation",
  );
  await row("reports").getByLabel("Description").fill("Other reports");
  const summary = check("Skill summary");
  await summary.click();
  await expectMarketplaceFocus(page, summary);
  assert.equal(await summary.isChecked(), false);
  const server = check("MCP server reports");
  await server.check();
  await expectMarketplaceFocus(page, server);
  assert.ok(await server.isChecked());

  // The press starts with a component focused, not the metadata editor.
  await matching.hover();
  await page.mouse.down();
  try {
    await nextFrames(page);
    assert.ok(await row("reports").isVisible());
    await search.hover();
  } finally {
    await page.mouse.up();
  }
  await nextFrames(page);
  assert.ok(await row("reports").isHidden(), "canceling releases the edited row");
  await search.click();
  assert.equal(await check("reviews").isChecked(), false);

  // Native click() activates without focusing. It must not finish the canceled press.
  await matching.evaluate((input: HTMLInputElement) => input.click());
  await nextFrames(page);
  assert.ok(await hasFocus(search));
  assert.ok(await check("reviews").isChecked());
  await matching.uncheck();
  await preview({
    marketplaceEntry: "reports",
    description: "Other reports",
    components: { skills: [], mcpServers: ["reports"] },
  });
});

test("A publisher pins a GitHub plugin, imports an archive marketplace and reviews an MCP URL", async (t) => {
  const repositoryUrl = "https://github.com/example/plugins";
  const commit = "1f".repeat(20);
  const archive = await marketplaceArchive();
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  // Replace only the external GitHub download. The controller lists, inspects and publishes the archive.
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Import sources", {
    fetchGithubMarketplace: async () => ({
      archive: async () => archive,
      commit,
      sourceUrl: repositoryUrl + "/tree/" + commit,
    }),
  });
  controller(fixture).installPluginDrivers([new OCCPluginDriver()]);
  const { page } = await newPage(t, fixture, { browser });
  const namespacePermissions = responseTo(
    page,
    "GET",
    `${fixture.origin}/namespaces/${namespace.id}/permissions`,
  );
  await login(page, fixture, new URL("/console/namespaces", fixture.origin).href);
  assert.equal((await namespacePermissions).status(), 200);
  await nextFrames(page);
  assert.equal(await page.getByRole("button", { name: /Import plugin/ }).count(), 0);
  await page.getByRole("link", { name: "Plugins", exact: true }).click();
  await page.getByLabel("Namespace", { exact: true }).selectOption(namespace.id);
  await page.getByRole("button", { name: "Import plugin", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import plugin", exact: true });
  await dialog.getByLabel("Publish to", { exact: true }).selectOption("namespace");
  const source = dialog.getByLabel("Import from");
  const publish = dialog.getByRole("button", { name: "Publish to Namespace" });
  const base = `${fixture.origin}/namespaces/${namespace.id}/plugin-releases`;
  async function submit(label: string, suffix: string, expected: object) {
    const reply = responseTo(page, "POST", base + suffix);
    await dialog.getByRole("button", { name: label, exact: true }).click();
    const response = await reply;
    assert.deepEqual(response.request().postDataJSON(), expected);
    assert.equal(response.status(), 200, await response.text());
    return responseData(await response.json());
  }
  await source.selectOption({ label: "GitHub marketplace" });
  await dialog.getByLabel("GitHub repository URL").fill(repositoryUrl);
  const ref = dialog.getByLabel("Branch, tag or commit");
  await ref.fill("main");
  await submit("Load marketplace", "/marketplace", { repositoryUrl, ref: "main" });
  const plugin = dialog.getByRole("checkbox", { name: "reports", exact: true });
  const detailsFor = (name: string) =>
    dialog.getByRole("button", { name: "Details for " + name, exact: true });
  const changeSource = dialog.getByRole("button", { name: "Change source", exact: true });
  await dialog.getByText("Commit " + commit, { exact: true }).waitFor();
  assert.ok(await dialog.getByRole("checkbox", { name: "external" }).isDisabled());
  await plugin.check();
  await detailsFor("reports").click();
  const nameField = dialog.getByRole("textbox", { name: "Display name (optional)", exact: true });
  const descriptionField = dialog.getByRole("textbox", {
    name: "Description (optional)",
    exact: true,
  });
  assert.equal(await nameField.inputValue(), "reports");
  assert.equal(await descriptionField.inputValue(), "Summarize weekly reports.");
  const server = dialog.getByRole("checkbox", { name: "MCP server reports", exact: true });
  assert.ok(await server.isChecked());
  const github = (selection: object) => ({ repositoryUrl, commit, selections: [selection] });
  const reportSelection = { marketplaceEntry: "reports" };
  await submit("Preview package", "/preview", github(reportSelection));
  await publish.waitFor();
  assert.ok(await detailsFor("reviews").isHidden());
  await dialog.getByRole("button", { name: "Show all", exact: true }).click();
  await detailsFor("reviews").waitFor();
  // Changing the source invalidates the reviewed listing, even if the new ref resolves to the same SHA.
  await changeSource.click();
  await ref.fill("next");
  assert.ok(await publish.isHidden());
  assert.ok(await plugin.isHidden());
  await submit("Load marketplace", "/marketplace", { repositoryUrl, ref: "next" });
  await plugin.check();
  await detailsFor("reports").click();
  await server.waitFor();
  const custom = {
    ...reportSelection,
    displayName: "Report tools",
    description: "Prepare team reports.",
  };
  await nameField.fill(custom.displayName);
  await descriptionField.fill(custom.description);
  await submit("Preview package", "/preview", github(custom));
  await publish.waitFor();
  await server.uncheck();
  assert.ok(await publish.isHidden());
  const subset = { ...custom, components: { skills: ["summary"], mcpServers: [] } };
  const result = await submit("Preview package", "/preview", github(subset));
  assert.ok(Array.isArray(result.results));
  const reviewed = record(record(result.results[0]).preview);
  assert.deepEqual(reviewed.mcpServers, []);
  await submit(
    "Publish to Namespace",
    "",
    github({ ...subset, digest: reviewed.digest, archiveSha256 }),
  );
  await dialog.getByText("Published 1 plugin to this Namespace’s plugin catalog.").waitFor();
  assert.ok(await plugin.isDisabled());
  await changeSource.click();

  await source.selectOption("archive");
  await dialog.getByLabel("Package archive").setInputFiles({
    name: "plugins.tar",
    mimeType: "application/x-tar",
    buffer: archive,
  });
  const archiveBase64 = archive.toString("base64");
  await submit("Preview package", "/marketplace", { archiveBase64 });
  await dialog.getByRole("checkbox", { name: "Select all available" }).check();
  await detailsFor("reviews").click();
  await dialog.getByRole("checkbox", { name: "Skill review", exact: true }).waitFor();
  await nameField.fill("Weekly reviews");
  const selections = [
    { marketplaceEntry: "reports" },
    { marketplaceEntry: "reviews", displayName: "Weekly reviews" },
  ];
  const { results } = await submit("Preview 2 plugins", "/preview", { archiveBase64, selections });
  assert.ok(Array.isArray(results));
  await dialog.getByRole("heading", { name: "2 of 2 plugins ready" }).waitFor();
  await submit("Publish 2 to Namespace", "", {
    archiveBase64,
    selections: selections.map((item, index) => ({
      ...item,
      digest: record(record(results[index]).preview).digest,
      archiveSha256,
    })),
  });

  await changeSource.click();
  await source.selectOption({ label: "MCP server URL" });
  const endpoint = dialog.getByLabel("MCP server URL", { exact: true });
  const draftUrl = "https://draft.example.org/mcp";
  await endpoint.fill(draftUrl);
  await submit("Preview package", "/preview", { mcpUrl: draftUrl });
  await publish.waitFor();
  const displayName = "Weekly reports";
  await nameField.fill(displayName);
  assert.ok(await publish.isHidden());
  const mcpUrl = "https://reports.example.org/mcp";
  await endpoint.fill(mcpUrl);
  const description = "Read weekly reports from the MCP server.";
  await descriptionField.fill(description);
  const mcp = await submit("Preview package", "/preview", { mcpUrl, displayName, description });
  await dialog.getByRole("heading", { name: displayName }).waitFor();
  await dialog.getByText(mcpUrl, { exact: false }).waitFor();
  await submit("Publish to Namespace", "", {
    mcpUrl,
    displayName,
    description,
    digest: mcp.digest,
    archiveSha256: mcp.archiveSha256,
  });
  await dialog.getByText("Release published to this Namespace’s plugin catalog.").waitFor();

  // Publishing the same digest at both scopes must leave each copy independently manageable.
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("link", { name: "Plugins", exact: true }).click();
  const scope = page.getByRole("combobox", { name: "Scope" });
  await page.getByRole("button", { name: "Weekly reviews", exact: true }).waitFor();
  const openReports = page.getByRole("button", { name: custom.displayName, exact: true });
  await page.getByText(custom.description, { exact: true }).waitFor();
  const logo = page.getByRole("listitem").filter({ has: openReports }).locator("img");
  await logo.evaluate((image: HTMLImageElement) => image.decode());
  await openReports.click();
  const reports = page.getByRole("dialog", { name: custom.displayName, exact: true });
  await reports.getByText("By Engineering", { exact: true }).waitFor();
  const example = reports.getByText("Summarize this week's activity", { exact: true });
  assert.ok(await example.isHidden());
  await reports.locator("summary").filter({ hasText: "Example prompts" }).click();
  await example.waitFor();
  assert.equal(
    await reports.getByRole("link", { name: /View source/ }).getAttribute("href"),
    repositoryUrl + "/tree/" + commit,
  );
  await reports.getByRole("button", { name: "summary", exact: true }).click();
  const instructions = reports.getByRole("region", { name: "Skill", exact: true });
  await instructions.getByRole("heading", { name: "Prepare a report" }).waitFor();
  assert.equal(await instructions.locator("button, img").count(), 0);
  await reports.getByRole("button", { name: "Back to plugin" }).click();
  await reports.getByRole("button", { name: "Close" }).click();
  const release = page.getByRole("button", { name: displayName, exact: true });
  await release.waitFor();
  await scope.selectOption("installation");
  assert.equal(await release.count(), 0);
  await page.getByRole("button", { name: "Import plugin", exact: true }).click();
  const install = page.getByRole("dialog", { name: "Import plugin", exact: true });
  await install.getByLabel("Import from").selectOption({ label: "MCP server URL" });
  await install.getByLabel("MCP server URL", { exact: true }).fill(mcpUrl);
  await install.getByLabel("Display name").fill(displayName);
  await install.getByLabel("Description").fill(description);
  await install.getByRole("button", { name: "Preview package" }).click();
  await install.getByRole("button", { name: "Publish to Installation" }).click();
  await install.getByText(/Release published/).waitFor();
  await install.getByRole("button", { name: "Close" }).click();
  await release.click();
  const details = page.getByRole("dialog", { name: displayName });
  await details.getByRole("region", { name: "Remote MCP servers" }).getByRole("button").click();
  await details.getByText(mcpUrl, { exact: true }).waitFor();
  await details.getByRole("button", { name: "Discover public tools" }).waitFor();
  await details.getByRole("button", { name: "Create connection template" }).waitFor();
  await details.getByRole("button", { name: "Back to plugin" }).click();
  await details.getByRole("button", { name: "Unpublish", exact: true }).click();
  await details.getByRole("button", { name: "Confirm unpublish" }).click();
  await details.waitFor({ state: "hidden" });
  await scope.selectOption("namespace");
  await release.waitFor();

  // Choose a query and a scope that together hide the release. Clearing restores it in that scope.
  const search = page.getByRole("searchbox", { name: "Search plugins", exact: true });
  await search.fill("no matching release");
  await page.getByRole("heading", { name: "No matching plugins", exact: true }).waitFor();
  await page.getByRole("button", { name: "Clear search", exact: true }).click({ timeout: 3000 });
  await release.waitFor();
  assert.equal(await search.inputValue(), "");
  assert.ok(await hasFocus(search));
  assert.equal(await scope.inputValue(), "namespace");

  await scope.selectOption("installation");
  assert.equal(await release.count(), 0);
});

test("A superseded Google package selection is removed before the current package is saved", async (t) => {
  let state: PlatformStateStore | undefined;
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Package refresh", {
      wrapState(current: PlatformStateStore) {
        state = current;
        return current;
      },
    });
  const namespace = entity(namespaceValue);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-google-refresh"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  assert.ok(state);
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "Package refresh Agent", nativeValues("package"), {
      executionMode: "dedicated",
      harnessAuth: null,
    }),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const id = googlePluginId;
  const supersededId = "occ-plugin:google@1.1.2";
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  const saveAndWait = async () => {
    const saved = page.waitForResponse(
      (response) => response.url().endsWith(path) && response.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
    return saved;
  };
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).click();
  await dialog.getByRole("button", { name: "Add Google Workspace", exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal((await saveAndWait()).status(), 200);
  // Simulate the persisted pre-upgrade Selection: the same plugin under its retired
  // versioned key, which the current catalog no longer resolves. The recovery path is
  // then walked through the real Console: the Configured list must still offer the
  // superseded entry for removal, because a saved map that keeps it cannot pass save.
  await state.transact((unit) =>
    unit.agents.updateConfiguration(
      namespace.id,
      agent.id,
      agent.configurationId,
      undefined,
      undefined,
      undefined,
      { [supersededId]: { enabled: true } },
    ),
  );
  await page.reload();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  const supersededRow = dialog.getByRole("button", { name: supersededId, exact: true });
  await supersededRow.waitFor();
  await supersededRow.click();
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await dialog.getByRole("button", { name: `Remove ${supersededId}`, exact: true }).click();
  assert.equal(await dialog.getByRole("button", { name: supersededId, exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "Available plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).click();
  await dialog.getByRole("button", { name: "Add Google Workspace", exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal((await saveAndWait()).status(), 200);
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, {
    [id]: { enabled: true, releaseSha256: managedRelease(id)?.digest },
  });
});

test("A Namespace publisher can import without Agents, then an Agent owner can select the release", async (t) => {
  const { fixture, namespace: resource } = await createSlackSourceConsoleFixture(
    t,
    "Namespace plugin import",
  );
  const namespace = entity(resource);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-namespace-plugin"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  // Publication belongs to the Namespace and must not require an Agent to exist or be readable.
  const publisher = record(
    await fixture.createNamespaceMember("plugin-publisher", namespace.id, [
      ["read", "namespace"],
      ["publish_plugins", "namespace"],
    ]),
  );
  const { page: publishPage } = await newPage(t, fixture, { browser });
  const namespacePermissions = responseTo(
    publishPage,
    "GET",
    `${fixture.origin}/namespaces/${namespace.id}/permissions`,
  );
  await login(
    publishPage,
    fixture,
    new URL("/console/namespaces", fixture.origin).href,
    record(publisher.credentials),
  );
  assert.equal((await namespacePermissions).status(), 200);
  await nextFrames(publishPage);
  assert.equal(await publishPage.getByRole("button", { name: /Import plugin/ }).count(), 0);
  await publishPage.getByRole("link", { name: "Plugins", exact: true }).click();
  await publishPage.getByLabel("Namespace", { exact: true }).selectOption(namespace.id);
  await publishPage.getByRole("button", { name: "Import plugin", exact: true }).click();
  const archive = await importedPluginPackage(t, "readable marker", {
    executable: false,
    mcpUrl: "https://reports.example.com/mcp",
    secondMcpUrl: "https://secondary.example.com/mcp",
  });
  await publishPage.getByLabel("Package archive").setInputFiles({
    name: "reports.tgz",
    mimeType: "application/gzip",
    buffer: Buffer.from(archive, "base64"),
  });
  const description = "Read and publish reports.";
  await publishPage.getByLabel("Description").fill(description);
  const preview = publishPage.waitForResponse((response) =>
    response.url().endsWith("/plugin-releases/preview"),
  );
  await publishPage.getByRole("button", { name: "Preview package", exact: true }).click();
  const reviewed = responseData(await (await preview).json());
  assert.deepEqual(reviewed.skills, ["import-probe"]);
  assert.equal(reviewed.description, description);
  await publishPage.getByText(/A workspace skill with the same name/).waitFor();
  const digest = text(reviewed.digest);
  const publish = publishPage.waitForResponse(
    (response) =>
      response.url().endsWith("/plugin-releases") && response.request().method() === "POST",
  );
  await publishPage.getByRole("button", { name: "Publish to Namespace", exact: true }).click();
  assert.equal(responseData(await (await publish).json()).digest, digest);
  await publishPage
    .getByText("Release published to this Namespace’s plugin catalog.", { exact: true })
    .waitFor();

  // Publication updates the Namespace inventory. Only an explicit Agent save stages the release for deployment.
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Report reader",
      {},
      { executionMode: "dedicated", harnessAuth: null },
    ),
  );
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Reports API",
      mode: "static",
      destinations: [
        { methods: ["POST"], host: "reports.example.com", port: 443, path: "/mcp" },
        { methods: ["POST"], host: "secondary.example.com", port: 443, path: "/mcp" },
      ],
    },
  });
  assert.equal(template.status, 201);
  const created = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      name: "Reports account",
      type: "static",
      connectionTemplateId: entity(template.data).id,
      secret: crypto.randomUUID(),
    },
  });
  assert.equal(created.status, 201);
  const sourceId = entity(created.data).id;
  const principalId = text(record(agent).servicePrincipalId);
  fixture.policy.identities.push({
    kind: "service_principal",
    id: principalId,
    namespaceId: namespace.id,
    agentId: agent.id,
  });
  grantRole(fixture.policy, principalId, {
    id: `managed-discovery-${sourceId}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: sourceId },
  });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "plugins");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const pluginId = "occ-plugin:import-probe@1.0.0";
  const title = "import-probe";
  const existing = responseData(await fixture.request("GET", path)).plugins;
  assert.equal(record(existing ?? {})[pluginId], undefined);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, url);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  await dialog.getByRole("button", { name: title, exact: true }).click();
  await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
  const probe = dialog.getByRole("checkbox", { name: "Use probe", exact: true });
  const secondary = dialog.getByRole("checkbox", { name: "Use secondary", exact: true });
  await probe.check();
  await dialog.getByText("https://reports.example.com/mcp", { exact: true }).waitFor();
  const account = dialog.getByRole("combobox", { name: "probe", exact: true });
  // An imported server specifies an endpoint, without a fixed OAuth issuer.
  // The account picker must offer only matching MCP Templates, even when another
  // server uses the same issuer. This fixture simulates the template list only.
  const templatesUrl = new URL(`/namespaces/${namespace.id}/connection-templates`, fixture.origin)
    .href;
  await page.route(
    templatesUrl,
    (route) =>
      route.fulfill({
        status: 200,
        json: {
          data: ["reports", "secondary"].map((host) => ({
            id: host,
            displayName: host,
            current: {
              mode: "oauth",
              oauthMetadata: {
                grantType: "authorization_code",
                setup: "mcp_discovery",
                issuer: "https://login.example.com/",
                configured: true,
                useSharedCallback: true,
                redirectUri: fixture.origin + "/oauth/callback",
                mcp: { serverUrl: `https://${host}.example.com/mcp` },
              },
            },
          })),
        },
      }),
    { times: 1 },
  );
  await dialog.getByRole("button", { name: "Connect account", exact: true }).click();
  const connect = page.getByRole("dialog", { name: "Connect an account", exact: true });
  const templates = connect.getByRole("combobox", { name: "Connection template for probe" });
  await templates.waitFor();
  assert.deepEqual(
    await templates.locator('optgroup[label="Existing templates"] option').allTextContents(),
    ["reports"],
  );
  await templates.selectOption({ label: "Discover from MCP" });
  const editor = page.getByRole("dialog", { name: "Create connection template" });
  assert.equal(
    await editor.getByLabel("MCP server URL").inputValue(),
    "https://reports.example.com/mcp",
  );
  // Connecting an account needs OAuth. An existing service account is selected on the slot.
  const authentication = editor.getByLabel("Authentication method");
  assert.deepEqual(await authentication.locator("option").allTextContents(), ["OAuth"]);
  await editor.getByRole("button", { name: "Import JSON" }).click();
  await editor.getByLabel("Template JSON").fill(
    JSON.stringify({
      displayName: "Reports",
      mode: "gcp-workload-identity",
      destinations: [{ host: "reports.example.com", port: 443, path: "/mcp", methods: ["POST"] }],
    }),
  );
  await editor.getByRole("button", { name: "Use JSON" }).click();
  await editor.getByText("To connect an account, import an OAuth template.").waitFor();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  // The plugin URL is a starting point. Compatibility matters when selecting a saved template.
  const reports = "https://reports.example.com/mcp";
  async function reviewImport(settings: Record<string, unknown>) {
    await editor.getByRole("button", { name: "Import JSON" }).click();
    await editor.getByLabel("Template JSON").fill(
      JSON.stringify({
        displayName: "Shared reports",
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "mcp_discovery",
          issuer: "https://accounts.example.com",
          ...settings,
        },
      }),
    );
    await editor.getByRole("button", { name: "Use JSON" }).click();
  }
  for (const serverUrl of [reports, reports + "/other"]) {
    await reviewImport({
      mcpServers: [
        { serverUrl: "https://files.example.com/mcp", scopes: ["read"] },
        { serverUrl, scopes: ["read"] },
      ],
    });
    const row = editor.getByRole("group", { name: serverUrl, exact: true });
    assert.ok(await row.getByRole("checkbox", { name: "read", exact: true }).isChecked());
  }
  await reviewImport({ serverUrl: reports, scopes: ["read"] });
  assert.equal(await editor.getByLabel("MCP server URL").inputValue(), reports);
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await connect.getByRole("button", { name: "Cancel", exact: true }).click();
  await account.selectOption(sourceId);
  // Simulate only the provider's tool list. The controller still owns publication,
  // eligibility, the saved Agent binding and the release digest checked below.
  async function loadReportTools(agentPath: string, id: string, slot: string) {
    const detailsUrl = new URL(agentPath + "/plugins/details", fixture.origin).href;
    await page.route(
      detailsUrl,
      (route) =>
        route.fulfill({
          status: 200,
          json: {
            data: {
              id,
              name: title,
              tools: ["publish_report", "read_" + slot].map((name) => ({ id: name, name })),
            },
          },
        }),
      { times: 1 },
    );
    const loaded = await discoveryResponse(page, detailsUrl, () =>
      dialog.getByRole("button", { name: "Load tools for " + title, exact: true }).click(),
    );
    assert.deepEqual(loaded.request().postDataJSON(), {
      pluginId: id,
      managedConnection: { slot, sourceId },
    });
  }
  await loadReportTools(path, pluginId, "probe");
  const tool = dialog.getByRole("checkbox", {
    name: "publish_report enabled override",
    exact: true,
  });
  await tool.check();
  const toolRow = dialog.locator('details.plugin-tool-row[data-tool="publish_report"]');
  await toolRow.locator("summary").click();
  await toolRow.getByRole("combobox", { name: /approval/i }).selectOption("all_actions");
  // A second server may expose the same upstream name. Removing its account
  // must preserve the first server's tool grant and its approval requirement.
  await secondary.check();
  assert.ok(await probe.isChecked());
  const secondAccount = dialog.getByRole("combobox", { name: "secondary", exact: true });
  await secondAccount.selectOption(sourceId);
  assert.equal(await tool.count(), 0, "A sibling server cannot reuse the first discovery.");
  await loadReportTools(path, pluginId, "secondary");
  assert.equal(await tool.isChecked(), false);
  await dialog.getByRole("button", { name: "Enable all", exact: true }).click();
  assert.equal(await tool.isChecked(), true);
  await dialog.getByRole("button", { name: "Disable all", exact: true }).click();
  assert.equal(await tool.isChecked(), false);
  await tool.check();
  // Choosing the empty option keeps setup open so the user can replace the account.
  await secondAccount.focus();
  await secondAccount.selectOption("");
  assert.ok(await secondary.isChecked());
  assert.ok(await secondAccount.isEnabled());
  assert.equal(await secondAccount.inputValue(), "");
  assert.ok(await secondAccount.evaluate((element) => element === document.activeElement));
  await dialog.getByRole("button", { name: "Configure probe", exact: true }).click();
  assert.equal(await account.inputValue(), sourceId);
  assert.equal(await tool.isChecked(), true);
  assert.equal(
    await dialog.getByRole("checkbox", { name: "read_probe enabled override" }).count(),
    1,
  );
  assert.equal(
    await dialog.getByRole("checkbox", { name: "Enable " + title, exact: true }).isChecked(),
    true,
  );
  await dialog.getByRole("button", { name: "Configure secondary", exact: true }).click();
  await secondAccount.selectOption(sourceId);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  const probeBinding = { sourceId, tools: { publish_report: { approval: "all_actions" } } };
  assert.deepEqual(record(responseData(await fixture.request("GET", path)).plugins)[pluginId], {
    enabled: true,
    releaseSha256: digest,
    driverPolicy: {
      servers: { probe: probeBinding, secondary: { sourceId, tools: {} } },
    },
  });

  // The same release on dedicated Codex accepts an allowlist but no approval overrides.
  const codex = await fixture.createAgent(
    namespace.id,
    "Codex report reader",
    nativeValues("codex-reports", { harnessId: "codex" }),
    { executionMode: "dedicated", modelPreset: "openai" },
  );
  await fixture.grantAgentSourceOperate(codex, sourceId);
  const codexPath = `/namespaces/${namespace.id}/agents/${codex.id}`;
  await page.goto(detailUrl(fixture, namespace.id, codex.id, "draft", "plugins").href);
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  await configure.click();
  await dialog.getByRole("button", { name: title, exact: true }).waitFor();
  // A newly published server and its eligible accounts must appear on a catalog refresh.
  const archiveBase64 = await importedPluginPackage(t, "", {
    version: "1.0.1",
    skillName: null,
    mcpUrl: "https://reports.example.com/mcp",
  });
  const mcpDigest = await publishPluginRelease(fixture, namespace.id, archiveBase64);
  await dialog.getByRole("button", { name: "Load plugins", exact: true }).click();

  const imports = [
    {
      id: "occ-plugin:import-probe@1.0.1",
      digest: mcpDigest,
      kind: "Remote MCP",
      slot: "probe",
      account,
    },
    {
      id: pluginId,
      digest,
      kind: "Skills and remote MCP",
      slot: "secondary",
      account: secondAccount,
    },
  ];
  for (const release of imports) {
    await dialog.locator(`[data-plugin-id="${release.id}"] button`).click();
    await dialog.getByText(release.kind, { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
    if (release.slot === "secondary") {
      await secondary.check();
    }
    await release.account.selectOption(sourceId);
    await loadReportTools(codexPath, release.id, release.slot);
    assert.equal(await tool.isChecked(), false);
    await tool.check();
    await toolRow.locator("summary").click();
    assert.equal(await toolRow.getByRole("combobox", { name: /approval/i }).isDisabled(), true);
    assert.equal(await dialog.getByText(/Human approval applies to Gateway/).count(), 0);
  }
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const saving = responseTo(page, "PATCH", fixture.origin + codexPath);
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  const result = await saving;
  assert.equal(result.status(), 200, await result.text());
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  const saved = responseData(await fixture.request("GET", codexPath));
  assert.deepEqual(
    saved.plugins,
    Object.fromEntries(
      imports.map(({ id, digest, slot }) => [
        id,
        {
          enabled: true,
          releaseSha256: digest,
          driverPolicy: { servers: { [slot]: { sourceId, tools: { publish_report: {} } } } },
        },
      ]),
    ),
  );

  // An Installation release can replace an unpublished Namespace ID. Removing one
  // stale server must not clear its sibling or grant access to the replacement.
  const removed = await fixture.request(
    "DELETE",
    `/namespaces/${namespace.id}/plugin-releases/${digest}`,
  );
  assert.equal(removed.status, 204);
  const replacement = await publishPluginRelease(fixture, null, archive);
  assert.notEqual(replacement, digest);
  await page.goto(url.href);
  await configure.click();
  await dialog.locator(`[data-plugin-id="${pluginId}"] button`).click();
  await dialog.getByText("Release changed", { exact: true }).first().waitFor();
  assert.ok(await secondary.isChecked());
  await secondary.uncheck();
  assert.ok(await probe.isChecked());
  assert.equal(await account.inputValue(), "stale");
  const input = page.getByLabel("Plugin selections JSON", { exact: true });
  const draft = async () => record(JSON.parse(await input.inputValue()))[pluginId];
  assert.deepEqual(await draft(), {
    enabled: true,
    releaseSha256: digest,
    driverPolicy: { servers: { probe: probeBinding } },
  });
  await account.selectOption(sourceId);
  assert.deepEqual(await draft(), {
    enabled: true,
    releaseSha256: replacement,
    driverPolicy: { servers: { probe: { sourceId, tools: {} } } },
  });
});

async function catalogAgent(t: TestContext) {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Default plugin catalog");
  const namespace = entity(namespaceValue);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-default-plugin-catalog"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Default catalog Agent",
      {},
      {
        executionMode: "dedicated",
        harnessAuth: null,
      },
    ),
  );
  const catalogPath = `/namespaces/${namespace.id}/agents/${agent.id}/plugins`;
  const catalogUrl = new URL(catalogPath, fixture.origin).href;
  return { fixture, namespace, agent, catalogPath, catalogUrl };
}

const workspaceQuery = "Workspace";
const installationPolicyWarning =
  "This installation does not support plugin policy editing. You can browse plugins; existing settings are preserved.";
const pluginJsonFallback = "To add a plugin by ID, choose Done and edit Plugin selections JSON.";

test("A dedicated Agent with empty configuration can browse the default OpenClaw catalog", async (t) => {
  const { fixture, namespace, agent, catalogPath, catalogUrl } = await catalogAgent(t);
  const { page } = await newPage(t, fixture, { browser });
  const [, catalog] = await Promise.all([
    responseTo(page, "GET", `${catalogUrl}/capabilities`).then((response) =>
      assert.equal(response.status(), 200, "saved Agent plugin capabilities"),
    ),
    responseTo(page, "POST", catalogUrl),
    (async () => {
      await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
      await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
    })(),
  ]);
  assert.equal(catalog.status(), 200, "saved Agent plugin catalog");
  const { plugins } = responseData(await catalog.json());
  assert.ok(Array.isArray(plugins) && plugins.length > 1);
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).waitFor();

  // Just above the split layout breakpoint, the longer failure message wraps.
  await page.setViewportSize({ width: 1101, height: 700 });
  const search = dialog.getByRole("searchbox", { name: "Search plugins" });
  const controls = dialog.locator(".plugin-browser-status");
  const status = controls.getByRole("status");
  const retry = controls.getByRole("button");
  assert.equal(await status.innerText(), `Page 1 · ${plugins.length} plugins`);
  assert.equal((await status.getAttribute("aria-live")) ?? "polite", "polite");

  const requests = apiRequests(page, fixture.origin);
  const writesOrCatalogReads = () =>
    requests
      .filter(({ method }) => /^(POST|PUT|PATCH|DELETE)$/.test(method))
      .map(({ method, path, body }) => [method, path, record(body).q]);
  const read = ["POST", catalogPath, workspaceQuery];

  const intercepted = Promise.withResolvers<Route>();
  await page.route(catalogUrl, intercepted.resolve, { times: 1 });
  await search.fill(workspaceQuery);
  const route = await within(intercepted.promise, "the catalog search");
  assert.equal((await route.fetch({ maxRedirects: 0 })).status(), 200);
  await status.filter({ hasText: /^Searching plugins…$/u }).waitFor();
  assert.ok(await retry.evaluate((el) => el instanceof HTMLButtonElement && el.disabled));
  const busyLabel = await retry.innerText();

  // A center click can still hit a shorter button. Keep the point at its original left edge.
  await retry.scrollIntoViewIfNeeded();
  const bounds = await retry.boundingBox();
  assert.ok(bounds);
  const point = { x: bounds.x + 5, y: bounds.y + bounds.height / 2 };
  const hitsRetry = () =>
    retry.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point);
  assert.ok(await hitsRetry(), "busy button covers the test point");
  await page.mouse.click(point.x, point.y);
  await nextFrames(page);
  assert.deepEqual(writesOrCatalogReads(), [read], "busy click starts no retry");

  await discoveryResponse(
    page,
    catalogUrl,
    () =>
      route.fulfill({
        status: 503,
        json: { error: { code: "PLUGIN_DISCOVERY_UNAVAILABLE", message: "Transient failure." } },
      }),
    503,
  );
  await status.filter({ hasText: /plugin service is unavailable/i }).waitFor();
  assert.equal(await search.inputValue(), workspaceQuery);
  assert.ok(await retry.isEnabled());
  assert.deepEqual(writesOrCatalogReads(), [read], "failure waits for explicit retry");
  assert.ok(await hitsRetry(), "enabled button still covers the same point");
  assert.equal(busyLabel, "Load plugins");

  await discoveryResponse(page, catalogUrl, async () => {
    await page.mouse.down();
    await page.mouse.up();
  });
  await expectWorkspaceCatalog(dialog, search);
  await status.filter({ hasText: /^Page 1 · 1 plugin$/u }).waitFor();
  await settlePageRequests(page);
  assert.deepEqual(writesOrCatalogReads(), [read, read], "one retry and no writes");
});

async function openPendingCatalog(t: TestContext, configuredPlugin?: string) {
  const { fixture, namespace, agent, catalogPath, catalogUrl } = await catalogAgent(t);
  if (configuredPlugin) {
    const saved = record(
      await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        body: {
          configurationId: agent.configurationId,
          plugins: { [configuredPlugin]: { enabled: false } },
        },
      }),
    );
    assert.equal(saved.status, 200, "saved Agent plugin selection");
  }
  const { page } = await newPage(t, fixture, { browser });
  await page.clock.install();
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const capabilitiesUrl = `${catalogUrl}/capabilities`;
  const capabilities = await holdRequests(t, page, capabilitiesUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  assert.equal((await capabilities.requested)?.status(), 200, "saved Agent plugin capabilities");

  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const search = dialog.getByRole("searchbox", { name: "Search plugins" });
  // Keep observing the status when closing the dialog removes it from the accessibility tree.
  const checkingCatalog = page
    .locator("dialog.plugin-dialog .plugin-browser-status [role=status]")
    .filter({ hasText: "Checking plugin catalog availability…" });
  await configure.click();
  if (!configuredPlugin) {
    await checkingCatalog.waitFor({ state: "visible" });
  }

  async function releaseCapabilities() {
    await page.clock.pauseAt(Date.now() + 1000);
    const response = responseTo(page, "GET", capabilitiesUrl);
    capabilities.release();
    assert.equal((await response).status(), 200, "browser received plugin capabilities");
    await checkingCatalog.waitFor({ state: "detached" });
    await page.clock.runFor(400);
    await page.clock.resume();
    await settlePageRequests(page);
  }

  const catalogQueries = () =>
    pathRequests(requests, "POST", catalogPath).map(({ body }) => record(body).q);
  return { page, configure, dialog, search, catalogUrl, releaseCapabilities, catalogQueries };
}

async function openPendingConfiguredCatalog(t: TestContext) {
  const id = "occ-plugin:google@2.0.0";
  const picker = await openPendingCatalog(t, id);
  const { page, dialog, configure, catalogUrl, releaseCapabilities } = picker;
  const configured = dialog.getByRole("button", { name: "Configured plugins", exact: true });
  const filter = dialog.getByRole("searchbox", { name: "Filter configured plugins" });
  const row = dialog.getByRole("button", { name: id, exact: true });
  assert.equal(await configured.getAttribute("aria-pressed"), "true");
  await row.waitFor();

  async function reopen() {
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await configure.and(page.locator(":focus")).waitFor();
    await configure.click();
  }

  async function loadCatalog() {
    await discoveryResponse(page, catalogUrl, releaseCapabilities);
    // Both tabs show the enriched name. Wait for the redraw before checking which tab won.
    await dialog.getByRole("button", { name: "Google Workspace", exact: true }).waitFor();
  }

  return { ...picker, configured, filter, row, reopen, loadCatalog };
}

for (const action of ["typing", "clearing", "reopening"] as const) {
  test(`The configured plugin filter keeps focus across catalog arrival after ${action}`, async (t) => {
    const { page, configured, filter, reopen, loadCatalog, catalogQueries } =
      await openPendingConfiguredCatalog(t);
    await page.keyboard.type("goo");
    assert.equal(await filter.inputValue(), "goo");
    if (action === "clearing") {
      await filter.fill("");
    } else if (action === "reopening") {
      await reopen();
      await page.keyboard.press("End");
    }
    await loadCatalog();
    assert.equal(
      await configured.getAttribute("aria-pressed"),
      "true",
      "still filtering Configured",
    );
    assert.ok(
      await filter.and(page.locator(":focus")).count(),
      "the configured filter keeps focus",
    );
    await page.keyboard.type("gle");
    assert.equal(await filter.inputValue(), action === "clearing" ? "gle" : "google");
    await page.clock.fastForward(400);
    await settlePageRequests(page);
    assert.deepEqual(catalogQueries(), [undefined], "only the unfiltered metadata read runs");
  });
}

for (const reopenPicker of [false, true]) {
  test(`Configured plugin details survive catalog arrival${reopenPicker ? " after reopening" : ""}`, async (t) => {
    const { page, dialog, configured, row, reopen, loadCatalog } =
      await openPendingConfiguredCatalog(t);
    await row.click();
    if (reopenPicker) {
      await reopen();
    }
    await loadCatalog();
    assert.equal(await configured.getAttribute("aria-pressed"), "true", "still viewing Configured");
    const heading = dialog.getByRole("heading", { name: "Google Workspace", exact: true });
    assert.ok(await heading.isVisible(), "the configured plugin details gain the catalog name");
    if (!reopenPicker) {
      assert.ok(await heading.and(page.locator(":focus")).count(), "the heading keeps focus");
    }
  });
}

test("An untouched configured plugin picker still opens Available when the catalog arrives", async (t) => {
  const { dialog, loadCatalog } = await openPendingConfiguredCatalog(t);
  await loadCatalog();
  const available = dialog.getByRole("button", { name: "Available plugins", exact: true });
  assert.equal(await available.getAttribute("aria-pressed"), "true");
});

test("Choosing Available while checking the catalog keeps the first page", async (t) => {
  const { page, dialog, filter, releaseCapabilities, catalogQueries } =
    await openPendingConfiguredCatalog(t);
  await filter.fill("google");
  const available = dialog.getByRole("button", { name: "Available plugins", exact: true });
  await available.click();
  await page.clock.fastForward(400);
  await settlePageRequests(page);
  assert.deepEqual(catalogQueries(), [], "the picker waits for the capability reply");
  await releaseCapabilities();
  assert.deepEqual(catalogQueries(), [undefined], "the picker requests the first page once");
  await dialog.getByRole("button", { name: "Slack", exact: true }).waitFor();
  assert.equal(await available.getAttribute("aria-pressed"), "true");
});

test("Returning to Available does not restart a canceled first page", async (t) => {
  const { fixture, namespace, agent, path, page, catalogUrl, driver } =
    await savedCodexPluginFixture(t);
  driver.discoverCatalog = async () => ({ plugins: [], nextCursor: null });
  const requests = apiRequests(page, fixture.origin);
  await page.clock.install();
  // Keep the hosted reply in flight until switching to Configured cancels the read.
  const firstPage = await holdRequests(t, page, catalogUrl, { method: "POST", afterServer: true });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const configured = dialog.getByRole("button", { name: "Configured plugins", exact: true });
  const available = dialog.getByRole("button", { name: "Available plugins", exact: true });
  const load = dialog.getByRole("button", { name: "Load plugins" });
  assert.equal((await firstPage.requested)?.status(), 200);
  await Promise.all([
    page.waitForEvent("requestfailed", {
      predicate: (request) => request.url() === catalogUrl && request.method() === "POST",
    }),
    configured.click(),
  ]);
  await available.click();
  firstPage.release();
  await page.clock.fastForward(400);
  await settlePageRequests(page);
  assert.equal(
    pathRequests(requests, "POST", `${path}/plugins`).length,
    1,
    "returning does not repeat the canceled request",
  );
  assert.equal(await load.isEnabled(), true);
});

async function expectWorkspaceCatalog(dialog: Locator, search: Locator) {
  assert.equal(await search.inputValue(), workspaceQuery);
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Slack", exact: true }).count(), 0);
}

test("A closed plugin picker defers its pending search until reopened", async (t) => {
  const { page, configure, dialog, search, catalogUrl, releaseCapabilities, catalogQueries } =
    await openPendingCatalog(t);
  await search.fill(workspaceQuery);
  await dialog.getByRole("button", { name: "Done", exact: true }).press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await configure.and(page.locator(":focus")).waitFor();
  await releaseCapabilities();
  assert.deepEqual(catalogQueries(), [], "a closed picker does not request the catalog");

  const response = responseTo(page, "POST", catalogUrl);
  await configure.press("Enter");
  assert.equal((await response).status(), 200, "reopened picker catalog");
  await expectWorkspaceCatalog(dialog, search);
  await settlePageRequests(page);
  assert.deepEqual(catalogQueries(), [workspaceQuery], "the reopened picker searches once");
});

test("The plugin picker searches after switching back to Available while capabilities are pending", async (t) => {
  const { dialog, search, releaseCapabilities, catalogQueries } = await openPendingCatalog(t);
  assert.equal(
    await dialog.getByText(installationPolicyWarning, { exact: true }).count(),
    0,
    "checking availability does not establish that the installation lacks policy support",
  );
  assert.equal(
    await dialog.getByText(pluginJsonFallback, { exact: true }).count(),
    0,
    "the first pending render does not send the user to JSON",
  );
  assert.equal(await dialog.getByRole("button", { name: "Load plugins" }).isEnabled(), false);

  const configured = dialog.getByRole("button", { name: "Configured plugins", exact: true });
  const available = dialog.getByRole("button", { name: "Available plugins", exact: true });
  await configured.click();
  assert.equal(await configured.getAttribute("aria-pressed"), "true");
  await dialog
    .getByText("No plugins configured. Choose Available plugins to add one.", { exact: true })
    .waitFor();
  await available.click();
  assert.equal(await available.getAttribute("aria-pressed"), "true");
  await search.fill(workspaceQuery);
  assert.equal(await dialog.getByText(pluginJsonFallback, { exact: true }).count(), 0);
  assert.deepEqual(catalogQueries(), [], "a pending check does not request the catalog");

  // Inspect additions to catch guidance inserted and removed in the same response callback.
  const fallbackWrites = await dialog.locator(".plugin-list").evaluateHandle((list, fallback) => {
    let fallbackAdded = false;
    const observer = new globalThis.MutationObserver((records) => {
      fallbackAdded ||= records.some(({ addedNodes }) =>
        Array.from(addedNodes).some((node) => node.textContent === fallback),
      );
    });
    observer.observe(list, { childList: true });
    return () => {
      observer.disconnect();
      return fallbackAdded;
    };
  }, pluginJsonFallback);
  await releaseCapabilities();
  const fallbackAdded = await fallbackWrites.evaluate((finish) => finish());
  await fallbackWrites.dispose();
  assert.equal(fallbackAdded, false, "settling the healthy read never offers the JSON fallback");
  assert.deepEqual(catalogQueries(), [workspaceQuery], "the Available tab searches automatically");
  await expectWorkspaceCatalog(dialog, search);
});

async function savedCodexPluginFixture(
  t: TestContext,
  preset: "codex-pat" | "openai" = "codex-pat",
) {
  let state: PlatformStateStore | undefined;
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Hosted plugin discovery", {
    wrapState(current: PlatformStateStore) {
      state = current;
      return current;
    },
  });
  const native = controller(fixture);
  const { core, driver: secrets } = useInstallationSecretDriver(native);
  core.addNamespace(namespace.id);
  assert.ok(state);
  const instance = await native.activateTokenServiceInstance(
    "console-pat-tokens",
    crypto.randomUUID(),
  );
  const tokens = new OCCTokenServiceDriver(
    "console-pat-tokens",
    native.installation.id,
    secrets,
    instance,
    state,
  );
  native.registerDriver(tokens);
  native.selectDriver("token_service", tokens.id);
  const driver = new CodexPluginDriver();
  if (preset === "openai") {
    native.installPluginDrivers([new OCCPluginDriver()]);
  } else {
    native.registerDriver(driver);
    native.selectDriver("plugin", driver.id);
  }

  async function enroll(name: string) {
    const response = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/credential-sources`,
      {
        body: {
          name,
          type: "static",
          config: { provider_preset: preset },
          secret: preset === "codex-pat" ? "at-controlled-console-token" : "controlled-api-key",
        },
      },
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return entity(response.data);
  }

  const source = await enroll("Discovery token");
  const agent = await fixture.createAgent(
    namespace.id,
    "Discovery Agent",
    nativeValues("plugin-discovery", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    },
  );
  fixture.policy.identities.push({
    kind: "service_principal",
    id: agent.servicePrincipalId,
    namespaceId: namespace.id,
    agentId: agent.id,
  });

  function grantSource(sourceId: string) {
    grantRole(fixture.policy, agent.servicePrincipalId, {
      id: `hosted-discovery-${crypto.randomUUID()}`,
      namespaceId: namespace.id,
      permissions: { credential_source: ["operate"] },
      resource: { kind: "credential_source", id: sourceId },
    });
  }

  grantSource(source.id);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const catalogUrl = new URL(`${path}/plugins`, fixture.origin).href;
  const { page } = await newPage(t, fixture, { browser });
  return { fixture, namespace, driver, agent, source, enroll, grantSource, path, page, catalogUrl };
}

async function discoveryResponse(
  page: Page,
  url: string,
  action: () => Promise<void>,
  status = 200,
) {
  const [response] = await Promise.all([responseTo(page, "POST", url), action()]);
  assert.equal(response.status(), status);
  return response;
}

async function savedCodexImportFixture(t: TestContext) {
  const setup = await savedCodexPluginFixture(t, "openai");
  const native = controller(setup.fixture);
  const compute = createTestKubernetesComputeDriver("compute-codex-import");
  native.registerDriver(compute);
  native.selectDriver("compute", compute.id);
  return setup;
}

async function savedOpenClawImportFixture(t: TestContext) {
  const { fixture, namespace, agent } = await catalogAgent(t);
  const { page } = await newPage(t, fixture, { browser });
  return {
    fixture,
    namespace,
    agent,
    path: `/namespaces/${namespace.id}/agents/${agent.id}`,
    page,
  };
}

async function checkPublicMcpTools(t: TestContext, harness: "openclaw" | "codex") {
  const { fixture, namespace, agent, path, page } =
    harness === "openclaw" ? await savedOpenClawImportFixture(t) : await savedCodexImportFixture(t);
  const servers = {
    executable: false,
    mcpUrl: "https://docs.example.com/mcp",
    secondMcpUrl: "https://secondary.example.com/mcp",
    secondMcpName: "Team reports",
  };
  const archive = await importedPluginPackage(t, "readable marker", {
    ...servers,
    publicMcp: true,
  });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await configure.click();
  await dialog.getByRole("button", { name: "Slack", exact: true }).waitFor();
  // The initial capabilities predate this server. Refresh must supply its slots without a page reload.
  const digest = await publishPluginRelease(fixture, namespace.id, archive);
  const title = "import-probe";
  const id = "occ-plugin:import-probe@1.0.0";
  const plugin = dialog.getByRole("button", { name: title, exact: true });
  const probe = dialog.getByRole("checkbox", { name: "Use probe", exact: true });
  const secondary = dialog.getByRole("checkbox", { name: "Use Team reports", exact: true });
  const mode = dialog.getByRole("combobox", { name: "probe", exact: true });
  const load = dialog.getByRole("button", { name: "Load tools for " + title, exact: true });
  const search = dialog.getByRole("checkbox", {
    name: "search_docs enabled override",
    exact: true,
  });
  const read = dialog.getByRole("checkbox", { name: "read_page enabled override", exact: true });
  const detailsPath = `${path}/plugins/details`;
  const bodies = () => pathRequests(requests, "POST", detailsPath).map(({ body }) => body);
  const expected = { pluginId: id, managedConnection: { slot: "probe", sourceId: null } };
  // Keep publication, slot eligibility and Save real. Only the external tool list is simulated.
  const toolIds = ["search_docs", "read_page", "list_docs"];
  await page.route(fixture.origin + detailsPath, (route) =>
    route.fulfill({
      json: { data: { id, name: title, tools: toolIds.map((name) => ({ id: name, name })) } },
    }),
  );
  await dialog.getByRole("button", { name: "Load plugins", exact: true }).click();
  await plugin.click();
  await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
  await probe.check();
  assert.equal(await mode.inputValue(), "");
  assert.equal(await load.count(), 0);
  await mode.selectOption({ label: "Public (no credentials)" });
  assert.equal(await dialog.getByRole("button", { name: /Connect account/ }).count(), 0);
  assert.deepEqual(bodies(), []);
  await load.click();
  assert.equal(await search.isChecked(), false);
  assert.equal(await read.isChecked(), false);
  assert.deepEqual(bodies(), [expected]);
  await dialog.getByRole("button", { name: "Enable all", exact: true }).click();
  const filter = dialog.getByRole("searchbox", { name: "Filter tools" });
  await filter.fill("list_docs");
  await dialog.getByRole("button", { name: "Disable matching", exact: true }).click();
  await filter.clear();
  const row = dialog.locator('details.plugin-tool-row[data-tool="search_docs"]');
  await row.locator("summary").click();
  const approval = row.getByRole("combobox", { name: /approval/i });
  if (harness === "openclaw") {
    await approval.selectOption("all_actions");
  } else {
    assert.equal(await approval.isDisabled(), true);
  }
  await secondary.check();
  assert.equal(await accessibleDescription(secondary), "Needs an account");
  assert.ok(await probe.isChecked(), "public access keeps the first server selected");
  assert.equal(await search.count(), 0);
  assert.equal(await dialog.locator('option[value="public"]').count(), 0);
  await dialog.getByRole("button", { name: "Configure probe", exact: true }).click();
  await secondary.uncheck();
  assert.equal(await mode.inputValue(), "public");
  assert.equal(await search.isChecked(), true);
  assert.equal(await read.isChecked(), true);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, {
    [id]: {
      enabled: true,
      releaseSha256: digest,
      driverPolicy: {
        servers: {
          probe: {
            sourceId: null,
            tools: {
              search_docs: harness === "openclaw" ? { approval: "all_actions" } : {},
              read_page: {},
            },
          },
        },
      },
    },
  });
  await page.reload();
  await configure.click();
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await plugin.click();
  assert.ok(await probe.isChecked());
  assert.equal(await secondary.isChecked(), false);
  assert.equal(await mode.inputValue(), "public");
  assert.equal(await search.isChecked(), true);
  assert.equal(await read.isChecked(), true);
  assert.deepEqual(bodies(), [expected]);

  // The replacement requires a bearer credential. The saved public binding
  // still belongs to the old release until the owner chooses access again.
  const removed = await fixture.request(
    "DELETE",
    `/namespaces/${namespace.id}/plugin-releases/${digest}`,
  );
  assert.equal(removed.status, 204);
  const secured = await importedPluginPackage(t, "readable marker", servers);
  await publishPluginRelease(fixture, null, secured);
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "plugins").href);
  await configure.click();
  await plugin.click();
  assert.equal(await mode.inputValue(), "stale");
}

test("A saved Codex Agent discovers public MCP tools without credentials and grants only selected tools", (t) =>
  checkPublicMcpTools(t, "codex"));

test("A saved OpenClaw Agent discovers public MCP tools and keeps per-tool approval", (t) =>
  checkPublicMcpTools(t, "openclaw"));

test("A saved OpenAI API-key Source can select imported skills without browsing hosted Apps", async (t) => {
  const { fixture, namespace, agent, path, page, catalogUrl } = await savedCodexImportFixture(t);

  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const load = dialog.getByRole("button", { name: "Load plugins", exact: true });
  await dialog.getByRole("button", { name: "Slack", exact: true }).waitFor();

  const archiveBase64 = await importedPluginPackage(t, "readable marker", { executable: false });
  const digest = await publishPluginRelease(fixture, namespace.id, archiveBase64);
  await discoveryResponse(page, catalogUrl, () => load.click());
  const title = "import-probe";
  await dialog.getByRole("button", { name: title, exact: true }).click();
  await dialog.getByRole("button", { name: "Add " + title, exact: true }).click();
  assert.equal(await dialog.getByLabel("Filter tools").count(), 0);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  const id = "occ-plugin:import-probe@1.0.0";
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, {
    [id]: { enabled: true, releaseSha256: digest },
  });
  assert.deepEqual(
    pathRequests(requests, "POST", `${path}/plugins`).map(({ body }) => body),
    [{}, {}],
  );
  assert.deepEqual(pathRequests(requests, "POST", `${path}/plugins/details`), []);
});

test("Agent plugin discovery refuses mismatched details and retries the selected plugin", async (t) => {
  const { fixture, namespace, agent, path, page, catalogUrl } = await savedCodexPluginFixture(t);
  const detailsUrl = `${catalogUrl}/details`;
  const requests = apiRequests(page, fixture.origin);

  // Both catalog entries share a remote locator but have different canonical IDs.
  const remoteId = "shared-catalog-locator";
  const alpha = {
    id: "codex-plugin:alpha@openai-curated-remote",
    name: "Alpha",
    remoteId,
    tools: null,
  };
  const beta = { ...alpha, id: "codex-plugin:beta@openai-curated-remote", name: "Beta" };
  const alphaTool = { id: "app_alpha/search", name: "Find Alpha records", ownerId: "app_alpha" };
  const betaTool = { id: "app_beta/list", name: "List Beta documents", ownerId: "app_beta" };
  const meta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
  const catalog = { data: { plugins: [alpha, beta], nextCursor: null }, meta };
  let detail: PluginCatalogEntry = { ...beta, tools: [betaTool] };
  await page.route(catalogUrl, (route) => route.fulfill({ status: 200, json: catalog }));
  await page.route(detailsUrl, (route) =>
    route.fulfill({ status: 200, json: { data: detail, meta } }),
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const alphaRow = dialog.getByRole("button", { name: alpha.name, exact: true });
  const betaRow = dialog.getByRole("button", { name: beta.name, exact: true });
  const addAlpha = dialog.getByRole("button", { name: "Add Alpha", exact: true });
  const refusal = dialog.getByText(
    "The plugin service returned an unsupported response. Retry or contact your operator.",
    { exact: true },
  );
  const input = page.locator("#agent-plugins");

  async function loadDetails(control: Locator) {
    const reply = responseTo(page, "POST", detailsUrl);
    await control.click();
    const response = await reply;
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), { pluginId: remoteId });
    await dialog.getByText("Loading tools…", { exact: true }).waitFor({ state: "detached" });
  }

  await loadDetails(alphaRow);
  assert.deepEqual(
    [await alphaRow.count(), await betaRow.count()],
    [1, 1],
    "mismatched details must preserve both plugin rows",
  );
  assert.equal(await alphaRow.getAttribute("aria-current"), "true");
  assert.equal(await refusal.isVisible(), true);
  assert.equal(await addAlpha.isDisabled(), true);
  assert.equal(await dialog.getByText(betaTool.name, { exact: true }).count(), 0);
  assert.deepEqual(JSON.parse(await input.inputValue()), {});
  assert.equal(pathRequests(requests, "PATCH", path).length, 0);

  detail = { ...alpha, tools: [alphaTool] };
  await loadDetails(dialog.getByRole("button", { name: "Retry tools for Alpha", exact: true }));
  const alphaSummary = dialog.locator("summary").getByText(alphaTool.name, { exact: true });
  assert.equal(await alphaSummary.isVisible(), true);
  assert.equal(await refusal.count(), 0);
  assert.equal(await addAlpha.isEnabled(), true);
  await addAlpha.click();
  assert.deepEqual(JSON.parse(await input.inputValue()), { [alpha.id]: { enabled: true } });
});

const conflictDraft = '{\n  "codex-plugin:draft@openai-curated-remote": { "enabled": false }\n}';

async function savedPluginConflictFixture(t: TestContext) {
  const { fixture, namespace, agent, driver, source, enroll, grantSource, path, page, catalogUrl } =
    await savedCodexPluginFixture(t);
  const requests = apiRequests(page, fixture.origin);
  const input = page.locator("#agent-plugins");
  const approvers = page.getByLabel("Default plugin approvers mode", { exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const replacement = await enroll("Replacement token");
  grantSource(replacement.id);
  const entries = ["Alpha", "Beta"].map((name) => {
    const slug = name.toLowerCase();
    return {
      id: `codex-plugin:${slug}@openai-curated-remote`,
      name,
      remoteId: `remote-${slug}`,
      tools: null,
    };
  });
  let race: "catalog" | "details" | undefined;
  let holdNextDetails: (() => Promise<void>) | undefined;
  let rotated = false;
  let catalogCalls = 0;

  // Change the persisted binding during a provider read. The real API decides whether the
  // response is still current before the Console can use it.
  async function rotateDuring(read: "catalog" | "details") {
    if (race === read) {
      race = undefined;
      const { status } = await fixture.request("PATCH", path, {
        body: {
          configurationId: agent.configurationId,
          harnessAuth: { method: "credential_source", sourceId: replacement.id },
          credentialSources: [{ sourceId: replacement.id }],
        },
      });
      assert.equal(status, 200, "the competing update must replace the saved binding");
      rotated = true;
    }
  }

  driver.discoverCatalog = async () => {
    catalogCalls += 1;
    const plugins = rotated ? entries.filter(({ name }) => name === "Beta") : entries;
    await rotateDuring("catalog");
    return { plugins, nextCursor: null };
  };
  driver.getCatalogPlugin = async ({ pluginId }) => {
    const entry = entries.find(({ remoteId }) => remoteId === pluginId);
    assert.ok(entry, "details must use a known remote locator");
    const hold = holdNextDetails;
    holdNextDetails = undefined;
    const origin = rotated ? "Current" : "Original";
    const name = `${hold ? "Canceled" : origin} ${entry.name} tool`;
    await hold?.();
    await rotateDuring("details");
    return { ...entry, tools: [{ id: "app_hosted/search", name, ownerId: "app_hosted" }] };
  };

  async function readSavedSelections() {
    const response = await fixture.request("GET", path);
    assert.equal(response.status, 200);
    const { plugins, pluginApprovers } = responseData(response);
    return { plugins, pluginApprovers };
  }

  const savedSelections = await readSavedSelections();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await approvers.selectOption("none");
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  await input.fill(conflictDraft);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Alpha").waitFor();

  const isDiscoveryRead = ({ method, path: target }: (typeof requests)[number]) =>
    method === "POST" && (target === `${path}/plugins` || target === `${path}/plugins/details`);

  return {
    fixture,
    agent,
    source,
    grantSource,
    path,
    page,
    catalogUrl,
    dialog,
    button,
    catalogCalls: () => catalogCalls,
    tool: (name: string) => dialog.locator("summary").getByText(name, { exact: true }),
    loadCatalog: (status = 200) =>
      discoveryResponse(page, catalogUrl, () => button("Load plugins").click(), status),
    loadDetails: (label: string, status = 200) =>
      discoveryResponse(page, `${catalogUrl}/details`, () => button(label).click(), status),
    reads: () => requests.filter(isDiscoveryRead).map(({ body }) => body),
    holdNextDetails() {
      const started = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      t.after(() => released.resolve());
      holdNextDetails = () => {
        started.resolve();
        return released.promise;
      };
      return { started: started.promise, release: released.resolve };
    },
    rotateOn(read: "catalog" | "details") {
      race = read;
    },
    async checkDraft({ readSaved = true } = {}) {
      assert.equal(await input.inputValue(), conflictDraft);
      assert.equal(await approvers.inputValue(), "none");
      if (readSaved) {
        assert.deepEqual(await readSavedSelections(), savedSelections);
      }
      const writes = requests.filter(
        (request) =>
          /^(POST|PUT|PATCH|DELETE)$/.test(request.method) &&
          (request.path === path || request.path.startsWith(`${path}/`)) &&
          !isDiscoveryRead(request),
      );
      assert.deepEqual(writes, [], "discovery and recovery must not write the Agent");
    },
  };
}

async function conflictFeedback(response: Response, dialog: Locator) {
  const body = record(await response.json());
  const error = record(body.error);
  assert.equal(error.code, "RESOURCE_CONFLICT");
  const message = text(error.message);
  assert.equal(message, "The Agent's plugin credential or catalog changed. Refresh and retry.");
  const id = text(record(body.meta).requestId);
  assert.ok(id);
  assert.equal(response.headers()["x-request-id"], id);
  const feedback = dialog.getByText(`Request ID: ${id}`);
  await feedback.waitFor();
  const advice = await feedback.innerText();
  assert.ok(!advice.includes(message), "do not render server error detail as Console advice");
  return { advice, feedback };
}

test("Back keeps focus when saved plugin tools finish loading", async (t) => {
  const ui = await savedPluginConflictFixture(t);
  await ui.page.setViewportSize({ width: 1100, height: 844 });
  const back = ui.button("Back to plugins");
  const focused = (node: Element) => node === node.ownerDocument.activeElement;
  const held = ui.holdNextDetails();
  try {
    await ui.button("Alpha").click();
    await within(held.started, "the pending plugin details read");
    await ui.page.keyboard.press("Shift+Tab");
    assert.equal(await back.evaluate(focused), true);
    await discoveryResponse(ui.page, `${ui.catalogUrl}/details`, async () => held.release());
  } finally {
    held.release();
  }
  await ui.dialog.locator('details[data-tool="app_hosted/search"]').waitFor();
  assert.equal(await back.evaluate(focused), true, "Back remains focused after the tool response");
  await ui.page.keyboard.press("Enter");
  await ui.button("Alpha").waitFor();
  const search = ui.dialog.getByRole("searchbox", { name: "Search plugins" });
  assert.equal(await search.evaluate(focused), true);
  await ui.checkDraft();
});

async function heldSavedPluginTools(t: TestContext, result: "same" | "insert" | "omit" | "refuse") {
  const { fixture, namespace, agent, driver, page, path, catalogUrl } =
    await savedCodexPluginFixture(t);
  const entry = {
    id: "codex-plugin:alpha@openai-curated-remote",
    remoteId: "remote-alpha",
    name: "Alpha",
    tools: null,
  };
  const tool = { id: "app_hosted/search", name: "Search Alpha", ownerId: "app_hosted" };
  const other = { id: "app_hosted/list", name: "List Alpha", ownerId: "app_hosted" };
  driver.discoverCatalog = async () => ({ plugins: [entry], nextCursor: null });
  const tools = { same: [tool], insert: [other, tool], omit: [], refuse: [tool] };
  driver.getCatalogPlugin = async () => ({ ...entry, tools: tools[result] });
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    plugins: { [entry.id]: { enabled: true, tools: { [tool.id]: { enabled: true } } } },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const detailsUrl = `${catalogUrl}/details`;
  const held = await holdRequests(t, page, detailsUrl, {
    method: "POST",
    once: true,
    afterServer: true,
  });
  const plugin = dialog.getByRole("button", { name: entry.name, exact: true });
  await plugin.waitFor();
  if (result === "refuse") {
    restrict(fixture.policy, "update", "agent", {
      namespaceId: namespace.id,
      resourceId: agent.id,
    });
  }
  await plugin.click();
  const response = await within(held.requested, "the saved plugin details response");
  assert.equal(response?.status(), result === "refuse" ? 403 : 200);

  const row = dialog.locator(`details[data-tool="${tool.id}"]`);
  const summary = row.locator(":scope > summary");
  const savedToolName = summary.getByText(tool.id, { exact: true });
  await savedToolName.waitFor();
  return {
    fixture,
    page,
    path,
    dialog,
    row,
    summary,
    savedToolName,
    pluginId: entry.id,
    tool,
    other,
    detailsUrl,
    held,
  };
}

test("Bulk tool changes set explicit overrides and preserve the plugin default and tool approval", async (t) => {
  const { fixture, page, path, dialog, summary, pluginId, tool, other, detailsUrl, held } =
    await heldSavedPluginTools(t, "insert");
  await discoveryResponse(page, detailsUrl, async () => held.release());
  const search = dialog.getByLabel(`${tool.name} enabled override`, { exact: true });
  const list = dialog.getByLabel(`${other.name} enabled override`, { exact: true });
  const filter = dialog.getByRole("searchbox", { name: "Filter tools" });
  const action = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
  await dialog.getByLabel("Alpha tools enabled by default").selectOption("false");
  await summary.click();
  await dialog.getByLabel(`${tool.name} require approval for`).selectOption("all_actions");

  // Newly discovered List inherits the disabled default. A bulk edit must set its own override.
  assert.equal(await list.evaluate((node: HTMLInputElement) => node.indeterminate), true);
  await action("Enable all");
  assert.equal(await filter.evaluate((node) => node === document.activeElement), true);
  assert.equal(await list.isChecked(), true);
  await filter.fill("Search");
  await action("Disable matching");
  assert.equal(await search.isChecked(), false);
  await filter.clear();
  assert.equal(await list.isChecked(), true);
  await action("Disable all");
  await filter.fill("Search");
  await action("Enable matching");
  await action("Done");
  const saved = responseTo(page, "PATCH", new URL(path, fixture.origin).href);
  await page.getByRole("button", { name: "Save plugin selections" }).click();
  const response = await saved;
  assert.equal(response.status(), 200, await response.text());
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, {
    [pluginId]: {
      enabled: true,
      toolDefaults: { enabled: false },
      tools: {
        [tool.id]: { enabled: true, approval: "all_actions" },
        [other.id]: { enabled: false },
      },
    },
  });
});

test("Tool policy keeps keyboard focus when saved plugin tools finish loading", async (t) => {
  // The saved tool acquires a name and is no longer the first row.
  const { page, dialog, row, summary, tool, detailsUrl, held } = await heldSavedPluginTools(
    t,
    "insert",
  );
  await dialog.getByRole("searchbox", { name: "Filter tools" }).press("Tab");
  const focused = (node: Element) => node === node.ownerDocument.activeElement;
  assert.equal(await summary.evaluate(focused), true, "Tab reaches the saved tool");
  assert.equal(await row.getAttribute("open"), null);

  await discoveryResponse(page, detailsUrl, async () => held.release());
  await summary.getByText(tool.name, { exact: true }).waitFor();
  assert.equal(await summary.evaluate(focused), true, "Tool policy keeps focus");
  await page.keyboard.press("Enter");
  assert.equal(await row.getAttribute("open"), "", "Enter opens the same tool's policy");
});

function hasVisibleFocus(node: Element) {
  const { x, y, width, height } = node.getBoundingClientRect();
  return (
    node.matches(":focus-visible") &&
    node.ownerDocument.elementFromPoint(x + width / 2, y + height / 2) === node
  );
}

for (const moveToBack of [false, true]) {
  test(`Loading a saved plugin's name keeps keyboard focus on ${moveToBack ? "Back" : "Enable"}`, async (t) => {
    const { page, dialog, row, filter, catalogUrl, releaseCapabilities } =
      await openPendingConfiguredCatalog(t);
    if (moveToBack) {
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const catalog = await holdRequests(t, page, catalogUrl, {
      method: "POST",
      once: true,
      afterServer: true,
    });
    const id = "occ-plugin:google@2.0.0";
    const enable = (name: string) =>
      dialog.getByRole("checkbox", { name: `Enable ${name}`, exact: true });
    await row.click();
    await page.keyboard.press("Tab");
    assert.ok(await enable(id).evaluate(hasVisibleFocus), "Tab reaches the saved plugin checkbox");
    await page.keyboard.press("Space");
    assert.equal(await enable(id).isChecked(), false, "the saved ID has no release pin yet");

    await releaseCapabilities();
    assert.equal((await catalog.requested)?.status(), 200);
    assert.ok(
      await enable(id).evaluate(hasVisibleFocus),
      "still on Enable with the catalog in flight",
    );
    const back = dialog.getByRole("button", { name: "Back to plugins", exact: true });
    if (moveToBack) {
      await page.keyboard.press("Shift+Tab");
      assert.ok(await back.evaluate(hasVisibleFocus), "moved away before the name arrives");
    }
    await discoveryResponse(page, catalogUrl, async () => catalog.release());
    const renamed = enable("Google Workspace");
    assert.equal(await renamed.isChecked(), false);
    assert.ok(await (moveToBack ? back : renamed).evaluate(hasVisibleFocus));

    // Send Space to actual keyboard focus without moving it to the expected control.
    await page.keyboard.press("Space");
    assert.ok(moveToBack ? await filter.evaluate(hasVisibleFocus) : await renamed.isChecked());
    assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
      [id]: {
        enabled: !moveToBack,
        ...(!moveToBack && { releaseSha256: managedRelease(id)?.digest }),
      },
    });
  });
}

test("Saved tool checkbox keeps keyboard focus when its name loads", async (t) => {
  const { page, dialog, row, summary, pluginId, tool, other, detailsUrl, held } =
    await heldSavedPluginTools(t, "insert");
  const filter = dialog.getByRole("searchbox", { name: "Filter tools" });
  const checkbox = (name: string) =>
    row.getByRole("checkbox", { name: `${name} enabled override`, exact: true });

  await filter.fill("app_hosted");
  await page.keyboard.press("Tab");
  assert.equal(await summary.evaluate((node) => node.matches(":focus")), true);
  await page.keyboard.press("Tab");
  assert.equal(await checkbox(tool.id).isChecked(), true);
  assert.equal(
    await checkbox(tool.id).evaluate(hasVisibleFocus),
    true,
    "Tab reaches the saved checkbox",
  );

  await discoveryResponse(page, detailsUrl, async () => held.release());
  await summary.getByText(tool.name, { exact: true }).waitFor();
  assert.deepEqual(
    await dialog
      .locator("details[data-tool]:visible")
      .evaluateAll((rows) => rows.map((item) => item.getAttribute("data-tool"))),
    [other.id, tool.id],
  );
  assert.equal(await filter.inputValue(), "app_hosted");
  assert.equal(
    await checkbox(tool.name).evaluate(hasVisibleFocus),
    true,
    "The renamed checkbox keeps visible focus",
  );

  await page.keyboard.press("Space");
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    [pluginId]: { enabled: true, tools: { [tool.id]: { enabled: false } } },
  });
});

test("Saved tool enablement keeps keyboard focus when its name loads", async (t) => {
  const { page, path, dialog, row, summary, tool, other, detailsUrl, held } =
    await heldSavedPluginTools(t, "insert");
  const input = page.locator("#agent-plugins");
  const draft = await input.inputValue();
  const requests = apiRequests(page, new URL(detailsUrl).origin);
  const enabled = (name: string) =>
    row.getByRole("combobox", { name: `Enable ${name}`, exact: true });
  const checkbox = (name: string) =>
    row.getByRole("checkbox", { name: `${name} enabled override`, exact: true });

  await dialog.getByRole("searchbox", { name: "Filter tools" }).press("Tab");
  assert.equal(await summary.evaluate((node) => node.matches(":focus")), true);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await checkbox(tool.id).evaluate((node) => node.matches(":focus")), true);
  await page.keyboard.press("Tab");
  assert.equal(await enabled(tool.id).inputValue(), "true");
  assert.ok(
    await enabled(tool.id).evaluate(hasVisibleFocus),
    "Tab reaches the enablement selector",
  );

  await discoveryResponse(page, detailsUrl, async () => held.release());
  await summary.getByText(tool.name, { exact: true }).waitFor();
  assert.deepEqual(
    await dialog
      .locator("details[data-tool]:visible")
      .evaluateAll((rows) => rows.map((item) => item.getAttribute("data-tool"))),
    [other.id, tool.id],
  );
  assert.equal(await row.getAttribute("open"), "");
  assert.equal(await enabled(tool.name).inputValue(), "true");
  assert.ok(
    await enabled(tool.name).evaluate(hasVisibleFocus),
    "The renamed enablement selector keeps visible keyboard focus",
  );
  await page.keyboard.press("Shift+Tab");
  assert.equal(await checkbox(tool.name).evaluate((node) => node.matches(":focus")), true);
  await settlePageRequests(page);
  assert.equal(await input.inputValue(), draft);
  const writes = requests.filter(
    ({ method, path: target }) =>
      /^(POST|PUT|PATCH|DELETE)$/.test(method) &&
      (target === path || target.startsWith(`${path}/`)) &&
      !(method === "POST" && [`${path}/plugins`, `${path}/plugins/details`].includes(target)),
  );
  assert.deepEqual(writes, [], "keyboard navigation and discovery must not write the Agent");
});

test("Saved tool reviewer button keeps keyboard focus when the tool name loads", async (t) => {
  const { page, dialog, row, summary, tool, detailsUrl, held } = await heldSavedPluginTools(
    t,
    "insert",
  );
  const input = page.locator("#agent-plugins");
  const draft = await input.inputValue();
  const jump = row.getByRole("button", { name: "Set reviewer for all tools", exact: true });
  const reviewer = dialog.getByRole("combobox", { name: "Alpha default reviewer", exact: true });

  await summary.press("Enter");
  await row
    .getByRole("combobox", { name: `${tool.id} require approval for`, exact: true })
    .press("Tab");
  assert.ok(await jump.evaluate(hasVisibleFocus), "Tab reaches the saved tool's reviewer button");

  await discoveryResponse(page, detailsUrl, async () => held.release());
  await summary.getByText(tool.name, { exact: true }).waitFor();
  assert.ok(await jump.evaluate(hasVisibleFocus), "Focus stays on the same tool's reviewer button");

  await page.keyboard.press("Enter");
  assert.ok(
    await reviewer.evaluate(hasVisibleFocus),
    "Enter reaches the plugin's default reviewer",
  );
  assert.equal(await input.inputValue(), draft);
});

test("The first click toggles a saved plugin when tools load during the press", async (t) => {
  const { page, path, dialog, summary, pluginId, tool, detailsUrl, held } =
    await heldSavedPluginTools(t, "same");
  const enabled = dialog.getByRole("checkbox", { name: "Enable Alpha", exact: true });
  const requests = apiRequests(page, new URL(detailsUrl).origin);
  assert.equal(await enabled.isChecked(), true);
  await enabled.scrollIntoViewIfNeeded();
  const box = await enabled.boundingBox();
  assert.ok(box);
  const point = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
  const hit = () =>
    enabled.evaluate(
      (node, { x, y }) =>
        node.matches(":enabled:hover") && node.ownerDocument.elementFromPoint(x, y) === node,
      point,
    );
  // The same stationary click must still toggle the plugin across the tools redraw.
  await page.mouse.move(point.x, point.y);
  assert.ok(await hit(), "press over the enabled plugin checkbox");
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release());
    await summary.getByText(tool.name, { exact: true }).waitFor();
    await nextFrames(page);
    assert.ok(await hit(), "release over the same plugin's enabled checkbox");
  } finally {
    await page.mouse.up();
  }
  await settlePageRequests(page);
  assert.equal(pathRequests(requests, "PATCH", path).length, 0, "The draft edit must not save");
  assert.deepEqual(
    {
      checked: await enabled.isChecked(),
      plugins: record(JSON.parse(await page.locator("#agent-plugins").inputValue())),
    },
    {
      checked: false,
      plugins: { [pluginId]: { enabled: false, tools: { [tool.id]: { enabled: true } } } },
    },
    "The first release disables the plugin and keeps its saved tool override",
  );
});

test("The first click toggles a saved tool when its name loads during the press", async (t) => {
  const { page, row, pluginId, tool, detailsUrl, held } = await heldSavedPluginTools(t, "same");
  const checkbox = (name: string) =>
    row.getByRole("checkbox", { name: `${name} enabled override`, exact: true });
  const saved = checkbox(tool.id);
  const renamed = checkbox(tool.name);
  assert.equal(await saved.isChecked(), true);
  // The switch moves up when the loading message clears. Press where both positions overlap.
  await saved.hover();
  const box = await saved.boundingBox();
  assert.ok(box);
  const point = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + 4) };
  const hit = (control: Locator) =>
    control.evaluate(
      (node, { x, y }) =>
        node.matches(":enabled:hover") && node.ownerDocument.elementFromPoint(x, y) === node,
      point,
    );
  await page.mouse.move(point.x, point.y);
  assert.ok(await hit(saved), "press over the enabled saved switch");
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release());
    await renamed.waitFor();
    await nextFrames(page);
    assert.ok(await hit(renamed), "release over the same tool's enabled switch");
  } finally {
    await page.mouse.up();
  }
  assert.equal(await renamed.isChecked(), false);
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    [pluginId]: { enabled: true, tools: { [tool.id]: { enabled: false } } },
  });
  assert.equal(await row.getAttribute("open"), null);
});

test("Tool policy opens on mouse release when the saved tool name loads during the press", async (t) => {
  const { page, dialog, row, summary, savedToolName, pluginId, tool, detailsUrl, held } =
    await heldSavedPluginTools(t, "same");
  assert.equal(await row.getAttribute("open"), null);
  // Press inside the name. Its lower edge can move when the loading message clears.
  await savedToolName.hover({ position: { x: 8, y: 4 } });
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release());
    await summary.getByText(tool.name, { exact: true }).waitFor();
    await nextFrames(page);
    assert.ok(
      await summary.evaluate((node) => node.matches(":hover")),
      "the stationary pointer is still inside this disclosure",
    );
  } finally {
    await page.mouse.up();
  }
  assert.equal(await row.getAttribute("open"), "", "The first gesture opens the same tool");
  const enabled = row.getByLabel("Search Alpha enabled override", { exact: true });
  assert.equal(await enabled.isChecked(), true, "the loaded name describes the saved override");
  const filter = dialog.getByRole("searchbox", { name: "Filter tools" });
  await filter.fill("unrelated");
  assert.equal(await row.isVisible(), false);
  await filter.fill(tool.name);
  assert.equal(await row.isVisible(), true);

  // The checkbox still edits this tool in the draft after its label changes.
  await enabled.click();
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    [pluginId]: { enabled: true, tools: { [tool.id]: { enabled: false } } },
  });
});

for (const first of ["Alpha", "Beta"] as const) {
  test(`Tool policy opens when ${first} finishes first during the same Beta press`, async (t) => {
    const { fixture, namespace, agent, driver, page, catalogUrl } =
      await savedCodexPluginFixture(t);
    const alpha = {
      id: "codex-plugin:alpha@openai-curated-remote",
      remoteId: "remote-alpha",
      name: "Alpha",
      tools: null,
    };
    const beta = {
      id: "codex-plugin:beta@openai-curated-remote",
      remoteId: "remote-beta",
      name: "Beta",
      tools: null,
    };
    const tool = { id: "app_hosted/search", name: "Search Beta", ownerId: "app_hosted" };
    const alphaName = "Alpha with tools";
    driver.discoverCatalog = async () => ({ plugins: [alpha, beta], nextCursor: null });
    driver.getCatalogPlugin = async ({ pluginId }) => {
      if (pluginId === alpha.remoteId) {
        return { ...alpha, name: alphaName, tools: [] };
      }
      assert.equal(pluginId, beta.remoteId);
      return { ...beta, tools: [tool] };
    };
    await fixture.updateAgent(namespace.id, agent.id, {
      configurationId: agent.configurationId,
      plugins: { [beta.id]: { enabled: true, tools: { [tool.id]: { enabled: true } } } },
    });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
    await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
    const detailsUrl = `${catalogUrl}/details`;
    const holdDetails = () =>
      holdRequests(t, page, detailsUrl, { method: "POST", once: true, afterServer: true });
    const heldAlpha = await holdDetails();
    await dialog.getByRole("button", { name: alpha.name, exact: true }).click();
    assert.equal((await heldAlpha.requested)?.status(), 200);
    const heldBeta = await holdDetails();
    await dialog.getByRole("button", { name: beta.name, exact: true }).click();
    assert.equal((await heldBeta.requested)?.status(), 200);

    const row = pluginCard(dialog, beta.id).locator(`details[data-tool="${tool.id}"]`);
    const summary = row.locator(":scope > summary");
    await summary.getByText("Tool policy", { exact: true }).waitFor();
    assert.equal(await row.getAttribute("open"), null);

    // Each response has a visible result to wait for while the original press is held.
    const finish = {
      async Alpha() {
        const response = await discoveryResponse(page, detailsUrl, async () => heldAlpha.release());
        assert.deepEqual(response.request().postDataJSON(), { pluginId: alpha.remoteId });
        await dialog.getByRole("button", { name: alphaName, exact: true }).waitFor();
      },
      async Beta() {
        const response = await discoveryResponse(page, detailsUrl, async () => heldBeta.release());
        assert.deepEqual(response.request().postDataJSON(), { pluginId: beta.remoteId });
        await summary.getByText(tool.name, { exact: true }).waitFor();
      },
    };
    await summary.getByText(tool.id, { exact: true }).hover({ position: { x: 8, y: 4 } });
    await page.mouse.down();
    try {
      await finish[first]();
      await finish[first === "Alpha" ? "Beta" : "Alpha"]();
      assert.ok(
        await summary.evaluate((node) => node.matches(":hover")),
        "the stationary pointer is still inside the visible Beta disclosure",
      );
    } finally {
      await page.mouse.up();
    }
    assert.equal(await row.getAttribute("open"), "", "The first gesture opens the same Beta tool");
    const enabled = row.getByLabel("Search Beta enabled override", { exact: true });
    assert.equal(await enabled.isChecked(), true);
  });
}

test("Releasing a tool press over a newly discovered tool leaves both closed", async (t) => {
  const { page, dialog, row, savedToolName, other, detailsUrl, held } = await heldSavedPluginTools(
    t,
    "insert",
  );
  const otherRow = dialog.locator(`details[data-tool="${other.id}"]`);
  await savedToolName.hover();
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release());
    await otherRow.locator(":scope > summary").getByText(other.name, { exact: true }).hover();
  } finally {
    await page.mouse.up();
  }
  assert.equal(await row.getAttribute("open"), null, "Leaving the pressed disclosure cancels it");
  assert.equal(
    await otherRow.getAttribute("open"),
    null,
    "Releasing over another tool leaves it closed",
  );
});

test("A saved override does not inherit the press when discovery omits the tool", async (t) => {
  const { page, dialog, row, savedToolName, detailsUrl, held } = await heldSavedPluginTools(
    t,
    "omit",
  );
  await savedToolName.hover();
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release());
    await dialog.getByText("Loading tools…", { exact: true }).waitFor({ state: "detached" });
    // The saved ID still has a disclosure. Releasing over it must not activate it.
    await savedToolName.hover();
  } finally {
    await page.mouse.up();
  }
  assert.equal(await row.getAttribute("open"), null);
});

test("Refused discovery removes the pressed Tool policy and preserves the saved override", async (t) => {
  const { page, dialog, row, savedToolName, pluginId, tool, detailsUrl, held } =
    await heldSavedPluginTools(t, "refuse");
  await savedToolName.hover();
  await page.mouse.down();
  try {
    await discoveryResponse(page, detailsUrl, async () => held.release(), 403);
    await dialog.getByText(/Choose Load plugins to try again\./).waitFor();
    await row.waitFor({ state: "detached" });
  } finally {
    await page.mouse.up();
  }
  assert.equal(await dialog.locator("details.plugin-tool-row[open]").count(), 0);
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), {
    [pluginId]: { enabled: true, tools: { [tool.id]: { enabled: true } } },
  });
});

test("Saved plugin details conflict offers manual retry and keeps the draft", async (t) => {
  const ui = await savedPluginConflictFixture(t);
  await ui.loadDetails("Beta");
  await ui.tool("Original Beta tool").waitFor();
  await ui.button("Add Beta").click({ trial: true });

  ui.rotateOn("details");
  const { advice, feedback } = await conflictFeedback(
    await ui.loadDetails("Alpha", 409),
    ui.dialog,
  );
  assert.equal(await ui.button("Alpha").getAttribute("aria-current"), "true");
  assert.equal(await ui.button("Retry tools for Alpha").isEnabled(), true);
  assert.equal(await ui.button("Add Alpha").isDisabled(), true);
  assert.equal(await ui.tool("Original Alpha tool").count(), 0);

  // Reopening a warmed sibling must neither resurrect its old tools nor send a new read.
  await ui.button("Beta").click();
  const addBeta = ui.button("Add Beta");
  const staleBetaAdd = (await addBeta.isVisible()) && (await addBeta.isEnabled());
  const staleBetaTool = await ui.tool("Original Beta tool").isVisible();
  await ui.button("Alpha").click();
  await ui.checkDraft();
  const reads = [{}, { pluginId: "remote-beta" }, { pluginId: "remote-alpha" }];
  assert.deepEqual(ui.reads(), reads, "switching rows must not retry");

  assert.deepEqual([staleBetaAdd, staleBetaTool], [false, false], "a sibling must lose stale Add");
  assert.match(advice, /retry tools/i, "details conflict must give actionable retry advice");
  assert.doesNotMatch(advice, /check the credential/i);

  // Hold the real provider result until after the browser cancels the retry.
  const detailsUrl = `${ui.catalogUrl}/details`;
  const delivery = await holdRequests(t, ui.page, detailsUrl, {
    method: "POST",
    once: true,
    afterServer: true,
  });
  const retry = ui.button("Retry tools for Alpha");
  const provider = ui.holdNextDetails();
  const alphaRead = { pluginId: "remote-alpha" };
  const readsAfterCancel = [...reads, alphaRead];
  try {
    await retry.click();
    await within(provider.started, "the explicit Alpha retry");
    await ui.dialog.getByText("Loading tools…", { exact: true }).waitFor();
    assert.equal(await feedback.count(), 0, "hide the prior refusal while the retry is pending");
    const [request] = await Promise.all([
      ui.page.waitForEvent("requestfailed", {
        predicate: (failed) => failed.url() === detailsUrl && failed.method() === "POST",
      }),
      ui.button("Configured plugins").click(),
    ]);
    assert.deepEqual(request.postDataJSON(), alphaRead);
    await ui.button("Available plugins").click();
    await ui.button("Alpha").click();
    assert.equal(
      await feedback.isVisible(),
      true,
      "cancellation preserves the original request ID",
    );
    assert.equal(await retry.isEnabled(), true);
    assert.deepEqual(ui.reads(), readsAfterCancel, "reopening after cancellation must not retry");

    provider.release();
    const late = await delivery.requested;
    assert.ok(late);
    assert.equal(late.status(), 200);
    const lateTools = responseData(await late.json()).tools;
    assert.deepEqual(lateTools, [
      { id: "app_hosted/search", name: "Canceled Alpha tool", ownerId: "app_hosted" },
    ]);
    delivery.release();
    await nextFrames(ui.page);
    assert.equal(await ui.tool("Canceled Alpha tool").count(), 0);
    assert.equal(await feedback.isVisible(), true);
  } finally {
    provider.release();
    delivery.release();
  }

  await ui.loadDetails("Retry tools for Alpha");
  await ui.tool("Current Alpha tool").waitFor();
  assert.equal(await ui.tool("Canceled Alpha tool").count(), 0);
  await ui.button("Add Alpha").click({ trial: true });
  assert.equal(await feedback.count(), 0);
  await ui.checkDraft();
  assert.deepEqual(ui.reads(), [...readsAfterCancel, alphaRead]);
});

test("Saved plugin catalog conflict revokes previously loaded Add authority", async (t) => {
  const ui = await savedPluginConflictFixture(t);
  const search = ui.dialog.getByRole("searchbox", { name: "Search plugins" });
  const query = { q: "a" };
  await discoveryResponse(ui.page, ui.catalogUrl, () => search.fill(query.q));
  await ui.loadDetails("Alpha");
  await ui.tool("Original Alpha tool").waitFor();
  const addAlpha = ui.button("Add Alpha");
  await addAlpha.click({ trial: true });

  ui.rotateOn("catalog");
  const { advice, feedback } = await conflictFeedback(await ui.loadCatalog(409), ui.dialog);
  assert.equal(await ui.button("Load plugins").isEnabled(), true);
  assert.equal(await search.inputValue(), query.q);

  // Refresh closes the card. Try the user's path back to the warmed row before reloading.
  const alpha = ui.button("Alpha");
  if ((await alpha.isVisible()) && (await alpha.isEnabled())) {
    await alpha.click();
  }
  const staleAddEnabled = (await addAlpha.isVisible()) && (await addAlpha.isEnabled());
  if (staleAddEnabled) {
    await addAlpha.click({ trial: true });
  }
  assert.equal(
    staleAddEnabled,
    false,
    "the warmed row must lose stale Add before leaving Available",
  );
  const reads = [{}, query, { pluginId: "remote-alpha" }, query];
  await ui.checkDraft();
  assert.deepEqual(ui.reads(), reads, "no automatic discovery after refusal");
  assert.match(advice, /load plugins/i, "catalog conflict must give actionable reload advice");
  assert.doesNotMatch(advice, /check the credential/i);

  const configured = ui.button("Configured plugins");
  await configured.click();
  assert.equal(await configured.getAttribute("aria-pressed"), "true");
  await feedback.waitFor();
  assert.equal(await feedback.innerText(), advice);
  assert.equal(await ui.button("Load plugins").isEnabled(), true);
  await ui.checkDraft();
  assert.deepEqual(ui.reads(), reads, "switching to Configured must not retry");

  await ui.loadCatalog();
  await feedback.waitFor({ state: "hidden" });
  assert.equal(await configured.getAttribute("aria-pressed"), "true");
  const available = ui.button("Available plugins");
  await available.click();
  assert.equal(await available.getAttribute("aria-pressed"), "true");
  assert.equal(await search.inputValue(), query.q);
  assert.equal(await feedback.count(), 0);
  await ui.button("Beta").waitFor();
  assert.equal(await alpha.count(), 0, "the fresh catalog dropped Alpha");
  await ui.loadDetails("Beta");
  await ui.tool("Current Beta tool").waitFor();
  await ui.button("Add Beta").click({ trial: true });
  await ui.checkDraft();
  assert.deepEqual(ui.reads(), [...reads, query, { pluginId: "remote-beta" }]);
});

test("Unreadable Plugin selections JSON keeps tool details without claiming inheritance", async (t) => {
  const ui = await savedPluginConflictFixture(t);
  const { page, dialog } = ui;
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const input = page.getByLabel("Plugin selections JSON", { exact: true });
  const done = ui.button("Done");
  const tool = ui.tool("Original Alpha tool");
  const row = dialog.locator('details[data-tool="app_hosted/search"]');
  const enablement = row.getByLabel("Enable Original Alpha tool", { exact: true });
  const override = row.getByText("Overrides", { exact: true });

  await ui.loadDetails("Alpha");
  await tool.waitFor();
  await ui.button("Add Alpha").click();
  await tool.click();
  await enablement.selectOption("false");
  await override.waitFor();
  const draft = await input.inputValue();
  const filter = dialog.getByRole("searchbox", { name: "Filter tools", exact: true });
  const toolTotal = dialog.getByRole("heading", { name: "Tools (1)", exact: true });
  const noMatchesGuidance = "No matching tools. Change or clear the filter.";
  const noMatches = dialog.getByRole("status").filter({ hasText: noMatchesGuidance });
  const readsBeforeFilter = ui.reads();
  const filterTop = () => filter.evaluate((node) => node.getBoundingClientRect().top);

  await row.locator("summary").focus();
  await page.keyboard.press("Shift+Tab");
  assert.equal(await filter.evaluate((node) => node === node.ownerDocument.activeElement), true);
  await page.keyboard.type("Alpha");
  assert.equal(await filter.inputValue(), "Alpha");
  await tool.waitFor();
  assert.equal(await row.evaluate((node) => node.hasAttribute("open")), true);
  await nextFrames(page);
  const topBeforeNoMatches = await filterTop();
  await page.keyboard.press("z");
  assert.equal(
    await filter.evaluate((node) => node === node.ownerDocument.activeElement),
    true,
    "The filter keeps focus when the last tool disappears",
  );
  await tool.waitFor({ state: "hidden" });
  assert.equal(await toolTotal.isVisible(), true);
  assert.equal(await noMatches.count(), 1, "The tool filter exposes one no-match status");
  assert.equal(await noMatches.isVisible(), true);
  assert.equal(await noMatches.innerText(), noMatchesGuidance);
  await nextFrames(page);
  assert.equal(
    Math.abs((await filterTop()) - topBeforeNoMatches) <= 1,
    true,
    "The keyboard-focused tool filter keeps its viewport position when the last match disappears",
  );
  // Put the message at the bottom of the pane. The returning tool title needs more room.
  await noMatches.evaluate((node) => node.scrollIntoView({ block: "end" }));
  const pane = await dialog.locator(".plugin-detail").boundingBox();
  const message = await noMatches.boundingBox();
  assert.ok(pane && message);
  const paneBottom = pane.y + pane.height;
  assert.ok(
    Math.abs(message.y + message.height - paneBottom) <= 1,
    "The message starts at the bottom of the pane",
  );
  await page.keyboard.press("Backspace");
  assert.equal(await filter.inputValue(), "Alpha");
  await tool.waitFor();
  await noMatches.waitFor({ state: "hidden" });
  await nextFrames(page);
  const field = await filter.boundingBox();
  const title = await tool.boundingBox();
  assert.ok(field && title);
  assert.equal(
    field.y >= pane.y && title.y + title.height <= paneBottom,
    true,
    "Backspace reveals the returning tool title without hiding the filter",
  );
  await page.keyboard.press("z");
  await noMatches.waitFor();
  assert.deepEqual(ui.reads(), readsBeforeFilter);

  // Repair guidance should preserve catalog browsing while the override is unreadable.
  await done.click();
  await input.press("Control+End");
  await page.keyboard.press("Backspace");
  assert.equal(await input.inputValue(), draft.slice(0, -1));
  await configure.click();
  assert.equal(
    await dialog.getByRole("alert").textContent(),
    `Invalid JSON at line ${draft.split("\n").length}, column 1. Enter a valid JSON object. Your JSON has been kept.`,
  );
  assert.equal(await filter.isEnabled(), true, "Tool search stays available during repair");
  assert.equal(await filter.inputValue(), "Alphaz");
  await tool.waitFor({ state: "hidden" });
  assert.equal(await toolTotal.isVisible(), true);
  await noMatches.waitFor();

  const readsBeforeClear = ui.reads();
  await filter.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  assert.equal(await filter.inputValue(), "");
  await tool.waitFor();
  await noMatches.waitFor({ state: "hidden" });
  assert.equal(await filter.evaluate((node) => node === node.ownerDocument.activeElement), true);
  assert.deepEqual(ui.reads(), readsBeforeClear);

  assert.equal(
    await row.locator(".badge").count(),
    0,
    "Malformed Plugin JSON falsely shows inherited tool policy",
  );
  assert.equal(await row.locator("input, select, button").count(), 0);
  if (!(await row.evaluate((node) => node.hasAttribute("open")))) {
    await tool.click();
  }
  await row.getByText("Provided by app_hosted", { exact: true }).waitFor();

  await done.click();
  await input.press("Control+End");
  await page.keyboard.insertText("}");
  await configure.click();
  await override.waitFor();
  await enablement.waitFor();
  assert.equal(await enablement.inputValue(), "false");
  await done.click();
  assert.equal(await input.inputValue(), draft);
  await input.fill(conflictDraft);
  await ui.checkDraft();
});

const googlePluginId = "occ-plugin:google@2.0.0";
const slackPluginId = "occ-plugin:slack@1.0.1";
const managedTool = "Controlled Slack tool";
const accessDenied = { status: 403, code: "FORBIDDEN" } as const;
const agentDeleting = { status: 409, code: "AGENT_DELETING" } as const;

async function refusedDiscovery(response: Pick<Response, "json" | "headers">, code: string) {
  const body = record(await within(response.json(), `the ${code} response body`));
  const error = record(body.error);
  assert.equal(error.code, code);
  const id = text(record(body.meta).requestId);
  assert.match(id, /^req_/);
  assert.equal(response.headers()["x-request-id"], id);
  const message = text(error.message);
  assert.ok(message.length > 0);
  return { id, message };
}

type DiscoveryRefusal = Awaited<ReturnType<typeof refusedDiscovery>>;

function pluginRow(dialog: Locator, id: string) {
  return dialog.locator(`[data-plugin-id="${id}"] .plugin-list-item`);
}

function pluginCard(dialog: Locator, id: string) {
  return dialog.locator(`[data-plugin="${id}"]`);
}

async function expectRetiredPlugin(page: Page, dialog: Locator, id: string, name: string) {
  // Check the warmed row before waiting for new guidance, so the baseline fails on stale Add.
  await within(nextFrames(page), "the plugin refusal to render");
  const row = pluginRow(dialog, id);
  if ((await row.isVisible()) && (await row.getAttribute("aria-current")) !== "true") {
    await row.click();
  }
  const add = pluginCard(dialog, id).getByRole("button", { name: `Add ${name}`, exact: true });
  assert.equal((await add.isVisible()) && (await add.isEnabled()), false, `stale Add for ${name}`);
  assert.equal(await row.count(), 0, `${name} must be retired from Available plugins`);
}

function discoveryNotice(dialog: Locator, refusal: DiscoveryRefusal, guidance: string) {
  return dialog
    .getByRole("status", { includeHidden: true })
    .filter({ hasText: guidance })
    .filter({ hasText: `Request ID: ${refusal.id}` });
}

async function expectDiscoveryNotice(dialog: Locator, refusal: DiscoveryRefusal, guidance: string) {
  await discoveryNotice(dialog, refusal, guidance).waitFor();
  assert.equal(await dialog.getByText(refusal.message).count(), 0);
}

const deletionAdvice = "Plugin discovery is unavailable while this Agent is being deleted.";
const hostedAccessAdvice =
  "Check Agent edit access. Hosted browsing also requires that both you and this Agent can use its bound credential. Saved selections can still be edited.";
const managedAccessAdvice =
  "Tool discovery requires Agent edit access and permission to use the selected credential.";

for (const read of ["catalog", "hosted details"] as const) {
  for (const { status, code } of [accessDenied, agentDeleting]) {
    test(`Saved ${read} retires cached plugins on ${code}`, async (t) => {
      const ui = await savedPluginConflictFixture(t);
      const { fixture, agent, source, grantSource, page, dialog } = ui;
      const betaId = "codex-plugin:beta@openai-curated-remote";
      const search = dialog.getByRole("searchbox", { name: "Search plugins" });
      const query = { q: "a" };
      const betaRead = { pluginId: "remote-beta" };
      await discoveryResponse(page, ui.catalogUrl, () => search.fill(query.q));
      await ui.loadDetails("Beta");
      await ui.tool("Original Beta tool").waitFor();
      const betaHeading = pluginCard(dialog, betaId).getByRole("heading", { level: 3 });
      assert.equal(await betaHeading.evaluate((node) => node === document.activeElement), true);
      await ui.button("Add Beta").click({ trial: true });

      if (status === 403) {
        const index = fixture.policy.bindings.findIndex(
          (binding) =>
            binding.subjectId === agent.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === source.id,
        );
        assert.ok(index >= 0, "the Agent must start with the credential grant");
        fixture.policy.bindings.splice(index, 1);
      } else {
        assert.equal((await fixture.request("DELETE", ui.path)).status, 202);
      }
      const alphaCard = pluginCard(dialog, "codex-plugin:alpha@openai-curated-remote");
      const loading = alphaCard.getByText("Loading tools…", { exact: true });
      let response: Response;
      if (read === "catalog") {
        response = await ui.loadCatalog(status);
      } else {
        const detailsUrl = `${ui.catalogUrl}/details`;
        const delivery = await holdRequests(t, page, detailsUrl, {
          once: true,
          method: "POST",
          afterServer: true,
        });
        try {
          await ui.button("Alpha").click();
          await loading.waitFor();
          const captured = await within(delivery.requested, "the Controller's hosted refusal");
          assert.ok(captured);
          assert.equal(captured.status(), status);
          const heading = alphaCard.getByRole("heading", { level: 3 });
          assert.equal(await heading.evaluate((node) => node === document.activeElement), true);
          const reply = responseTo(page, "POST", detailsUrl);
          delivery.release();
          response = await reply;
          assert.equal(response.status(), status);
          await loading.waitFor({ state: "detached" });
        } finally {
          delivery.release();
        }
      }

      const refusal = await refusedDiscovery(response, code);
      const guidance = status === 403 ? hostedAccessAdvice : deletionAdvice;
      const notice = discoveryNotice(dialog, refusal, guidance);
      // Capture focus before the stale-Add check can select a surviving Beta row.
      const refusalHasFocus =
        read === "hosted details" &&
        (await notice.evaluateAll((nodes) =>
          nodes.some((node) => node === document.activeElement),
        ));
      await expectRetiredPlugin(page, dialog, betaId, "Beta");
      await expectDiscoveryNotice(dialog, refusal, guidance);
      if (read === "hosted details") {
        assert.equal(
          refusalHasFocus,
          true,
          "the current refusal takes the retired heading's focus",
        );
      }
      assert.equal(await ui.tool("Original Beta tool").count(), 0);
      assert.equal(await search.inputValue(), query.q);
      await ui.checkDraft({ readSaved: status === 403 });
      const reads = [
        {},
        query,
        betaRead,
        read === "catalog" ? query : { pluginId: "remote-alpha" },
      ];
      assert.deepEqual(ui.reads(), reads);
      assert.equal(ui.catalogCalls(), 2, "a refused catalog must not reach the Plugin Driver");

      if (status === 403) {
        grantSource(source.id);
        await ui.loadCatalog();
        await ui.button("Beta").waitFor();
        assert.equal(await ui.tool("Original Beta tool").count(), 0);
        await ui.loadDetails("Beta");
        await ui.tool("Original Beta tool").waitFor();
        await ui.button("Add Beta").click({ trial: true });
        assert.deepEqual(ui.reads(), [...reads, query, betaRead]);
        await ui.checkDraft();
      } else {
        const load = ui.button("Load plugins");
        assert.equal((await load.isVisible()) && (await load.isEnabled()), false);
      }
    });
  }
}

async function managedSlackPluginFixture(
  t: TestContext,
  withSibling = false,
  stateOwnedIAM = false,
) {
  let state: PlatformStateStore | undefined;
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "MCP tool approval", {
      stateOwnedIAM,
      wrapState(current: PlatformStateStore) {
        state = current;
        return current;
      },
    });
  const namespace = entity(namespaceValue);
  const native = controller(fixture);
  const { core, driver } = useInstallationSecretDriver(native);
  core.addNamespace(namespace.id);
  assert.ok(state);
  const instance = await native.activateTokenServiceInstance(
    "console-mcp-tokens",
    crypto.randomUUID(),
  );
  const tokens = new OCCTokenServiceDriver(
    "console-mcp-tokens",
    native.installation.id,
    driver,
    instance,
    state,
  );
  native.registerDriver(tokens);
  native.selectDriver("token_service", tokens.id);
  const pluginDriver = new OCCPluginDriver();
  native.registerDriver(pluginDriver);
  native.selectDriver("plugin", pluginDriver.id);
  const compute = createTestKubernetesComputeDriver("compute-mcp");
  native.registerDriver(compute);
  native.selectDriver("compute", compute.id);

  // Each eligible account is admitted through the ordinary Source API and pins the Slack destination.
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Slack bearer",
      mode: "static",
      destinations: [{ methods: ["POST"], host: "mcp.slack.com", port: 443, path: "/mcp" }],
    },
  });
  assert.equal(template.status, 201);
  const templateId = entity(template.data).id;
  async function enroll(name: string) {
    const result = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
      body: {
        name,
        type: "static",
        connectionTemplateId: templateId,
        secret: crypto.randomUUID(),
      },
    });
    assert.equal(result.status, 201);
    return entity(result.data).id;
  }
  const sourceId = await enroll("Controlled account");
  const siblingId = withSibling ? await enroll("Independent account") : undefined;
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "MCP Agent", nativeValues("mcp"), {
      executionMode: "dedicated",
      harnessAuth: null,
    }),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  return { fixture, namespace, agent, path, sourceId, siblingId, pluginDriver, enroll, state };
}

function managedDetailsBody(sourceId: string) {
  return { pluginId: slackPluginId, managedConnection: { slot: "account", sourceId } };
}

function accountSlot(body: unknown) {
  const slots: unknown = responseData(body).credentialSlots;
  assert.ok(Array.isArray(slots));
  const slot = slots
    .map(record)
    .find(({ pluginId, id }) => pluginId === slackPluginId && id === "account");
  assert.ok(slot);
  assert.equal(slot.toolDiscovery, true);
  assert.ok(Array.isArray(slot.sources));
  return { slot, sources: slot.sources.map(record) };
}

async function managedAccessBrowser(t: TestContext) {
  const { fixture, namespace, agent, pluginDriver, path, sourceId, siblingId } =
    await managedSlackPluginFixture(t, true);
  assert.ok(siblingId);
  const principalId = text(record(agent).servicePrincipalId);
  fixture.policy.identities.push({
    kind: "service_principal",
    id: principalId,
    namespaceId: namespace.id,
    agentId: agent.id,
  });
  function grantAccount(id: string) {
    return grantRole(fixture.policy, principalId, {
      id: `managed-discovery-${id}`,
      namespaceId: namespace.id,
      permissions: { credential_source: ["operate"] },
      resource: { kind: "credential_source", id },
    }).binding;
  }
  grantAccount(sourceId);
  grantAccount(siblingId);
  pluginDriver.getCatalogPlugin = async () =>
    assert.fail("An IAM refusal reached the Plugin Driver");

  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  const catalogUrl = new URL(`${path}/plugins`, fixture.origin).href;
  const detailsUrl = `${catalogUrl}/details`;
  const capabilitiesUrl = `${catalogUrl}/capabilities`;
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const account = dialog.getByRole("combobox", { name: "Slack user account", exact: true });
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const input = page.locator("#agent-plugins");
  const approvers = page.getByLabel("Default plugin approvers mode", { exact: true });
  const initialCapabilities = responseTo(page, "GET", capabilitiesUrl);
  const initialCatalog = responseTo(page, "POST", catalogUrl);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  const capabilities = await initialCapabilities;
  assert.equal(capabilities.status(), 200);
  const { sources } = accountSlot(await capabilities.json());
  assert.deepEqual(new Set(sources.map(({ id }) => id)), new Set([sourceId, siblingId]));
  await approvers.selectOption("none");
  await configure.click();
  const catalog = await initialCatalog;
  assert.equal(catalog.status(), 200);
  const entries: unknown = responseData(await catalog.json()).plugins;
  assert.ok(Array.isArray(entries));
  const slack = entries.map(record).find(({ id }) => id === slackPluginId);
  assert.ok(slack);
  await button("Google Workspace").click();
  await button("Add Google Workspace").click({ trial: true });
  await button("Slack").click();
  await button("Add Slack").click();
  await account.selectOption(sourceId);
  const draft = await input.inputValue();
  const selection = record(record(JSON.parse(draft))[slackPluginId]);
  assert.deepEqual(slackServer(selection), { sourceId, tools: {} });

  const isDiscovery = ({ method, path: target }: (typeof requests)[number]) =>
    method === "POST" && [`${path}/plugins`, `${path}/plugins/details`].includes(target);

  return {
    fixture,
    namespace,
    agent,
    page,
    dialog,
    button,
    account,
    input,
    approvers,
    sourceId,
    siblingId,
    path,
    capabilitiesUrl,
    detailsUrl,
    catalogUrl,
    draft,
    loadTools: button("Load tools for Slack"),
    tool: dialog.locator("summary").getByText(managedTool, { exact: true }),
    toolReply: {
      data: {
        ...slack,
        tools: [{ id: "slack_search_public", name: managedTool, ownerId: slackPluginId }],
      },
      meta: { requestId: "req_00000000-0000-4000-8000-000000000501" },
    },
    denyAgent: (action: "read" | "update") =>
      restrict(fixture.policy, action, "agent", {
        namespaceId: namespace.id,
        resourceId: agent.id,
      }),
    denySource: (id: string) =>
      restrict(fixture.policy, "operate", "credential_source", {
        namespaceId: namespace.id,
        resourceId: id,
      }),
    denySourceRead: (id: string) =>
      restrict(fixture.policy, "read", "credential_source", {
        namespaceId: namespace.id,
        resourceId: id,
      }),
    async checkDraft(expected = draft) {
      assert.equal(await input.inputValue(), expected);
      assert.equal(await approvers.inputValue(), "none");
    },
    rechecks: () => pathRequests(requests, "GET", `${path}/plugins/capabilities`).length - 1,
    reads: () => requests.filter(isDiscovery).map(({ body }) => body),
    checkNoWrites() {
      const writes = requests.filter(
        (request) =>
          /^(POST|PUT|PATCH|DELETE)$/.test(request.method) &&
          (request.path === path || request.path.startsWith(`${path}/`)) &&
          !isDiscovery(request),
      );
      assert.deepEqual(writes, [], "plugin discovery must not write the Agent");
    },
  };
}

type ManagedAccessBrowser = Awaited<ReturnType<typeof managedAccessBrowser>>;

async function expectManagedBlocked(
  ui: ManagedAccessBrowser,
  refusal: DiscoveryRefusal,
  guidance = managedAccessAdvice,
) {
  await ui.button("Available plugins").click();
  await expectRetiredPlugin(ui.page, ui.dialog, googlePluginId, "Google Workspace");
  const load = ui.button("Load plugins");
  assert.equal(
    (await load.isVisible()) && (await load.isEnabled()),
    false,
    "catalog reload must stay blocked",
  );
  await expectDiscoveryNotice(ui.dialog, refusal, guidance);
  await ui.button("Configured plugins").click();
  // The fallback row is still selectable. Its display label changes when the catalog is retired.
  await pluginRow(ui.dialog, slackPluginId).click();
  const card = pluginCard(ui.dialog, slackPluginId);
  await card.waitFor();
  const actions = await card.getByRole("button", { name: /^(Add |Load tools|Retry tools)/ }).all();
  for (const action of actions) {
    assert.equal(await action.isEnabled(), false);
  }
  assert.equal(await ui.tool.count(), 0);
  await expectDiscoveryNotice(ui.dialog, refusal, guidance);
  await ui.button("Available plugins").click();
}

async function recheckManaged(
  ui: ManagedAccessBrowser,
  status: number,
  activate = () => ui.button("Recheck access").click(),
) {
  const [response] = await Promise.all([
    responseTo(ui.page, "GET", ui.capabilitiesUrl),
    activate(),
  ]);
  assert.equal(response.status(), status);
  if (status !== 401) {
    await ui.button("Checking access…").waitFor({ state: "hidden" });
  }
  return response;
}

async function expectAccounts(response: Response, expected: string[]) {
  const { sources } = accountSlot(await response.json());
  assert.deepEqual(
    sources.map(({ id }) => id),
    expected,
  );
}

async function loadFreshManaged(ui: ManagedAccessBrowser, offered: string[]) {
  assert.equal(
    await pluginRow(ui.dialog, googlePluginId).count(),
    0,
    "a GET cannot repopulate the catalog",
  );
  await discoveryResponse(ui.page, ui.catalogUrl, () => ui.button("Load plugins").click());
  await ui.button("Google Workspace").click();
  await ui.button("Add Google Workspace").click({ trial: true });
  await ui.button("Slack").click();
  assert.equal(await ui.tool.count(), 0, "the catalog cannot restore cached tools");
  const choices = await ui.account
    .locator("option:enabled")
    .evaluateAll((options: HTMLOptionElement[]) =>
      options.map(({ value }) => value).filter(Boolean),
    );
  assert.deepEqual(choices, offered);
}

async function loadManagedTools(ui: ManagedAccessBrowser, sourceId: string) {
  // The browser consumes a controlled success without contacting the MCP provider.
  await ui.page.route(
    ui.detailsUrl,
    (route) => route.fulfill({ status: 200, json: ui.toolReply }),
    { times: 1 },
  );
  const response = await discoveryResponse(ui.page, ui.detailsUrl, () => ui.loadTools.click());
  assert.deepEqual(response.request().postDataJSON(), managedDetailsBody(sourceId));
  await ui.tool.waitFor();
}

function slackServer(selection: unknown) {
  return record(record(record(record(selection).driverPolicy).servers).account);
}

test("Loading managed MCP tools leaves access empty until a tool is explicitly selected", async (t) => {
  const ui = await managedAccessBrowser(t);
  await loadManagedTools(ui, ui.sourceId);
  // Discovery lists tools; it does not grant the Agent access to newly advertised tools.
  await ui.checkDraft();
  await ui.tool.click();
  const enabled = ui.dialog.getByLabel(`${managedTool} enabled override`, { exact: true });
  assert.equal(await enabled.isChecked(), false);
  await enabled.check();
  const selected = record(record(JSON.parse(await ui.input.inputValue()))[slackPluginId]);
  assert.deepEqual(slackServer(selected).tools, { slack_search_public: {} });

  await ui.button("Done").click();
  const saved = responseTo(ui.page, "PATCH", new URL(ui.path, ui.fixture.origin).href);
  await ui.page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  assert.equal((await saved).status(), 200);
  const persisted = responseData(await ui.fixture.request("GET", ui.path));
  assert.deepEqual(slackServer(record(persisted.plugins)[slackPluginId]).tools, {
    slack_search_public: {},
  });
});

async function refuseManaged(ui: ManagedAccessBrowser) {
  const response = await discoveryResponse(ui.page, ui.detailsUrl, () => ui.loadTools.click(), 403);
  assert.deepEqual(response.request().postDataJSON(), managedDetailsBody(ui.sourceId));
  return refusedDiscovery(response, accessDenied.code);
}

for (const loss of [
  "Agent read",
  "Agent update",
  "caller source",
  "caller source and Agent read",
] as const) {
  test(`Saved managed discovery rechecks after ${loss} loss`, async (t) => {
    const ui = await managedAccessBrowser(t);
    const { fixture, sourceId, siblingId } = ui;
    const action = loss.includes("read") ? "read" : loss === "Agent update" ? "update" : null;
    const sourceLoss = !action && loss.includes("source");
    if (action) {
      ui.denyAgent(action);
    }
    if (loss.startsWith("caller source")) {
      ui.denySource(sourceId);
      ui.denySourceRead(sourceId);
    }
    const refusal = await refuseManaged(ui);
    const audit = fixture.auditSink.events.findLast(
      (event) => event.kind === "authorization_denial" && event.requestId === refusal.id,
    )?.authorization;
    assert.equal(audit?.resource.kind, sourceLoss ? "credential_source" : "agent");
    assert.equal(audit?.resource.id, sourceLoss ? sourceId : ui.agent.id);
    assert.equal(audit?.action, sourceLoss ? "operate" : action);
    await expectManagedBlocked(ui, refusal);
    assert.equal(ui.rechecks(), 0, "the refusal must not trigger an automatic recheck");

    const recheck = ui.button("Recheck access");
    const staleRecheck = await recheck.elementHandle();
    const checked = await recheckManaged(ui, action ? 403 : 200, async () => {
      await recheck.focus();
      await ui.page.keyboard.press("Enter");
    });
    assert.deepEqual(
      ui.reads(),
      [{}, managedDetailsBody(sourceId)],
      "the GET must not replay a POST",
    );
    if (action) {
      await refusedDiscovery(checked, accessDenied.code);
      await expectManagedBlocked(ui, refusal);
      await ui.checkDraft();
    } else {
      await expectAccounts(checked, [siblingId]);
      assert.equal(await recheck.isVisible(), false);
      const recovered = ui.dialog.getByRole("status").filter({ hasText: "Access rechecked." });
      await recovered.waitFor();
      assert.doesNotMatch(await recovered.innerText(), /Request ID:/);
      assert.equal(
        await ui.button("Load plugins").evaluate((node) => node === document.activeElement),
        true,
      );
      await loadFreshManaged(ui, [siblingId]);
      assert.notEqual(
        await ui.account.inputValue(),
        siblingId,
        "do not silently select another source",
      );
      assert.equal((await ui.loadTools.isVisible()) && (await ui.loadTools.isEnabled()), false);
      assert.deepEqual(ui.reads(), [{}, managedDetailsBody(sourceId), {}]);
      await ui.checkDraft();
      await ui.account.selectOption(siblingId);
      const editedDraft = await ui.input.inputValue();
      await loadManagedTools(ui, siblingId);
      await staleRecheck.dispatchEvent("click");
      // A healthy catalog and its loaded tools survive the stale action.
      assert.equal(await ui.tool.isVisible(), true);
      assert.equal(await ui.button("Slack").isVisible(), true);
      assert.equal(await recheck.isVisible(), false);
      await ui.checkDraft(editedDraft);
      assert.deepEqual(ui.reads(), [
        {},
        managedDetailsBody(sourceId),
        {},
        managedDetailsBody(siblingId),
      ]);
    }
    assert.equal(ui.rechecks(), 1);
    ui.checkNoWrites();
  });
}

test("An empty managed account slot rechecks a regrant and requires fresh discovery", async (t) => {
  const ui = await managedAccessBrowser(t);
  const { page, sourceId, siblingId } = ui;
  const restriction = ui.denySource(sourceId);
  ui.denySource(siblingId);
  const sourceRead = ui.denySourceRead(sourceId);
  ui.denySourceRead(siblingId);
  const refusal = await refuseManaged(ui);
  await expectManagedBlocked(ui, refusal);

  const recheck = ui.button("Recheck access");
  const held = await holdRequests(t, page, ui.capabilitiesUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  const done = ui.button("Done");
  try {
    const checked = recheckManaged(ui, 200, async () => {
      await recheck.focus();
      await page.keyboard.press("Enter");
    });
    await within(held.requested, "the empty capabilities response");
    await done.focus();
    held.release();
    await expectAccounts(await checked, []);
  } finally {
    held.release();
  }
  assert.equal(await recheck.isVisible(), false);
  assert.equal(await done.evaluate((node) => node === document.activeElement), true);
  await loadFreshManaged(ui, []);
  assert.equal((await ui.loadTools.isVisible()) && (await ui.loadTools.isEnabled()), false);
  await ui.checkDraft();

  liftRestriction(ui.fixture.policy, restriction);
  liftRestriction(ui.fixture.policy, sourceRead);
  const accountRecheck = ui.button("Recheck accounts for Slack user account");
  const staleAccountRecheck = await accountRecheck.elementHandle();
  const reads = ui.reads();
  const regrant = await holdRequests(t, page, ui.capabilitiesUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  try {
    const checked = recheckManaged(ui, 200, async () => {
      await accountRecheck.focus();
      await page.keyboard.press("Enter");
    });
    await within(regrant.requested, "the regranted capabilities response");
    const checking = ui.button("Checking access…");
    assert.equal(await checking.evaluate((node) => node === document.activeElement), true);
    assert.equal(await checking.isEnabled(), false);
    assert.equal(await ui.button("Load plugins").isEnabled(), false);
    assert.equal(await pluginRow(ui.dialog, googlePluginId).count(), 0);
    await staleAccountRecheck.dispatchEvent("click");
    regrant.release();
    await expectAccounts(await checked, [sourceId]);
  } finally {
    regrant.release();
  }
  assert.equal(
    await ui.button("Load plugins").evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await recheck.isVisible(), false);
  assert.equal(await accountRecheck.isVisible(), false);
  assert.equal(await pluginRow(ui.dialog, googlePluginId).count(), 0);
  assert.deepEqual(ui.reads(), reads, "the GET must retire discovery without a POST");
  assert.equal(ui.rechecks(), 2);
  await ui.checkDraft();

  await loadFreshManaged(ui, [sourceId]);
  assert.equal(await ui.account.inputValue(), sourceId, "the draft still names this account");
  assert.deepEqual(ui.reads(), [...reads, {}], "only the explicit catalog reload ran");
  await loadManagedTools(ui, sourceId);
  ui.checkNoWrites();
});

test("Canceled managed rechecks keep current refusal guidance across reopen and later failures", async (t) => {
  const ui = await managedAccessBrowser(t);
  const { page, dialog, sourceId, siblingId } = ui;
  const restriction = ui.denySource(sourceId);
  const sourceRead = ui.denySourceRead(sourceId);
  ui.denySource(siblingId);
  ui.denySourceRead(siblingId);
  const original = await refuseManaged(ui);
  await expectManagedBlocked(ui, original);

  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const recheck = ui.button("Recheck access");
  const checking = "Checking plugin access and account eligibility.";
  const guidance = dialog.getByRole("status").filter({ hasText: "Choose Recheck access." });

  async function cancelHeldRecheck(action: Locator, sources: string[], refusal?: DiscoveryRefusal) {
    const reads = ui.reads();
    const count = ui.rechecks();
    const held = await holdRequests(t, page, ui.capabilitiesUrl, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    try {
      await action.click();
      const captured = await within(held.requested, "the real capabilities reply");
      assert.ok(captured);
      assert.equal(captured.status(), 200);
      assert.deepEqual(
        accountSlot(await captured.json()).sources.map(({ id }) => id),
        sources,
      );
      await dialog.getByText(checking, { exact: true }).waitFor();
      await Promise.all([
        page.waitForEvent("requestfailed", {
          predicate: (request) =>
            request.url() === ui.capabilitiesUrl && request.method() === "GET",
        }),
        ui.button("Done").click(),
      ]);
      await dialog.waitFor({ state: "hidden" });
      await configure.click();
      await guidance.waitFor();
      assert.equal(await recheck.isEnabled(), true);
      assert.equal(await dialog.getByText(checking, { exact: true }).count(), 0);
      if (refusal) {
        await expectDiscoveryNotice(dialog, refusal, managedAccessAdvice);
      } else {
        assert.doesNotMatch(await guidance.innerText(), /Request ID:/);
      }
      held.release();
      await nextFrames(page);
      assert.equal(await recheck.isEnabled(), true);
      assert.equal(await guidance.isVisible(), true);
      assert.equal(await ui.button("Load plugins").isEnabled(), false);
      assert.equal(await pluginRow(dialog, googlePluginId).count(), 0);
      assert.equal(await ui.tool.count(), 0);
      assert.equal(ui.rechecks(), count + 1, "reopen must not recheck automatically");
      assert.deepEqual(ui.reads(), reads, "cancellation must not replay discovery");
      await ui.checkDraft();
    } finally {
      held.release();
    }
  }

  await cancelHeldRecheck(recheck, [], original);
  await expectAccounts(await recheckManaged(ui, 200), []);
  await loadFreshManaged(ui, []);
  const accountRecheck = ui.button("Recheck accounts for Slack user account");
  const reads = ui.reads();
  const restrictionOnEdit = ui.denyAgent("update");
  const current = await refusedDiscovery(
    await recheckManaged(ui, 403, () => accountRecheck.click()),
    accessDenied.code,
  );
  assert.notEqual(current.id, original.id);
  await expectDiscoveryNotice(dialog, current, managedAccessAdvice);
  const failed = await refusedDiscovery(await recheckManaged(ui, 403), accessDenied.code);
  assert.notEqual(failed.id, current.id);
  await expectDiscoveryNotice(dialog, current, managedAccessAdvice);
  const message = await guidance.innerText();
  assert.ok(message.includes(`Request ID: ${failed.id}`));
  assert.ok(!message.includes(original.id));
  assert.deepEqual(ui.reads(), reads);
  await ui.checkDraft();

  liftRestriction(ui.fixture.policy, restrictionOnEdit);
  await expectAccounts(await recheckManaged(ui, 200), []);
  await loadFreshManaged(ui, []);
  liftRestriction(ui.fixture.policy, restriction);
  liftRestriction(ui.fixture.policy, sourceRead);
  await cancelHeldRecheck(accountRecheck, [sourceId]);
  assert.equal(ui.rechecks(), 6);
  ui.checkNoWrites();
});

test("A later catalog refusal retires recovered Add and a regranted source still needs Agent update", async (t) => {
  const ui = await managedAccessBrowser(t);
  const { fixture, page, dialog, sourceId, siblingId } = ui;
  const restriction = ui.denySource(sourceId);
  const sourceRead = ui.denySourceRead(sourceId);
  const initialRefusal = await refuseManaged(ui);
  await expectManagedBlocked(ui, initialRefusal);
  await expectAccounts(await recheckManaged(ui, 200), [siblingId]);
  await loadFreshManaged(ui, [siblingId]);

  liftRestriction(fixture.policy, restriction);
  liftRestriction(fixture.policy, sourceRead);
  const update = ui.denyAgent("update");
  const held = await holdRequests(t, page, ui.catalogUrl, {
    once: true,
    method: "POST",
    afterServer: true,
  });
  const back = ui.button("Back to plugins");
  const card = pluginCard(dialog, slackPluginId);
  let refusal: DiscoveryRefusal;
  let focusAfterRefusal: boolean;
  try {
    await ui.button("Load plugins").click();
    const captured = await within(held.requested, "the Controller's later catalog refusal");
    assert.ok(captured);
    assert.equal(captured.status(), 403);
    refusal = await refusedDiscovery(captured, accessDenied.code);
    assert.notEqual(refusal.id, initialRefusal.id);

    await page.setViewportSize({ width: 820, height: 720 });
    await ui.button("Configured plugins").click();
    // Configured remembers the open card. Its list is hidden at this width.
    await card.waitFor({ state: "visible" });
    await back.waitFor();
    assert.equal(await ui.account.isEnabled(), true);
    await ui.account.focus();
    assert.equal(await ui.account.evaluate((node) => node === document.activeElement), true);

    const reply = responseTo(page, "POST", ui.catalogUrl);
    held.release();
    const denied = await reply;
    assert.equal(denied.status(), 403);
    assert.deepEqual(await refusedDiscovery(denied, accessDenied.code), refusal);
    const notice = discoveryNotice(dialog, refusal, managedAccessAdvice);
    await notice.waitFor();
    assert.equal(await card.isVisible(), true, "the Configured Slack card survives the refusal");
    assert.equal(await ui.account.isEnabled(), false, "the refusal disables the account selector");
    focusAfterRefusal = await notice.evaluate((node) => node === document.activeElement);
  } finally {
    held.release();
  }

  // The block helper uses the Configured list, visible alongside its card at desktop width.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expectManagedBlocked(ui, refusal);
  assert.equal(
    focusAfterRefusal,
    true,
    "the current catalog refusal takes the disabled selector's focus",
  );
  const priorReads = [{}, managedDetailsBody(sourceId), {}, {}];
  await page.setViewportSize({ width: 820, height: 720 });
  await ui.button("Configured plugins").click();
  await card.waitFor({ state: "visible" });
  await back.waitFor();
  const latest = discoveryNotice(dialog, refusal, managedAccessAdvice);
  assert.equal(await latest.isVisible(), true, "the open Configured card shows the later refusal");
  assert.equal(
    await discoveryNotice(dialog, initialRefusal, managedAccessAdvice).isVisible(),
    false,
  );
  const recheck = ui.button("Recheck access");
  assert.equal(await recheck.isVisible(), true, "recheck is visible with the Configured card open");
  assert.equal(await recheck.isEnabled(), true);
  const failedRecheck = await refusedDiscovery(await recheckManaged(ui, 403), accessDenied.code);
  assert.notEqual(failedRecheck.id, refusal.id);
  assert.deepEqual(ui.reads(), priorReads, "a denied recheck must not replay discovery");
  assert.equal(await latest.isVisible(), true, "a denied GET must preserve the discovery refusal");
  await dialog
    .getByRole("status")
    .filter({ hasText: `Request ID: ${failedRecheck.id}` })
    .waitFor();
  const actions = await card.getByRole("button", { name: /^(Add |Load tools|Retry tools)/ }).all();
  for (const action of actions) {
    assert.equal(await action.isEnabled(), false, "a denied recheck keeps tool discovery blocked");
  }
  assert.equal(await ui.tool.count(), 0);
  await back.click();
  await ui.button("Available plugins").click();
  await expectRetiredPlugin(page, dialog, googlePluginId, "Google Workspace");
  assert.equal(await ui.button("Load plugins").isEnabled(), false);
  await expectDiscoveryNotice(dialog, refusal, managedAccessAdvice);
  await ui.checkDraft();

  ui.denySource(siblingId);
  ui.denySourceRead(siblingId);
  liftRestriction(fixture.policy, update);
  await expectAccounts(await recheckManaged(ui, 200), [sourceId]);
  assert.deepEqual(ui.reads(), priorReads, "a compatible recheck must not replay discovery");
  const search = dialog.getByRole("searchbox", { name: "Search plugins" });
  const googleQuery = { q: "Google Workspace" };
  await search.fill(googleQuery.q);
  const filtered = await discoveryResponse(page, ui.catalogUrl, () =>
    ui.button("Load plugins").click(),
  );
  assert.deepEqual(filtered.request().postDataJSON(), googleQuery);
  const entries: unknown = responseData(await filtered.json()).plugins;
  assert.ok(Array.isArray(entries));
  assert.deepEqual(
    entries.map((entry: unknown) => record(entry).id),
    [googlePluginId],
  );
  await ui.button("Google Workspace").waitFor();
  assert.equal(await pluginRow(dialog, slackPluginId).count(), 0);
  await ui.button("Configured plugins").click();
  await pluginRow(dialog, slackPluginId).click();
  await back.waitFor();
  assert.equal(await ui.account.inputValue(), sourceId);
  const fallbackLoad = card.getByRole("button", {
    name: /^Load tools/,
  });
  assert.equal(await fallbackLoad.isVisible(), true);
  assert.equal(
    await fallbackLoad.isEnabled(),
    false,
    "Slack was absent from the recovered catalog",
  );
  assert.deepEqual(
    ui.reads(),
    [...priorReads, googleQuery],
    "opening the fallback must not load tools",
  );

  await back.click();
  await ui.button("Available plugins").click();
  await discoveryResponse(page, ui.catalogUrl, () => search.fill(""));
  await ui.button("Slack").waitFor();
  await ui.button("Configured plugins").click();
  await ui.button("Slack").click();
  await loadManagedTools(ui, sourceId);
  await back.click();
  await ui.button("Available plugins").click();
  await discoveryResponse(page, ui.catalogUrl, () => search.fill(googleQuery.q));
  await ui.button("Google Workspace").waitFor();
  assert.equal(await pluginRow(dialog, slackPluginId).count(), 0);
  await ui.button("Configured plugins").click();
  await pluginRow(dialog, slackPluginId).click();
  assert.equal(await ui.tool.isVisible(), true, "the previously loaded Slack tools remain visible");
  assert.equal(
    await ui.loadTools.isEnabled(),
    true,
    "a previously confirmed Slack entry stays usable",
  );
  assert.deepEqual(ui.reads(), [
    ...priorReads,
    googleQuery,
    {},
    managedDetailsBody(sourceId),
    googleQuery,
  ]);
  assert.equal(ui.rechecks(), 3);
  await ui.checkDraft();
  ui.checkNoWrites();
});

for (const { status, code } of [accessDenied, agentDeleting]) {
  for (const successFirst of [false, true]) {
    test(`Superseded managed ${code} fences the replacement reply (${successFirst ? "success first" : "refusal first"})`, async (t) => {
      const ui = await managedAccessBrowser(t);
      const { page, dialog, detailsUrl, sourceId, siblingId } = ui;
      if (successFirst) {
        await ui.button("Configured plugins").click();
        await ui.button("Slack").click();
      }
      if (status === 403) {
        ui.denyAgent("update");
      } else {
        assert.equal((await ui.fixture.request("DELETE", ui.path)).status, 202);
      }
      // A's real refusal is held after Controller/IAM classification. B represents a formerly
      // authorized tool response already in flight when access changed.
      const first = await holdRequests(t, page, detailsUrl, {
        once: true,
        method: "POST",
        afterServer: true,
      });
      let releaseReplacement: (() => void) | undefined;
      try {
        await ui.loadTools.click();
        const captured = await within(first.requested, "the Controller's managed refusal");
        assert.ok(captured);
        assert.equal(captured.status(), status);
        const refusal = await refusedDiscovery(captured, code);
        await ui.account.selectOption(siblingId);
        const draft = await ui.input.inputValue();
        const second = await holdRequests(t, page, detailsUrl, {
          once: true,
          method: "POST",
          fulfill: { status: 200, json: ui.toolReply },
        });
        releaseReplacement = second.release;
        const [request] = await Promise.all([
          page.waitForRequest(
            (request) => request.url() === detailsUrl && request.method() === "POST",
          ),
          ui.loadTools.click(),
        ]);
        await within(second.requested, "the replacement managed request to be held");
        assert.deepEqual(request.postDataJSON(), managedDetailsBody(siblingId));

        if (successFirst) {
          second.release();
          await ui.tool.waitFor();
        }
        // The refusal disables the account selector on the surviving Configured card.
        // In the other reply order, Done is unaffected and should retain focus.
        const focused = successFirst ? ui.account : ui.button("Done");
        assert.equal(await focused.isEnabled(), true);
        await focused.focus();
        assert.equal(await focused.evaluate((node) => node === document.activeElement), true);
        const reply = responseTo(page, "POST", detailsUrl);
        first.release();
        const response = await reply;
        assert.equal(response.status(), status);
        assert.deepEqual(response.request().postDataJSON(), managedDetailsBody(sourceId));
        assert.deepEqual(await refusedDiscovery(response, code), refusal);
        const guidance = status === 403 ? managedAccessAdvice : deletionAdvice;
        const notice = discoveryNotice(dialog, refusal, guidance);
        await within(nextFrames(page), "the managed refusal to render");
        const focusAfterRefusal = await (successFirst ? notice : focused).evaluateAll((nodes) =>
          nodes.some((node) => node === document.activeElement),
        );
        const keptConfiguredCard =
          successFirst && (await pluginCard(dialog, slackPluginId).isVisible());
        const canUseAccount =
          successFirst &&
          (await ui.account.evaluateAll((nodes) => nodes.some((node) => node.matches(":enabled"))));
        if (!successFirst) {
          await expectRetiredPlugin(page, ui.dialog, googlePluginId, "Google Workspace");
          // Release B before any tab change, which could independently cancel it.
          second.release();
          const delivered = await within(
            request.response(),
            "the replacement managed request to settle",
          );
          if (delivered) {
            assert.equal(delivered.status(), 200);
            await within(delivered.finished(), "the replacement managed response to finish");
          }
        }
        await expectManagedBlocked(ui, refusal, guidance);
        if (successFirst) {
          assert.equal(keptConfiguredCard, true, "the Configured Slack card survives the refusal");
          assert.equal(canUseAccount, false, "the refusal disables the account selector");
        }
        assert.equal(
          focusAfterRefusal,
          true,
          successFirst
            ? "the current refusal takes the disabled selector's focus"
            : "Done retains focus",
        );
        assert.equal(await ui.button("Recheck access").isVisible(), status === 403);
        assert.equal(ui.rechecks(), 0);
        assert.deepEqual(ui.reads(), [
          {},
          managedDetailsBody(sourceId),
          managedDetailsBody(siblingId),
        ]);
        await ui.checkDraft(draft);
        ui.checkNoWrites();
      } finally {
        first.release();
        releaseReplacement?.();
      }
    });
  }
}

test("A deleting Agent's access recheck moves keyboard focus to the current refusal", async (t) => {
  const ui = await managedAccessBrowser(t);
  ui.denySource(ui.sourceId);
  const initialRefusal = await refuseManaged(ui);
  await expectManagedBlocked(ui, initialRefusal);
  assert.equal(ui.rechecks(), 0);

  // Delete through the fixture API so the signed-in browser observes the lifecycle refusal.
  assert.equal((await ui.fixture.request("DELETE", ui.path)).status, 202);
  const recheck = ui.button("Recheck access");
  await recheck.focus();
  assert.equal(await recheck.evaluate((node) => node === document.activeElement), true);
  const [response] = await Promise.all([
    responseTo(ui.page, "GET", ui.capabilitiesUrl),
    ui.page.keyboard.press("Enter"),
  ]);
  assert.equal(response.status(), agentDeleting.status);
  const refusal = await refusedDiscovery(response, agentDeleting.code);
  assert.notEqual(refusal.id, initialRefusal.id);
  await expectDiscoveryNotice(ui.dialog, refusal, deletionAdvice);
  const status = discoveryNotice(ui.dialog, refusal, deletionAdvice);
  assert.equal(await status.evaluate((node) => node === document.activeElement), true);
  assert.equal(
    await discoveryNotice(ui.dialog, initialRefusal, managedAccessAdvice).isVisible(),
    false,
  );
  assert.equal(await recheck.isVisible(), false);
  assert.equal(await ui.button("Load plugins").isEnabled(), false);
  assert.equal(ui.rechecks(), 1);
  assert.deepEqual(ui.reads(), [{}, managedDetailsBody(ui.sourceId)]);
  await ui.checkDraft();
  ui.checkNoWrites();
});

test("Incompatible account or policy rechecks keep managed discovery blocked through session expiry", async (t) => {
  const ui = await managedAccessBrowser(t);
  ui.denySource(ui.sourceId);
  ui.denySourceRead(ui.sourceId);
  const refusal = await refuseManaged(ui);
  await expectManagedBlocked(ui, refusal);
  const configure = ui.page.getByRole("button", { name: "Configure plugins", exact: true });
  // Inspect the editor outside the modal before any incompatible response can hide it.
  await ui.button("Done").click();
  await ui.approvers.waitFor({ state: "visible" });
  assert.equal(await ui.approvers.isEnabled(), true);
  await ui.checkDraft();
  await configure.click();

  for (const fault of ["duplicate source", "approver support"] as const) {
    const delivery = Promise.withResolvers<void>();
    await ui.page.route(
      ui.capabilitiesUrl,
      async (route) => {
        try {
          const original = await route.fetch();
          assert.equal(original.status(), 200);
          const body: unknown = await original.json();
          const { slot, sources } = accountSlot(body);
          assert.deepEqual(
            sources.map(({ id }) => id),
            [ui.siblingId],
          );
          if (fault === "approver support") {
            const approvers = record(responseData(body).approvers);
            assert.equal(approvers.agent, true);
            approvers.agent = false;
          } else {
            slot.sources = [...sources, { ...sources[0], name: "Conflicting account label" }];
          }
          await route.fulfill({
            status: 200,
            headers: { "x-request-id": text(record(record(body).meta).requestId) },
            json: body,
          });
          delivery.resolve();
        } catch (error) {
          delivery.reject(error);
          await route.abort("failed").catch(() => {});
        }
      },
      { times: 1 },
    );
    const [response] = await Promise.all([
      recheckManaged(ui, 200),
      within(delivery.promise, `the capabilities response with ${fault} changed`),
    ]);
    const body: unknown = await within(response.json(), "the incompatible capabilities body");
    await expectManagedBlocked(ui, refusal);
    await ui.button("Done").click();
    if (fault === "duplicate source") {
      assert.equal(record(responseData(body).approvers).agent, true);
      const { sources } = accountSlot(body);
      assert.deepEqual(
        sources.map(({ id, name }) => [id, name]),
        [
          [ui.siblingId, "Independent account"],
          [ui.siblingId, "Conflicting account label"],
        ],
      );
      // Invalid account choices still block discovery. The confirmed approver editor stays usable.
      assert.equal(await ui.approvers.isVisible(), true);
      assert.equal(await ui.approvers.isEnabled(), true);
      assert.equal(
        await ui.approvers.locator("option:checked").textContent(),
        "No Slack approvers",
      );
      await ui.checkDraft();
    } else {
      assert.equal(record(responseData(body).approvers).agent, false);
      assert.equal(await ui.approvers.isVisible(), false);
      const pending = ui.page
        .getByRole("heading", { name: "Default plugin approvers", exact: true })
        .locator("..");
      const pendingChoice = pending.getByText(/No Slack approvers/);
      await pendingChoice.waitFor();
      await pending.getByText(/\bdraft\b/i).waitFor();
      await ui.checkDraft();
      await ui.page.getByRole("button", { name: "Discard changes", exact: true }).click();
      await pendingChoice.waitFor({ state: "hidden" });
      assert.equal(await ui.approvers.isVisible(), false);
    }
    await configure.click();
    assert.deepEqual(ui.reads(), [{}, managedDetailsBody(ui.sourceId)], fault);
  }

  await ui.page.route(ui.capabilitiesUrl, (route) => route.fulfill({ status: 401 }), { times: 1 });
  await recheckManaged(ui, 401);
  assert.equal(ui.rechecks(), 3);
  await ui.page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.deepEqual(ui.reads(), [{}, managedDetailsBody(ui.sourceId)]);
  ui.checkNoWrites();
});

test("Managed MCP tool approval is saved per selected tool and removed when the tool is disabled", async (t) => {
  const { fixture, namespace, agent, path, sourceId } = await managedSlackPluginFixture(t);
  const capabilities = responseData(await fixture.request("GET", `${path}/plugins/capabilities`));
  assert.ok(Array.isArray(capabilities.credentialSlots));
  const slot = capabilities.credentialSlots
    .map(record)
    .find((item) => item.pluginId === "occ-plugin:slack@1.0.1");
  assert.ok(slot);
  const digest = text(slot.releaseSha256);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).waitFor();

  // The discovered catalog and account are controlled; the editor is the production Console module.
  await page.evaluate(
    async ({ sourceId, digest }) => {
      const modulePath = "/console/agents/plugin-fields.mjs";
      const module: unknown = await import(modulePath);
      if (
        typeof module !== "object" ||
        module === null ||
        !("createPluginFields" in module) ||
        typeof module.createPluginFields !== "function"
      ) {
        throw new Error("Expected createPluginFields from " + modulePath);
      }
      const createPluginFields =
        module.createPluginFields as typeof import("../../apps/controller/src/console/agents/plugin-fields.mjs").createPluginFields;
      const pluginId = "occ-plugin:slack@1.0.1";
      const tool = { id: "slack_search_public", name: "slack_search_public", ownerId: pluginId };
      const renamed = ["Slack_search_public", "slack_read_channel"].map((id) => ({
        id,
        name: id,
        ownerId: pluginId,
      }));
      const input = document.querySelector("#agent-plugins");
      if (!(input instanceof HTMLTextAreaElement)) {
        throw new Error("Expected the Agent's plugin selections input");
      }
      const original = input.closest("section.plugin-fields");
      if (!original) {
        throw new Error("Expected the original plugin editor");
      }
      input.value = JSON.stringify({
        [pluginId]: {
          enabled: true,
          releaseSha256: digest,
          driverPolicy: { servers: { account: { sourceId, tools: {} } } },
        },
      });
      function catalogFor(
        result: Parameters<typeof globalThis.setManagedMcpCatalog>[0],
      ): PluginFieldCatalog {
        const connection = { slot: "account", sourceId };
        const discovery =
          result === "error"
            ? { connection, status: "error" as const, message: "Discovery is unavailable" }
            : {
                connection,
                status: "loaded" as const,
                tools: { available: [tool], renamed, missing: [] }[result],
              };
        return {
          status: "ready",
          canLoad: true,
          entries: [
            {
              id: pluginId,
              name: "Slack",
              tools: [],
              managedTools: new Map([[connection.slot, discovery]]),
            },
          ],
        };
      }
      const capabilities = {
        driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
        managedMcp: { approval: ["all_actions", "none"] },
        toolDefaults: { enabled: false, approval: [], reviewer: [] },
        tools: { enabled: false, approval: [], reviewer: [] },
        driverPolicySchema: {},
        credentialSlots: [
          {
            pluginId,
            releaseSha256: digest,
            id: "account",
            label: "Slack account",
            toolDiscovery: true,
            sources: [
              { id: sourceId, name: "Controlled account" },
              { id: "cs_00000000-0000-4000-8000-000000000002", name: "Another account" },
            ],
          },
        ],
      } satisfies NonNullable<Parameters<typeof createPluginFields>[0]["capabilities"]>;
      const fields = createPluginFields({ input, catalog: catalogFor("available"), capabilities });
      globalThis.setManagedMcpCatalog = (result) => fields.setCatalog(catalogFor(result));
      globalThis.setManagedMcpBindingAvailability = (state) => {
        fields.setCapabilities({
          ...capabilities,
          credentialSlots: capabilities.credentialSlots.map((slot) => ({
            ...slot,
            ...(state === "missing" ? { sources: [] } : {}),
            ...(state === "stale" ? { releaseSha256: "b".repeat(64) } : {}),
          })),
        });
      };
      original.replaceWith(fields.section);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    { sourceId, digest },
  );

  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  await dialog.getByRole("button", { name: "Slack", exact: true }).click();
  const toolRow = dialog.locator('details.plugin-tool-row[data-tool="slack_search_public"]');
  const checkbox = toolRow.getByLabel("slack_search_public enabled override", { exact: true });
  const approval = toolRow.getByLabel("slack_search_public require approval for", { exact: true });
  async function openToolPolicy() {
    if (!(await toolRow.evaluate((node: HTMLDetailsElement) => node.open))) {
      await toolRow.locator("summary").click();
    }
  }
  await openToolPolicy();
  assert.equal(await approval.isDisabled(), true);
  assert.equal(await dialog.getByLabel("Slack tools enabled by default").isDisabled(), true);
  assert.equal(await dialog.getByLabel("Slack default reviewer").isDisabled(), true);
  await checkbox.check();
  assert.equal(await approval.isEnabled(), true);
  assert.deepEqual(
    await approval
      .locator("option")
      .evaluateAll((options: HTMLOptionElement[]) =>
        options.map(({ value, disabled }) => [value, disabled]),
      ),
    [
      ["", true],
      ["provider_default", true],
      ["all_actions", false],
      ["write_actions", true],
      ["none", false],
    ],
  );
  const reviewer = toolRow.getByRole("combobox", { name: "slack_search_public reviewer" });
  assert.equal(await reviewer.isDisabled(), true);
  assert.equal(await reviewer.locator("option:checked").textContent(), "Not supported");
  await approval.selectOption("all_actions");
  assert.equal(await reviewer.isDisabled(), true);
  assert.equal(await reviewer.inputValue(), "human");
  assert.equal(await reviewer.locator("option:checked").textContent(), "Human");
  assert.equal(
    await toolRow.getByRole("button", { name: "Set reviewer for all tools", exact: true }).count(),
    0,
  );
  const input = page.locator("#agent-plugins");
  const selected = record(JSON.parse(await input.inputValue()));
  assert.deepEqual(slackServer(selected[slackPluginId]).tools, {
    slack_search_public: { approval: "all_actions" },
  });
  await page.evaluate(() => globalThis.setManagedMcpCatalog("error"));
  await dialog.getByText("Discovery is unavailable").waitFor();
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await approval.inputValue(), "all_actions");
  await dialog.getByText("Unavailable", { exact: true }).waitFor();
  await page.evaluate(() => globalThis.setManagedMcpCatalog("missing"));
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await approval.inputValue(), "all_actions");
  await approval.selectOption("none");
  assert.deepEqual(slackServer(record(JSON.parse(await input.inputValue()))[slackPluginId]).tools, {
    slack_search_public: {},
  });
  await approval.selectOption("all_actions");
  // The new spelling is a separate grant. It must not inherit the saved tool's approval.
  await page.evaluate(() => globalThis.setManagedMcpCatalog("renamed"));
  const renamed = dialog.getByLabel("Slack_search_public enabled override", { exact: true });
  assert.equal(await renamed.isEnabled(), true);
  assert.equal(await renamed.isChecked(), false);
  await renamed.check();
  assert.equal(await checkbox.isChecked(), true);
  await renamed.uncheck();
  await dialog.getByRole("button", { name: "Enable all", exact: true }).click();
  const updated = slackServer(record(JSON.parse(await input.inputValue()))[slackPluginId]);
  assert.deepEqual(updated.tools, {
    slack_read_channel: {},
    Slack_search_public: {},
    slack_search_public: { approval: "all_actions" },
  });

  await dialog.getByRole("button", { name: "Disable all", exact: true }).click();
  const disabled = slackServer(record(JSON.parse(await input.inputValue()))[slackPluginId]);
  assert.deepEqual(disabled.tools, {});
  assert.equal(await toolRow.count(), 0);
  assert.equal(await renamed.isEnabled(), true);
  await page.evaluate(() => globalThis.setManagedMcpCatalog("available"));
  await checkbox.check();
  await openToolPolicy();
  await approval.selectOption("all_actions");
  await dialog
    .getByRole("combobox", { name: "Slack account" })
    .selectOption({ label: "Another account" });
  const rebound = record(record(JSON.parse(await input.inputValue()))["occ-plugin:slack@1.0.1"]);
  assert.deepEqual(slackServer(rebound).tools, {});
  assert.equal(slackServer(rebound).sourceId, "cs_00000000-0000-4000-8000-000000000002");
  await dialog
    .getByRole("combobox", { name: "Slack account" })
    .selectOption({ label: "Controlled account" });
  await checkbox.check();
  await openToolPolicy();
  await approval.selectOption("all_actions");
  await page.evaluate(() => globalThis.setManagedMcpBindingAvailability("missing"));
  assert.equal(
    await dialog.getByRole("button", { name: "Load tools for Slack" }).isDisabled(),
    true,
  );
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await approval.inputValue(), "all_actions");
  await page.evaluate(() => globalThis.setManagedMcpBindingAvailability("stale"));
  assert.equal(
    await dialog.getByRole("button", { name: "Load tools for Slack" }).isDisabled(),
    true,
  );
  assert.equal(await checkbox.isChecked(), true);
  // With no discovery results, revoking the last saved tool removes the toolbar and filter.
  await dialog.getByRole("button", { name: "Disable all", exact: true }).press("Enter");
  assert.equal(
    await dialog
      .getByRole("heading", { name: "Slack", exact: true })
      .evaluate((node) => node === document.activeElement),
    true,
  );
  const revoked = record(JSON.parse(await input.inputValue()));
  const revokedPlugin = record(revoked["occ-plugin:slack@1.0.1"]);
  assert.equal(revokedPlugin.enabled, true);
  assert.equal(slackServer(revokedPlugin).sourceId, sourceId);
  assert.deepEqual(slackServer(revokedPlugin).tools, {});

  async function save(expected: Record<string, unknown>) {
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    const saved = page.waitForResponse(
      (response) => response.url().endsWith(path) && response.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
    const response = await saved;
    assert.equal(response.status(), 200, await response.text());
    assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, expected);
    await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  }
  await save(revoked);

  // Save rebuilds the tab. Stage Ask again in its real JSON editor, then disable the plugin.
  const restored = structuredClone(revoked);
  const restoredPlugin = record(restored["occ-plugin:slack@1.0.1"]);
  slackServer(restoredPlugin).tools = { slack_search_public: { approval: "all_actions" } };
  await page.locator(".plugin-json > summary").click();
  await page.locator("#agent-plugins").fill(JSON.stringify(restored));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await dialog.getByRole("button", { name: "Slack", exact: true }).click();
  await dialog.getByRole("checkbox", { name: "Enable Slack", exact: true }).uncheck();
  const pluginDisabled = record(JSON.parse(await page.locator("#agent-plugins").inputValue()));
  assert.deepEqual(pluginDisabled["occ-plugin:slack@1.0.1"], { enabled: false });
  await save(pluginDisabled);
});

async function savedReconnectBrowser(
  t: TestContext,
  stateOwnedIAM = false,
  firstBinding?: { width: number },
) {
  const {
    fixture,
    namespace,
    agent,
    path,
    sourceId: oldSource,
    siblingId: newSource,
    enroll,
    state,
  } = await managedSlackPluginFixture(t, true, stateOwnedIAM);
  assert.ok(newSource);
  const capabilities = accountSlot(await fixture.request("GET", `${path}/plugins/capabilities`));
  const releaseSha256 = text(capabilities.slot.releaseSha256);
  const bound = {
    [slackPluginId]: {
      enabled: true,
      releaseSha256,
      driverPolicy: {
        servers: {
          account: {
            sourceId: oldSource,
            tools: { slack_search_public: { approval: "all_actions" } },
          },
        },
      },
    },
  };
  const initial = firstBinding ? { [slackPluginId]: { enabled: true, releaseSha256 } } : bound;
  const saved = await fixture.request("PATCH", path, {
    body: { configurationId: agent.configurationId, plugins: initial },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const { page } = await newPage(t, fixture, { browser });
  if (firstBinding) {
    await page.setViewportSize({ width: firstBinding.width, height: 844 });
  }
  const recipient = record(capabilities.slot.recipient);
  const issuers: unknown = capabilities.slot.issuers;
  assert.ok(Array.isArray(issuers) && typeof issuers[0] === "string");
  const fakeClientId = `ccr_${crypto.randomUUID()}`;
  const fakeTemplate = {
    id: `ctp_${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    displayName: "Controlled OAuth template",
    current: {
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        issuer: issuers[0],
        configured: true,
        useSharedCallback: true,
        redirectUri: fixture.origin + "/oauth/callback",
        observed: {
          authorizationResponseIssParameterSupported: true,
          tokenEndpointAuthMethods: ["none"],
        },
        tokenUrl: "https://login.example.com/token",
        mcp: { serverUrl: recipient.serverUrl, resource: recipient.resource },
        scopes: [],
      },
    },
  };
  await page.route(`**/namespaces/${namespace.id}/connection-templates`, (route) =>
    route.fulfill({ json: { data: [fakeTemplate], meta: {} } }),
  );
  await page.route(`**/namespaces/${namespace.id}/connections/oauth-clients?*`, (route) =>
    route.fulfill({
      json: {
        data: [
          {
            kind: "oauth2",
            id: fakeClientId,
            displayName: "Controlled client",
            allowedTokenUrls: [fakeTemplate.current.oauthMetadata.tokenUrl],
            tokenEndpointAuthMethod: "none",
          },
        ],
        meta: {},
      },
    }),
  );
  const provider = `${fixture.origin}/controlled-provider?state=reconnect`;
  await page.route(`**/namespaces/${namespace.id}/connections`, (route) =>
    route.fulfill({
      json: {
        data: {
          authorizationUrl: provider,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        meta: {},
      },
    }),
  );
  await page
    .context()
    .route(provider, (route) => route.fulfill({ contentType: "text/html", body: "Sign in" }));
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: "Slack", exact: true }).click();
  async function start(button: "Connect account" | "Try again", source: string) {
    await dialog.getByRole("button", { name: button, exact: true }).click();
    const consent = page.getByRole("dialog", { name: "Connect an account", exact: true });
    const started = page.waitForRequest(
      (request) =>
        request.method() === "POST" && new URL(request.url()).pathname.endsWith("/connections"),
    );
    const opened = page.waitForEvent("popup");
    await consent.getByRole("button", { name: "Connect and attach", exact: true }).click();
    assert.equal((await started).postDataJSON().oauthClientId, fakeClientId);
    const popup = await opened;
    await popup.waitForURL(provider);
    return () => finishPluginConsent(popup, source);
  }
  const url = new URL(path, fixture.origin).href;
  const patches = () => pathRequests(requests, "PATCH", path);
  const readAgent = async () => responseData(await fixture.request("GET", path));
  const read = async () => record((await readAgent()).plugins);
  const attachedSelection = (source: string) => ({
    enabled: true,
    releaseSha256,
    driverPolicy: { servers: { account: { sourceId: source, tools: {} } } },
  });
  async function expectAttached(source: string) {
    await dialog.getByText("Account attached.", { exact: true }).waitFor();
    assert.equal(
      await dialog.getByRole("combobox", { name: "Slack user account", exact: true }).inputValue(),
      source,
    );
    assert.deepEqual((await read())[slackPluginId], attachedSelection(source));
  }
  const principalId = text(record(agent).servicePrincipalId);
  function hasOperateGrant(source: string) {
    return state.read(async ({ iamPolicy }) => {
      const roles = await iamPolicy.listRoles(namespace.id);
      const bindings = await iamPolicy.listAccessBindings(namespace.id);
      return bindings.some(
        (binding) =>
          binding.subjectKind === "identity" &&
          binding.subjectId === principalId &&
          binding.resourceKind === "credential_source" &&
          binding.resourceId === source &&
          roles.some(
            (role) =>
              role.id === binding.roleId &&
              role.permissions.some(
                (p) => p.resourceKind === "credential_source" && p.action === "operate",
              ),
          ),
      );
    });
  }
  return {
    page,
    dialog,
    url,
    oldSource,
    newSource,
    attachedSelection,
    initial,
    enroll,
    start,
    patches,
    read,
    readAgent,
    expectAttached,
    hasOperateGrant,
  };
}

async function attachFirstSavedAccount(t: TestContext, width: number, addGoogle: boolean) {
  const ui = await savedReconnectBrowser(t, false, { width });
  const { page, dialog, url, newSource } = ui;
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  if (addGoogle) {
    const back = button("Back to plugins");
    if (await back.isVisible()) {
      await back.click();
    }
    await button("Google Workspace").click();
    await button("Add Google Workspace").click();
    if (await back.isVisible()) {
      await back.click();
    }
    await button("Slack").click();
  }
  const expected = { [slackPluginId]: ui.attachedSelection(newSource) };
  const finish = await ui.start("Connect account", newSource);
  const patch = await holdRequests(t, page, url, {
    method: "PATCH",
    once: true,
    afterServer: true,
  });
  await finish();
  assert.equal((await patch.requested)?.status(), 200);
  assert.deepEqual(lastBody(ui.patches()).plugins, expected);

  // The fixture uses in-memory State. Give just the real confirmation GET the key order
  // PostgreSQL jsonb returns on first binding, preserving its envelope and every value.
  await page.route(
    url,
    async (route) => {
      assert.equal(route.request().method(), "GET");
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const body: unknown = await response.json();
      const plugins = record(responseData(body).plugins);
      assert.deepEqual(plugins, expected);
      const slack = plugins[slackPluginId];
      plugins[slackPluginId] = {
        enabled: true,
        driverPolicy: slack.driverPolicy,
        releaseSha256: slack.releaseSha256,
      };
      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );
  const confirmed = responseTo(page, "GET", url);
  patch.release();
  const received = await confirmed;
  assert.equal(received.status(), 200);
  const plugins = record(responseData(await received.json()).plugins);
  assert.deepEqual(Object.keys(record(plugins[slackPluginId])), [
    "enabled",
    "driverPolicy",
    "releaseSha256",
  ]);
  await ui.expectAttached(newSource);
  await button("Done").click();
  assert.equal(ui.patches().length, 1);
  const save = page.getByRole("button", { name: "Save plugin selections", exact: true });
  const discard = page.getByRole("button", { name: "Discard changes", exact: true });
  return { ui, page, save, discard, expected };
}

test("Attaching the first saved Plugin account leaves a clean editor", async (t) => {
  const { page, save, discard } = await attachFirstSavedAccount(t, 1440, false);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await discard.isDisabled(), true);
  await page.getByText("No plugin changes to save.", { exact: true }).waitFor();
});

test("Attaching the first saved Plugin account keeps a sibling edit on a phone", async (t) => {
  const { ui, page, save, discard, expected } = await attachFirstSavedAccount(t, 390, true);
  const draft = {
    ...expected,
    [googlePluginId]: { enabled: true, releaseSha256: managedRelease(googlePluginId)?.digest },
  };
  assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), draft);
  await page.getByText("Unsaved plugin changes.", { exact: true }).waitFor();
  assert.equal(await save.isEnabled(), true);
  assert.equal(await discard.isEnabled(), true);
  const saved = responseTo(page, "PATCH", ui.url);
  await save.click();
  assert.equal((await saved).status(), 200);
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  assert.equal(ui.patches().length, 2);
  assert.deepEqual(await ui.read(), draft);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await discard.isDisabled(), true);
});

test("Undoing the sibling edit after first attachment returns to a clean editor", async (t) => {
  const { ui, page, save, discard } = await attachFirstSavedAccount(t, 1440, true);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  for (const name of ["Google Workspace", "More actions", "Remove Google Workspace"]) {
    await ui.dialog.getByRole("button", { name, exact: true }).click();
  }
  await ui.dialog
    .getByRole("button", {
      name: "Google Workspace",
      description: "Bundled Not selected",
      exact: true,
    })
    .waitFor();
  await ui.dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal(await save.isDisabled(), true);
  assert.equal(await discard.isDisabled(), true);
  await page.getByText("No plugin changes to save.", { exact: true }).waitFor();
  assert.equal(ui.patches().length, 1);
});

test("reconnecting a saved MCP account clears the prior account's tool approvals before attaching", async (t) => {
  const ui = await savedReconnectBrowser(t);
  const finish = await ui.start("Connect account", ui.newSource);
  const patch = responseTo(ui.page, "PATCH", ui.url);
  await finish();
  const attached = await patch;
  assert.equal(attached.status(), 200, await attached.text());
  await ui.expectAttached(ui.newSource);

  // The next visit must show the confirmed binding without another save or a page reload.
  const { page } = ui;
  await ui.dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("heading", { name: "Configuration draft", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByText("Plugin selections JSON", { exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Plugin selections JSON", exact: true });
  await editor.waitFor();
  const draft = record(JSON.parse(await editor.inputValue()));
  assert.equal(slackServer(draft[slackPluginId]).sourceId, ui.newSource);
  assert.deepEqual(draft, { [slackPluginId]: ui.attachedSelection(ui.newSource) });
  for (const name of ["Save plugin selections", "Discard changes"]) {
    assert.equal(await page.getByRole("button", { name, exact: true }).isDisabled(), true);
  }
  assert.equal(ui.patches().length, 1);
});

async function retrySavedReconnect(t: TestContext, during: "capabilities" | "agent") {
  const ui = await savedReconnectBrowser(t);
  const replacement = await ui.enroll("Replacement account");
  const finishA = await ui.start("Connect account", ui.newSource);
  const readUrl = during === "capabilities" ? `${ui.url}/plugins/capabilities` : ui.url;
  const held = await holdRequests(t, ui.page, readUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await finishA();
  assert.equal((await held.requested)?.status(), 200);

  // Use Try again while the first successful read is on its way back.
  // Keep B in its provider tab until the editor has handled A and any resulting writes.
  const finishB = await ui.start("Try again", replacement);
  held.release();
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(ui.patches().length, 0);
  assert.deepEqual(await ui.read(), ui.initial);
  await ui.dialog
    .getByText("Finish sign-in in the new tab. If you closed it, try again.", { exact: true })
    .waitFor();

  // Once B's PATCH has landed, let its actual response and readback update the editor.
  const saving = await holdRequests(t, ui.page, ui.url, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  await finishB();
  assert.equal((await saving.requested)?.status(), 200);
  assert.equal(
    await ui.dialog.getByRole("button", { name: "Try again", exact: true }).isDisabled(),
    true,
  );
  const readback = responseTo(ui.page, "GET", ui.url);
  saving.release();
  assert.equal((await readback).status(), 200);
  await ui.expectAttached(replacement);
  assert.equal(ui.patches().length, 1);
}

test("Retrying a saved account during the Agent read retires the older attachment", async (t) => {
  await retrySavedReconnect(t, "agent");
});

test("Retrying a saved account during the capabilities read retires the older attachment", async (t) => {
  await retrySavedReconnect(t, "capabilities");
});

async function holdAttachmentWithManagedGrants(t: TestContext) {
  // Use the fixture's State-owned IAM so the original saved account is a positive grant control.
  const ui = await savedReconnectBrowser(t, true);
  assert.equal(await ui.hasOperateGrant(ui.oldSource), true);
  const finish = await ui.start("Connect account", ui.newSource);
  const held = await holdRequests(t, ui.page, ui.url, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  const waiting = ui.dialog.getByText("Finish sign-in in the new tab");
  await waiting.waitFor();
  await finish();
  assert.equal((await held.requested)?.status(), 200);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  return { ui, held, waiting };
}

test("Retrying and canceling before attachment does not grant the earlier account", async (t) => {
  const { ui, held, waiting } = await holdAttachmentWithManagedGrants(t);
  await ui.dialog.getByRole("button", { name: "Try again", exact: true }).click();
  const consent = ui.page.getByRole("dialog", {
    name: "Connect an account",
    exact: true,
    includeHidden: true,
  });
  await consent.getByRole("button", { name: "Cancel", exact: true }).click();
  await consent.waitFor({ state: "detached" });
  const connect = ui.dialog.getByRole("button", { name: /^(Connect account|Try again)$/u });
  const isFocused = (node: Element) => node === node.ownerDocument.activeElement;
  assert.equal(await connect.evaluate(isFocused), true);
  const waitingAfterCancel = await waiting.isVisible();
  held.release();
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  assert.equal(ui.patches().length, 0);
  assert.deepEqual(await ui.read(), ui.initial);
  assert.equal(waitingAfterCancel, false);
  assert.equal(await waiting.isVisible(), false);
  assert.equal(await connect.evaluate(isFocused), true);
});

async function changeAccountDuringAttachment(t: TestContext) {
  const { ui, held } = await holdAttachmentWithManagedGrants(t);
  const account = ui.dialog.getByRole("combobox", { name: "Slack user account", exact: true });
  assert.equal(await account.inputValue(), ui.oldSource);
  await account.selectOption({ label: "Install without an account" });
  assert.equal(await account.inputValue(), "");
  return { ui, held, account };
}

test("Choosing no account during attachment keeps the draft and does not grant access", async (t) => {
  const { ui, held, account } = await changeAccountDuringAttachment(t);
  held.release();
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  assert.equal(ui.patches().length, 0);
  assert.equal(await account.inputValue(), "");
  assert.deepEqual(await ui.read(), ui.initial);
});

test("Discarding an account change does not revive a pending attachment", async (t) => {
  const { ui, held } = await changeAccountDuringAttachment(t);
  await ui.dialog.getByRole("button", { name: "Done", exact: true }).click();
  await ui.page.getByRole("button", { name: "Discard changes", exact: true }).click();

  // The draft matches the saved account and tool policy again when the old read returns.
  assert.deepEqual(JSON.parse(await ui.page.locator("#agent-plugins").inputValue()), ui.initial);
  const read = responseTo(ui.page, "GET", ui.url);
  held.release();
  assert.equal((await read).status(), 200);
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(ui.patches().length, 0);
  assert.deepEqual(await ui.read(), ui.initial);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  assert.equal(await ui.hasOperateGrant(ui.oldSource), true);
});

test("Saving no account during attachment keeps the explicit save", async (t) => {
  const { ui, held } = await changeAccountDuringAttachment(t);
  await ui.dialog.getByRole("button", { name: "Done", exact: true }).click();
  const saving = await holdRequests(t, ui.page, ui.url, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  await ui.page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  assert.equal((await saving.requested)?.status(), 200);
  const expected = {
    [slackPluginId]: { enabled: true, releaseSha256: managedRelease(slackPluginId)?.digest },
  };
  assert.deepEqual(await ui.read(), expected);

  // Let the editor handle the older GET while the accepted Save still awaits its reply.
  const path = new URL(ui.url).pathname;
  const before = await settledFetches(ui.page, path);
  held.release();
  await waitForSettledFetches(ui.page, path, before + 1);
  saving.release();
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(ui.patches().length, 1);
  assert.deepEqual(await ui.read(), expected);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  await ui.page.getByText("Plugin selections saved.", { exact: true }).waitFor();
});

test("Saving only default approvers during attachment keeps the saved account and the new approvers", async (t) => {
  const { ui, held } = await holdAttachmentWithManagedGrants(t);
  const prior = await ui.readAgent();
  assert.equal(prior.pluginApprovers, undefined);
  await ui.dialog.getByRole("button", { name: "Done", exact: true }).click();
  const approvers = ui.page.getByLabel("Default plugin approvers mode", { exact: true });
  await approvers.selectOption("none");

  // Only the Agent defaults changed. The pending account still matches the saved Plugin draft.
  assert.deepEqual(JSON.parse(await ui.page.locator("#agent-plugins").inputValue()), ui.initial);
  const saving = await holdRequests(t, ui.page, ui.url, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  await ui.page.getByRole("button", { name: "Save plugin selections", exact: true }).press("Enter");
  assert.equal((await saving.requested)?.status(), 200);
  assert.deepEqual(lastBody(ui.patches()), {
    configurationId: prior.configurationId,
    plugins: ui.initial,
    pluginApprovers: [],
  });
  const accepted = await ui.readAgent();
  assert.deepEqual(accepted.plugins, ui.initial);
  assert.deepEqual(accepted.pluginApprovers, []);

  // Deliver the old read while the successful explicit Save is still waiting for its response.
  const path = new URL(ui.url).pathname;
  const before = await settledFetches(ui.page, path);
  held.release();
  await waitForSettledFetches(ui.page, path, before + 1);
  saving.release();
  await waitForIdleFetches(ui.page);
  await settlePageRequests(ui.page);
  assert.equal(ui.patches().length, 1);
  const persisted = await ui.readAgent();
  assert.deepEqual(persisted.plugins, ui.initial);
  assert.deepEqual(persisted.pluginApprovers, []);
  assert.equal(await ui.hasOperateGrant(ui.newSource), false);
  assert.equal(await ui.hasOperateGrant(ui.oldSource), true);
  await ui.page.getByText("Plugin selections saved.", { exact: true }).waitFor();
  await waitForEnabled(ui.page.getByRole("button", { name: "Configure plugins", exact: true }));
  assert.equal(await approvers.inputValue(), "none");
});

test("Plugin details refresh preserves the user's current keyboard focus", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  for (const destination of ["Beta", "Search plugins"]) {
    const { page } = await newPage(t, fixture, { browser });
    const requested = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    t.after(() => released.resolve());
    await page.exposeFunction("waitForPluginDetails", () => {
      requested.resolve();
      return released.promise;
    });
    const dialog = await openPluginRedrawDialog(page, fixture, "held");
    const alpha = dialog.getByRole("button", { name: "Alpha", exact: true });
    const beta = dialog.getByRole("button", { name: "Beta", exact: true });
    const search = dialog.getByLabel("Search plugins");
    await alpha.click();
    await within(requested.promise, "the held plugin details read");
    await alpha.focus();
    await page.keyboard.press("Tab");
    const isFocused = (node: Element) => node === node.ownerDocument.activeElement;
    assert.equal(await beta.evaluate(isFocused), true);
    if (destination === "Search plugins") {
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Shift+Tab");
    }
    const expected = destination === "Beta" ? beta : search;
    assert.equal(await expected.evaluate(isFocused), true);
    released.resolve();
    await dialog.getByText("No tools listed for this plugin.").waitFor();
    assert.equal(await expected.evaluate(isFocused), true);
  }
});

async function openPluginRedrawDialog(page: Page, fixture: Fixture, details: "held" | "paged") {
  await login(page, fixture, "/console");
  // The sign-in reload closes open dialogs. Mount the served editor once the page settles.
  await page.locator(settledView).waitFor();
  await page.evaluate(async (mode) => {
    const modulePath = "/console/agents/plugin-fields.mjs";
    const module: unknown = await import(modulePath);
    function isPluginFieldsModule(
      value: unknown,
    ): value is Pick<
      typeof import("../../apps/controller/src/console/agents/plugin-fields.mjs"),
      "createPluginFields"
    > {
      return (
        typeof value === "object" &&
        value !== null &&
        "createPluginFields" in value &&
        typeof value.createPluginFields === "function"
      );
    }
    if (!isPluginFieldsModule(module)) {
      throw new Error("Expected createPluginFields from " + modulePath);
    }
    const { createPluginFields } = module;
    const paged = mode === "paged";
    const alpha = { id: "alpha", name: "Alpha", remoteId: "alpha", tools: null };
    const beta = { id: "beta", name: "Beta", ...(paged ? { available: false } : {}), tools: [] };
    const catalog: PluginFieldCatalog = {
      status: "ready",
      canLoad: true,
      entries: [alpha, beta],
      ...(paged
        ? { setup: { message: "Connect plugin accounts before deployment.", links: [] } }
        : {}),
    };
    const withTools = () => ({ ...catalog, entries: [{ ...alpha, tools: [] }, beta] });
    const input = globalThis.document.createElement("textarea");
    input.id = paged ? "plugin-live-selections" : "plugin-focus-selections";
    input.value = "{}";
    const fields = createPluginFields({
      input,
      catalog,
      async onLoadTools() {
        if (!paged) {
          await globalThis.waitForPluginDetails();
        }
        fields.setCatalog(withTools());
      },
    });
    if (paged) {
      globalThis.showPluginPage2 = (selections = "{}") => {
        input.value = selections;
        fields.setCatalog({ ...withTools(), pageNumber: 2 });
      };
    }
    globalThis.document.body.append(fields.section);
  }, details);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  return page.getByRole("dialog", { name: "Configure plugins" });
}

// Each redraw (tool details arriving, for one) used to rewrite the dialog's status lines with the
// same words, so screen readers could announce "Page 1 · 2 plugins" again (finding 1890). Live
// regions change only when their text does.
test("Plugin dialog redraws leave unchanged live regions alone", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const dialog = await openPluginRedrawDialog(page, fixture, "paged");
  await dialog.getByText("Page 1 · 2 plugins", { exact: true }).waitFor();
  // Every text change inside the dialog's live regions, as region text after the change.
  await dialog.evaluate((node) => {
    globalThis.liveWrites = [];
    const regions = [...node.querySelectorAll('[role="status"], [role="alert"], [aria-live]')];
    const observer = new globalThis.MutationObserver((records) => {
      for (const record of records) {
        const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (!target) {
          throw new Error("Expected a live-region mutation target");
        }
        globalThis.liveWrites.push(target.textContent);
      }
    });
    for (const region of regions) {
      observer.observe(region, { childList: true, characterData: true, subtree: true });
    }
    globalThis.liveRegions = regions.map((region) => region.textContent);
  });
  const liveWrites = () => page.evaluate(() => globalThis.liveWrites.splice(0));
  assert.ok(
    (await page.evaluate(() => globalThis.liveRegions)).includes(
      "This installation does not support plugin policy editing. You can browse plugins; existing settings are preserved.",
    ),
  );

  // Opening Alpha loads its tools; the dialog redraws twice with the same status lines.
  await dialog.getByRole("button", { name: "Alpha", exact: true }).click();
  await dialog.getByText("No tools listed for this plugin.").waitFor();
  assert.deepEqual(await liveWrites(), []);
  // A real change is written once, and a redraw after it writes nothing.
  await page.evaluate(() => globalThis.showPluginPage2());
  await dialog.getByText("Page 2 · 2 plugins", { exact: true }).waitFor();
  assert.deepEqual(await liveWrites(), ["Page 2 · 2 plugins"]);
  const alphaRow = pluginRow(dialog, "alpha");
  const card = pluginCard(dialog, "alpha");
  assert.equal(await alphaRow.locator(".badge").textContent(), "Not selected");
  const add = card.getByRole("button", { name: "Add Alpha", exact: true });
  await add.waitFor();

  const draft = '{“alpha":{"enabled":true}}';
  const invalid =
    'Invalid JSON at line 1, column 2: replace the curly quote “ there with a straight quote ("). Your JSON has been kept.';
  const alert = dialog.getByRole("alert");
  await page.evaluate((raw) => globalThis.showPluginPage2(raw), draft);
  assert.equal(await alert.textContent(), invalid);
  assert.deepEqual(await liveWrites(), [invalid]);
  assert.deepEqual(await statusTone(alert), {
    className: "status",
    tone: "danger",
    role: "alert",
  });
  await page.evaluate((raw) => globalThis.showPluginPage2(raw), draft);
  assert.deepEqual(await liveWrites(), []);

  // Alpha can still be browsed, but neither view knows whether it is selected.
  const alphaHeading = card.getByRole("heading", { name: "Alpha" });
  await alphaHeading.waitFor();
  await alphaRow.waitFor();
  assert.equal(await alphaRow.locator(".badge").count(), 0);
  await dialog.getByRole("button", { name: "Alpha", description: "", exact: true }).waitFor();
  assert.equal(await card.locator(".plugin-detail-header .badge").count(), 0);
  assert.equal(await add.count(), 0);

  // At phone width the detail covers the list, so keyboard navigation must return to it.
  await page.setViewportSize({ width: 390, height: 844 });
  await alphaRow.waitFor({ state: "hidden" });
  await alphaHeading.focus();
  const back = dialog.getByRole("button", { name: "Back to plugins", exact: true });
  await page.keyboard.press("Shift+Tab");
  assert.equal(await back.evaluate((node) => document.activeElement === node), true);
  await page.keyboard.press("Enter");
  const search = dialog.getByRole("searchbox", { name: "Search plugins", exact: true });
  assert.equal(await search.evaluate((node) => document.activeElement === node), true);

  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await dialog
    .getByText("Choose Done, then edit Plugin selections JSON.", { exact: true })
    .waitFor();
  await dialog.getByRole("button", { name: "Available plugins", exact: true }).click();

  // Catalog availability, unlike selection state, does not depend on the draft.
  const beta = pluginRow(dialog, "beta");
  await beta.waitFor();
  assert.equal(await beta.locator(".badge").textContent(), "Unavailable");
  await beta.click();
  const betaCard = pluginCard(dialog, "beta");
  assert.equal(await betaCard.locator(".plugin-detail-header .badge").textContent(), "Unavailable");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const input = page.locator("#plugin-live-selections");
  assert.equal(await input.inputValue(), draft);

  // A typo should neither insert nor remove the setup reminder above the editor.
  const reminder = page.locator(".plugin-setup-reminder");
  assert.equal(await reminder.isVisible(), false);
  await input.fill('{"alpha":{"enabled":false}}');
  assert.equal(await reminder.isVisible(), true);
  await input.fill("[");
  assert.equal(await reminder.isVisible(), true);
  await input.fill("{}");
  assert.equal(await reminder.isVisible(), false);
});

const completeDirectory = {
  workspaceId: "TTEST123",
  workspaceName: "Test workspace",
  complete: true,
};

test("Create Agent searches approvers with a search-only Slack Source", async (t) => {
  const preset = record(
    JSON.parse(
      await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
    ),
  );
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Approver search",
    {
      defaultPresets: [preset],
      dedicatedModelDelivery: () => "direct",
    },
  );
  const driver = new CodexPluginDriver();
  controller(fixture).registerDriver(driver);
  controller(fixture).selectDriver("plugin", driver.id);
  const bot = (await enroll("Search bot")).source;
  const { page, artifacts } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  const directoryUrl = `${fixture.origin}/namespaces/${namespace.id}/channel-directory/lookup`;
  const lookupStarted = Promise.withResolvers<LookupBody>();
  const releaseLookup = Promise.withResolvers<void>();
  t.after(() => releaseLookup.resolve());
  let denied = false;
  await page.route(directoryUrl, async (route) => {
    const body = lookupBody(route.request().postDataJSON());
    if (body.ids?.includes("UTEST123")) {
      lookupStarted.resolve(body);
      await releaseLookup.promise;
    }
    if (denied) {
      await route.fulfill({ status: 403, contentType: "application/json", body: "{}" });
      return;
    }
    const candidates =
      !body.query || "freeman".includes(body.query.toLowerCase())
        ? [{ id: "UTEST123", name: "freeman", displayName: "Freeman Example" }]
        : [];
    await route.fulfill(directoryResponse({ ...completeDirectory, candidates }));
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openAdvancedSettings(page);
  // The approvers select looks like every other select on the form: it was bold with a thin
  // square border and no padding (finding 2401).
  const controlStyle = (locator: Locator) =>
    locator.evaluate((node) => {
      const style = globalThis.getComputedStyle(node);
      return {
        border: `${style.borderTopWidth} ${style.borderTopColor}`,
        radius: style.borderTopLeftRadius,
        padding: style.padding,
        minHeight: style.minHeight,
        weight: style.fontWeight,
      };
    });
  assert.deepEqual(
    await controlStyle(page.getByLabel("Default plugin approvers mode")),
    await controlStyle(page.getByLabel("Provider", { exact: true })),
  );
  await openCreateTab(page, "plugins");
  await page.getByLabel("Default plugin approvers mode").selectOption("chosen");
  const people = page.getByRole("combobox", {
    name: "Default plugin approvers people",
    exact: true,
  });
  await people.fill("free");
  await page
    .getByText(
      "Select a Slack bot token Credential Source to search by name. You can still paste exact IDs.",
    )
    .first()
    .waitFor();
  await people.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: join(artifacts, "approver-before-search.png") });
  const source = page.getByLabel("Slack bot Credential Source for people search", { exact: true });
  assert.equal(await source.count(), 1);
  await people.fill("UOTHER123");
  await people.press("Enter");
  await page.locator('.channel-directory-chip[data-value="UOTHER123"]').waitFor();
  await page.getByRole("button", { name: "Remove selected person 1 (name unavailable)" }).click();
  await page
    .getByLabel("Slack bot Credential Source for people search", { exact: true })
    .selectOption(bot.id);
  denied = true;
  await people.fill("denied");
  // The API named no grant here, so the Console names the Source permission.
  await page.getByText(SLACK_LOOKUP_DENIED).waitFor();
  denied = false;
  await people.fill("nobody");
  await page.getByText("No matches found. Try another name or paste an exact ID.").waitFor();
  const search = await discoveryResponse(page, directoryUrl, () => people.fill("free"));
  const userLookup = { provider: "slack", sourceId: bot.id, kind: "users" };
  assert.deepEqual(lookupBody(search.request().postDataJSON()), { ...userLookup, query: "free" });
  await page.getByRole("option", { name: /Freeman Example.*@freeman/ }).waitFor();
  await people.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: join(artifacts, "approver-results.png") });
  await people.press("ArrowDown");
  await people.press("Enter");
  // Hold name resolution at the first selected frame. The search result already identified this person.
  const selected = await within(
    lookupStarted.promise,
    "the held name lookup for the selected person",
  );
  assert.deepEqual(selected, { ...userLookup, ids: ["UTEST123"] });
  const chip = page.locator(".channel-directory-chip");
  assert.equal(await chip.locator("span").innerText(), "Freeman Example (@freeman)");
  await chip
    .getByRole("button", { name: "Remove Freeman Example (@freeman)", exact: true })
    .waitFor();
  releaseLookup.resolve();
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("Approver search Agent");
  await enterManualModel(page, "synthetic-model-key", "gpt-5.1");
  await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  const body = lastBody(pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents`));
  assert.deepEqual(body.pluginApprovers, [{ channel: "slack", id: "team:TTEST123:user:UTEST123" }]);
  const configuration = lastBody(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/configurations`),
  );
  assert.equal(
    configuration.secretBindings === undefined
      ? undefined
      : record(configuration.secretBindings).SLACK_BOT_TOKEN,
    undefined,
  );
});

test("Create Agent keeps the search Source out of plugin approver lookups", async (t) => {
  const pluginId = "occ-plugin:diffs";
  const preset = {
    name: "OpenClaw approvers",
    template: {
      configuration: { values: nativeValues("approver-privacy") },
      agent: {
        plugins: {
          [pluginId]: { enabled: true, approvers: [{ channel: "slack", id: "UOTHER123" }] },
        },
      },
    },
  };
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Approver privacy",
    {
      defaultPresets: [preset],
    },
  );
  const driver = new OCCPluginDriver();
  controller(fixture).registerDriver(driver);
  controller(fixture).selectDriver("plugin", driver.id);
  const bot = (await enroll("Search bot")).source;
  const { page } = await newPage(t, fixture, { browser });
  const lookupPath = `/namespaces/${namespace.id}/channel-directory/lookup`;
  let attempts = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === fixture.origin && url.pathname === lookupPath) {
      attempts++;
    }
  });
  const emptyDirectory = directoryResponse({
    workspaceId: "TTEST123",
    candidates: [],
    complete: true,
  });
  await page.route(fixture.origin + lookupPath, (route) => route.fulfill(emptyDirectory));
  await page.clock.install();
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption({ label: preset.name });
  await page.getByRole("button", { name: "Use Preset", exact: true }).click();
  await openAdvancedSettings(page);
  await openCreateTab(page, "plugins");
  await page.getByLabel("Default plugin approvers mode").selectOption("chosen");
  await page
    .getByLabel("Slack bot Credential Source for people search", { exact: true })
    .selectOption(bot.id);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: pluginId, exact: true }).click();
  const pluginPeople = dialog.getByRole("combobox", {
    name: `${pluginId} plugin approvers people`,
    exact: true,
  });
  await pluginPeople.fill("unrelated");
  await dialog
    .getByText(
      "Select a Slack bot token Credential Source to search by name. You can still paste exact IDs.",
    )
    .first()
    .waitFor();
  // The hint renders before the debounced lookup would send the unrelated name.
  await page.clock.runFor(300);
  await settlePageRequests(page);
  assert.equal(attempts, 0, "the plugin picker must not use the default search Source");
});

async function savedSlackDirectoryAgent(t: TestContext, options: { harnessAuth?: null } = {}) {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Slack directory picker",
  );
  // Plugin and tool overrides need a Driver that advertises them; Codex offers only the default.
  const pluginDriver = new OCCPluginDriver();
  controller(fixture).registerDriver(pluginDriver);
  controller(fixture).selectDriver("plugin", pluginDriver.id);
  const appSource = (await enroll("Slack app token", "xapp")).source;
  const botSource = (await enroll("Slack bot token")).source;
  const slack = {
    enabled: true,
    mode: "socket",
    appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
    botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
    dmPolicy: "disabled",
    channels: { CEXIST123: { requireMention: true, users: ["*"] } },
  };
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Slack Directory Agent",
      nativeValues("slack-directory", { channels: { slack } }),
      {
        // Channels need a dedicated Agent workload, which Agent save checks.
        executionMode: "dedicated",
        ...options,
        secretBindings: {
          SLACK_APP_TOKEN: { source: appSource.ref, delivery: { type: "env" } },
          SLACK_BOT_TOKEN: { source: botSource.ref, delivery: { type: "env" } },
        },
      },
    ),
  );
  const pluginId = "occ-plugin:diffs";
  const toolId = "diffs";
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    plugins: { [pluginId]: { enabled: true, tools: { [toolId]: { enabled: true } } } },
  });
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  return { fixture, namespace, agent, pluginId, toolId, botSource, page, requests };
}

test("Paging a saved tool's approvers keeps the focused search and new people in view", async (t) => {
  const { fixture, namespace, agent, pluginId, toolId, botSource, page, requests } =
    await savedSlackDirectoryAgent(t, { harnessAuth: null });
  // Short enough that reaching the directory pager scrolls the search above the framed detail pane.
  await page.setViewportSize({ width: 1440, height: 400 });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const browse = { sourceId: botSource.id, kind: "users", agentId: agent.id, provider: "slack" };
  const lookupPath = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const directoryUrl = `${fixture.origin}${lookupPath}`;
  const workspace = { workspaceId: "TTEST123", workspaceName: "Test workspace" };
  // The picker splits this one directory response into five people, then two.
  const candidates = [
    { id: "UTEST101", displayName: "Alex Chen", name: "alex.chen" },
    { id: "UTEST102", displayName: "Alex Chen", name: "alex.c" },
    { id: "UTEST103", displayName: "Sam Lee", name: "sam.lee" },
    { id: "UTEST104", displayName: "Riley Park", name: "riley.park" },
    { id: "UTEST105", displayName: "Morgan Kim", name: "morgan.kim" },
    { id: "UTEST106", displayName: "Jordan Bell", name: "jordan.bell" },
    { id: "UTEST107", displayName: "Taylor Reed", name: "taylor.reed" },
  ];
  const meta = directoryMeta();
  await page.route(directoryUrl, (route) => {
    const body = lookupBody(route.request().postDataJSON());
    const data =
      body.kind === "users" && !body.ids && !body.query && !body.cursor
        ? { ...workspace, candidates, complete: false, nextCursor: "more-people" }
        : {
            ...workspace,
            candidates:
              body.kind === "channels" && (!body.ids || body.ids.includes("CEXIST123"))
                ? [{ id: "CEXIST123", name: "existing-room" }]
                : candidates.filter(({ id }) => body.kind === "users" && body.ids?.includes(id)),
            complete: true,
          };
    return route.fulfill(directoryResponse(data, meta));
  });
  const catalog = responseTo(page, "POST", `${fixture.origin}${path}/plugins`);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  assert.equal((await catalog).status(), 200);
  await waitForEnabled(dialog.getByText("Load plugins", { exact: true }));
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await pluginRow(dialog, pluginId).click();
  const tool = dialog.locator(`details.plugin-tool-row[data-tool="${toolId}"]`);
  await tool.locator("summary").click();
  const mode = tool.getByRole("combobox", { name: / tool approvers mode$/u });
  for (let i = 0; i < 10 && !(await mode.evaluate(hasVisibleFocus)); i++) {
    await page.keyboard.press("Tab");
  }
  assert.ok(await mode.evaluate(hasVisibleFocus));
  await page.keyboard.press("End");
  assert.equal(await mode.inputValue(), "chosen");
  const people = tool.getByRole("combobox", { name: / tool approvers people$/u });
  const next = tool.getByRole("button", { name: "Next page" });
  const previous = tool.getByRole("button", { name: "Previous page" });
  const pane = dialog.locator(".plugin-detail");
  const draft = page.locator("#agent-plugins");
  const before = await draft.inputValue();
  const first = await discoveryResponse(page, directoryUrl, () => page.keyboard.press("Tab"));
  assert.deepEqual(lookupBody(first.request().postDataJSON()), browse);
  const morgan = tool.getByRole("option", { name: /Morgan Kim.*@morgan\.kim/u });
  await morgan.waitFor();

  function ringFits(box: Element) {
    const clip = box.closest(".plugin-detail")!;
    const style = getComputedStyle(box);
    const width = parseFloat(style.outlineWidth);
    const ring = width + parseFloat(style.outlineOffset);
    const top = clip.getBoundingClientRect().top + clip.clientTop;
    const rect = box.getBoundingClientRect();
    return width > 0 && rect.top - ring >= top && rect.bottom + ring <= top + clip.clientHeight;
  }

  // A clipped option is still "visible" to Playwright. Hit-test each label without scrolling it.
  async function expectPage(identities: [string, string][]) {
    await nextFrames(page);
    for (const [name, handle] of identities) {
      const option = tool.getByRole("option").filter({ hasText: handle });
      assert.equal(await option.getAttribute("aria-selected"), "false");
      for (const label of [name, handle]) {
        assert.ok(
          await option.getByText(label, { exact: true }).evaluate((node) => {
            const { left, right, top, bottom } = node.getBoundingClientRect();
            return [left + 1, right - 1].every((x) =>
              [top + 1, bottom - 1].every((y) => node.contains(document.elementFromPoint(x, y))),
            );
          }),
          `${label} is readable in the scrolled pane`,
        );
      }
    }
    assert.ok(await people.evaluate(hasVisibleFocus));
    assert.ok(
      await tool.locator(".channel-directory-input").evaluate(ringFits),
      "the search and its focus ring fit inside the pane",
    );
    assert.equal(await people.getAttribute("aria-activedescendant"), null);
    assert.equal(await tool.locator(".channel-directory-chip").count(), 0);
    assert.equal(await draft.inputValue(), before);
  }

  // Check the focus ring on first entry, before scrolling to the pager or any result.
  await expectPage([]);
  assert.equal(pathRequests(requests, "POST", lookupPath).length, 1);
  await next.evaluate((node) => node.scrollIntoView({ block: "end" }));
  assert.ok(
    await people.evaluate(
      (node) =>
        node.getBoundingClientRect().bottom <
        node.closest(".plugin-detail")!.getBoundingClientRect().top,
    ),
    "reaching Next has scrolled the search above the pane",
  );
  await next.click();
  await expectPage([
    ["Jordan Bell", "@jordan.bell"],
    ["Taylor Reed", "@taylor.reed"],
  ]);
  await previous.evaluate((node) => node.scrollIntoView({ block: "end" }));
  await previous.press("Enter");
  await expectPage([["Alex Chen", "@alex.chen"]]);
  assert.equal(pathRequests(requests, "POST", lookupPath).length, 1);

  // A later cursor reply must respect a scroll the reader made while waiting.
  await next.click();
  await tool.getByRole("option", { name: /Taylor Reed.*@taylor\.reed/u }).waitFor();
  const more = { id: "UTEST108", displayName: "Casey Hill", name: "casey.hill" };
  const held = await holdRequests(t, page, directoryUrl, {
    method: "POST",
    once: true,
    fulfill: { json: { data: { ...workspace, candidates: [more], complete: true }, meta } },
  });
  await next.click();
  await held.requested;
  assert.equal(lastBody(pathRequests(requests, "POST", lookupPath)).cursor, "more-people");
  await nextFrames(page);
  const height = await pane.evaluate((node) => node.clientHeight);
  await pane.hover({ position: { x: 2, y: 2 } });
  const beforeWheel = await pane.evaluate((node) => node.scrollTop);
  await page.mouse.wheel(0, -2 * height);
  await page.waitForFunction(() => {
    const input = document.activeElement;
    const clip = input?.closest(".plugin-detail");
    return input && clip && input.getBoundingClientRect().top > clip.getBoundingClientRect().bottom;
  });
  await nextFrames(page);
  const moved = await pane.evaluate((node) => node.scrollTop);
  assert.ok(moved < beforeWheel, "the wheel moved the pane up while the reply was held");
  const continuation = await discoveryResponse(page, directoryUrl, async () => held.release());
  assert.deepEqual(lookupBody(continuation.request().postDataJSON()), {
    ...browse,
    cursor: "more-people",
  });
  await tool.getByRole("option", { name: /Casey Hill.*@casey\.hill/u }).waitFor();
  await nextFrames(page);
  assert.equal(await pane.evaluate((node) => node.scrollTop), moved);
  assert.equal(await people.evaluate((node) => node === document.activeElement), true);
  assert.equal(await draft.inputValue(), before);
  await settlePageRequests(page);
  assert.equal(pathRequests(requests, "POST", lookupPath).length, 2);
  assert.deepEqual(pathRequests(requests, "PATCH", path), []);

  // On a phone, selecting Morgan wraps the last row and makes the results scrollable.
  await page.setViewportSize({ width: 390, height: 700 });
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await morgan.waitFor();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  const results = tool.getByRole("listbox");
  await results.getByRole("option", { selected: true }).waitFor();
  const selected = await draft.inputValue();

  await page.keyboard.press("Tab");
  assert.ok(await results.evaluate((node) => node.matches(":focus-visible")));
  assert.ok(await results.evaluate(ringFits), "results focus ring fits inside the pane");
  await page.keyboard.press("End");
  await page.waitForFunction(() => {
    const list = document.activeElement;
    return list && list.scrollTop > 0 && list.scrollTop + list.clientHeight === list.scrollHeight;
  });
  await page.keyboard.press("Tab");
  assert.ok(await next.evaluate(hasVisibleFocus));
  assert.equal(await morgan.getAttribute("aria-selected"), "true");
  assert.equal(await draft.inputValue(), selected);
  assert.deepEqual(pathRequests(requests, "PATCH", path), []);
});

test("An IME can compose an approver name without selecting a Slack user", async (t) => {
  const { fixture, namespace, agent, page, requests } = await savedSlackDirectoryAgent(t, {
    harnessAuth: null,
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const directoryUrl = `${fixture.origin}/namespaces/${namespace.id}/channel-directory/lookup`;
  const person = { id: "UTEST105", name: "minseo.kim", displayName: "김민서" };
  const queries: string[] = [];
  await page.route(directoryUrl, (route) => {
    const body = lookupBody(route.request().postDataJSON());
    if (body.query !== undefined) {
      queries.push(body.query);
    }
    const matches = body.ids
      ? body.ids.includes(person.id)
      : person.displayName.includes(body.query ?? "");
    const candidates = body.kind === "users" && matches ? [person] : [];
    return route.fulfill(directoryResponse({ ...completeDirectory, candidates }));
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByLabel("Default plugin approvers mode", { exact: true }).selectOption("chosen");
  const people = page.getByRole("combobox", { name: "Default plugin approvers people" });
  const match = page.getByRole("option", { name: /김민서.*@minseo\.kim/u });
  const clean = page.getByText("No plugin changes to save.", { exact: true });
  await people.focus();
  await match.waitFor();
  await clean.waitFor();

  // Let Chromium own the preedit so the picker receives real composing key events.
  const cdp = await page.context().newCDPSession(page);
  const keys = await people.evaluateHandle((node) => {
    const seen: { key: string; composing: boolean; trusted: boolean }[] = [];
    node.addEventListener("keydown", (event) => {
      if (event instanceof KeyboardEvent) {
        seen.push({ key: event.key, composing: event.isComposing, trusted: event.isTrusted });
      }
    });
    return seen;
  });
  const response = await discoveryResponse(page, directoryUrl, async () => {
    await cdp.send("Input.imeSetComposition", { text: "김", selectionStart: 1, selectionEnd: 1 });
  });
  assert.equal(lookupBody(response.request().postDataJSON()).query, "김");
  await match.waitFor();
  await page.keyboard.press("ArrowDown");
  const activeDuringComposition = await people.getAttribute("aria-activedescendant");
  await page.keyboard.press("Enter");
  assert.deepEqual(await keys.jsonValue(), [
    { key: "ArrowDown", composing: true, trusted: true },
    { key: "Enter", composing: true, trusted: true },
  ]);
  await settlePageRequests(page);
  assert.equal(await people.inputValue(), "김");
  assert.equal(activeDuringComposition, null);
  assert.deepEqual(queries, ["김"]);
  assert.equal(await people.evaluate((node) => node === document.activeElement), true);
  assert.equal(await people.getAttribute("aria-activedescendant"), null);
  assert.equal(await page.locator(".channel-directory-chip").count(), 0);
  assert.equal(await match.isVisible(), true);
  assert.equal(await match.getAttribute("aria-selected"), "false");
  assert.equal(await clean.isVisible(), true);

  // Finish the composition, then deliberately choose the same person with the keyboard.
  await page.keyboard.insertText("김");
  await match.waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page
    .locator('.channel-directory-chip[data-value="team:TTEST123:user:UTEST105"]')
    .getByText("김민서 (@minseo.kim)")
    .waitFor();
  await page.getByText("Unsaved plugin changes.", { exact: true }).waitFor();
  assert.deepEqual(pathRequests(requests, "PATCH", path), []);
});

test("A saved plugin keeps an unfinished approver search when its catalog loads", async (t) => {
  const { fixture, namespace, agent, pluginId, toolId, botSource, page, requests } =
    await savedSlackDirectoryAgent(t, { harnessAuth: null });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const catalogUrl = `${fixture.origin}${path}/plugins`;
  const directoryUrl = `${fixture.origin}/namespaces/${namespace.id}/channel-directory/lookup`;
  // Only the directory is simulated. Hold the real catalog after the controller has answered.
  await page.route(directoryUrl, (route) =>
    route.fulfill(
      directoryResponse({
        ...completeDirectory,
        candidates: [{ id: "UTEST123", name: "alex", displayName: "Alex" }],
      }),
    ),
  );
  const held = await holdRequests(t, page, catalogUrl, {
    method: "POST",
    once: true,
    afterServer: true,
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const response = await held.requested;
  assert.equal(response?.status(), 200, "the server returned a successful catalog");
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  const load = dialog.getByText("Load plugins", { exact: true });
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  const item = pluginRow(dialog, pluginId);
  await item.click();
  const card = pluginCard(dialog, pluginId);
  const mode = card.getByRole("combobox", { name: / plugin approvers mode$/u });
  const people = card.locator('input[role="combobox"][aria-label$=" plugin approvers people"]');
  const result = card.getByRole("option", { name: /Alex.*@alex/u });
  const draft = { [pluginId]: { enabled: true, tools: { [toolId]: { enabled: true } } } };

  async function lookup(query: string | undefined, action: () => Promise<void>) {
    const answer = await discoveryResponse(page, directoryUrl, action);
    assert.deepEqual(lookupBody(answer.request().postDataJSON()), {
      provider: "slack",
      kind: "users",
      sourceId: botSource.id,
      agentId: agent.id,
      ...(query ? { query } : {}),
    });
    await result.waitFor();
  }

  // Searching for a first approver has not changed the saved plugin selection.
  async function expectSearch(query: string) {
    await settlePageRequests(page);
    assert.equal(await item.getAttribute("aria-current"), "true");
    assert.deepEqual(JSON.parse(await page.locator("#agent-plugins").inputValue()), draft);
    assert.deepEqual(pathRequests(requests, "PATCH", path), []);
    assert.equal(await mode.inputValue(), "chosen");
    assert.equal(await people.isVisible(), true);
    assert.equal(await people.evaluate((node) => node === node.ownerDocument.activeElement), true);
    assert.equal(await people.inputValue(), query);
    assert.equal(await people.getAttribute("aria-expanded"), "true");
    assert.equal(await result.isVisible(), true);
    assert.equal(await result.getAttribute("aria-selected"), "false");
  }

  assert.equal(await mode.inputValue(), "inherit");
  await mode.selectOption("chosen");
  await lookup(undefined, () => people.click());
  await lookup("Ale", () => page.keyboard.insertText("Ale"));
  await expectSearch("Ale");

  // Configured hides the load button, but it only becomes enabled once the page handles the reply.
  assert.equal(await load.isEnabled(), false);
  await discoveryResponse(page, catalogUrl, async () => held.release());
  await waitForEnabled(load);
  await nextFrames(page);
  await expectSearch("Ale");
  await lookup("Alex", () => page.keyboard.press("x"));
  await expectSearch("Alex");
  assert.equal(pathRequests(requests, "POST", `${path}/plugins`).length, 1);
});

test("Agent plugin approver selectors save inheritance and workspace-qualified users", async (t) => {
  const { fixture, namespace, agent, pluginId, toolId, botSource, page, requests } =
    await savedSlackDirectoryAgent(t);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const lookupPath = `/namespaces/${namespace.id}/channel-directory/lookup`;
  const directoryUrl = fixture.origin + lookupPath;
  const directoryRequests = () => requests.filter((request) => request.path === lookupPath);
  const userLookup = {
    provider: "slack",
    sourceId: botSource.id,
    kind: "users",
    agentId: agent.id,
  };
  let directoryAvailable = true;
  let directoryDenied = false;
  let nameDelivery: Promise<void> | undefined;
  // The browser test owns Console selection and saved API state; only provider directory data is simulated.
  await page.route(directoryUrl, async (route) => {
    const body = lookupBody(route.request().postDataJSON());
    if (body.kind === "users" && body.ids?.includes("UTEST123")) {
      await nameDelivery;
    }
    if (directoryDenied) {
      await route.fulfill(
        apiErrorResponse(
          403,
          "FORBIDDEN",
          callerDenied("Credential Source operate", "a Credential Source this request uses"),
        ),
      );
      return;
    }
    if (!directoryAvailable) {
      await route.fulfill(apiErrorResponse(501, "NOT_IMPLEMENTED", "Directory unavailable"));
      return;
    }
    const candidates =
      body.kind === "users"
        ? [{ id: "UTEST123", name: "alex", displayName: "Alex" }]
        : [
            { id: "CEXIST123", name: "existing-room" },
            { id: "CTEST456", name: "release-room" },
          ];
    const matches = body.ids
      ? candidates.filter((candidate) => body.ids?.includes(candidate.id))
      : candidates;
    await route.fulfill(directoryResponse({ ...completeDirectory, candidates: matches }));
  });

  const pluginsUrl = detailUrl(fixture, namespace.id, agent.id, "draft", "plugins");
  await login(page, fixture, pluginsUrl);
  const defaultMode = page.getByLabel("Default plugin approvers mode", { exact: true });
  await defaultMode.selectOption("chosen");
  assert.equal(
    await accessibleDescription(defaultMode),
    "No Slack users selected. OpenClaw routing will apply.",
  );
  const people = page.getByRole("combobox", {
    name: "Default plugin approvers people",
    exact: true,
  });
  const picker = people.locator("..").locator("..");
  await people.focus();
  await picker.getByRole("option", { name: /Alex.*@alex/ }).waitFor();
  const browse = directoryRequests()[0];
  assert.ok(browse);
  assert.equal(browse.method, "POST");
  assert.deepEqual(lookupBody(browse.body), userLookup);
  const searched = await discoveryResponse(page, directoryUrl, () => people.fill("Alex"));
  assert.deepEqual(lookupBody(searched.request().postDataJSON()), { ...userLookup, query: "Alex" });
  const result = picker.getByRole("option", { name: /Alex.*@alex/ });
  await result.waitFor();
  const resultNode = await result.elementHandle();
  assert.ok(resultNode);
  const lookupCount = directoryRequests().length;
  const sessionPath = `${fixture.origin}/api/auth/session`;
  const session = await holdRequests(t, page, sessionPath, { afterServer: true, timeout: 0 });

  // Refocus checks access without discarding an open search or repeating its lookup.
  const beforeRefocus = requests.length;
  await page.evaluate(() => {
    globalThis.dispatchEvent(new Event("focus"));
    globalThis.document.dispatchEvent(new Event("visibilitychange"));
  });
  await session.requested;
  await page.locator('.content [aria-live="polite"][inert]').waitFor();
  await nextFrames(page);
  // While the session answer is held the view stays inert with the search still open, and the
  // check has not gone on to read the Namespaces.
  assert.equal(await people.inputValue(), "Alex");
  assert.equal(await people.getAttribute("aria-expanded"), "true");
  assert.equal(await resultNode.evaluate((node) => node.isConnected), true);
  assert.deepEqual(pathRequests(requests.slice(beforeRefocus), "GET", "/namespaces"), []);
  session.release();
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(await people.inputValue(), "Alex");
  assert.equal(await people.getAttribute("aria-expanded"), "true");
  assert.equal(await resultNode.evaluate((node) => node.isConnected), true);
  assert.equal(directoryRequests().length, lookupCount);
  await page.unroute(sessionPath);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).focus();
  assert.equal(await people.getAttribute("aria-expanded"), "false");
  const peopleNode = await people.elementHandle();
  assert.ok(peopleNode);
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await people.waitFor({ state: "detached" });
  assert.equal(await peopleNode.evaluate((node) => node.isConnected), false);
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await people.waitFor();
  assert.equal(await peopleNode.evaluate((node) => node.isConnected), true);
  assert.equal(await resultNode.evaluate((node) => node.isConnected), true);
  assert.equal(await people.inputValue(), "Alex");
  async function alexLookup() {
    const request = await page.waitForRequest(
      (request) =>
        request.url() === directoryUrl &&
        request.method() === "POST" &&
        lookupBody(request.postDataJSON()).ids?.includes("UTEST123") === true,
    );
    assert.deepEqual(lookupBody(request.postDataJSON()), { ...userLookup, ids: ["UTEST123"] });
    return request;
  }
  async function expectAlexResponse(request: Request) {
    const response = await within(
      request.response(),
      "the selected Slack user's directory response",
    );
    assert.equal(response?.status(), 200);
  }
  await people.focus();
  await result.waitFor();
  const [selected] = await Promise.all([alexLookup(), result.click()]);
  await expectAlexResponse(selected);
  await picker
    .locator('.channel-directory-chip[data-value="team:TTEST123:user:UTEST123"]')
    .getByText("Alex (@alex)")
    .waitFor();
  const selectedPeopleNode = await people.elementHandle();
  assert.ok(selectedPeopleNode);
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await people.waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await people.waitFor();
  assert.equal(await selectedPeopleNode.evaluate((node) => node.isConnected), true);
  assert.equal(
    await picker
      .locator('.channel-directory-chip[data-value="team:TTEST123:user:UTEST123"]')
      .count(),
    1,
  );
  await picker.getByRole("button", { name: "Remove Alex (@alex)", exact: true }).click();
  await people.fill("team:TOTHER123:user:UTEST123");
  await people.press("Enter");
  await picker
    .getByText("This bot belongs to workspace TTEST123. Enter a user in that workspace.")
    .waitFor();
  assert.deepEqual(
    await statusTone(
      picker.getByText("This bot belongs to workspace TTEST123. Enter a user in that workspace."),
    ),
    { className: "status", tone: "danger", role: "alert" },
  );
  directoryAvailable = false;
  await people.fill("UTEST999");
  await picker.getByText("Slack directory lookup is not enabled for this installation.").waitFor();
  await people.press("Enter");
  await picker
    .locator('.channel-directory-chip[data-value="UTEST999"]')
    .getByText("Name unavailable")
    .waitFor();
  await picker
    .getByRole("button", { name: "Remove selected person 1 (name unavailable)", exact: true })
    .click();
  // The lookup checks several grants, so a refusal shows the one the API names (finding D753).
  directoryDenied = true;
  await people.fill("UTEST998");
  await picker
    .getByText(
      refusedNamed(
        "Slack lookup",
        "Credential Source operate",
        "a Credential Source this request uses",
      ),
    )
    .waitFor();
  directoryDenied = false;
  directoryAvailable = true;
  await people.fill("Alex");
  await picker.getByRole("option", { name: /Alex.*@alex/ }).click();
  assert.equal(
    await picker
      .locator('.channel-directory-chip[data-value="team:TTEST123:user:UTEST123"]')
      .count(),
    1,
  );
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const pluginDialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await pluginDialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await pluginDialog.locator(`[data-plugin-id="${pluginId}"] .plugin-list-item`).click();
  const pluginMode = pluginDialog.getByLabel(`${pluginId} plugin approvers mode`);
  await pluginMode.selectOption("none");
  assert.equal(await accessibleDescription(pluginMode), "No Slack user can approve.");
  const toolRow = pluginDialog.locator(`details.plugin-tool-row[data-tool="${toolId}"]`);
  await toolRow.locator("summary").click();
  const toolMode = toolRow.getByLabel(`${toolId} tool approvers mode`);
  await toolMode.selectOption("chosen");
  assert.equal(
    await accessibleDescription(toolMode),
    "Select people to replace the inherited approvers.",
  );
  const toolPeople = toolRow.getByRole("combobox", {
    name: `${toolId} tool approvers people`,
    exact: true,
  });
  directoryAvailable = false;
  await toolPeople.fill("UTEST123");
  await toolRow.getByText("Slack directory lookup is not enabled for this installation.").waitFor();
  await toolPeople.press("Enter");
  assert.equal(await accessibleDescription(toolMode), "1 Slack approver selected.");
  await pluginDialog.getByRole("button", { name: "Done", exact: true }).click();

  async function saveAndReadAgent() {
    const patch = responseTo(page, "PATCH", fixture.origin + path);
    await page.getByRole("button", { name: "Save plugin selections" }).click();
    assert.equal((await patch).status(), 200);
    const read = await fixture.request("GET", path);
    assert.equal(read.status, 200);
    return responseData(read);
  }

  const saved = await saveAndReadAgent();
  const approvers = [{ channel: "slack", id: "team:TTEST123:user:UTEST123" }];
  assert.deepEqual(lastBody(pathRequests(requests, "PATCH", path)).pluginApprovers, approvers);
  assert.deepEqual(saved.pluginApprovers, approvers);
  const plugin = record(record(saved.plugins)[pluginId]);
  assert.deepEqual(plugin.approvers, []);
  assert.deepEqual(record(record(plugin.tools)[toolId]).approvers, [
    { channel: "slack", id: "UTEST123" },
  ]);
  directoryAvailable = true;

  const removeAlex = picker.getByRole("button", { name: "Remove Alex (@alex)", exact: true });
  async function reopenWithPendingName(target: "search" | "remove") {
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    // Saving can refresh names in the old document. Hold only lookups started after navigation.
    const navigated = page.waitForEvent(
      "framenavigated",
      (frame) => frame === page.mainFrame() && frame.url() === pluginsUrl.href,
    );
    const lookup = navigated.then(() => {
      nameDelivery = release.promise;
      return alexLookup();
    });
    const [request] = await Promise.all([lookup, page.goto(pluginsUrl.href)]);
    const loading = picker.getByRole("button", {
      name: "Remove selected person 1 (loading name…)",
      exact: true,
    });
    await loading.waitFor();
    await defaultMode.press("Tab");
    assert.ok(
      await loading.evaluate(hasVisibleFocus),
      "Tab reaches Remove before the name arrives",
    );
    if (target === "search") {
      await page.keyboard.press("Tab");
      assert.ok(await people.evaluate(hasVisibleFocus));
    } else {
      await page.keyboard.down("Space");
    }
    release.resolve();
    await expectAlexResponse(request);
    await picker
      .locator('.channel-directory-chip[data-value="team:TTEST123:user:UTEST123"]')
      .getByText("Alex (@alex)", { exact: true })
      .waitFor();
    assert.ok(
      await (target === "search" ? people : removeAlex).evaluate(hasVisibleFocus),
      "Resolving the saved name keeps visible focus where the user left it",
    );
    assert.equal(
      await page.getByRole("button", { name: "Save plugin selections" }).isDisabled(),
      true,
    );
  }

  await reopenWithPendingName("search");

  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const reopenedPlugins = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await reopenedPlugins.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await reopenedPlugins.locator(`[data-plugin-id="${pluginId}"] .plugin-list-item`).click();
  const reopenedTool = reopenedPlugins.locator(`details.plugin-tool-row[data-tool="${toolId}"]`);
  await reopenedTool.locator("summary").click();
  await reopenedTool.getByLabel(`${toolId} tool approvers mode`).selectOption("inherit");
  await reopenedPlugins.getByRole("button", { name: "Done", exact: true }).click();
  const inherited = await saveAndReadAgent();
  const inheritedPlugin = record(record(inherited.plugins)[pluginId]);
  assert.deepEqual(inheritedPlugin.approvers, []);
  assert.deepEqual(record(inheritedPlugin.tools)[toolId], { enabled: true });

  // Releasing Space after the label changes still removes the selected person from the draft.
  await reopenWithPendingName("remove");
  await page.keyboard.up("Space");
  assert.equal(await removeAlex.count(), 0);
  assert.equal(
    await accessibleDescription(defaultMode),
    "No Slack user can approve until people are selected.",
  );
  await page.getByText("Unsaved plugin changes.", { exact: true }).waitFor();
  await defaultMode.selectOption("inherit");
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  assert.equal(await defaultMode.inputValue(), "inherit");
  const cleared = await saveAndReadAgent();
  assert.equal(lastBody(pathRequests(requests, "PATCH", path)).pluginApprovers, null);
  assert.equal(Object.hasOwn(cleared, "pluginApprovers"), false);

  const savedNotice = page.getByText("Plugin selections saved.", { exact: true });
  await savedNotice.waitFor();
  // The old editor announces the save before the replacement can accept the next edit.
  await waitForEnabled(page.getByRole("button", { name: "Configure plugins", exact: true }));
  assert.equal(await defaultMode.locator("option:checked").textContent(), "Use OpenClaw routing");
  assert.equal(await accessibleDescription(defaultMode), "No default approver list is set.");

  await defaultMode.selectOption("none");
  assert.equal(await savedNotice.isVisible(), false, "The new approver draft is unsaved");
  assert.equal(await page.getByText("Unsaved plugin changes.", { exact: true }).isVisible(), true);
  await defaultMode.selectOption("chosen");
  assert.equal(
    await accessibleDescription(defaultMode),
    "No Slack user can approve until people are selected.",
  );
});

test("Unsaved default plugin approvers block deployment after leaving Plugins", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createRuntimeAuthFixture(t, "Unsaved plugin approvers");
  const namespace = entity(namespaceValue);
  const pluginDriver = new OCCPluginDriver();
  controller(fixture).registerDriver(pluginDriver);
  controller(fixture).selectDriver("plugin", pluginDriver.id);
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Approver Draft Agent",
      nativeValues("approver-draft"),
      { executionMode: "embedded", harnessAuth: { method: "runtime" } },
    ),
  );
  const { page } = await newPage(t, fixture, { browser });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "plugins");
  await login(page, fixture, url);
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  const plugins = page.getByRole("tab", { name: "Plugins", exact: true });
  const mode = page.getByLabel("Default plugin approvers mode", { exact: true });
  await waitForEnabled(deploy);

  const cleanNotice = page.getByText("No plugin changes to save.", { exact: true });
  const unsavedNotice = page.getByText("Unsaved plugin changes.", { exact: true });
  await cleanNotice.waitFor();
  await mode.selectOption("none");
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(await cleanNotice.isVisible(), false, "The approver draft has changes to save");
  assert.equal(await unsavedNotice.isVisible(), true);
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByRole("heading", { name: "Channels", exact: true }).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await page.getByRole("heading", { name: "Channels", exact: true }).waitFor();
  await plugins.click();
  assert.equal(await mode.inputValue(), "none");
  await page
    .getByText("Save or discard plugin changes before deploying.", { exact: true })
    .waitFor();
  assert.equal(await deploy.isDisabled(), true);

  // Moving focus during Save defers its live-region announcement until after the editor rebuilds.
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const patchUrl = new URL(path, fixture.origin).href;
  const held = await holdRequests(t, page, patchUrl, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  const save = page.getByRole("button", { name: "Save plugin selections", exact: true });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const saved = responseTo(page, "PATCH", patchUrl);
  await save.press("Enter");
  assert.equal((await held.requested)?.status(), 200);
  await plugins.focus();
  held.release();
  assert.equal((await saved).status(), 200);
  await waitForEnabled(deploy);
  assert.equal(await plugins.evaluate((tab) => tab === document.activeElement), true);

  const savedNotice = page.getByText("Plugin selections saved.", { exact: true });
  assert.equal(await savedNotice.isVisible(), false, "The save announcement is pending");
  await mode.selectOption("inherit");
  await page.clock.runFor(200);
  assert.equal(await savedNotice.isVisible(), false, "The new approver draft is unsaved");
  assert.equal(await unsavedNotice.isVisible(), true);
  assert.equal(await save.isEnabled(), true);
  assert.equal(await deploy.isDisabled(), true);
  assert.deepEqual(responseData(await fixture.request("GET", path)).pluginApprovers, []);
});

// A member who can only read the Agent sees the draft's saved default approvers, which the next
// deployment uses. The approver field waits for the policy capabilities, a read that needs Agent
// update and is skipped for this reader, so they show as text, as a version's snapshot does
// (finding 2447).
test("A reader sees the version draft's default plugin approvers and can read long plugin JSON", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Reader plugin approvers", {
    dedicatedModelDelivery: () => "direct",
  });
  const pluginDriver = new CodexPluginDriver();
  fixture.controller.registerDriver(pluginDriver);
  fixture.controller.selectDriver("plugin", pluginDriver.id);
  const token = await fixture.createStaticSource(
    namespace.id,
    "Reader plugin fixture token",
    "at-controlled-console-token",
    "codex-pat",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Reader Approver Agent",
    nativeValues("reader-approvers", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: token.id },
      credentialSources: [{ sourceId: token.id }],
    },
  );
  await fixture.grantAgentSourceOperate(agent, token.id);
  const pluginId = `codex-plugin:${"workspace".repeat(6)}@openai-curated-remote`;
  const plugins = { [pluginId]: { enabled: true } };
  const approver = "team:TTEST123:user:UREADER1";
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    harnessAuth: { method: "credential_source", sourceId: token.id },
    credentialSources: [{ sourceId: token.id }],
    plugins,
    pluginApprovers: [{ channel: "slack", id: approver }],
  });
  // Admit a version so the same saved selection is available through both read-only views.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  assert.deepEqual(revision.plugins?.plugins, plugins);
  const reader = record(
    await fixture.createNamespaceMember("approver-reader", namespace.id, [
      ["read", "namespace"],
      ["read", "agent"],
      ["read", "agent_revision"],
      ["read", "configuration"],
    ]),
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"),
    record(reader.credentials),
  );
  await page
    .getByText("These are the version draft's plugin selections, read-only", { exact: false })
    .waitFor();
  const saved = page.locator(".plugin-approvers-saved");
  await saved.getByRole("heading", { name: "Default plugin approvers", exact: true }).waitFor();
  await saved.getByText("The next deployment uses these Agent default approvers.").waitFor();
  assert.deepEqual(await saved.getByRole("listitem").allTextContents(), [`slack: ${approver}`]);
  // No editable field stands in for the text, and no capabilities read answers 403.
  assert.equal(await page.getByLabel("Default plugin approvers mode").isVisible(), false);
  assert.deepEqual(pathRequests(requests, "GET", `${path}/plugins/capabilities`), []);

  const json = page.getByRole("tabpanel", { name: "Plugins", exact: true }).locator("pre");
  async function assertReadableSelections() {
    await json.waitFor();
    assert.equal(await json.textContent(), JSON.stringify(plugins, null, 2));
    // Catch clipping inside the JSON block as well as overflow of the whole page.
    for (const width of [390, 920]) {
      await page.setViewportSize({ width, height: 844 });
      await nextFrames(page);
      const { blockWidth, blockScrollWidth, pageWidth, pageScrollWidth } = await json.evaluate(
        (element) => ({
          blockWidth: element.clientWidth,
          blockScrollWidth: element.scrollWidth,
          pageWidth: document.documentElement.clientWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
        }),
      );
      assert.equal(blockScrollWidth, blockWidth, `Plugin JSON fits its block at ${width}px`);
      assert.ok(pageScrollWidth <= pageWidth, `The page fits the viewport at ${width}px`);
    }
  }

  await assertReadableSelections();
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "plugins").href);
  await page
    .getByText("This version's plugin selections are immutable.", { exact: false })
    .waitFor();
  await assertReadableSelections();
});

test("A saved Agent can clear its selections and default approvers after its catalog is removed", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Removed plugin catalog");
  const namespace = entity(namespaceValue);
  controller(fixture).installPluginDrivers([new CodexPluginDriver(), new OCCPluginDriver()]);
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Disconnected catalog",
      nativeValues("removed-catalog", { harnessId: "codex" }),
      { executionMode: "dedicated", harnessAuth: null },
    ),
  );
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    plugins: { "codex-plugin:calendar@openai-curated-remote": { enabled: true } },
    pluginApprovers: [{ channel: "slack", id: "team:TTEST123:user:UTEST123" }],
  });
  controller(fixture).selectDriver("plugin", "occ-plugin");
  const { page } = await newPage(t, fixture, { browser });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const capabilities = responseTo(
    page,
    "GET",
    new URL(`${path}/plugins/capabilities`, fixture.origin).href,
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  assert.equal((await capabilities).status(), 501, "removed plugin capabilities");
  await page.getByText(/Plugin selections JSON remains editable\./).waitFor();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await dialog.getByRole("button", { name: "Available plugins", exact: true }).click();
  await dialog.getByText(/The selected Plugin Driver does not offer a catalog/).waitFor();
  await dialog.getByText(pluginJsonFallback, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(installationPolicyWarning, { exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  await page.getByLabel("Default plugin approvers mode").selectOption("inherit");
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  await page.getByLabel("Plugin selections JSON", { exact: true }).fill("{}");
  const saved = page.waitForResponse(
    (response) => response.url().endsWith(path) && response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  assert.equal((await saved).status(), 200);
  const fresh = responseData(await fixture.request("GET", path));
  assert.deepEqual(fresh.plugins, {});
  assert.equal(fresh.pluginApprovers, undefined);
  assert.equal(fresh.pluginDriver, undefined);
});

test("Codex Agents offer only default plugin approvers", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Codex plugin approvers");
  const namespace = entity(namespaceValue);
  const pluginDriver = new CodexPluginDriver();
  controller(fixture).registerDriver(pluginDriver);
  controller(fixture).selectDriver("plugin", pluginDriver.id);
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Codex Approver Agent",
      nativeValues("codex-approvers", { harnessId: "codex" }),
      { executionMode: "dedicated", harnessAuth: null },
    ),
  );
  const pluginId = "codex-plugin:calendar@openai-curated-remote";
  const toolId = "app_calendar/create_event";
  const toolPolicy = { enabled: true };
  const selection = { enabled: true, tools: { [toolId]: toolPolicy } };
  const saved = { [pluginId]: { ...selection, toolDefaults: { reviewer: "human" as const } } };
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    plugins: saved,
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture, { browser });
  await page.setViewportSize({ width: 1280, height: 900 });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "plugins");
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, url);
  // Codex approval requests carry no plugin or tool identity, so the API refuses those
  // overrides and the Console must not offer them. The Agent default stays available.
  await page.getByLabel("Default plugin approvers mode").waitFor();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const pluginDialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  await pluginDialog.getByRole("button", { name: pluginId, exact: true }).click();
  const toolRow = pluginDialog.locator(`details.plugin-tool-row[data-tool="${toolId}"]`);
  await toolRow.locator("summary").click();
  await toolRow.getByLabel(`${toolId} require approval for`).waitFor();
  assert.equal(await pluginDialog.getByLabel(`${pluginId} plugin approvers mode`).count(), 0);
  assert.equal(await toolRow.getByLabel(`${toolId} tool approvers mode`).count(), 0);

  const pluginPolicies = pluginDialog.getByRole("group", { name: "Plugin policies", exact: true });
  // The saved plugin ID wraps in two labels while the approval label fits on one line.
  const fields = await pluginPolicies.getByRole("combobox").evaluateAll(async (controls) => {
    await document.fonts.ready;
    return controls.map((control) => ({
      labelHeight: control.closest("label")?.getBoundingClientRect().height ?? 0,
      bottom: control.getBoundingClientRect().bottom,
    }));
  });
  assert.equal(fields.length, 3);
  const heights = fields.map((field) => field.labelHeight);
  assert.ok(
    Math.min(...heights) > 0 && Math.max(...heights) - Math.min(...heights) > 1,
    "Policy labels have different heights",
  );
  const bottoms = fields.map((field) => field.bottom);
  assert.equal(
    Math.max(...bottoms) - Math.min(...bottoms) <= 1,
    true,
    "Plugin policy selectors align below labels that wrap",
  );

  const defaultReviewer = pluginPolicies.getByRole("combobox", { name: / default reviewer$/ });
  const toolReviewer = toolRow.getByRole("combobox", {
    name: `${toolId} reviewer`,
    exact: true,
  });
  const input = page.getByLabel("Plugin selections JSON", { exact: true });
  async function checkReviewer(value: "" | "human" | "auto", label: string) {
    assert.equal(await defaultReviewer.inputValue(), value);
    assert.equal(await toolReviewer.isDisabled(), true);
    assert.equal(await toolReviewer.inputValue(), "");
    assert.equal(await toolReviewer.locator("option:checked").textContent(), label);
    assert.deepEqual(JSON.parse(await input.inputValue()), {
      [pluginId]: value ? { ...selection, toolDefaults: { reviewer: value } } : selection,
    });
  }
  await waitForEnabled(defaultReviewer);
  await checkReviewer("human", "Human");
  await toolRow
    .getByRole("button", { name: "Set reviewer for all tools", exact: true })
    .press("Enter");
  assert.equal(
    await defaultReviewer.evaluate((control) => control === document.activeElement),
    true,
  );

  await defaultReviewer.selectOption("auto");
  await checkReviewer("auto", "Automatic review");

  const pluginEnabled = pluginDialog.getByRole("checkbox", {
    name: `Enable ${pluginId}`,
    exact: true,
  });
  await pluginEnabled.uncheck();
  assert.equal(await toolReviewer.locator("option:checked").textContent(), "Not supported");
  await pluginEnabled.check();
  await checkReviewer("auto", "Automatic review");

  await defaultReviewer.selectOption("");
  await checkReviewer("", "Harness default");
  await pluginDialog.getByRole("button", { name: "Done", exact: true }).click();

  // A stale tool reviewer pasted into the JSON remains visible and can be cleared.
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  await input.fill(
    JSON.stringify({
      [pluginId]: {
        ...saved[pluginId],
        tools: { [toolId]: { ...toolPolicy, reviewer: "auto" } },
      },
    }),
  );
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  assert.equal(await toolReviewer.inputValue(), "auto");
  assert.equal(await toolReviewer.locator("option:checked").textContent(), "auto (unsupported)");
  await toolReviewer.selectOption("");
  await checkReviewer("human", "Human");
  await pluginDialog.getByRole("button", { name: "Done", exact: true }).click();

  await settlePageRequests(page);
  const writes = requests.filter(
    ({ method, path: target }) =>
      /^(POST|PUT|PATCH|DELETE)$/.test(method) &&
      (target === path || target.startsWith(`${path}/`)) &&
      !(method === "POST" && [`${path}/plugins`, `${path}/plugins/details`].includes(target)),
  );
  assert.deepEqual(writes, [], "reviewer draft edits must not write the Agent");
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, saved);
});

test("No Slack approvers does not ask the operator to select hidden people", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console");
  await page.locator(settledView).waitFor();
  const hints = await page.evaluate(async () => {
    const modulePath = "/console/agents/slack-approvers.mjs";
    const module: unknown = await import(modulePath);
    function isSlackApproversModule(
      value: unknown,
    ): value is Pick<
      typeof import("../../apps/controller/src/console/agents/slack-approvers.mjs"),
      "createSlackApproverField"
    > {
      return (
        typeof value === "object" &&
        value !== null &&
        "createSlackApproverField" in value &&
        typeof value.createSlackApproverField === "function"
      );
    }
    if (!isSlackApproversModule(module)) {
      throw new Error("Expected createSlackApproverField from " + modulePath);
    }
    const { createSlackApproverField } = module;
    let value: PluginApprovers | undefined = [];
    const field = createSlackApproverField({
      context: {
        namespaceId: "ns_1",
        request() {
          return Promise.resolve({ candidates: [], truncated: false });
        },
        isCurrent() {
          return true;
        },
        onExpired() {},
      },
      label: "Approvers",
      allowInherit: false,
      getSourceId() {
        return "cs_1";
      },
      getValue() {
        return value;
      },
      onChange(next) {
        value = next;
      },
    });
    globalThis.document.body.append(field);
    const helper = field.querySelector("p.hint");
    const picker = field.querySelector<HTMLElement>(".channel-directory-field");
    const select = field.querySelector("select");
    if (!helper || !picker || !select) {
      throw new Error("Expected approver field controls");
    }
    const none = { hint: helper.textContent, pickerHidden: picker.hidden };
    select.value = "chosen";
    select.dispatchEvent(new Event("change"));
    const chosen = { hint: helper.textContent, pickerHidden: picker.hidden };
    value = [{ channel: "teams", id: "person-1" }];
    select.value = "none";
    select.dispatchEvent(new Event("change"));
    return {
      none,
      chosen,
      preserved: { hint: helper.textContent, pickerHidden: picker.hidden },
    };
  });
  assert.equal(hints.none.hint, "No Slack user can approve.");
  assert.equal(hints.none.pickerHidden, true);
  assert.equal(hints.chosen.hint, "No Slack user can approve until people are selected.");
  assert.equal(hints.chosen.pickerHidden, false);
  assert.equal(
    hints.preserved.hint,
    "No Slack user can approve. 1 other channel entries are preserved.",
  );
  assert.equal(hints.preserved.pickerHidden, true);
});

test("plugin prefetch remains usable after leaving during its debounce", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Plugin return");
  const namespace = entity(namespaceValue);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-plugin-return"),
  ]) {
    controller(fixture).registerDriver(driver);
    controller(fixture).selectDriver(driver.capability, driver.id);
  }
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "Plugin return Agent", nativeValues("package"), {
      executionMode: "dedicated",
      harnessAuth: null,
    }),
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const initialSelections = { "occ-plugin:google@2.0.0": { enabled: false } };
  const saved = record(
    await fixture.request("PATCH", agentPath, {
      body: { configurationId: agent.configurationId, plugins: initialSelections },
    }),
  );
  assert.equal(saved.status, 200);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("tab", { name: "Configuration", exact: true }).waitFor();
  // Leave after capabilities arrive but before the deferred read, then expire it while hidden.
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const capabilities = page.waitForResponse((r) => r.url().endsWith("/plugins/capabilities"));
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await (await capabilities).finished();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.clock.runFor(400);
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  await page.clock.runFor(1000);
  await dialog.getByRole("button", { name: "Google Workspace", exact: true }).waitFor();
  const loadPlugins = dialog.getByRole("button", { name: "Load plugins", exact: true });
  assert.equal(await loadPlugins.isEnabled(), true, "the reopened catalog can refresh");
  assert.deepEqual(
    responseData(await fixture.request("GET", agentPath)).plugins,
    initialSelections,
  );
});

const conflictingDefaultsMessage =
  'These defaults conflict. Choose "Inherit default policy" for either "tools enabled by default" (toolDefaults.enabled) or "Destructive tools" (driverPolicy.destructiveEnabled), keeping the other. API clients: omit either field.';

async function policyRecoveryFixture(t: TestContext) {
  const { fixture, namespace: namespaceValue }: { fixture: Fixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Plugin default recovery");
  const namespace = entity(namespaceValue);
  const driver = new CodexPluginDriver();
  controller(fixture).registerDriver(driver);
  controller(fixture).selectDriver("plugin", driver.id);
  const agent = agentEntity(
    await fixture.createAgent(
      namespace.id,
      "Policy recovery",
      nativeValues("policy-recovery", { harnessId: "codex" }),
      { executionMode: "dedicated", harnessAuth: null },
    ),
  );
  const id = "codex-plugin:calendar@openai-curated-remote";
  const sibling = { approval: "provider_default" } as const;
  const tool = { "app_calendar/create_event": { enabled: false } };
  const initial = { [id]: { enabled: true, toolDefaults: sibling, tools: tool } };
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const initialized = record(
    await fixture.request("PATCH", path, {
      body: { configurationId: agent.configurationId, plugins: initial },
    }),
  );
  assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
  return { fixture, namespace, agent, id, sibling, tool, initial, path };
}

test("Plugin JSON drafts refuse out-of-range numbers before requests or picker edits", async (t) => {
  const { fixture, namespace, agent, id, initial, path, sibling, tool } =
    await policyRecoveryFixture(t);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  const input = page.getByLabel("Plugin selections JSON", { exact: true });
  const summary = page.locator("summary").filter({ hasText: "Plugin selections JSON" });
  const save = page.getByRole("button", { name: "Save plugin selections", exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const requests = apiRequests(page, fixture.origin);
  const agentRequests = () => requests.filter((request) => request.path === path);
  const valid = {
    [id]: {
      enabled: true,
      toolDefaults: sibling,
      tools: tool,
      driverPolicy: { destructiveEnabled: false },
    },
  };
  const bad = JSON.stringify(valid).replace(
    '"destructiveEnabled":false',
    '"destructiveEnabled":1e400',
  );
  await summary.click();
  // Save from the top of a long draft. The next edit should repair the offscreen quote.
  const originalViewport = page.viewportSize();
  assert.ok(originalViewport);
  await page.setViewportSize({ width: 640, height: 360 });
  const corrected = "\n".repeat(60) + '{"sample":{"enabled":true}}';
  const pasted = corrected.replace('{"', "{“");
  const offset = pasted.indexOf("“");
  const error = page.locator("#agent-plugins-error");
  await input.fill(pasted);
  await input.press("Control+Home");
  const atLastLine = () =>
    input.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1);
  assert.equal(await atLastLine(), false, "the last line starts outside the editor");
  const beforeRepair = agentRequests().length;
  await page.keyboard.press("Tab");
  assert.equal(await save.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("Enter");
  await error.waitFor();
  await nextFrames(page);
  assert.equal(await input.inputValue(), pasted);
  assert.equal(await input.evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(
    await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]),
    [offset, offset],
    "Save places the caret before the curly quote",
  );
  assert.equal(await atLastLine(), true, "the editor reveals the last line before typing");
  assert.match((await error.textContent()) ?? "", /curly quote “.*straight quote/u);
  const editorBox = await input.boundingBox();
  const errorBox = await error.boundingBox();
  assert.ok(editorBox && editorBox.y >= 0, "the editor starts onscreen");
  assert.ok(errorBox && errorBox.y >= 0 && errorBox.y + errorBox.height <= 360);
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.type('"');
  assert.equal(await input.inputValue(), corrected);
  assert.equal(await error.isHidden(), true);
  assert.equal(
    agentRequests().length,
    beforeRepair,
    "neither invalid Save nor editing sends a request",
  );
  // Enlarge the editor, then shrink the window while the refused draft still has focus.
  await page.setViewportSize({ width: 1440, height: 900 });
  await input.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await nextFrames(page);
  const box = await input.boundingBox();
  assert.ok(box);
  const gripX = box.x + box.width - 4;
  const gripY = box.y + box.height - 4;
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  try {
    await page.mouse.move(gripX, gripY + 144, { steps: 6 });
  } finally {
    await page.mouse.up();
  }
  const grown = await input.boundingBox();
  assert.ok(grown && grown.height >= box.height + 64, "native grip enlarges the editor");
  await input.fill(pasted);
  await input.press("Control+Home");
  assert.equal(await atLastLine(), false);
  await page.keyboard.press("Tab");
  assert.equal(await save.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("Enter");
  await error.getByText(/curly quote “.*straight quote/u).waitFor();
  const message = await error.textContent();
  for (const height of [900, 513]) {
    if (height === 513) {
      await page.setViewportSize({ width: 761, height });
    }
    await nextFrames(page);
    assert.equal(await atLastLine(), true);
    // The last line can be internally scrolled into view but clipped by a panel or the viewport.
    const state = await input.evaluate((node: HTMLTextAreaElement) => {
      const { paddingBottom, paddingLeft, lineHeight } = getComputedStyle(node);
      const { top, left } = node.getBoundingClientRect();
      const lastLineBottom = node.scrollHeight - Number.parseFloat(paddingBottom);
      const bottom = top + node.clientTop + lastLineBottom - node.scrollTop;
      const x = left + node.clientLeft + Number.parseFloat(paddingLeft) + 1;
      const exposed = [bottom - Number.parseFloat(lineHeight) + 1, bottom - 1].every(
        (y) => document.elementFromPoint(x, y) === node,
      );
      return {
        focused: node === document.activeElement,
        selection: [node.selectionStart, node.selectionEnd],
        exposed,
      };
    });
    assert.equal(state.focused, true);
    assert.deepEqual(state.selection, [offset, offset]);
    assert.equal(state.exposed, true, "Plugins keeps the caret line visible");
    assert.equal(await input.inputValue(), pasted);
    assert.equal(await error.textContent(), message);
    const diagnostic = await error.boundingBox();
    assert.ok(diagnostic && diagnostic.y >= 0 && diagnostic.y + diagnostic.height <= height);
  }
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.type('"');
  assert.equal(await input.inputValue(), corrected);
  assert.equal(await error.isHidden(), true);
  assert.equal(agentRequests().length, beforeRepair, "resizing and repairing send no request");
  await page.setViewportSize(originalViewport);

  // Save must open the raw editor and explain the refusal before its GET preflight or PATCH.
  const numberError = "A number is too large or too small to save. Use a number closer to zero.";
  const shapeError = "Enter a valid Plugin selections JSON object.";
  for (const [raw, message] of [
    [bad, numberError],
    [bad.replace("1e400", "-1e400"), numberError],
    ["{", "Invalid JSON at line 1, column 2. Enter a valid JSON object."],
    ["[]", shapeError],
    ["null", shapeError],
  ] as const) {
    await input.fill(raw);
    await summary.click();
    const before = agentRequests().length;
    await save.click();
    await page.getByText(message, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), raw);
    assert.equal(await input.evaluate((node) => document.activeElement === node), true);
    assert.equal(await input.isVisible(), true);
    assert.equal(agentRequests().length, before);
  }
  const configure = page.getByRole("button", { name: "Configure plugins", exact: true });
  const done = dialog.getByRole("button", { name: "Done", exact: true });
  const configured = dialog.getByRole("button", { name: "Configured plugins", exact: true });
  const alert = dialog.getByRole("alert");
  const status = dialog.locator(".plugin-browser-status [role=status]");
  const counts = page.locator(".plugin-fields > p.hint");
  const empty = dialog.getByText("No plugins configured. Choose Available plugins to add one.");

  await input.fill("{}");
  assert.match(await counts.innerText(), /^0 plugins configured\./);
  await configure.click();
  await configured.click();
  await empty.waitFor();
  assert.equal(await status.textContent(), "0 configured plugins");
  await done.click();

  const beforePicker = agentRequests().length;
  await input.fill(bad);
  assert.equal(
    await counts.textContent(),
    "Fix Plugin selections JSON to see which plugins are configured.",
  );
  await configure.click();
  await configured.click();
  assert.equal(await alert.textContent(), `${numberError} Your JSON has been kept.`);
  assert.equal(await input.inputValue(), bad);
  assert.equal(await dialog.evaluate((node) => node.contains(document.activeElement)), true);
  assert.doesNotMatch((await status.textContent()) ?? "", /\b\d+ configured plugins?\b/);
  assert.equal(await empty.count(), 0);
  await done.click();

  // A well-formed draft with an unsupported tool policy still needs policy guidance.
  const unsupported = JSON.stringify({
    [id]: { ...valid[id], toolDefaults: { approval: "unsupported" } },
  });
  await input.fill(unsupported);
  await configure.click();
  assert.equal(
    await alert.textContent(),
    "Fix Plugin selections JSON to use the controls. Check plugin enablement and tool policies. Your JSON has been kept.",
  );
  await done.click();
  assert.equal(await input.inputValue(), unsupported);
  assert.equal(agentRequests().length, beforePicker);

  // Repair to a disabled selection: disabled is still configured.
  await input.fill(JSON.stringify({ [id]: { enabled: false } }));
  assert.match(await counts.innerText(), /^1 plugin configured\./);
  await configure.click();
  await configured.click();
  await pluginRow(dialog, id).getByText("Disabled", { exact: true }).waitFor();
  assert.equal(await status.textContent(), "1 configured plugin");
  await done.click();
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, initial);

  // Valid JSON with an ill-typed policy still belongs to the real Driver's refusal path.
  // Picker edits preserve legitimate nulls and exponent-like strings in unknown fields.
  const illTyped = {
    [id]: {
      enabled: true,
      toolDefaults: sibling,
      tools: tool,
      driverPolicy: {
        destructiveEnabled: 7,
        extra: [null, "1e400", "-1e400"],
      },
    },
  };
  await input.fill(JSON.stringify(illTyped));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const defaults = dialog.getByLabel(`${id} tools enabled by default`, { exact: true });
  if (!(await defaults.isVisible())) {
    await dialog.getByRole("button", { name: id, exact: true }).click();
  }
  await defaults.selectOption({ label: "Enabled" });
  const edited = { [id]: { ...illTyped[id], toolDefaults: { ...sibling, enabled: true } } };
  assert.deepEqual(JSON.parse(await input.inputValue()), edited);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const finitePolicy = { [id]: { ...valid[id], driverPolicy: { destructiveEnabled: 7 } } };
  await input.fill(JSON.stringify(finitePolicy));
  const refused = responseTo(page, "PATCH", new URL(path, fixture.origin).href);
  await save.click();
  assert.equal((await refused).status(), 400);
  await page
    .getByRole("alert")
    .filter({ hasText: "The supplied plugin policies are invalid." })
    .waitFor();
  assert.equal(await input.inputValue(), JSON.stringify(finitePolicy));
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, initial);

  // Correcting the Boolean saves through the same real Controller and survives a reread.
  await input.fill(JSON.stringify(valid));
  const recovered = responseTo(page, "PATCH", new URL(path, fixture.origin).href);
  await save.click();
  assert.equal((await recovered).status(), 200);
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, valid);
});

test("driver policy controls return fixed conflict advice without changing saved state", async (t) => {
  const { fixture, agent, id, initial, path, sibling, tool } = await policyRecoveryFixture(t);
  let saved: unknown = initial;
  for (const enabled of [true, false]) {
    for (const destructiveEnabled of [true, false]) {
      const plugins = {
        [id]: {
          enabled: true,
          toolDefaults: { ...sibling, enabled },
          tools: tool,
          driverPolicy: { destructiveEnabled },
        },
      };
      const refused = record(
        await fixture.request("PATCH", path, {
          body: { configurationId: agent.configurationId, plugins },
        }),
      );
      assert.equal(refused.status, 400);
      assert.deepEqual(record(record(refused.body).error), {
        code: "INVALID_REQUEST",
        message: conflictingDefaultsMessage,
      });
      assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, saved);
      // Omitting either side independently resolves the same pair; siblings survive each write.
      for (const selection of [
        { enabled: true, toolDefaults: sibling, tools: tool, driverPolicy: { destructiveEnabled } },
        { enabled: true, toolDefaults: { ...sibling, enabled }, tools: tool },
      ]) {
        const plugins = { [id]: selection };
        assert.equal(
          record(
            await fixture.request("PATCH", path, {
              body: { configurationId: agent.configurationId, plugins },
            }),
          ).status,
          200,
        );
        saved = plugins;
        assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, saved);
      }
    }
  }
  const unrelated = record(
    await fixture.request("PATCH", path, {
      body: {
        configurationId: agent.configurationId,
        plugins: { [id]: { enabled: true, driverPolicy: { unexpected: "private-policy-value" } } },
      },
    }),
  );
  assert.equal(unrelated.status, 400);
  assert.deepEqual(record(record(unrelated.body).error), {
    code: "INVALID_REQUEST",
    message: "The supplied plugin policies are invalid.",
  });
  assert.deepEqual(responseData(await fixture.request("GET", path)).plugins, saved);
});

for (const width of [1280, 390]) {
  test(`driver policy controls recover from rejected defaults at ${width}px`, async (t) => {
    const { fixture, namespace, agent, id, sibling, tool, initial, path } =
      await policyRecoveryFixture(t);
    const { page } = await newPage(t, fixture, {
      browser,
      context: { viewport: { width, height: 900 } },
    });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
    const input = page.getByLabel("Plugin selections JSON", { exact: true });
    const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
    const defaults = dialog.getByLabel(`${id} tools enabled by default`, { exact: true });
    const destructive = dialog.getByLabel(`${id} Destructive tools`, { exact: true });
    const save = page.getByRole("button", { name: "Save plugin selections", exact: true });
    const readDraft = async (): Promise<unknown> => JSON.parse(await input.inputValue());
    const readSaved = async () => responseData(await fixture.request("GET", path)).plugins;
    async function open() {
      await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
      await dialog.waitFor({ state: "visible" });
      if (!(await destructive.isVisible())) {
        const back = dialog.getByRole("button", { name: "Back to plugins", exact: true });
        if (await back.isVisible()) {
          await back.click();
        }
        await dialog.getByRole("button", { name: id, exact: true }).click();
      }
      await destructive.waitFor({ state: "visible" });
      await defaults.waitFor({ state: "visible" });
    }
    async function submit(status: number, message?: string) {
      const pending = responseTo(page, "PATCH", new URL(path, fixture.origin).href);
      await save.click();
      const response = await pending;
      assert.equal(response.status(), status);
      if (message) {
        const body: unknown = await response.json();
        assert.equal(record(record(body).error).message, message);
        const alert = page.getByRole("alert").filter({ hasText: message });
        await alert.waitFor();
        assert.equal(
          await alert.evaluate((node) => {
            const box = node.getBoundingClientRect();
            return (
              box.top >= 0 &&
              box.bottom <= innerHeight + 1 &&
              document.documentElement.scrollWidth <= innerWidth + 1
            );
          }),
          true,
          "The refusal is visible without horizontal scrolling",
        );
      }
      await page
        .getByRole("button", {
          name: "Save plugin selections",
          exact: true,
          disabled: status === 200,
        })
        .waitFor();
    }
    // Opposite orders across viewports cover inheritance on either side without repeating journeys.
    const first = width === 1280 ? "destructive" : "defaults";
    await open();
    await destructive.selectOption({ label: "Inherit default policy" });
    await defaults.selectOption({ label: "Inherit default policy" });
    if (first === "destructive") {
      await destructive.selectOption({ label: "Disabled" });
      await defaults.selectOption({ label: "Enabled" });
    } else {
      await defaults.selectOption({ label: "Disabled" });
      await destructive.selectOption({ label: "Enabled" });
    }
    const conflict = {
      [id]: {
        enabled: true,
        toolDefaults: { ...sibling, enabled: first === "destructive" },
        tools: tool,
        driverPolicy: { destructiveEnabled: first === "defaults" },
      },
    };
    assert.deepEqual(await readDraft(), conflict);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await submit(400, conflictingDefaultsMessage);
    assert.deepEqual(await readDraft(), conflict);
    assert.deepEqual(await readSaved(), initial);
    await open();
    // Either visible control can resolve the conflict, without clearing the other choice.
    await (first === "destructive" ? defaults : destructive).selectOption({
      label: "Inherit default policy",
    });
    const saved = {
      [id]: {
        enabled: true,
        tools: tool,
        toolDefaults: first === "destructive" ? sibling : { ...sibling, enabled: false },
        ...(first === "destructive" ? { driverPolicy: { destructiveEnabled: false } } : {}),
      },
    };
    assert.deepEqual(await readDraft(), saved);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await submit(200);
    assert.deepEqual(await readSaved(), saved);
    await open();
    await dialog
      .getByText(
        "Whether destructive tools are enabled by default. Explicit tool enablement overrides this default. Leave toolDefaults.enabled unset when using this setting.",
        { exact: true },
      )
      .waitFor();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    // Unrelated invalid policy must not expose arbitrary values or acquire conflict advice.
    await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
    const unrelated = {
      [id]: { enabled: true, driverPolicy: { unexpected: "private-policy-value" } },
    };
    await input.fill(JSON.stringify(unrelated));
    await input.press("Tab");
    await submit(400, "The supplied plugin policies are invalid.");
    assert.deepEqual(await readDraft(), unrelated);
    assert.deepEqual(await readSaved(), saved);
  });
}

test("driver policy controls distinguish saved types, empty strings, and inheritance", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, "/console");
  await page.locator(settledView).waitFor();
  const driver = new CodexPluginDriver();
  // Boolean cases use the stock schema. String enums are generic renderer contract coverage,
  // not a claim that the stock Driver accepts this extra setting.
  const capabilities = {
    ...driver.policyCapabilities,
    driver: { id: driver.id, implementation: driver.implementation },
    driverPolicySchema: {
      ...driver.policyCapabilities.driverPolicySchema,
      properties: {
        destructiveEnabled: record(driver.policyCapabilities.driverPolicySchema.properties)
          .destructiveEnabled,
        mode: { type: "string", enum: ["", "false", "inherit", "unsupported"] },
      },
    },
  };
  await page.evaluate(async (capabilities) => {
    const modulePath = "/console/agents/plugin-fields.mjs";
    const module: unknown = await import(modulePath);
    function isPluginModule(
      value: unknown,
    ): value is Pick<
      typeof import("../../apps/controller/src/console/agents/plugin-fields.mjs"),
      "createPluginFields"
    > {
      return (
        typeof value === "object" &&
        value !== null &&
        "createPluginFields" in value &&
        typeof value.createPluginFields === "function"
      );
    }
    if (!isPluginModule(module)) {
      throw new Error("Expected the served plugin fields module");
    }
    const input = document.createElement("textarea");
    input.id = "policy-types-proof";
    input.value = JSON.stringify({ sample: { enabled: true } });
    const fields = module.createPluginFields({
      input,
      capabilities,
      catalog: { status: "ready", entries: [{ id: "sample", name: "Sample", tools: [] }] },
    });
    input.addEventListener("policy-readonly", () => fields.setDisabled(true));
    document.body.replaceChildren(fields.section);
  }, capabilities);
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  await page.getByRole("button", { name: "Sample", exact: true }).click();
  const input = page.locator("#policy-types-proof");
  const boolean = page.getByLabel("Sample Destructive tools", { exact: true });
  const mode = page.getByLabel("Sample mode", { exact: true });
  const draft = async (): Promise<unknown> => JSON.parse(await input.inputValue());
  const selected = (control: Locator) => control.locator("option:checked").textContent();
  const observations: (string | null)[] = [];
  const expected: string[] = [];
  for (const [saved, label] of [
    [true, "Enabled"],
    [false, "Disabled"],
    ["true", '"true" (unsupported)'],
    ["false", '"false" (unsupported)'],
    [null, "null (unsupported)"],
  ] as const) {
    const value = {
      sample: {
        enabled: true,
        driverPolicy: { destructiveEnabled: saved, mode: "false", sibling: { retain: true } },
      },
    };
    await input.evaluate((node, value) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Expected the policy textarea");
      }
      node.value = JSON.stringify(value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    observations.push(await selected(boolean));
    expected.push(label);
    // Rendering does not repair or coerce malformed persisted/raw-JSON values.
    assert.deepEqual(await draft(), value);
    await boolean.selectOption({ label: "Enabled" });
    assert.deepEqual(await draft(), {
      sample: {
        ...value.sample,
        driverPolicy: { ...value.sample.driverPolicy, destructiveEnabled: true },
      },
    });
  }
  for (const [saved, label] of [
    ["", "Empty string"],
    ["false", "false"],
    [false, "false (unsupported)"],
    ["inherit", "inherit"],
    ["unsupported", "unsupported"],
  ] as const) {
    await input.evaluate((node, saved) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Expected the policy textarea");
      }
      node.value = JSON.stringify({
        sample: { enabled: true, driverPolicy: { mode: saved, sibling: 42 } },
      });
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, saved);
    observations.push(await selected(mode));
    expected.push(label);
    await mode.selectOption({ label: "Inherit default policy" });
    assert.deepEqual(await draft(), {
      sample: { enabled: true, driverPolicy: { sibling: 42 } },
    });
  }
  console.log("saved policy labels:", JSON.stringify(observations));
  assert.deepEqual(observations, expected);
  // Selecting an empty enum value writes a string; selecting inheritance deletes only its key.
  await mode.selectOption({ label: "Empty string" });
  assert.deepEqual(await draft(), {
    sample: { enabled: true, driverPolicy: { sibling: 42, mode: "" } },
  });
  const retained = await input.inputValue();
  await input.dispatchEvent("policy-readonly");
  for (const control of [boolean, mode]) {
    assert.equal(await control.isDisabled(), true);
    await control.evaluate((node) => {
      if (!(node instanceof HTMLSelectElement)) {
        throw new Error("Expected a policy select");
      }
      node.value = "";
      node.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal(await input.inputValue(), retained);
  }
});

test("Microsoft Graph offers tenant-specific Templates that permit a Graph request", async (t) => {
  let state: PlatformStateStore | undefined;
  const { fixture, namespace: resource } = await createReadyConsoleNamespace(t, "Mail accounts", {
    publicOrigin: true,
    wrapState(store: PlatformStateStore) {
      state = store;
      return store;
    },
  });
  assert.ok(state);
  await installDeviceTokenService(
    fixture.controller,
    state,
    fixture.controller.selectedDriver("secret"),
  );
  const namespace = entity(resource);
  for (const driver of [
    new OCCPluginDriver(),
    createTestKubernetesComputeDriver("compute-microsoft-graph"),
  ]) {
    fixture.controller.registerDriver(driver);
    fixture.controller.selectDriver(driver.capability, driver.id);
  }
  const agent = agentEntity(
    await fixture.createAgent(namespace.id, "Mail reader", nativeValues("mail"), {
      executionMode: "dedicated",
      harnessAuth: null,
    }),
  );
  // The same tenant can authorize both APIs. Only the Graph destination qualifies.
  const tenant = crypto.randomUUID();
  function settings(audience: string) {
    const base = "https://login.microsoftonline.com/" + audience;
    return {
      grantType: "authorization_code",
      setup: "manual",
      scopes: ["https://graph.microsoft.com/Mail.Read", "offline_access"],
      issuer: base + "/v2.0",
      authorizationUrl: base + "/oauth2/v2.0/authorize",
      tokenUrl: base + "/oauth2/v2.0/token",
    };
  }
  const inbox = [
    {
      host: "graph.microsoft.com",
      port: 443,
      path: "/v1.0/me/mailFolders/inbox/messages",
      methods: ["GET"],
    },
  ];
  const azure = [
    { host: "management.azure.com", port: 443, path: "/subscriptions", methods: ["GET"] },
  ];
  for (const [displayName, audience, destinations] of [
    ["Personal", "consumers", inbox],
    ["Tenant inbox", tenant, inbox],
    ["Azure Management", tenant, azure],
  ] as const) {
    const created = await fixture.request("POST", "/connection-templates", {
      body: {
        namespaceId: namespace.id,
        displayName,
        mode: "oauth",
        oauthMetadata: settings(audience),
        destinations,
      },
    });
    assert.equal(created.status, 201);
  }
  const { issuer, tokenUrl, authorizationUrl } = settings(tenant);
  const client = await fixture.request("POST", "/credential-clients", {
    body: {
      kind: "oauth2",
      namespaceId: namespace.id,
      displayName: "Tenant mail",
      issuer,
      allowedTokenUrls: [tokenUrl],
      tokenEndpointAuthMethod: "client_secret_post",
      clientId: crypto.randomUUID(),
      clientSecret: crypto.randomUUID(),
    },
  });
  assert.equal(client.status, 201);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  await dialog.getByRole("button", { name: "Microsoft Graph", exact: true }).click();
  await dialog.getByRole("button", { name: "Add Microsoft Graph", exact: true }).click();
  await dialog.getByRole("button", { name: "Connect account", exact: true }).click();
  const connect = page.getByRole("dialog", { name: "Connect an account" });
  const picker = connect.getByRole("combobox", { name: /Connection template/ });
  async function availableTemplates() {
    await picker.waitFor();
    return (
      await picker.locator('optgroup[label="Existing templates"] option').allTextContents()
    ).sort();
  }
  assert.deepEqual(await availableTemplates(), ["Personal", "Tenant inbox"]);
  await picker.selectOption({ label: "Tenant inbox" });
  await connect.getByRole("combobox", { name: /OAuth client/ }).waitFor();

  // A concurrent edit keeps the Client eligible but removes access to Graph.
  // Never contact the provider, even on regression.
  await page.context().route(authorizationUrl + "**", (route) => route.abort());
  const changed = await fixture.request(
    "PATCH",
    "/connection-templates/" + (await picker.inputValue()),
    {
      body: { mode: "oauth", oauthMetadata: settings(tenant), destinations: azure },
    },
  );
  assert.equal(changed.status, 200);
  const started = responseTo(
    page,
    "POST",
    fixture.origin + "/namespaces/" + namespace.id + "/connections",
  );
  await connect.getByRole("button", { name: "Connect and attach" }).click();
  const response = await started;
  assert.equal(response.status(), 409);
  await connect.getByText(/Refresh the templates and try again/).waitFor();
  await connect.getByRole("button", { name: "Refresh templates" }).click();
  assert.deepEqual(await availableTemplates(), ["Personal"]);

  // Creating a second account setup must preserve the unsaved plugin selection.
  const editor = page.getByRole("dialog", { name: "Create connection template" });
  await picker.selectOption({ label: "Create manually" });
  assert.equal(await editor.getByLabel("Issuer URL", { exact: true }).inputValue(), "");
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await picker.selectOption({ label: "Microsoft Graph — Work or school" });
  assert.equal(
    await editor.getByLabel("Issuer URL", { exact: true }).inputValue(),
    settings("organizations").issuer,
  );
  await editor.getByLabel("Template name").fill("Office mail");
  await editor.getByRole("button", { name: "Create template", exact: true }).click();
  await connect.getByText(/No eligible OAuth client.*Office mail/).waitFor();
  assert.equal(await picker.locator("option:checked").textContent(), "Office mail");
  assert.deepEqual(await availableTemplates(), ["Office mail", "Personal"]);
});
