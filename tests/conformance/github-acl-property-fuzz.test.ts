import assert from "node:assert/strict";
import test from "node:test";

import {
  admitRepositoryNetworkPolicy,
  isCanonicalRepositoryGrantList,
  isCanonicalRepositoryNetworkPolicy,
  parseRepositoryApiLimits,
  type RepositoryApiLevel,
  type RepositoryApiLimits,
  type RepositoryNetworkGrant,
  type RepositoryNetworkPolicyCeiling,
} from "../../packages/contracts/src/repository-network-policy.ts";
import {
  limitRepositoryApi,
  repositoryGitRestOperations,
  restrictRepositoryPullRequestCreation,
  type RepositoryGitRestAuthority,
} from "../../apps/controller/src/drivers/repo/access/delivery.ts";
import {
  allowsGitHubRepositoryNetworkGrant,
  matchesConfiguredGitHubRepository,
  validateGitHubRepositoryRegistry,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { classifyGitRoute } from "../../apps/controller/src/drivers/repo/github/access/routes/classification.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { requestHead } from "../fixtures/repository-credentials/request-head.ts";

// Deterministic Mulberry32 PRNG — seeded so every run exercises the exact same corpus with zero flakes.
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  return {
    int(maxExclusive: number): number {
      return Math.floor(next() * maxExclusive);
    },
    bool(probability = 0.5): boolean {
      return next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    shuffle<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      }
      return copy;
    },
  };
}

function randomizeCase(rng: ReturnType<typeof createRng>, value: string): string {
  return [...value].map((ch) => (rng.bool() ? ch.toUpperCase() : ch.toLowerCase())).join("");
}

test("Git routes reject other repositories and ambiguous spellings of the admitted path", () => {
  const rng = createRng(0x5eed1a0c);
  for (const repository of ["Fixture/Repository.git", "Org-One/Alpha_Repo"]) {
    const binding = { repository, targetBytes: 8192 };
    const candidates = [
      "other/repo",
      "Fixture/Repository",
      "Org-One/Alpha_Repo2",
      "Org-One/Alpha",
      "Org-Two/Alpha_Repo",
      "Org-One/.",
      "Org-One/..",
      "Org-One/.git",
      "Org-One/.git.git",
      `${repository}%2fother`,
      `${repository}/%2e%2e/other/repo`,
      `${repository}/../other/repo`,
      `/${repository}`,
      repository.replace("/", "//"),
      repository.replace("/", "\\"),
      `${repository}@evil.example`,
      `${repository}#fragment`,
      `${repository}?injected=1`,
      `${repository};param=1`,
      `${repository}\r\nX-Injected: 1`,
      `${repository}\n`,
      `${repository}\0`,
      `${repository}/`,
      `${repository}.git.git`,
      `${repository}.git.git.git`,
      `%2e%2e/${repository}`,
      `../${repository}`,
    ];
    for (const candidate of candidates) {
      const path = `/${randomizeCase(rng, candidate)}`;
      for (const service of ["git-upload-pack", "git-receive-pack"]) {
        // Use the correct method, service and media type to isolate the repository path.
        const discovery = requestHead("GET", `${path}/info/refs?service=${service}`);
        const rpc = requestHead(
          "POST",
          `${path}/${service}`,
          { "content-type": `application/x-${service}-request` },
          { framing: { kind: "length", bytes: 4 } },
        );
        for (const head of [discovery, rpc]) {
          assert.equal(
            classifyGitRoute(head, binding),
            undefined,
            `${repository}: ${JSON.stringify(head.rawTarget)}`,
          );
        }
      }
    }
  }
});

test("narrowing Repository permissions never grants previously denied access", () => {
  const rng = createRng(0x1f2e3d4c);
  // 1. Repository network policy and API limits monotonicity (400 cases).
  const apiRank: Readonly<Record<RepositoryApiLevel, number>> = { none: 0, read: 1, write: 2 };
  const effectiveLimitRank = (level: RepositoryApiLevel | undefined, def: "none" | undefined) => {
    const eff = level ?? def;
    if (eff === "none") {
      return 0;
    }
    if (eff === "read") {
      return 1;
    }
    return 2;
  };
  const optionalLevels: readonly (RepositoryApiLevel | undefined)[] = [
    undefined,
    "none",
    "read",
    "write",
  ];
  const optionalDefaults: readonly ("none" | undefined)[] = [undefined, "none"];
  const buildLimits = (
    def: "none" | undefined,
    issues: RepositoryApiLevel | undefined,
    pullRequests: RepositoryApiLevel | undefined,
  ): RepositoryApiLimits | undefined =>
    def === undefined && issues === undefined && pullRequests === undefined
      ? undefined
      : {
          ...(def !== undefined ? { default: def } : {}),
          ...(issues !== undefined ? { issues } : {}),
          ...(pullRequests !== undefined ? { pull_requests: pullRequests } : {}),
        };

  for (let i = 0; i < 400; i += 1) {
    const def1 = rng.pick(optionalDefaults);
    const def2: "none" | undefined = def1 === "none" ? "none" : rng.pick(optionalDefaults);
    const iss1 = rng.pick(optionalLevels);
    const iss2 = rng.pick(
      optionalLevels.filter((l) => effectiveLimitRank(l, def2) <= effectiveLimitRank(iss1, def1)),
    );
    const pr1 = rng.pick(optionalLevels);
    const pr2 = rng.pick(
      optionalLevels.filter((l) => effectiveLimitRank(l, def2) <= effectiveLimitRank(pr1, def1)),
    );

    const read1 = rng.bool();
    const create1 = read1 && rng.bool();
    const read2 = read1 && rng.bool();
    const create2 = read2 && create1 && rng.bool();

    const lim1 = buildLimits(def1, iss1, pr1);
    const lim2 = buildLimits(def2, iss2, pr2);

    assert.ok(
      apiRank[limitRepositoryApi(lim2, "issues", read2, create2)] <=
        apiRank[limitRepositoryApi(lim1, "issues", read1, create1)],
      "limitRepositoryApi violated monotonicity for issues",
    );
    assert.ok(
      apiRank[limitRepositoryApi(lim2, "pull_requests", read2, create2)] <=
        apiRank[limitRepositoryApi(lim1, "pull_requests", read1, create1)],
      "limitRepositoryApi violated monotonicity for pull_requests",
    );

    // Check effective REST operations when downgrading write->read or tightening apiLimits.
    const access1: "read" | "write" = rng.bool() ? "write" : "read";
    const access2: "read" | "write" = access1 === "read" ? "read" : rng.bool() ? "read" : "write";
    const grant1: RepositoryNetworkGrant = {
      repository: "org-one/repo-a",
      access: access1,
      ...(lim1 !== undefined ? { apiLimits: lim1 } : {}),
    };
    const grant2: RepositoryNetworkGrant = {
      repository: "org-one/repo-a",
      access: access2,
      ...(lim2 !== undefined ? { apiLimits: lim2 } : {}),
    };
    const authority: RepositoryGitRestAuthority = [
      {
        repository: "org-one/repo-a",
        readIssues: read1,
        ...(create1 ? { createIssues: true as const } : {}),
        ...(read1 ? { readPullRequests: true as const } : {}),
        ...(create1 ? { createPullRequests: true as const } : {}),
      },
    ];
    const ops1 = repositoryGitRestOperations([grant1], authority)[0]!;
    const ops2 = repositoryGitRestOperations([grant2], authority)[0]!;
    assert.ok(apiRank[ops2.issues] <= apiRank[ops1.issues]);
    assert.ok(apiRank[ops2.pull_requests] <= apiRank[ops1.pull_requests]);

    // Check admitRepositoryNetworkPolicy ceiling downgrade monotonicity.
    const ceiling1: RepositoryNetworkPolicyCeiling = [
      { repository: "org-one/repo-a", access: "write" },
      { repository: "org-one/repo-b", access: "write" },
    ];
    const ceiling2: RepositoryNetworkPolicyCeiling = rng.bool()
      ? [{ repository: "org-one/repo-a", access: "read" }]
      : [
          { repository: "org-one/repo-a", access: "read" },
          { repository: "org-one/repo-b", access: "read" },
        ];
    const candidateGrants: RepositoryNetworkGrant[] = [
      { repository: "org-one/repo-a", access: rng.pick(["read", "write"]) },
      ...(rng.bool()
        ? [{ repository: "org-one/repo-b", access: rng.pick(["read", "write"] as const) }]
        : []),
    ];
    const admits = (grants: RepositoryNetworkGrant[], ceiling: RepositoryNetworkPolicyCeiling) => {
      try {
        admitRepositoryNetworkPolicy(grants, ceiling);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(admits(candidateGrants, ceiling1), true);
    assert.equal(
      admits(candidateGrants, ceiling2),
      candidateGrants.every(
        (grant) =>
          grant.access === "read" &&
          ceiling2.some((limit) => limit.repository === grant.repository),
      ),
      "a read-only ceiling must reject write grants and repositories outside it",
    );

    // Check restrictRepositoryPullRequestCreation never adds createPullRequests when a repo is dropped.
    const fullCreds = [{ repository: "org-one/repo-a" }, { repository: "org-one/repo-b" }];
    const restricted = restrictRepositoryPullRequestCreation(authority, fullCreds, [grant2]);
    assert.equal(restricted[0]!.createPullRequests, undefined);
  }

  // 2. Registry network-grant monotonicity: downgrading contents write -> read never grants write.
  const makeRegistry = (contents: "read" | "write") =>
    validateGitHubRepositoryRegistry(
      {
        version: 1,
        backendId: "github",
        providerInstanceId: "github",
        appId: "10",
        githubInstallationId: "20",
        maximumDurationSeconds: 3600,
        repositories: [
          {
            repositoryRef: "repo-a",
            repositoryId: "101",
            repository: "org-one/repo-a",
            namespaces: [
              {
                namespaceId: "ns-1",
                profiles: ["github-repository"],
                nativeGit: "v1",
                permissions: { metadata: "read", contents },
              },
            ],
          },
        ],
      },
      "github",
    );
  const writePolicy = new GitHubRepositoryPolicy(
    { driverId: "repo", backendId: "github" },
    makeRegistry("write"),
    { sessionDurationSeconds: 600 },
  );
  const readPolicy = new GitHubRepositoryPolicy(
    { driverId: "repo", backendId: "github" },
    makeRegistry("read"),
    { sessionDurationSeconds: 600 },
  );
  for (const grant of [
    { repository: "org-one/repo-a", access: "read" as const },
    { repository: "org-one/repo-a", access: "write" as const },
    { repository: "org-one/other", access: "read" as const },
    { repository: "org-one/other", access: "write" as const },
  ]) {
    const allowedWrite = writePolicy.repositoryNetworkPolicyAllows({ namespaceId: "ns-1", grant });
    const allowedRead = readPolicy.repositoryNetworkPolicyAllows({ namespaceId: "ns-1", grant });
    if (!allowedWrite) {
      assert.equal(allowedRead, false);
    }
    assert.equal(
      allowsGitHubRepositoryNetworkGrant(makeRegistry("read"), { namespaceId: "ns-1", grant }),
      allowedRead,
    );
  }
  assert.equal(
    readPolicy.repositoryNetworkPolicyAllows({
      namespaceId: "ns-1",
      grant: { repository: "org-one/repo-a", access: "write" },
    }),
    false,
  );
});

test("idempotent canonicalization and round-trip consistency on valid owner/repo identities including literal .git names", () => {
  const rng = createRng(0xca01ca17);
  const owners = ["Fixture", "Org-One", "a1", "Team-Alpha-9", "octocat"];
  const names = ["Repository.git", "my.repo.git", "Alpha_Repo", "plain-repo", "v1.2.3", "a.b_c-d"];

  // 1. Canonical route classification & round-trip for 250 generated owner/repo identities.
  for (let i = 0; i < 250; i += 1) {
    const owner = rng.pick(owners);
    const name = rng.pick(names);
    const repository = `${owner}/${name}`;
    const casedBare = randomizeCase(rng, repository);
    const casedWithTransportGit = `${randomizeCase(rng, repository)}.${randomizeCase(rng, "git")}`;

    const service = rng.pick(["git-upload-pack", "git-receive-pack"]);
    const binding = { repository, targetBytes: 8192 };
    const bareRoute = classifyGitRoute(
      requestHead("GET", `/${casedBare}/info/refs?service=${service}`),
      binding,
    );
    const suffixedRoute = classifyGitRoute(
      requestHead("GET", `/${casedWithTransportGit}/info/refs?service=${service}`),
      binding,
    );
    assert.ok(bareRoute, `expected bare spelling ${casedBare} to classify`);
    assert.ok(suffixedRoute, `expected .git spelling ${casedWithTransportGit} to classify`);
    assert.deepEqual(bareRoute, suffixedRoute);
    assert.equal(bareRoute.target, `/${repository}.git/info/refs?service=${service}`);

    // Re-classifying the canonical target is strictly idempotent.
    const roundTripped = classifyGitRoute(requestHead("GET", bareRoute.target), binding);
    assert.deepEqual(roundTripped, bareRoute);

    // Extra `.git` transport suffix beyond one is always denied.
    const doubleSuffixed = classifyGitRoute(
      requestHead("GET", `/${repository}.git.git/info/refs?service=${service}`),
      binding,
    );
    assert.equal(doubleSuffixed, undefined);

    // For literal `.git` repo names, stripping `.git` must NOT match.
    if (name.toLowerCase().endsWith(".git")) {
      const stripped = repository.slice(0, -4);
      const strippedRoute = classifyGitRoute(
        requestHead("GET", `/${stripped}/info/refs?service=${service}`),
        binding,
      );
      assert.equal(strippedRoute, undefined);
    }

    // matchesConfiguredGitHubRepository is case-insensitive and idempotent on lowercased form.
    const configured = { repository: repository.toLowerCase(), repositoryId: "12345" };
    assert.equal(
      matchesConfiguredGitHubRepository(configured, {
        repository: casedBare,
        repositoryId: "12345",
      }),
      true,
    );
    assert.equal(
      matchesConfiguredGitHubRepository(configured, {
        repository: repository.toLowerCase(),
        repositoryId: "12345",
      }),
      true,
    );
    assert.equal(
      matchesConfiguredGitHubRepository(configured, {
        repository: casedBare,
        repositoryId: "99999",
      }),
      false,
    );
  }

  // 2. Network policy and apiLimits canonicalization idempotence (200 cases).
  const repoPool = [
    "org-a/repo-1",
    "org-a/repo-2",
    "org-b/repo-alpha",
    "org-c/repo.v1",
    "org-d/service_api",
  ];
  const levels: readonly RepositoryApiLevel[] = ["none", "read", "write"];

  for (let i = 0; i < 200; i += 1) {
    const count = 1 + rng.int(repoPool.length);
    const chosen = rng.shuffle(repoPool).slice(0, count);
    const ceiling: RepositoryNetworkPolicyCeiling = chosen.map((repository) => ({
      repository,
      access: "write",
    }));
    const grants: RepositoryNetworkGrant[] = chosen.map((repository) => {
      const access = rng.pick(["read", "write"] as const);
      if (rng.bool(0.3)) {
        return { repository, access };
      }
      // Deliberately insert apiLimits keys in randomized order to test canonical key sorting.
      const entries = rng.shuffle<[string, unknown]>([
        ...(rng.bool() ? [["default", "none"] as [string, unknown]] : []),
        ["issues", rng.pick(levels)],
        ["pull_requests", rng.pick(levels)],
      ]);
      return {
        repository,
        access,
        apiLimits: parseRepositoryApiLimits(Object.fromEntries(entries)),
      };
    });

    const policy1 = admitRepositoryNetworkPolicy(grants, ceiling)!;
    const policy2 = admitRepositoryNetworkPolicy(rng.shuffle(grants), rng.shuffle(ceiling))!;
    const policy3 = admitRepositoryNetworkPolicy(policy1.grants, ceiling)!;

    assert.equal(policy1.identity, policy2.identity);
    assert.equal(policy1.identity, policy3.identity);
    assert.deepEqual(policy1.grants, policy2.grants);
    assert.deepEqual(policy1.grants, policy3.grants);
    assert.equal(isCanonicalRepositoryNetworkPolicy(policy1), true);
    assert.equal(isCanonicalRepositoryGrantList(policy1.grants), true);
  }

  // 3. Registry validation idempotence across case/order variations.
  const rawRegistry = {
    version: 1 as const,
    backendId: "github",
    providerInstanceId: "github",
    appId: "10",
    githubInstallationId: "20",
    maximumDurationSeconds: 3600,
    repositories: [
      {
        repositoryRef: "zeta",
        repositoryId: "202",
        repository: "Fixture/Repository.git",
        namespaces: [
          {
            namespaceId: "ns-b",
            profiles: ["github-repository" as const],
            permissions: { pull_requests: "read", metadata: "read", contents: "write" },
          },
          {
            namespaceId: "ns-a",
            profiles: ["github-repository" as const],
            permissions: { contents: "write", metadata: "read", pull_requests: "read" },
          },
        ],
      },
      {
        repositoryRef: "alpha",
        repositoryId: "101",
        repository: "Org-One/Alpha_Repo",
        namespaces: [
          {
            namespaceId: "ns-a",
            profiles: ["github-repository" as const],
            permissions: { metadata: "read", contents: "read" },
          },
        ],
      },
    ],
  };
  const validated1 = validateGitHubRepositoryRegistry(rawRegistry, "github");
  const validated2 = validateGitHubRepositoryRegistry(validated1, "github");
  assert.deepEqual(validated2, validated1);
  assert.equal(validated1.repositories[1]!.repository, "fixture/repository.git");
});
