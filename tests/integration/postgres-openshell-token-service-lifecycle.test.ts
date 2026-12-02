import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  SOURCE_ID_LABEL,
  openShellProviderName,
  openShellStaticBearerProfile,
} from "../../apps/controller/src/backends/openshell.ts";
import { credentialSourceDeliveryBinding } from "../../apps/controller/src/composition/installation-config.ts";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import type { OpenShellStoredProviderProfile } from "../../apps/controller/src/drivers/sandbox/openshell-gateway-client.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell.ts";
import type { OpenShellBackendConfiguration } from "../../packages/contracts/src/index.ts";
import { createAuthenticatedControllerRequest } from "../helpers/auth-session.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl } from "../helpers/postgres-database.mjs";

function required(name: string): string {
  const value = process.env[`OCC_TEST_OPENSHELL_TOKEN_SERVICE_${name}`];
  assert.ok(value, `Missing OpenShell TokenService test input: ${name}`);
  return value;
}

function credentialEnvironment(profile: OpenShellStoredProviderProfile | undefined): string {
  const credentials = profile?.definition?.credentials;
  assert.ok(Array.isArray(credentials) && credentials.length === 1);
  const name: unknown = credentials[0]?.name;
  assert.equal(typeof name, "string");
  return name as string;
}

test(
  "OpenShell TokenService keeps managed Source material in the native Gateway through update and deletion",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_REAL === "1"
        ? false
        : "requires a disposable PostgreSQL database and loopback OpenShell Gateway",
    timeout: 120_000,
  },
  async (t) => {
    assert.ok(databaseUrl, "Prepare an owned PostgreSQL database before running this test.");
    const database = new URL(databaseUrl);
    assert.ok(
      database.protocol === "postgresql:" &&
        database.hostname === "127.0.0.1" &&
        database.username === "occ_app" &&
        database.pathname.startsWith("/openclaw_ci_"),
      "Use an isolated loopback PostgreSQL database with the limited application role.",
    );
    const endpoint = new URL(required("GATEWAY_ENDPOINT"));
    assert.equal(endpoint.protocol, "https:");
    assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname));

    const ownerId = "openshell";
    const installationFixture = createCredentialProxyInstallationConfiguration();
    const { configuration, iam, compute, secret, sandbox } = installationFixture.drivers;
    async function connect(operatorTls?: OpenShellBackendConfiguration["operatorTls"]) {
      const drivers = await loadInstallationFile(
        t,
        {
          occ: installationFixture.occ,
          presets: { includeDefaults: false },
          drivers: {
            configuration,
            iam,
            compute,
            secret,
            sandbox,
            token_service: { id: ownerId, configuration: {} },
          },
          backend: [
            {
              type: "openshell",
              id: "openshell-token-service-gateway",
              drivers: { sandbox: sandbox.id, token_service: ownerId },
              configuration: {
                endpoint: endpoint.origin,
                rootCertificatePath: required("CA_FILE"),
                auth: {
                  mode: "mtls",
                  certificatePath: required("MANAGEMENT_CERT_FILE"),
                  privateKeyPath: required("MANAGEMENT_KEY_FILE"),
                },
                operatorTls,
              },
            },
          ],
        },
        { mode: "development" },
      );
      assert.ok(drivers?.openShellTokenServiceBackend);
      const proxy = drivers.credentialDeliveryRegistration?.require("credential_proxy_delivery");
      assert.ok(proxy);
      const fixture = await createPostgresAgentApp(t, {
        label: "openshell-token-service",
        authSecret: "openshell-token-service-test-session-secret",
        requestAudit: true,
        controllerOptions: {
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
          credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
          gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(drivers),
        },
        appOptions: {
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
        },
      });
      const { controller, state } = fixture;
      const provision = createPostgresAuthAccountProvisioner({
        state,
        installationId: controller.installation.id,
      });
      // Keep Namespace provisioning on the fixture lifecycle. Installed Compute uses the
      // fixture Kubernetes API for normal placement lookup and is selected for Slack below.
      const { core, driver: secretDriver } = useInstallationSecretDriver(controller);
      Object.assign(drivers.computeDriver, { apiClients: Promise.resolve({ core }) });
      controller.registerDriver(drivers.computeDriver);
      controller.registerDriver(proxy);
      controller.selectDriver("credential_proxy_delivery", proxy.id);
      await installTokenServiceDriver(controller, { ...drivers, secretDriver }, state);
      return {
        ...fixture,
        backend: drivers.openShellTokenServiceBackend,
        computeId: drivers.computeDriver.id,
        occSecretStorage: core,
      };
    }

    const management = await connect();
    const { app, controller, inject, pool, principal, state, backend, occSecretStorage } =
      management;
    await controller.applyIAMConfiguration();

    // The fixture creates the Workspace that the Kubernetes Sandbox Driver would provision.
    // Source ownership and mutations use the production installer, HTTP handlers and Gateway.
    const createdNamespace = await inject("POST", "/namespaces", {
      name: "OpenShell custody proof",
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    const workspace = occSecretStorage.addNamespace(namespaceId);
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const client = backend.client.clientForNamespace(workspace);
    const { id: workspaceId } = await client
      .createWorkspace(
        workspace,
        { [MANAGED_BY_LABEL]: MANAGED_BY, "openclaw.dev/namespace-id": namespaceId },
        t.signal,
      )
      .catch((error: unknown) => {
        backend.client.close();
        throw error;
      });
    assert.ok(workspaceId);
    t.after(async () => {
      try {
        const signal = AbortSignal.timeout(15_000);
        const current = await client.getWorkspace(workspace, signal);
        if (current !== undefined) {
          assert.equal(
            current.id,
            workspaceId,
            "Cleanup owns only the Workspace created by this test.",
          );
          await client.deleteWorkspace(workspace, signal);
          assert.equal(await client.getWorkspace(workspace, signal), undefined);
        }
      } finally {
        backend.client.close();
      }
    });
    const owner = controller.selectedDriver("token_service");
    assert.ok(owner instanceof OpenShellTokenServiceDriver);

    const original = randomUUID();
    const deniedValue = randomUUID();
    // The Gateway limit counts encoded bytes. These values span the boundary without
    // approaching it in JavaScript string length.
    const replacement = "é".repeat(4096);
    const oversized = `${replacement}x`;
    const shortReplacement = "short-replacement-token";
    const defaultInputErrorMessage =
      "Static sources accept an approved provider_preset configuration. Supply one nonempty UTF-8 credential without NUL; its encoded value must fit the Secret storage limit.";
    const lineBreakErrorMessage =
      "Static credentials for this TokenService must not contain carriage returns (CR) or line feeds (LF).";
    const base = `/namespaces/${namespaceId}/credential-sources`;
    const profilesBefore = await client.listProviderProfiles(workspace, t.signal);
    for (const [label, rejectedSecret, expectedMessage] of [
      ["Oversized OpenAI key", oversized, defaultInputErrorMessage],
      ["Trailing LF OpenAI key", `${original}\n`, lineBreakErrorMessage],
      ["Trailing CR OpenAI key", `${original}\r`, lineBreakErrorMessage],
    ]) {
      const rejectedCreate = await inject("POST", base, {
        name: label,
        type: "static",
        config: { provider_preset: "openai" },
        secret: rejectedSecret,
      });
      assert.equal(rejectedCreate.statusCode, 400, rejectedCreate.body);
      assert.equal(rejectedCreate.json().error.code, "INVALID_REQUEST");
      assert.equal(rejectedCreate.json().error.message, expectedMessage);
    }
    const profilesAfter = await client.listProviderProfiles(workspace, t.signal);
    assert.deepEqual(
      new Set(profilesAfter.map(({ id }) => id)),
      new Set(profilesBefore.map(({ id }) => id)),
      "Rejected enrollment must leave no native Provider profile.",
    );
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);

    const created = await inject("POST", base, {
      name: "Isolated OpenAI key",
      type: "static",
      config: { provider_preset: "openai" },
      secret: original,
    });
    assert.equal(created.statusCode, 201, created.body);
    const source = created.json().data;
    const sourcePath = `${base}/${source.id}`;
    const sourceRef = { kind: "credential_source", id: source.id as string, namespaceId } as const;
    const stored = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
    );
    assert.ok(stored?.ownerCapability === "token_service" && stored.tokenServiceInstanceId);
    const tokenServiceInstanceId = stored.tokenServiceInstanceId;
    const name = openShellProviderName(sourceRef.id);
    const provider = await client.getProvider(workspace, name, t.signal);
    assert.ok(provider?.id);
    assert.equal(provider.workspace, workspace);
    assert.equal(provider.profileWorkspace, workspace);
    const profile = await client.getProviderProfile(workspace, name, t.signal);
    const nativeEnvironment = credentialEnvironment(profile);
    assert.match(nativeEnvironment, /^OCE_SOURCE_[A-F0-9]+$/);
    assert.notEqual(nativeEnvironment, "OPENAI_API_KEY");
    const custody = await owner.resolveNativeProvider(
      { sourceRef, tokenServiceInstanceId },
      t.signal,
    );
    assert.deepEqual(
      { workspaceId: custody.workspaceId, providerId: custody.id },
      { workspaceId, providerId: provider.id },
    );
    assert.equal((await client.listProviders(workspace, t.signal)).length, 1);

    // The management identity can inspect the exact Provider but lacks material export authority.
    await assert.rejects(
      client.getProviderCredential(workspace, name, nativeEnvironment, t.signal),
      {
        grpcStatus: 7,
      },
    );
    await assert.rejects(
      owner.resolveCredential({ sourceRef, tokenServiceInstanceId }, t.signal),
      /requires operatorTls/,
    );
    // A second controller opens the same store with the separate operator identity.
    const operator = await connect({
      certificatePath: required("OPERATOR_CERT_FILE"),
      privateKeyPath: required("OPERATOR_KEY_FILE"),
    });
    t.after(() => operator.backend.client.close());
    operator.occSecretStorage.addNamespace(namespaceId);
    const verifier = operator.backend.client.credentialClientForNamespace(workspace);
    const readNativeValue = async () =>
      (await verifier.getProviderCredential(workspace, name, nativeEnvironment, t.signal)).value;
    assert.ok(
      (await readNativeValue()) === original,
      "The native Provider must contain the enrolled key.",
    );

    // Both controllers authorize the same caller and Source. Only the operator can supply
    // the bot credential to Slack. Capture that outbound request without contacting Slack.
    const bot = `xoxb-${randomUUID()}`;
    const enrolled = await inject("POST", base, {
      name: "Directory bot",
      type: "static",
      secret: bot,
    });
    assert.equal(enrolled.statusCode, 201);
    const sourceId: string = enrolled.json().data.id;
    const calls: string[] = [];
    const slack = new SlackChannelDriver(async (url, init) => {
      const path = new URL(url instanceof Request ? url.url : url).pathname;
      calls.push(path);
      assert.ok(new Headers(init?.headers).get("authorization") === `Bearer ${bot}`);
      return Response.json(
        path === "/api/auth.test"
          ? { ok: true, bot_id: "BBOT", team_id: "TTEAM" }
          : { ok: true, channels: [{ id: "CONE", name: "example" }] },
      );
    });
    for (const { controller: target, computeId } of [management, operator]) {
      target.selectDriver("compute", computeId);
      target.installChannelDrivers([{ provider: "slack", driver: slack }]);
    }
    const lookup = `/namespaces/${namespaceId}/channel-directory/lookup`;
    const query = { provider: "slack", sourceId, kind: "channels", query: "example" };
    assert.equal((await inject("POST", lookup, query)).statusCode, 409);
    assert.deepEqual(calls, []);
    const found = await operator.inject("POST", lookup, query);
    assert.equal(found.statusCode, 200);
    assert.deepEqual(found.json().data.candidates, [{ id: "CONE", name: "example" }]);
    assert.deepEqual(calls, ["/api/auth.test", "/api/conversations.list"]);
    assert.equal((await inject("DELETE", `${base}/${sourceId}`)).statusCode, 204);

    const account = { email: `b3-reader-${randomUUID()}@example.test`, password: randomUUID() };
    const createdAccount = await inject("POST", "/api/auth/accounts", {
      name: "Source reader",
      ...account,
    });
    assert.equal(createdAccount.statusCode, 201, createdAccount.body);
    const readerId: string = createdAccount.json().data.principalId;
    const role = await inject("POST", `/namespaces/${namespaceId}/iam/roles`, {
      name: "Exact Source reader",
      permissions: [{ action: "read", resourceKind: "credential_source" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const grant = await inject("POST", `/namespaces/${namespaceId}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: readerId,
      roleId: role.json().data.id,
      resourceKind: "credential_source",
      resourceId: sourceRef.id,
    });
    assert.equal(grant.statusCode, 201, grant.body);
    const requestAsReader = await createAuthenticatedControllerRequest(app, account);
    const read = await requestAsReader("GET", sourcePath);
    assert.equal(read.status, 200);
    assert.equal(read.data.id, sourceRef.id);
    assert.equal(read.data.type, "static");
    assert.equal(read.data.state, "ready");
    assert.equal(read.data.config.provider_preset, "openai");
    assert.ok(
      ["secret", "secrets", "ownerCapability", "backendRef"].every(
        (field) => !Object.hasOwn(read.data, field),
      ),
      "A reader receives public Source metadata without custody fields.",
    );
    const denied = await requestAsReader("PATCH", sourcePath, { secret: deniedValue });
    assert.equal(denied.status, 403);
    assert.ok(
      (await readNativeValue()) === original,
      "A denied update must leave native custody untouched.",
    );
    assert.equal(
      (await client.getProvider(workspace, name, t.signal))?.resourceVersion,
      provider.resourceVersion,
    );
    const denialAudit = await pool.query(
      `SELECT kind, outcome FROM occ.audit_events
       WHERE action = 'openclaw.credential_sources.update' AND resource_id = $1 AND actor_id = $2`,
      [sourceRef.id, readerId],
    );
    assert.deepEqual(denialAudit.rows, [{ kind: "authorization_denial", outcome: "denied" }]);

    for (const [rejectedSecret, expectedMessage] of [
      [oversized, defaultInputErrorMessage],
      [`${shortReplacement}\n`, lineBreakErrorMessage],
      [`${shortReplacement}\r`, lineBreakErrorMessage],
    ]) {
      const rejectedUpdate = await inject("PATCH", sourcePath, { secret: rejectedSecret });
      assert.equal(rejectedUpdate.statusCode, 400, rejectedUpdate.body);
      assert.equal(rejectedUpdate.json().error.code, "INVALID_REQUEST");
      assert.equal(rejectedUpdate.json().error.message, expectedMessage);
    }
    assert.equal(
      (await client.getProvider(workspace, name, t.signal))?.resourceVersion,
      provider.resourceVersion,
    );
    assert.ok(
      (await readNativeValue()) === original,
      "A rejected replacement must leave native custody untouched.",
    );

    const updated = await inject("PATCH", sourcePath, { secret: replacement });
    assert.equal(updated.statusCode, 200, updated.body);
    const updatedProvider = await client.getProvider(workspace, name, t.signal);
    assert.ok(updatedProvider);
    assert.equal(updatedProvider.id, provider.id);
    assert.notEqual(updatedProvider.resourceVersion, provider.resourceVersion);
    assert.ok(
      (await readNativeValue()) === replacement,
      "The same native Provider must contain the replacement.",
    );

    // A usable credential can only be read from the Gateway. PostgreSQL holds exact identity
    // metadata and the selected OCC Secret transport has accepted no material writes.
    const updatedSource = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
    );
    assert.ok(updatedSource);
    assert.equal(updatedSource.ownerCapability, "token_service");
    assert.equal(updatedSource.tokenServiceInstanceId, tokenServiceInstanceId);
    assert.deepEqual(updatedSource.backendRef, { workspaceId, providerId: provider.id });
    assert.equal(Object.hasOwn(updatedSource, "secrets"), false);
    const persistent = await pool.query(
      `SELECT to_jsonb(s) AS source,
              (SELECT jsonb_agg(details) FROM occ.audit_events WHERE resource_id = $2) AS audit
       FROM occ.credential_sources s WHERE namespace_id = $1 AND id = $2`,
      [namespaceId, sourceRef.id],
    );
    assert.equal(persistent.rowCount, 1);
    const observed = JSON.stringify([persistent.rows, read, denied, created.body, updated.body]);
    for (const value of [original, deniedValue, replacement]) {
      assert.ok(
        !observed.includes(value),
        "Source metadata, HTTP responses, and audit must omit material.",
      );
    }
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);
    assert.equal(occSecretStorage.secrets.size, 0);

    // Custody does not depend on an OpenAI preset or the consumer's projection. A PAT and an
    // unclassified static secret each get their own authoritative Provider and native alias.
    const environments = new Set([nativeEnvironment]);
    const template = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "Static Plugin credential",
      mode: "static",
      destinations: [{ method: "GET", host: "api.example.test", port: 443, path: "/v1/**" }],
    });
    assert.equal(template.statusCode, 201, template.body);
    const templateId: string = template.json().data.id;
    for (const input of [
      { config: {} },
      { config: { provider_preset: "codex-pat" } },
      { connectionTemplateId: templateId },
    ]) {
      const material = randomUUID();
      const result = await inject("POST", base, {
        name: "Generic static credential",
        type: "static",
        ...input,
        secret: material,
      });
      assert.equal(result.statusCode, 201, result.body);
      const id: string = result.json().data.id;
      if ("connectionTemplateId" in input) {
        const readSource = await inject("GET", `${base}/${id}`);
        assert.equal(readSource.statusCode, 200, readSource.body);
        assert.equal(readSource.json().data.connectionTemplateId, templateId);
      }
      const nativeName = openShellProviderName(id);
      const nativeProfile = await client.getProviderProfile(workspace, nativeName, t.signal);
      const nativeAlias = credentialEnvironment(nativeProfile);
      assert.match(nativeAlias, /^OCE_SOURCE_[A-F0-9]+$/);
      assert.ok(
        !environments.has(nativeAlias),
        "Distinct Sources require distinct native aliases.",
      );
      environments.add(nativeAlias);
      assert.equal(
        (await verifier.getProviderCredential(workspace, nativeName, nativeAlias, t.signal)).value,
        material,
      );
      assert.equal((await inject("DELETE", `${base}/${id}`)).statusCode, 204);
      assert.equal(await client.getProvider(workspace, nativeName, t.signal), undefined);
    }
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);

    // Seed a Source created by the earlier preview: exact ownership is unchanged, but its
    // profile exported OPENAI_API_KEY directly. It must be withdrawable and deletable without
    // allowing that obsolete format to be used for new delivery or updates.
    const oldId = `cs_${randomUUID()}`;
    const oldRef = { kind: "credential_source", id: oldId, namespaceId } as const;
    const oldName = openShellProviderName(oldId);
    const labels = {
      [MANAGED_BY_LABEL]: MANAGED_BY,
      [SOURCE_ID_LABEL]: oldId,
      "openclaw.dev/namespace-id": namespaceId,
      "openclaw.dev/token-service": owner.id,
    };
    await client.importProviderProfile(
      workspace,
      openShellStaticBearerProfile({
        id: oldName,
        displayName: "OpenClaw Enterprise static credential",
        environment: "OPENAI_API_KEY",
        annotations: labels,
      }),
      t.signal,
    );
    const oldProvider = await client.createProvider(
      {
        workspace,
        name: oldName,
        type: oldName,
        labels,
        credentials: { OPENAI_API_KEY: randomUUID() },
      },
      t.signal,
    );
    assert.ok(oldProvider.id);
    const oldProviderId = oldProvider.id;
    await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id: oldId,
        namespaceId,
        name: "Earlier preview Source",
        type: "static",
        ownerCapability: "token_service",
        tokenServiceInstanceId,
        state: "ready",
        config: { provider_preset: "openai" },
        backendRef: { workspaceId, providerId: oldProviderId },
        createdAt: new Date().toISOString(),
      }),
    );
    await assert.rejects(
      owner.resolveNativeProvider({ sourceRef: oldRef, tokenServiceInstanceId }, t.signal),
      /unsupported credential format/,
    );
    assert.equal(
      (
        await owner.resolveNativeProvider(
          { sourceRef: oldRef, tokenServiceInstanceId },
          t.signal,
          "withdrawal",
        )
      ).id,
      oldProviderId,
    );
    const oldDeleted = await inject("DELETE", `${base}/${oldId}`);
    assert.equal(oldDeleted.statusCode, 204, oldDeleted.body);
    assert.equal(await client.getProviderProfile(workspace, oldName, t.signal), undefined);

    const deleted = await inject("DELETE", sourcePath);
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.equal(await client.getProvider(workspace, name, t.signal), undefined);
    assert.equal(await client.getProviderProfile(workspace, name, t.signal), undefined);
    assert.equal(
      await state.read((view) =>
        view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
      ),
      undefined,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM occ.iam_access_bindings WHERE namespace_id = $1 AND resource_id = $2",
          [namespaceId, sourceRef.id],
        )
      ).rows[0].count,
      0,
    );
  },
);
