import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { NotImplementedError } from "../../packages/occ/src/index.ts";
import {
  PluginPackageInspectionError,
  pluginReleaseSummary,
} from "../../packages/contracts/src/index.ts";
import type {
  ConnectionTemplateVersion,
  OAuthConnectionTemplateVersion,
  CredentialSource,
} from "../../packages/contracts/src/index.ts";
import { context, mcpSelection } from "./plugin-driver-fixtures.ts";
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
  assert.equal(release.displayName, "notes.example.org");
  assert.deepEqual(release.skills, []);
  assert.deepEqual(release.unsupported, []);
  assert.equal(release.mcpServers.length, 1);
  const [server] = release.mcpServers;
  assert.ok(server);
  assert.equal(server.url, "https://notes.example.org/");
  assert.equal(server.bearerEnv, undefined);
  assert.deepEqual(await driver.inspectMcpUrl(server.url), release);
  assert.deepEqual(await driver.inspectMcpUrl("https://NOTES.Example.org:443"), release);
  const named = await driver.inspectMcpUrl(server.url, "Team notes");
  assert.equal(named.displayName, "Team notes");
  const id = pluginReleaseSummary(named).id;
  assert.equal(id, pluginReleaseSummary(release).id);
  assert.notEqual(named.digest, release.digest);
  assert.notEqual(named.archiveSha256, release.archiveSha256);
  assert.deepEqual(named.mcpServers, [server]);

  // A shared display name must never alias two servers in the worker's tool namespace.
  const other = await driver.inspectMcpUrl("https://notes.example.org/team/mcp", "Team notes");
  assert.notEqual(other.digest, named.digest);
  assert.notEqual(other.archiveSha256, named.archiveSha256);
  assert.notEqual(other.mcpServers[0]?.name, server.name);
  assert.notEqual(pluginReleaseSummary(other).id, id);
  const longHost = Array(4).fill("a".repeat(60)).join(".");
  const long = await driver.inspectMcpUrl("https://" + longHost);
  assert.equal(pluginReleaseSummary(long).id.length, 253);
});

test("direct MCP inspection refuses unsafe locators and invalid names without echoing secrets", async () => {
  const driver = new OCCPluginDriver();
  const secret = randomUUID();
  const host = "notes.example.org";
  for (const url of [
    syntheticCredentialUrl({ username: "author", password: secret, host }),
    `https://${host}/mcp?key=${secret}`,
    `https://${host}/mcp?region=eu&api%5Fkey=${secret}`,
    `https://${host}/mcp?auth=${secret}`,
    `https://${host}/mcp?token[]=${secret}`,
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
  assert.ok(portable.includes("occ-plugin:google@2.0.0"));
  assert.ok(!portable.some((id) => id.startsWith("occ-plugin:microsoft-graph@")));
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

function slackSelection(releaseSha256: string, sourceId: string) {
  return mcpSelection(releaseSha256, { account: { sourceId, tools: { slack_search_public: {} } } });
}

test("Google grants only the selected Gmail tool on the reviewed MCP server", async () => {
  const driver = new OCCPluginDriver();
  const slot = driver.credentials
    .choices([])
    .find(({ pluginId, id }) => pluginId === "occ-plugin:google@2.0.0" && id === "gmail");
  assert.ok(slot);
  const source = {
    kind: "credential_source",
    namespaceId: "ns_team",
    id: "cs_selected",
  } as const;
  const plugin = { catalog: "driver", pluginId: slot.pluginId } as const;
  const gmail = { sourceId: source.id, tools: { get_message: {} } };
  const selection = mcpSelection(slot.releaseSha256, { gmail });
  const deployment = await driver.describeDeployment({
    plugin,
    selection,
    connections: { gmail: { default: source } },
  });
  const account = deployment.credentials.gmail?.default;
  assert.ok(account);
  assert.deepEqual(account.projection, { environment: "GMAIL_MCP_TOKEN" });
  assert.deepEqual(account.toolIds, ["gmail"]);
  assert.equal(deployment.tools.length, 1);
  assert.partialDeepStrictEqual(deployment.tools[0], {
    kind: "installation",
    installation: {
      kind: "hosted-mcp",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      configuration: { kind: "image-manifest", server: "gmail" },
    },
    selectedTools: ["get_message"],
  });
  assert.deepEqual(
    deployment.networkRequirements.map(({ match }) => match),
    ["ping", "initialize", "notifications/initialized", "tools/list", "tools/call"].map(
      (method) => ({
        binary: "/usr/local/bin/node",
        host: "gmailmcp.googleapis.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: {
          type: "mcp",
          method,
          path: "/mcp/v1",
          ...(method === "tools/call" ? { toolName: "get_message" } : {}),
        },
      }),
    ),
  );
  // A misspelled or stale slot must not silently remove the selected account.
  assert.throws(
    () =>
      driver.validatePolicies({
        [slot.pluginId]: {
          ...selection,
          driverPolicy: { ...selection.driverPolicy, servers: { mail: gmail } },
        },
      }),
    /selected server is absent from the release/,
  );
});

test("Microsoft Graph accepts a tenant-specific manual OAuth Template only for eligible routes", async () => {
  const graphId = "occ-plugin:microsoft-graph@1.0.1";
  const driver = new OCCPluginDriver();
  const createdAt = "2026-12-09T00:00:00.000Z";
  const source = {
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
          version: 1,
          createdAt,
          templateId: source.connectionTemplateId,
          mode: "oauth",
          oauthMetadata: {
            configured: true,
            useSharedCallback: false,
            scopes: [],
            authorizationParameters: {},
            issuer: tenant + "/v2.0",
            authorizationUrl: tenant + "/oauth2/v2.0/authorize",
            tokenUrl: tenant + "/oauth2/v2.0/token",
            grantType: "authorization_code",
            setup: "manual",
          },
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
      releaseSha256: slot.releaseSha256,
      driverPolicy: { credentials: { account: source.id } },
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
  const googleId = "occ-plugin:google@2.0.0";
  const slackId = "occ-plugin:slack@1.0.1";
  const createdAt = "2026-11-24T00:00:00.000Z";
  const id = (prefix: string) => `${prefix}_${randomUUID()}`;
  const googleTemplateId = id("ctp");
  const slackTemplateId = id("ctp");
  const staticTemplateId = id("ctp");
  const oauth = {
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
    scopes: [],
    authorizationParameters: {},
  } as const;
  const googleTemplate: OAuthConnectionTemplateVersion = {
    version: 1,
    createdAt,
    templateId: google.connectionTemplateId,
    mode: "oauth",
    oauthMetadata: {
      ...common,
      grantType: "authorization_code",
      setup: "mcp_discovery",
      mcp: {
        serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
        resource: "https://gmailmcp.googleapis.com/mcp/v1",
      },
      issuer: "https://accounts.google.com",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
    },
    destinations: [{ host: "gmailmcp.googleapis.com", port: 443, path: "/mcp/v1" }],
  };
  const slackTemplate: OAuthConnectionTemplateVersion = {
    version: 1,
    createdAt,
    templateId: slack.connectionTemplateId,
    mode: "oauth",
    oauthMetadata: {
      ...common,
      grantType: "authorization_code",
      setup: "mcp_discovery",
      issuer: "https://mcp.slack.com",
      authorizationUrl: "https://mcp.slack.com/authorize",
      tokenUrl: "https://mcp.slack.com/token",
      mcp: { serverUrl: "https://mcp.slack.com/mcp", resource: "https://mcp.slack.com" },
    },
    destinations: [{ host: "mcp.slack.com", port: 443, path: "/mcp" }],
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
    destinations: [{ methods: ["POST"], host: "mcp.slack.com", port: 443, path: "/mcp" }],
  };
  templates.set(staticSlack.id, staticTemplate);
  const slots = driver.credentials.choices([google, slack, staticSlack], templates);
  const googleSlot = slots.find(({ pluginId, id }) => pluginId === googleId && id === "gmail");
  const slackSlot = slots.find(({ pluginId }) => pluginId === slackId);
  assert.deepEqual(googleSlot?.sources, [{ id: google.id, name: google.name }]);
  assert.deepEqual(slackSlot?.sources, [
    { id: slack.id, name: slack.name },
    { id: staticSlack.id, name: staticSlack.name },
  ]);
  assert.ok(googleSlot && slackSlot);
  // Imported endpoints use the same Templates configured for the Namespace, with no manifest credential.
  const release = {
    id: "occ-plugin:shared-tools@unversioned",
    name: "shared-tools",
    skills: [],
    digest: "a".repeat(64),
    mcpServers: [{ name: "reports", url: "https://mcp.slack.com/mcp" }],
  };
  const importedId = release.id;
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
      name: "other",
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
  const nestedId = nestedRelease.id;
  const nestedTemplate: OAuthConnectionTemplateVersion = {
    ...slackTemplate,
    destinations: [{ host: "mcp.slack.com", port: 443, path: "/sdk/mcp" }],
    oauthMetadata: {
      ...slackTemplate.oauthMetadata,
      mcp: { serverUrl: nestedServer, resource: "https://mcp.slack.com/sdk/" },
    },
  };
  const discoverNested = (template: ConnectionTemplateVersion) =>
    driver.credentials.mcpToolDiscovery?.(nestedId, "reports", slack, template, nestedRelease);
  assert.deepEqual(discoverNested(nestedTemplate), { endpoint: nestedServer });
  for (const resource of ["https://mcp.slack.com/other/", "https://untrusted.example/sdk/"]) {
    assert.equal(
      discoverNested({
        ...nestedTemplate,
        oauthMetadata: {
          ...nestedTemplate.oauthMetadata,
          mcp: { serverUrl: nestedServer, resource },
        },
      }),
      undefined,
    );
  }
  assert.equal(
    discoverNested({
      ...nestedTemplate,
      oauthMetadata: {
        ...nestedTemplate.oauthMetadata,
        mcp: {
          serverUrl: "https://mcp.slack.com/sdk/neighbor",
          resource: "https://mcp.slack.com/sdk/",
        },
      },
    }),
    undefined,
  );
  const importedSelection = mcpSelection(release.digest, {
    reports: { sourceId: slack.id, tools: { read: {} } },
  });
  await driver.credentials.validate(
    { [importedId]: importedSelection },
    [slack],
    undefined,
    templates,
    { [importedId]: release },
  );
  const selections = {
    [googleId]: mcpSelection(googleSlot.releaseSha256, {
      gmail: { sourceId: google.id, tools: { get_message: {} } },
    }),
    [slackId]: slackSelection(slackSlot.releaseSha256, slack.id),
  };
  driver.validatePolicies(selections);
  await driver.credentials.validate(selections, [google, slack], undefined, templates);
  await driver.credentials.validate(
    { ...selections, [slackId]: slackSelection(slackSlot.releaseSha256, staticSlack.id) },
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

  // Another service cannot reuse this account, even with the same Google issuer.
  assert.equal(
    driver.credentials.mcpToolDiscovery?.(googleId, "drive", google, googleTemplate),
    undefined,
  );
  const wrong = new Map(templates);
  wrong.set(google.id, {
    ...googleTemplate,
    oauthMetadata: {
      ...googleTemplate.oauthMetadata,
      mcp: {
        ...googleTemplate.oauthMetadata.mcp!,
        resource: "https://drivemcp.googleapis.com/mcp/v1",
      },
    },
  });
  wrong.set(slack.id, {
    ...slackTemplate,
    oauthMetadata: {
      ...slackTemplate.oauthMetadata,
      mcp: { ...slackTemplate.oauthMetadata.mcp!, resource: "https://other.example" },
    },
  });
  wrong.set(staticSlack.id, {
    ...staticTemplate,
    destinations: [{ methods: ["GET"], host: "mcp.slack.com", port: 443, path: "/mcp" }],
  });
  assert.deepEqual(
    driver.credentials
      .choices([google, slack, staticSlack], wrong)
      .filter(({ pluginId }) => [googleId, slackId].includes(pluginId))
      .map(({ sources }) => sources),
    [[], [], [], []],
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
  const selection = slackSelection(slot.releaseSha256, selected.id);
  assert.deepEqual(driver.credentials.selectedBindings({ pluginId: slot.pluginId, selection }), {
    account: { default: selected.id },
  });
  assert.throws(
    () => driver.validatePolicies({ [slot.pluginId]: slackSelection("0".repeat(64), selected.id) }),
    /Slack release has changed/,
  );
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
  const google = slots.find(
    ({ pluginId, id }) => pluginId === "occ-plugin:google@2.0.0" && id === "gmail",
  )!;
  const slack = slots.find(({ pluginId }) => pluginId === "occ-plugin:slack@1.0.1")!;
  const plugins = {
    [google.pluginId]: mcpSelection(google.releaseSha256, {
      gmail: { sourceId: "cs_gmail", tools: { get_message: {} } },
    }),
    [slack.pluginId]: slackSelection(slack.releaseSha256, "cs_slack"),
  };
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
    id: "occ-plugin:reports@unversioned",
    name: "reports",
    digest: "b".repeat(64),
    skills: [],
    mcpServers: [
      { name: "local", url: "https://tools.example/mcp", bearerEnv: "PACKAGED_TOKEN" },
      { name: "remote", url: "https://remote.example/portal" },
    ],
  };
  const { id } = release;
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
      tools: { read: { approval: "all_actions" } },
    },
    remote: { sourceId: "cs_second", tools: { read: {}, update: {} } },
  };
  const selection = mcpSelection(release.digest, servers);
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
  const mixed = mcpSelection(release.digest, {
    local: servers.local,
    remote: { sourceId: null, tools: servers.local.tools },
  });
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
  // A slot cannot use the other server's credential.
  await assert.rejects(
    driver.describeDeployment({
      plugin,
      release,
      selection,
      connections: { ...connections, local: connections.remote },
    }),
    /credential slot/,
  );
  const sharedHost = {
    [id]: {
      ...release,
      mcpServers: [release.mcpServers[0]!, { name: "remote", url: "https://tools.example/portal" }],
    },
  };
  assert.throws(
    () => driver.validatePolicies({ [id]: selection }, undefined, sharedHost),
    /same credentialed host and port/,
  );
  // An account kept for discovery does not reserve the active server's route.
  const idle = mcpSelection(release.digest, {
    local: { ...servers.local, tools: {} },
    remote: servers.remote,
  });
  driver.validatePolicies({ [id]: idle }, undefined, sharedHost);
  await assert.rejects(
    driver.describeDeployment({
      plugin,
      release: { ...release, digest: "c".repeat(64) },
      selection,
      connections,
    }),
    /release has changed/,
  );
});
