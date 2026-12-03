import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { NotImplementedError } from "../../packages/occ/src/index.ts";
import type {
  ConnectionTemplateVersion,
  CredentialSource,
  OpenClawConfigurationDocument,
} from "../../packages/contracts/src/index.ts";
import { context } from "./plugin-driver-fixtures.ts";
import { pluginCredentialRequests } from "../../packages/occ/src/plugin-credential-bindings.ts";

import "./plugin-driver-openclaw-policy-cases.ts";
import "./plugin-driver-openclaw-tool-denial-cases.ts";
import "./plugin-driver-codex-catalog-cases.ts";
import "./plugin-driver-codex-catalog-reader-cases.ts";
import "./plugin-driver-codex-configuration-cases.ts";

test("bundled Plugin Drivers enforce Harness identity", async () => {
  const occ = new OCCPluginDriver();
  const codex = new CodexPluginDriver();

  await assert.rejects(occ.listCatalog(context("dedicated")), NotImplementedError);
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
  const pluginId = "occ-plugin:slack@1.0.0";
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
  const pluginId = "occ-plugin:slack@1.0.0";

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

test("Google deployment describes only exact reviewed credential requests", async () => {
  const driver = new OCCPluginDriver();
  const slot = driver.credentials
    .choices([])
    .find(({ pluginId }) => pluginId === "occ-plugin:google@1.0.0");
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

  // A broadly configured Template must not turn an unreviewed Gmail route into an injection rule.
  assert.ok(
    gmail.some(
      ({ match }) =>
        match.binary === "/usr/local/lib/oce/plugins/google/bin/gog" &&
        match.requestPolicy?.type === "http" &&
        match.requestPolicy.method === "GET" &&
        match.requestPolicy.path === "/gmail/v1/users/me/messages",
    ),
  );
  assert.deepEqual(
    gmail.flatMap(({ match }) =>
      match.requestPolicy?.type === "http" &&
      match.requestPolicy.path === "/gmail/v1/users/me/messages"
        ? [match.requestPolicy.method]
        : [],
    ),
    ["GET"],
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
        !match.requestPolicy.path.includes("*") &&
        match.requestPolicy.path !== "/gmail/v1/users/me/not-a-google-operation",
    ),
  );
});

test("Jira Basic binding covers the pinned CLI routes and respects Template limits", async () => {
  const driver = new OCCPluginDriver();
  const slot = driver.credentials
    .choices([])
    .find(({ pluginId }) => pluginId === "occ-plugin:jira@1.0.0");
  assert.ok(slot);
  const source: CredentialSource = {
    id: "cs_jira",
    name: "Jira test account",
    namespaceId: "ns_team",
    type: "static",
    ownerCapability: "token_service",
    tokenServiceInstanceId: "ts_test",
    connectionTemplateId: "ctp_jira",
    createdAt: "2026-12-01T00:00:00.000Z",
    state: "ready",
    config: {},
  };
  const reviewedRequests = [
    ["GET", "/rest/api/2/**"],
    ["GET", "/rest/api/3/**"],
    ["GET", "/rest/agile/1.0/**"],
    ["POST", "/rest/api/2/**"],
    ["POST", "/rest/api/3/**"],
    ["POST", "/rest/agile/1.0/**"],
    ["PUT", "/rest/api/2/**"],
    ["PUT", "/rest/api/3/**"],
    ["PUT", "/rest/agile/1.0/**"],
    ["DELETE", "/rest/api/2/**"],
  ];
  const template: ConnectionTemplateVersion = {
    templateId: source.connectionTemplateId!,
    version: 1,
    createdAt: source.createdAt,
    mode: "static",
    destinations: reviewedRequests.map(([method, path]) => ({
      method: method!,
      host: "example.atlassian.net",
      port: 443,
      path: path!,
    })),
  };
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: slot.releaseSha256,
      site: "https://example.atlassian.net",
      credentials: { account: source.id },
    },
  };
  const selections = { [slot.pluginId]: selection };
  const sourceRef = {
    kind: "credential_source",
    namespaceId: source.namespaceId,
    id: source.id,
  } as const;
  const description = await driver.describeDeployment({
    plugin: { catalog: "driver", pluginId: slot.pluginId },
    selection,
    connections: { account: { default: sourceRef } },
  });
  const account = description.credentials.account?.default;
  assert.ok(account);
  assert.deepEqual(account.projection, {
    environment: "JIRA_API_TOKEN",
    authorizationStyle: "basic",
  });
  assert.deepEqual(
    pluginCredentialRequests(description, account, template).map(({ host, requestPolicy }) => [
      host,
      requestPolicy?.type === "http" && requestPolicy.method,
      requestPolicy?.type === "http" && requestPolicy.path,
    ]),
    reviewedRequests.map(([method, path]) => ["example.atlassian.net", method, path]),
  );
  await driver.credentials.validate(
    selections,
    [source],
    undefined,
    new Map([[source.id, template]]),
  );
  const restricted = {
    ...template,
    destinations: [
      { method: "GET", host: "example.atlassian.net", port: 443, path: "/rest/api/3/issue/**" },
    ],
  };
  assert.deepEqual(
    pluginCredentialRequests(description, account, restricted).map(({ requestPolicy }) => [
      requestPolicy?.type === "http" && requestPolicy.method,
      requestPolicy?.type === "http" && requestPolicy.path,
    ]),
    [["GET", "/rest/api/3/issue/**"]],
  );
  await driver.credentials.validate(
    selections,
    [source],
    undefined,
    new Map([[source.id, restricted]]),
  );
  await assert.rejects(
    async () =>
      driver.credentials.validate(
        selections,
        [source],
        undefined,
        new Map([
          [
            source.id,
            {
              ...template,
              destinations: [{ ...template.destinations[0]!, host: "other.atlassian.net" }],
            },
          ],
        ]),
      ),
    /Select a ready Jira Cloud account/,
  );
  assert.throws(
    () =>
      driver.validatePolicies({
        [slot.pluginId]: {
          ...selection,
          driverPolicy: {
            ...selection.driverPolicy,
            site: "https://example.atlassian.net.evil.test",
          },
        },
      }),
    /Select one exact Jira Cloud site/,
  );
  const config = (vars: Record<string, string>) =>
    ({ env: { vars } }) as OpenClawConfigurationDocument;
  const settings = {
    JIRA_SERVER: "https://example.atlassian.net",
    JIRA_LOGIN: "reader@example.test",
    JIRA_AUTH_TYPE: "basic",
    JIRA_CONFIG_FILE: "/usr/local/lib/oce/plugins/jira/config.yml",
  };
  driver.validateAgentConfiguration(selections, config(settings));
  assert.throws(
    () =>
      driver.validateAgentConfiguration(
        selections,
        config({ ...settings, JIRA_API_TOKEN: "wrong" }),
      ),
    /Remove env.vars.JIRA_API_TOKEN/,
  );
  assert.throws(
    () =>
      driver.validateAgentConfiguration(
        selections,
        config({ ...settings, JIRA_SERVER: "https://other.atlassian.net" }),
      ),
    /env.vars.JIRA_SERVER/,
  );
});

test("released Google and Slack slots accept authorized typed Template Sources without inspecting credential material", async () => {
  const driver = new OCCPluginDriver();
  const googleId = "occ-plugin:google@1.0.0";
  const slackId = "occ-plugin:slack@1.0.0";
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
    oauthClientId: id("ccr"),
    requestedScopes: [],
    grantedScopes: [],
  } as const;
  const slackConsent = { ...consent, oauthClientId: id("ccr") };
  const google: CredentialSource = {
    ...oauth,
    id: id("cs"),
    name: "Google account",
    connectionTemplateId: googleTemplateId,
    consent,
  };
  const slack: CredentialSource = {
    ...oauth,
    id: id("cs"),
    name: "Slack account",
    connectionTemplateId: slackTemplateId,
    consent: slackConsent,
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

  // A valid Source cannot be substituted across a reviewed issuer or protected MCP resource.
  const wrong = new Map(templates);
  wrong.set(google.id, { ...googleTemplate, issuer: "https://other.example" });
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
    .find(({ pluginId }) => pluginId === "occ-plugin:slack@1.0.0");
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
  const google = slots.find(({ pluginId }) => pluginId === "occ-plugin:google@1.0.0")!;
  const slack = slots.find(({ pluginId }) => pluginId === "occ-plugin:slack@1.0.0")!;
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
