import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chmod, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  pathCovered,
  requestPathsOverlap,
  requestPolicyCovered,
  validRequestPath,
  type AgentRevision,
  type RepositoryRevisionState,
} from "../../packages/contracts/src/index.ts";
import { controlledProtectedDriver } from "../fixtures/prepared-repository-git.mjs";
import {
  allowsGitHubRepositoryNetworkGrant,
  githubCheckStatusReadRequests,
  githubIssueNumberedWriteRequests,
  githubPullRequestNumberedWriteRequests,
  isGitHubCheckStatusReadRequest,
  isGitHubIssueNumberedWriteRequest,
  isGitHubPullRequestNumberedWriteRequest,
  resolveGitHubRepositoryBinding,
  resolveGitHubStandingApprovalScope,
  createGitHubRepositoryDeliveryResolver,
  validateGitHubRepositoryRegistry,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import {
  admitGitHubAppSourceScope,
  isGitHubAppSourceScopeCurrent,
} from "../../apps/controller/src/connections/github-app-enrollment.ts";
import { loadGitHubRepositoryRegistry } from "../../apps/controller/src/composition/repository-credentials/registry.ts";
import { repositoryApprovalFingerprint } from "../../packages/occ/src/repository-approval.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { completeSandboxRevision } from "../integration/sandbox-driver-revision-fixture.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";

interface NamespaceInput {
  namespaceId: string;
  profiles: string[];
  pushRefAllowlist?: unknown;
  transport?: "git-only" | "git-and-draft-pr";
  pullRequestBase?: string;
  draftPullLimit?: string | number | boolean | null;
  permissions?: Record<string, string>;
  nativeGit?: "v1";
  allowStandingApproval?: true;
  token?: string;
}

interface RepositoryInput {
  repositoryRef: string;
  repositoryId: string;
  repository: string;
  namespaces: [NamespaceInput, ...NamespaceInput[]];
}

interface RegistryInput {
  version: number;
  backendId: string;
  providerInstanceId: string;
  appId: string;
  githubInstallationId: string;
  maximumDurationSeconds: number;
  allowStandingApprovals?: true;
  repositories: [RepositoryInput, ...RepositoryInput[]];
}

type RegistryMutation = (input: RegistryInput) => void;

function namespacePolicy(registry: ReturnType<typeof validateGitHubRepositoryRegistry>) {
  const policy = registry.repositories[0]?.namespaces[0];
  assert.ok(policy);
  return policy;
}

function registryInput(): RegistryInput {
  return {
    version: 1,
    backendId: "github-primary",
    providerInstanceId: "github-com-primary",
    appId: "12345",
    githubInstallationId: "67890",
    maximumDurationSeconds: 86400,
    repositories: [
      {
        repositoryRef: "application",
        repositoryId: "34567",
        repository: "Example/Application",
        namespaces: [
          { namespaceId: "namespace-a", profiles: ["git-write", "git-read", "git-full"] },
          { namespaceId: "namespace-b", profiles: ["git-read"] },
        ],
      },
    ],
  };
}

test("Git network grants require the canonical repository and exact Namespace contents rights", () => {
  const input = registryInput();
  input.repositories[0].namespaces[0] = {
    namespaceId: "namespace-a",
    profiles: ["github-repository"],
    permissions: { metadata: "read", contents: "write" },
  };
  input.repositories[0].namespaces.push({
    namespaceId: "namespace-c",
    profiles: ["github-repository"],
    permissions: { metadata: "read", issues: "write" },
  });
  const registry = validateGitHubRepositoryRegistry({
    ...input,
    installationAccess: {
      repositoryRef: "all-repositories",
      namespaces: [{ namespaceId: "namespace-d", accessMode: "installation" }],
    },
  });
  const permits = (
    namespaceId: string,
    access: "read" | "write",
    repository = "example/application",
  ) => allowsGitHubRepositoryNetworkGrant(registry, { namespaceId, grant: { repository, access } });

  assert.equal(permits("namespace-a", "read"), true);
  assert.equal(permits("namespace-a", "write"), true);
  assert.equal(permits("namespace-b", "read"), true);
  assert.equal(permits("namespace-b", "write"), false);
  assert.equal(permits("namespace-c", "read"), false, "issues access does not authorize Git");
  assert.equal(permits("namespace-d", "read"), false, "installation access is a separate grant");
  assert.equal(permits("namespace-a", "read", "other/application"), false);
  assert.equal(permits("namespace-a", "read", "application"), false, "a ref is not an owner/name");
  assert.equal(permits("namespace-a", "read", "Example/Application"), false);
});

test("native API limits are strict, canonical and bound to credential authority", () => {
  const input = registryInput();
  const bind = (options: Record<string, unknown>) => {
    input.repositories[0].namespaces[0] = {
      namespaceId: "namespace-a",
      profiles: ["github-repository"],
      nativeGit: "v1",
      permissions: { metadata: "read", contents: "write", issues: "write" },
      ...options,
    };
    return resolveGitHubRepositoryBinding(validateGitHubRepositoryRegistry(input), {
      namespaceId: "namespace-a",
      repositoryRef: "application",
    }).grant.grantId;
  };
  const enabled = bind({});
  const limited = (apiLimits: unknown) => bind({ apiLimits });
  assert.notEqual(enabled, limited({ issues: "read" }));
  assert.notEqual(enabled, limited({ issues: "write" }));
  assert.notEqual(enabled, limited({ default: "none" }));
  const gitOnly = { permissions: { metadata: "read", contents: "write" } };
  assert.notEqual(bind(gitOnly), bind({ ...gitOnly, apiLimits: { default: "none" } }));
  assert.equal(
    limited({ default: "none", issues: "read", pull_requests: "write" }),
    limited({ pull_requests: "write", issues: "read", default: "none" }),
  );
  for (const malformed of [
    null,
    [],
    {},
    { default: "read" },
    { default: "write" },
    { default: null },
    { issues: "create" },
    { issues: null },
    { pull_requests: true },
    { pull_requests: ["read"] },
    { issues: "none", pulls: "read" },
    { allow: ["issues:read"] },
    { deny: [] },
  ]) {
    assert.throws(() => limited(malformed), /invalid-repository-registry/);
  }
  for (const invalid of [
    { apiActions: { deny: [] } },
    { scopedRest: "v1" },
    { scopedRest: "v2" },
    { scopedRest: true },
    { createIssues: false },
    { nativeGit: undefined, apiLimits: { issues: "read" } },
  ]) {
    assert.throws(() => bind(invalid), /invalid-repository-registry/);
  }
});

test("canonical registry fingerprints bind exact authority and the selected Namespace policy", async (t) => {
  const input = registryInput();
  const registry = validateGitHubRepositoryRegistry(input, "github-primary");
  const request = { namespaceId: "namespace-a", repositoryRef: "application" };
  const binding = resolveGitHubRepositoryBinding(registry, request);
  assert.equal(binding.profile, "git-write");
  assert.equal(binding.grant.repositoryId, "34567");
  const [firstRepository] = registry.repositories;
  assert.ok(firstRepository);
  const [firstPolicy] = firstRepository.namespaces;
  assert.ok(firstPolicy);
  assert.equal(firstRepository.repository, "example/application");
  assert.match(binding.grant.grantId, /^sha256:[a-f0-9]{64}$/);
  // Frozen pre-access-level digest for this same registry/default profile. Deploying
  // broader permission or capability semantics must invalidate the old admission.
  assert.notEqual(
    binding.grant.grantId,
    "sha256:fec4c807b7dbb4a2611d8201ba72d118addd28bdda270761216cc6ca7cb204f0",
  );

  // Input mutation, JSON property ordering, and policy list ordering cannot change a snapshot.
  input.repositories[0].namespaces[0].profiles.pop();
  assert.equal(
    resolveGitHubRepositoryBinding(registry, request).grant.grantId,
    binding.grant.grantId,
  );
  const reordered = registryInput();
  reordered.repositories[0].repository = "example/application";
  reordered.repositories[0].namespaces.reverse();
  const selectedPolicy = reordered.repositories[0].namespaces.find(
    (entry) => entry.namespaceId === "namespace-a",
  );
  assert.ok(selectedPolicy);
  selectedPolicy.profiles.reverse();
  assert.deepEqual(
    resolveGitHubRepositoryBinding(validateGitHubRepositoryRegistry(reordered), request),
    binding,
  );

  for (const [name, mutate] of Object.entries({
    "backend identity": (value) => {
      value.backendId = "another-backend";
    },
    "provider instance": (value) => {
      value.providerInstanceId = "another-instance";
    },
    "application identity": (value) => {
      value.appId = "12346";
    },
    "installation identity": (value) => {
      value.githubInstallationId = "67891";
    },
    "maximum duration": (value) => {
      value.maximumDurationSeconds = 3600;
    },
    "repository identity": (value) => {
      value.repositories[0].repositoryId = "34569";
    },
    "repository name": (value) => {
      value.repositories[0].repository = "example/renamed";
    },
    "selected Namespace profiles": (value) => {
      value.repositories[0].namespaces[0].profiles = ["git-write"];
    },
    "selected Namespace push refs": (value) => {
      value.repositories[0].namespaces[0].pushRefAllowlist = [];
    },
  } satisfies Record<string, RegistryMutation>)) {
    await t.test(name, () => {
      const changed = registryInput();
      mutate(changed);
      assert.notEqual(
        resolveGitHubRepositoryBinding(validateGitHubRepositoryRegistry(changed), request).grant
          .grantId,
        binding.grant.grantId,
      );
    });
  }
  assert.notEqual(
    resolveGitHubRepositoryBinding(registry, { ...request, profile: "git-read" }).grant.grantId,
    binding.grant.grantId,
  );
  assert.notEqual(
    resolveGitHubRepositoryBinding(registry, { ...request, profile: "git-read" }).grant.grantId,
    resolveGitHubRepositoryBinding(registry, {
      ...request,
      namespaceId: "namespace-b",
      profile: "git-read",
    }).grant.grantId,
  );
  // Exercise the runtime freeze when a JavaScript caller attempts to append a profile.
  const appendProfile: (this: readonly string[], profile: string) => number = Array.prototype.push;
  assert.throws(() => appendProfile.call(firstPolicy.profiles, "git-read"), TypeError);
});

test("Git-only registry policy binds its transport and exact ref before opening a session", () => {
  const input = registryInput();
  const policy = input.repositories[0].namespaces[0];
  policy.profiles = ["git-write"];
  const registry = () => validateGitHubRepositoryRegistry(input);
  const grant = () =>
    resolveGitHubRepositoryBinding(registry(), {
      namespaceId: "namespace-a",
      repositoryRef: "application",
    }).grant.grantId;
  policy.pushRefAllowlist = ["refs/heads/review/exact"];
  const legacyGrant = grant();
  policy.transport = "git-only";
  const scopedGrant = grant();
  assert.notEqual(scopedGrant, legacyGrant, "legacy client-only ref policy is not the same grant");
  const permits = (access: "read" | "write") =>
    allowsGitHubRepositoryNetworkGrant(registry(), {
      namespaceId: "namespace-a",
      grant: { repository: "example/application", access },
    });
  assert.equal(permits("read"), true);
  assert.equal(
    permits("write"),
    false,
    "the network policy cannot narrow push to the approved ref",
  );
  policy.pushRefAllowlist = [];
  assert.notEqual(grant(), scopedGrant, "ref authorization is bound to the grant");
  assert.equal(permits("write"), false, "an empty ref allowlist denies all pushes");
  delete policy.pushRefAllowlist;
  assert.throws(
    registry,
    /invalid-repository-registry/,
    "a Git-only policy requires explicit refs",
  );
  policy.pushRefAllowlist = [];
  policy.profiles = ["git-full"];
  assert.throws(
    registry,
    /invalid-repository-registry/,
    "Git-only cannot silently widen a profile",
  );
});

test("a draft policy's operator opt-out of the one-draft limit is its own grant", () => {
  // Finding 2147 (owner 10-20): an operator may drop the one-draft-per-grant limit for one
  // namespace's draft policy. The default stays enforced and keeps its grant; the opt-out
  // changes the grant, and only a draft transport accepts it.
  const input = registryInput();
  const policy = input.repositories[0].namespaces[0];
  policy.profiles = ["git-write"];
  policy.pushRefAllowlist = ["refs/heads/review/exact"];
  policy.transport = "git-and-draft-pr";
  policy.pullRequestBase = "main";
  const registry = () => validateGitHubRepositoryRegistry(input);
  const grant = () =>
    resolveGitHubRepositoryBinding(registry(), {
      namespaceId: "namespace-a",
      repositoryRef: "application",
    }).grant.grantId;
  const enforced = grant();
  policy.draftPullLimit = "one-per-grant";
  assert.equal(grant(), enforced, "the explicit default is the same grant");
  assert.equal(Object.hasOwn(namespacePolicy(registry()), "draftPullLimit"), false);
  policy.draftPullLimit = "none";
  assert.equal(namespacePolicy(registry()).draftPullLimit, "none");
  assert.notEqual(grant(), enforced, "the opt-out is a new grant");
  for (const value of ["", "unlimited", false, null, 2]) {
    policy.draftPullLimit = value;
    assert.throws(registry, /invalid-repository-registry/, String(value));
  }
  policy.draftPullLimit = "none";
  policy.transport = "git-only";
  delete policy.pullRequestBase;
  assert.throws(registry, /invalid-repository-registry/, "a Git-only policy has no drafts");
  delete policy.transport;
  assert.throws(registry, /invalid-repository-registry/, "nor does a legacy policy");
});

test("push-ref policy normalizes branch refs and changes grant identity", () => {
  const request = { namespaceId: "namespace-a", repositoryRef: "application" };
  const resolvePolicy = (policy: unknown) => {
    const input = registryInput();
    input.repositories[0].namespaces[0].pushRefAllowlist = policy;
    const registry = validateGitHubRepositoryRegistry(input);
    return { registry, binding: resolveGitHubRepositoryBinding(registry, request) };
  };
  const first = resolvePolicy(["refs/heads/z", "refs/heads/agent/*", "refs/heads/z"]);
  const reordered = resolvePolicy(["refs/heads/agent/*", "refs/heads/z"]);
  assert.deepEqual(first.binding, reordered.binding);
  assert.deepEqual(namespacePolicy(first.registry).pushRefAllowlist, [
    "refs/heads/agent/*",
    "refs/heads/z",
  ]);
  assert.notEqual(resolvePolicy([]).binding.grant.grantId, first.binding.grant.grantId);
  assert.notEqual(
    resolvePolicy([]).binding.grant.grantId,
    resolveGitHubRepositoryBinding(validateGitHubRepositoryRegistry(registryInput()), request).grant
      .grantId,
  );
  assert.ok(resolvePolicy(["refs/heads/*"]).binding.grant.grantId);
  assert.equal(
    namespacePolicy(
      resolvePolicy(Array.from({ length: 40 }, (_, index) => `refs/heads/branch-${index}`))
        .registry,
    ).pushRefAllowlist?.length,
    40,
  );
  assert.ok(resolvePolicy(["refs/heads/" + "a/".repeat(150) + "branch"]).binding.grant.grantId);
  for (const invalid of [
    null,
    "refs/heads/main",
    ["main"],
    ["refs/tags/v1"],
    ["refs/heads/"],
    ["refs/heads/a*"],
    ["refs/heads/a/**"],
    ["refs/heads/a/../b"],
    ["refs/heads/.hidden"],
    ["refs/heads/a.lock"],
    ["refs/heads/a@{b"],
    ["refs/heads/a\nb"],
    ["refs/heads/a b"],
    ["refs/heads/a?"],
    ["refs/heads/a//b"],
  ]) {
    assert.throws(() => resolvePolicy(invalid), /invalid-repository-registry/);
  }
});

test("registry refuses ambiguous repositories, wildcard policy, unsupported profiles and noncanonical IDs", async (t) => {
  for (const [name, mutate] of Object.entries({
    "leading-zero application ID": (value) => {
      value.appId = "01";
    },
    "unsafe installation ID": (value) => {
      value.githubInstallationId = "9007199254740992";
    },
    "missing repository ID outside TokenService delivery": (value) => {
      Reflect.deleteProperty(value.repositories[0], "repositoryId");
    },
    "zero repository ID": (value) => {
      value.repositories[0].repositoryId = "0";
    },
    "ambiguous repository path": (value) => {
      value.repositories[0].repository = "example/release..archive";
    },
    "wildcard Namespace": (value) => {
      value.repositories[0].namespaces[0].namespaceId = "*";
    },
    "unsupported profile": (value) => {
      value.repositories[0].namespaces[0].profiles = ["app-full"];
    },
    "duplicate profile": (value) => {
      value.repositories[0].namespaces[0].profiles = ["git-read", "git-read"];
    },
    "duplicate Namespace policy": (value) => {
      value.repositories[0].namespaces.push(value.repositories[0].namespaces[0]);
    },
    "aliased repository identity": (value) => {
      value.repositories.push({ ...value.repositories[0], repositoryRef: "alias" });
    },
    "duplicate repository reference": (value) => {
      value.repositories.push({
        ...value.repositories[0],
        repositoryId: "44",
        repository: "example/other",
      });
    },
    "unexpected policy field": (value) => {
      value.repositories[0].namespaces[0].token = "unexpected";
    },
    "infinite maximum duration": (value) => {
      value.maximumDurationSeconds = Infinity;
    },
  } satisfies Record<string, RegistryMutation>)) {
    await t.test(name, () => {
      const input = registryInput();
      mutate(input);
      assert.throws(() => validateGitHubRepositoryRegistry(input), /invalid-repository-registry/);
    });
  }
  assert.throws(
    () => validateGitHubRepositoryRegistry(registryInput(), "another-backend"),
    /invalid-repository-registry/,
  );
  const registry = validateGitHubRepositoryRegistry(registryInput());
  // A well-formed request outside the registry's policy is not authorized; a malformed
  // profile is refused by the registry's profile validation before any policy lookup.
  const notAuthorized = /repository-binding-not-authorized/;
  const invalidProfile = /invalid-repository-registry/;
  for (const [name, [request, expected]] of Object.entries({
    "default write profile outside Namespace policy": [
      { namespaceId: "namespace-b", repositoryRef: "application" },
      notAuthorized,
    ],
    "unknown repository reference": [
      { namespaceId: "namespace-a", repositoryRef: "missing" },
      notAuthorized,
    ],
    "Namespace without a policy": [
      { namespaceId: "namespace-c", repositoryRef: "application", profile: "git-read" },
      notAuthorized,
    ],
    "unsupported selected profile": [
      { namespaceId: "namespace-a", repositoryRef: "application", profile: "app-full" },
      invalidProfile,
    ],
    "explicit null profile": [
      { namespaceId: "namespace-a", repositoryRef: "application", profile: null },
      invalidProfile,
    ],
  } satisfies Record<
    string,
    [
      request: { namespaceId: string; repositoryRef: string; profile?: string | null },
      expected: RegExp,
    ]
  >)) {
    await t.test(name, () => {
      // @ts-expect-error Null is deliberately sent through the runtime profile validator.
      assert.throws(() => resolveGitHubRepositoryBinding(registry, request), expected);
    });
  }
});

test("registry loader accepts a bounded projected regular file and rejects unsafe file contents", async (t) => {
  const directory = await temporaryDirectory(t, "repository-registry-");
  const file = join(directory, "registry.json");
  const projected = join(directory, "projected.json");
  await writeFile(file, JSON.stringify(registryInput()), { mode: 0o644 });
  await symlink(file, projected);
  assert.equal(
    (await loadGitHubRepositoryRegistry(projected, "github-primary")).backendId,
    "github-primary",
  );
  await assert.rejects(
    loadGitHubRepositoryRegistry(projected, "wrong-provider"),
    /invalid-repository-registry/,
  );
  await chmod(file, 0o666);
  await assert.rejects(
    loadGitHubRepositoryRegistry(projected, "github-primary"),
    /invalid-repository-registry/,
  );
  await chmod(file, 0o644);
  const validJson = JSON.stringify(registryInput());
  await writeFile(file, validJson.padEnd(256 * 1024 + 1, " "));
  await assert.rejects(
    loadGitHubRepositoryRegistry(projected, "github-primary"),
    /invalid-repository-registry/,
  );
  await assert.rejects(
    loadGitHubRepositoryRegistry(directory, "github-primary"),
    /invalid-repository-registry/,
  );
});

test("selected repository standing approval binds permissions and rechecks delivery policy", () => {
  const input = registryInput();
  input.allowStandingApprovals = true;
  input.repositories[0].namespaces = [
    {
      namespaceId: "namespace-a",
      profiles: ["github-repository"],
      permissions: { pull_requests: "write", metadata: "read", contents: "write" },
      allowStandingApproval: true,
    },
  ];
  input.repositories.push({
    ...structuredClone(input.repositories[0]),
    repositoryRef: "second",
    repositoryId: "34568",
    repository: "example/second",
  });
  const registry = validateGitHubRepositoryRegistry(input);
  const request = { namespaceId: "namespace-a", repositoryRef: "application" };
  const binding = resolveGitHubRepositoryBinding(registry, request);
  const scopeInput = { namespaceId: request.namespaceId, binding };
  const scope = resolveGitHubStandingApprovalScope(registry, scopeInput);
  assert.ok(scope);
  assert.equal(scope.repositorySelection, "repository");
  assert.equal(scope.repositoryId, "34567");
  assert.equal(scope.repository, "example/application");
  assert.deepEqual(scope.apiPermissions, {
    contents: "write",
    metadata: "read",
    pull_requests: "write",
  });
  const sandboxDriverId = controlledProtectedDriver.id;
  const base = completeSandboxRevision({
    id: `rev_${randomUUID()}`,
    namespaceId: request.namespaceId,
    agentId: `agt_${randomUUID()}`,
    sandboxDriverId,
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
  });
  const admittedAt = Date.now();
  const finiteState: RepositoryRevisionState = {
    driver: { id: "repository-credentials", implementation: "github" },
    deadlineWallMs: admittedAt + 3_600_000,
    bindings: [binding],
  };
  const nativeConfiguration: (harness: "codex", model: string) => AgentRevision["configuration"] =
    createHarnessConfiguration;
  // The persisted revision and its protected Git plan carry the same admitted grant.
  const deliveryRevision = (repositoryCredentials: RepositoryRevisionState): AgentRevision => ({
    ...base,
    createdAt: new Date(admittedAt).toISOString(),
    configuration: nativeConfiguration("codex", "gpt-5.1"),
    repositoryCredentials,
    executionAdmission: { version: 5, mode: "protected" },
    egressPlan: {
      id: randomUUID(),
      generation: 1,
      driver: controlledProtectedDriver,
      sandboxDriverId,
      egressDriverId: sandboxDriverId,
      execution: {
        installationId: "installation",
        namespaceId: base.namespaceId,
        agentId: base.agentId,
        servicePrincipalId: base.servicePrincipalId,
        revisionId: base.id,
        executionId: randomUUID().replaceAll("-", ""),
      },
      repositoryGit: repositoryCredentials,
      repositoryGitAuthorization: "online-request",
      routes: [],
    },
  });
  const standingState = {
    ...finiteState,
    standingApprovalId: "approval",
    standingApprovalGeneration: 1,
    standingApprovalScopeFingerprint: repositoryApprovalFingerprint({
      namespaceId: base.namespaceId,
      agentId: base.agentId,
      binding,
      scope,
    }),
  };
  const revision = deliveryRevision(standingState);
  assert.deepEqual(createGitHubRepositoryDeliveryResolver(registry)(revision).delivery, {
    scope: "github-repository",
    installationId: "67890",
    repositories: [{ repositoryId: "34567", repository: "example/application" }],
    permissions: scope.apiPermissions,
  });
  const enabled = structuredClone(input);
  const enabledPolicy = enabled.repositories[0].namespaces[0];
  delete enabledPolicy.allowStandingApproval;
  enabledPolicy.nativeGit = "v1";
  const optedIn = validateGitHubRepositoryRegistry(enabled);
  assert.equal(resolveGitHubStandingApprovalScope(optedIn, scopeInput), undefined);
  assert.throws(
    () => createGitHubRepositoryDeliveryResolver(optedIn)(deliveryRevision(finiteState)),
    /selected-repository-grant-changed/,
  );
  assert.notEqual(
    resolveGitHubRepositoryBinding(optedIn, request).grant.grantId,
    binding.grant.grantId,
  );

  const reordered = structuredClone(input);
  reordered.repositories[0].namespaces[0].permissions = {
    contents: "write",
    metadata: "read",
    pull_requests: "write",
  };
  assert.deepEqual(
    resolveGitHubStandingApprovalScope(validateGitHubRepositoryRegistry(reordered), scopeInput),
    scope,
    "permission order cannot invalidate the same reviewed authority",
  );
  for (const mutate of [
    (value) => {
      delete value.allowStandingApprovals;
    },
    (value) => {
      delete value.repositories[0].namespaces[0].allowStandingApproval;
    },
  ] satisfies RegistryMutation[]) {
    const withdrawn = structuredClone(input);
    mutate(withdrawn);
    const current = validateGitHubRepositoryRegistry(withdrawn);
    assert.deepEqual(resolveGitHubRepositoryBinding(current, request), binding);
    assert.equal(resolveGitHubStandingApprovalScope(current, scopeInput), undefined);
    assert.throws(
      () => createGitHubRepositoryDeliveryResolver(current)(revision),
      /Standing repository policy/,
    );
    assert.doesNotThrow(
      () => createGitHubRepositoryDeliveryResolver(current)(deliveryRevision(finiteState)),
      "withdrawing standing permission does not reject an independent finite grant",
    );
  }
  for (const mutate of [
    (value) => {
      const policy = value.repositories[0].namespaces[0];
      assert.ok(policy.permissions);
      policy.permissions.contents = "read";
    },
    (value) => {
      value.repositories[0].repositoryId = "34569";
    },
    (value) => {
      value.repositories[0].repository = "example/renamed";
    },
  ] satisfies RegistryMutation[]) {
    const changed = structuredClone(input);
    mutate(changed);
    const current = validateGitHubRepositoryRegistry(changed);
    assert.equal(resolveGitHubStandingApprovalScope(current, scopeInput), undefined);
    assert.throws(
      () => createGitHubRepositoryDeliveryResolver(current)(revision),
      /Standing repository policy/,
    );
  }
  assert.throws(
    () =>
      createGitHubRepositoryDeliveryResolver(registry)(
        deliveryRevision({ ...standingState, bindings: [binding, binding] }),
      ),
    /Standing repository policy/,
    "standing approval never authorizes multiple bindings",
  );
});

test("TokenService GitHub App Source scope drops unreachable permissions and tracks PR creation eligibility", () => {
  const buildRegistry = (
    repos: readonly {
      repositoryRef: string;
      repositoryId: string;
      repository: string;
      permissions: Record<string, string>;
      apiLimits?: {
        default?: "none";
        issues?: "none" | "read" | "write";
        pull_requests?: "none" | "read" | "write";
      };
      nativeGit?: "v1";
    }[],
  ) =>
    validateGitHubRepositoryRegistry({
      ...registryInput(),
      repositories: repos.map(
        ({ repositoryRef, repositoryId, repository, permissions, apiLimits, nativeGit }) => ({
          repositoryRef,
          repositoryId,
          repository,
          namespaces: [
            {
              namespaceId: "namespace-a",
              profiles: ["github-repository"],
              ...(nativeGit && { nativeGit }),
              permissions,
              ...(apiLimits && { apiLimits }),
            },
          ],
        }),
      ),
    });

  const broad = {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    actions: "write",
    workflows: "write",
  };
  const registry = buildRegistry([
    {
      repositoryRef: "writable",
      repositoryId: "34567",
      repository: "example/writable",
      permissions: broad,
      nativeGit: "v1",
    },
    {
      repositoryRef: "pr-limited",
      repositoryId: "34568",
      repository: "example/pr-limited",
      permissions: broad,
      apiLimits: { pull_requests: "read" },
      nativeGit: "v1",
    },
  ]);

  const config = (registry: ReturnType<typeof buildRegistry>) => ({
    registry,
    repositoryNetworkPolicyCeiling: registry.repositories.map(({ repository }) => ({
      repository,
      access: "write" as const,
    })),
  });

  // Reachable staged policy keeps contents, approved workflows: write (with Git write), and pull_requests: write; issues/actions are dropped.
  const writableScope = admitGitHubAppSourceScope(config(registry), "namespace-a", ["writable"]);
  assert.deepEqual(writableScope.permissions, {
    contents: "write",
    metadata: "read",
    pull_requests: "write",
    workflows: "write",
  });

  // Actions storage admission is explicit and requests read even from a write ceiling.
  const actionsScope = admitGitHubAppSourceScope(
    config(registry),
    "namespace-a",
    ["writable"],
    false,
    true,
  );
  assert.deepEqual(actionsScope.permissions, { ...writableScope.permissions, actions: "read" });

  // When every selected repository withholds PR creation, pull_requests is omitted while approved workflows: write stays with Git write.
  const limitedOnlyScope = admitGitHubAppSourceScope(config(registry), "namespace-a", [
    "pr-limited",
  ]);
  assert.deepEqual(limitedOnlyScope.permissions, {
    contents: "write",
    metadata: "read",
    workflows: "write",
  });

  // A shared Source spanning one PR-capable repo and one PR-limited repo retains pull_requests: write and workflows: write without issues.
  const sharedScope = admitGitHubAppSourceScope(config(registry), "namespace-a", [
    "writable",
    "pr-limited",
  ]);
  assert.deepEqual(sharedScope.permissions, {
    contents: "write",
    metadata: "read",
    pull_requests: "write",
    workflows: "write",
  });

  // Read-only contents cannot push workflows or admit PR creation, so both are omitted even if listed in the registry.
  const readOnlyRegistry = buildRegistry([
    {
      repositoryRef: "readonly",
      repositoryId: "34569",
      repository: "example/readonly",
      permissions: {
        metadata: "read",
        contents: "read",
        issues: "read",
        pull_requests: "write",
        workflows: "write",
      },
      nativeGit: "v1",
    },
  ]);
  assert.deepEqual(
    admitGitHubAppSourceScope(config(readOnlyRegistry), "namespace-a", ["readonly"]).permissions,
    {
      contents: "read",
      metadata: "read",
    },
  );

  // Current-scope revalidation accepts the narrowed Source and rejects stale Sources with unreachable permissions.
  const verifiedSource = (permissions: Readonly<Record<string, string>>) => ({
    id: "cs_00000000-0000-4000-8000-000000000001",
    namespaceId: "namespace-a",
    name: "Shared GitHub",
    type: "github-app-installation" as const,
    credentialClientId: "ccr_00000000-0000-4000-8000-000000000001",
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId: "ts-instance",
    state: "ready" as const,
    scope: {
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      repositories: [{ repositoryId: "34567", repository: "example/writable" }],
      permissions,
    },
    createdAt: "2026-11-30T00:00:00.000Z",
  });
  const ceiling = [{ repository: "example/writable", access: "write" as const }];
  assert.equal(
    isGitHubAppSourceScopeCurrent(verifiedSource(writableScope.permissions), registry, ceiling),
    true,
  );
  assert.equal(isGitHubAppSourceScopeCurrent(verifiedSource(broad), registry, ceiling), false);

  // Tightening Namespace apiLimits invalidates an existing PR-write Source.
  const restrictedRegistry = buildRegistry([
    {
      repositoryRef: "writable",
      repositoryId: "34567",
      repository: "example/writable",
      permissions: broad,
      apiLimits: { default: "none" },
      nativeGit: "v1",
    },
  ]);
  assert.equal(
    isGitHubAppSourceScopeCurrent(
      verifiedSource(writableScope.permissions),
      restrictedRegistry,
      ceiling,
    ),
    false,
  );
});

test("githubCheckStatusReadRequests and Source scope cover checks and statuses reads", () => {
  const openShellChecks = githubCheckStatusReadRequests(
    "Acme/Service",
    { binary: "/**" },
    { checks: true, statuses: false },
  );
  assert.deepEqual(
    openShellChecks.map((r) => [r.binary, r.requestPolicy?.method, r.requestPolicy?.path]),
    [
      ["/**", "GET", "/repos/acme/service/commits/**"],
      ["/**", "GET", "/repos/acme/service/check-runs/**"],
      ["/**", "GET", "/repos/acme/service/check-suites/**"],
    ],
  );
  // Both checks and statuses deduplicate /commits/**.
  assert.deepEqual(
    githubCheckStatusReadRequests(
      "acme/service",
      { binary: "/**" },
      { checks: true, statuses: true },
    ),
    openShellChecks,
  );
  const boxStatuses = githubCheckStatusReadRequests(
    "acme/service",
    { subject: "agent" },
    { checks: false, statuses: true },
  );
  assert.deepEqual(boxStatuses, [
    {
      subject: "agent",
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/repos/acme/service/commits/**" },
    },
  ]);
  assert.deepEqual(
    githubCheckStatusReadRequests(
      "acme/service",
      { binary: "/**" },
      { checks: false, statuses: false },
    ),
    [],
  );

  for (const request of [...openShellChecks, ...boxStatuses]) {
    assert.equal(isGitHubCheckStatusReadRequest(request), true);
  }
  for (const method of ["POST", "PATCH", "DELETE", "PUT", "HEAD"] as const) {
    for (const resource of ["commits", "check-runs", "check-suites"] as const) {
      assert.equal(
        isGitHubCheckStatusReadRequest({
          binary: "/**",
          host: "api.github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method, path: `/repos/acme/service/${resource}/**` },
        }),
        false,
      );
      assert.equal(
        isGitHubCheckStatusReadRequest({
          subject: "agent",
          host: "api.github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method, path: `/repos/acme/service/${resource}/**` },
        }),
        false,
      );
    }
  }
  assert.equal(
    isGitHubCheckStatusReadRequest({
      binary: "/usr/local/bin/gh",
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/repos/acme/service/commits/**" },
    }),
    false,
  );

  const registry = validateGitHubRepositoryRegistry({
    version: 1,
    backendId: "github-backend",
    providerInstanceId: "github-provider",
    appId: "12345",
    githubInstallationId: "67890",
    maximumDurationSeconds: 600,
    repositories: [
      {
        repositoryRef: "app",
        repositoryId: "34567",
        repository: "acme/service",
        namespaces: [
          {
            namespaceId: "namespace-a",
            profiles: ["github-repository"],
            permissions: {
              metadata: "read",
              contents: "read",
              checks: "write",
              statuses: "write",
            },
            nativeGit: "v1",
          },
        ],
      },
      {
        repositoryRef: "none",
        repositoryId: "34568",
        repository: "acme/no-api",
        namespaces: [
          {
            namespaceId: "namespace-a",
            profiles: ["github-repository"],
            permissions: {
              metadata: "read",
              contents: "read",
              checks: "read",
              statuses: "read",
            },
            apiLimits: { default: "none" },
            nativeGit: "v1",
          },
        ],
      },
    ],
  });
  const enrollment = {
    registry,
    repositoryNetworkPolicyCeiling: [
      { repository: "acme/service", access: "read" as const },
      { repository: "acme/no-api", access: "read" as const },
    ],
  };
  assert.deepEqual(admitGitHubAppSourceScope(enrollment, "namespace-a", ["app"]).permissions, {
    contents: "read",
    metadata: "read",
  });
  assert.deepEqual(
    admitGitHubAppSourceScope(enrollment, "namespace-a", ["app"], false, false, true, false)
      .permissions,
    { checks: "read", contents: "read", metadata: "read" },
  );
  assert.deepEqual(
    admitGitHubAppSourceScope(enrollment, "namespace-a", ["app"], false, false, false, true)
      .permissions,
    { contents: "read", metadata: "read", statuses: "read" },
  );
  assert.deepEqual(
    admitGitHubAppSourceScope(enrollment, "namespace-a", ["app"], false, false, true, true)
      .permissions,
    { checks: "read", contents: "read", metadata: "read", statuses: "read" },
  );
  assert.deepEqual(
    admitGitHubAppSourceScope(enrollment, "namespace-a", ["none"], false, false, true, true)
      .permissions,
    { contents: "read", metadata: "read" },
  );
});

test("single-{number} request path contracts and GitHub numbered write ACL helpers", () => {
  for (const valid of [
    "/repos/acme/app/issues/{number}",
    "/repos/acme/app/issues/{number}/comments",
    "/repos/acme/app/pulls/{number}/requested_reviewers",
    "/{number}",
    "/{number}/comments",
  ]) {
    assert.equal(validRequestPath(valid, true), true, valid);
    assert.equal(validRequestPath(valid, false), false, `exact path must reject ${valid}`);
  }
  for (const invalid of [
    "/repos/acme/app/issues/{number}/comments/{number}",
    "/repos/acme/app/issues/{number}/**",
    "/repos/acme/app/issues/{number}/comments/**",
    "/repos/acme/app/issues/{id}",
    "/repos/acme/app/issues/{}",
    "/repos/acme/app/issues/{number}x",
    "/repos/acme/app/issues/x{number}",
    "/repos/acme/app/issues/%7Bnumber%7D",
    "//repos/acme/app/issues/{number}",
    "repos/acme/app/issues/{number}",
    "/repos/acme/app/issues/{number}/../pulls",
  ]) {
    assert.equal(validRequestPath(invalid, true), false, `must reject ${invalid}`);
  }

  const commentTemplate = "/repos/acme/app/issues/{number}/comments";
  const editTemplate = "/repos/acme/app/issues/{number}";
  assert.equal(pathCovered("/repos/acme/app/issues/1/comments", commentTemplate), true);
  assert.equal(
    pathCovered("/repos/acme/app/issues/9999999999999999999/comments", commentTemplate),
    true,
  );
  assert.equal(pathCovered(commentTemplate, commentTemplate), true);
  assert.equal(pathCovered(commentTemplate, "/repos/acme/app/issues/**"), true);
  assert.equal(pathCovered("/repos/acme/app/issues/42", editTemplate), true);

  for (const rejected of [
    "/repos/acme/app/issues/0/comments",
    "/repos/acme/app/issues/01/comments",
    "/repos/acme/app/issues/-1/comments",
    "/repos/acme/app/issues/1a/comments",
    "/repos/acme/app/issues/1/2/comments",
    "/repos/acme/app/issues/10000000000000000000/comments",
    "/repos/acme/app/issues/%31/comments",
    "/repos/acme/app/issues//comments",
    "/repos/acme/app/issues/comments",
    "/repos/acme/app/issues/42",
    "/repos/acme/app/issues/42/comments/extra",
  ]) {
    assert.equal(pathCovered(rejected, commentTemplate), false, `must not cover ${rejected}`);
  }
  assert.equal(pathCovered("/repos/acme/app/issues/42/comments", editTemplate), false);
  assert.equal(pathCovered("/repos/acme/app/issues/42/", editTemplate), false);

  // GET /issues/** must never cover POST /issues/{number}/comments.
  assert.equal(
    requestPolicyCovered(
      { type: "http", method: "POST", path: commentTemplate },
      { type: "http", method: "GET", path: "/repos/acme/app/issues/**" },
    ),
    false,
  );
  assert.equal(
    requestPolicyCovered(
      { type: "http", method: "POST", path: "/repos/acme/app/issues/42/comments" },
      { type: "http", method: "POST", path: commentTemplate },
    ),
    true,
  );
  assert.equal(
    requestPolicyCovered(
      { type: "http", method: "POST", path: "/repos/acme/app/issues/0/comments" },
      { type: "http", method: "POST", path: commentTemplate },
    ),
    false,
  );

  // Overlap checks handle template-vs-template and template-vs-subtree soundly.
  assert.equal(requestPathsOverlap("/a/{number}/1", "/a/1/{number}"), true);
  assert.equal(requestPathsOverlap(commentTemplate, editTemplate), false);
  assert.equal(requestPathsOverlap(commentTemplate, "/repos/acme/app"), false);
  assert.equal(requestPathsOverlap(editTemplate, "/repos/acme/app/issues/42/**"), true);
  assert.equal(requestPathsOverlap(editTemplate, "/repos/acme/app/issues/0/**"), false);

  for (const caller of [{ binary: "/**" }, { subject: "agent" }] as const) {
    const issueWrites = githubIssueNumberedWriteRequests("Acme/App", caller);
    assert.deepEqual(
      issueWrites.map((r) => `${r.requestPolicy?.method} ${r.requestPolicy?.path}`),
      [
        "POST /repos/acme/app/issues/{number}/comments",
        "PATCH /repos/acme/app/issues/{number}",
        "POST /repos/acme/app/issues/{number}/labels",
        "DELETE /repos/acme/app/issues/{number}/labels",
        "POST /repos/acme/app/issues/{number}/assignees",
        "DELETE /repos/acme/app/issues/{number}/assignees",
      ],
    );
    for (const req of issueWrites) {
      assert.equal(isGitHubIssueNumberedWriteRequest(req), true);
      assert.equal(isGitHubPullRequestNumberedWriteRequest(req), false);
    }

    const prWrites = githubPullRequestNumberedWriteRequests("Acme/App", caller);
    assert.deepEqual(
      prWrites.map((r) => `${r.requestPolicy?.method} ${r.requestPolicy?.path}`),
      [
        "PATCH /repos/acme/app/pulls/{number}",
        "POST /repos/acme/app/pulls/{number}/requested_reviewers",
        "DELETE /repos/acme/app/pulls/{number}/requested_reviewers",
        "POST /repos/acme/app/pulls/{number}/reviews",
        "POST /repos/acme/app/pulls/{number}/comments",
      ],
    );
    for (const req of prWrites) {
      assert.equal(isGitHubPullRequestNumberedWriteRequest(req), true);
      assert.equal(isGitHubIssueNumberedWriteRequest(req), false);
    }

    // Intentionally deferred / disallowed routes must be rejected.
    for (const [method, path] of [
      ["PUT", "/repos/acme/app/pulls/{number}/merge"],
      ["DELETE", "/repos/acme/app/issues/{number}"],
      ["DELETE", "/repos/acme/app/pulls/{number}"],
      ["PATCH", "/repos/acme/app/issues/{number}/comments"],
      ["DELETE", "/repos/acme/app/issues/{number}/comments"],
      ["DELETE", "/repos/acme/app/pulls/{number}/reviews"],
      ["GET", "/repos/acme/app/issues/{number}/comments"],
      ["POST", "/repos/Acme/App/issues/{number}/comments"],
      ["POST", "/repos/acme/app.git/issues/{number}/comments"],
    ] as const) {
      const candidate = {
        ...caller,
        host: "api.github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http" as const, method, path },
      };
      assert.equal(isGitHubIssueNumberedWriteRequest(candidate), false, `${method} ${path}`);
      assert.equal(isGitHubPullRequestNumberedWriteRequest(candidate), false, `${method} ${path}`);
    }
  }
});
