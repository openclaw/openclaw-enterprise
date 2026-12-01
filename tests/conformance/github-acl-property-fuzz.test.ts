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
import {
  classifyRoute,
  type GitHubGraphqlMode,
} from "../../apps/controller/src/drivers/repo/github/access/routes/classification.ts";
import { selectGitHubRequest } from "../../apps/controller/src/drivers/repo/github/access/routes/request-selection.ts";
import type { GitHubTokenProfile } from "../../apps/controller/src/drivers/repo/github/access/types.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { compileOpenShellBoundGitRule } from "../../apps/controller/src/drivers/sandbox/openshell-git-network-policy.ts";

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

const FIXED_UUID = () => "00000000-0000-4000-8000-000000000001";

function randomizeCase(rng: ReturnType<typeof createRng>, value: string): string {
  return [...value].map((ch) => (rng.bool() ? ch.toUpperCase() : ch.toLowerCase())).join("");
}

function makeGitHubRequest(options: {
  host?: string;
  port?: number;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: string;
  headers?: readonly (readonly [string, string])[];
  body?: Uint8Array;
}) {
  return {
    target: {
      reportedScheme: "https" as const,
      host: options.host ?? "github.com",
      port: options.port ?? 443,
      method: options.method ?? "GET",
      path: options.path,
      query: options.query ?? "",
    },
    headers: options.headers ?? [],
    body: options.body ?? new Uint8Array(),
  };
}

function makeRequestHead(options: {
  method?: string;
  rawTarget: string;
  headers?: Readonly<Record<string, string>>;
  contentEncoding?: "identity" | "gzip";
  bytes?: number;
}) {
  return {
    method: options.method ?? "GET",
    rawTarget: options.rawTarget,
    headers: options.headers ?? {},
    receivedMonoMs: 1,
    contentEncoding: options.contentEncoding ?? "identity",
    framing: { kind: "length" as const, bytes: options.bytes ?? 0 },
  };
}

test("default-deny property fuzz: selectGitHubRequest and classifyRoute refuse 1,200+ adversarial paths and hosts", () => {
  const rng = createRng(0x5eed1a0c);
  const admitted = [
    { repository: "Fixture/Repository.git" },
    { repository: "Org-One/Alpha_Repo" },
  ] as const;
  const scope = { scope: "github-repository" as const, repositories: admitted };

  const unadmittedRepos = [
    "other/repo",
    "Fixture/Repository",
    "Fixture/Repository.git.git.git",
    "Org-One/Alpha_Repo.git.git",
    "Org-One/Alpha_Repo2",
    "Org-One/Alpha",
    "Org-Two/Alpha_Repo",
    "Org-One/.",
    "Org-One/..",
    "Org-One/.git",
    "Org-One/.git.git",
  ];
  const adversarialMutations = [
    (r: string) => `${r}%2fother`,
    (r: string) => `${r}/%2e%2e/other/repo`,
    (r: string) => `${r}/../other/repo`,
    (r: string) => `/${r}`,
    (r: string) => r.replace("/", "//"),
    (r: string) => r.replace("/", "\\"),
    (r: string) => `${r}@evil.example`,
    (r: string) => `${r}#fragment`,
    (r: string) => `${r}?injected=1`,
    (r: string) => `${r};param=1`,
    (r: string) => `${r}\r\nX-Injected: 1`,
    (r: string) => `${r}\n`,
    (r: string) => `${r}\0`,
    (r: string) => `${r}/`,
    (r: string) => `${r}.git.git`,
    (r: string) => `${r}.git.git.git`,
    (r: string) => `%2e%2e/${r}`,
    (r: string) => `../${r}`,
  ];
  const alternateHosts = [
    "evil.github.com",
    "github.com.evil.example",
    "api.github.com.evil.example",
    "github.com.",
    "GITHUB.COM",
    "API.GITHUB.COM",
    "user@github.com",
    "github.com:443",
    "127.0.0.1",
    "localhost",
  ];
  const gitSuffixes = [
    { suffix: "/info/refs", method: "GET" as const, query: "service=git-upload-pack" },
    { suffix: "/info/refs", method: "GET" as const, query: "service=git-receive-pack" },
    { suffix: "/git-upload-pack", method: "POST" as const, query: "" },
    { suffix: "/git-receive-pack", method: "POST" as const, query: "" },
  ];
  const restSuffixes = ["", "/issues", "/pulls", "/contents/README.md", "/git/refs"];
  const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

  const admittedGitSpellings = new Set(
    admitted.flatMap(({ repository }) => {
      const lower = repository.toLowerCase();
      return [lower, `${lower}.git`];
    }),
  );
  const admittedRestSpellings = new Set(admitted.map(({ repository }) => repository.toLowerCase()));

  let checked = 0;

  // 1. Unadmitted repos and mutated admitted repos on github.com and api.github.com (600 cases).
  for (let i = 0; i < 600; i += 1) {
    const isGit = rng.bool();
    let candidate: string;
    // Guarantee the mutated candidate is genuinely outside the admitted set (e.g. don't turn
    // unadmitted "Fixture/Repository" + ".git.git" back into the valid transport spelling of
    // literal "Fixture/Repository.git").
    for (;;) {
      const useMutatedAdmitted = rng.bool(0.6);
      const baseRepo = useMutatedAdmitted
        ? rng.pick(admitted).repository
        : rng.pick(unadmittedRepos);
      const cased = randomizeCase(rng, baseRepo);
      const mutated =
        useMutatedAdmitted || rng.bool(0.4) ? rng.pick(adversarialMutations)(cased) : cased;
      const lower = mutated.toLowerCase();
      if (isGit ? !admittedGitSpellings.has(lower) : !admittedRestSpellings.has(lower)) {
        candidate = mutated;
        break;
      }
    }
    if (isGit) {
      const endpoint = rng.pick(gitSuffixes);
      const path = `/${candidate}${endpoint.suffix}${rng.bool(0.2) ? "/" : ""}`;
      const contentType =
        endpoint.suffix === "/git-upload-pack"
          ? "application/x-git-upload-pack-request"
          : "application/x-git-receive-pack-request";
      const res = selectGitHubRequest(
        makeGitHubRequest({
          host: "github.com",
          method: endpoint.method,
          path,
          query: endpoint.query,
          headers: endpoint.method === "POST" ? [["content-type", contentType]] : [],
          body: endpoint.method === "POST" ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array(),
        }),
        scope,
        FIXED_UUID,
      );
      assert.equal(
        "denied" in res,
        true,
        `expected git default-deny for path=${JSON.stringify(path)} query=${JSON.stringify(endpoint.query)}`,
      );

      // Also verify classifyRoute denies every mutated/unadmitted target against both admitted repos.
      const rawTarget = path + (endpoint.query ? `?${endpoint.query}` : "");
      for (const repo of admitted) {
        const route = classifyRoute(
          makeRequestHead({
            method: endpoint.method,
            rawTarget,
            headers: endpoint.method === "POST" ? { "content-type": contentType } : {},
            bytes: endpoint.method === "POST" ? 4 : 0,
          }),
          {
            repository: repo.repository,
            profile: "git-full",
            targetBytes: 8192,
            graphql: "token-bounded",
          },
        );
        assert.equal(
          route,
          undefined,
          `classifyRoute unexpectedly allowed ${JSON.stringify(rawTarget)} for ${repo.repository}`,
        );
      }
    } else {
      const restTail = rng.pick(restSuffixes);
      const path = `/repos/${candidate}${restTail}${rng.bool(0.2) ? "/" : ""}`;
      const method = rng.pick(methods);
      const res = selectGitHubRequest(
        makeGitHubRequest({
          host: "api.github.com",
          method,
          path,
          query: "",
          headers:
            method === "POST" || method === "PATCH" ? [["content-type", "application/json"]] : [],
          body:
            method === "POST" || method === "PATCH"
              ? new TextEncoder().encode('{"title":"x"}')
              : new Uint8Array(),
        }),
        scope,
        FIXED_UUID,
      );
      assert.equal(
        "denied" in res,
        true,
        `expected REST default-deny for ${method} ${JSON.stringify(path)}`,
      );
    }
    checked += 1;
  }

  // 2. Valid admitted paths sent to alternate hosts or non-443 ports must always be denied (300 cases).
  for (let i = 0; i < 300; i += 1) {
    const repo = randomizeCase(rng, rng.pick(admitted).repository);
    const badHost = rng.bool(0.75);
    const host = badHost ? rng.pick(alternateHosts) : rng.pick(["github.com", "api.github.com"]);
    const port = badHost ? rng.pick([443, 80, 8443]) : rng.pick([80, 8080, 8443, 0, 444]);
    const isApi = rng.bool();
    const path = isApi ? `/repos/${repo}/issues` : `/${repo}/info/refs`;
    const query = isApi ? "" : "service=git-upload-pack";
    const res = selectGitHubRequest(
      makeGitHubRequest({ host, port, method: "GET", path, query }),
      scope,
      FIXED_UUID,
    );
    assert.equal(
      "denied" in res,
      true,
      `expected origin mismatch denial for ${host}:${port}${path}`,
    );
    checked += 1;
  }

  // 3. Dedicated credential issuance endpoints and case-mangled /REPOS/ prefixes (300 cases).
  const forbiddenApiPatterns = [
    (r: string) => `/repos/${r}/keys`,
    (r: string) => `/repos/${r}/actions/runners/registration-token`,
    (r: string) => `/repos/${r}/actions/runners/remove-token`,
    (r: string) => `/repos/${r}/actions/runners/generate-jitconfig`,
    (r: string) => `/REPOS/${r}/issues`,
    (r: string) => `/Repos/${r}`,
    (r: string) => `//repos/${r}`,
  ];
  for (let i = 0; i < 300; i += 1) {
    const repo = randomizeCase(rng, rng.pick(admitted).repository);
    const path = rng.pick(forbiddenApiPatterns)(repo);
    const method = path.startsWith("/repos/") ? "POST" : rng.pick(["GET", "POST"] as const);
    const res = selectGitHubRequest(
      makeGitHubRequest({
        host: "api.github.com",
        method,
        path,
        headers: method === "POST" ? [["content-type", "application/json"]] : [],
        body: method === "POST" ? new TextEncoder().encode("{}") : new Uint8Array(),
      }),
      scope,
      FIXED_UUID,
    );
    assert.equal(
      "denied" in res,
      true,
      `expected denial for forbidden endpoint ${method} ${JSON.stringify(path)}`,
    );
    checked += 1;
  }

  assert.equal(checked, 1200);
});

test("strict monotonicity property fuzz: downgrading profiles, GraphQL modes, repo sets, or ACLs never grants previously denied access", () => {
  const rng = createRng(0x1f2e3d4c);
  const repository = "Fixture/Repository.git";

  // 1. classifyRoute monotonicity along profile downgrade chain and GraphQL downgrade chain (500 requests).
  const profileChains: readonly (readonly GitHubTokenProfile[])[] = [
    ["git-full", "git-write", "git-read", "metadata-read"],
    ["git-ref-draft-pr", "git-ref-write"],
  ];
  const graphqlChain: readonly GitHubGraphqlMode[] = ["token-bounded", "read-only", "deny"];
  const candidateTargets = [
    `/${repository}/info/refs?service=git-upload-pack`,
    `/${repository}/info/refs?service=git-receive-pack`,
    `/${repository}.git/git-upload-pack`,
    `/${repository}.git/git-receive-pack`,
    `/repos/${repository}`,
    `/repos/${repository}/readme`,
    `/repos/${repository}/pulls`,
    `/repos/${repository}/pulls?state=open&per_page=10`,
    `/repos/${repository}/pulls/42`,
    `/repos/${repository}/issues`,
    `/repos/${repository}/issues/7`,
    `/repos/${repository}/issues/7/comments`,
    `/repos/${repository}/issues/comments/99`,
    `/meta`,
    `/graphql`,
    `/repos/other/repo`,
    `/repos/${repository}/keys`,
  ];
  const candidateMethods = ["GET", "POST", "PATCH", "DELETE", "PUT"] as const;
  const candidateContentTypes = [
    undefined,
    "application/json",
    "application/vnd.github+json",
    "application/x-git-upload-pack-request",
    "application/x-git-receive-pack-request",
    "text/plain",
  ];
  const candidateAccepts = [
    undefined,
    "*/*",
    "application/json",
    "application/vnd.github+json",
    "application/vnd.github.v3.diff",
    "application/vnd.github.raw",
  ];

  for (let i = 0; i < 500; i += 1) {
    const headers: Record<string, string> = {};
    const ct = rng.pick(candidateContentTypes);
    if (ct !== undefined) {
      headers["content-type"] = ct;
    }
    const accept = rng.pick(candidateAccepts);
    if (accept !== undefined) {
      headers.accept = accept;
    }
    if (rng.bool(0.2)) {
      headers["git-protocol"] = rng.pick(["version=2", "version=1"]);
    }
    const head = makeRequestHead({
      method: rng.pick(candidateMethods),
      rawTarget: rng.pick(candidateTargets),
      headers,
      contentEncoding: rng.bool(0.85) ? "identity" : "gzip",
    });

    for (const chain of profileChains) {
      const graphql = rng.pick(graphqlChain);
      let previouslyDenied = false;
      for (const profile of chain) {
        const allowed =
          classifyRoute(head, { repository, profile, targetBytes: 8192, graphql }) !== undefined;
        if (previouslyDenied) {
          assert.equal(
            allowed,
            false,
            `monotonicity violation: profile ${profile} allowed request denied by broader profile`,
          );
        }
        if (!allowed) {
          previouslyDenied = true;
        }
      }
    }

    // GraphQL mode downgrade: token-bounded -> read-only -> deny.
    const profile = rng.pick(profileChains[0]!);
    let previouslyDenied = false;
    for (const graphql of graphqlChain) {
      const allowed =
        classifyRoute(head, { repository, profile, targetBytes: 8192, graphql }) !== undefined;
      if (previouslyDenied) {
        assert.equal(
          allowed,
          false,
          `monotonicity violation: graphql=${graphql} allowed request denied by broader mode`,
        );
      }
      if (!allowed) {
        previouslyDenied = true;
      }
    }
  }

  // 2. selectGitHubRequest monotonicity when narrowing admitted repository set (300 requests).
  const fullSet = [
    { repository: "Fixture/Repository.git" },
    { repository: "Org-One/Alpha_Repo" },
    { repository: "Org-Two/Beta-Repo" },
  ];
  const narrowedSet = fullSet.slice(0, 1);
  for (let i = 0; i < 300; i += 1) {
    const repo = randomizeCase(rng, rng.pick([...fullSet.map((r) => r.repository), "Other/Repo"]));
    const isApi = rng.bool();
    const request = makeGitHubRequest({
      host: isApi ? "api.github.com" : "github.com",
      method: isApi ? rng.pick(["GET", "POST"]) : "GET",
      path: isApi
        ? `/repos/${repo}${rng.pick(["", "/issues", "/pulls"])}`
        : `/${repo}${rng.bool() ? ".git" : ""}/info/refs`,
      query: isApi ? "" : rng.pick(["service=git-upload-pack", "service=git-receive-pack"]),
      headers: isApi ? [["content-type", "application/json"]] : [],
    });
    const fullAllowed =
      "selected" in
      selectGitHubRequest(
        request,
        { scope: "github-repository", repositories: fullSet },
        FIXED_UUID,
      );
    const narrowedAllowed =
      "selected" in
      selectGitHubRequest(
        request,
        { scope: "github-repository", repositories: narrowedSet },
        FIXED_UUID,
      );
    if (!fullAllowed) {
      assert.equal(
        narrowedAllowed,
        false,
        `narrowed repository set granted request denied by superset: ${request.target.path}`,
      );
    }
  }

  // 3. Repository network policy, API limits, and OpenShell rule compiler monotonicity (400 cases).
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

  const provider = `oce-github-installation-${"a".repeat(32)}`;
  const binaries = ["/usr/bin/git", "/usr/local/bin/gh"];

  const ruleKeySet = (compiled: ReturnType<typeof compileOpenShellBoundGitRule>) => {
    const keys = new Set<string>();
    for (const ep of compiled.endpoints) {
      if ("rules" in ep) {
        for (const rule of ep.rules) {
          keys.add(`${ep.host}|${ep.path ?? ""}|${JSON.stringify(rule)}`);
        }
      }
    }
    return keys;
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

    // Check OpenShell bound rule monotonicity when downgrading write->read or tightening apiLimits.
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

    const rules1 = ruleKeySet(
      compileOpenShellBoundGitRule([grant1], provider, binaries, authority),
    );
    const rules2 = ruleKeySet(
      compileOpenShellBoundGitRule([grant2], provider, binaries, authority),
    );
    for (const rule of rules2) {
      assert.equal(
        rules1.has(rule),
        true,
        `downgraded grant introduced new OpenShell rule: ${rule}`,
      );
    }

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

  // 4. Registry network-grant monotonicity: downgrading contents write -> read never grants write.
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
    const bareRoute = classifyRoute(
      makeRequestHead({ method: "GET", rawTarget: `/${casedBare}/info/refs?service=${service}` }),
      { repository, profile: "git-write", targetBytes: 8192, graphql: "deny" },
    );
    const suffixedRoute = classifyRoute(
      makeRequestHead({
        method: "GET",
        rawTarget: `/${casedWithTransportGit}/info/refs?service=${service}`,
      }),
      { repository, profile: "git-write", targetBytes: 8192, graphql: "deny" },
    );
    assert.ok(bareRoute, `expected bare spelling ${casedBare} to classify`);
    assert.ok(suffixedRoute, `expected .git spelling ${casedWithTransportGit} to classify`);
    assert.deepEqual(bareRoute, suffixedRoute);
    assert.equal(bareRoute.target, `/${repository}.git/info/refs?service=${service}`);

    // Re-classifying the canonical target is strictly idempotent.
    const roundTripped = classifyRoute(
      makeRequestHead({ method: "GET", rawTarget: bareRoute.target }),
      { repository, profile: "git-write", targetBytes: 8192, graphql: "deny" },
    );
    assert.deepEqual(roundTripped, bareRoute);

    // Extra `.git` transport suffix beyond one is always denied.
    const doubleSuffixed = classifyRoute(
      makeRequestHead({
        method: "GET",
        rawTarget: `/${repository}.git.git/info/refs?service=${service}`,
      }),
      { repository, profile: "git-write", targetBytes: 8192, graphql: "deny" },
    );
    assert.equal(doubleSuffixed, undefined);

    // For literal `.git` repo names, stripping `.git` must NOT match.
    if (name.toLowerCase().endsWith(".git")) {
      const stripped = repository.slice(0, -4);
      const strippedRoute = classifyRoute(
        makeRequestHead({ method: "GET", rawTarget: `/${stripped}/info/refs?service=${service}` }),
        { repository, profile: "git-write", targetBytes: 8192, graphql: "deny" },
      );
      assert.equal(strippedRoute, undefined);

      const scope = { scope: "github-repository" as const, repositories: [{ repository }] };
      assert.equal(
        "selected" in
          selectGitHubRequest(
            makeGitHubRequest({
              host: "github.com",
              path: `/${casedBare}/info/refs`,
              query: `service=${service}`,
            }),
            scope,
            FIXED_UUID,
          ),
        true,
      );
      assert.equal(
        "selected" in
          selectGitHubRequest(
            makeGitHubRequest({
              host: "github.com",
              path: `/${casedWithTransportGit}/info/refs`,
              query: `service=${service}`,
            }),
            scope,
            FIXED_UUID,
          ),
        true,
      );
      assert.equal(
        "denied" in
          selectGitHubRequest(
            makeGitHubRequest({
              host: "github.com",
              path: `/${stripped}/info/refs`,
              query: `service=${service}`,
            }),
            scope,
            FIXED_UUID,
          ),
        true,
      );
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

  // 2. Network policy, apiLimits, registry, and OpenShell compiler canonicalization idempotence (200 cases).
  const repoPool = [
    "org-a/repo-1",
    "org-a/repo-2",
    "org-b/repo-alpha",
    "org-c/repo.v1",
    "org-d/service_api",
  ];
  const levels: readonly RepositoryApiLevel[] = ["none", "read", "write"];
  const provider = `oce-github-installation-${"b".repeat(32)}`;
  const binaries = ["/usr/bin/git"];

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

    const compiled1 = compileOpenShellBoundGitRule(grants, provider, binaries);
    const compiled2 = compileOpenShellBoundGitRule(rng.shuffle(grants), provider, binaries);
    assert.deepEqual(compiled1, compiled2);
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
