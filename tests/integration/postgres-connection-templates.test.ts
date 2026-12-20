import { bindGitHubApp } from "../../apps/controller/src/composition/token-service.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";
import { createServer } from "node:https";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { loadedProxyInstallation } from "../helpers/loaded-proxy-installation.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import {
  DependencyUnavailableError,
  PostgresCommitOutcomeUnknownError,
  type PostgresPlatformState,
  RepositoryCredentialAuthorityError,
  ResourceConflictError,
} from "../../packages/occ/src/index.ts";
import { discoverMcpAuthorization } from "../../apps/controller/src/connections/mcp-discovery.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { waitFor, waitUntil, within } from "../helpers/wait-for.ts";
import {
  waitForLockWaiter,
  withNamespaceChildInsert,
  withNamespaceLockHeld,
} from "../helpers/postgres-locks.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createPostgresControllerAuth } from "../helpers/password-hasher.ts";
import { signedInHeaders } from "../helpers/production-sign-in.mjs";
import {
  createBackendController,
  createBackendFixture,
} from "../helpers/postgres-backend-runtime.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { sharedRsaPrivateKeyPem } from "../fixtures/repository-credentials/shared-keys.ts";
import {
  fixtureOAuthIssuer,
  loopbackOAuthIssuer,
  oauthIssuerWithTransport,
} from "../helpers/oauth-issuer.ts";

const issuer = "https://accounts.example.test";
const tokenUrl = issuer + "/token";
const options = {
  label: "connection-templates",
  authSecret: "connection-templates-test-session-secret",
  appOptions: { publicOrigin: "https://console.oce.localhost" },
};
const clientStoreIdentity = randomUUID();
const clientInput = (namespaceId?: string) => ({
  kind: "oauth2" as const,
  ...(namespaceId && { namespaceId }),
  issuer,
  displayName: "Example OAuth application",
  clientId: randomUUID(),
  allowedTokenUrls: [tokenUrl],
  tokenEndpointAuthMethod: "client_secret_basic" as const,
  clientSecret: randomUUID(),
});
async function installClientOwner(
  controller: Awaited<ReturnType<typeof createPostgresAgentApp>>["controller"],
  state: Awaited<ReturnType<typeof createPostgresAgentApp>>["state"],
  worker = false,
) {
  const { core, driver } = useInstallationSecretDriver(controller);
  const ownerId = "template-client-token-service";
  const storeIdentity = clientStoreIdentity;
  if (worker) {
    // A separately composed Worker discovers the same selected private-store identity at startup.
    await driver.create(
      {
        installationId: controller.installation.id,
        id: `token-service-store-identity:${driver.id}`,
      },
      storeIdentity,
    );
  }
  const instanceId = await controller.activateTokenServiceInstance(ownerId, storeIdentity);
  const owner = new OCCTokenServiceDriver(
    ownerId,
    controller.installation.id,
    driver,
    instanceId,
    state,
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", owner.id);
  return { core, driver, owner, instanceId, storeIdentity };
}
const manual = {
  displayName: "Engineering mail",
  mode: "oauth",
  oauthMetadata: {
    grantType: "authorization_code",
    setup: "manual",
    issuer,
    authorizationUrl: issuer + "/authorize",
    tokenUrl,
    revocationUrl: issuer + "/revoke",
    scopes: ["mail.read"],
  },
  destinations: [{ host: "mail.example.test", path: "/v1/**" }],
};

async function createManualDraft(
  inject: Awaited<ReturnType<typeof createPostgresAgentApp>>["inject"],
  namespaceId?: string,
): Promise<string> {
  const draft = await inject("POST", "/connection-templates", {
    ...manual,
    namespaceId,
  });
  assert.equal(draft.statusCode, 201, draft.body);
  assert.equal("oauthClientId" in draft.json().data.current, false);
  return draft.json().data.id;
}

test(
  "JWT Bearer Templates persist claim settings without enabling browser consent",
  requiresPostgres,
  async (t) => {
    const { controller, state, inject } = await createPostgresAgentApp(t, options);
    const { core } = await installClientOwner(controller, state);
    const provider = await loopbackOAuthIssuer(t);
    const oauthMetadata = {
      setup: "manual",
      grantType: "jwt_bearer",
      audience: "urn:example:reports",
      tokenUrl: provider.tokenUrl,
      subjectMode: "client",
      scopePlacement: "form",
      scopes: ["reports.read"],
    };
    const settings = {
      mode: "oauth",
      oauthMetadata,
      destinations: [
        { host: "reports.example.test", port: 443, path: "/reports", methods: ["POST"] },
      ],
    };
    const input = { displayName: "Reporting service", ...settings };
    for (const extra of [
      { grantType: undefined },
      { authorizationUrl: "https://issuer.example.test/login" },
      { scopePlacement: "header" },
      { claims: { sub: "admin" } },
    ]) {
      const denied = await inject("POST", "/connection-templates", {
        ...input,
        oauthMetadata: { ...oauthMetadata, ...extra },
      });
      assert.equal(denied.statusCode, 400, denied.body);
    }
    const created = await inject("POST", "/connection-templates", input);
    assert.equal(created.statusCode, 201, created.body);
    const { id } = created.json().data;
    const path = "/connection-templates/" + id;
    // Editing cannot invalidate existing browser consents by changing the grant type.
    const browser = await createManualDraft(inject);
    const conversion = await inject("PATCH", "/connection-templates/" + browser, {
      ...settings,
      expectedVersion: 1,
    });
    assert.equal(conversion.statusCode, 409, conversion.body);
    const saved = (await inject("GET", path)).json().data.current;
    assert.deepEqual(saved, {
      ...settings,
      templateId: id,
      createdAt: saved.createdAt,
      version: 1,
    });
    const identity = {
      kind: "oauth2-signing",
      displayName: "Reporting service account",
      issuer: "reports@example.test",
      keyId: "reports-key",
      connectionTemplateId: id,
      connectionTemplateVersion: 1,
    };
    const privateKey = sharedRsaPrivateKeyPem("reports").toString();
    const subject = "reporter";
    const registration = { ...identity, subject, privateKey };
    const namespace = await inject("POST", "/namespaces", { name: "JWT " + randomUUID() });
    const namespaceId = namespace.json().data.id;
    const nonRsa = generateKeyPairSync("ed25519").privateKey.export({
      format: "pem",
      type: "pkcs8",
    });
    for (const privateKey of ["bad-pem", nonRsa]) {
      const denied = await inject("POST", "/credential-clients", {
        ...registration,
        namespaceId,
        privateKey,
      });
      assert.equal(denied.statusCode, 400, denied.body);
      assert.equal(denied.json().error.details[0].path, "/privateKey");
    }
    // Count hidden reservations too: they can prevent Namespace deletion.
    assert.equal(await state.read((view) => view.credentialClients.countNamespace(namespaceId)), 0);
    for (const invalid of [
      { ...identity, privateKey },
      { ...registration, allowedTokenUrls: [provider.tokenUrl] },
    ]) {
      assert.equal((await inject("POST", "/credential-clients", invalid)).statusCode, 400);
    }
    assert.equal(core.secrets.size, 0);
    const registered = await inject("POST", "/credential-clients", registration);
    assert.equal(registered.statusCode, 201, registered.body);
    const client = registered.json().data;
    assert.deepEqual(client, { ...identity, subject, id: client.id, createdAt: client.createdAt });
    assert.equal(core.secrets.size, 1);
    // Moving scopes into the signature is a change to the approved grant, not a rename.
    const changed = {
      ...settings,
      oauthMetadata: {
        ...oauthMetadata,
        tokenUrl: provider.tokenUrl + "/v2",
        scopePlacement: "jwt",
        subjectMode: "omit",
      },
    };
    const edited = await inject("PATCH", path, { ...changed, expectedVersion: 1 });
    assert.equal(edited.statusCode, 200, edited.body);
    const next = edited.json().data.current;
    assert.deepEqual(next, { ...changed, templateId: id, createdAt: next.createdAt, version: 2 });
    assert.equal((await inject("POST", "/credential-clients", registration)).statusCode, 409);
    assert.equal(
      (
        await inject("POST", "/credential-clients", {
          ...registration,
          connectionTemplateVersion: 2,
        })
      ).statusCode,
      400,
    );
    // Rotation must verify the replacement against the original URL and claims, not the new Template.
    provider.setTokenHandler(() =>
      Response.json({ access_token: randomUUID(), token_type: "Bearer", expires_in: 600 }),
    );
    const clientPath = "/credential-clients/" + client.id;
    const rotated = await inject("POST", clientPath + "/rotate", {
      kind: identity.kind,
      privateKey: sharedRsaPrivateKeyPem("replacement").toString(),
    });
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.deepEqual(rotated.json().data, client);
    assert.equal(provider.requests.length, 1);
    assert.equal(provider.requests[0]?.url, provider.tokenUrl);
    assert.equal(provider.requests[0]?.parameters.get("scope"), "reports.read");
    const listed = (await inject("GET", "/credential-clients")).json().data;
    assert.deepEqual(
      listed.find((item: { id: string }) => item.id === client.id),
      client,
    );
    const choices = await inject("GET", `/namespaces/${namespaceId}/connection-templates`);
    assert.equal(choices.statusCode, 200, choices.body);
    // Admins can enroll this Template without starting a browser flow.
    assert.ok(choices.json().data.some((item: { id: string }) => item.id === id));
    const clients = await inject(
      "GET",
      `/namespaces/${namespaceId}/connections/oauth-clients?connectionTemplateId=${id}`,
    );
    assert.equal(clients.statusCode, 409, clients.body);

    // Cleanup must find the pinned signing key even after the Template has been retired.
    assert.equal((await inject("DELETE", clientPath)).statusCode, 204);
    assert.equal((await inject("DELETE", path)).statusCode, 204);
    await controller.cleanupCredentialClients();
    assert.equal(core.secrets.size, 0);
  },
);

test(
  "static Connection Templates preserve configured request destinations across scoped CRUD and immutable versions",
  requiresPostgres,
  async (t) => {
    const { app, controller, inject, pool, state } = await createPostgresAgentApp(t, options);
    const namespaces: string[] = [];
    for (const name of ["Template owner", "Template peer"]) {
      const created = await inject("POST", "/namespaces", { name: `${name} ${randomUUID()}` });
      assert.equal(created.statusCode, 201, created.body);
      namespaces.push(created.json().data.id);
    }
    const [namespaceId, peerId] = namespaces;
    assert.ok(namespaceId && peerId);
    const stored = [
      { method: "POST", host: "10.42.0.8", port: 8443, path: "/inference" },
      { method: "GET", host: "api.example.test", port: 443, path: "/v1/**" },
      { method: "POST", host: "api.example.test", port: 443, path: "/v1/**" },
    ];
    const destinations = [
      { methods: ["POST"], host: "10.42.0.8", port: 8443, path: "/inference" },
      { methods: ["GET", "POST"], host: "api.example.test", port: 443, path: "/v1/**" },
    ];
    const settings = { mode: "static", destinations };
    const invalid = await inject("POST", "/connection-templates", {
      displayName: "Static with OAuth settings",
      ...settings,
      oauthMetadata: { useSharedCallback: false },
    });
    assert.equal(invalid.statusCode, 400, invalid.body);
    // Reordering methods, repeating destinations and changing host case preserve the same policy.
    const installed = await inject("POST", "/connection-templates", {
      displayName: "Shared API key",
      ...settings,
      destinations: [
        { ...destinations[1], host: "API.example.test", methods: ["POST", "GET"] },
        destinations[0],
        destinations[1],
      ],
    });
    assert.equal(installed.statusCode, 201, installed.body);
    const shared = installed.json().data;
    assert.equal(shared.current.mode, "static");
    assert.equal(shared.current.version, 1);
    assert.deepEqual(shared.current.destinations, destinations);
    const scoped = await inject("POST", "/connection-templates", {
      displayName: "Namespace API key",
      namespaceId,
      ...settings,
    });
    assert.equal(scoped.statusCode, 201, scoped.body);
    const scopedId: string = scoped.json().data.id;
    const catalog = await inject("GET", "/connection-templates");
    assert.equal(catalog.statusCode, 200, catalog.body);
    assert.ok(catalog.json().data.some((entry: { id: string }) => entry.id === scopedId));
    const sharedOAuthId = await createManualDraft(inject);
    const oauthId = await createManualDraft(inject, namespaceId);
    const usable = async (id: string) => {
      const result = await inject("GET", `/namespaces/${id}/connection-templates`);
      assert.equal(result.statusCode, 200, result.body);
      return result.json().data.map((entry: { id: string }) => entry.id);
    };
    // The catalog is editable without a TokenService, but it cannot enroll a Source.
    assert.deepEqual(await usable(namespaceId), []);
    await installClientOwner(controller, state);
    const registered = await inject("POST", "/credential-clients", clientInput(namespaceId));
    assert.equal(registered.statusCode, 201, registered.body);
    // OAuth Templates are available independently of whether a Client has been registered.
    const ownerTemplates = await usable(namespaceId);
    const peerTemplates = await usable(peerId);
    assert.ok(ownerTemplates.includes(shared.id));
    assert.ok(ownerTemplates.includes(scopedId));
    assert.ok(ownerTemplates.includes(oauthId));
    assert.ok(ownerTemplates.includes(sharedOAuthId));
    assert.ok(peerTemplates.includes(sharedOAuthId));
    assert.ok(peerTemplates.includes(shared.id));
    assert.ok(!peerTemplates.includes(scopedId));
    assert.ok(!peerTemplates.includes(oauthId));
    const missingNamespaceId = `ns_${randomUUID()}`;
    const missingPath = `/namespaces/${missingNamespaceId}/connection-templates`;
    // An Installation-wide grant still requires the requested Namespace to exist.
    const missingTemplates = await inject("GET", missingPath);
    assert.equal(missingTemplates.statusCode, 404, missingTemplates.body);
    assert.equal(missingTemplates.json().error.code, "NOT_FOUND");

    const member = { email: `reader-${randomUUID()}@example.test`, password: randomUUID() };
    const auth = await createPostgresControllerAuth({
      mode: "development",
      installationId: controller.installation.id,
      baseURL: "https://console.oce.localhost",
      agentDomain: "agents.oce.localhost",
      secret: options.authSecret,
      pool,
    });
    const reader = await auth.createAccount({ ...member, name: "Template reader" });
    await state.appendNativeIAMPrincipal(auth.principalSeed(reader, { grant: "none" }));
    const session = await signedInHeaders(app, "https://console.oce.localhost", member);
    const denied = await app.inject({
      method: "POST",
      url: "/connection-templates",
      headers: session,
      payload: { displayName: "Unauthorized API key", ...settings },
    });
    assert.equal(denied.statusCode, 403, denied.body);
    for (const id of [namespaceId, missingNamespaceId]) {
      const deniedUse = await app.inject({
        method: "GET",
        url: `/namespaces/${id}/connection-templates`,
        headers: session,
      });
      assert.equal(deniedUse.statusCode, 403, deniedUse.body);
    }

    const path = `/connection-templates/${shared.id}`;
    const missingMethods = await inject("PATCH", path, {
      ...settings,
      destinations: [{ host: "api.example.test", port: 443, path: "/v1/**" }],
    });
    assert.equal(missingMethods.statusCode, 400, missingMethods.body);
    const read = await inject("GET", path);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json().data.current.destinations, destinations);
    // Configured paths must work with the exact/subtree matcher that checks credential policy.
    const invalidPaths = ["/v1/*", "/v1/../models", "/v1/%EF%BC%8F"];
    for (const invalidPath of invalidPaths) {
      const refused = await inject("PATCH", path, {
        ...settings,
        destinations: [{ ...destinations[1], path: invalidPath }],
      });
      assert.equal(refused.statusCode, 400, refused.body);
    }
    const renamed = await inject("PATCH", path, { displayName: "Renamed API key" });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.equal(renamed.json().data.current.version, 1);
    const reordered = await inject("PATCH", path, {
      ...settings,
      destinations: [{ ...destinations[1], methods: ["POST", "GET"] }, destinations[0]],
    });
    assert.equal(reordered.statusCode, 200, reordered.body);
    assert.equal(reordered.json().data.current.version, 1);
    const next = [{ ...destinations[1], methods: ["POST"], path: "/v2/%C3%A9" }];
    const changed = await inject("PATCH", path, { ...settings, destinations: next });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(changed.json().data.current.version, 2);
    assert.deepEqual(changed.json().data.current.destinations, next);
    const saved = await inject("GET", path);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().data.current.mode, "static");
    assert.deepEqual(saved.json().data.current.destinations, next);
    // An older saved version remains unchanged after the current configuration advances.
    const history = await pool.query(
      "SELECT version, destinations FROM occ.static_key_template_versions WHERE template_id=$1 ORDER BY version",
      [shared.id],
    );
    assert.deepEqual(history.rows, [
      { version: 1, destinations: stored },
      { version: 2, destinations: [{ ...stored[2], path: "/v2/%C3%A9" }] },
    ]);
    // The database rejects invalid policy even when a caller bypasses public route validation.
    for (const invalid of [
      [stored[2], stored[2]],
      ...invalidPaths.map((invalidPath) => [{ ...stored[2], path: invalidPath }]),
    ]) {
      await assert.rejects(
        pool.query(
          "INSERT INTO occ.static_key_template_versions(template_id,version,destinations,created_at) VALUES($1,3,$2,now())",
          [shared.id, JSON.stringify(invalid)],
        ),
        { code: "23514", constraint: "static_key_template_versions_destinations_valid" },
      );
    }
    const staticClients = await inject(
      "GET",
      `/namespaces/${namespaceId}/connections/oauth-clients?connectionTemplateId=${shared.id}`,
    );
    assert.equal(staticClients.statusCode, 409, staticClients.body);
    const wrongFamily = await inject("PATCH", path, manual);
    assert.equal(wrongFamily.statusCode, 409, wrongFamily.body);
    // Reject an immutable authentication change before attempting outbound MCP discovery.
    const discoveredFamily = await inject("PATCH", path, {
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        serverUrl: "https://127.0.0.1/metadata",
        issuer: "https://issuer.example.test",
        scopes: [],
      },
    });
    assert.equal(discoveredFamily.statusCode, 409, discoveredFamily.body);
    const removed = await inject("DELETE", path);
    assert.equal(removed.statusCode, 204, removed.body);
    assert.equal((await inject("GET", path)).statusCode, 404);
    assert.equal(
      (
        await pool.query("SELECT 1 FROM occ.static_key_template_versions WHERE template_id=$1", [
          shared.id,
        ])
      ).rowCount,
      0,
    );
    assert.equal(
      (await inject("DELETE", `/credential-clients/${registered.json().data.id}`)).statusCode,
      204,
    );
    await pool.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [
      registered.json().data.id,
    ]);
    await controller.cleanupCredentialClients();
  },
);

test(
  "Agent creators see shared model providers only while the static or OAuth Template approves the route",
  requiresPostgres,
  async (t) => {
    const { app, controller, inject, pool, principal, state } = await createPostgresAgentApp(
      t,
      options,
    );
    const created = await inject("POST", "/namespaces", { name: `Inference ${randomUUID()}` });
    assert.equal(created.statusCode, 201, created.body);
    const namespaceId: string = created.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");

    const settings = {
      displayName: "Team inference",
      mode: "static",
      destinations: [
        { methods: ["POST"], host: "models.example.test", port: 443, path: "/api/v1/responses" },
      ],
    };
    const shared = await inject("POST", "/connection-templates", settings);
    assert.equal(shared.statusCode, 201, shared.body);
    const scoped = await inject("POST", "/connection-templates", { ...settings, namespaceId });
    assert.equal(scoped.statusCode, 201, scoped.body);
    const sharedId = shared.json().data.id;
    const provider = {
      displayName: "Team provider",
      baseUrl: "https://models.example.test/api/v1",
      protocol: "openai-responses",
      models: [
        { id: "chat", name: "Chat" },
        { id: "code", maxTokens: 1024 },
      ],
      defaultModelId: "chat",
      connectionTemplateIds: [sharedId],
    };
    // A matching Namespace template cannot authorize an Installation-wide provider.
    for (const change of [
      { connectionTemplateIds: [sharedId, scoped.json().data.id] },
      { baseUrl: "https://models.example.test/api" },
      { protocol: "openai-completions" },
    ]) {
      const denied = await inject("POST", "/model-providers", { ...provider, ...change });
      assert.equal(denied.statusCode, 409, denied.body);
    }
    for (const change of [
      { connectionTemplateIds: [] },
      { connectionTemplateIds: [sharedId, sharedId] },
      { models: [{ id: "chat" }, { id: "chat" }] },
      { defaultModelId: "unknown" },
      { discovery: "specific", defaultModelId: "unknown" },
      { discovery: "specific", models: [], defaultModelId: undefined },
      { models: [], defaultModelId: undefined },
    ]) {
      const invalid = await inject("POST", "/model-providers", { ...provider, ...change });
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    // "all" can suggest a default without publishing any model overrides.
    const discovering = { ...provider, discovery: "all", models: [] };
    const saved = await inject("POST", "/model-providers", {
      ...discovering,
      baseUrl: provider.baseUrl + "/",
    });
    assert.equal(saved.statusCode, 201, saved.body);
    const { id, settingsFingerprint } = saved.json().data;
    const path = `/model-providers/${id}`;
    assert.deepEqual((await inject("GET", path)).json().data, {
      ...discovering,
      id,
      settingsFingerprint,
    });
    const templatePath = `/connection-templates/${sharedId}`;
    assert.equal((await inject("DELETE", templatePath)).statusCode, 409);
    // A direct insert cannot bypass the Installation boundary.
    await assert.rejects(
      pool.query(
        "INSERT INTO occ.model_provider_templates (model_provider_id, connection_template_id) VALUES ($1, $2)",
        [id, scoped.json().data.id],
      ),
      { code: "23503" },
    );

    // Replacement can clear the default. An older editor must reload instead of overwriting it.
    const { defaultModelId: _default, ...withoutDefault } = provider;
    const update = {
      ...withoutDefault,
      discovery: "specific",
      expectedSettingsFingerprint: settingsFingerprint,
    };
    const replaced = await inject("PUT", path, update);
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.equal("defaultModelId" in replaced.json().data, false);
    assert.equal(replaced.json().data.discovery, "specific");
    assert.equal((await inject("PUT", path, update)).statusCode, 409);
    const changes = await pool.query(
      "SELECT action FROM occ.audit_events WHERE details->>'modelProviderId'=$1 AND outcome='success' ORDER BY action",
      [id],
    );
    assert.deepEqual(changes.rows, [
      { action: "openclaw.model_providers.create" },
      { action: "openclaw.model_providers.update" },
    ]);

    // A creator can discover providers from the Namespace without gaining catalog administration.
    const account = { email: `creator-${randomUUID()}@example.test`, password: randomUUID() };
    const auth = await createPostgresControllerAuth({
      mode: "development",
      installationId: controller.installation.id,
      baseURL: options.appOptions.publicOrigin,
      agentDomain: "agents.oce.localhost",
      secret: options.authSecret,
      pool,
    });
    const creator = await auth.createAccount({ ...account, name: "Agent creator" });
    const seed = auth.principalSeed(creator, { grant: "none" });
    await state.appendNativeIAMPrincipal(seed);
    const headers = await signedInHeaders(app, options.appOptions.publicOrigin, account);
    const list = () =>
      app.inject({ method: "GET", url: `/namespaces/${namespaceId}/model-providers`, headers });
    assert.equal((await list()).statusCode, 403);
    // Collection permissions come from Installation policy. Namespace Roles bind exact resources.
    const roleId = `role-${randomUUID()}`;
    await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
      roleId,
      "Create Agents",
      JSON.stringify([{ action: "create", resourceKind: "agent" }]),
    ]);
    await pool.query(
      "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
      [`binding-${randomUUID()}`, namespaceId, seed.principal.id, roleId],
    );
    const eligible = await list();
    assert.equal(eligible.statusCode, 200, eligible.body);
    const byId = (entry: { id: string }) => entry.id === id;
    assert.deepEqual(eligible.json().data.find(byId), replaced.json().data);
    assert.equal(
      (await app.inject({ method: "PUT", url: path, headers, payload: update })).statusCode,
      403,
    );

    const revoked = await inject("PATCH", templatePath, {
      ...settings,
      destinations: [{ ...settings.destinations[0], path: "/api/v1/chat/completions" }],
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal((await list()).json().data.some(byId), false);
    assert.deepEqual(
      (await inject("GET", "/model-providers")).json().data.find(byId),
      replaced.json().data,
    );

    // Add OAuth alongside the key. Neither Template can borrow the other's approval.
    assert.equal((await inject("PATCH", templatePath, settings)).statusCode, 200);
    const destination = { host: "models.example.test", path: "/api/**" };
    const oauth = await inject("POST", "/connection-templates", {
      ...manual,
      destinations: [destination],
    });
    assert.equal(oauth.statusCode, 201, oauth.body);
    const connectionTemplateId = oauth.json().data.id;
    const changeAuth = {
      ...provider,
      connectionTemplateIds: [connectionTemplateId, sharedId],
      expectedSettingsFingerprint: replaced.json().data.settingsFingerprint,
    };
    const editMethods = async (methods: string[]) => {
      const edited = await inject("PATCH", `/connection-templates/${connectionTemplateId}`, {
        ...manual,
        destinations: [{ ...destination, methods }],
      });
      assert.equal(edited.statusCode, 200, edited.body);
    };
    assert.equal((await inject("PUT", path, changeAuth)).statusCode, 409);
    await editMethods(["POST", "GET"]);
    const switched = await inject("PUT", path, changeAuth);
    assert.equal(switched.statusCode, 200, switched.body);
    const visibleTemplates = async () =>
      (await list()).json().data.find(byId).connectionTemplateIds;
    assert.deepEqual(new Set(await visibleTemplates()), new Set(changeAuth.connectionTemplateIds));

    await editMethods(["GET"]);
    assert.deepEqual(await visibleTemplates(), [sharedId]);
    assert.deepEqual((await inject("GET", path)).json().data, switched.json().data);
    assert.equal(
      (await inject("DELETE", `/connection-templates/${connectionTemplateId}`)).statusCode,
      409,
    );
  },
);

test(
  "an administrator creates a manual OAuth template and preserves saved destination versions",
  requiresPostgres,
  async (t) => {
    const { inject, controller, principal, state, pool } = await createPostgresAgentApp(t, options);
    const settings = {
      ...manual,
      oauthMetadata: {
        ...manual.oauthMetadata,
        authorizationParameters: { access_type: "offline", prompt: "consent" },
      },
    };
    const defaults = [{ host: "mail.example.test", port: 443, path: "/v1/**" }];
    const ns = await inject("POST", "/namespaces", { name: "Mail API test " + randomUUID() });
    assert.equal(ns.statusCode, 201, ns.body);
    const namespaceId = ns.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    await installClientOwner(controller, state);
    const matching = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      issuer,
      clientId: randomUUID(),
      displayName: "Mail client",
      allowedTokenUrls: [tokenUrl],
      tokenEndpointAuthMethod: "none",
    });
    assert.equal(matching.statusCode, 201, matching.body);
    const connections = "/namespaces/" + namespaceId + "/connections";
    const created = await inject("POST", "/connection-templates", {
      ...settings,
      destinations: defaults,
      namespaceId,
    });
    assert.equal(created.statusCode, 201, created.body);
    const template = created.json().data;
    const url = "/connection-templates/" + template.id;
    assert.equal(template.current.oauthMetadata.configured, true);
    assert.ok(template.current.oauthMetadata.redirectUri);
    assert.deepEqual(template.current.oauthMetadata.authorizationParameters, {
      access_type: "offline",
      prompt: "consent",
    });

    // A second controller reads the same saved version without a public callback origin.
    const withoutOrigin = await createPostgresAgentApp(t, { ...options, appOptions: {} });
    const saved = await withoutOrigin.inject("GET", url);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().data.current.oauthMetadata.configured, true);
    assert.equal(saved.json().data.current.oauthMetadata.redirectUri, undefined);
    const unavailable = await withoutOrigin.inject("POST", connections, {
      connectionTemplateId: template.id,
      oauthClientId: matching.json().data.id,
    });
    assert.equal(unavailable.statusCode, 503, unavailable.body);
    assert.match(unavailable.json().error.message, /public OAuth callback origin/);
    assert.equal(
      (await inject("DELETE", "/credential-clients/" + matching.json().data.id)).statusCode,
      204,
    );

    // The admin can keep two paths on a shared host and approve a separate host/port pair.
    const expected = [
      { host: "api.example.test", port: 443, path: "/**" },
      { host: "api.example.test", port: 443, path: "/v2" },
      { host: "files.example.test", port: 8443, path: "/v2/**" },
    ];
    const edited = await inject("PATCH", url, {
      ...settings,
      destinations: [expected[2], { host: "API.example.test" }, expected[1], expected[0]],
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().data.current.version, 2);
    assert.deepEqual(edited.json().data.current.destinations, expected);
    const reordered = await inject("PATCH", url, {
      ...settings,
      destinations: [...expected].reverse(),
    });
    assert.equal(reordered.statusCode, 200, reordered.body);
    assert.equal(reordered.json().data.current.version, 2);
    const pinned = await state.read((tx) =>
      tx.connectionTemplates.findOAuthConnectionTemplateVersion(template.id, 1),
    );
    assert.deepEqual(pinned?.destinations, defaults);
    for (const bad of [
      [],
      [{ host: "*.example.test" }],
      [{ host: "api.example.test", path: "/v1?token" }],
    ]) {
      assert.equal(
        (await inject("PATCH", url, { ...settings, destinations: bad })).statusCode,
        400,
      );
    }
    // A caller bypassing normal HTTP writes still cannot insert duplicate routes in a version.
    await assert.rejects(
      pool.query(
        `INSERT INTO occ.oauth_connection_template_versions
        (template_id, version, issuer, mode, authorization_url, token_url, scopes, authorization_parameters, destinations, created_at)
       SELECT template_id, 3, issuer, mode, authorization_url, token_url, scopes, authorization_parameters, $2, now()
       FROM occ.oauth_connection_template_versions WHERE template_id=$1 AND version=2`,
        [template.id, JSON.stringify([expected[0], expected[0]])],
      ),
      { code: "23514", constraint: "oauth_connection_template_versions_destinations_valid" },
    );
  },
);

test(
  "manual callbacks identify the exact issuer and endpoints across immutable versions",
  requiresPostgres,
  async (t) => {
    const { inject, pool } = await createPostgresAgentApp(t, options);
    const team = {
      ...manual.oauthMetadata,
      issuer: "https://login.example.org",
      authorizationUrl: "https://login.example.org/authorize",
      tokenUrl: "https://tokens.example.org/team-a/token",
    };
    const created = await inject("POST", "/connection-templates", {
      ...manual,
      oauthMetadata: team,
    });
    assert.equal(created.statusCode, 201, created.body);
    const { id, current } = created.json().data;
    const prefix = options.appOptions.publicOrigin + "/oauth/callback/";
    assert.equal(current.oauthMetadata.redirectUri, prefix + "Xhul5EOFX0P5wrIuAh8-IA");
    assert.equal(current.oauthMetadata.configured, true);
    assert.equal(current.oauthMetadata.useSharedCallback, false);
    const update = async (changes: Partial<typeof team>) => {
      const result = await inject("PATCH", "/connection-templates/" + id, {
        ...manual,
        oauthMetadata: { ...team, ...changes },
      });
      assert.equal(result.statusCode, 200, result.body);
      return result.json().data.current.oauthMetadata.redirectUri;
    };
    assert.equal(await update({ scopes: ["different"] }), current.oauthMetadata.redirectUri);
    assert.notEqual(
      await update({ issuer: team.issuer + "/tenant" }),
      current.oauthMetadata.redirectUri,
    );
    assert.notEqual(
      await update({ authorizationUrl: team.authorizationUrl + "?tenant=B" }),
      current.oauthMetadata.redirectUri,
    );
    assert.equal(
      await update({ tokenUrl: "https://tokens.example.org/team-b/token" }),
      prefix + "9d3NAqq5rXwEuASGauSxYA",
    );

    // Force an otherwise impractical digest collision at the persistence boundary.
    await assert.rejects(
      pool.query(
        `INSERT INTO occ.oauth_connection_template_versions
       (template_id,version,issuer,mode,authorization_url,token_url,scopes,authorization_parameters,destinations,created_at,callback_path)
       SELECT template_id,6,issuer,mode,authorization_url,token_url||'/other',scopes,authorization_parameters,destinations,now(),callback_path
       FROM occ.oauth_connection_template_versions WHERE template_id=$1 AND version=1`,
        [id],
      ),
      { code: "23505", constraint: "oauth_template_callback_collision" },
    );
    assert.equal(await update({}), current.oauthMetadata.redirectUri);
  },
);

// Simulate a Driver that reserves a Source before finishing external enrollment.
// Retirement can claim the reservation in a separate transaction during that gap.
function reserveOAuthAccount(
  state: PostgresPlatformState,
  instanceId: string,
  id: string,
  retire: boolean,
): OCCTokenServiceDriver["createSource"] {
  return async (input) => {
    assert.ok(input.type === "oauth2-refresh-token" && input.connectionTemplateId);
    const { namespaceId, name, type, connectionTemplateId, grant } = input;
    const pending = await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id,
        namespaceId,
        name,
        type,
        connectionTemplateId,
        credentialClientId: input.credentialClientId,
        tokenServiceInstanceId: instanceId,
        state: "registering",
        createdAt: new Date().toISOString(),
        consent: {
          ...input.consent,
          requestedScopes: grant.requestedScopes,
          grantedScopes: grant.grantedScopes,
        },
      }),
    );
    assert.ok(pending.tokenServiceInstanceId);
    if (retire) {
      await state.transact(({ credentialSources }) =>
        credentialSources.markCredentialSourceDeleting(namespaceId, id),
      );
    }
    return pending;
  };
}

test(
  "OAuth consent publishes a reserved Source with owner access and audit unless retirement has started",
  requiresPostgres,
  async (t) => {
    const oauthIssuer = fixtureOAuthIssuer(
      manual.oauthMetadata,
      ["client_secret_basic"],
      async () =>
        Response.json({
          access_token: randomUUID(),
          refresh_token: randomUUID(),
          token_type: "Bearer",
          expires_in: 3600,
        }),
    );
    const { controller, state, principal, inject, pool } = await createPostgresAgentApp(t, {
      ...options,
      requestAudit: true,
      controllerOptions: { oauthIssuer },
    });
    const { owner, instanceId } = await installClientOwner(controller, state);
    const namespace = await inject("POST", "/namespaces", { name: `Consent ${randomUUID()}` });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId: string = namespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const connectionTemplateId = await createManualDraft(inject, namespaceId);
    const client = await inject("POST", "/credential-clients", clientInput(namespaceId));
    assert.equal(client.statusCode, 201, client.body);
    const oauthClientId: string = client.json().data.id;

    for (const retire of [false, true]) {
      const id = `cs_${randomUUID()}`;
      t.mock.method(owner, "createSource", reserveOAuthAccount(state, instanceId, id, retire), {
        times: 1,
      });
      const start = await inject("POST", `/namespaces/${namespaceId}/connections`, {
        connectionTemplateId,
        oauthClientId,
      });
      assert.equal(start.statusCode, 201, start.body);
      const params = new URL(start.json().data.authorizationUrl).searchParams;
      const callback = new URL(params.get("redirect_uri")!);
      callback.search = new URLSearchParams({
        state: params.get("state")!,
        code: randomUUID(),
      }).toString();
      const result = await inject("GET", callback.pathname + callback.search);
      assert.equal(result.statusCode, 303, result.body);
      const redirect = new URL(String(result.headers.location), options.appOptions.publicOrigin);
      assert.equal(redirect.searchParams.get("connection"), retire ? "failed" : "connected");
      assert.equal(redirect.searchParams.get("sourceId"), retire ? null : id);

      const saved = await pool.query(
        `SELECT state,
           EXISTS (SELECT 1 FROM occ.iam_access_bindings
             WHERE resource_id=$1 AND identity_subject_id=$2) AS owned
         FROM occ.credential_sources WHERE id=$1`,
        [id, principal.id],
      );
      assert.deepEqual(saved.rows, [{ state: retire ? "deleting" : "ready", owned: !retire }]);
      const successCount = async () =>
        (
          await pool.query(
            `SELECT id FROM occ.audit_events WHERE resource_id=$1
             AND action='openclaw.namespaces.connections.complete' AND outcome='success'`,
            [id],
          )
        ).rows.length;
      if (!retire) {
        await waitUntil("consent completion record", async () => (await successCount()) > 0);
      }
      await waitUntil(
        "consent observations to settle",
        () => state.auditDelivery.health().queuedEvents === 0,
      );
      assert.equal(await successCount(), retire ? 0 : 1);
      await state.transact(({ credentialSources }) =>
        credentialSources.deleteCredentialSource(namespaceId, id),
      );
    }
    assert.equal((await inject("DELETE", `/credential-clients/${oauthClientId}`)).statusCode, 204);
  },
);

test(
  "an administrator registers independent OAuth clients and Namespace consent discovers compatible choices",
  requiresPostgres,
  async (t) => {
    const { app, controller, inject, pool, state } = await createPostgresAgentApp(t, options);
    const { core, driver, owner } = await installClientOwner(controller, state);
    const namespace = await inject("POST", "/namespaces", { name: `Client scope ${randomUUID()}` });
    const peer = await inject("POST", "/namespaces", { name: `Client peer ${randomUUID()}` });
    assert.equal(namespace.statusCode, 201, namespace.body);
    assert.equal(peer.statusCode, 201, peer.body);
    const namespaceId = namespace.json().data.id;
    // A configured authorization URL cannot override the Template's configured audience or state.
    for (const fields of [
      { authorizationUrl: issuer + "/authorize?resource=unapproved" },
      { issuer: "https://[broken" },
      { authorizationParameters: { state: "custom" } },
      { useSharedCallback: "true" },
    ]) {
      const refused = await inject("POST", "/connection-templates", {
        ...manual,
        oauthMetadata: { ...manual.oauthMetadata, ...fields },
      });
      assert.equal(refused.statusCode, 400, refused.body);
    }
    const templateId = await createManualDraft(inject);
    const input = clientInput();
    const member = { email: `reader-${randomUUID()}@example.test`, password: randomUUID() };
    const auth = await createPostgresControllerAuth({
      mode: "development",
      installationId: controller.installation.id,
      baseURL: "https://console.oce.localhost",
      agentDomain: "agents.oce.localhost",
      secret: options.authSecret,
      pool,
    });
    const reader = await auth.createAccount({ ...member, name: "Client reader" });
    await state.appendNativeIAMPrincipal(auth.principalSeed(reader, { grant: "none" }));
    const denied = await app.inject({
      method: "POST",
      url: "/credential-clients",
      headers: await signedInHeaders(app, "https://console.oce.localhost", member),
      payload: input,
    });
    assert.equal(denied.statusCode, 403, denied.body);
    for (const allowedTokenUrls of [
      undefined,
      [],
      [tokenUrl, tokenUrl],
      [issuer],
      ["http://tokens.test/token"],
      [tokenUrl + "#"],
      [
        syntheticCredentialUrl({
          username: "user",
          password: "pass",
          host: "tokens.test",
          pathname: "/token",
        }),
      ],
      ["https://*.test/token"],
      [issuer + "/other/../token"],
    ]) {
      const result = await inject("POST", "/credential-clients", { ...input, allowedTokenUrls });
      assert.equal(result.statusCode, 400, result.body);
    }
    const register = t.mock.method(owner, "registerClientSecret");
    const invalid = await inject("POST", "/credential-clients", {
      ...input,
      tokenEndpointAuthMethod: "private_key_jwt",
    });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(core.calls.createNamespacedSecret, 0);
    const created = await inject("POST", "/credential-clients", input);
    assert.equal(created.statusCode, 201, created.body);
    const global = created.json().data;
    assert.equal(global.issuer, issuer);
    const edited = await inject("POST", "/credential-clients/" + global.id + "/rotate", {
      kind: "oauth2",
      clientSecret: randomUUID(),
      allowedTokenUrls: [issuer + "/other"],
    });
    assert.equal(edited.statusCode, 400, edited.body);
    await assert.rejects(
      pool.query("UPDATE occ.oauth_clients SET allowed_token_urls=$1 WHERE id=$2", [
        [issuer + "/other"],
        global.id,
      ]),
      { code: "42501" },
    );
    assert.deepEqual(global.allowedTokenUrls, [tokenUrl]);
    assert.partialDeepStrictEqual(register.mock.calls[0]?.arguments[0], {
      id: global.id,
      kind: "oauth2",
      issuer,
      allowedTokenUrls: [tokenUrl],
    });
    assert.equal("tokenUrl" in global, false);
    assert.equal("revocationUrl" in global, false);
    assert.equal(created.body.includes(input.clientSecret), false);
    assert.equal(created.body.includes(driver.id), false);
    assert.equal(
      await controller.withOAuthClientSecret(global, async (value) => value === input.clientSecret),
      true,
    );
    const selected = (await inject("GET", `/connection-templates/${templateId}`)).json().data
      .current;
    assert.equal(selected.version, 1);
    assert.equal(
      "oauthClientId" in selected,
      false,
      "Client registration must not mutate a Template",
    );
    const scoped = await inject("POST", "/credential-clients", clientInput(namespaceId));
    assert.equal(scoped.statusCode, 201, scoped.body);
    const incompatible = await inject("POST", "/credential-clients", {
      ...clientInput(namespaceId),
      issuer: "https://other.example.test",
    });
    assert.equal(incompatible.statusCode, 201, incompatible.body);
    const eligible = async (id: string) => {
      const response = await inject(
        "GET",
        `/namespaces/${id}/connections/oauth-clients?connectionTemplateId=${templateId}`,
      );
      assert.equal(response.statusCode, 200, response.body);
      return response
        .json()
        .data.map((item: { id: string }) => item.id)
        .sort();
    };
    assert.deepEqual(await eligible(namespaceId), [global.id, scoped.json().data.id].sort());
    assert.deepEqual(await eligible(peer.json().data.id), [global.id]);
    const beforePublic = register.mock.calls.length;
    const pub = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      issuer,
      displayName: "Public client",
      clientId: randomUUID(),
      allowedTokenUrls: [tokenUrl],
      tokenEndpointAuthMethod: "none",
    });
    assert.equal(pub.statusCode, 201, pub.body);
    assert.equal(register.mock.calls.length, beforePublic);
    assert.equal(
      await controller.withOAuthClientSecret(pub.json().data, async (value) => value),
      undefined,
    );
    assert.equal(
      (
        await inject("POST", `/credential-clients/${pub.json().data.id}/rotate`, {
          kind: "oauth2",
          clientSecret: randomUUID(),
        })
      ).statusCode,
      409,
    );
    const renamed = await inject("PATCH", `/connection-templates/${templateId}`, {
      displayName: "Mail",
    });
    assert.equal(renamed.json().data.current.version, 1);
    assert.equal(
      (await inject("DELETE", `/credential-clients/${global.id}`)).statusCode,
      204,
      "a Template no longer holds a default Client",
    );
    assert.deepEqual(
      await eligible(namespaceId),
      [pub.json().data.id, scoped.json().data.id].sort(),
    );
    const listing = await inject("GET", "/credential-clients");
    assert.equal(listing.body.includes(input.clientSecret), false);
    assert.equal(listing.body.includes(driver.id), false);
    for (const id of [scoped.json().data.id, incompatible.json().data.id, pub.json().data.id]) {
      assert.equal((await inject("DELETE", `/credential-clients/${id}`)).statusCode, 204);
    }
    await pool.query(
      "UPDATE occ.oauth_clients SET cleanup_after=now() WHERE cleanup_after IS NOT NULL",
    );
    await controller.cleanupCredentialClients();
    assert.equal(core.secrets.size, 0);
  },
);

function reservedClient(namespaceId: string, tokenServiceInstanceId: string) {
  return {
    id: `ccr_${randomUUID()}`,
    kind: "oauth2" as const,
    namespaceId,
    displayName: "External Client reference",
    allowedTokenUrls: [tokenUrl],
    issuer,
    clientId: randomUUID(),
    tokenEndpointAuthMethod: "client_secret_basic" as const,
    createdAt: new Date().toISOString(),
    tokenServiceInstanceId,
    registrationRef: { storeId: randomUUID() },
  };
}

test(
  "PostgreSQL publishes a private Client receipt atomically and retains it through retirement",
  requiresPostgres,
  async (t) => {
    const { controller, inject, pool, state, principal } = await createPostgresAgentApp(t, options);
    const { instanceId } = await installClientOwner(controller, state);
    const namespace = await inject("POST", "/namespaces", {
      name: `Client receipt ${randomUUID()}`,
    });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId: string = namespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const templateId = await createManualDraft(inject);
    const client = reservedClient(namespaceId, instanceId);
    const backendRef = { objectId: randomUUID() };

    // Exercise the external custody storage boundary without creating a remote secret.
    await state.transact((unit) =>
      unit.credentialClients.create(client, new Date(Date.now() + 300_000).toISOString()),
    );
    await state.transact((unit) => unit.credentialClients.publish(client.id, backendRef));
    // A lost response can run this failure handler after publication committed.
    await state.transact((unit) => unit.credentialClients.failRegistration(client.id, "unknown"));
    assert.deepEqual(
      (await state.read((view) => view.credentialClients.find(client.id)))?.backendRef,
      backendRef,
    );
    for (const path of [
      "/credential-clients",
      `/namespaces/${namespaceId}/connections/oauth-clients?connectionTemplateId=${templateId}`,
    ]) {
      const response = await inject("GET", path);
      assert.equal(response.statusCode, 200, response.body);
      const listed = response.json().data.find((row: { id: string }) => row.id === client.id);
      assert.ok(listed);
      assert.equal("registrationRef" in listed, false);
      assert.equal("backendRef" in listed, false);
      assert.equal("tokenServiceInstanceId" in listed, false);
    }
    await assert.rejects(
      pool.query("UPDATE occ.oauth_clients SET backend_ref=$2 WHERE id=$1", [
        client.id,
        { objectId: randomUUID() },
      ]),
      { code: "55000" },
    );
    assert.equal((await inject("DELETE", `/credential-clients/${client.id}`)).statusCode, 204);
    // A hidden, previously published Client must never qualify for orphan takeover.
    assert.equal((await inject("DELETE", `/namespaces/${namespaceId}`)).statusCode, 409);
    await state.transact(async (unit) => {
      const retired = await unit.credentialClients.lockForCleanup(client.id);
      assert.equal(retired?.published, true);
      assert.deepEqual(retired?.client.backendRef, backendRef);
      assert.equal(await unit.credentialClients.delete(client.id), true);
    });
  },
);

test(
  "Namespace teardown can claim a failed registration but cannot bypass ownership confirmation",
  requiresPostgres,
  async (t) => {
    const { controller, inject, pool, state, principal } = await createPostgresAgentApp(t, options);
    const { instanceId } = await installClientOwner(controller, state);
    const namespace = await inject("POST", "/namespaces", {
      name: `Client recovery ${randomUUID()}`,
    });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId: string = namespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const path = `/namespaces/${namespaceId}`;
    const client = reservedClient(namespaceId, instanceId);
    await state.transact((unit) => unit.credentialClients.create(client, new Date().toISOString()));

    // The registration still owns its row even when its deadline has passed. A
    // concurrent deletion must leave it alone. Abort publication after saving the receipt.
    await assert.rejects(
      state.transact(async ({ credentialClients }) => {
        await credentialClients.publish(client.id, { objectId: randomUUID() });
        assert.equal((await inject("DELETE", path)).statusCode, 409);
        throw new Error("Abort publication");
      }),
      /Abort publication/,
    );
    assert.equal(await state.read((view) => view.credentialClients.find(client.id)), undefined);

    // The selected stable-address Driver cannot recover this store. A failed cleanup
    // keeps the hidden reservation and reports only safe operator identifiers.
    const warnings = await controller.cleanupCredentialClients();
    assert.deepEqual(
      warnings.find((warning) => warning.credentialClientId === client.id),
      {
        credentialClientId: client.id,
        namespaceId,
        reasonCode: "store_unavailable",
      },
    );
    // An observed orphan remains hidden. Its identity must survive a failed
    // delete, another Worker and a later handoff to Namespace teardown.
    const backendRef = { objectId: randomUUID() };
    await state.transact((unit) => unit.credentialClients.recordOrphan(client.id, backendRef));
    await state.transact((unit) => unit.credentialClients.failRegistration(client.id, "no_write"));
    assert.equal(await state.read((view) => view.credentialClients.find(client.id)), undefined);
    await assert.rejects(
      pool.query("UPDATE occ.oauth_clients SET backend_ref=NULL WHERE id=$1", [client.id]),
      { code: "55000" },
    );
    const deleting = await inject("DELETE", path);
    assert.equal(deleting.statusCode, 202, deleting.body);
    await pool.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [client.id]);
    assert.equal(
      (await state.read((view) => view.credentialClients.listCleanups(100))).includes(client.id),
      false,
    );
    await assert.rejects(
      pool.query(
        "UPDATE occ.oauth_clients SET registration_state='published',cleanup_after=NULL,backend_ref=$2 WHERE id=$1",
        [client.id, { objectId: randomUUID() }],
      ),
      { code: "55000" },
    );

    // The original store is unavailable. A retry must retain the reservation.
    await assert.rejects(
      controller.handleNamespaceLifecycle(principal.id, namespaceId, "deleted"),
      DependencyUnavailableError,
    );
    assert.equal((await inject("GET", path)).json().data.status, "deleting");
    await state.transact(async ({ credentialClients }) => {
      const handedOff = await credentialClients.lockNamespaceCleanups(namespaceId);
      assert.deepEqual(handedOff, [{ ...client, backendRef }]);
      // No external object exists in this storage-only case.
      assert.equal(await credentialClients.delete(client.id), true);
    });
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "deleted");
    assert.equal((await inject("GET", path)).statusCode, 404);
  },
);

test(
  "losing the first reservation commit response permits retry without a private write",
  requiresPostgres,
  async (t) => {
    assert.ok(databaseUrl);
    const proxy = await commitAckProxy(databaseUrl);
    t.after(() => proxy.close());
    const { controller, inject, principal, state } = await createPostgresAgentApp(t, {
      ...options,
      transportDatabaseUrl: proxy.url,
    });
    const { core } = await installClientOwner(controller, state);
    const input = clientInput();
    // Arm inside the reservation transaction. PostgreSQL commits the row before
    // the proxy drops the acknowledgement and closes the connection.
    await assert.rejects(
      controller.createCredentialClient(principal.id, input, undefined, async () => proxy.arm()),
      PostgresCommitOutcomeUnknownError,
    );
    assert.equal(proxy.observedCommit, true);
    assert.equal(core.calls.createNamespacedSecret, 0);
    const retry = await inject("POST", "/credential-clients", input);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal(core.calls.createNamespacedSecret, 1);
  },
);

test(
  "an interrupted registration releases its reservation if the private write never started",
  requiresPostgres,
  async (t) => {
    const { controller, inject, pool, principal, state } = await createPostgresAgentApp(t, options);
    const { core } = await installClientOwner(controller, state);
    const input = clientInput();
    // Reject the second session check, after reservation commit and before dispatch.
    const checkSession = async () => {
      const reserved = await pool.query("SELECT id FROM occ.oauth_clients WHERE client_id=$1", [
        input.clientId,
      ]);
      if (reserved.rowCount === 1) {
        throw new ResourceConflictError("The request session ended.");
      }
    };
    await assert.rejects(
      controller.createCredentialClient(principal.id, input, undefined, checkSession),
      /The request session ended/,
    );
    assert.equal(core.calls.createNamespacedSecret, 0);
    const retry = await inject("POST", "/credential-clients", input);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal(core.calls.createNamespacedSecret, 1);
  },
);

test(
  "OAuth client secret mutations refuse an enclosing controller transaction",
  requiresPostgres,
  async (t) => {
    for (const operation of ["create", "rotate"] as const) {
      await t.test(operation, async (t) => {
        const { controller, inject, pool, principal, state } = await createPostgresAgentApp(
          t,
          options,
        );
        const { core } = await installClientOwner(controller, state);
        const input = clientInput();
        const original = await inject("POST", "/credential-clients", input);
        assert.equal(original.statusCode, 201, original.body);
        const client = original.json().data;
        const installation = await state.loadInstallation();
        assert.ok(installation);
        const probe = randomUUID();
        const next = {
          ...input,
          clientId: randomUUID(),
          clientSecret: randomUUID(),
        };
        const privateNames = [...core.secrets.keys()];
        const audit = (id: string) => ({
          id: randomUUID(),
          installationId: installation.id,
          occurredAt: new Date().toISOString(),
          kind: "mutation" as const,
          actorId: principal.id,
          action:
            operation === "create"
              ? "openclaw.credential_clients.create"
              : "openclaw.credential_clients.rotate",
          resource: { kind: "installation" as const, id: installation.id },
          outcome: "success" as const,
          details: { credentialClientId: id, transactionProbe: probe },
        });

        // The public composition API must refuse before a private write. Otherwise an
        // outer failure can discard the cleanup reservation or the rotation request audit.
        const failure = await controller
          .transact(async () => {
            if (operation === "create") {
              await controller.createCredentialClient(principal.id, next, audit);
            } else {
              await controller.rotateCredentialClient(
                principal.id,
                client.id,
                { kind: "oauth2", clientSecret: next.clientSecret },
                audit(client.id),
              );
            }
            throw new Error("The surrounding resource mutation failed.");
          })
          .catch((error: unknown) => error);

        assert.deepEqual(
          [...core.secrets.keys()],
          privateNames,
          "rollback must not leave an untracked private secret",
        );
        assert.equal(
          await controller.withOAuthClientSecret(
            client,
            async (value) => value === input.clientSecret,
          ),
          true,
          "rollback must not leave a rotated value without its request audit",
        );
        assert.equal(
          (await pool.query("SELECT id FROM occ.oauth_clients WHERE client_id=$1", [next.clientId]))
            .rowCount,
          0,
        );
        assert.equal(
          (
            await pool.query(
              "SELECT id FROM occ.audit_events WHERE details->>'transactionProbe'=$1",
              [probe],
            )
          ).rowCount,
          0,
        );
        assert.ok(failure instanceof ResourceConflictError);
        assert.match(failure.message, /cannot run in a controller transaction/);
      });
    }
  },
);

test(
  "OAuth client rotation updates its stable private reference across an unknown commit",
  requiresPostgres,
  async (t) => {
    assert.ok(databaseUrl);
    const proxy = await commitAckProxy(databaseUrl, {
      transactionStatement:
        "SELECT * FROM occ.oauth_clients WHERE id=$1 AND cleanup_after IS NULL FOR UPDATE",
    });
    t.after(() => proxy.close());
    const { controller, inject, pool, state } = await createPostgresAgentApp(t, {
      ...options,
      transportDatabaseUrl: proxy.url,
    });
    const { core } = await installClientOwner(controller, state);
    const input = clientInput();
    const original = await inject("POST", "/credential-clients", input);
    assert.equal(original.statusCode, 201, original.body);
    const client = original.json().data;
    const next = randomUUID();
    const secretNames = [...core.secrets.keys()];
    const replace = core.replaceNamespacedSecret.bind(core);
    t.mock.method(
      core,
      "replaceNamespacedSecret",
      async (request: Parameters<typeof core.replaceNamespacedSecret>[0]) => {
        const updated = await replace(request);
        proxy.arm();
        return updated;
      },
      { times: 1 },
    );
    const response = await inject("POST", `/credential-clients/${client.id}/rotate`, {
      kind: "oauth2",
      clientSecret: next,
    });
    assert.equal(response.statusCode, 503, response.body);
    assert.ok(proxy.observedCommit);
    await waitUntil(
      "rotation observation delivery",
      () => state.auditDelivery.health().queuedEvents === 0,
    );
    const audit = await pool.query(
      `SELECT details->>'phase' AS phase, actor_id
       FROM occ.audit_events WHERE details->>'credentialClientId'=$1
         AND details->'__occAuditMetadata'->>'requestId'=$2 AND outcome='success'`,
      [client.id, response.json().meta.requestId],
    );
    // Only the acknowledged request can be recorded as successful.
    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].phase, "requested");
    assert.ok(audit.rows[0].actor_id);

    // An uncertain completion cannot switch references or retire material in use.
    assert.deepEqual([...core.secrets.keys()], secretNames);
    await controller.cleanupCredentialClients();
    assert.equal(core.secrets.size, 1);
    assert.equal(
      await controller.withOAuthClientSecret(client, async (value) => value === next),
      true,
      "existing registrations must resolve the rotated value",
    );
    assert.equal(
      (await inject("DELETE", `/credential-clients/${client.id}`, undefined)).statusCode,
      204,
    );
    // A failed private deletion leaves a hidden client that the worker can still identify and retry.
    core.failureCodes.deleteNamespacedSecret.push(403);
    await controller.cleanupCredentialClients();
    assert.equal(core.secrets.size, 1);
    const cleanupAudit = async () =>
      (
        await pool.query(
          `SELECT actor_id, resource_kind, resource_id, outcome,
                  details - '__occAuditMetadata' AS details,
                  details->'__occAuditMetadata'->'actor' AS actor,
                  details->'__occAuditMetadata'->>'source' AS source,
                  details->'__occAuditMetadata'->>'reasonCode' AS reason_code
           FROM occ.audit_events WHERE action = 'openclaw.credential_clients.cleanup'
             AND details->>'credentialClientId' = $1 ORDER BY occurred_at, id`,
          [client.id],
        )
      ).rows;
    const cleanupEvidence = {
      actor_id: "unresolved",
      resource_kind: "installation",
      resource_id: controller.installation.id,
      details: { credentialClientId: client.id },
      actor: { unresolved: true },
      source: "occ",
    };
    const retry = {
      ...cleanupEvidence,
      outcome: "failure",
      reason_code: "CREDENTIAL_CLIENT_CLEANUP_RETRY",
    };
    await waitUntil("cleanup retry record", async () => (await cleanupAudit()).length > 0);
    assert.deepEqual(await cleanupAudit(), [retry]);
    const hidden = await inject("GET", "/credential-clients");
    assert.equal(hidden.statusCode, 200, hidden.body);
    assert.ok(!hidden.json().data.some((row: { id: string }) => row.id === client.id));
    const due = await pool.query(
      "UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1 AND cleanup_after IS NOT NULL",
      [client.id],
    );
    assert.equal(due.rowCount, 1);
    await controller.cleanupCredentialClients();
    assert.equal(core.secrets.size, 0);
    await controller.cleanupCredentialClients();
    await waitUntil("cleanup success record", async () => (await cleanupAudit()).length >= 2);
    assert.deepEqual(await cleanupAudit(), [
      retry,
      { ...cleanupEvidence, outcome: "success", reason_code: null },
    ]);
  },
);

test(
  "the worker removes an unpublished OAuth client after interrupted creation",
  requiresPostgres,
  async (t) => {
    assert.ok(databaseUrl);
    const proxy = await commitAckProxy(databaseUrl);
    let closed = false;
    t.after(async () => {
      if (!closed) {
        await proxy.close();
      }
    });
    const { controller, inject, state } = await createPostgresAgentApp(t, {
      ...options,
      transportDatabaseUrl: proxy.url,
      // Interrupt only the creation transaction, without unrelated idle sockets.
      poolOptions: { max: 1 },
    });
    const recovery = await createBackendFixture(t);
    const { pool } = recovery;
    const recovered = createBackendController(recovery, { backends: [] });
    const { core, driver, owner, storeIdentity } = await installClientOwner(
      controller,
      state,
      true,
    );
    await recovered.activateTokenServiceInstance(owner.id, storeIdentity);
    recovered.registerDriver(owner);
    recovered.selectDriver("token_service", owner.id);
    recovered.registerDriver(driver);
    recovered.selectDriver("secret", driver.id);
    const input = clientInput();
    const original = await inject("POST", "/credential-clients", input);
    assert.equal(original.statusCode, 201, original.body);
    const stage = core.createNamespacedSecret.bind(core);
    await waitUntil(
      "original client observations to settle",
      () => state.auditDelivery.health().queuedEvents === 0,
    );
    const stagedClientId = randomUUID();
    t.mock.method(
      core,
      "createNamespacedSecret",
      async (request: Parameters<typeof core.createNamespacedSecret>[0]) => {
        const created = await stage(request);
        proxy.arm({ pauseCommit: true });
        return created;
      },
      { times: 1 },
    );
    const response = inject("POST", "/credential-clients", {
      ...input,
      clientId: stagedClientId,
      clientSecret: randomUUID(),
    });
    await waitFor(
      "the Driver staged the secret and PostgreSQL has not received COMMIT",
      async () => proxy.commitPaused || undefined,
    );
    // Dropping this socket rolls the transaction back on the server. OCC cannot know its outcome.
    await proxy.close();
    closed = true;
    assert.equal((await response).statusCode, 503);
    assert.equal(core.secrets.size, 3);
    // The Worker uses the same Secret Driver for TokenService storage.
    const expired = await pool.query(
      "UPDATE occ.oauth_clients SET cleanup_after=now() WHERE client_id=$1 AND cleanup_after IS NOT NULL RETURNING id",
      [stagedClientId],
    );
    assert.equal(expired.rowCount, 1);
    const { worker } = recovery.startWorker({
      backends: [],
      secretDriver: driver,
      tokenServiceDriverId: owner.id,
    });
    await worker.start();
    await waitFor("the worker to retire the hidden registration", async () => {
      const remaining = await pool.query("SELECT id FROM occ.oauth_clients WHERE id=$1", [
        expired.rows[0].id,
      ]);
      return remaining.rowCount === 0 ? true : undefined;
    });
    assert.equal(core.secrets.size, 2);
    const cleanup = await waitFor("worker cleanup record", async () => {
      const result = await pool.query(
        `SELECT actor_id, outcome, details->'__occAuditMetadata'->>'requestId' AS request_id
       FROM occ.audit_events WHERE action = 'openclaw.credential_clients.cleanup'
         AND details->>'credentialClientId' = $1`,
        [expired.rows[0].id],
      );
      return result.rowCount ? result : undefined;
    });
    assert.deepEqual(cleanup.rows, [
      { actor_id: "unresolved", outcome: "success", request_id: null },
    ]);
    assert.equal(
      await recovered.withOAuthClientSecret(
        original.json().data,
        async (value) => value === input.clientSecret,
      ),
      true,
      "cleaning an expired reservation preserves the published client",
    );
  },
);

test(
  "MCP discovery selects one advertised issuer and saves the scopes the administrator chose",
  requiresPostgres,
  async (t) => {
    const serverUrl = "https://mcp.example.test/mcp?client=desktop";
    const mobileUrl = "https://mcp.example.test/mcp?client=mobile";
    const resource = "https://mcp.example.test";
    const second = "https://second.example.test/tenant";
    const metadataUrl = resource + "/metadata";
    const endpoints = {
      issuer: issuer + "/",
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token?tenant=acme",
    };
    const archiveUrl = "https://archive.example.test/mcp";
    let archiveResource = archiveUrl;
    let nextMetadata = endpoints;
    const fetched: string[] = [];
    const transport = {
      resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
      async fetchMetadata(value: string | URL) {
        const url = String(value);
        fetched.push(url);
        if (url === serverUrl || url === mobileUrl || url === archiveUrl) {
          const metadata = url === archiveUrl ? archiveUrl + "/metadata" : metadataUrl;
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${metadata}", scope="messages.read"`,
            },
          });
        }
        if (url === archiveUrl + "/metadata") {
          // The archive advertises its scope only in the challenge.
          return Response.json({ resource: archiveResource, authorization_servers: [issuer] });
        }
        if (url === metadataUrl) {
          return Response.json({
            resource,
            authorization_servers: [issuer, second],
            scopes_supported: ["messages.read", "messages.write"],
          });
        }
        assert.equal(url, issuer + "/.well-known/oauth-authorization-server");
        const metadata = nextMetadata;
        nextMetadata = endpoints;
        return Response.json({
          ...metadata,
          response_types_supported: ["code"],
          scopes_supported: ["messages.read", "messages.write"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      },
    };
    const { inject } = await createPostgresAgentApp(t, {
      ...options,
      appOptions: {
        discoverMcpAuthorization: (url: string, choice?: string) =>
          discoverMcpAuthorization(url, choice, undefined, transport),
      },
      controllerOptions: { oauthIssuer: oauthIssuerWithTransport(transport) },
    });
    const preview = await inject("POST", "/connection-templates/discover", { serverUrl });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(preview.json().data.issuers, [issuer, second]);
    assert.deepEqual(fetched, [serverUrl, metadataUrl]);
    // A tenant path or an extra slash must not select a different issuer.
    for (const invalid of ["https://wrong.example.test", second + "/", issuer + "//"]) {
      const before = fetched.length;
      const choice = await inject("POST", "/connection-templates/discover", {
        serverUrl,
        issuer: invalid,
      });
      assert.equal(choice.statusCode, 400, choice.body);
      assert.deepEqual(fetched.slice(before), [serverUrl, metadataUrl]);
    }

    // A provider can keep the root slash even when its resource omitted it.
    const selected = await inject("POST", "/connection-templates/discover", { serverUrl, issuer });
    assert.equal(selected.statusCode, 200, selected.body);
    assert.equal(selected.json().data.issuer, endpoints.issuer);
    assert.deepEqual(selected.json().data.issuers, [endpoints.issuer, second]);

    // Reject unusable endpoints during discovery without echoing provider input.
    for (const [override, path] of [
      [{ token_endpoint: issuer + ":443/token?tenant=untrusted" }, "/tokenUrl"],
      [{ authorization_endpoint: issuer + "?prompt=untrusted" }, "/authorizationUrl"],
      [{ authorization_endpoint: issuer + "/authorize?state=untrusted" }, "/authorizationUrl"],
    ] as const) {
      nextMetadata = { ...endpoints, ...override };
      const invalid = await inject("POST", "/connection-templates/discover", { serverUrl, issuer });
      assert.equal(invalid.statusCode, 400);
      assert.deepEqual(invalid.json().error.details, [{ path, code: "INVALID_VALUE" }]);
      assert.doesNotMatch(invalid.body, /untrusted/);
    }

    const config = {
      displayName: "Team messaging",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        serverUrl,
        issuer: selected.json().data.issuer,
      },
    };
    assert.equal(
      (
        await inject("POST", "/connection-templates", {
          ...config,
          oauthMetadata: { ...config.oauthMetadata, scopes: ["unadvertised"] },
        })
      ).statusCode,
      400,
    );
    const override = await inject("POST", "/connection-templates", {
      ...config,
      oauthMetadata: {
        ...config.oauthMetadata,
        scopes: ["messages.read"],
        useSharedCallback: true,
      },
    });
    assert.equal(override.statusCode, 400, override.body);
    const beforeSave = fetched.length;
    const result = await inject("POST", "/connection-templates", {
      ...config,
      oauthMetadata: { ...config.oauthMetadata, scopes: ["messages.read"] },
    });
    assert.equal(result.statusCode, 201, result.body);
    assert.equal(
      fetched
        .slice(beforeSave)
        .filter((url) => url === issuer + "/.well-known/oauth-authorization-server").length,
      1,
      "saving an MCP Template reuses its authenticated issuer discovery",
    );
    const unrestricted = await inject("PATCH", `/connection-templates/${result.json().data.id}`, {
      ...config,
      oauthMetadata: { ...config.oauthMetadata, scopes: [] },
    });
    assert.equal(unrestricted.statusCode, 200, unrestricted.body);
    assert.deepEqual(unrestricted.json().data.current.oauthMetadata.scopes, []);
    assert.deepEqual(unrestricted.json().data.current.oauthMetadata.observed.requestedScopes, [
      "messages.read",
    ]);
    const { current } = result.json().data;
    assert.equal(current.oauthMetadata.configured, true);
    assert.equal(current.oauthMetadata.issuer, endpoints.issuer);
    assert.equal(current.oauthMetadata.useSharedCallback, false);
    assert.deepEqual(current.oauthMetadata.scopes, ["messages.read"]);
    assert.deepEqual(current.oauthMetadata.observed.resourceScopes, [
      "messages.read",
      "messages.write",
    ]);
    assert.deepEqual(current.destinations, [{ host: "mcp.example.test", port: 443, path: "/mcp" }]);
    assert.deepEqual(current.oauthMetadata.mcp, { serverUrl, resource });
    assert.equal(current.oauthMetadata.tokenUrl, issuer + "/token?tenant=acme");

    // Two independently configured servers can share a scope. The first
    // resource protects a subtree, not just its exact server URL.
    const inbox = { serverUrl, scopes: ["messages.read"] };
    const archive = { serverUrl: archiveUrl, scopes: ["messages.read"] };
    const saveShared = (peer = archive) =>
      inject("POST", "/connection-templates", {
        displayName: "Team messaging and archive",
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "mcp_discovery",
          issuer: endpoints.issuer,
          mcpServers: [inbox, peer],
        },
      });

    // Query parameters do not distinguish credential delivery destinations.
    const duplicate = await saveShared({ ...inbox, serverUrl: mobileUrl });
    assert.equal(duplicate.statusCode, 400, duplicate.body);
    assert.deepEqual(duplicate.json().error.details, [
      { path: "/oauthMetadata/mcpServers", code: "INVALID_VALUE" },
    ]);

    // Neither a resource from the wrong origin nor conflicting token endpoints
    // during an issuer rollout can authorize the pair.
    nextMetadata = { ...endpoints, token_endpoint: issuer + "/new-token" };
    const changedEndpoint = await saveShared();
    assert.equal(changedEndpoint.statusCode, 400, changedEndpoint.body);
    assert.deepEqual(changedEndpoint.json().error.details, [
      { path: "/oauthMetadata/mcpServers", code: "INVALID_VALUE" },
    ]);
    archiveResource = resource;
    const wrongResource = await saveShared();
    assert.equal(wrongResource.statusCode, 400, wrongResource.body);
    assert.deepEqual(wrongResource.json().error.details, [
      { path: "/oauthMetadata/mcpServers/1/serverUrl", code: "INVALID_VALUE" },
    ]);
    archiveResource = archiveUrl;

    // The issuer supports writes, but the archive challenge only asks for reads.
    const write = await saveShared({ ...archive, scopes: ["messages.read", "messages.write"] });
    assert.equal(write.statusCode, 400, write.body);
    assert.deepEqual(write.json().error.details, [
      { path: "/oauthMetadata/mcpServers/1/scopes", code: "INVALID_VALUE" },
    ]);

    const shared = await saveShared();
    assert.equal(shared.statusCode, 201, shared.body);
    const saved = await inject("GET", "/connection-templates/" + shared.json().data.id);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().data.current.oauthMetadata.mcpServers, [
      { ...inbox, resource, requestedScopes: ["messages.read"] },
      { ...archive, resource: archiveUrl, requestedScopes: ["messages.read"] },
    ]);
  },
);

test(
  "revoking a browser session while rotation waits prevents the secret from reaching its Driver",
  requiresPostgres,
  async (t) => {
    const { controller, inject, pool, state } = await createPostgresAgentApp(t, options);
    const { app: peer } = await createPostgresAgentApp(t, options);
    const { core } = await installClientOwner(controller, state);
    const client = await inject("POST", "/credential-clients", clientInput());
    assert.equal(client.statusCode, 201, client.body);
    assert.equal(core.calls.createNamespacedSecret, 1);
    const id = client.json().data.id;
    const lock = await pool.connect();
    let rotation;
    try {
      await lock.query("BEGIN");
      const held = await lock.query(
        "SELECT pg_backend_pid() AS pid FROM occ.oauth_clients WHERE id=$1 FOR UPDATE",
        [id],
      );
      rotation = inject("POST", `/credential-clients/${id}/rotate`, {
        kind: "oauth2",
        clientSecret: randomUUID(),
      });
      await waitForLockWaiter(
        pool,
        held.rows[0].pid,
        "rotation waiting for the selected OAuth client",
      );
      // The second API instance shares PostgreSQL and uses the original request's session cookie.
      const logout = await inject("POST", "/api/auth/sign-out", {}, peer);
      assert.equal(logout.statusCode, 200, logout.body);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const denied = await rotation;
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(
      core.calls.replaceNamespacedSecret,
      0,
      "logout must win before any write of the replacement secret",
    );
  },
);

test(
  "manual OAuth Connection Templates persist normalized HTTP methods, enforce canonical paths, and version method changes",
  requiresPostgres,
  async (t) => {
    const { inject } = await createPostgresAgentApp(t, options);

    const created = await inject("POST", "/connection-templates", {
      ...manual,
      displayName: `Direct manual ${randomUUID()}`,
      destinations: [{ host: "API.example.test", path: "/v1/**", methods: ["POST", "GET"] }],
    });
    assert.equal(created.statusCode, 201, created.body);
    const id: string = created.json().data.id;
    assert.equal(created.json().data.current.version, 1);
    assert.deepEqual(created.json().data.current.destinations, [
      { host: "api.example.test", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
    ]);

    // Re-submitting identical methods in another order does not create a new version.
    const unchanged = await inject("PATCH", `/connection-templates/${id}`, {
      ...manual,
      destinations: [{ host: "api.example.test", path: "/v1/**", methods: ["POST", "GET"] }],
    });
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.equal(unchanged.json().data.current.version, 1);

    // Editing methods bumps the immutable template version.
    const edited = await inject("PATCH", `/connection-templates/${id}`, {
      ...manual,
      destinations: [
        { host: "api.example.test", path: "/v1/**", methods: ["GET", "POST", "DELETE"] },
      ],
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().data.current.version, 2);
    assert.deepEqual(edited.json().data.current.destinations, [
      { host: "api.example.test", port: 443, path: "/v1/**", methods: ["GET", "POST", "DELETE"] },
    ]);

    // Removing methods bumps the immutable template version again.
    const removed = await inject("PATCH", `/connection-templates/${id}`, {
      ...manual,
      destinations: [{ host: "api.example.test", path: "/v1/**" }],
    });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(removed.json().data.current.version, 3);
    assert.deepEqual(removed.json().data.current.destinations, [
      { host: "api.example.test", port: 443, path: "/v1/**" },
    ]);

    // Exercise both route schema and canonical path rejection through the API.
    for (const destinations of [
      [{ host: "api.example.test", path: "/v1/**", methods: [] }],
      [{ host: "api.example.test", path: "/v1/**", methods: ["OPTIONS"] }],
      [{ host: "api.example.test", path: "/v1/%2f/items", methods: ["GET"] }],
    ]) {
      const rejected = await inject("POST", "/connection-templates", {
        ...manual,
        displayName: `Rejected manual ${randomUUID()}`,
        destinations,
      });
      assert.equal(rejected.statusCode, 400, `${JSON.stringify(destinations)}: ${rejected.body}`);
    }
  },
);

test(
  "GitHub discovery publishes only reviewed accounts and enforces shared limits across Clients",
  requiresPostgres,
  async (t) => {
    const runtime = await loadedProxyInstallation(t, {
      id: "github-review",
      liveBackendId: "github-review-backend",
      createOpenShellBackend: (definition) =>
        createOpenShellBackend(definition, { gatewayClient: completeOpenShellGatewayClient({}) }),
    });
    t.after(() => runtime.credentialDeliveryRegistration?.close());
    const admission = runtime.repositoryAdmission;
    assert.ok(admission?.live);
    const {
      app: api,
      controller,
      inject,
      state,
      principal,
      pool,
    } = await createPostgresAgentApp(t, {
      ...options,
      requestAudit: true,
      repositoryAdmission: admission,
      controllerOptions: {
        ...installationControllerOptions(runtime),
        backends: runtime.installation.backend,
      },
    });
    const { driver } = useInstallationSecretDriver(controller);
    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    let cancelOnRevoke: AbortController | undefined;
    let changeDuringDiscovery: (() => Promise<void>) | undefined;
    const github = createGitHubProtocol({
      clock,
      revokeResponseGate: async () => {
        cancelOnRevoke?.abort();
        await changeDuringDiscovery?.();
      },
      additionalPermissions: [{ metadata: "read", contents: "read" }],
    });
    const apiOrigin = await listen(t, createServer(tls, github.handleRequest));
    const ownerId = "template-client-token-service";
    const instanceId = await controller.activateTokenServiceInstance(ownerId, clientStoreIdentity);
    const owner = new OCCTokenServiceDriver(
      ownerId,
      controller.installation.id,
      driver,
      instanceId,
      state,
      undefined,
      undefined,
      { apiOrigin, ca: tls.cert, clock },
      admission.live,
    );
    const signSpy = t.mock.method(owner, "signClientAssertion");
    const keyReadSpy = t.mock.method(driver, "withValue");
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
    bindGitHubApp(controller, owner, undefined, { apiOrigin, ca: tls.cert, clock });
    const namespace = await inject("POST", "/namespaces", { name: `Git access ${randomUUID()}` });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId: string = namespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const root = "/credential-clients";
    const app = {
      appId: fixtureAppId,
      privateKey: github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const preview = await inject("POST", root + "/github-app/preview", app);
    assert.equal(preview.statusCode, 200, preview.body);
    const [first] = preview.json().data.installations;
    const request = {
      ...app,
      kind: "github-app",
      displayName: "Review",
      registrationId: randomUUID(),
      installations: [first],
    };
    // Tampering with the reviewed destination must fail before reservation or custody.
    assert.equal(
      (
        await inject("POST", root, {
          ...request,
          installations: [{ ...first, tokenUrl: apiOrigin + "/elsewhere" }],
        })
      ).statusCode,
      409,
    );
    const created = await inject("POST", root, request);
    assert.equal(created.statusCode, 201, created.body);
    assert.ok(!created.body.includes("PRIVATE KEY"));
    const client = created.json().data;
    const accounts = root + "/" + client.id + "/github-app/installations";
    const path = accounts + "/" + fixtureInstallationId + "/repositories";
    // A newly installed account appears without another key upload and starts unapproved.
    const original = github.installations[0]!;
    // Keep the reviewed permissions on the first account even if GitHub now offers more.
    original.permissions.checks = "write";
    github.installations.push({
      ...original,
      id: 42,
      account: { ...original.account, id: 2, login: "second" },
      target_id: 2,
    });
    const listed = await inject("GET", accounts);
    assert.equal(listed.statusCode, 200, listed.body);
    const inventory = listed.json().data;
    assert.deepEqual(inventory.approved, [first]);
    assert.equal(inventory.installations[1].accountLogin, "second");
    const expanded = await inject("PUT", accounts, {
      version: inventory.version,
      installations: [first, inventory.installations[1]],
    });
    assert.equal(expanded.statusCode, 200, expanded.body);
    assert.deepEqual(
      expanded.json().data.allowedTokenUrls,
      inventory.installations.map((i: { tokenUrl: string }) => i.tokenUrl),
    );
    assert.deepEqual(expanded.json().data.installations, [first, inventory.installations[1]]);
    const catalog = await inject("GET", path);
    assert.equal(catalog.statusCode, 200, catalog.body);
    const { version, repositories, limits } = catalog.json().data;
    assert.deepEqual(limits, []);
    const grant = {
      ...repositories[0],
      namespaces: [{ namespaceId, access: "write" }],
    };
    const save = await inject("PUT", path, { version, changes: [grant] });
    assert.equal(save.statusCode, 200, save.body);
    assert.equal((await inject("PUT", path, { version, changes: [grant] })).statusCode, 409);
    const peer = await inject("POST", "/namespaces", { name: `Release ${randomUUID()}` });
    assert.equal(peer.statusCode, 201, peer.body);
    const peerId: string = peer.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, peerId, "ready");
    const other = await inject("POST", root, {
      ...request,
      installations: [inventory.installations[0]],
      registrationId: randomUUID(),
      namespaceId: peerId,
    });
    assert.equal(other.statusCode, 201, other.body);
    const otherPath =
      root +
      "/" +
      other.json().data.id +
      "/github-app/installations/" +
      fixtureInstallationId +
      "/repositories";
    const otherView = await inject("GET", otherPath);
    assert.equal(otherView.statusCode, 200, otherView.body);
    assert.deepEqual(otherView.json().data.limits, []);
    const peerGrant = { ...repositories[0], namespaces: [{ namespaceId: peerId, access: "read" }] };
    const initial = await inject("PUT", otherPath, {
      version: otherView.json().data.version,
      changes: [peerGrant],
    });
    assert.equal(initial.statusCode, 200, initial.body);

    // The second Client discovers a rename. Approving the new name and then
    // removing it must never retarget or delete the first Client's saved grant.
    const renamed = { ...repositories[0], repository: original.account.login + "/renamed" };
    github.setRepositories([renamed]);
    const moved = await inject("GET", otherPath);
    assert.equal(moved.statusCode, 200, moved.body);
    assert.deepEqual(moved.json().data.limits, []);
    const reviewed = await inject("PUT", otherPath, {
      version: moved.json().data.version,
      changes: [{ ...peerGrant, ...renamed }],
    });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    github.setIssueStatus(503);
    const cleared = await inject("PUT", otherPath, {
      version: reviewed.json().data.version,
      changes: [{ ...renamed, namespaces: [] }],
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    const untouched = await inject("GET", path + "?savedOnly=true");
    assert.deepEqual(untouched.json().data.limits, [grant]);

    // Only a separate Installation request can narrow all Clients. A mixed
    // request or the old combined form must fail without changing either.
    const current = cleared.json().data.version;
    const installationLimits = [{ ...repositories[0], access: "read" }];
    for (const input of [
      { changes: [grant], installationLimits },
      { changes: [{ ...grant, access: "none" }] },
    ]) {
      const refused = await inject("PUT", path, { version: current, ...input });
      assert.equal(refused.statusCode, 400, refused.body);
    }
    const narrowed = await inject("PUT", path, { version: current, installationLimits });
    assert.equal(narrowed.statusCode, 200, narrowed.body);
    const saved = await inject("GET", path + "?savedOnly=true");
    assert.equal(saved.statusCode, 200, saved.body);
    assert.ok(!("repositories" in saved.json().data));
    assert.deepEqual(saved.json().data.limits, [
      { ...grant, installationLimit: "read", namespaces: [{ namespaceId, access: "read" }] },
    ]);
    // PostgreSQL also enforces the shared limit for direct application writes.
    await assert.rejects(
      pool.query(
        "UPDATE occ.github_repository_assignments SET access='write' WHERE client_id=$1 AND repository_id=$2",
        [client.id, grant.repositoryId],
      ),
      { code: "23514" },
    );
    github.setRepositories(repositories);
    github.setIssueStatus(201);
    // Even after a fresh successful lookup, this Client cannot raise the cap.
    const overLimit = await inject("PUT", path, {
      version: saved.json().data.version,
      changes: [grant],
    });
    assert.equal(overLimit.statusCode, 409, overLimit.body);
    // A Namespace Source creator cannot read Installation policy. OCC must
    // capture its version and refuse publication if it changes during discovery.
    const credentials = { email: `creator-${randomUUID()}@example.test`, password: randomUUID() };
    const auth = await createPostgresControllerAuth({
      mode: "development",
      installationId: controller.installation.id,
      baseURL: options.appOptions.publicOrigin,
      agentDomain: "agents.oce.localhost",
      secret: options.authSecret,
      pool,
    });
    const creator = await auth.createAccount({ ...credentials, name: "Namespace Source creator" });
    const seed = auth.principalSeed(creator, { grant: "none" });
    await state.appendNativeIAMPrincipal(seed);
    const roleId = `role-${randomUUID()}`;
    await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
      roleId,
      "Create Sources",
      JSON.stringify([{ action: "create", resourceKind: "credential_source" }]),
    ]);
    await pool.query(
      "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
      [`binding-${randomUUID()}`, namespaceId, seed.principal.id, roleId],
    );
    const headers = await signedInHeaders(api, options.appOptions.publicOrigin, credentials);
    const denied = await api.inject({ method: "GET", url: path + "?savedOnly=true", headers });
    assert.equal(denied.statusCode, 403, denied.body);
    const source = {
      type: "github-app-installation",
      clientId: client.id,
      installationId: fixtureInstallationId,
      name: "Reviewed source",
      repositoryRefs: [grant.repositoryId],
    };
    const sourcePath = `/namespaces/${namespaceId}/credential-sources`;
    const enroll = () => api.inject({ method: "POST", url: sourcePath, headers, payload: source });
    changeDuringDiscovery = async () => {
      const update = await inject(
        "PUT",
        `${root}/${other.json().data.id}/github-app/installations`,
        {
          version: saved.json().data.version,
          installations: inventory.installations,
        },
      );
      assert.equal(update.statusCode, 200, update.body);
    };
    const stale = await enroll();
    assert.equal(stale.statusCode, 409, stale.body);
    changeDuringDiscovery = undefined;
    const issued = await enroll();
    assert.equal(issued.statusCode, 201, issued.body);
    assert.equal(issued.json().data.scope.permissions.contents, "read");
    // A concurrent draft save holds the Namespace before locking the Client.
    // Discovery may need that Namespace to record a withdrawal after calling GitHub.
    const { lookup } = await withNamespaceLockHeld(
      pool,
      namespaceId,
      async ({ waitForBlocked, assertNotHeld }) => {
        const lookup = inject("GET", path);
        await waitForBlocked("discovery waiting for the assigned Namespace");
        await assertNotHeld(
          "SELECT id FROM occ.oauth_clients WHERE id=$1 FOR UPDATE NOWAIT",
          [client.id],
          "the draft save must be able to finish before discovery reads GitHub",
        );
        return { lookup };
      },
    );
    const refreshed = await lookup;
    assert.equal(refreshed.statusCode, 200, refreshed.body);

    // GitHub discovery holds FOR SHARE on assigned Namespaces so Agent stop
    // (lockNamespace FOR NO KEY UPDATE) cannot commit between the running check
    // and JWT signing, while concurrent FK checks (FOR KEY SHARE) still proceed.
    const stopConfig = await inject("POST", `/namespaces/${namespaceId}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(stopConfig.statusCode, 201, stopConfig.body);
    const stopAgentCreated = await inject("POST", `/namespaces/${namespaceId}/agents`, {
      name: `Discovery stop race ${randomUUID()}`,
      configurationId: stopConfig.json().data.id,
      harnessAuth: { method: "runtime" },
    });
    assert.equal(stopAgentCreated.statusCode, 201, stopAgentCreated.body);
    const stopAgentId: string = stopAgentCreated.json().data.id;
    const stopAgentDeployed = await inject(
      "POST",
      `/namespaces/${namespaceId}/agents/${stopAgentId}/deploy`,
      { development: true },
    );
    assert.equal(stopAgentDeployed.statusCode, 202, stopAgentDeployed.body);

    let stopFinished = false;
    let pendingStop: ReturnType<typeof inject> | undefined;
    const discoveryPaused = Promise.withResolvers<number>();
    const releaseDiscovery = Promise.withResolvers<void>();
    t.after(() => releaseDiscovery.resolve());
    const signsBeforeRace = signSpy.mock.callCount();
    const keyReadsBeforeRace = keyReadSpy.mock.callCount();
    const tokensBeforeRace = github.issuesOfTokens.length;
    const discovery = controller.verifyGitHubMembership(
      client.id,
      fixtureInstallationId,
      t.signal,
      principal.id,
      async (unit) => {
        const running = await unit.agents.findAgent(namespaceId, stopAgentId);
        assert.equal(running?.desiredRuntimeState, "running");
        const { rows } = await state.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
        discoveryPaused.resolve(Number((rows[0] as { pid: number }).pid));
        await releaseDiscovery.promise;
      },
    );
    try {
      const discoveryPid = await Promise.race([
        discoveryPaused.promise,
        discovery.then(() => {
          throw new Error("verifyGitHubMembership finished before pausing in beforeRead");
        }),
      ]);
      pendingStop = inject("POST", `/namespaces/${namespaceId}/agents/${stopAgentId}/stop`).then(
        (response) => {
          stopFinished = true;
          return response;
        },
      );
      await waitForLockWaiter(
        pool,
        discoveryPid,
        "Agent stop waiting behind GitHub discovery FOR SHARE lock",
        { queryLike: "%FROM occ.namespaces%FOR NO KEY UPDATE%" },
      );
      assert.equal(stopFinished, false, "stopAgent must not commit before discovery signs");
      // Foreign-key FOR KEY SHARE checks must remain unblocked while discovery holds FOR SHARE.
      await withNamespaceChildInsert(
        t,
        state,
        { namespaceId, agentId: stopAgentId, actorId: principal.id },
        async () => {},
      );
      releaseDiscovery.resolve();
      await discovery;
      assert.equal(signSpy.mock.callCount(), signsBeforeRace + 1);
      assert.ok(keyReadSpy.mock.callCount() > keyReadsBeforeRace);
      assert.equal(github.issuesOfTokens.length, tokensBeforeRace + 1);
      const stopResponse = await pendingStop;
      assert.equal(stopResponse.statusCode, 202, stopResponse.body);
      assert.equal(stopFinished, true);
    } finally {
      releaseDiscovery.resolve();
      await discovery.catch(() => {});
      await pendingStop?.catch(() => {});
    }

    // Reverse direction: a running Agent stops inside a lockNamespace() (FOR NO KEY UPDATE)
    // transaction while verifyGitHubMembership() waits on FOR SHARE. This proves lock
    // serialization, fresh READ COMMITTED visibility in beforeRead, and that a beforeRead refusal
    // aborts before reading the private key, signing a JWT, or calling GitHub (the Worker's own
    // checkAssignment refusal is exercised in postgres-staged-strands-github-admission.test.ts).
    const reverseAgentCreated = await inject("POST", `/namespaces/${namespaceId}/agents`, {
      name: `Discovery reverse stop race ${randomUUID()}`,
      configurationId: stopConfig.json().data.id,
      harnessAuth: { method: "runtime" },
    });
    assert.equal(reverseAgentCreated.statusCode, 201, reverseAgentCreated.body);
    const reverseAgentId: string = reverseAgentCreated.json().data.id;
    const reverseAgentDeployed = await inject(
      "POST",
      `/namespaces/${namespaceId}/agents/${reverseAgentId}/deploy`,
      { development: true },
    );
    assert.equal(reverseAgentDeployed.statusCode, 202, reverseAgentDeployed.body);

    const lockHeld = Promise.withResolvers<number>();
    const releaseLock = Promise.withResolvers<void>();
    const holdNamespace = state.transact(async (unit) => {
      await unit.namespaces.lockNamespace(namespaceId);
      const lockedAgent = await unit.agents.lockAgent(namespaceId, reverseAgentId);
      assert.equal(lockedAgent?.desiredRuntimeState, "running");
      const { rows } = await state.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
      lockHeld.resolve(Number((rows[0] as { pid: number }).pid));
      await releaseLock.promise;
      const stopped = await unit.agents.transitionAgentDesiredRuntimeState(
        namespaceId,
        reverseAgentId,
        "running",
        "stopped",
      );
      assert.equal(stopped?.desiredRuntimeState, "stopped");
    });
    t.after(() => releaseLock.resolve());
    const signsBeforeStopped = signSpy.mock.callCount();
    const keyReadsBeforeStopped = keyReadSpy.mock.callCount();
    const traceBeforeStopped = github.trace.length;
    const tokensBeforeStopped = github.issuesOfTokens.length;
    let blockedDiscovery: Promise<ReadonlyMap<string, string>> | undefined;
    try {
      const holderPid = await Promise.race([
        lockHeld.promise,
        holdNamespace.then(() => {
          throw new Error("lockNamespace holder finished before pausing");
        }),
      ]);
      blockedDiscovery = controller.verifyGitHubMembership(
        client.id,
        fixtureInstallationId,
        t.signal,
        principal.id,
        async (unit) => {
          const currentAgent = await unit.agents.findAgent(namespaceId, reverseAgentId);
          if (currentAgent?.desiredRuntimeState !== "running") {
            throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_UNAVAILABLE");
          }
        },
      );
      await waitForLockWaiter(
        pool,
        holderPid,
        "GitHub discovery waiting behind lockNamespace FOR NO KEY UPDATE",
        { queryLike: "%FROM occ.namespaces%FOR SHARE%" },
      );
      releaseLock.resolve();
      await holdNamespace;
      await assert.rejects(blockedDiscovery, RepositoryCredentialAuthorityError);
      assert.equal(
        signSpy.mock.callCount(),
        signsBeforeStopped,
        "discovery must not sign a GitHub App JWT when beforeRead refuses after the lock wait",
      );
      assert.equal(
        keyReadSpy.mock.callCount(),
        keyReadsBeforeStopped,
        "discovery must not read the GitHub App private key when beforeRead refuses after the lock wait",
      );
      assert.equal(
        github.trace.length,
        traceBeforeStopped,
        "discovery must not send authenticated GitHub requests when stop commits during the lock wait",
      );
      assert.equal(
        github.issuesOfTokens.length,
        tokensBeforeStopped,
        "discovery must not mint an installation token when stop commits during the lock wait",
      );
    } finally {
      releaseLock.resolve();
      await holdNamespace.catch(() => {});
      await blockedDiscovery?.catch(() => {});
    }

    // Repository-assignment and installation-limit edits lock affected and target Namespaces
    // with FOR NO KEY UPDATE before the Client: they must neither wait for nor block concurrent
    // foreign-key FOR KEY SHARE child inserts while still serializing behind lockNamespace().
    const beforeEdit = (await inject("GET", path + "?savedOnly=true")).json().data;
    const afterChildInsertVersion = await withNamespaceChildInsert(
      t,
      state,
      { namespaceId, agentId: stopAgentId, actorId: principal.id },
      async () => {
        const assignmentEdit = await within(
          inject("PUT", path, {
            version: beforeEdit.version,
            changes: [{ ...repositories[0], namespaces: [{ namespaceId, access: "read" }] }],
          }),
          "GitHub repository-assignment edit while a concurrent child insert holds FOR KEY SHARE",
          5_000,
        );
        assert.equal(assignmentEdit.statusCode, 200, assignmentEdit.body);
        const limitEdit = await within(
          inject("PUT", path, {
            version: assignmentEdit.json().data.version,
            installationLimits: [{ ...repositories[0], access: "read" }],
          }),
          "GitHub installation-limit edit while a concurrent child insert holds FOR KEY SHARE",
          5_000,
        );
        assert.equal(limitEdit.statusCode, 200, limitEdit.body);
        return limitEdit.json().data.version as string;
      },
    );
    const expandedNamespaces = [
      { namespaceId, access: "read" },
      { namespaceId: peerId, access: "read" },
    ];
    const { peerAssign } = await withNamespaceLockHeld(
      pool,
      peerId,
      async ({ waitForBlocked, assertNotHeld }) => {
        const peerAssign = inject("PUT", path, {
          version: afterChildInsertVersion,
          changes: [{ ...repositories[0], namespaces: expandedNamespaces }],
        });
        await waitForBlocked(
          "GitHub repository-assignment edit waiting behind lockNamespace FOR NO KEY UPDATE",
          { queryLike: "%FROM occ.namespaces%FOR NO KEY UPDATE%" },
        );
        await assertNotHeld(
          "SELECT id FROM occ.oauth_clients WHERE id=$1 FOR UPDATE NOWAIT",
          [client.id],
          "repository-assignment edit must lock target Namespaces before the Client",
        );
        return { peerAssign };
      },
    );
    const addedPeer = await peerAssign;
    assert.equal(addedPeer.statusCode, 200, addedPeer.body);
    const restoredPeer = await inject("PUT", path, {
      version: addedPeer.json().data.version,
      changes: [{ ...repositories[0], namespaces: [{ namespaceId, access: "read" }] }],
    });
    assert.equal(restoredPeer.statusCode, 200, restoredPeer.body);

    // Cancellation after a complete observation must refuse the caller and
    // preserve the removal, even if token cleanup succeeds after cancellation.
    github.setRepositories([]);
    cancelOnRevoke = new AbortController();
    await assert.rejects(
      controller.verifyGitHubMembership(
        client.id,
        fixtureInstallationId,
        cancelOnRevoke.signal,
        principal.id,
        async (view) => {
          assert.equal((await view.namespaces.findNamespace(namespaceId))?.status, "ready");
        },
      ),
      DependencyUnavailableError,
    );
    assert.equal(cancelOnRevoke.signal.aborted, true);
    cancelOnRevoke = undefined;
    const lost = (await inject("GET", path + "?savedOnly=true")).json().data;
    assert.deepEqual(lost.limits[0].namespaces, []);

    // Suspension between listing and approval must survive rejection of the new permissions.
    original.suspended_at = new Date().toISOString();
    assert.equal(
      (
        await inject("PUT", accounts, {
          version: lost.version,
          installations: inventory.installations,
        })
      ).statusCode,
      409,
    );
    const after = await inject("GET", accounts + "?savedOnly=true");
    assert.equal(after.statusCode, 200, after.body);
    assert.ok(!("appName" in after.json().data));
    assert.ok(!("installations" in after.json().data));
    assert.deepEqual(after.json().data.approved, [inventory.installations[1]]);

    // A failed exact lookup for a missing account must preserve that account
    // without undoing a suspension GitHub already confirmed in the same list.
    original.suspended_at = null;
    const restored = await inject("PUT", accounts, {
      version: after.json().data.version,
      installations: inventory.installations,
    });
    assert.equal(restored.statusCode, 200, restored.body);
    original.suspended_at = new Date().toISOString();
    const missing = github.installations.pop()!;
    github.disconnectAfterMutation("GET", `/app/installations/${missing.id}`);
    const partial = await inject("GET", accounts);
    assert.equal(partial.statusCode, 503, partial.body);
    const retained = (await inject("GET", accounts + "?savedOnly=true")).json().data;
    assert.deepEqual(retained.approved, [inventory.installations[1]]);
    github.installations.push(missing);

    // Pause an actual removal after it locks the Client. A waiting reader must
    // return the new approvals together with the new version.
    const lock = await pool.connect();
    let removal;
    let reader;
    try {
      await lock.query("BEGIN");
      const held = await lock.query(
        "SELECT pg_backend_pid() AS pid FROM occ.installation FOR UPDATE",
      );
      removal = inject("PUT", accounts, { version: retained.version, installations: [] });
      const removing = await waitForLockWaiter(
        pool,
        held.rows[0].pid,
        "removal waiting for the policy",
      );
      reader = inject("GET", accounts + "?savedOnly=true");
      await waitForLockWaiter(pool, removing, "reader waiting for removal");
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const removed = await removal;
    assert.equal(removed.statusCode, 200, removed.body);
    const latest = await reader;
    assert.equal(latest.statusCode, 200, latest.body);
    assert.deepEqual(latest.json().data.approved, []);
    assert.notEqual(latest.json().data.version, retained.version);

    await t.test(
      "reject a cumulative assignment that would make the entire catalog unusable",
      async () => {
        original.suspended_at = null;
        const available = Array.from({ length: 1001 }, (_, i) => ({
          repositoryId: String(10000 + i),
          repository: original.account.login + "/repo-" + i,
        }));
        github.setRepositories(available);
        const catalog = await inject("GET", otherPath);
        assert.equal(catalog.statusCode, 200, catalog.body);
        let version = catalog.json().data.version;
        const assign = (items: typeof available) =>
          inject("PUT", otherPath, {
            version,
            changes: items.map((repo) => ({ ...peerGrant, ...repo })),
          });
        // Separate valid requests can exceed the built-in policy's total capacity.
        for (let i = 0; i < 1000; i += 250) {
          const saved = await assign(available.slice(i, i + 250));
          assert.equal(saved.statusCode, 200, saved.body);
          version = saved.json().data.version;
        }
        assert.equal((await assign(available.slice(1000))).statusCode, 409);
        const intact = await inject("GET", otherPath + "?savedOnly=true");
        assert.equal(intact.json().data.version, version);
        assert.equal(
          intact
            .json()
            .data.limits.filter((limit: { namespaces: unknown[] }) => limit.namespaces.length)
            .length,
          1000,
        );
      },
    );
  },
);
