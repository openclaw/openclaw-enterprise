import { fixtureError as error, fixtureResponse as response } from "./preview-rules.mts";
import {
  previewJwtBearer,
  previewResearchAccount,
  previewVertexAccount,
  previewWorkloadIdentity,
  vertexBaseUrl,
  vertexDestination,
} from "./scenario-groups/credential-sources.mts";

function entraEndpoints(audience: string) {
  const base = "https://login.microsoftonline.com/" + audience;
  return {
    issuer: base + "/v2.0",
    authorizationUrl: base + "/oauth2/v2.0/authorize",
    tokenUrl: base + "/oauth2/v2.0/token",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createConnectionTemplateFixture(
  mode: string | undefined,
  createdAt: string,
  namespaceId: string,
  nextId: (prefix: string) => string,
  administer: boolean,
) {
  const githubAppRegistration = {
    appId: "12345",
    tokenUrl: "https://api.github.com/app/installations/67890/access_tokens",
  };
  const discovery = mode?.startsWith("discovery-");
  const openShell = mode === "discovery-unavailable" || mode === "configured-openshell";
  const accounts = ["acme", "example", "archive"].map((accountLogin, i) => ({
    installationId: String(67890 + i),
    accountLogin,
    accountId: String(3200 + i),
    accountType: "Organization",
    permissions: {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: i === 0 ? "write" : "read",
    },
    suspended: i === 2,
    tokenUrl: `https://api.github.com/app/installations/${67890 + i}/access_tokens`,
  }));
  const assignments = new Map<string, unknown[]>();
  const caps = new Map<string, "read" | "none">();
  if (mode === "discovery-manage") {
    caps.set("7102", "none");
    caps.set("7103", "read");
  }
  let version = "00000000-0000-4000-8000-000000000001";
  const issuer = "https://identity.example.com";
  const pluginConsent = mode === "plugin-consent" || mode === "plugin-consent-multiple-clients";
  const populated =
    mode === "ready" ||
    mode === "missing-origin" ||
    mode === "mcp-without-iss" ||
    pluginConsent ||
    mode === "github-app-verification-failed" ||
    mode === "github-app-namespaces";
  const templateId = "ctp_00000000-0000-4000-8000-000000000004";
  // These IDs illustrate the sample providers. OCC derives the real ID from the saved endpoints.
  function callbackSettings(useSharedCallback: boolean, provider: unknown) {
    const base = "https://console.example.com/oauth/callback";
    const id =
      provider === "https://accounts.google.com"
        ? "V5B5jq5QUgRY9DD07OlLKw"
        : "ErZ5WRN-lySDt8AwBPf1yA";
    return {
      configured: true,
      useSharedCallback,
      ...(mode !== "missing-origin" && { redirectUri: useSharedCallback ? base : `${base}/${id}` }),
    };
  }
  const observed = {
    serverUrl: "https://mcp.example.com/mcp",
    resource: "https://mcp.example.com/mcp",
    issuers: [issuer],
    issuer,
    authorizationUrl: issuer + "/authorize",
    tokenUrl: issuer + "/token",
    requestedScopes: ["messages.read"],
    ...(pluginConsent && { supportedScopes: ["messages.read", "messages.write"] }),
    tokenEndpointAuthMethods: ["none", "client_secret_basic"],
    authorizationResponseIssParameterSupported: mode !== "mcp-without-iss",
  };
  const discoveredSettings = {
    issuer,
    authorizationUrl: observed.authorizationUrl,
    tokenUrl: observed.tokenUrl,
    ...callbackSettings(observed.authorizationResponseIssParameterSupported, issuer),
    mcp: { serverUrl: observed.serverUrl, resource: observed.resource },
    destinations: [{ host: "mcp.example.com", port: 443, path: "/mcp" }],
    observed,
  };
  function serverSettings(url: unknown) {
    if (typeof url !== "string" || url === observed.serverUrl) {
      return discoveredSettings;
    }
    const { hostname, port, pathname } = new URL(url);
    const destinations = [{ host: hostname, port: Number(port || 443), path: pathname }];
    if (!mode?.startsWith("google-workspace")) {
      return {
        ...discoveredSettings,
        mcp: { serverUrl: url, resource: url },
        destinations,
        observed: { ...observed, serverUrl: url, resource: url, requestedScopes: [] },
      };
    }
    const issuer = "https://accounts.google.com";
    const authorizationUrl = issuer + "/o/oauth2/v2/auth";
    const tokenUrl = "https://oauth2.googleapis.com/token";
    return {
      issuer,
      authorizationUrl,
      tokenUrl,
      ...callbackSettings(true, issuer),
      mcp: { serverUrl: url, resource: url },
      destinations,
      observed: {
        serverUrl: url,
        resource: url,
        issuer,
        issuers: [issuer],
        authorizationUrl,
        tokenUrl,
        requestedScopes: [],
        tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
        authorizationResponseIssParameterSupported: true,
      },
    };
  }
  function savedSettings(body: Record<string, unknown>) {
    const { mode, destinations, oauthMetadata } = body;
    if (mode === "static" || mode === "gcp-workload-identity") {
      return { mode, destinations };
    }
    if (mode !== "oauth" || !isRecord(oauthMetadata)) {
      throw new Error("Missing Template settings");
    }
    return savedOAuthSettings(oauthMetadata, destinations);
  }
  function savedOAuthSettings(oauthMetadata: Record<string, unknown>, destinations?: unknown) {
    if (oauthMetadata.grantType === "jwt_bearer") {
      return { mode: "oauth", oauthMetadata, destinations };
    }
    if (oauthMetadata.setup !== "mcp_discovery") {
      return {
        mode: "oauth",
        oauthMetadata: {
          ...oauthMetadata,
          ...callbackSettings(oauthMetadata.useSharedCallback === true, oauthMetadata.issuer),
        },
        destinations,
      };
    }
    const { serverUrl, mcpServers, ...settings } = oauthMetadata;
    const rows = Array.isArray(mcpServers) ? mcpServers.filter(isRecord) : undefined;
    const { destinations: discovered, ...server } = serverSettings(
      rows?.[0]?.serverUrl ?? serverUrl,
    );
    if (!rows) {
      return { mode: "oauth", oauthMetadata: { ...settings, ...server }, destinations: discovered };
    }
    return {
      mode: "oauth",
      oauthMetadata: {
        ...settings,
        ...server,
        mcpServers: rows.map((row) => ({ ...row, resource: row.serverUrl, requestedScopes: [] })),
        scopes: [...new Set(rows.flatMap((row) => row.scopes))],
      },
      destinations: rows.flatMap((row) => serverSettings(row.serverUrl).destinations),
    };
  }
  const templates: Record<string, unknown>[] = populated
    ? [
        {
          id: templateId,
          displayName: "Support MCP",
          namespaceId,
          createdAt,
          current: {
            templateId,
            version: 1,
            createdAt,
            ...savedOAuthSettings({
              grantType: "authorization_code",
              setup: "mcp_discovery",
              serverUrl: observed.serverUrl,
              scopes: pluginConsent ? [] : ["messages.read"],
              authorizationParameters: {},
            }),
          },
        },
        {
          id: "ctp_00000000-0000-4000-8000-000000000005",
          displayName: "Reporting API",
          createdAt,
          current: {
            templateId: "ctp_00000000-0000-4000-8000-000000000005",
            version: 1,
            mode: "static",
            destinations: [
              { host: "reports.example.com", port: 443, path: "/reports/**", methods: ["GET"] },
            ],
            createdAt,
          },
        },
      ]
    : [];
  if (mode === "slack-static") {
    const slackTemplateId = "ctp_00000000-0000-4000-8000-000000000007";
    templates.push({
      id: slackTemplateId,
      namespaceId,
      displayName: "Slack MCP",
      createdAt,
      current: {
        templateId: slackTemplateId,
        version: 1,
        mode: "static",
        destinations: [{ methods: ["POST"], host: "mcp.slack.com", port: 443, path: "/mcp" }],
        createdAt,
      },
    });
  }
  const googleTemplateId = "ctp_00000000-0000-4000-8000-000000000003";
  // Fixture responses for the account slot. OCC owns the real compatibility check.
  const accountPlugins = new Map<string, string>();
  const existingGoogle = {
    id: googleTemplateId,
    displayName: "Google OAuth",
    createdAt,
    current: {
      templateId: googleTemplateId,
      version: 1,
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        configured: false,
        useSharedCallback: false,
        issuer: "https://accounts.google.com",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
        revocationUrl: "https://oauth2.googleapis.com/revoke",
        scopes: [],
        authorizationParameters: { access_type: "offline", prompt: "consent" },
      },
      destinations: [
        { host: "gmail.googleapis.com", port: 443, path: "/gmail/**" },
        { host: "www.googleapis.com", port: 443, path: "/calendar/**" },
        { host: "www.googleapis.com", port: 443, path: "/drive/**" },
      ],
      createdAt,
    },
  };
  if (mode === "ready" || mode === "unconfirmed-save") {
    templates.unshift(existingGoogle);
  }
  if (mode === "manual-shared") {
    templates.push({
      id: templateId,
      displayName: "Support OAuth",
      namespaceId,
      createdAt,
      current: {
        templateId,
        version: 1,
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "manual",
          issuer,
          authorizationUrl: observed.authorizationUrl,
          tokenUrl: observed.tokenUrl,
          ...callbackSettings(true, issuer),
          scopes: [],
          authorizationParameters: {},
        },
        destinations: [{ host: "api.example.com", port: 443, path: "/reports/**" }],
        createdAt,
      },
    });
  }
  const oauthClients: Record<string, unknown>[] = populated
    ? [
        {
          kind: "oauth2",
          id: "ccr_00000000-0000-4000-8000-000000000006",
          displayName: "Support service",
          namespaceId,
          issuer: "https://identity.example.com",
          allowedTokenUrls: [observed.tokenUrl],
          clientId: "support-demo",
          tokenEndpointAuthMethod: "none",
          createdAt,
        },
        {
          kind: "oauth2",
          id: "ccr_00000000-0000-4000-8000-000000000007",
          displayName: "Customer operations reporting",
          issuer: "https://identity.example.com/organizations/customer-operations",
          allowedTokenUrls: [
            "https://tokens.example.com/reports",
            "https://tokens.example.com/exports",
          ],
          clientId: "customer-reporting-demo",
          tokenEndpointAuthMethod: "client_secret_basic",
          createdAt,
        },
        {
          kind: "oauth2",
          id: "ccr_00000000-0000-4000-8000-000000000012",
          displayName: "Archived reports",
          issuer: "https://identity.example.com",
          allowedTokenUrls: [],
          clientId: "archived-reports",
          tokenEndpointAuthMethod: "client_secret_basic",
          createdAt,
        },
        {
          kind: "github-app",
          id: "ccr_00000000-0000-4000-8000-000000000008",
          displayName: "Repository automation",
          appId: githubAppRegistration.appId,
          allowedTokenUrls: [githubAppRegistration.tokenUrl],
          createdAt,
        },
      ]
    : [];
  const sharedScope = mode === "google-workspace-shared-scope";
  const workspaceScopes = mode === "google-workspace-scopes" || sharedScope;
  if (workspaceScopes || mode === "google-workspace-no-client") {
    const scopes = sharedScope
      ? {
          gmail: ["userinfo.email"],
          drive: ["userinfo.email"],
          calendar: ["calendar.events.readonly"],
        }
      : {
          gmail: ["gmail.messages.readonly", "gmail.modify"],
          drive: ["drive.readonly", "drive"],
          calendar: ["calendar.events.readonly", "calendar.events"],
        };
    templates.push({
      id: googleTemplateId,
      displayName: "Team Workspace",
      namespaceId,
      createdAt,
      current: {
        templateId: googleTemplateId,
        version: 1,
        createdAt,
        ...savedOAuthSettings({
          grantType: "authorization_code",
          setup: "mcp_discovery",
          authorizationParameters: { access_type: "offline", prompt: "consent", hd: "example.com" },
          mcpServers: Object.entries(scopes).map(([id, offered]) => ({
            serverUrl: `https://${id}mcp.googleapis.com/mcp/v1`,
            scopes: offered.map((scope) => "https://www.googleapis.com/auth/" + scope),
          })),
        }),
      },
    });
  }
  if (workspaceScopes) {
    oauthClients.push({
      kind: "oauth2",
      id: "ccr_00000000-0000-4000-8000-000000000010",
      displayName: "Team Google client",
      namespaceId,
      issuer: "https://accounts.google.com",
      allowedTokenUrls: ["https://oauth2.googleapis.com/token"],
      clientId: "google-demo",
      tokenEndpointAuthMethod: "client_secret_post",
      createdAt,
    });
  }
  if (mode === "microsoft-graph") {
    const tenant = entraEndpoints("00000000-0000-4000-8000-000000000001");
    const accounts = [
      ["Work or school", entraEndpoints("organizations")],
      ["Personal", entraEndpoints("consumers")],
      ["Personal or work", entraEndpoints("common")],
      ["Tenant inbox", tenant],
      ["Azure Management", tenant],
    ] as const;
    for (const [name, endpoints] of accounts) {
      const id = nextId("ctp");
      const azure = name === "Azure Management";
      if (!azure) {
        accountPlugins.set(id, "occ-plugin:microsoft-graph@1.0.1");
      }
      templates.push({
        id,
        displayName: name,
        namespaceId,
        createdAt,
        current: {
          templateId: id,
          version: 1,
          mode: "oauth",
          oauthMetadata: {
            grantType: "authorization_code",
            setup: "manual",
            ...endpoints,
            ...callbackSettings(false, endpoints.issuer),
            scopes: [
              azure
                ? "https://management.azure.com/user_impersonation"
                : "https://graph.microsoft.com/Mail.Read",
              "offline_access",
            ],
            authorizationParameters: {},
          },
          destinations: [
            {
              host: azure ? "management.azure.com" : "graph.microsoft.com",
              port: 443,
              path: azure ? "/subscriptions" : "/v1.0/me/mailFolders/inbox/messages",
              methods: ["GET"],
            },
          ],
          createdAt,
        },
      });
    }
    oauthClients.push({
      kind: "oauth2",
      id: nextId("ccr"),
      displayName: "Tenant mail (simulated)",
      namespaceId,
      issuer: tenant.issuer,
      allowedTokenUrls: [tenant.tokenUrl],
      clientId: "tenant-microsoft-graph",
      tokenEndpointAuthMethod: "client_secret_post",
      createdAt,
    });
  }
  if (mode === "plugin-consent-multiple-clients") {
    oauthClients.push({
      ...oauthClients[0],
      id: "ccr_00000000-0000-4000-8000-000000000011",
      displayName: "Support alternate",
      clientId: "support-alternate",
      tokenEndpointAuthMethod: "client_secret_basic",
    });
  }
  const releaseClientId = "ccr_00000000-0000-4000-8000-000000000008";
  if (discovery && (mode === "discovery-manage" || mode === "discovery-rotate" || openShell)) {
    const installations = accounts.slice(0, mode === "discovery-rotate" ? 2 : 1);
    oauthClients.push({
      kind: "github-app",
      id: releaseClientId,
      displayName: "Release automation",
      appId: "12345",
      createdAt,
      installations,
      ...(openShell && { namespaceId }),
      allowedTokenUrls: installations.map((item) => item.tokenUrl),
    });
    // Manage shows a Write grant saved before Write included PR writes.
    assignments.set(releaseClientId + "/67890/7101", [
      { namespaceId, access: mode === "discovery-manage" ? "write" : "read" },
    ]);
  }
  if (
    mode === "github-app-namespaces" ||
    mode === "model-providers" ||
    mode === "configured-openshell"
  ) {
    oauthClients.unshift({
      kind: "oauth2-signing",
      id: previewJwtBearer.credentialClientId,
      displayName: "Reporting service account",
      issuer: "reports@example.test",
      connectionTemplateId: previewJwtBearer.connectionTemplateId,
      connectionTemplateVersion: previewJwtBearer.connectionTemplateVersion,
      namespaceId,
      createdAt,
    });
  }
  if (mode === "github-app-namespaces") {
    oauthClients.push(
      {
        kind: "github-app",
        id: "ccr_00000000-0000-4000-8000-000000000009",
        displayName: "Engineering repository App",
        appId: "12345",
        allowedTokenUrls: ["https://api.github.com/app/installations/67890/access_tokens"],
        namespaceId,
        createdAt,
      },
      {
        kind: "github-app",
        id: "ccr_00000000-0000-4000-8000-000000000010",
        displayName: "Research repository App",
        appId: "12345",
        allowedTokenUrls: ["https://api.github.com/app/installations/67890/access_tokens"],
        namespaceId: "ns_00000000-0000-4000-8000-000000000002",
        createdAt,
      },
    );
  }
  const providers = new Map<string, Record<string, unknown>>();
  if (mode === "model-providers" || mode === "configured-openshell") {
    const vertex = previewVertexAccount.consent;
    const { connectionTemplateId, type } = previewWorkloadIdentity;
    templates.push({
      id: connectionTemplateId,
      displayName: "Vertex AI",
      createdAt,
      current: {
        templateId: connectionTemplateId,
        version: 1,
        createdAt,
        mode: type,
        destinations: [{ ...vertexDestination, methods: ["POST"] }],
      },
    });
    templates.push({
      id: previewVertexAccount.connectionTemplateId,
      displayName: "Vertex sign-in",
      createdAt,
      current: {
        ...existingGoogle.current,
        templateId: previewVertexAccount.connectionTemplateId,
        oauthMetadata: {
          ...existingGoogle.current.oauthMetadata,
          ...callbackSettings(false, vertex.issuer),
          scopes: vertex.requestedScopes,
        },
        destinations: vertex.destinations,
      },
    });
    oauthClients.push({
      kind: "oauth2",
      id: vertex.oauthClientId,
      displayName: "Vertex client",
      namespaceId,
      issuer: vertex.issuer,
      allowedTokenUrls: [vertex.tokenUrl],
      clientId: vertex.clientId,
      tokenEndpointAuthMethod: "client_secret_post",
      createdAt,
    });
    templates.push({
      id: previewJwtBearer.connectionTemplateId,
      displayName: "Vertex signing account",
      createdAt,
      current: {
        templateId: previewJwtBearer.connectionTemplateId,
        version: previewJwtBearer.connectionTemplateVersion,
        createdAt,
        mode: "oauth",
        oauthMetadata: {
          setup: "manual",
          grantType: "jwt_bearer",
          tokenUrl: vertex.tokenUrl,
          audience: vertex.tokenUrl,
          subjectMode: "omit",
          scopePlacement: "jwt",
          scopes: vertex.requestedScopes,
        },
        destinations: vertex.destinations,
      },
    });
    const vertexId = "mpr_00000000-0000-4000-8000-000000000031";
    providers.set(vertexId, {
      id: vertexId,
      displayName: "Vertex AI",
      connectionTemplateIds: [
        connectionTemplateId,
        previewVertexAccount.connectionTemplateId,
        previewJwtBearer.connectionTemplateId,
      ],
      baseUrl: vertexBaseUrl.href,
      protocol: "openai-completions",
      models: [{ id: "google/gemini-2.5-flash", name: "Gemini Flash" }],
      settingsFingerprint: "31".repeat(32),
    });
    const port = 8443;
    const { consent } = previewResearchAccount;
    const researchHost = "inference.research.example";
    const researchOAuth = {
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        ...callbackSettings(false, consent.issuer),
        issuer: consent.issuer,
        authorizationUrl: consent.issuer + "/authorize",
        tokenUrl: consent.tokenUrl,
        scopes: consent.requestedScopes,
        authorizationParameters: {},
      },
      destinations: consent.destinations,
    };
    oauthClients.push({
      kind: "oauth2",
      id: consent.oauthClientId,
      displayName: "Research client",
      namespaceId,
      issuer: consent.issuer,
      allowedTokenUrls: [consent.tokenUrl],
      clientId: consent.clientId,
      tokenEndpointAuthMethod: "none",
      createdAt,
    });
    for (const [suffix, displayName, host, method, models, oauth] of [
      ["24", "Research inference", researchHost, "responses", []],
      [
        "25",
        "Team gateway",
        "10.42.0.12",
        "chat/completions",
        [{ id: "llama-3.3-70b", name: "Llama 3.3 70B" }, { id: "mistral-small" }],
      ],
      ["27", "Research shared", researchHost, "responses", [], researchOAuth],
    ] as const) {
      const uuid = "00000000-0000-4000-8000-0000000000" + suffix;
      const connectionTemplateId = "ctp_" + uuid;
      const id = "mpr_" + uuid;
      templates.push({
        id: connectionTemplateId,
        displayName: oauth ? "Research sign-in" : displayName + " API",
        createdAt,
        current: {
          templateId: connectionTemplateId,
          version: 1,
          createdAt,
          ...(oauth ?? {
            mode: "static",
            destinations: [{ methods: ["POST"], host, port, path: "/v1/" + method }],
          }),
        },
      });
      providers.set(id, {
        id,
        displayName,
        connectionTemplateIds: oauth
          ? ["ctp_00000000-0000-4000-8000-000000000024", connectionTemplateId]
          : [connectionTemplateId],
        baseUrl: `https://${host}:${port}/v1`,
        protocol: method === "responses" ? "openai-responses" : "openai-completions",
        discovery: method === "responses" ? "all" : "specific",
        defaultModelId: models[0]?.id ?? "qwen3-8b",
        models: models.map((model) => ({
          ...model,
          contextWindow: 32768,
          maxTokens: 8192,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        })),
        settingsFingerprint: suffix.repeat(32),
      });
    }
  }
  return (
    path: string,
    method: string,
    body: unknown,
    query?: URLSearchParams,
  ): Response | undefined => {
    if (
      method === "GET" &&
      (path === "/model-providers" || path === `/namespaces/${namespaceId}/model-providers`)
    ) {
      return response([...providers.values()]);
    }
    if (
      path === `/namespaces/${namespaceId}/agents/models` &&
      method === "POST" &&
      isRecord(body)
    ) {
      if (body.modelProviderId === "mpr_00000000-0000-4000-8000-000000000025") {
        return response([{ id: "mistral-small", name: "Mistral Small" }]);
      }
      const models = [
        { id: "qwen3-8b", name: "Qwen3 8B" },
        { id: "qwen3-32b", name: "Qwen3 32B" },
        { id: "qwen3-coder", name: "Qwen3 Coder" },
      ];
      return response(
        body.sourceId === "cs_00000000-0000-4000-8000-000000000026" ? models.slice(1, 2) : models,
      );
    }
    if (
      isRecord(body) &&
      ((path === "/model-providers" && method === "POST") ||
        (path.startsWith("/model-providers/") && method === "PUT"))
    ) {
      const id = method === "POST" ? nextId("mpr") : path.split("/")[2]!;
      const { expectedSettingsFingerprint, ...settings } = body;
      if (
        method === "PUT" &&
        expectedSettingsFingerprint !== providers.get(id)?.settingsFingerprint
      ) {
        return error(409);
      }
      const saved = {
        id,
        ...settings,
        settingsFingerprint: crypto.randomUUID().replaceAll("-", "").repeat(2),
      };
      providers.set(id, saved);
      return response(saved, method === "POST" ? 201 : 200);
    }
    if (path === "/connection-templates" && method === "GET") {
      return response(templates);
    }
    if (path === `/namespaces/${namespaceId}/connection-templates` && method === "GET") {
      const pluginId = query?.get("pluginId");
      return response(
        templates.filter(
          (template) =>
            (!template.namespaceId || template.namespaceId === namespaceId) &&
            isRecord(template.current) &&
            !(
              !administer &&
              isRecord(template.current.oauthMetadata) &&
              template.current.oauthMetadata.grantType === "jwt_bearer"
            ) &&
            ((administer && !openShell) || template.current.mode !== "gcp-workload-identity") &&
            (!pluginId ||
              (query?.get("slotId") === "account" &&
                accountPlugins.get(String(template.id)) === pluginId)),
        ),
      );
    }
    if (path === `/namespaces/${namespaceId}/connections/oauth-clients` && method === "GET") {
      const template = templates.find(
        (candidate) => candidate.id === query?.get("connectionTemplateId"),
      );
      const version =
        template && isRecord(template.current) && isRecord(template.current.oauthMetadata)
          ? template.current.oauthMetadata
          : undefined;
      const metadata = isRecord(version?.observed) ? version.observed : undefined;
      const methods = metadata?.tokenEndpointAuthMethods ?? ["client_secret_basic"];
      return response(
        oauthClients.filter(
          (client) =>
            client.kind === "oauth2" &&
            (!client.namespaceId || client.namespaceId === namespaceId) &&
            version?.configured === true &&
            client.issuer === version.issuer &&
            Array.isArray(client.allowedTokenUrls) &&
            client.allowedTokenUrls.includes(version.tokenUrl) &&
            (version.setup === "manual" ||
              (Array.isArray(methods) && methods.includes(client.tokenEndpointAuthMethod))),
        ),
      );
    }
    if (path === "/credential-clients" && method === "GET") {
      return response(oauthClients, 200, undefined, {
        jwtBearerScopes: openShell ? ["namespace"] : ["installation", "namespace"],
        githubAppScopes: openShell ? ["namespace"] : ["installation", "namespace"],
        ...(discovery
          ? {
              githubDiscovery: {
                requiresSecretReveal: openShell,
                ...(openShell && { fixedTokenUrlLimit: 16 }),
              },
            }
          : { githubAppRegistration }),
      });
    }
    if (
      discovery &&
      path === "/credential-clients/github-app/preview" &&
      method === "POST" &&
      isRecord(body)
    ) {
      if (mode === "discovery-failed") {
        return error(
          409,
          "RESOURCE_CONFLICT",
          "The App could not be verified. Check the App ID and key.",
        );
      }
      return response({
        appId: body.appId,
        appName: "Release automation",
        installations: mode === "discovery-empty" ? [] : accounts,
      });
    }
    const review = path.match(
      /^\/credential-clients\/([^/]+)\/github-app\/installations(?:\/(\d+)\/repositories)?$/,
    );
    if (discovery && review) {
      const client = oauthClients.find((item) => item.id === review[1]);
      if (!client) {
        return error(404, "NOT_FOUND");
      }
      const savedOnly = query?.get("savedOnly") === "true";
      if (method === "GET" && openShell && !savedOnly) {
        return error(
          503,
          "DEPENDENCY_UNAVAILABLE",
          "Stored GitHub discovery is unavailable. Check GitHub and operator TLS. Discovery requires Gateway-wide Secret reveal. You can still remove saved access.",
        );
      }
      const account = accounts.find((item) => item.installationId === review[2]);
      const prefix = client.id + "/" + review[2] + "/";
      if (method === "GET") {
        if (!account) {
          return response({
            appId: client.appId,
            ...(!savedOnly && { appName: client.displayName, installations: accounts }),
            approved: client.installations,
            version,
          });
        }
        const repositories = ["site", "payroll", "handbook"].map((name, i) => ({
          repositoryId: String(7101 + accounts.indexOf(account) * 10 + i),
          repository: account.accountLogin + "/" + name,
        }));
        return response({
          version,
          installation: account,
          ...(!savedOnly && { repositories }),
          limits: repositories.flatMap((item) => {
            const namespaces = assignments.get(prefix + item.repositoryId) ?? [];
            const installationLimit = caps.get(item.repositoryId);
            return namespaces.length || installationLimit
              ? [{ ...item, namespaces, ...(installationLimit && { installationLimit }) }]
              : [];
          }),
        });
      }
      if (method === "PUT" && isRecord(body)) {
        version = crypto.randomUUID();
        if (!account && Array.isArray(body.installations)) {
          client.installations = body.installations;
          if (!openShell) {
            client.allowedTokenUrls = body.installations.map((item) => item.tokenUrl);
          }
          return response(client);
        }
        if (account && Array.isArray(body.changes)) {
          for (const change of body.changes) {
            assignments.set(prefix + change.repositoryId, change.namespaces);
          }
          return response({ version });
        }
      }
    }
    if (method === "DELETE" && path.startsWith("/connection-templates/")) {
      const index = templates.findIndex((t) => path === "/connection-templates/" + t.id);
      if (index === -1) {
        return error(404, "NOT_FOUND", "The connection template does not exist.");
      }
      templates.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && path.startsWith("/credential-clients/")) {
      const index = oauthClients.findIndex((client) => path === "/credential-clients/" + client.id);
      if (index === -1) {
        return error(404, "NOT_FOUND", "The OAuth client does not exist.");
      }
      const client = oauthClients[index]!;
      if (client.id === "ccr_00000000-0000-4000-8000-000000000006") {
        return error(
          409,
          "RESOURCE_STATE_CONFLICT",
          "An active credential Source still references this client.",
        );
      }
      oauthClients.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    if (mode && isRecord(body)) {
      if (path === "/connection-templates/discover" && method === "POST") {
        return mode === "error"
          ? error(400, "INVALID_REQUEST", "The MCP server did not return supported metadata.")
          : response(serverSettings(body.serverUrl).observed);
      }
      if (path === "/credential-clients" && method === "POST") {
        if (body.kind === "oauth2-signing") {
          const { privateKey: _discard, ...metadata } = body;
          const client = { ...metadata, id: nextId("ccr"), createdAt };
          oauthClients.push(client);
          return response(client, 201);
        }
        if (body.kind !== "oauth2" && body.kind !== "github-app") {
          return error(400, "INVALID_REQUEST", "Select a credential client kind.");
        }
        if (mode === "github-app-verification-failed" && body.kind === "github-app") {
          return error(404, "NOT_FOUND", "The requested platform resource was not found.");
        }
        const client =
          body.kind === "github-app"
            ? {
                kind: "github-app",
                id: nextId("ccr"),
                displayName: body.displayName,
                appId: body.appId,
                ...(Array.isArray(body.installations)
                  ? {
                      registrationId: body.registrationId,
                      installations: body.installations,
                      allowedTokenUrls: body.installations.map((item) => item.tokenUrl),
                    }
                  : { allowedTokenUrls: [githubAppRegistration.tokenUrl] }),
                ...(typeof body.namespaceId === "string" && { namespaceId: body.namespaceId }),
                createdAt,
              }
            : {
                kind: "oauth2",
                id: nextId("ccr"),
                displayName: body.displayName,
                clientId: body.clientId,
                tokenEndpointAuthMethod: body.tokenEndpointAuthMethod,
                ...(typeof body.namespaceId === "string" && { namespaceId: body.namespaceId }),
                issuer: body.issuer,
                allowedTokenUrls: body.allowedTokenUrls,
                createdAt,
              };
        oauthClients.push(client);
        return response(client, 201);
      }
      if (
        method === "POST" &&
        path.startsWith("/credential-clients/") &&
        path.endsWith("/rotate")
      ) {
        const client = oauthClients.find(
          (item) => path === "/credential-clients/" + item.id + "/rotate",
        );
        if (!client) {
          return error(404, "RESOURCE_NOT_FOUND", "The credential client does not exist.");
        }
        if (client.kind !== body.kind) {
          return error(400, "INVALID_REQUEST", "Select the registered credential client kind.");
        }
        if (mode === "discovery-rotate" && client.id === releaseClientId) {
          client.installations = [accounts[0]];
          client.allowedTokenUrls = [accounts[0]!.tokenUrl];
        }
        return response(client);
      }
      if (path.startsWith("/connection-templates/") && method === "PATCH") {
        const template = templates.find((item) => path === "/connection-templates/" + item.id);
        if (
          !template ||
          !isRecord(template.current) ||
          typeof template.current.version !== "number"
        ) {
          return error(404, "RESOURCE_NOT_FOUND", "Connection template unavailable.");
        }
        const { displayName, destinations } = body;
        if (typeof displayName === "string") {
          template.displayName = displayName;
        }
        const sameDestinations =
          (body.mode === "static" || body.mode === "gcp-workload-identity") &&
          template.current.mode === body.mode &&
          JSON.stringify(destinations) === JSON.stringify(template.current.destinations);
        if (body.mode && !sameDestinations) {
          template.current = {
            ...savedSettings(body),
            templateId: template.id,
            version: template.current.version + 1,
            createdAt,
          };
        }
        if (mode === "unconfirmed-save" && isRecord(template.current)) {
          const current = { ...template.current };
          delete current.version;
          return response({ ...template, current });
        }
        return response(template);
      }
      if (path === "/connection-templates" && method === "POST") {
        const { displayName, namespaceId, oauthMetadata } = body;
        if (body.mode === "oauth" && !isRecord(oauthMetadata)) {
          return error(400, "INVALID_ARGUMENT", "Missing oauthMetadata.");
        }
        const id = nextId("ctp");
        const current = {
          ...savedSettings(body),
          templateId: id,
          version: 1,
          createdAt,
        };
        const template = { id, displayName, namespaceId, current, createdAt };
        templates.push(template);
        // The two Plugin previews save a matching example and refresh the picker.
        if (mode === "microsoft-graph") {
          accountPlugins.set(id, "occ-plugin:microsoft-graph@1.0.1");
        }
        return response(template, 201);
      }
    }
    return undefined;
  };
}
