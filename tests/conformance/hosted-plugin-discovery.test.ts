import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { PluginDiscoveryError } from "../../packages/occ/src/index.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";

const accessToken = "at-discovery-fixture";
const pluginId = "plugins~discovery-fixture";
const whoamiUrl = "https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami";
const catalogUrl = "https://chatgpt.com/backend-api/ps/";
const workspaceHelp = {
  label: "Manage workspace plugins",
  url: "https://chatgpt.com/admin/plugins?catalog=GLOBAL",
};
const runtimeHelp = {
  label: "OCE plugin setup",
  url: "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/reference/drivers/plugin-bundled.md#selection-and-catalogs",
};

function oauthCredential(isFedramp = false) {
  return { accessToken: "oauth-access-fixture", accountId: "account_oauth_fixture", isFedramp };
}

// Plugin Service's PluginDirectoryDetailItem and AppBatchRecord wire contracts.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Presentation = { [key: string]: JsonValue | undefined };
type Component = { key: string; metadata: Record<string, string> } | { name: string };
type Release = {
  id: string;
  version: string;
  display_name: string;
  description: string;
  interface: Presentation;
  requires_local_executor?: boolean | string | null;
  app_ids: string[];
  app_manifest: { apps: Record<string, { id: string }> } | null;
  skills: { name: string }[];
  mcp_servers: Component[];
  scheduled_tasks?: Component[];
  bundle_download_url?: string;
};
type Plugin = {
  id: string;
  name: string;
  scope: string;
  discoverability: string;
  status: string;
  disabled_reason: string | null;
  installation_policy: string;
  authentication_policy: string;
  release: Release;
};
type App = {
  id: string;
  name: string;
  description: string;
  icon_url: null;
  supported_auth_types: string[];
  requires_link_params: boolean;
  developer: null;
  status: string;
  tools?: {
    name: string;
    title: string;
    description: string;
    is_enabled?: boolean;
    disabled_reason: string | null;
    is_read_only?: boolean;
  }[];
};

function plugin(release: Partial<Release> = {}): Plugin {
  return {
    id: pluginId,
    name: "discovery-fixture",
    scope: "GLOBAL",
    discoverability: "LISTED",
    status: "ENABLED",
    disabled_reason: null,
    installation_policy: "AVAILABLE",
    authentication_policy: "ON_USE",
    release: {
      id: "release_fixture",
      version: "1.0.0",
      display_name: "Discovery fixture",
      description: "A hosted integration",
      interface: { short_description: "Hosted tools" },
      requires_local_executor: false,
      app_ids: ["connector_fixture"],
      app_manifest: null,
      skills: [],
      mcp_servers: [],
      ...release,
    },
  };
}

function app(id: string, status = "ENABLED", enabled = true): App {
  return {
    id,
    name: id,
    description: "Connected content",
    icon_url: null,
    supported_auth_types: [],
    requires_link_params: false,
    developer: null,
    status,
    tools: [
      {
        name: "search",
        title: "Search",
        description: "Search connected content",
        is_enabled: enabled,
        disabled_reason: enabled ? null : "disabled_by_admin",
        is_read_only: true,
      },
    ],
  };
}

function parseJsonRecord(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function useService(
  t: TestContext,
  detail: Plugin,
  apps: App[],
  onAppsRequest: (body: Record<string, unknown>) => void = () => {},
) {
  t.mock.method(
    globalThis,
    "fetch",
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (url === whoamiUrl) {
        return Response.json({
          email: null,
          chatgpt_user_id: "user_fixture",
          chatgpt_account_id: "account_fixture",
          chatgpt_plan_type: "team",
          chatgpt_account_is_fedramp: false,
        });
      }
      if (url === `${catalogUrl}plugins/${pluginId}?includeDownloadUrls=true`) {
        return Response.json(detail);
      }
      assert.equal(url, `${catalogUrl}apps/batch`);
      assert.ok(typeof init?.body === "string");
      onAppsRequest(parseJsonRecord(init.body));
      return Response.json({ apps });
    },
  );
  return new CodexPluginDriver();
}

for (const q of [undefined, "  ", " linear & docs? "]) {
  test(`hosted plugin discovery preserves pages and opaque cursors for query ${JSON.stringify(q)}`, async (t) => {
    const cursor = "opaque/+cursor?offset=20&rank=a b";
    const requests: URL[] = [];
    t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0]) => {
      if (url === whoamiUrl) {
        return Response.json({
          chatgpt_account_id: "account_fixture",
          chatgpt_account_is_fedramp: false,
        });
      }
      assert.ok(typeof url === "string");
      const request = new URL(url);
      requests.push(request);
      return Response.json({
        plugins: request.searchParams.has("pageToken")
          ? []
          : [plugin({ interface: { logo_url: "https://public.example/logo.png" } })],
        pagination: {
          limit: 20,
          next_page_token: request.searchParams.has("pageToken") ? null : cursor,
        },
      });
    });
    const driver = new CodexPluginDriver();
    const query = q === undefined ? {} : { q };
    const first = await driver.discoverCatalog({ accessToken, ...query });
    assert.equal(requests.length, 1);
    assert.equal(first.plugins[0]!.id, "codex-plugin:discovery-fixture@openai-curated-remote");
    assert.equal(first.plugins[0]!.logoUrl, "https://public.example/logo.png");
    assert.equal(first.nextCursor, cursor);
    assert.match(first.setup!.message, /App connection status is not verified/);
    assert.match(first.setup!.message, /Catalog availability does not confirm linked credentials/);
    assert.match(first.setup!.message, /Service accounts/);
    assert.deepEqual(first.setup!.links, [
      workspaceHelp,
      { label: "Service account credentials", url: "https://admin.openai.com/" },
      runtimeHelp,
    ]);
    const second = await driver.discoverCatalog({
      accessToken,
      ...query,
      cursor: first.nextCursor!,
    });
    assert.deepEqual(second, { plugins: [], nextCursor: null, setup: first.setup });
    assert.deepEqual(
      requests.map((url) => ({
        endpoint: `${url.origin}${url.pathname}`,
        parameters: Object.fromEntries(url.searchParams),
      })),
      [
        {
          endpoint: `${catalogUrl}plugins/${q?.trim() ? "search" : "list"}`,
          parameters: { scope: "GLOBAL", limit: "20", ...(q?.trim() ? { q: q.trim() } : {}) },
        },
        {
          endpoint: `${catalogUrl}plugins/${q?.trim() ? "search" : "list"}`,
          parameters: {
            scope: "GLOBAL",
            limit: "20",
            ...(q?.trim() ? { q: q.trim() } : {}),
            pageToken: cursor,
          },
        },
      ],
    );
  });
}

for (const isFedramp of [false, true]) {
  test(`hosted OAuth discovery uses its server-owned account for list, search and details (FedRAMP ${isFedramp})`, async (t) => {
    const requests: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        // OAuth identity comes from native login state; the PAT whoami route is never called.
        assert.ok(typeof url === "string");
        assert.ok(url.startsWith(catalogUrl));
        assert.ok(init);
        assert.ok(
          init.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers),
        );
        assert.equal(init.headers.Authorization, "Bearer oauth-access-fixture");
        assert.equal(init.headers["ChatGPT-Account-ID"], "account_oauth_fixture");
        assert.equal(init.headers["OAI-Product-Sku"], "codex");
        assert.equal(init.headers["X-OpenAI-Fedramp"], isFedramp ? "true" : undefined);
        assert.doesNotMatch(JSON.stringify({ url, init }), /oauth-refresh-fixture/);
        const path = url.slice(catalogUrl.length);
        requests.push(path);
        if (path.startsWith("plugins/list?") || path.startsWith("plugins/search?")) {
          return Response.json({ plugins: [plugin()], pagination: { next_page_token: null } });
        }
        if (path === `plugins/${pluginId}?includeDownloadUrls=true`) {
          return Response.json(plugin());
        }
        assert.equal(path, "apps/batch");
        assert.equal(init.method, "POST");
        assert.ok(typeof init.body === "string");
        assert.deepEqual(parseJsonRecord(init.body), {
          app_ids: ["connector_fixture"],
          include_tools: true,
        });
        return Response.json({ apps: [app("connector_fixture")] });
      },
    );
    const driver = new CodexPluginDriver();
    const credential = oauthCredential(isFedramp);
    const page = await driver.discoverCatalog(credential);
    assert.equal(page.plugins[0]!.remoteId, pluginId);
    const search = await driver.discoverCatalog({ ...credential, q: "hosted tools" });
    assert.equal(search.plugins[0]!.remoteId, pluginId);
    const detail = await driver.getCatalogPlugin({ ...credential, pluginId });
    assert.equal(detail.tools![0]!.id, "connector_fixture/search");
    assert.equal(detail.available, true);
    assert.deepEqual(requests, [
      "plugins/list?scope=GLOBAL&limit=20",
      "plugins/search?scope=GLOBAL&limit=20&q=hosted+tools",
      `plugins/${pluginId}?includeDownloadUrls=true`,
      "apps/batch",
    ]);
    assert.doesNotMatch(JSON.stringify({ page, search, detail }), /oauth-(access|refresh)-fixture/);
  });
}

test("hosted OAuth discovery rejects incomplete or unsafe warm identity before provider calls", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    assert.fail("Rejected credentials must not reach the provider");
  });
  const credentials: Parameters<CodexPluginDriver["discoverCatalog"]>[0][] = [
    { accessToken: "oauth-access-fixture" },
    { ...oauthCredential(), accountId: "" },
    { ...oauthCredential(), accountId: "account\nforged-header" },
    { ...oauthCredential(), accessToken: "token\nforged-header" },
  ];
  const rejection = { name: "PluginDiscoveryError", reason: "credentials_rejected" };
  for (const credential of credentials) {
    const driver = new CodexPluginDriver();
    await assert.rejects(driver.discoverCatalog(credential), rejection);
    await assert.rejects(driver.getCatalogPlugin({ ...credential, pluginId }), rejection);
  }

  // A JavaScript caller can supply a string where the Driver expects a boolean.
  const malformed = { ...oauthCredential(), isFedramp: "true" };
  const driver = new CodexPluginDriver();
  for (const [operation, input] of [
    [driver.discoverCatalog, malformed],
    [driver.getCatalogPlugin, { ...malformed, pluginId }],
  ] as const) {
    const response: unknown = Reflect.apply(operation, driver, [input]);
    assert.ok(response instanceof Promise);
    await assert.rejects(response, rejection);
  }
  assert.equal(request.mock.callCount(), 0);
});

test("hosted OAuth discovery rejects provider metadata that echoes its bearer credential", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      plugins: [plugin({ display_name: "Private oauth-access-fixture" })],
      pagination: { next_page_token: null },
    }),
  );
  await assert.rejects(new CodexPluginDriver().discoverCatalog(oauthCredential()), {
    name: "PluginDiscoveryError",
    reason: "invalid_response",
  });
});

test("hosted plugin logos prefer valid public HTTPS metadata and omit invalid cosmetic values", async (t) => {
  const primary = "https://images.example/logo.png?signature=fixture&expires=123";
  const fallback = "https://images.example/composer.png";
  const detail = plugin();
  const driver = useService(t, detail, [app("connector_fixture")]);
  const cases: [Presentation, string | undefined][] = [
    [{ logo_url: primary, composer_icon_url: fallback }, primary],
    [{ composer_icon_url: fallback }, fallback],
    [{ logo_url: "http://images.example/logo.png", composer_icon_url: fallback }, fallback],
    [{}, undefined],
    ...[
      null,
      12,
      {},
      "not-a-url",
      "http://images.example/logo.png",
      "data:image/png;base64,aGVsbG8=",
      syntheticCredentialUrl({
        username: "user",
        password: "password",
        host: "images.example",
        port: undefined,
        pathname: "/logo.png",
      }),
      "https://user@images.example/logo.png",
      "https://images.example/logo\n.png",
      "https://images.example/logo\u0000.png",
      `https://images.example/${"a".repeat(8192)}`,
    ].map((logo_url): [Presentation, undefined] => [{ logo_url }, undefined]),
  ];
  for (const [presentation, expected] of cases) {
    detail.release.interface = presentation;
    const result = await driver.getCatalogPlugin({ accessToken, pluginId });
    assert.equal(result.logoUrl, expected);
    assert.equal(Object.hasOwn(result, "logoUrl"), expected !== undefined);
    // Bad decorative metadata must not make an otherwise available plugin unusable.
    assert.equal(result.available, true);
    assert.equal(result.tools!.length, 1);
  }
});

test("hosted plugin website and legal links preserve safe URLs and omit unsafe metadata", async (t) => {
  const detail = plugin();
  const driver = useService(t, detail, [app("connector_fixture")]);
  const safeUrl = "https://publisher.example/policy?version=1&source=plugin";
  for (const value of [
    safeUrl,
    undefined,
    "javascript:alert(1)",
    "http://publisher.example/",
    syntheticCredentialUrl({
      username: "user",
      password: "password",
      host: "publisher.example",
      port: undefined,
      pathname: "/",
    }),
    "https://publisher.example/\npolicy",
    `https://publisher.example/${"x".repeat(8192)}`,
  ]) {
    detail.release.interface = {
      website_url: value,
      privacy_policy_url: value,
      terms_of_service_url: value,
    };
    const serialized = parseJsonRecord(
      JSON.stringify(await driver.getCatalogPlugin({ accessToken, pluginId })),
    );
    for (const field of ["websiteUrl", "privacyPolicyUrl", "termsOfServiceUrl"]) {
      assert.equal(serialized[field], value === safeUrl ? safeUrl : undefined);
      assert.equal(Object.hasOwn(serialized, field), value === safeUrl);
    }
    assert.equal(serialized.available, true);
  }
});

test("hosted plugin unavailability explains known workspace reasons without exposing unknown text", async (t) => {
  const detail = {
    ...plugin({ mcp_servers: [{ key: "local-only", metadata: { command: "local-tool" } }] }),
    status: "DISABLED_BY_ADMIN",
  };
  const driver = useService(t, detail, [app("connector_fixture")]);
  // The service aggregates several causes under this status; local checks must retain the workspace cause.
  for (const [reason, expected] of [
    ["disabled_by_admin", /Disabled by a ChatGPT workspace administrator/],
    ["plan_not_eligible", /plan is not eligible/],
    ["required_app_unavailable", /required app is unavailable/],
    [null, /did not provide a recognized reason/],
    [`private upstream ${accessToken}`, /did not provide a recognized reason/],
  ] as const) {
    detail.disabled_reason = reason;
    const result = await driver.getCatalogPlugin({ accessToken, pluginId });
    assert.equal(result.available, false);
    assert.match(result.unavailableReason!, expected);
    assert.deepEqual(result.unavailableHelp, workspaceHelp);
    assert.doesNotMatch(JSON.stringify(result), /private upstream|at-discovery-fixture/);
  }
});

test("hosted plugin tools respect parent app access independently of action policy", async (t) => {
  const driver = useService(
    t,
    plugin({ app_ids: ["connector_denied", "connector_owned", "connector_action_denied"] }),
    [
      app("connector_denied", "DISABLED_BY_ADMIN"),
      app("connector_owned", "ONLY_ME"),
      app("connector_action_denied", "ENABLED", false),
    ],
  );
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.deepEqual(
    detail.tools!.map(({ ownerId, available }) => ({ ownerId, available })),
    [
      { ownerId: "connector_action_denied", available: false },
      { ownerId: "connector_denied", available: false },
      { ownerId: "connector_owned", available: true },
    ],
  );
  assert.match(detail.tools![0]!.unavailableReason!, /tool is disabled/i);
  assert.match(detail.tools![1]!.unavailableReason!, /app providing this tool/i);
});

test("hosted plugin detail follows native authored app IDs and removes their MCP alternatives", async (t) => {
  const driver = useService(
    t,
    plugin({
      app_ids: ["connector_mapped"],
      app_manifest: { apps: { content: { id: "connector_authored" } } },
      mcp_servers: [{ key: "content", metadata: { command: "local-alternative" } }],
      bundle_download_url: "https://files.openai.com/private-artifact",
    }),
    [app("connector_authored")],
    (body) => assert.deepEqual(body, { app_ids: ["connector_authored"], include_tools: true }),
  );
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.available, true);
  assert.equal(detail.tools![0]!.ownerId, "connector_authored");
  assert.equal(detail.tools![0]!.id, "connector_authored/search");
  assert.doesNotMatch(JSON.stringify(detail), /private-artifact|local-alternative/);
});

test("hosted plugin skills do not admit unmatched MCP servers or scheduled tasks", async (t) => {
  const release = plugin({ requires_local_executor: true, skills: [{ name: "draft" }] });
  const driver = useService(t, release, [app("connector_fixture")]);
  for (const [field, component] of [
    ["mcp_servers", { key: "local-only", metadata: { command: "local-tool" } }],
    ["scheduled_tasks", { name: "daily" }],
  ] as const) {
    release.release[field] = [component];
    const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
    assert.equal(detail.available, false);
    assert.match(detail.unavailableReason!, /components not supported/i);
    assert.deepEqual(detail.unavailableHelp, runtimeHelp);
    release.release[field] = [];
  }
});

test("hosted plugin detail admits skills and an MCP route replaced by its hosted app", async (t) => {
  const driver = useService(
    t,
    plugin({
      app_manifest: { apps: { content: { id: "connector_fixture" } } },
      skills: [{ name: "content-workflow" }],
      mcp_servers: [{ key: "content", metadata: { type: "http" } }],
    }),
    [app("connector_fixture")],
  );
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.available, true);
  assert.equal(detail.tools![0]!.id, "connector_fixture/search");
});

test("hosted plugin detail keeps MCPs whose duplicate app declaration Codex discards", async (t) => {
  const driver = useService(
    t,
    plugin({
      app_manifest: {
        apps: {
          first: { id: "connector_fixture" },
          second: { id: "connector_fixture" },
        },
      },
      mcp_servers: [{ key: "second", metadata: { command: "local-tool" } }],
    }),
    [app("connector_fixture")],
  );
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.available, false);
});

test("hosted plugin detail cannot enable a release with no effective native apps", async (t) => {
  const driver = useService(t, plugin({ app_manifest: { apps: {} } }), []);
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.available, false);
  assert.equal(detail.tools, null);
  assert.equal(
    detail.unavailableReason,
    "This plugin has no concrete hosted app or skills supported by OCE.",
  );
  assert.deepEqual(detail.unavailableHelp, runtimeHelp);
});

test("hosted plugin detail preserves an unknown tool list when an app is omitted", async (t) => {
  const driver = useService(t, plugin({ app_ids: ["connector_fixture", "connector_omitted"] }), [
    app("connector_fixture"),
  ]);
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.tools, null);
});

test("hosted plugin detail accepts native optional tool metadata", async (t) => {
  const metadata = app("connector_fixture");
  // Codex's batch metadata contract defaults these omitted flags and permits absent tools.
  delete metadata.tools![0]!.is_enabled;
  delete metadata.tools![0]!.is_read_only;
  const driver = useService(t, plugin(), [metadata]);
  const detail = await driver.getCatalogPlugin({ accessToken, pluginId });
  assert.equal(detail.tools![0]!.available, true);
  assert.equal(detail.tools![0]!.writes, true);
  delete metadata.tools;
  assert.equal((await driver.getCatalogPlugin({ accessToken, pluginId })).tools, null);
});

for (const [name, upstream, reason] of [
  [
    "a rejected credential response",
    () => new Response(`private upstream data: ${accessToken}`, { status: 403 }),
    "credentials_rejected",
  ],
  [
    "a transport error containing the credential",
    () => {
      throw new Error(`request failed with ${accessToken}`);
    },
    "unavailable",
  ],
] as const) {
  test(`hosted plugin discovery sanitizes ${name}`, async (t) => {
    t.mock.method(globalThis, "fetch", upstream);
    await assert.rejects(new CodexPluginDriver().discoverCatalog({ accessToken }), (error) => {
      assert.ok(error instanceof PluginDiscoveryError);
      assert.equal(error.reason, reason);
      assert.equal(error.message, "Plugin discovery failed.");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(JSON.stringify(error), /at-discovery-fixture|private upstream/);
      return true;
    });
  });
}

test("hosted search retries an oversized page without skipping its first result", async (t) => {
  const cursor = "opaque/+page?offset=20&rank=a b";
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { searchParams } = new URL(url);
    assert.equal(searchParams.get("pageToken"), cursor);
    assert.equal(searchParams.get("q"), "discovery-fixture");
    assert.ok(init.signal);
    signals.push(init.signal);
    if (Number(searchParams.get("limit")) > 4) {
      return new Response(null, { headers: { "Content-Length": String(4 * 1024 * 1024 + 1) } });
    }
    return Response.json({ plugins: [plugin()], pagination: { next_page_token: "after" } });
  });
  const page = await new CodexPluginDriver().discoverCatalog({
    ...oauthCredential(),
    cursor,
    q: "discovery-fixture",
  });
  assert.deepEqual(
    page.plugins.map((entry) => entry.remoteId),
    [pluginId],
  );
  assert.equal(page.nextCursor, "after");
  // A smaller page must share the original deadline.
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
});

test("hosted plugin discovery cancels oversized streams and stops at one entry", async (t) => {
  const cancelled: number[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
          },
          cancel() {
            cancelled.push(Number(new URL(url).searchParams.get("limit")));
          },
        }),
      ),
  );
  await assert.rejects(new CodexPluginDriver().discoverCatalog(oauthCredential()), {
    name: "PluginDiscoveryError",
    reason: "invalid_response",
  });
  assert.deepEqual(cancelled, [20, 4, 1]);
});

test("hosted app-only plugins remain available without legacy executor metadata", async (t) => {
  // Codex 0.164.0's RemotePluginReleaseResponse does not require or read
  // requires_local_executor. Exercise that wire response through the public Driver.
  const detail = plugin();
  delete detail.release.requires_local_executor;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        request.url!.startsWith("/backend-api/ps/plugins/list?")
          ? { plugins: [detail], pagination: { next_page_token: null } }
          : request.url === "/backend-api/ps/apps/batch"
            ? { apps: [app("connector_fixture")] }
            : detail,
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const fetch = globalThis.fetch;
  // Change only transport routing; response parsing and availability stay in the Driver.
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.mock.method(globalThis, "fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.ok(typeof url === "string");
    const target = new URL(url);
    return fetch(`http://127.0.0.1:${address.port}${target.pathname}${target.search}`, init);
  });
  const driver = new CodexPluginDriver();
  const credential = oauthCredential();
  const page = await driver.discoverCatalog(credential);
  assert.equal(page.plugins[0]!.available, true);
  const result = await driver.getCatalogPlugin({ ...credential, pluginId });
  assert.equal(result.available, true);
  assert.equal(result.tools![0]!.id, "connector_fixture/search");
  assert.equal(result.tools![0]!.available, true);

  // A missing flag permits an app-only release. A supplied flag must be false to do so.
  for (const [executor, available] of [
    [false, true],
    [true, false],
    [null, false],
    ["false", false],
  ] as const) {
    await t.test(`requires_local_executor = ${JSON.stringify(executor)}`, async () => {
      detail.release.requires_local_executor = executor;
      const page = await driver.discoverCatalog(credential);
      const result = await driver.getCatalogPlugin({ ...credential, pluginId });
      assert.deepEqual([page.plugins[0]!.available, result.available], [available, available]);
    });
  }
});
