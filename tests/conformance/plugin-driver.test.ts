import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { NotImplementedError } from "../../packages/occ/src/index.ts";
import { PluginPackageInspectionError } from "../../packages/contracts/src/index.ts";
import type {
  ConnectionTemplateVersion,
  CredentialSource,
} from "../../packages/contracts/src/index.ts";
import { context } from "./plugin-driver-fixtures.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";

import "./plugin-driver-openclaw-policy-cases.ts";
import "./plugin-driver-openclaw-tool-denial-cases.ts";
import "./plugin-driver-codex-catalog-cases.ts";
import "./plugin-driver-codex-catalog-reader-cases.ts";
import "./plugin-driver-codex-configuration-cases.ts";
import "./plugin-driver-marketplace-cases.ts";

test("direct MCP imports retain one fixed server with stable identity across previews", async () => {
  const driver = new OCCPluginDriver();
  const release = await driver.inspectMcpUrl("https://notes.example.org");
  assert.equal(release.format, "mcp-url");
  assert.equal(release.name, "notes.example.org");
  assert.deepEqual(release.skills, []);
  assert.deepEqual(release.unsupported, []);
  assert.equal(release.mcpServers.length, 1);
  const [server] = release.mcpServers;
  assert.ok(server);
  assert.equal(server.url, "https://notes.example.org/");
  assert.equal(server.bearerEnv, undefined);
  assert.deepEqual(await driver.inspectMcpUrl(server.url), release);
  const named = await driver.inspectMcpUrl(server.url, "Team notes");
  assert.equal(named.name, "Team notes");
  assert.notEqual(named.digest, release.digest);
  assert.notEqual(named.archiveSha256, release.archiveSha256);
  assert.deepEqual(named.mcpServers, [server]);

  // A shared display name must never alias two servers in the worker's tool namespace.
  const other = await driver.inspectMcpUrl("https://files.example.org:8443/team/mcp", "Team notes");
  assert.notEqual(other.digest, named.digest);
  assert.notEqual(other.archiveSha256, named.archiveSha256);
  assert.notEqual(other.mcpServers[0]?.name, server.name);
  const id = "occ-import:" + named.digest;
  const description = await driver.describeDeployment({
    plugin: { catalog: "driver", pluginId: id },
    selection: { enabled: true },
    release: named,
    connections: {},
  });
  // Publishing never grants tool, network or credential access.
  assert.deepEqual(description.tools, []);
  assert.deepEqual(description.networkRequirements, []);
  assert.deepEqual(description.credentials, {});
});

test("direct MCP inspection refuses unsafe locators and invalid names without echoing secrets", async () => {
  const driver = new OCCPluginDriver();
  const secret = randomUUID();
  const host = "notes.example.org";
  for (const url of [
    syntheticCredentialUrl({ username: "author", password: secret, host }),
    `https://${host}/mcp?key=${secret}`,
    `https://${host}/mcp#${secret}`,
    `http://${host}/mcp`,
    "https://127.0.0.1/mcp",
    "https://private.localhost/mcp",
    "https://notes.example.org/team/../mcp",
    "https://notes.example.org/${TOKEN}",
  ]) {
    await assert.rejects(
      driver.inspectMcpUrl(url),
      (error: unknown) =>
        error instanceof PluginPackageInspectionError && !error.message.includes(secret),
    );
  }
  for (const name of ["   ", "line\nbreak", "n".repeat(129)]) {
    await assert.rejects(
      driver.inspectMcpUrl("https://notes.example.org", name),
      PluginPackageInspectionError,
    );
  }
});

test("bundled Plugin Drivers enforce Harness identity", async () => {
  const occ = new OCCPluginDriver();
  const codex = new CodexPluginDriver();

  const portable = (await occ.listCatalog(context("dedicated"))).map(({ id }) => id);
  assert.ok(portable.some((id) => id.startsWith("occ-plugin:slack@")));
  assert.ok(!portable.some((id) => id.startsWith("occ-plugin:google@")));
  await assert.rejects(codex.listCatalog(context("embedded")), NotImplementedError);
  await assert.rejects(
    occ.describeDeployment({
      plugin: {
        catalog: "codex-hosted",
        pluginId: "occ-plugin:diffs",
        remotePluginId: "hosted-diffs",
        appIds: ["diffs-app"],
        requiresSkillBundle: false,
      },
      selection: { enabled: true },
      connections: {},
    }),
    /OpenClaw deployment requires a Driver catalog selection/,
  );
});

test("credentialless Diffs keeps its pinned Gateway installation when its tool is disabled", async () => {
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId: "occ-plugin:diffs" },
    selection: { enabled: true, tools: { diffs: { enabled: false } } },
    connections: {},
  });
  assert.deepEqual(description.credentials, {});
  const [tool] = description.tools;
  assert.ok(tool);
  assert.equal(tool.kind, "installation");
  assert.equal(tool.role, "gateway");
  assert.deepEqual(tool.selectedTools, []);
  assert.ok(tool.installation.kind === "openclaw-package");
  assert.equal(tool.installation.package, "@openclaw/diffs@2026.8.2");
  assert.match(tool.installation.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  assert.deepEqual(
    description.networkRequirements.map(({ toolId, purpose, match }) => [
      toolId,
      purpose,
      match.host,
    ]),
    [[tool.id, "installation", "registry.npmjs.org"]],
  );
});

test("OpenClaw reports selected credential Sources without validating the release", () => {
  const driver = new OCCPluginDriver();
  const pluginId = "occ-plugin:slack@1.0.1";
  const selection = {
    enabled: true,
    driverPolicy: { releaseSha256: "0".repeat(64), credentials: { account: "cs_selected" } },
  };
  const binding = { account: { default: "cs_selected" } };

  // An old selection must remain readable so an authorized edit can clear it.
  assert.deepEqual(driver.credentials.selectedBindings({ pluginId, selection }), binding);
  assert.throws(() => driver.validatePolicies({ [pluginId]: selection }), /release has changed/);
  assert.deepEqual(
    driver.credentials.selectedBindings({ pluginId: "occ-plugin:slack@0.9.0", selection }),
    binding,
  );
  assert.deepEqual(
    driver.credentials.selectedBindings({ pluginId, selection: { enabled: true } }),
    {},
  );
});

test("OpenClaw refuses malformed or disabled credential selections", () => {
  const driver = new OCCPluginDriver();
  const pluginId = "occ-plugin:slack@1.0.1";

  for (const selection of [
    { enabled: true, driverPolicy: { credentials: "cs_selected" } },
    { enabled: false, driverPolicy: { credentials: { account: "cs_selected" } } },
    { enabled: true, driverPolicy: { credentials: { account: "not-a-source" } } },
    { enabled: true, driverPolicy: { credentials: { "invalid slot": "cs_selected" } } },
  ]) {
    assert.throws(
      () => driver.credentials.selectedBindings({ pluginId, selection }),
      /Invalid credential/,
    );
  }
});

test("Google deployment grants the Gmail messages subtree only for GET", async () => {
  const driver = new OCCPluginDriver();
  const slot = driver.credentials
    .choices([])
    .find(({ pluginId }) => pluginId === "occ-plugin:google@1.1.2");
  assert.ok(slot);
  const source = {
    kind: "credential_source",
    namespaceId: "ns_team",
    id: "cs_selected",
  } as const;
  const description = await driver.describeDeployment({
    plugin: { catalog: "driver", pluginId: slot.pluginId },
    selection: {
      enabled: true,
      driverPolicy: { releaseSha256: slot.releaseSha256, credentials: { account: source.id } },
    },
    connections: { account: { default: source } },
  });
  const ids = new Set(
    description.credentials.account?.default?.requests.map(
      ({ networkRequirementId, presentation }) => {
        assert.deepEqual(presentation, { header: "authorization" });
        return networkRequirementId;
      },
    ),
  );
  const rules = description.networkRequirements.filter(({ id }) => ids.has(id));
  const gmail = rules.filter(({ match }) => match.host === "gmail.googleapis.com");
  assert.ok(
    rules.some(
      ({ match }) =>
        match.host === "chat.googleapis.com" &&
        match.requestPolicy?.type === "http" &&
        match.requestPolicy.method === "GET" &&
        match.requestPolicy.path === "/v1/spaces",
    ),
  );

  assert.deepEqual(
    rules.filter(({ match }) => match.requestPolicy?.path.includes("*")).map(({ match }) => match),
    [
      {
        binary: "/usr/local/lib/oce/plugins/google/bin/gog",
        host: "gmail.googleapis.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method: "GET", path: "/gmail/v1/users/me/messages/**" },
      },
    ],
  );
  assert.ok(
    gmail.some(
      ({ match }) =>
        match.requestPolicy?.type === "http" &&
        match.requestPolicy.method === "POST" &&
        match.requestPolicy.path === "/gmail/v1/users/me/messages/send",
    ),
  );
  assert.ok(
    rules.every(
      ({ match }) =>
        match.binary === "/usr/local/lib/oce/plugins/google/bin/gog" &&
        match.requestPolicy?.type === "http" &&
        !match.requestPolicy.path.includes("{") &&
        match.requestPolicy.path !== "/gmail/v1/users/me/not-a-google-operation",
    ),
  );
});

test("Microsoft Graph accepts a tenant-specific manual OAuth Template only for eligible routes", async () => {
  const graphId = "occ-plugin:microsoft-graph@1.0.1";
  const driver = new OCCPluginDriver();
  const createdAt = "2026-12-09T00:00:00.000Z";
  const source = {
    ownerCapability: "token_service",
    type: "oauth2-refresh-token",
    state: "ready",
    id: "cs_" + randomUUID(),
    namespaceId: "ns_" + randomUUID(),
    tokenServiceInstanceId: randomUUID(),
    name: "Microsoft Graph",
    createdAt,
    connectionTemplateId: "ctp_" + randomUUID(),
    credentialClientId: "ccr_" + randomUUID(),
    consent: {
      kind: "connection_template",
      ownerPrincipalId: "pr_user",
      version: 1,
      requestedScopes: [],
      grantedScopes: [],
    },
  } as const satisfies CredentialSource;
  const tenant = "https://login.microsoftonline.com/contoso.onmicrosoft.com";
  const calendar = {
    host: "graph.microsoft.com",
    port: 443,
    path: "/v1.0/me/events",
    methods: ["GET"],
  } as const;
  for (const [destination, accepted] of [
    [calendar, true],
    [{ ...calendar, path: "/beta/me/contacts" }, true],
    [{ ...calendar, path: "/v1.0/me/mailFolders/inbox/messages" }, true],
    [{ ...calendar, methods: ["POST"] }, true],
    [{ ...calendar, port: 8443 }, false],
    [{ ...calendar, host: "untrusted.example" }, false],
  ] as const) {
    const versions = new Map<string, ConnectionTemplateVersion>([
      [
        source.id,
        {
          configured: true,
          useSharedCallback: false,
          version: 1,
          createdAt,
          scopes: [],
          authorizationParameters: {},
          issuer: tenant + "/v2.0",
          authorizationUrl: tenant + "/oauth2/v2.0/authorize",
          tokenUrl: tenant + "/oauth2/v2.0/token",
          templateId: source.connectionTemplateId,
          mode: "manual",
          destinations: [destination],
        },
      ],
    ]);
    const slot = driver.credentials
      .choices([source], versions)
      .find(({ pluginId }) => pluginId === graphId);
    assert.ok(slot);
    assert.deepEqual(
      slot.sources.map(({ id }) => id),
      accepted ? [source.id] : [],
    );
    const selection = {
      enabled: true,
      driverPolicy: { releaseSha256: slot.releaseSha256, credentials: { account: source.id } },
    };
    const validation = driver.credentials.validate(
      { [graphId]: selection },
      [source],
      undefined,
      versions,
    );
    if (accepted) {
      await validation;
    } else {
      await assert.rejects(async () => validation, /Select a ready Microsoft Graph account/);
    }
  }
});

test("released Google and Slack slots accept authorized typed Template Sources without inspecting credential material", async () => {
  const driver = new OCCPluginDriver();
  const googleId = "occ-plugin:google@1.1.2";
  const slackId = "occ-plugin:slack@1.0.1";
  const createdAt = "2026-11-24T00:00:00.000Z";
  const id = (prefix: string) => `${prefix}_${randomUUID()}`;
  const googleTemplateId = id("ctp");
  const slackTemplateId = id("ctp");
  const staticTemplateId = id("ctp");
  const oauth = {
    ownerCapability: "token_service",
    type: "oauth2-refresh-token",
    tokenServiceInstanceId: randomUUID(),
    namespaceId: id("ns"),
    state: "ready",
    createdAt,
  } as const;
  const consent = {
    kind: "connection_template",
    ownerPrincipalId: "pr_user",
    version: 1,
    requestedScopes: [],
    grantedScopes: [],
  } as const;
  const google: CredentialSource = {
    ...oauth,
    id: id("cs"),
    name: "Google account",
    connectionTemplateId: googleTemplateId,
    credentialClientId: id("ccr"),
    consent,
  };
  const slack: CredentialSource = {
    ...oauth,
    id: id("cs"),
    name: "Slack account",
    connectionTemplateId: slackTemplateId,
    credentialClientId: id("ccr"),
    consent,
  };
  const staticSlack: CredentialSource = {
    ownerCapability: "token_service",
    type: "static",
    tokenServiceInstanceId: oauth.tokenServiceInstanceId,
    namespaceId: oauth.namespaceId,
    state: "ready",
    createdAt,
    id: id("cs"),
    name: "Slack bearer",
    connectionTemplateId: staticTemplateId,
    config: {},
  };
  const common = {
    configured: true,
    useSharedCallback: false,
    version: 1,
    createdAt,
    scopes: [],
    authorizationParameters: {},
  } as const;
  const googleTemplate: ConnectionTemplateVersion = {
    ...common,
    templateId: google.connectionTemplateId,
    mode: "manual",
    issuer: "https://accounts.google.com",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    destinations: [{ host: "gmail.googleapis.com", port: 443, path: "/gmail/**" }],
  };
  const slackTemplate: ConnectionTemplateVersion = {
    ...common,
    templateId: slack.connectionTemplateId,
    mode: "mcp_discovery",
    issuer: "https://mcp.slack.com",
    authorizationUrl: "https://mcp.slack.com/authorize",
    tokenUrl: "https://mcp.slack.com/token",
    destinations: [{ host: "mcp.slack.com", port: 443, path: "/mcp" }],
    mcp: { serverUrl: "https://mcp.slack.com/mcp", resource: "https://mcp.slack.com" },
  };
  const templates = new Map<string, ConnectionTemplateVersion>([
    [google.id, googleTemplate],
    [slack.id, slackTemplate],
  ]);
  const staticTemplate: ConnectionTemplateVersion = {
    templateId: staticTemplateId,
    version: 1,
    createdAt,
    mode: "static",
    destinations: [{ method: "POST", host: "mcp.slack.com", port: 443, path: "/mcp" }],
  };
  templates.set(staticSlack.id, staticTemplate);
  const slots = driver.credentials.choices([google, slack, staticSlack], templates);
  const googleSlot = slots.find(({ pluginId }) => pluginId === googleId);
  const slackSlot = slots.find(({ pluginId }) => pluginId === slackId);
  assert.deepEqual(googleSlot?.sources, [{ id: google.id, name: google.name }]);
  assert.deepEqual(slackSlot?.sources, [
    { id: slack.id, name: slack.name },
    { id: staticSlack.id, name: staticSlack.name },
  ]);
  assert.ok(googleSlot && slackSlot);
  // Imported endpoints use the same Templates configured for the Namespace, with no manifest credential.
  const release = {
    name: "Shared tools",
    digest: "a".repeat(64),
    mcpServers: [{ name: "reports", url: "https://mcp.slack.com/mcp" }],
  };
  const importedId = `occ-import:${release.digest}`;
  const imported = driver.credentials
    .choices([google, slack, staticSlack], templates, [release])
    .find(({ pluginId }) => pluginId === importedId);
  assert.deepEqual(
    imported?.sources.map(({ id }) => id),
    [slack.id, staticSlack.id],
  );
  assert.deepEqual(
    driver.credentials.mcpToolDiscovery?.(importedId, "reports", slack, slackTemplate, release),
    { endpoint: "https://mcp.slack.com/mcp" },
  );
  assert.equal(
    driver.credentials.mcpToolDiscovery?.(importedId, "missing", slack, slackTemplate, release),
    undefined,
  );
  assert.equal(
    driver.credentials.mcpToolDiscovery?.(importedId, "reports", slack, slackTemplate, {
      ...release,
      digest: "b".repeat(64),
    }),
    undefined,
  );
  // Discovery permits a parent OAuth resource to protect a nested transport path.
  // Keep credentials bound to the exact reviewed server even when its resource is broader.
  const nestedServer = "https://mcp.slack.com/sdk/mcp";
  const nestedRelease = {
    ...release,
    digest: "f".repeat(64),
    mcpServers: [{ name: "reports", url: nestedServer }],
  };
  const nestedId = `occ-import:${nestedRelease.digest}`;
  const nestedTemplate: ConnectionTemplateVersion = {
    ...slackTemplate,
    destinations: [{ host: "mcp.slack.com", port: 443, path: "/sdk/mcp" }],
    mcp: { serverUrl: nestedServer, resource: "https://mcp.slack.com/sdk/" },
  };
  const discoverNested = (template: ConnectionTemplateVersion) =>
    driver.credentials.mcpToolDiscovery?.(nestedId, "reports", slack, template, nestedRelease);
  assert.deepEqual(discoverNested(nestedTemplate), { endpoint: nestedServer });
  for (const resource of ["https://mcp.slack.com/other/", "https://untrusted.example/sdk/"]) {
    assert.equal(
      discoverNested({ ...nestedTemplate, mcp: { serverUrl: nestedServer, resource } }),
      undefined,
    );
  }
  assert.equal(
    discoverNested({
      ...nestedTemplate,
      mcp: {
        serverUrl: "https://mcp.slack.com/sdk/neighbor",
        resource: "https://mcp.slack.com/sdk/",
      },
    }),
    undefined,
  );
  const importedSelection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: release.digest,
      servers: { reports: { sourceId: slack.id, toolNames: ["read"] } },
    },
  };
  await driver.credentials.validate(
    { [importedId]: importedSelection },
    [slack],
    undefined,
    templates,
    { [importedId]: release },
  );
  const selections = {
    [googleId]: {
      enabled: true,
      driverPolicy: {
        releaseSha256: googleSlot.releaseSha256,
        credentials: { account: google.id },
      },
    },
    [slackId]: {
      enabled: true,
      driverPolicy: {
        releaseSha256: slackSlot.releaseSha256,
        credentials: { account: slack.id },
        toolNames: ["slack_search_public"],
      },
    },
  };
  driver.validatePolicies(selections);
  await driver.credentials.validate(selections, [google, slack], undefined, templates);
  await driver.credentials.validate(
    {
      ...selections,
      [slackId]: {
        ...selections[slackId],
        driverPolicy: {
          ...selections[slackId].driverPolicy,
          credentials: { account: staticSlack.id },
        },
      },
    },
    [google, staticSlack],
    undefined,
    templates,
  );
  assert.deepEqual(
    driver.credentials.mcpToolDiscovery?.(slackId, "account", slack, slackTemplate),
    {
      endpoint: "https://mcp.slack.com/mcp",
    },
  );

  // The collection has a reviewed GET. Its separate send operation lives on another path.
  const writeOnly = new Map(templates);
  writeOnly.set(google.id, {
    ...googleTemplate,
    destinations: [
      {
        host: "gmail.googleapis.com",
        port: 443,
        path: "/gmail/v1/users/me/messages",
        methods: ["POST"],
      },
    ],
  });
  assert.deepEqual(
    driver.credentials.choices([google], writeOnly).find(({ pluginId }) => pluginId === googleId)
      ?.sources,
    [],
  );

  // A valid Source cannot be substituted across Template modes or protected MCP resources.
  const wrong = new Map(templates);
  wrong.set(google.id, {
    ...googleTemplate,
    mode: "mcp_discovery",
    mcp: {
      serverUrl: "https://gmail.googleapis.com/mcp",
      resource: "https://gmail.googleapis.com",
    },
  });
  wrong.set(slack.id, {
    ...slackTemplate,
    mcp: { ...slackTemplate.mcp!, resource: "https://other.example" },
  });
  wrong.set(staticSlack.id, {
    ...staticTemplate,
    destinations: [{ method: "GET", host: "mcp.slack.com", port: 443, path: "/mcp" }],
  });
  assert.deepEqual(
    driver.credentials
      .choices([google, slack, staticSlack], wrong)
      .filter(({ pluginId }) => [googleId, slackId].includes(pluginId))
      .map(({ sources }) => sources),
    [[], []],
  );
  assert.deepEqual(
    driver.credentials
      .choices([google, slack, staticSlack], wrong, [release])
      .find(({ pluginId }) => pluginId === importedId)?.sources,
    [],
  );
  await assert.rejects(
    async () =>
      driver.credentials.validate({ [importedId]: importedSelection }, [slack], undefined, wrong, {
        [importedId]: release,
      }),
    /Select a ready reports account/,
  );
  await assert.rejects(
    async () => driver.credentials.validate(selections, [google, slack], undefined, wrong),
    /Select a ready Google Workspace account/,
  );
});

test("Slack describes only the selected account at its single default projection", async () => {
  const driver = new OCCPluginDriver();
  const slot = driver.credentials
    .choices([])
    .find(({ pluginId }) => pluginId === "occ-plugin:slack@1.0.1");
  assert.ok(slot);
  const selected = {
    kind: "credential_source",
    namespaceId: "ns_team",
    id: "cs_selected",
  } as const;
  const other = { ...selected, id: "cs_other" };
  const selection = {
    enabled: true,
    driverPolicy: { releaseSha256: slot.releaseSha256, credentials: { account: selected.id } },
  };
  // A second name cannot share SLACK_MCP_TOKEN, and a different source cannot stand in
  // for the account in the saved selection.
  for (const accounts of [{ default: selected, work: other }, { default: other }] as const) {
    await assert.rejects(
      driver.describeDeployment({
        plugin: { catalog: "driver", pluginId: slot.pluginId },
        selection,
        connections: { account: accounts },
      }),
      /Slack credential slot/,
    );
  }
});

test("managed Plugin placement requires staged credential delivery for every bound Plugin", () => {
  const driver = new OCCPluginDriver();
  const slots = driver.credentials.choices([]);
  const google = slots.find(({ pluginId }) => pluginId === "occ-plugin:google@1.1.2")!;
  const slack = slots.find(({ pluginId }) => pluginId === "occ-plugin:slack@1.0.1")!;
  const selection = (slot: typeof google) => ({
    enabled: true,
    driverPolicy: {
      releaseSha256: slot.releaseSha256,
      credentials: { account: `cs_${randomUUID()}` },
    },
  });
  const plugins = { [google.pluginId]: selection(google), [slack.pluginId]: selection(slack) };
  const harness = { id: "openclaw", mode: "dedicated" } as const;
  const runtime = { sandbox: "openshell", gateway: undefined };

  // Staging Slack does not authorize the separate Google binding.
  assert.throws(
    () => driver.validatePlacement(plugins, harness, "occ/kubernetes", runtime),
    /Bound Plugin credentials require TokenService Sources and staged credential delivery/,
  );
  assert.throws(
    () =>
      driver.validatePlacement(plugins, harness, "occ/kubernetes", {
        ...runtime,
        stagedPluginIds: new Set([slack.pluginId]),
      }),
    /Bound Plugin credentials require TokenService Sources and staged credential delivery/,
  );
  assert.doesNotThrow(() =>
    driver.validatePlacement(plugins, harness, "occ/kubernetes", {
      ...runtime,
      stagedPluginIds: new Set([google.pluginId, slack.pluginId]),
    }),
  );
  assert.throws(
    () =>
      driver.validatePlacement(plugins, harness, "occ/kubernetes", {
        ...runtime,
        gateway: "openshell",
      }),
    /Bound Plugin credentials require TokenService Sources and staged credential delivery/,
  );
});

test("a multi-server import segregates exact endpoint tools, credentials and approved calls", async () => {
  const driver = new OCCPluginDriver();
  const release = {
    format: "claude" as const,
    name: "reports",
    digest: "b".repeat(64),
    archiveSha256: "a".repeat(64),
    skills: [],
    unsupported: [],
    mcpServers: [
      { name: "local", url: "https://tools.example/mcp", bearerEnv: "PACKAGED_TOKEN" },
      { name: "remote", url: "https://remote.example/portal" },
    ],
  };
  const id = `occ-import:${release.digest}`;
  const plugin = { catalog: "driver" as const, pluginId: id };
  const source = (id: string) => ({
    kind: "credential_source" as const,
    namespaceId: "ns_one",
    id,
  });
  const connections = {
    local: { default: source("cs_first") },
    remote: { default: source("cs_second") },
  };
  const servers = {
    local: {
      sourceId: "cs_first",
      toolNames: ["read"],
      tools: { read: { approval: "all_actions" } },
    },
    remote: { sourceId: "cs_second", toolNames: ["read", "update"] },
  };
  const selection = { enabled: true, driverPolicy: { releaseSha256: release.digest, servers } };
  const releases = { [id]: release };
  driver.validatePolicies({ [id]: selection }, undefined, releases);
  const deployment = await driver.describeDeployment({ plugin, release, selection, connections });
  const [first, second] = ["local", "remote"].map((name) => deployment.credentials[name]?.default);
  assert.ok(first && second);
  assert.equal(first.sourceRef.id, "cs_first");
  assert.equal(second.sourceRef.id, "cs_second");
  assert.notEqual(first.projection.environment, second.projection.environment);
  assert.notEqual(first.projection.environment, "PACKAGED_TOKEN");
  const rules = new Map(deployment.networkRequirements.map((rule) => [rule.id, rule]));
  assert.equal(rules.size, deployment.networkRequirements.length);
  for (const [account, host, names] of [
    [first, "tools.example", ["read"]],
    [second, "remote.example", ["read", "update"]],
  ] as const) {
    const requests = account.requests.map(({ networkRequirementId, presentation }) => {
      assert.deepEqual(presentation, { header: "authorization" });
      return rules.get(networkRequirementId)!;
    });
    assert.ok(requests.every(({ match }) => match.host === host));
    assert.deepEqual(
      requests.flatMap(({ match }) =>
        match.requestPolicy?.type === "mcp" && match.requestPolicy.method === "tools/call"
          ? [match.requestPolicy.toolName]
          : [],
      ),
      names,
    );
  }
  assert.ok(
    deployment.tools.every(
      (tool) =>
        tool.kind === "installation" &&
        tool.installation.kind === "hosted-mcp" &&
        tool.installation.configuration.kind === "inline",
    ),
  );
  // Switching one sibling to public access must preserve the other's credential routes.
  const mixed = {
    enabled: true,
    driverPolicy: {
      releaseSha256: release.digest,
      servers: {
        local: servers.local,
        remote: { public: true, toolNames: ["read"], tools: servers.local.tools },
      },
    },
  };
  driver.validatePolicies({ [id]: mixed }, undefined, releases);
  assert.deepEqual(driver.credentials.selectedBindings({ pluginId: id, selection: mixed }), {
    local: { default: "cs_first" },
  });
  const description = await driver.describeDeployment({
    plugin,
    release,
    selection: mixed,
    connections: { local: connections.local },
  });
  const remote = description.tools.find(({ id }) => id === "remote");
  assert.ok(remote?.kind === "installation" && remote.installation.kind === "hosted-mcp");
  assert.equal(remote.installation.endpoint, "https://remote.example/portal");
  assert.deepEqual(remote.selectedTools, ["read"]);
  assert.deepEqual(description.credentials, { local: deployment.credentials.local });
  assert.deepEqual(
    description.networkRequirements,
    deployment.networkRequirements.filter(({ toolId }) => toolId === "local"),
  );
  await assert.rejects(
    driver.describeDeployment({ plugin, release, selection: mixed, connections }),
    /account must match/,
  );
  // An Agent owner must not redirect a slot to another server, or add an approval override for an unselected tool.
  await assert.rejects(
    driver.describeDeployment({
      plugin,
      release,
      selection,
      connections: { ...connections, local: connections.remote },
    }),
    /credential slot/,
  );
  assert.throws(
    () =>
      driver.validatePolicies(
        {
          [id]: {
            ...selection,
            driverPolicy: {
              ...selection.driverPolicy,
              servers: {
                local: { ...servers.local, tools: { update: { approval: "all_actions" } } },
              },
            },
          },
        },
        undefined,
        releases,
      ),
    /enabled local tool/,
  );
  assert.throws(
    () =>
      driver.validatePolicies({ [id]: selection }, undefined, {
        [id]: {
          ...release,
          mcpServers: [
            release.mcpServers[0]!,
            { name: "remote", url: "https://tools.example/portal" },
          ],
        },
      }),
    /same credentialed host and port/,
  );
  await assert.rejects(
    driver.describeDeployment({
      plugin,
      release: { ...release, digest: "c".repeat(64) },
      selection,
      connections,
    }),
    /exact published release/,
  );
});
