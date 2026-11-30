import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareProviderScope,
  providerRequestOptions,
} from "../../apps/controller/src/drivers/repo/github/access/provider-transport/request-options.ts";
import { validateInstallationTokenResponse } from "../../apps/controller/src/drivers/repo/github/access/installation-token-response.ts";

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

import {
  admitOpenShellRepositoryCredentials,
  openShellRepositorySourceCeiling,
  prepareOpenShellRepositorySource,
} from "../../apps/controller/src/composition/openshell-credential-admission.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import {
  createGitHubRepositoryDeliveryResolver,
  validateGitHubRepositoryRegistry,
  resolveSelectedRepositoryGrant,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import {
  PreparedRepositoryGitStore,
  type PreparedRepositorySession,
} from "../../apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts";
import { selectBundledRepositoryGitCustody } from "../../apps/controller/src/composition/repository-credentials/custody-selection.ts";
import { selectedGitAdoption } from "../../apps/controller/src/drivers/repo/access/protected-repository-git-installation.ts";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import type { AgentRevision, RepositoryNetworkGrant } from "../../packages/contracts/src/index.ts";
import type { PostgresPool } from "../../packages/occ/src/index.ts";
import { completeSandboxRevision } from "./sandbox-driver-revision-fixture.ts";
import {
  isGitHubAppRepositoriesWithinCeiling,
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../../apps/controller/src/drivers/token-service/github-app-source.ts";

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

test("GitHub App Source ceiling check enforces pinned owners even with short registry names", () => {
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "github",
      providerInstanceId: "github",
      appId: "10",
      githubInstallationId: "20",
      maximumDurationSeconds: 3600,
      repositories: [
        {
          repositoryRef: "app",
          repository: "app",
          namespaces: [
            {
              namespaceId: "team",
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions: { metadata: "read", contents: "read" },
            },
          ],
        },
      ],
    },
    "github",
    { allowNameOnlyNativeRepositories: true },
  );
  const orgB = [{ repositoryId: "101", repository: "org-b/app" }];
  const orgA = [{ repositoryId: "101", repository: "org-a/app" }];
  const source = (repositories: readonly { repositoryId: string; repository: string }[]) => ({
    id: "cs_1",
    namespaceId: "team",
    name: "GitHub app",
    type: "github-app-installation" as const,
    clientId: "ccr_1",
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId: "tsi_1",
    state: "ready" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    scope: {
      appId: "10",
      installationId: "20",
      repositories,
      permissions: { contents: "read", metadata: "read" },
    },
  });

  // A qualified Installation ceiling pins the owner for a short-name registry entry.
  const pinnedCeiling = [{ repository: "org-a/app", access: "read" as const }];
  assert.equal(isGitHubAppRepositoriesWithinCeiling(orgB, registry, pinnedCeiling), false);
  assert.equal(isGitHubAppSourceScopeCurrent(source(orgB), registry, pinnedCeiling), false);
  assert.equal(isGitHubAppRepositoriesWithinCeiling(orgA, registry, pinnedCeiling), true);
  assert.equal(isGitHubAppSourceScopeCurrent(source(orgA), registry, pinnedCeiling), true);

  // Combining a qualified ceiling with a short-name entry still pins the qualified owner.
  const mixedCeiling = [
    { repository: "org-a/app", access: "read" as const },
    { repository: "app", access: "write" as const },
  ];
  assert.equal(isGitHubAppRepositoriesWithinCeiling(orgB, registry, mixedCeiling), false);
  assert.equal(isGitHubAppRepositoriesWithinCeiling(orgA, registry, mixedCeiling), true);

  // An empty ceiling delegates nothing; a short-name-only ceiling accepts either owner.
  assert.equal(isGitHubAppRepositoriesWithinCeiling(orgA, registry, []), false);
  assert.equal(
    isGitHubAppRepositoriesWithinCeiling(orgB, registry, [{ repository: "app", access: "read" }]),
    true,
  );

  // Pre-issuance qualification pins a short-name selection to the ceiling owner without inventing an ID.
  const shortScope = {
    appId: "10",
    installationId: "20",
    repositories: [{ repository: "app" }],
    permissions: { contents: "read", metadata: "read" },
  };
  assert.deepEqual(qualifyGitHubAppSourceScopeWithCeiling(shortScope, pinnedCeiling).repositories, [
    { repository: "org-a/app" },
  ]);
  assert.deepEqual(
    qualifyGitHubAppSourceScopeWithCeiling(shortScope, [{ repository: "app", access: "read" }])
      .repositories,
    [{ repository: "app" }],
  );
  assert.throws(() => qualifyGitHubAppSourceScopeWithCeiling(shortScope, []), {
    name: "ResourceStateConflictError",
  });
  assert.throws(
    () =>
      qualifyGitHubAppSourceScopeWithCeiling(
        {
          ...shortScope,
          repositories: [{ repository: "app" }, { repository: "other" }],
        },
        [
          { repository: "org-a/app", access: "read" },
          { repository: "org-b/other", access: "read" },
        ],
      ),
    { name: "ResourceStateConflictError" },
  );
});

test("staged repository Source reuse and admission reject shared Sources whose full scope exceeds a tightened ceiling", () => {
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "github",
      providerInstanceId: "github",
      appId: "10",
      githubInstallationId: "20",
      maximumDurationSeconds: 3600,
      repositories: ["app", "other"].map((name) => ({
        repositoryRef: name,
        repository: name,
        namespaces: [
          {
            namespaceId: "team",
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions: { metadata: "read", contents: "read" },
          },
        ],
      })),
    },
    "github",
    { allowNameOnlyNativeRepositories: true },
  );
  const policy = new GitHubRepositoryPolicy({ driverId: "github", backendId: "github" }, registry, {
    sessionDurationSeconds: 600,
    allowNameOnlyNativeRepositories: true,
  });
  const appBindings = policy.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "app" }],
  }).bindings;
  const makeSource = (
    id: string,
    repositories: readonly { repositoryId: string; repository: string }[],
  ) => ({
    id,
    namespaceId: "team",
    name: id,
    type: "github-app-installation" as const,
    clientId: "ccr_1",
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId: "tsi_1",
    state: "ready" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    scope: {
      appId: "10",
      installationId: "20",
      repositories,
      permissions: { contents: "read", metadata: "read" },
    },
  });
  const sharedSource = makeSource("cs_shared", [
    { repositoryId: "101", repository: "org-a/app" },
    { repositoryId: "102", repository: "org-a/other" },
  ]);
  const singleSource = makeSource("cs_single", [{ repositoryId: "101", repository: "org-a/app" }]);
  const tightenedCeiling = [{ repository: "org-a/app", access: "read" as const }];
  const prepared = prepareOpenShellRepositorySource(registry, {
    namespaceId: "team",
    access: {
      githubAppClientId: "ccr_1",
      defaultProfile: "github-repository",
      repositories: [{ repositoryRef: "app", access: "read" }],
    },
    bindings: appBindings,
    ceiling: tightenedCeiling,
  });
  assert.ok(prepared);
  assert.equal(prepared.resolveGrants(sharedSource), undefined);
  assert.deepEqual(prepared.resolveGrants(singleSource), [
    { repository: "org-a/app", access: "read" },
  ]);
  assert.deepEqual(
    openShellRepositorySourceCeiling(registry, {
      namespaceId: "team",
      source: sharedSource,
      bindings: appBindings,
      ceiling: tightenedCeiling,
    }),
    [],
  );
  assert.deepEqual(
    openShellRepositorySourceCeiling(registry, {
      namespaceId: "team",
      source: singleSource,
      bindings: appBindings,
      ceiling: tightenedCeiling,
    }),
    [{ repository: "org-a/app", access: "read" }],
  );
  assert.equal(
    admitOpenShellRepositoryCredentials(registry, {
      namespaceId: "team",
      source: sharedSource,
      bindings: appBindings,
      grants: [{ repository: "org-a/app", access: "read" }],
      ceiling: tightenedCeiling,
    }),
    undefined,
  );
  assert.ok(
    admitOpenShellRepositoryCredentials(registry, {
      namespaceId: "team",
      source: singleSource,
      bindings: appBindings,
      grants: [{ repository: "org-a/app", access: "read" }],
      ceiling: tightenedCeiling,
    }),
  );
});

test("native Git token issuance narrows permissions to effective Agent grants", () => {
  const broadPermissions = {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    actions: "write",
    workflows: "write",
  };
  const registry = validateGitHubRepositoryRegistry(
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
        repository: `team/${name}`,
        namespaces: [
          {
            namespaceId: "team",
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions: broadPermissions,
          },
        ],
      })),
    },
    "github",
  );
  const policy = new GitHubRepositoryPolicy({ driverId: "github", backendId: "github" }, registry, {
    sessionDurationSeconds: 600,
  });
  const singleBinding = policy.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "a" }],
  }).bindings;
  const bothBindings = policy.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "a" }, { repositoryRef: "b" }],
  }).bindings;

  const mintedPermissions = (
    bindings: typeof singleBinding,
    grants: readonly RepositoryNetworkGrant[],
  ) => {
    const resolvedGrant = resolveSelectedRepositoryGrant(
      registry,
      "team",
      "revision-native",
      bindings,
      grants,
    );
    const scope = prepareProviderScope("https://api.github.com", resolvedGrant);
    const requestBody = JSON.parse(
      providerRequestOptions(scope, "issue", "fixture-jwt", undefined).body,
    ) as { repository_ids: number[]; permissions: Record<string, string> };
    assert.deepEqual(requestBody.permissions, resolvedGrant.permissions);
    // Delivery resolution must expose the same narrowed permission map as token minting.
    const base = completeSandboxRevision({
      id: "rev_00000000-0000-4000-8000-000000000001",
      namespaceId: "team",
      agentId: "agt_00000000-0000-4000-8000-000000000001",
      sandboxDriverId: "openshell",
      harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
    });
    const ceiling = grants.map(({ repository, access }) => ({ repository, access }));
    const revision: AgentRevision = {
      ...base,
      namespaceId: "team",
      repositoryCredentials: {
        driver: { id: "github", implementation: "github" },
        deadlineWallMs: Date.now() + 600_000,
        bindings,
      },
      sandboxPolicy: {
        driverId: "openshell",
        implementation: "openshell",
        version: 1,
        defaults: {},
        additions: [],
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, ceiling)!,
      },
      egressPlan: {
        id: "plan-native",
        generation: 1,
        driver: { id: "openshell", implementation: "openshell", configurationId: "a".repeat(64) },
        sandboxDriverId: "openshell",
        egressDriverId: "openshell",
        execution: {
          installationId: "installation",
          namespaceId: "team",
          agentId: base.agentId,
          servicePrincipalId: base.servicePrincipalId,
          revisionId: base.id,
          executionId: "a".repeat(32),
        },
        repositoryGit: {
          driver: { id: "github", implementation: "github" },
          deadlineWallMs: Date.now() + 600_000,
          bindings,
        },
        repositoryGitAuthorization: "network-policy",
        routes: [],
      },
    };
    const { delivery } = createGitHubRepositoryDeliveryResolver(registry)(revision);
    assert.ok("scope" in delivery && delivery.scope === "github-repository");
    assert.deepEqual(delivery.permissions, requestBody.permissions);
    return requestBody.permissions;
  };

  // Read-only grant downgrades contents/issues/pull_requests to read and omits workflows/actions.
  assert.deepEqual(mintedPermissions(singleBinding, [{ repository: "team/a", access: "read" }]), {
    contents: "read",
    issues: "read",
    metadata: "read",
    pull_requests: "read",
  });

  // Write grant preserves approved workflows: write alongside contents/issues/pull_requests: write, dropping unreachable actions.
  assert.deepEqual(mintedPermissions(singleBinding, [{ repository: "team/a", access: "write" }]), {
    contents: "write",
    issues: "write",
    metadata: "read",
    pull_requests: "write",
    workflows: "write",
  });

  // Coarse-grained v1 bundles issues and pull_requests behind the same REST read gate while capping write per operation.
  assert.deepEqual(
    mintedPermissions(singleBinding, [
      {
        repository: "team/a",
        access: "write",
        apiLimits: { issues: "read", pull_requests: "none" },
      },
    ]),
    {
      contents: "write",
      issues: "read",
      metadata: "read",
      pull_requests: "read",
      workflows: "write",
    },
  );
  assert.deepEqual(
    mintedPermissions(singleBinding, [
      {
        repository: "team/a",
        access: "write",
        apiLimits: { issues: "none", pull_requests: "write" },
      },
    ]),
    {
      contents: "write",
      issues: "read",
      metadata: "read",
      pull_requests: "write",
      workflows: "write",
    },
  );

  // Git-only grants omit both issues and pull_requests, keep workflows: write only on Git write, and cap contents by Git access.
  for (const apiLimits of [
    { default: "none" as const },
    { issues: "none" as const, pull_requests: "none" as const },
  ]) {
    assert.deepEqual(
      mintedPermissions(singleBinding, [{ repository: "team/a", access: "read", apiLimits }]),
      {
        contents: "read",
        metadata: "read",
      },
    );
    assert.deepEqual(
      mintedPermissions(singleBinding, [{ repository: "team/a", access: "write", apiLimits }]),
      {
        contents: "write",
        metadata: "read",
        workflows: "write",
      },
    );
  }

  // When a bound sibling has no grant, PR creation is withheld and token pull_requests narrows to read.
  assert.deepEqual(mintedPermissions(bothBindings, [{ repository: "team/a", access: "write" }]), {
    contents: "write",
    issues: "write",
    metadata: "read",
    pull_requests: "read",
    workflows: "write",
  });

  // Pre-narrowing compatibility retains the registry permission map while still enforcing native Git validation.
  assert.deepEqual(
    resolveSelectedRepositoryGrant(
      registry,
      "team",
      "revision-pre-upgrade",
      singleBinding,
      [{ repository: "team/a", access: "read" }],
      { narrowPermissions: false },
    ).permissions,
    broadPermissions,
  );

  // Omitting grants preserves the online-request contract; empty grants fail closed on native Git.
  assert.deepEqual(
    resolveSelectedRepositoryGrant(registry, "team", "revision-online", singleBinding).permissions,
    broadPermissions,
  );
  assert.throws(
    () => resolveSelectedRepositoryGrant(registry, "team", "revision-empty", singleBinding, []),
    /Native Git requires finite repository access with a nonempty network policy/,
  );
});

test("PreparedRepositoryGitStore preserves pre-upgrade session identity and reconciles existing pre-narrowing families", async () => {
  const broadPermissions = {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    actions: "write",
    workflows: "write",
  };
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "github",
      providerInstanceId: "github",
      appId: "10",
      githubInstallationId: "20",
      maximumDurationSeconds: 3600,
      repositories: [
        {
          repositoryRef: "a",
          repositoryId: "101",
          repository: "team/a",
          namespaces: [
            {
              namespaceId: "team",
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions: broadPermissions,
            },
          ],
        },
      ],
    },
    "github",
  );
  const policy = new GitHubRepositoryPolicy({ driverId: "github", backendId: "github" }, registry, {
    sessionDurationSeconds: 600,
  });
  const bindings = policy.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "a" }],
  }).bindings;
  const session: PreparedRepositorySession = {
    namespaceId: "team",
    agentId: "agt_1",
    revisionId: "rev_1",
    admissionId: "adm_1",
    sessionId: "ses_1",
    driver: { id: "github", implementation: "github" },
    binding: bindings[0]!,
    bindings,
  };
  const grants: readonly RepositoryNetworkGrant[] = [
    { repository: "team/a", access: "read", apiLimits: { default: "none" } },
  ];
  const preUpgradeFamily = {
    key: { source: { id: "repository-git:" + session.admissionId } },
    session,
    adoption: selectedGitAdoption,
    grant: resolveSelectedRepositoryGrant(registry, "team", session.revisionId, bindings, grants, {
      narrowPermissions: false,
    }),
  };

  const existingFamilies = new Map<string, typeof preUpgradeFamily>();
  let observedSessionSql = "";
  const pool = {
    async connect() {
      return {
        async query(sql: string, values?: unknown[]) {
          if (sql.includes("AS repository_network_grants")) {
            observedSessionSql = sql;
            return { rows: [{ session, repository_network_grants: grants }], rowCount: 1 };
          }
          if (sql.includes("FROM occ.prepared_github_families f WHERE f.source_id=$1")) {
            const saved =
              typeof values?.[0] === "string" ? existingFamilies.get(values[0]) : undefined;
            const matches =
              saved !== undefined && JSON.stringify(values?.[1]) === JSON.stringify(saved);
            return { rows: matches ? [{ "?column?": 1 }] : [], rowCount: matches ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  } as unknown as PostgresPool;

  const store = new PreparedRepositoryGitStore(
    pool,
    Buffer.alloc(32, 1),
    "https://api.github.com#default",
    (currentSession, repositoryNetworkGrants, policyOptions) => ({
      key: { source: { id: "repository-git:" + currentSession.admissionId } },
      session: currentSession,
      adoption: selectedGitAdoption,
      grant: resolveSelectedRepositoryGrant(
        registry,
        currentSession.namespaceId,
        currentSession.revisionId,
        currentSession.bindings!,
        repositoryNetworkGrants,
        policyOptions?.compatibility === "pre-narrowing" ? { narrowPermissions: false } : undefined,
      ),
    }),
    selectBundledRepositoryGitCustody({
      id: "openshell",
      implementation: "openshell",
      configurationId: "c".repeat(64),
    }),
  );

  // Fresh post-upgrade admission uses narrowed permissions and keeps session identity unchanged.
  const freshSources = await store.discover();
  assert.equal(freshSources.length, 1);
  assert.equal(Object.hasOwn(freshSources[0]!.session, "repositoryNetworkGrants"), false);
  assert.equal(observedSessionSql.includes("'repositoryNetworkGrants'"), false);
  assert.equal(freshSources[0]!.grant.profile, "github-repository");
  assert.deepEqual(freshSources[0]!.grant.permissions, {
    contents: "read",
    metadata: "read",
  });

  // Pre-upgrade persisted family without repositoryNetworkGrants in source.session reconciles with its saved grant.
  existingFamilies.set(preUpgradeFamily.key.source.id, preUpgradeFamily);
  const upgradedSources = await store.discover();
  assert.equal(upgradedSources.length, 1);
  assert.deepEqual(upgradedSources[0], preUpgradeFamily);
});
