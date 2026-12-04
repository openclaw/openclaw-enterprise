import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { admitGitHubAppSourceScope } from "../../apps/controller/src/drivers/credential-service/github-app-source.ts";
import { OpenShellCredentialServiceDriver } from "../../apps/controller/src/drivers/credential-service/openshell/driver.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
} from "../../packages/occ/src/index.ts";
import {
  fixtureAppId,
  fixtureInstallationId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { startOpenShellGitHubIssuer } from "../helpers/openshell-github-app-issuer.ts";
import {
  checkWorkspaceMembership,
  createPostgresOpenShellCredentialService,
} from "../helpers/postgres-openshell-credential-service.ts";

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_RENEWABLE === "1"
      ? false
      : "requires a disposable PostgreSQL database, exclusive loopback OpenShell Gateway and controlled HTTPS issuer",
  timeout: 120_000,
};

async function createFixture(t: TestContext, startGitHubIssuer = startOpenShellGitHubIssuer) {
  const fixture = await createPostgresOpenShellCredentialService(t, {
    operatorTls: true,
    startGitHubIssuer,
  });
  const { github, client, verifier } = fixture;
  assert.ok(github);
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  assert.ok(verifier instanceof GrpcOpenShellGatewayClient);
  // The issuer verifies signatures before and after rotation. Configured Git
  // must work even when the Gateway refuses to export Workspace Secrets.
  const operator = fixture.backend.client.credentialClientForNamespace(fixture.workspace);
  assert.ok(operator instanceof GrpcOpenShellGatewayClient);
  const reveal = t.mock.method(operator, "revealSecret", () =>
    assert.fail("GitHub App custody tried to read the stored signing key"),
  );
  t.after(() => assert.equal(reveal.mock.callCount(), 0));
  return { ...fixture, github, client, verifier };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function appInput({ github, namespaceId }: Fixture) {
  return {
    kind: "github-app" as const,
    namespaceId,
    displayName: "Controlled GitHub App",
    appId: fixtureAppId,
    privateKey: github.github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

async function registerApp(t: TestContext, fixture: Fixture) {
  const { client, inject, namespaceId } = fixture;
  const input = appInput(fixture);
  const endpoint = `${fixture.github.issuerOptions.apiOrigin}/app/installations/${fixtureInstallationId}/access_tokens`;
  const catalog = await inject("GET", "/credential-clients");
  const registration = catalog.json().meta.githubAppRegistration;
  assert.deepEqual(registration, { appId: fixtureAppId, tokenUrl: endpoint });
  const creation = t.mock.method(client, "createSecret");
  const registered = await inject("POST", "/credential-clients", {
    ...input,
    expectedTokenUrl: registration.tokenUrl,
  });
  creation.mock.restore();
  assert.equal(registered.statusCode, 201, "Register the verified App signing key");
  assert.ok(!registered.body.includes("PRIVATE KEY") && !registered.body.includes("backendRef"));
  const secret = await creation.mock.calls[0]?.result;
  assert.ok(secret);
  assert.deepEqual(registered.json().data.allowedTokenUrls, [endpoint]);
  assert.deepEqual(secret.allowedEndpoints, [endpoint]);
  const clientId: string = registered.json().data.id;
  return {
    clientId,
    clientPath: `/credential-clients/${clientId}`,
    secret,
    base: `/namespaces/${namespaceId}/credential-sources`,
    selected: {
      name: "Controlled GitHub installation",
      type: "github-app-installation",
      clientId,
      repositoryRefs: ["selected"],
    },
  };
}

test(
  "OpenShell rejects unverified and replaced GitHub signing keys before publishing a Source",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { client, controller, inject, workspace } = fixture;
    const { github } = fixture.github;
    const app = appInput(fixture);
    const creation = t.mock.method(client, "createSecret");
    github.setAppIdentityId(Number(fixtureAppId) + 1);
    const refusedKey = await inject("POST", "/credential-clients", app);
    creation.mock.restore();
    assert.ok(refusedKey.statusCode >= 400 && refusedKey.statusCode < 500);
    assert.equal(creation.mock.callCount(), 0);
    github.setAppIdentityId(Number(fixtureAppId));

    const { clientPath, secret, base, selected } = await registerApp(t, fixture);
    // Padding preserves a valid PEM. Reject it before asking GitHub to verify the key.
    const requests = github.trace.length;
    const oversized = await inject("POST", clientPath + "/rotate", {
      kind: "github-app",
      privateKey: app.privateKey.padEnd(8193, "\n"),
    });
    assert.equal(github.trace.length, requests);
    assert.equal(oversized.statusCode, 400);
    assert.match(oversized.body, /8,192 UTF-8 bytes/);
    assert.ok(!oversized.body.includes("PRIVATE KEY"));
    const wrong = await inject("POST", clientPath + "/rotate", {
      kind: "github-app",
      privateKey: sharedRsaPrivateKeyPem("wrong-app-key").toString(),
    });
    assert.ok(wrong.statusCode >= 400);
    assert.ok(!wrong.body.includes("PRIVATE KEY"));
    const noId = await inject("POST", base, { ...selected, repositoryRefs: ["name-only"] });
    assert.equal(noId.statusCode, 400, noId.body);
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);

    // The replacement has the same name, labels and valid key. Only its identity changed.
    await client.deleteSecret(workspace, secret.name, t.signal);
    const replacement = await client.createSecret(
      workspace,
      secret.name,
      app.privateKey,
      secret.allowedEndpoints,
      secret.labels,
      t.signal,
    );
    assert.notEqual(replacement.id, secret.id);
    const before = github.trace.length;
    const rejected = await inject("POST", base, selected);
    assert.equal(rejected.statusCode, 409);
    assert.equal(github.trace.length, before);
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);

    await client.deleteSecret(workspace, replacement.name, t.signal);
    assert.equal((await inject("DELETE", clientPath)).statusCode, 204);
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
  },
);

test(
  "OpenShell mints and renews a finite GitHub installation token with a shared Workspace signing key",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const {
      owner,
      client,
      inject,
      state,
      namespaceId,
      workspace,
      workspaceId,
      verifier,
      controller,
      occSecretStorage,
      github: issuer,
    } = fixture;
    const { github } = issuer;
    const { clientId, clientPath, secret, base, selected } = await registerApp(t, fixture);
    const secretName = secret.name;
    const enrolled = await inject("POST", base, selected);
    assert.equal(enrolled.statusCode, 201, "Enroll the GitHub Source against the native issuer");
    const sourceId: string = enrolled.json().data.id;
    const sourcePath = `${base}/${sourceId}`;
    const providerName = openShellProviderName(sourceId);
    const provider = await client.getProvider(workspace, providerName, t.signal);
    assert.ok(provider?.id);
    const status = await client.getProviderRefreshStatus(
      workspace,
      providerName,
      "GITHUB_TOKEN",
      t.signal,
    );
    assert.equal(status?.strategy, "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_GITHUB_APP_INSTALLATION");
    const records = await state.read(async (view) => ({
      client: await view.credentialClients.find(clientId),
      source: await view.credentialSources.findCredentialSource(namespaceId, sourceId),
    }));
    assert.deepEqual(records.client?.backendRef, { workspaceId, secretId: secret.id });
    assert.ok(
      records.source?.ownerCapability === "credential_service" &&
        records.source.type === "github-app-installation",
    );
    assert.equal(records.source.backendRef?.workspace, workspace);
    assert.equal(records.source.backendRef?.workspaceId, workspaceId);
    assert.equal(records.source.backendRef?.providerId, provider.id);
    // A JavaScript caller cannot pass an App receipt to the OAuth secret resolver.
    await assert.rejects(
      Reflect.apply(owner.resolveClientSecret, owner, [records.client, t.signal]),
      /does not match its original OpenShell Workspace or Secret/,
    );
    const instance = {
      sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
      credentialServiceInstanceId: records.source.credentialServiceInstanceId,
    } as const;
    await checkWorkspaceMembership(t, fixture, instance);
    const saved = JSON.stringify(records);
    assert.ok(!saved.includes("PRIVATE KEY") && !saved.includes("fixture_access_"));
    assert.equal((await inject("DELETE", clientPath)).statusCode, 409);

    // Check the stored token against the independent issuer at both repository boundaries.
    async function proveIssuedToken() {
      const { value, expirationTime } = await verifier.getProviderCredential(
        workspace,
        providerName,
        "GITHUB_TOKEN",
        t.signal,
      );
      assert.ok(expirationTime && Date.parse(expirationTime) > Date.now());
      return issuer.verifyToken(value);
    }
    const before = await proveIssuedToken();
    // Reject the old signing key at the issuer. A successful next mint proves OpenShell
    // picked up the replacement Workspace Secret through the original grant.
    const newKey = "native-github-app-replacement";
    github.setAppPublicKey(sharedRsaKeyPair(newKey).publicKey);
    const replacement = await inject("POST", `${clientPath}/rotate`, {
      kind: "github-app",
      privateKey: sharedRsaPrivateKeyPem(newKey).toString(),
    });
    assert.equal(replacement.statusCode, 200, "Replace the verified signing key in place");
    assert.equal((await client.getSecret(workspace, secretName, t.signal))?.id, secret.id);
    assert.equal(await proveIssuedToken(), before);
    issuer.returnShortLivedToken(true);
    const rotated = await inject("POST", `${sourcePath}/rotate`);
    issuer.returnShortLivedToken(false);
    assert.equal(rotated.statusCode, 200, rotated.body);
    const manual = await proveIssuedToken();
    assert.ok(manual > before);
    await waitFor(
      "Gateway renewal without OCC maintenance",
      async () => {
        const status = await client.getProviderRefreshStatus(
          workspace,
          providerName,
          "GITHUB_TOKEN",
          t.signal,
        );
        if (!status?.expirationTime || Date.parse(status.expirationTime) < Date.now() + 600_000) {
          return undefined;
        }
        return (await proveIssuedToken()) > manual ? true : undefined;
      },
      { timeoutMs: 90_000, intervalMs: 500 },
    );
    assert.equal((await client.getProvider(workspace, providerName, t.signal))?.id, provider.id);
    assert.equal((await inject("DELETE", sourcePath)).statusCode, 204);
    assert.equal(await client.getProvider(workspace, providerName, t.signal), undefined);
    assert.equal(await client.getProviderProfile(workspace, providerName, t.signal), undefined);
    assert.equal((await inject("DELETE", clientPath)).statusCode, 204);
    // Client deletion schedules durable cleanup. Run the same sweep as the Worker.
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
    assert.equal(await client.getSecret(workspace, secretName, t.signal), undefined);
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);
    assert.equal(occSecretStorage.secrets.size, 0);
    assert.deepEqual(github.errors, []);
  },
);

test(
  "OpenShell registers a GitHub App before the Namespace has repository access",
  options,
  async (t) => {
    const fixture = await createFixture(t, async (t, namespaceId) => {
      const issuer = await startOpenShellGitHubIssuer(t, namespaceId);
      return {
        ...issuer,
        registry: validateGitHubRepositoryRegistry({ ...issuer.registry, repositories: [] }),
      };
    });
    const { inject, client, workspace, github: issuer, controller } = fixture;
    const { clientPath, base, selected } = await registerApp(t, fixture);

    // Neither an unlisted repository nor an empty selection can authorize an installation token.
    for (const repositoryRefs of [["selected"], []]) {
      const denied = await inject("POST", base, { ...selected, repositoryRefs });
      assert.equal(denied.statusCode, 400, denied.body);
    }
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);
    assert.deepEqual(
      issuer.github.trace.map(({ method, target }) => `${method} ${target}`),
      ["GET /app"],
    );
    assert.equal((await inject("DELETE", clientPath)).statusCode, 204);
    await controller.cleanupCredentialClients();
  },
);

test(
  "GitHub registration pins the configured installation through rotation and registry changes",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { github, inject, client, workspace, namespaceId, backend, controller, owner, state } =
      fixture;
    const app = appInput(fixture);
    const origin = github.issuerOptions.apiOrigin;
    const tokenUrl = `${origin}/app/installations/${fixtureInstallationId}/access_tokens`;
    const other = origin + "/app/installations/9999999/access_tokens";
    const before = github.github.trace.length;
    assert.equal(
      (await inject("POST", "/credential-clients", { ...app, allowedTokenUrls: [other] }))
        .statusCode,
      400,
    );
    assert.equal(
      (await inject("POST", "/credential-clients", { ...app, expectedTokenUrl: other })).statusCode,
      409,
    );
    assert.equal(
      (await inject("POST", "/credential-clients", { ...app, appId: "987654" })).statusCode,
      409,
    );
    assert.equal(github.github.trace.length, before);
    const { clientId } = await registerApp(t, fixture);
    const rotated = await inject("POST", `/credential-clients/${clientId}/rotate`, {
      kind: "github-app",
      privateKey: app.privateKey,
    });
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.deepEqual(rotated.json().data.allowedTokenUrls, [tokenUrl]);

    // Reload the same store with a different registry installation. Existing keys stay pinned.
    const githubApp = {
      registry: { ...github.registry, githubInstallationId: "9999999" },
      repositoryNetworkPolicyCeiling: github.repositoryNetworkPolicyCeiling,
    };
    const changed = new OpenShellCredentialServiceDriver({
      driverId: owner.id,
      credentialServiceInstanceId: controller.currentCredentialServiceInstanceId(),
      backend,
      storeIdentity: await OpenShellCredentialServiceDriver.readStoreIdentity(backend, t.signal),
      state,
      resolveNamespace: async (namespace) => ({ ...namespace, name: workspace }),
      githubAppIssuerOptions: github.issuerOptions,
      githubApp,
    });
    await assert.rejects(
      changed.createSource(
        {
          namespaceId,
          name: "Unapproved installation",
          type: "github-app-installation",
          credentialClientId: clientId,
          scope: admitGitHubAppSourceScope(githubApp, namespaceId, ["selected"]),
          deployment: false,
        },
        t.signal,
      ),
      /allows this installation access token URL/,
    );
    assert.equal(github.github.issuesOfTokens.length, 0);
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);
    assert.equal((await inject("DELETE", "/credential-clients/" + clientId)).statusCode, 204);
    await fixture.controller.cleanupCredentialClients();
  },
);

test(
  "OCC retries automatic retirement, preserving manual Sources and the shared signing key",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { inject, controller, owner, workspace, namespaceId, client, pool } = fixture;
    const { selected, secret, base } = await registerApp(t, fixture);
    const manual = await inject("POST", base, selected);
    assert.equal(manual.statusCode, 201, manual.body);
    const manualId = manual.json().data.id;
    const pending = await owner.createSource(
      {
        type: "github-app-installation",
        credentialClientId: selected.clientId,
        namespaceId,
        name: "Abandoned deployment",
        scope: { ...manual.json().data.scope, permissions: { metadata: "read", contents: "read" } },
        deployment: true,
      },
      t.signal,
    );
    const name = openShellProviderName(pending.id);
    // Make the deadline unambiguously past, even if the next sweep starts in this millisecond.
    const due = async () =>
      assert.equal(
        (
          await pool.query(
            "UPDATE occ.credential_sources SET git_cleanup_after='epoch' WHERE namespace_id=$1 AND git_cleanup_after IS NOT NULL",
            [namespaceId],
          )
        ).rowCount,
        1,
      );
    await controller.cleanupDeploymentSources();
    assert.ok(
      await client.getProvider(workspace, name, t.signal),
      "Admission has time to publish the revision",
    );
    await due();
    const unavailable = t.mock.method(client, "deleteProvider", async () => {
      throw new Error("offline");
    });
    await controller.cleanupDeploymentSources();
    assert.equal(unavailable.mock.callCount(), 1);
    unavailable.mock.restore();
    await due();
    await controller.cleanupDeploymentSources();
    assert.equal(await client.getProvider(workspace, name, t.signal), undefined);
    assert.equal(await client.getProviderProfile(workspace, name, t.signal), undefined);
    assert.equal((await inject("GET", base + "/" + pending.id)).statusCode, 404);
    assert.ok(await client.getProvider(workspace, openShellProviderName(manualId), t.signal));
    assert.equal((await client.getSecret(workspace, secret.name, t.signal))?.id, secret.id);
    assert.equal((await inject("DELETE", base + "/" + manualId)).statusCode, 204);
    assert.equal(
      (await inject("DELETE", "/credential-clients/" + selected.clientId)).statusCode,
      204,
    );
    await controller.cleanupCredentialClients();
  },
);

test(
  "OpenShell waits for retryable GitHub renewal and fails deployment when the installation needs repair",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { client, controller, github: issuer, inject, namespaceId, owner, workspace } = fixture;
    const { base, selected, clientPath } = await registerApp(t, fixture);
    const enrolled = await inject("POST", base, selected);
    assert.equal(enrolled.statusCode, 201, enrolled.body);
    const id = enrolled.json().data.id;
    const path = `${base}/${id}`;
    const instance = {
      sourceRef: { kind: "credential_source", namespaceId, id },
      credentialServiceInstanceId: controller.currentCredentialServiceInstanceId(),
    } as const;
    const provider = await owner.resolveNativeProvider(instance, t.signal);

    async function rejectRenewal(status: number, action: string, body?: string) {
      issuer.github.setIssueStatus(status, body);
      const result = await inject("POST", path + "/rotate");
      assert.equal(result.statusCode, 503, result.body);
      const refresh = await client.getProviderRefreshStatus(
        workspace,
        provider.name,
        "GITHUB_TOKEN",
        t.signal,
      );
      assert.equal(
        refresh?.recoveryAction,
        `PROVIDER_CREDENTIAL_REFRESH_RECOVERY_ACTION_${action}`,
      );
    }

    await rejectRenewal(503, "RETRY");
    await assert.rejects(owner.resolveNativeProvider(instance, t.signal), ActivationPendingError);
    await rejectRenewal(201, "INVESTIGATE", "{}");
    await assert.rejects(owner.resolveNativeProvider(instance, t.signal), ActivationPendingError);
    await rejectRenewal(404, "FIX_CONFIGURATION");
    await assert.rejects(owner.resolveNativeProvider(instance, t.signal), {
      name: CredentialDeploymentFailedError.name,
      code: "GITHUB_APP_CONFIGURATION_REQUIRED",
    });
    const withdrawn = await owner.resolveNativeProvider(instance, t.signal, "withdrawal");
    assert.equal(withdrawn.id, provider.id);

    issuer.github.setIssueStatus(201);
    const renewed = await inject("POST", path + "/rotate");
    assert.equal(renewed.statusCode, 200, renewed.body);
    assert.equal((await owner.resolveNativeProvider(instance, t.signal)).id, provider.id);
    assert.equal((await inject("DELETE", path)).statusCode, 204);
    assert.equal((await inject("DELETE", clientPath)).statusCode, 204);
    await controller.cleanupCredentialClients();
  },
);

test(
  "OCC recovers an interrupted initial mint without publishing the Source",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { client, workspace, controller, inject } = fixture;
    const { base, selected } = await registerApp(t, fixture);
    const original = client.configureProviderRefresh.bind(client);
    const lost = t.mock.method(
      client,
      "configureProviderRefresh",
      async (...args: Parameters<typeof original>) => {
        await original(...args);
        throw new Error("lost response");
      },
    );
    const failed = await inject("POST", base, selected);
    lost.mock.restore();
    assert.ok(failed.statusCode >= 400, failed.body);
    assert.equal((await client.listProviders(workspace, t.signal)).length, 1);
    await controller.cleanupDeploymentSources();
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);
    const retry = await inject("POST", base, selected);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal((await inject("DELETE", base + "/" + retry.json().data.id)).statusCode, 204);
    assert.equal(
      (await inject("DELETE", "/credential-clients/" + selected.clientId)).statusCode,
      204,
    );
    await controller.cleanupCredentialClients();
  },
);
