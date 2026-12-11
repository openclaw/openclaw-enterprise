import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { admitGitHubAppSourceScope } from "../../apps/controller/src/connections/github-app-enrollment.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import type { GitHubAppInstallation } from "../../packages/contracts/src/index.ts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  GitHubDiscoveryUnavailableError,
  type OpenClawController,
} from "../../packages/occ/src/index.ts";
import { repositoryRemovalWorkKey } from "../../packages/occ/src/repository-withdrawal.ts";
import {
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { checkEndpointRecovery } from "../helpers/openshell-github-endpoint-recovery.ts";
import { startOpenShellGitHubIssuer } from "../helpers/openshell-github-app-issuer.ts";
import {
  checkWorkspaceMembership,
  createPostgresOpenShellTokenService,
} from "../helpers/postgres-openshell-token-service.ts";

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_RENEWABLE === "1"
      ? false
      : "requires a disposable PostgreSQL database, exclusive loopback OpenShell Gateway and controlled HTTPS issuer",
  timeout: 120_000,
};
const endpointUpdates = process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_ENDPOINT_UPDATES === "1";
const revealDisabled = process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_EXPECT_REVEAL_DISABLED === "1";

async function createFixture(t: TestContext, startGitHubIssuer = startOpenShellGitHubIssuer) {
  const fixture = await createPostgresOpenShellTokenService(t, {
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

async function createDiscoveryFixture(t: TestContext) {
  const fixture = await createPostgresOpenShellTokenService(t, {
    operatorTls: true,
    startGitHubIssuer: startOpenShellGitHubIssuer,
    liveGitHub: true,
  });
  const { github, client, verifier } = fixture;
  assert.ok(github);
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  assert.ok(verifier instanceof GrpcOpenShellGatewayClient);
  return { ...fixture, github, client, verifier };
}

function appInput({ github, namespaceId }: Fixture) {
  return {
    kind: "github-app" as const,
    namespaceId,
    displayName: "Controlled GitHub App",
    appId: fixtureAppId,
    privateKey: github.github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

async function rejectConfiguredEnrollment(
  t: TestContext,
  { owner, controller, backend, state, workspace, github, namespaceId }: Fixture,
  clientId: string,
  githubInstallationId: string,
) {
  const githubApp = {
    registry: { ...github.registry, githubInstallationId },
    repositoryNetworkPolicyCeiling: github.repositoryNetworkPolicyCeiling,
  };
  const changed = new OpenShellTokenServiceDriver({
    driverId: owner.id,
    tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
    backend,
    storeIdentity: await OpenShellTokenServiceDriver.readStoreIdentity(backend, t.signal),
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
}

const otherRepositories = Array.from({ length: 20 }, (_, i) => ({
  repositoryId: String(100 + i),
  repository: `fixture/other-${i}`,
}));

async function checkWorkerDiscovery(
  t: TestContext,
  { createDiscoveryWorker, github, namespaceId, principal, state }: Fixture,
  id: string,
) {
  // Exercise the membership check used at activation, without scheduling an Agent.
  const check = (worker: OpenClawController) =>
    worker.verifyGitHubMembership(
      id,
      fixtureInstallationId,
      t.signal,
      principal.id,
      async (view) => {
        assert.equal((await view.namespaces.findNamespace(namespaceId))?.status, "ready");
      },
    );
  const policy = () =>
    state.read((view) => view.credentialClients.githubPolicy(id, fixtureInstallationId));
  const saved = await policy();
  const issuer = github.github;
  const requests = issuer.trace.length;
  const managementOnly = await createDiscoveryWorker({ mountOperatorTls: false });
  await assert.rejects(check(managementOnly), new GitHubDiscoveryUnavailableError("openshell"));
  assert.equal(issuer.trace.length, requests);
  assert.deepEqual(await policy(), saved);

  const worker = await createDiscoveryWorker({ mountOperatorTls: true });
  const issued = issuer.issuesOfTokens.length;
  assert.equal((await check(worker)).get(fixtureRepositoryId), fixtureRepository);
  assert.equal(issuer.issuesOfTokens.length, issued + 1);
  assert.equal(issuer.tokenState().at(-1)?.revoked, true);
}

async function enrollDiscoveredRepository(
  t: TestContext,
  fixture: Fixture,
  id: string,
  repos: string,
) {
  const { github, client, verifier, workspace, namespaceId, inject } = fixture;
  const issuer = github.github;
  const discovered = await inject("GET", repos);
  assert.equal(discovered.statusCode, 200, discovered.body);
  const { repositories, version } = discovered.json().data;
  assert.deepEqual(repositories[0], {
    repositoryId: fixtureRepositoryId,
    repository: fixtureRepository,
  });
  assert.equal(issuer.tokenState()[0]?.revoked, true);
  assert.deepEqual(await client.listProviders(workspace, t.signal), []);
  const grant = { namespaces: [{ namespaceId, access: "read" }] };
  const allowed = await inject("PUT", repos, {
    version,
    changes: [
      { ...repositories[0], ...grant },
      { ...repositories[1], ...grant },
    ],
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  await checkWorkerDiscovery(t, fixture, id);

  // Move the approved repository onto an already-read page and replace one
  // other entry. Both pages succeed with a stable total and no duplicate IDs.
  issuer.setRepositories([repositories[1], ...otherRepositories.slice(1), repositories[0]]);
  issuer.setRepositoriesAfterPage([
    repositories[0],
    repositories[1],
    ...otherRepositories.slice(2),
    { repositoryId: "200", repository: "fixture/new" },
  ]);
  const before = issuer.trace.length;
  const shifted = await inject("GET", repos);
  assert.equal(shifted.statusCode, 503, shifted.body);
  assert.ok(
    issuer.trace
      .slice(before)
      .some(({ target }) => target === `/repos/${fixtureRepository}/installation`),
    "confirm the missing repository directly before deciding whether to withdraw",
  );
  assert.equal(issuer.tokenState().at(-1)?.revoked, true);
  const retry = await inject("GET", repos);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json().data.repositories[0], repositories[0]);
  const approvedVersion: string = allowed.json().data.version;
  assert.equal(retry.json().data.version, approvedVersion);

  const base = `/namespaces/${namespaceId}/credential-sources`;
  const source = {
    name: "Discovered GitHub repository",
    type: "github-app-installation",
    clientId: id,
    installationId: fixtureInstallationId,
    repositoryRefs: [fixtureRepositoryId],
  };
  async function setGrant(version: string, namespaces: typeof grant.namespaces): Promise<string> {
    const saved = await inject("PUT", repos, {
      version,
      changes: [{ ...repositories[0], namespaces }],
    });
    assert.equal(saved.statusCode, 200, saved.body);
    return saved.json().data.version;
  }

  // Let PostgreSQL commit the pending Source, then remove and restore the same
  // grant before OCC enables independent OpenShell renewal. Only the policy
  // version can distinguish the stale review from a new request.
  let reapproved: string | undefined;
  const { state, controller } = fixture;
  const transact = state.transact.bind(state);
  const duringRegistration = t.mock.method(
    state,
    "transact",
    async (...args: Parameters<typeof transact>) => {
      const result = await transact(...args);
      const sources = await state.read((view) =>
        view.credentialSources.listCredentialSources(namespaceId),
      );
      if (sources.some((entry) => entry.state === "registering" && entry.name === source.name)) {
        duringRegistration.mock.restore();
        const removed = await setGrant(approvedVersion, []);
        reapproved = await setGrant(removed, grant.namespaces);
      }
      return result;
    },
  );
  const beforeRace = issuer.issuesOfTokens.length;
  const stale = await inject("POST", base, source);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.ok(
    reapproved && reapproved !== approvedVersion,
    "the grant changed twice during enrollment",
  );
  for (const issue of issuer.issuesOfTokens.slice(beforeRace)) {
    assert.deepEqual(issue.permissions, { metadata: "read" });
  }
  await controller.cleanupDeploymentSources();
  assert.deepEqual(await client.listProviders(workspace, t.signal), []);

  // A new request with the same selection can use the restored grant.
  const enrolled = await inject("POST", base, source);
  assert.equal(enrolled.statusCode, 201, enrolled.body);
  const sourceId: string = enrolled.json().data.id;
  const { value } = await verifier.getProviderCredential(
    workspace,
    openShellProviderName(sourceId),
    "GITHUB_TOKEN",
    t.signal,
  );
  await github.verifyToken(value, { metadata: "read", contents: "read" });

  // An explicit denial blocks new Namespace grants. Clearing it does not
  // restore the old grant. OCC must still refuse manual Source rotation.
  const denied = await inject("PUT", repos, {
    version: reapproved,
    installationLimits: [{ ...repositories[0], access: "none" }],
  });
  assert.equal(denied.statusCode, 200, denied.body);
  const saved = await inject("GET", repos + "?savedOnly=true");
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(
    saved
      .json()
      .data.limits.find((r: { repositoryId: string }) => r.repositoryId === fixtureRepositoryId),
    { ...repositories[0], installationLimit: "none", namespaces: [] },
  );
  const refused = await inject("PUT", repos, {
    version: denied.json().data.version,
    changes: [{ ...repositories[0], ...grant }],
  });
  assert.equal(refused.statusCode, 409, refused.body);
  const cleared = await inject("PUT", repos, {
    version: denied.json().data.version,
    installationLimits: [{ ...repositories[0], access: null }],
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  const issued = issuer.issuesOfTokens.length;
  const blocked = await inject("POST", base + "/" + sourceId + "/rotate");
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.equal(issuer.issuesOfTokens.length, issued);
  await setGrant(cleared.json().data.version, grant.namespaces);
  return sourceId;
}

async function checkPartialLoss(
  { github, inject, state, namespaceId }: Fixture,
  id: string,
  repos: string,
) {
  const issuer = github.github;
  // A malformed inventory proves no loss even if token cleanup fails.
  issuer.setRevokeStatus(503);
  issuer.setRepositories([...otherRepositories, otherRepositories[0]!]); // Duplicate ID on the last page.
  const incomplete = await inject("GET", repos);
  assert.equal(incomplete.statusCode, 503);
  assert.match(incomplete.body, /temporary GitHub token may remain valid/);
  const policy = () =>
    state.read((view) => view.credentialClients.githubPolicy(id, fixtureInstallationId));
  const assigned = async () => (await policy()).repositories.map((r) => r.repositoryId);
  assert.deepEqual(await assigned(), [fixtureRepositoryId, "74"]);

  // The first repository moved outside the installation. The second lookup
  // disconnects. Refuse enrollment but commit the first removal for the retry.
  issuer.setRevokeStatus(204);
  issuer.setRepositories([]);
  issuer.redirectRepository(fixtureRepository, fixtureRepositoryId);
  issuer.disconnectAfterMutation("GET", "/repos/fixture/other/installation");
  const before = issuer.trace.length;
  const refused = await inject("POST", `/namespaces/${namespaceId}/credential-sources`, {
    name: "Uncertain repository",
    type: "github-app-installation",
    clientId: id,
    installationId: fixtureInstallationId,
    repositoryRefs: ["74"],
  });
  assert.equal(refused.statusCode, 503, refused.body);
  const targets = issuer.trace.slice(before).map(({ target }) => target);
  assert.ok(targets.includes(`/repositories/${fixtureRepositoryId}`));
  assert.ok(!targets.includes(`/repositories/${fixtureRepositoryId}/installation`));
  assert.equal(issuer.tokenState().at(-1)?.revoked, true);
  assert.deepEqual(await assigned(), ["74"]);

  // The retry confirms the remaining removal. A failed revoke still needs attention.
  issuer.setRevokeStatus(503);
  const uncertain = await inject("GET", repos);
  assert.equal(uncertain.statusCode, 503);
  assert.match(uncertain.body, /temporary GitHub token may remain valid/);
  assert.ok(!uncertain.body.includes("fixture_access_"));
  assert.deepEqual((await policy()).repositories, []);
  const failures = await state.transact(async (unit) =>
    (await unit.audit.list()).filter(
      (event) =>
        event.action === "openclaw.credential_clients.github_app.discover" &&
        event.outcome === "failure" &&
        event.details?.credentialClientId === id &&
        event.details?.githubInstallationId === fixtureInstallationId,
    ),
  );
  assert.equal(
    failures.length,
    5,
    "the missing Worker certificate, page shift, partial loss and both cleanup failures are audited",
  );
}

async function registerDiscoveredApp(t: TestContext, fixture: Fixture) {
  const { client, inject, namespaceId } = fixture;
  const app = appInput(fixture);
  const creation = t.mock.method(client, "createSecret");
  const preview = await inject("POST", "/credential-clients/github-app/preview", {
    namespaceId,
    appId: app.appId,
    privateKey: app.privateKey,
  });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(creation.mock.callCount(), 0);
  const { installations } = preview.json().data;
  const saved = await inject("POST", "/credential-clients", {
    ...app,
    registrationId: randomUUID(),
    installations,
  });
  creation.mock.restore();
  assert.equal(saved.statusCode, 201, saved.body);
  const secret = await creation.mock.calls[0]?.result;
  assert.ok(secret);
  const id: string = saved.json().data.id;
  const path = "/credential-clients/" + id;
  return { app, installations, secret, id, path, approvals: path + "/github-app/installations" };
}

test(
  "OCC reviews GitHub installations independently of the Gateway endpoint update setting",
  options,
  async (t) => {
    const fixture = await createDiscoveryFixture(t);
    const {
      github,
      client,
      backend,
      workspace,
      namespaceId,
      inject,
      controller,
      occSecretStorage,
    } = fixture;
    const operator = backend.client.credentialClientForNamespace(workspace);
    assert.ok(operator instanceof GrpcOpenShellGatewayClient);
    const catalog = await inject("GET", "/credential-clients");
    assert.equal(catalog.statusCode, 200);
    assert.deepEqual(catalog.json().meta.githubAppScopes, ["namespace"]);
    assert.deepEqual(catalog.json().meta.githubDiscovery, {
      requiresSecretReveal: true,
      tokenUrlLimit: 16,
    });
    const issuer = github.github;
    issuer.installations.push({
      ...issuer.installations[0]!,
      id: 2345,
      target_id: 3,
      account: { id: 3, type: "Organization", login: "second-org" },
    });
    const { app, installations, secret, id, path, approvals } = await registerDiscoveredApp(
      t,
      fixture,
    );
    assert.deepEqual(
      secret.allowedEndpoints,
      [2345, fixtureInstallationId].map(
        (installationId) =>
          `${github.issuerOptions.apiOrigin}/app/installations/${installationId}/access_tokens`,
      ),
    );

    // An installation added after registration is discoverable, but its mint URL is absent.
    issuer.installations.push({
      ...issuer.installations[0]!,
      id: 998877,
      target_id: 2,
      account: { id: 2, type: "Organization", login: "another-org" },
    });
    const repos = approvals + "/" + fixtureInstallationId + "/repositories";
    const before = issuer.trace.length;
    const listed = await inject("GET", approvals);
    let manualSource: string | undefined;
    if (revealDisabled) {
      assert.equal(listed.statusCode, 503);
      assert.match(listed.body, /Secret reveal/);
      assert.equal((await inject("GET", repos)).statusCode, 503);
      assert.equal(issuer.trace.length, before);
    } else {
      assert.equal(listed.statusCode, 200, listed.body);
      const current = listed.json().data;
      assert.equal(current.installations.at(-1).accountLogin, "another-org");
      assert.deepEqual(new Set(current.approved), new Set(installations));
      const addition = await inject("PUT", approvals, {
        version: current.version,
        installations: current.installations,
      });
      if (endpointUpdates) {
        assert.equal(addition.statusCode, 200, addition.body);
        assert.equal(addition.json().data.installations.length, 3);
      } else {
        assert.equal(addition.statusCode, 503, addition.body);
        assert.match(addition.body, /endpoint updates/i);
        const retained = await inject("GET", approvals + "?savedOnly=true");
        assert.equal(retained.statusCode, 200, retained.body);
        assert.deepEqual(new Set(retained.json().data.approved), new Set(installations));
      }

      // Change the real resource version during the name-only read. The returned
      // key must be discarded before OCC sends any signed request to GitHub.
      const reveal = operator.revealSecret.bind(operator);
      const edited = await client.getSecret(workspace, secret.name, t.signal);
      assert.ok(edited);
      assert.equal(edited.allowedEndpoints.length, endpointUpdates ? 3 : 2);
      const race = t.mock.method(
        operator,
        "revealSecret",
        async (...args: Parameters<typeof reveal>) => {
          const result = await reveal(...args);
          await client.updateSecret(
            workspace,
            secret.name,
            app.privateKey,
            edited.resourceVersion,
            t.signal,
          );
          return result;
        },
      );
      const requests = issuer.trace.length;
      const raced = await inject("GET", approvals);
      race.mock.restore();
      assert.equal(race.mock.callCount(), 1);
      const changed = await client.getSecret(workspace, secret.name, t.signal);
      assert.ok(changed && changed.resourceVersion !== edited.resourceVersion);
      assert.equal(raced.statusCode, 503);
      assert.equal(issuer.trace.length, requests);

      manualSource = await enrollDiscoveredRepository(t, fixture, id, repos);
      await checkPartialLoss(fixture, id, repos);

      // A partial listing confirms one suspension before another account's
      // lookup disconnects. Neither that failure nor disabled endpoint updates
      // can undo the suspension or drop the unverified account.
      issuer.installations[1]!.suspended_at = new Date().toISOString();
      const omitted = issuer.installations.shift()!;
      issuer.disconnectAfterMutation("GET", `/app/installations/${omitted.id}`);
      const partial = await inject("GET", approvals);
      assert.equal(partial.statusCode, 503, partial.body);
      issuer.installations.unshift(omitted);
      const remaining = await inject("GET", approvals + "?savedOnly=true");
      assert.equal(remaining.statusCode, 200, remaining.body);
      assert.deepEqual(
        new Set(remaining.json().data.approved),
        new Set(
          endpointUpdates ? [installations[0], current.installations[2]] : [installations[0]],
        ),
      );
    }

    // Removal and supplied-key rotation remain possible even when reveal is disabled.
    const savedRepos = await inject("GET", repos + "?savedOnly=true");
    assert.equal(savedRepos.statusCode, 200, savedRepos.body);
    const local = await inject("GET", approvals + "?savedOnly=true");
    assert.equal(local.statusCode, 200, local.body);
    const removed = await inject("PUT", approvals, {
      version: local.json().data.version,
      installations: [],
    });
    assert.equal(removed.statusCode, endpointUpdates ? 200 : 503, removed.body);
    const withdrawn = await inject("GET", approvals + "?savedOnly=true");
    assert.equal(withdrawn.statusCode, 200, withdrawn.body);
    assert.deepEqual(withdrawn.json().data.approved, []);
    if (manualSource) {
      // Even a Gateway without endpoint updates can retire an existing renewal.
      const provider = openShellProviderName(manualSource);
      assert.equal(
        await client.getProviderRefreshStatus(workspace, provider, "GITHUB_TOKEN", t.signal),
        undefined,
      );
      const source = `/namespaces/${namespaceId}/credential-sources/${manualSource}`;
      assert.equal((await inject("POST", source + "/rotate")).statusCode, 409);
      assert.equal((await inject("DELETE", source)).statusCode, 204);
    }
    const replacement = "discovery-replacement";
    issuer.setAppPublicKey(sharedRsaKeyPair(replacement).publicKey);
    const rotated = await inject("POST", path + "/rotate", {
      kind: "github-app",
      privateKey: sharedRsaPrivateKeyPem(replacement).toString(),
    });
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.deepEqual(rotated.json().data.installations, []);
    if (listed.statusCode === 200) {
      const afterRotation = await inject("GET", approvals);
      assert.equal(afterRotation.statusCode, 200, afterRotation.body);
      assert.deepEqual(afterRotation.json().data.approved, []);
    }
    const stored = await client.getSecret(workspace, secret.name, t.signal);
    assert.equal(stored?.id, secret.id);
    assert.deepEqual(stored?.allowedEndpoints, endpointUpdates ? [] : secret.allowedEndpoints);
    // Switching to a matching configured registry must not restore a removed approval.
    const minted = issuer.issuesOfTokens.length;
    await rejectConfiguredEnrollment(t, fixture, id, fixtureInstallationId);
    assert.equal(issuer.issuesOfTokens.length, minted);
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);
    assert.equal((await inject("DELETE", path)).statusCode, 204);
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
    assert.equal(await client.getSecret(workspace, secret.name, t.signal), undefined);
    assert.deepEqual(issuer.errors, []);
  },
);

async function admitRepositoryReader(
  { inject, namespaceId, retainedSources, state, pool }: Fixture,
  githubAppClientId: string,
) {
  const base = `/namespaces/${namespaceId}`;
  const pair = { githubAppClientId, githubInstallationId: fixtureInstallationId };
  const options = await inject(
    "GET",
    `${base}/agents/repository-options?${new URLSearchParams(pair)}`,
  );
  assert.equal(options.statusCode, 200, options.body);
  const [selected] = options.json().data;
  assert.equal(selected.repositoryRef, fixtureRepositoryId);
  const model = await inject("POST", base + "/credential-sources", {
    name: "Synthetic model",
    type: "static",
    config: { provider_preset: "codex-pat" },
    secret: randomUUID(),
  });
  assert.equal(model.statusCode, 201, model.body);
  const modelId: string = model.json().data.id;
  retainedSources.push(modelId);
  const configuration = await inject("POST", base + "/configurations", {
    kind: "agent",
    values: createHarnessConfiguration("codex", "gpt-5"),
  });
  assert.equal(configuration.statusCode, 201, configuration.body);
  const agent = await inject("POST", base + "/agents", {
    name: "Reader",
    configurationId: configuration.json().data.id,
    executionMode: "dedicated",
    harnessAuth: { method: "credential_source", sourceId: modelId },
    credentialSources: [{ sourceId: modelId }],
    repositoryAccess: {
      ...pair,
      defaultProfile: "github-repository",
      repositories: [
        {
          repositoryRef: selected.repositoryRef,
          repository: selected.githubSelection.repository,
          review: selected.githubSelection.review,
          access: "read",
        },
      ],
    },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  // Stop at admission. The database trigger checks the reviewed Client, token URL,
  // repository and API permissions. No Worker or model is started.
  assert.equal((await pool.query("SELECT current_user")).rows[0].current_user, "occ_app");
  const agentId: string = agent.json().data.id;
  const admitted = await inject("POST", `${base}/agents/${agentId}/deploy`, {});
  assert.equal(admitted.statusCode, 202, admitted.body);
  const revision = await state.read((view) =>
    view.revisions.findRevision(namespaceId, agentId, admitted.json().data.id),
  );
  const binding = revision?.credentialDeployment?.bindings.find(
    ({ consumer }) => consumer.kind === "repository",
  );
  assert.ok(revision && binding);
  retainedSources.push(binding.sourceRef.id);
  assert.equal(
    revision.repositoryCredentials?.bindings[0]?.grant.providerInstanceId,
    githubAppClientId,
  );
  assert.ok(
    revision.credentialDeployment?.injectionPolicies.some(
      (p) =>
        p.bindingRef === "repository" && p.allowedRequests.some((r) => r.host === "api.github.com"),
    ),
  );
  return { revisionId: revision.id, sourceId: binding.sourceRef.id };
}

async function waitForRenewal(
  t: TestContext,
  { client, workspace }: Fixture,
  providerName: string,
) {
  await waitFor(
    "Gateway renewal without OCC maintenance",
    async () => {
      const status = await client.getProviderRefreshStatus(
        workspace,
        providerName,
        "GITHUB_TOKEN",
        t.signal,
      );
      return status?.expirationTime && Date.parse(status.expirationTime) > Date.now() + 600_000
        ? true
        : undefined;
    },
    { timeoutMs: 90_000, intervalMs: 500 },
  );
}

async function checkEndpointUpdates(t: TestContext) {
  const fixture = await createDiscoveryFixture(t);
  const { github, client, verifier, workspace, state, namespaceId, inject, retainedSecrets } =
    fixture;
  const issuer = github.github;
  const b = issuer.installations[0]!;
  issuer.installations[0] = {
    ...b,
    id: 2345,
    target_id: 3,
    account: { id: 3, type: "Organization", login: "first-org" },
  };
  const { id, secret, approvals } = await registerDiscoveredApp(t, fixture);
  retainedSecrets.push(secret);
  const repos = approvals + "/" + fixtureInstallationId + "/repositories";
  const endpoint = (installation: number) =>
    `${github.issuerOptions.apiOrigin}/app/installations/${installation}/access_tokens`;
  const check = async (...ids: number[]) => {
    const current = await client.getSecret(workspace, secret.name, t.signal);
    assert.equal(current?.id, secret.id);
    assert.deepEqual(current?.allowedEndpoints, ids.map(endpoint).sort());
    const saved = await inject("GET", approvals + "?savedOnly=true");
    assert.equal(saved.statusCode, 200, saved.body);
    const approved: GitHubAppInstallation[] = saved.json().data.approved;
    assert.deepEqual(approved.map((i) => i.tokenUrl).sort(), ids.map(endpoint).sort());
    return saved.json().data.version as string;
  };
  const put = async (version: string, installations: GitHubAppInstallation[], status = 200) => {
    const edited = await inject("PUT", approvals, { version, installations });
    assert.equal(edited.statusCode, status, edited.body);
    if (status === 200) {
      assert.equal(edited.json().data.id, id);
    }
  };
  // A newly installed account has no mint or repository access yet. A caller
  // cannot substitute a different URL even if it is on the same origin.
  issuer.installations.push(b);
  const version = await check(2345);
  const listed = await inject("GET", approvals);
  assert.equal(listed.statusCode, 200, listed.body);
  const installations: GitHubAppInstallation[] = listed.json().data.installations;
  const account = installations.find((i) => i.installationId === fixtureInstallationId);
  assert.ok(account);
  assert.equal((await inject("GET", repos)).statusCode, 409);
  await put(version, [{ ...account, tokenUrl: endpoint(99999) }], 409);
  assert.equal(await check(2345), version);
  await put(version, installations);
  await put(version, [], 409);
  await check(2345, b.id);

  const available = await inject("GET", repos);
  assert.equal(available.statusCode, 200, available.body);
  const grant = await inject("PUT", repos, {
    version: available.json().data.version,
    changes: [
      {
        repository: fixtureRepository,
        repositoryId: fixtureRepositoryId,
        namespaces: [{ namespaceId, access: "read" }],
      },
    ],
  });
  assert.equal(grant.statusCode, 200, grant.body);
  const { sourceId, revisionId } = await admitRepositoryReader(fixture, id);
  const provider = openShellProviderName(sourceId);
  const withdrawal = () =>
    state.read((view) => view.operations.findWork(repositoryRemovalWorkKey(revisionId)));
  const token = () => verifier.getProviderCredential(workspace, provider, "GITHUB_TOKEN", t.signal);
  const permissions = {
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
  };
  const initial = await github.verifyToken((await token()).value, permissions);

  // A's removal must not interrupt B's existing Provider or its independent renewal.
  await put(grant.json().data.version, [account]);
  const onlyB = await check(b.id);
  assert.equal((await inject("GET", approvals + "/2345/repositories")).statusCode, 409);
  assert.equal(await withdrawal(), undefined);
  github.returnShortLivedToken(true);
  await client.rotateProviderCredential(
    workspace,
    provider,
    "GITHUB_TOKEN",
    randomUUID(),
    t.signal,
  );
  github.returnShortLivedToken(false);
  const short = await github.verifyToken((await token()).value, permissions);
  assert.ok(short > initial);
  await waitForRenewal(t, fixture, provider);
  const issued = await token();
  const renewed = await github.verifyToken(issued.value, permissions);
  assert.ok(renewed > short);

  // Hold an enrollment request past its caller's failure. Removing and
  // reapproving B must prevent that old request from starting renewal.
  const configure = client.configureProviderRefresh.bind(client);
  const delayed = t.mock.method(
    client,
    "configureProviderRefresh",
    async (..._args: Parameters<typeof configure>) => {
      throw new Error("enrollment timed out");
    },
  );
  const interrupted = await inject("POST", `/namespaces/${namespaceId}/credential-sources`, {
    name: "Interrupted enrollment",
    type: "github-app-installation",
    clientId: id,
    installationId: fixtureInstallationId,
    repositoryRefs: [fixtureRepositoryId],
  });
  delayed.mock.restore();
  assert.ok(interrupted.statusCode >= 400, interrupted.body);
  assert.equal(delayed.mock.callCount(), 1);
  const [originalRequest] = delayed.mock.calls[0]!.arguments;

  // Empty means no future mint. The issuer still accepts the previously issued
  // token until expiry. Reapproval cannot restore the assignment or old renewal.
  await put(onlyB, []);
  await check();
  assert.ok(await withdrawal());
  const refresh = () =>
    client.getProviderRefreshStatus(workspace, provider, "GITHUB_TOKEN", t.signal);
  assert.equal(await refresh(), undefined);
  assert.equal(await github.verifyToken(issued.value, permissions), renewed);
  // The update limit counts endpoints, independently of which ones were
  // present at registration. Review 17 real candidates from the test issuer.
  const extra = Array.from({ length: 15 }, (_, index) => 7000 + index);
  for (const id of extra) {
    issuer.installations.push({
      ...b,
      id,
      target_id: id,
      account: { id, type: "Organization", login: `org-${id}` },
    });
  }
  const reviewed = await inject("GET", approvals);
  assert.equal(reviewed.statusCode, 200, reviewed.body);
  const candidates: GitHubAppInstallation[] = reviewed.json().data.installations;
  assert.equal(candidates.length, 17);
  await put(reviewed.json().data.version, candidates, 409);
  assert.equal(await check(), reviewed.json().data.version);
  await put(
    reviewed.json().data.version,
    candidates.filter((i) => i.installationId !== "2345"),
  );
  await check(b.id, ...extra);
  assert.equal(await refresh(), undefined);
  assert.ok(await withdrawal());
  const policy = await state.read((view) =>
    view.credentialClients.githubPolicy(id, fixtureInstallationId),
  );
  assert.deepEqual(policy.repositories, []);
  const before = issuer.issuesOfTokens.length;
  const denied = await inject(
    "POST",
    `/namespaces/${namespaceId}/credential-sources/${sourceId}/rotate`,
  );
  assert.equal(denied.statusCode, 409, denied.body);
  await assert.rejects(
    client.rotateProviderCredential(workspace, provider, "GITHUB_TOKEN", randomUUID(), t.signal),
    { grpcStatus: 5 },
  );
  assert.equal(await client.getProvider(workspace, originalRequest.provider, t.signal), undefined);
  await assert.rejects(configure(originalRequest, t.signal), { grpcStatus: 5 });
  assert.equal(issuer.issuesOfTokens.length, before);
  await fixture.controller.cleanupDeploymentSources();
  assert.deepEqual(issuer.errors, []);
}

if (endpointUpdates && !revealDisabled) {
  test(
    "OpenShell updates GitHub installations on one Client and withdraws old renewal before reapproval",
    options,
    checkEndpointUpdates,
  );
  test(
    "OpenShell reconciles GitHub endpoint changes after lost replies and database failures",
    options,
    checkEndpointRecovery,
  );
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
      records.source?.ownerCapability === "token_service" &&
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
    await waitForRenewal(t, fixture, providerName);
    assert.ok((await proveIssuedToken()) > manual);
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
    const { github, inject, client, workspace } = fixture;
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
    await rejectConfiguredEnrollment(t, fixture, clientId, "9999999");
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
      tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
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
