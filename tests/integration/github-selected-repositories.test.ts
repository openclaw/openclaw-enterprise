import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:https";
import test from "node:test";
import type { PrivateSecretRef, PrivateSecretStore } from "../../packages/contracts/src/index.ts";
import {
  CredentialDeliveryFailedError,
  InMemoryPlatformState,
  PostgresCommitOutcomeUnknownError,
} from "../../packages/occ/src/index.ts";
import {
  prepareProviderScope,
  providerRequestOptions,
} from "../../apps/controller/src/drivers/repo/github/access/provider-transport/request-options.ts";
import { validateInstallationTokenResponse } from "../../apps/controller/src/drivers/repo/github/access/installation-token-response.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { sharedRsaKeyPair } from "../fixtures/repository-credentials/shared-keys.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";

const grant = {
  id: "selected-grant",
  isolationId: "revision-a",
  appId: "10",
  installationId: "20",
  profile: "github-repository" as const,
  repositories: [
    { repositoryId: "101", repository: "team/a" },
    { repositoryId: "102", repository: "team/b" },
  ],
  permissions: { metadata: "read", contents: "write", pull_requests: "write" },
};

test("selected repository issuance sends every selected stable ID and explicit permissions", () => {
  const scope = prepareProviderScope("https://api.github.com", grant);
  const request = providerRequestOptions(scope, "issue", "fixture-jwt", undefined);
  assert.deepEqual(JSON.parse(request.body), {
    repository_ids: [101, 102],
    permissions: grant.permissions,
  });
  assert.equal(request.options.path, "/app/installations/20/access_tokens");
  for (const repositories of [
    [],
    [grant.repositories[0], grant.repositories[0]],
    [{ repositoryId: "0", repository: "team/a" }],
  ]) {
    assert.throws(
      () =>
        prepareProviderScope("https://api.github.com", { ...grant, repositories } as typeof grant),
      /invalid-github-repository-grant/,
    );
  }
});

test("provider issuance identity follows stable scope across separate Agent grants", () => {
  const origin = "https://api.github.com";
  const first = prepareProviderScope(origin, grant);
  const second = prepareProviderScope(origin, {
    ...grant,
    id: "independent-grant",
    isolationId: "revision-b",
    repositories: [...grant.repositories].reverse(),
    permissions: { pull_requests: "write", metadata: "read", contents: "write" },
  });
  assert.deepEqual(first.issuance, second.issuance);
  assert.deepEqual(
    providerRequestOptions(first, "issue", "fixture-jwt", undefined),
    providerRequestOptions(second, "issue", "fixture-jwt", undefined),
  );
  for (const scope of [
    prepareProviderScope("https://github.example.com", grant),
    prepareProviderScope(origin, { ...grant, appId: "11" }),
    prepareProviderScope(origin, { ...grant, installationId: "21" }),
    prepareProviderScope(origin, { ...grant, repositories: grant.repositories.slice(1) }),
    prepareProviderScope(origin, {
      ...grant,
      permissions: { ...grant.permissions, contents: "read" },
    }),
    prepareProviderScope(origin, {
      id: grant.id,
      isolationId: grant.isolationId,
      appId: grant.appId,
      installationId: grant.installationId,
      profile: "github-installation",
    }),
  ]) {
    assert.notDeepEqual(first.issuance, scope.issuance);
  }
});

test("selected repository response requires exact IDs, names and permissions and refuses broader credentials", () => {
  const now = Date.now();
  const packet = {
    token: "ghs_" + "a".repeat(36),
    expires_at: new Date(now + 3600000).toISOString(),
    repositories: [
      { id: 102, full_name: "TEAM/B" },
      { id: 101, full_name: "team/a" },
    ],
    permissions: grant.permissions,
  };
  const scope = prepareProviderScope("https://api.github.com", {
    ...grant,
    repositories: [...grant.repositories].reverse(),
  });
  assert.equal(
    providerRequestOptions(scope, "issue", "fixture-jwt", undefined).body,
    '{"repository_ids":[101,102],"permissions":{"contents":"write","metadata":"read","pull_requests":"write"}}',
  );
  const check = (candidate: Record<string, unknown>) =>
    validateInstallationTokenResponse(201, candidate, Buffer.from(packet.token), now, scope, 60000);
  assert.equal(check(packet).kind, "validated");
  assert.equal(check({ ...packet, repository_selection: "selected" }).kind, "validated");
  for (const candidate of [
    { ...packet, repository_selection: "all" },
    { ...packet, repositories: undefined },
    { ...packet, repositories: [packet.repositories[0]] },
    { ...packet, repositories: [packet.repositories[0], packet.repositories[0]] },
    { ...packet, repositories: [...packet.repositories, { id: 103, full_name: "team/c" }] },
    { ...packet, repositories: [{ id: 101, full_name: "team/renamed" }, packet.repositories[0]] },
    { ...packet, permissions: { ...packet.permissions, contents: "read" } },
    { ...packet, permissions: { ...packet.permissions, administration: "write" } },
  ]) {
    assert.equal(check(candidate).kind, "rejected");
  }
});

import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import {
  validateGitHubRepositoryRegistry,
  resolveSelectedRepositoryGrant,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";

test("ordinary fresh selections resolve one or N repositories without broadening explicit historical grants", () => {
  const createRegistry = (bPermissions = grant.permissions) =>
    validateGitHubRepositoryRegistry(
      {
        version: 1,
        backendId: "github",
        providerInstanceId: "github",
        appId: "10",
        githubInstallationId: "20",
        maximumDurationSeconds: 3600,
        repositories: ["a", "b"].map((name, index) => ({
          repositoryRef: name,
          repositoryId: String(101 + index),
          repository: "team/" + name,
          namespaces: [
            {
              namespaceId: "team",
              profiles: ["github-repository"],
              permissions: name === "b" ? bPermissions : grant.permissions,
            },
          ],
        })),
      },
      "github",
    );
  const registry = createRegistry();
  const permissions = registry.repositories[0]!.namespaces[0]!.permissions!;
  assert.notEqual(permissions, grant.permissions);
  assert.equal(Object.isFrozen(permissions), true);
  assert.deepEqual(permissions, grant.permissions);
  assert.deepEqual(Object.keys(permissions), ["contents", "metadata", "pull_requests"]);
  assert.equal(Object.isFrozen(grant.permissions), false);
  assert.deepEqual(Object.keys(grant.permissions), ["metadata", "contents", "pull_requests"]);
  assert.deepEqual(grant.permissions, {
    metadata: "read",
    contents: "write",
    pull_requests: "write",
  });
  const policy = new GitHubRepositoryPolicy({ driverId: "github", backendId: "github" }, registry, {
    sessionDurationSeconds: 600,
  });
  for (const refs of [["a"], ["a", "b"], ["b", "a"]]) {
    const resolved = policy.resolve({
      namespaceId: "team",
      bindings: refs.map((repositoryRef) => ({ repositoryRef })),
    });
    assert.ok(resolved.bindings.every((b) => b.profile === "github-repository"));
    const scope = resolveSelectedRepositoryGrant(registry, "team", "revision", resolved.bindings);
    assert.deepEqual(
      scope.repositories.map((r) => r.repositoryId),
      refs.length === 1 ? ["101"] : ["101", "102"],
    );
    assert.equal(scope.id, resolved.bindings[0]!.grant.grantId);
    assert.equal(scope.isolationId, "revision");
    assert.deepEqual(scope.permissions, grant.permissions);
    assert.throws(
      () =>
        resolveSelectedRepositoryGrant(
          { ...registry, repositories: [] },
          "team",
          "revision",
          resolved.bindings,
        ),
      /repository-binding-not-authorized/,
    );
    assert.throws(
      () => resolveSelectedRepositoryGrant(registry, "other-team", "revision", resolved.bindings),
      /repository-binding-not-authorized/,
    );
  }
  const selection = {
    namespaceId: "team",
    bindings: [{ repositoryRef: "a" }, { repositoryRef: "b" }],
  };
  const saved = policy.resolve(selection).bindings;
  // Only B's saved grant ID changes; the registry still permits the homogeneous pair.
  const substituted = [
    saved[0]!,
    { ...saved[1]!, grant: { ...saved[1]!.grant, grantId: saved[0]!.grant.grantId } },
  ];
  assert.throws(
    () => resolveSelectedRepositoryGrant(registry, "team", "revision", substituted),
    /selected-repository-grant-changed/,
  );
  // A remains first and unchanged while only B's contents ceiling narrows.
  const readPermissions = { ...grant.permissions, contents: "read" };
  const narrowed = createRegistry(readPermissions);
  assert.throws(
    () => resolveSelectedRepositoryGrant(narrowed, "team", "revision", saved),
    /selected-repository-grant-changed/,
  );
  const narrowedPolicy = new GitHubRepositoryPolicy(
    { driverId: "github", backendId: "github" },
    narrowed,
    { sessionDurationSeconds: 600 },
  );
  assert.throws(() => narrowedPolicy.resolve(selection), { name: "ScopeViolationError" });
  const fresh = narrowedPolicy.resolve({ ...selection, bindings: [{ repositoryRef: "b" }] });
  const scope = resolveSelectedRepositoryGrant(narrowed, "team", "revision", fresh.bindings);
  assert.deepEqual(scope.repositories, [{ repositoryId: "102", repository: "team/b" }]);
  assert.deepEqual(scope.permissions, readPermissions);
  assert.throws(
    () =>
      policy.resolve({
        namespaceId: "team",
        bindings: [{ repositoryRef: "a", profile: "git-write" }],
      }),
    { name: "ScopeViolationError" },
  );
});

test("OCCTokenServiceDriver revokes leaked or superseded GitHub App tokens and cleans orphaned secrets", async (t) => {
  const clock = createControlledClock();
  const tls = await createTlsMaterial(t);
  const keyPair = sharedRsaKeyPair("github-app");
  const privatePem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const githubPermissions = { metadata: "read", contents: "write" } as const;
  const github = createGitHubProtocol({
    clock,
    keyPair,
    expectedRepositoryIds: [fixtureRepositoryId],
    additionalPermissions: [githubPermissions],
  });
  const apiOrigin = await listen(t, createServer(tls, github.handleRequest));

  const installationId = `ins_${randomUUID()}`;
  const tokenServiceInstanceId = randomUUID();
  const namespaceId = `ns_${randomUUID()}`;
  const clientId = `ccr_${randomUUID()}`;
  const state = new InMemoryPlatformState();
  await state.transact(async ({ installations, namespaces, credentialClients }) => {
    const createdAt = new Date().toISOString();
    await installations.createInstallation({
      id: installationId,
      name: "GitHub Token Revocation Installation",
      createdAt,
    });
    await installations.selectTokenServiceInstance({
      id: tokenServiceInstanceId,
      driverId: "occ-token-service",
      storeIdentity: "test-secret-store",
    });
    await namespaces.createNamespace({
      id: namespaceId,
      name: "GitHub Token Revocation",
      status: "ready",
      createdAt,
    });
    await credentialClients.create({
      id: clientId,
      displayName: "GitHub App Client",
      kind: "github-app",
      appId: fixtureAppId,
      tokenServiceInstanceId,
      createdAt,
    });
  });

  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "github",
      providerInstanceId: "github-test",
      appId: fixtureAppId,
      githubInstallationId: fixtureInstallationId,
      maximumDurationSeconds: 3600,
      repositories: [
        {
          repositoryRef: "primary",
          repositoryId: fixtureRepositoryId,
          repository: fixtureRepository,
          namespaces: [
            {
              namespaceId,
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions: githubPermissions,
            },
          ],
        },
      ],
    },
    "github",
  );

  const secretDriver = createTestSecretDriver();
  const baseStore = secretDriver.privateSecrets;
  const createdRefs: PrivateSecretRef[] = [];
  let afterCreate: (() => void) | undefined;
  let failNextUpdate: Error | undefined;
  let onAfterUpdate: (() => void) | undefined;
  const store: PrivateSecretStore = {
    async create(ref, value) {
      await baseStore.create(ref, value);
      createdRefs.push(ref);
      afterCreate?.();
    },
    async update(ref, value) {
      if (failNextUpdate !== undefined) {
        const error = failNextUpdate;
        failNextUpdate = undefined;
        throw error;
      }
      await baseStore.update(ref, value);
      onAfterUpdate?.();
    },
    compareAndSwap: (ref, expected, value) => baseStore.compareAndSwap(ref, expected, value),
    withValue: (ref, use) => baseStore.withValue(ref, use),
    delete: (ref) => baseStore.delete(ref),
  };

  let deliveryError: Error | undefined;
  let deliveries = 0;
  const driver = new OCCTokenServiceDriver(
    "occ-token-service",
    installationId,
    store,
    tokenServiceInstanceId,
    state,
    {
      async notifyCredentialUpdated(_notification, resolveCredential) {
        if (deliveryError !== undefined) {
          throw deliveryError;
        }
        await resolveCredential();
        deliveries += 1;
      },
    },
    undefined,
    { apiOrigin, ca: tls.ca, clock },
    { registry },
  );

  await driver.registerClientSecret(
    { id: clientId, kind: "github-app", appId: fixtureAppId, tokenServiceInstanceId },
    privatePem,
    t.signal,
  );

  const revocations = () =>
    github.trace
      .filter(({ method, target }) => method === "DELETE" && target === "/installation/token")
      .map(({ tokenIndex }) => tokenIndex);
  const existsInStore = async (ref: PrivateSecretRef) =>
    baseStore.withValue(ref, async () => true).catch(() => false);

  // 1. Aborting createGitHubAppSource after store.create must delete the orphaned secret
  //    and revoke the newly minted installation token.
  {
    const abortController = new AbortController();
    const refsBefore = createdRefs.length;
    afterCreate = () => abortController.abort(new Error("aborted-after-secret-create"));
    try {
      await assert.rejects(
        () =>
          driver.createSource(
            {
              type: "github-app-installation",
              namespaceId,
              name: "Aborted Source",
              clientId,
              repositoryRefs: ["primary"],
            },
            abortController.signal,
          ),
        /aborted-after-secret-create/,
      );
    } finally {
      afterCreate = undefined;
    }
    const orphanRef = createdRefs.at(refsBefore);
    assert.ok(orphanRef, "store.create should have written the secret before abort");
    assert.equal(await existsInStore(orphanRef), false, "orphaned secret must be deleted");
    assert.deepEqual(revocations(), [github.issuesOfTokens.at(-1)?.index]);
  }

  // 1b. PostgresCommitOutcomeUnknownError during createGitHubAppSource must leave both
  //     the stored secret and the minted token intact so a committed source is not broken.
  {
    const revocationsBefore = revocations().length;
    const refsBefore = createdRefs.length;
    const originalTransact = state.transact.bind(state);
    state.transact = (async (work) => {
      await originalTransact(work);
      throw new PostgresCommitOutcomeUnknownError();
    }) as typeof state.transact;
    try {
      await assert.rejects(
        () =>
          driver.createSource(
            {
              type: "github-app-installation",
              namespaceId,
              name: "Uncertain Source",
              clientId,
              repositoryRefs: ["primary"],
            },
            t.signal,
          ),
        PostgresCommitOutcomeUnknownError,
      );
    } finally {
      state.transact = originalTransact;
    }
    const uncertainRef = createdRefs.at(refsBefore);
    assert.ok(uncertainRef);
    assert.equal(await existsInStore(uncertainRef), true);
    assert.equal(revocations().length, revocationsBefore);
  }

  // 2. Enroll a ready Source and capture its initial token index.
  const created = await driver.createSource(
    {
      type: "github-app-installation",
      namespaceId,
      name: "Live GitHub Source",
      clientId,
      repositoryRefs: ["primary"],
    },
    t.signal,
  );
  const sourceStorageRef = createdRefs.at(-1)!;
  const sourceInstance = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: created.id },
    tokenServiceInstanceId,
  };
  const initialResolved = await driver.resolveCredential(sourceInstance, t.signal);

  // 3. Failing store.update during renewal must revoke the newly minted token and keep the prior one.
  {
    const revocationsBefore = revocations().length;
    failNextUpdate = new Error("secret-store-update-failed");
    await assert.rejects(
      () => driver.forceRefresh(sourceInstance, t.signal),
      /secret-store-update-failed/,
    );
    const leakedIndex = github.issuesOfTokens.at(-1)?.index;
    assert.equal(revocations().length, revocationsBefore + 1);
    assert.equal(revocations().at(-1), leakedIndex);
    assert.equal(
      (await driver.resolveCredential(sourceInstance, t.signal)).version,
      initialResolved.version,
    );
  }

  // 4. An abort after store.update rolls back the transaction: restore the previous secret and revoke the minted token.
  {
    const revocationsBefore = revocations().length;
    const abortController = new AbortController();
    onAfterUpdate = () => abortController.abort(new Error("aborted-after-store-update"));
    try {
      await assert.rejects(
        () => driver.forceRefresh(sourceInstance, abortController.signal),
        /aborted-after-store-update/,
      );
    } finally {
      onAfterUpdate = undefined;
    }
    const rolledBackIndex = github.issuesOfTokens.at(-1)?.index;
    assert.equal(revocations().length, revocationsBefore + 1);
    assert.equal(revocations().at(-1), rolledBackIndex);
    assert.equal(
      (await driver.resolveCredential(sourceInstance, t.signal)).version,
      initialResolved.version,
    );
  }

  // 5. PostgresCommitOutcomeUnknownError after store.update must NOT revoke the minted token.
  {
    const revocationsBefore = revocations().length;
    const originalTransact = state.transact.bind(state);
    state.transact = (async (work) => {
      await originalTransact(work);
      throw new PostgresCommitOutcomeUnknownError();
    }) as typeof state.transact;
    try {
      await assert.rejects(
        () => driver.forceRefresh(sourceInstance, t.signal),
        PostgresCommitOutcomeUnknownError,
      );
    } finally {
      state.transact = originalTransact;
    }
    assert.equal(revocations().length, revocationsBefore);
  }
  const uncertainTokenIndex = github.issuesOfTokens.at(-1)?.index;

  // 6. When delivery fails during forceRefresh, keep the superseded token alive for active Sandboxes.
  {
    const revocationsBefore = revocations().length;
    deliveryError = new Error("proxy-delivery-unavailable");
    try {
      await assert.rejects(
        () => driver.forceRefresh(sourceInstance, t.signal),
        CredentialDeliveryFailedError,
      );
    } finally {
      deliveryError = undefined;
    }
    assert.equal(revocations().length, revocationsBefore);
  }
  const failedDeliveryTokenIndex = github.issuesOfTokens.at(-1)?.index;
  assert.notEqual(failedDeliveryTokenIndex, uncertainTokenIndex);

  // 7. When forceRefresh succeeds through delivery, revoke the superseded token.
  {
    const revocationsBefore = revocations().length;
    const deliveriesBefore = deliveries;
    await driver.forceRefresh(sourceInstance, t.signal);
    assert.equal(deliveries, deliveriesBefore + 1);
    assert.equal(revocations().length, revocationsBefore + 1);
    assert.equal(revocations().at(-1), failedDeliveryTokenIndex);
  }
  const forcedTokenIndex = github.issuesOfTokens.at(-1)?.index;

  // 8. When scheduled renewal (maintainGitSources) mints and delivers a fresh token, revoke the superseded token.
  {
    const revocationsBefore = revocations().length;
    const deliveriesBefore = deliveries;
    await baseStore.withValue(sourceStorageRef, async (raw) => {
      const receipt = JSON.parse(raw) as Record<string, unknown>;
      await baseStore.update(
        sourceStorageRef,
        JSON.stringify({ ...receipt, expiresAt: new Date(Date.now() + 10_000).toISOString() }),
      );
    });
    const maintenance = await driver.maintainGitSources(10);
    assert.deepEqual(maintenance, { cursor: undefined, failed: false, deliveryFailed: false });
    assert.equal(deliveries, deliveriesBefore + 1);
    assert.equal(revocations().length, revocationsBefore + 1);
    assert.equal(revocations().at(-1), forcedTokenIndex);
  }
});
