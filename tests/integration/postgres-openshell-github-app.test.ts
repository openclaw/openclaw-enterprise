import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { scheduleTokenServiceMaintenance } from "../../apps/controller/src/composition/token-service.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/drivers/sandbox/openshell-gateway-client.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell.ts";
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
import { createPostgresOpenShellTokenService } from "../helpers/postgres-openshell-token-service.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresOpenShellTokenService>>;

async function checkFailedEnrollment(
  t: TestContext,
  fixture: Fixture,
  base: string,
  selected: Readonly<{
    name: string;
    type: string;
    clientId: string;
    repositoryRefs: readonly string[];
  }>,
) {
  const { client, workspace, state, namespaceId, inject } = fixture;
  assert.ok(fixture.github);
  const { github } = fixture.github;
  // A rejected first mint must not leave a Source or a native Provider.
  const profiles = await client.listProviderProfiles(workspace, t.signal);
  github.setIssueStatus(422);
  const refused = await inject("POST", base, selected);
  assert.equal(refused.statusCode, 503, "A rejected first mint must fail enrollment");
  assert.ok(
    github.trace.some(
      ({ method, target }) =>
        method === "POST" && target === `/app/installations/${fixtureInstallationId}/access_tokens`,
    ),
  );
  assert.equal(github.issuesOfTokens.length, 0);
  assert.deepEqual(
    await state.read(({ credentialSources }) =>
      credentialSources.listCredentialSources(namespaceId),
    ),
    [],
  );
  assert.deepEqual(await client.listProviders(workspace, t.signal), []);
  assert.deepEqual(await client.listProviderProfiles(workspace, t.signal), profiles);
  github.setIssueStatus(201);

  // Fail the first read after Gateway creation. Only the exact confirmed
  // Provider and Profile may be removed before allowing another enrollment.
  const failedRead = t.mock.method(
    client,
    "getProvider",
    async () => {
      throw new Error("Private readback failure");
    },
    { times: 1 },
  );
  const interrupted = await inject("POST", base, selected);
  assert.equal(failedRead.mock.callCount(), 1);
  assert.equal(interrupted.statusCode, 503);
  assert.ok(!interrupted.body.includes("Private readback failure"));
  assert.deepEqual(await client.listProviders(workspace, t.signal), []);
  assert.deepEqual(await client.listProviderProfiles(workspace, t.signal), profiles);
  assert.deepEqual(
    await state.read(({ credentialSources }) =>
      credentialSources.listCredentialSources(namespaceId),
    ),
    [],
  );
  assert.ok(
    github.trace.some(
      ({ method, target }) => method === "DELETE" && target === "/installation/token",
    ),
  );
}

async function checkWorkspaceMembership(
  t: TestContext,
  fixture: Fixture,
  instance: Parameters<Fixture["owner"]["resolveNativeProvider"]>[0],
) {
  const { owner, client } = fixture;
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  await owner.resolveNativeProvider(instance, t.signal);
  const members = t.mock.method(client, "hasNoWorkspaceMembers", async () => false);
  await assert.rejects(
    owner.resolveNativeProvider(instance, t.signal),
    /exclusively managed Workspace/,
  );
  await assert.rejects(
    owner.resolveCredential(instance, t.signal),
    /exclusively managed Workspace/,
  );
  await owner.resolveNativeProvider(instance, t.signal, "withdrawal");
  members.mock.restore();
  // Recheck membership after the operator has read the credential.
  let checked = false;
  const unavailable = t.mock.method(client, "hasNoWorkspaceMembers", async () => {
    if (checked) {
      throw new Error("Membership read unavailable");
    }
    checked = true;
    return true;
  });
  await assert.rejects(owner.resolveCredential(instance, t.signal), /Membership read unavailable/);
  unavailable.mock.restore();
}

async function checkScheduledRenewal(
  t: TestContext,
  fixture: Fixture,
  providerName: string,
  manual: number,
) {
  const { client, workspace, createApp, controller, owner } = fixture;
  assert.ok(fixture.github);
  const { github } = fixture.github;
  // Observe the independent issuer while the regular API loop runs. A Source
  // resolution or explicit rotation here would mask a missing scheduler.
  const api = createApp(controller);
  api.addHook("onClose", scheduleTokenServiceMaintenance(api, owner));
  try {
    await api.ready();
    const scheduled = await waitFor(
      "API maintenance to renew the due installation token",
      () => github.issuesOfTokens.find(({ index }) => index > manual),
      { timeoutMs: 65_000, intervalMs: 250 },
    );
    await waitFor("native delivery to publish the new expiry", async () => {
      const updated = await client.getProvider(workspace, providerName, t.signal);
      const expiry = updated?.credentialExpirationTimes?.GITHUB_TOKEN;
      return expiry && Date.parse(expiry) > Date.now() + 600_000 ? true : undefined;
    });
    return scheduled.index;
  } finally {
    await api.close();
  }
}

async function retireDuringDelayedRenewal(t: TestContext, fixture: Fixture, sourcePath: string) {
  const { client, inject } = fixture;
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  // Simulate an accepted conditional renewal that outlives the request.
  // Release it inside retirement, after the version advance and before revoke.
  const update = client.updateProviderCredentialsConditionally.bind(client);
  let pending: Parameters<typeof update> | undefined;
  const hold = t.mock.method(
    client,
    "updateProviderCredentialsConditionally",
    async (...args: Parameters<typeof update>) => {
      pending = args;
      throw new Error("Renewal response was lost");
    },
  );
  assert.ok((await inject("POST", sourcePath + "/rotate")).statusCode >= 400);
  hold.mock.restore();
  assert.ok(pending);
  const [request, version] = pending;
  const advance = client.advanceProviderVersion.bind(client);
  let lateFailure: unknown;
  const release = t.mock.method(
    client,
    "advanceProviderVersion",
    async (...args: Parameters<typeof advance>) => {
      const result = await advance(...args);
      try {
        await update(request, version, t.signal);
      } catch (error) {
        lateFailure = error;
      }
      return result;
    },
  );
  assert.equal((await inject("DELETE", sourcePath)).statusCode, 204);
  release.mock.restore();
  assert.ok(lateFailure instanceof Error && "grpcStatus" in lateFailure);
  assert.equal(lateFailure.grpcStatus, 10);
}

test(
  "OpenShell mints and renews a finite GitHub installation token with a shared Workspace signing key",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_RENEWABLE === "1"
        ? false
        : "requires a disposable PostgreSQL database, exclusive loopback OpenShell Gateway and controlled HTTPS issuer",
    timeout: 120_000,
  },
  async (t) => {
    const fixture = await createPostgresOpenShellTokenService(t, {
      operatorTls: true,
      startGitHubIssuer: startOpenShellGitHubIssuer,
    });
    assert.ok(fixture.github);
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
    } = fixture;
    const issuer = fixture.github;
    const { github } = issuer;
    assert.ok(client.getProviderRefreshStatus && client.getSecret);
    const key = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.ok(client instanceof GrpcOpenShellGatewayClient);
    const creation = t.mock.method(client, "createSecret");
    const app = {
      kind: "github-app",
      namespaceId,
      displayName: "Controlled GitHub App",
      appId: fixtureAppId,
      privateKey: key,
    };
    github.setAppIdentityId(Number(fixtureAppId) + 1);
    const refusedKey = await inject("POST", "/credential-clients", app);
    assert.ok(refusedKey.statusCode >= 400 && refusedKey.statusCode < 500);
    assert.equal(creation.mock.callCount(), 0);
    github.setAppIdentityId(Number(fixtureAppId));
    const registered = await inject("POST", "/credential-clients", app);
    assert.equal(
      registered.statusCode,
      201,
      "Register the Namespace App with its verified signing key",
    );
    assert.ok(!registered.body.includes("PRIVATE KEY") && !registered.body.includes("backendRef"));
    const clientId: string = registered.json().data.id;
    const clientPath = `/credential-clients/${clientId}`;
    const base = `/namespaces/${namespaceId}/credential-sources`;
    const enrollment = {
      name: "Controlled GitHub installation",
      type: "github-app-installation",
      clientId,
    };
    const wrong = await inject("POST", clientPath + "/rotate", {
      kind: "github-app",
      privateKey: sharedRsaPrivateKeyPem("wrong-app-key").toString(),
    });
    assert.ok(wrong.statusCode >= 400);
    assert.ok(!wrong.body.includes("PRIVATE KEY"));
    const selected = { ...enrollment, repositoryRefs: ["selected"] };
    await checkFailedEnrollment(t, fixture, base, selected);
    const enrolled = await inject("POST", base, selected);
    assert.equal(enrolled.statusCode, 201, "Enroll the GitHub Source against the native issuer");
    const sourceId: string = enrolled.json().data.id;
    const sourcePath = `${base}/${sourceId}`;
    const providerName = openShellProviderName(sourceId);
    const provider = await client.getProvider(workspace, providerName, t.signal);
    assert.ok(provider?.id);
    // No Gateway job may sign with the App key. Each mint passes the checked issuer.
    assert.equal(
      await client.getProviderRefreshStatus(workspace, providerName, "GITHUB_TOKEN", t.signal),
      undefined,
    );
    const createdSecret = await creation.mock.calls[0]?.result;
    assert.ok(createdSecret);
    const secretName = createdSecret.name;
    creation.mock.restore();
    const secret = await client.getSecret(workspace, secretName, t.signal);
    assert.ok(secret);
    assert.deepEqual(secret.allowedEndpoints, []);
    const records = await state.read(async (view) => ({
      client: await view.credentialClients.find(clientId),
      source: await view.credentialSources.findCredentialSource(namespaceId, sourceId),
    }));
    assert.deepEqual(records.client?.backendRef, { workspaceId, secretId: secret.id });
    assert.ok(
      records.source?.ownerCapability === "token_service" &&
        records.source.type === "github-app-installation",
    );
    assert.equal(records.source.backendRef?.providerId, provider.id);
    // A JavaScript caller cannot pass an App receipt to the OAuth secret resolver.
    await assert.rejects(
      Reflect.apply(owner.resolveClientSecret, owner, [records.client, t.signal]),
      /does not match its original OpenShell Workspace or Secret/,
    );
    const instance = {
      sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
      tokenServiceInstanceId: records.source.tokenServiceInstanceId,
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
    const clean = await owner.maintainGitSources(4);
    assert.equal(clean.failed, false);
    assert.equal(await proveIssuedToken(), before);
    // The Gateway is real. Inject a stale attached recipient into the inventory
    // and verify the integrated owner refuses to issue or replace a credential.
    const recipient = {
      labels: {},
      serviceUrls: {},
      id: "stale",
      name: "stale",
      workspace,
      annotations: { "openclaw.dev/agent-id": "stale", "openclaw.dev/revision-id": "stale" },
      spec: { providers: [providerName] },
      configurationActivated: true,
      configurationAdmission: { state: 2, policy_hash: "a".repeat(64) },
    };
    const stale = t.mock.method(client, "listSandboxes", async () => [recipient]);
    const readStale = t.mock.method(client, "getSandbox", async () => recipient);
    const count = github.issuesOfTokens.length;
    const blocked = await inject("POST", sourcePath + "/rotate");
    stale.mock.restore();
    readStale.mock.restore();
    assert.equal(blocked.statusCode, 503);
    assert.equal(github.issuesOfTokens.length, count);
    assert.equal(await proveIssuedToken(), before);
    const beforeRejection = github.trace.length;
    issuer.returnBroaderScope(true);
    const wider = await inject("POST", sourcePath + "/rotate");
    assert.equal(wider.statusCode, 503);
    assert.ok(!wider.body.includes("fixture_access_") && !wider.body.includes(provider.id));
    assert.equal(await proveIssuedToken(), before);
    issuer.returnBroaderScope(false);
    assert.ok(
      github.trace
        .slice(beforeRejection)
        .some(({ method, target }) => method === "DELETE" && target === "/installation/token"),
      "The rejected candidate must be revoked.",
    );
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
    const scheduled = await checkScheduledRenewal(t, fixture, providerName, manual);
    assert.equal(await proveIssuedToken(), scheduled);
    assert.equal((await client.getProvider(workspace, providerName, t.signal))?.id, provider.id);
    await retireDuringDelayedRenewal(t, fixture, sourcePath);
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
