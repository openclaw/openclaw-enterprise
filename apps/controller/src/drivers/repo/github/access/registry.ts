import {
  createRepositorySlugPattern,
  isGitHubRepositoryPermissions,
  parseGitHubNumericId,
  type GitHubRepositoryGrant,
} from "./repository-grant.ts";
import {
  limitRepositoryApi,
  repositoryGitRestOperations,
  restrictRepositoryPullRequestCreation,
  type RepositoryGitDeliveryResolver,
  type RepositoryGitRestAuthority,
} from "../../access/delivery.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type {
  AdmittedRepositoryBinding,
  CredentialInjectionRule,
  DeploymentRequestMatch,
  GitHubAppInstallationCredentialSource,
  GitHubAppRepositorySelection,
  githubInstallationProfile as installationProfile,
  maxGitHubPolicyRepositories,
  RepositoryApiLevel,
  RepositoryApiLimits,
  RepositoryApprovalScope,
  RepositoryBindingRequest,
  RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { isGitHubProfile, type GitHubProfile } from "./types.ts";
import {
  githubCapabilityPolicy,
  draftPullCapabilityPolicy,
  gitOnlyCapabilityPolicy,
  permissionsForProfile,
} from "./profiles.ts";
import {
  hasControlCharacter,
  normalizePushRefAllowlist,
  isWellFormedBranchRef,
} from "../../access/client-contracts.ts";

export const GITHUB_REPOSITORY_REGISTRY_MAX_BYTES = 256 * 1024;
// Keep the credential service's runtime boundary closed while checking the shared profile contract.
export const githubInstallationProfile: typeof installationProfile = "github-installation";
const maxRepositories: typeof maxGitHubPolicyRepositories = 1000;

export interface GitHubRepositoryRegistration {
  readonly repositoryRef: string;
  readonly repositoryId?: string;
  readonly repository: string;
  readonly namespaces: readonly Readonly<{
    namespaceId: string;
    profiles: readonly (GitHubProfile | "github-repository")[];
    permissions?: Readonly<Record<string, string>>;
    /** Select deployment-scoped native Git for this repository registration. */
    nativeGit?: "v1";
    /** Narrow the eligible REST routes for this native registration. */
    apiLimits?: RepositoryApiLimits;
    allowStandingApproval?: true;
    pushRefAllowlist?: readonly string[];
    transport?: "git-only" | "git-and-draft-pr";
    pullRequestBase?: string;
    /** Operator opt-out of the one-draft-per-grant limit on the OpenShell Git route
     * (finding 2147). Absent means one draft per grant. */
    draftPullLimit?: "none";
  }>[];
}

/** Installation access is registered separately: it has no repository ID, slug or ref scope. */
export interface GitHubInstallationAccess {
  readonly repositoryRef: string;
  readonly namespaces: readonly Readonly<{
    namespaceId: string;
    accessMode: "installation";
    allowStandingApproval?: true;
  }>[];
}

export interface GitHubRepositoryRegistry {
  /** Live limits change independently. The revision freezes granted routes separately. */
  readonly live?: true;
  readonly repositoryReads?: true;
  readonly version: 1;
  readonly backendId: string;
  readonly providerInstanceId: string;
  readonly appId: string;
  readonly githubInstallationId: string;
  readonly maximumDurationSeconds: number;
  readonly allowStandingApprovals?: true;
  readonly repositories: readonly GitHubRepositoryRegistration[];
  readonly installationAccess?: GitHubInstallationAccess;
}

const selectorPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const backendPattern = /^(?!\s)(?!.*\s$).{1,200}$/;
const repositoryPattern = createRepositorySlugPattern();
const repositoryNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function invalid(): never {
  throw new Error("invalid-repository-registry");
}

function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return invalid();
  }
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    return invalid();
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, pattern = selectorPattern): string {
  if (typeof value !== "string" || !pattern.test(value) || hasControlCharacter(value)) {
    return invalid();
  }
  return value;
}

function numericId(value: unknown): string {
  if (typeof value !== "string" || parseGitHubNumericId(value) === undefined) {
    return invalid();
  }
  return value;
}

function profile(value: unknown): GitHubProfile | "github-repository" {
  if (!isGitHubProfile(value) && value !== "github-repository") {
    return invalid();
  }
  return value;
}

function array(value: unknown, maximum: number, minimum = 1): unknown[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    return invalid();
  }
  return value;
}

function unique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) {
    invalid();
  }
}

function canonicalPermissions(
  permissions: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(Object.entries(permissions).sort(([a], [b]) => a.localeCompare(b))),
  );
}

function validateInstallationAccess(value: unknown): GitHubInstallationAccess {
  const { repositoryRef, namespaces } = object(value, ["repositoryRef", "namespaces"]);
  const policies = array(namespaces, 128).map((candidate) => {
    const { namespaceId, accessMode, allowStandingApproval } = object(candidate, [
      "namespaceId",
      "accessMode",
      "allowStandingApproval",
    ]);
    if (
      accessMode !== "installation" ||
      (allowStandingApproval !== undefined && allowStandingApproval !== true)
    ) {
      return invalid();
    }
    return Object.freeze({
      namespaceId: text(namespaceId),
      accessMode,
      ...(allowStandingApproval === true && { allowStandingApproval: true as const }),
    });
  });
  unique(policies.map((policy) => policy.namespaceId));
  policies.sort((a, b) => a.namespaceId.localeCompare(b.namespaceId, "en"));
  return Object.freeze({ repositoryRef: text(repositoryRef), namespaces: Object.freeze(policies) });
}

/** The same immutable nonsecret authority is loaded by API, worker, and service. */
export function validateGitHubRepositoryRegistry(
  value: unknown,
  expectedBackendId?: string,
  options: {
    readonly allowNameOnlyNativeRepositories?: boolean;
    readonly live?: boolean;
    readonly repositoryReads?: boolean;
  } = {},
): GitHubRepositoryRegistry {
  const root = object(value, [
    "version",
    "backendId",
    "providerInstanceId",
    "appId",
    "githubInstallationId",
    "maximumDurationSeconds",
    "allowStandingApprovals",
    "repositories",
    "installationAccess",
  ]);
  const backendId = text(root.backendId, backendPattern);
  if (root.version !== 1 || (expectedBackendId !== undefined && backendId !== expectedBackendId)) {
    return invalid();
  }
  const maximumDurationSeconds = root.maximumDurationSeconds;
  if (
    typeof maximumDurationSeconds !== "number" ||
    !Number.isSafeInteger(maximumDurationSeconds) ||
    maximumDurationSeconds < 1 ||
    maximumDurationSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
  ) {
    return invalid();
  }
  if (Object.hasOwn(root, "allowStandingApprovals") && root.allowStandingApprovals !== true) {
    return invalid();
  }
  const installationAccess = Object.hasOwn(root, "installationAccess")
    ? validateInstallationAccess(root.installationAccess)
    : undefined;
  let namespaceRows = installationAccess?.namespaces.length ?? 0;
  // Administrators can register the App before granting access to any repositories.
  const entries = array(root.repositories, maxRepositories, 0);
  const repositories = entries.map((candidate) => {
    const entry = object(candidate, ["repositoryRef", "repositoryId", "repository", "namespaces"]);
    const namespaces = array(entry.namespaces, 128).map((candidatePolicy) => {
      const policy = object(candidatePolicy, [
        "namespaceId",
        "profiles",
        "permissions",
        "nativeGit",
        "apiLimits",
        "allowStandingApproval",
        "pushRefAllowlist",
        "transport",
        "pullRequestBase",
        "draftPullLimit",
      ]);
      const profiles = array(policy.profiles, 4).map(profile).sort();
      unique(profiles);
      const selected = profiles.includes("github-repository");
      if (
        selected
          ? !isGitHubRepositoryPermissions(policy.permissions) ||
            profiles.length !== 1 ||
            ["transport", "pushRefAllowlist", "pullRequestBase", "draftPullLimit"].some((k) =>
              Object.hasOwn(policy, k),
            )
          : Object.hasOwn(policy, "permissions")
      ) {
        return invalid();
      }
      const apiLimits = Object.hasOwn(policy, "apiLimits")
        ? parseApiLimits(policy.apiLimits)
        : undefined;
      if (apiLimits && policy.nativeGit !== "v1") {
        return invalid();
      }
      if (
        Object.hasOwn(policy, "nativeGit") &&
        (!selected || policy.nativeGit !== "v1" || Object.hasOwn(policy, "allowStandingApproval"))
      ) {
        return invalid();
      }
      const permissions = selected
        ? canonicalPermissions(policy.permissions as Readonly<Record<string, string>>)
        : undefined;
      if (Object.hasOwn(policy, "allowStandingApproval") && policy.allowStandingApproval !== true) {
        return invalid();
      }
      let pushRefAllowlist: readonly string[] | undefined;
      if (Object.hasOwn(policy, "pushRefAllowlist")) {
        try {
          pushRefAllowlist = normalizePushRefAllowlist(policy.pushRefAllowlist);
        } catch {
          return invalid();
        }
      }
      const { transport } = policy;
      const draft = transport === "git-and-draft-pr";
      const base = draft
        ? text(policy.pullRequestBase, /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,127}$/)
        : undefined;
      const head = pushRefAllowlist?.[0]?.slice("refs/heads/".length);
      if (
        draft
          ? !head ||
            head === base ||
            head.includes("*") ||
            pushRefAllowlist?.length !== 1 ||
            !isWellFormedBranchRef("refs/heads/" + base) ||
            [head, base!].some(
              (branch) => branch.startsWith("refs/") || /^[a-f0-9]{40,64}$/i.test(branch),
            )
          : Object.hasOwn(policy, "pullRequestBase")
      ) {
        return invalid();
      }
      // Only a draft grant has a draft limit; "one-per-grant" is the default and is not stored.
      const { draftPullLimit } = policy;
      if (
        Object.hasOwn(policy, "draftPullLimit") &&
        (!draft || (draftPullLimit !== "one-per-grant" && draftPullLimit !== "none"))
      ) {
        return invalid();
      }
      // An explicit empty list denies ref updates. Never turn a missing allowlist into an unrestricted push.
      if (
        transport !== undefined &&
        ((transport !== "git-only" && !draft) ||
          pushRefAllowlist === undefined ||
          profiles.length !== 1 ||
          profiles[0] !== "git-write")
      ) {
        return invalid();
      }
      namespaceRows += 1;
      return Object.freeze({
        namespaceId: text(policy.namespaceId),
        profiles: Object.freeze(profiles),
        ...(permissions && { permissions }),
        ...(policy.nativeGit === "v1" && { nativeGit: "v1" as const }),
        ...(apiLimits && { apiLimits }),
        ...(policy.allowStandingApproval === true ? { allowStandingApproval: true as const } : {}),
        ...(pushRefAllowlist === undefined ? {} : { pushRefAllowlist }),
        ...(transport === undefined ? {} : { transport }),
        ...(base === undefined ? {} : { pullRequestBase: base }),
        ...(draftPullLimit === "none" ? { draftPullLimit: "none" as const } : {}),
      });
    });
    unique(namespaces.map((policy) => policy.namespaceId));
    namespaces.sort((a, b) => a.namespaceId.localeCompare(b.namespaceId, "en"));
    const repositoryId = Object.hasOwn(entry, "repositoryId")
      ? numericId(entry.repositoryId)
      : undefined;
    if (
      repositoryId === undefined &&
      (!options.allowNameOnlyNativeRepositories ||
        namespaces.some(
          (policy) =>
            policy.profiles.length !== 1 ||
            policy.profiles[0] !== "github-repository" ||
            policy.nativeGit !== "v1",
        ))
    ) {
      return invalid();
    }
    const repository =
      repositoryId === undefined &&
      typeof entry.repository === "string" &&
      !entry.repository.includes("/")
        ? text(entry.repository, repositoryNamePattern).toLowerCase()
        : text(entry.repository, repositoryPattern).toLowerCase();
    if (repository.includes("..")) {
      return invalid();
    }
    return Object.freeze({
      repositoryRef: text(entry.repositoryRef),
      ...(repositoryId === undefined ? {} : { repositoryId }),
      repository,
      namespaces: Object.freeze(namespaces),
    });
  });
  if (namespaceRows > 4096) {
    return invalid();
  }
  unique([
    ...repositories.map((entry) => entry.repositoryRef),
    ...(installationAccess ? [installationAccess.repositoryRef] : []),
  ]);
  unique(
    repositories.flatMap((entry) => (entry.repositoryId === undefined ? [] : [entry.repositoryId])),
  );
  unique(repositories.map((entry) => entry.repository));
  const shortNames = new Set(
    repositories
      .filter((entry) => !entry.repository.includes("/"))
      .map((entry) => entry.repository),
  );
  if (
    repositories.some(
      (entry) =>
        entry.repository.includes("/") &&
        shortNames.has(entry.repository.slice(entry.repository.indexOf("/") + 1)),
    )
  ) {
    return invalid();
  }
  repositories.sort((a, b) => a.repositoryRef.localeCompare(b.repositoryRef, "en"));
  return Object.freeze({
    version: 1,
    backendId,
    providerInstanceId: text(root.providerInstanceId),
    ...(options.live && { live: true as const }),
    ...(options.live && options.repositoryReads && { repositoryReads: true as const }),
    appId: numericId(root.appId),
    githubInstallationId: numericId(root.githubInstallationId),
    maximumDurationSeconds,
    ...(root.allowStandingApprovals === true ? { allowStandingApprovals: true as const } : {}),
    repositories: Object.freeze(repositories),
    ...(installationAccess && { installationAccess }),
  });
}

function githubRepositoryGrantRepositoryId(
  repository: Pick<GitHubRepositoryRegistration, "repository" | "repositoryId">,
): string {
  return repository.repositoryId ?? `github-repository:${repository.repository}`;
}

/** Resolve an admitted GitHub binding to its unique verified repository in a Source. */
export function resolveGitHubAdmittedRepository(
  registry: GitHubRepositoryRegistry | undefined,
  namespaceId: string,
  binding: AdmittedRepositoryBinding,
  source: Readonly<GitHubAppInstallationCredentialSource>,
): string | undefined {
  if (
    !registry ||
    binding.profile !== "github-repository" ||
    binding.backendId !== registry.backendId ||
    binding.grant.providerInstanceId !== registry.providerInstanceId ||
    source.namespaceId !== namespaceId ||
    source.scope.appId !== registry.appId ||
    source.scope.installationId !== registry.githubInstallationId
  ) {
    return undefined;
  }
  const registered = registry.repositories.find(
    (entry) => entry.repositoryRef === binding.repositoryRef,
  );
  if (!registered || binding.grant.repositoryId !== githubRepositoryGrantRepositoryId(registered)) {
    return undefined;
  }
  const matching = source.scope.repositories.filter((verified) =>
    matchesConfiguredGitHubRepository(registered, verified),
  );
  return matching.length === 1 ? matching[0]!.repository.toLowerCase() : undefined;
}

/** Match only against a full repository name already verified by the selected GitHub Source. */
export function matchesConfiguredGitHubRepository(
  configured: Pick<GitHubRepositoryRegistration, "repository" | "repositoryId">,
  verified: Readonly<{ repository: string; repositoryId?: string }>,
): boolean {
  if (
    !repositoryPattern.test(verified.repository) ||
    verified.repository.includes("..") ||
    (configured.repositoryId !== undefined && configured.repositoryId !== verified.repositoryId)
  ) {
    return false;
  }
  const fullName = verified.repository.toLowerCase();
  return configured.repository.includes("/")
    ? configured.repository === fullName
    : configured.repository === fullName.slice(fullName.indexOf("/") + 1);
}

function repositoryTransportPermissions(
  policy: GitHubRepositoryRegistration["namespaces"][number],
  profile: GitHubProfile | "github-repository",
): Readonly<Record<string, string>> | undefined {
  if (profile === "github-repository") {
    return policy.permissions;
  }
  if (policy.transport === "git-only") {
    return permissionsForProfile("git-ref-write");
  }
  if (policy.transport === "git-and-draft-pr") {
    return permissionsForProfile("git-ref-draft-pr");
  }
  return permissionsForProfile(profile);
}

function resolveRepositoryNamespacePolicy(
  repository: GitHubRepositoryRegistration | undefined,
  namespaceId: string,
) {
  const policy = repository?.namespaces.find((entry) => entry.namespaceId === namespaceId);
  return repository && policy ? { repository, policy } : undefined;
}

/** Check native Git network access against an exact registered repository's Namespace grant. */
export function allowsGitHubRepositoryNetworkGrant(
  registry: GitHubRepositoryRegistry,
  input: { readonly namespaceId: string; readonly grant: RepositoryNetworkGrant },
): boolean {
  const { namespaceId, grant } = input;
  const resolved = resolveRepositoryNamespacePolicy(
    registry.repositories.find((entry) => entry.repository === grant.repository),
    namespaceId,
  );
  if (resolved === undefined) {
    return false;
  }
  const { policy } = resolved;
  if (grant.apiLimits !== undefined && policy.nativeGit !== "v1") {
    return false;
  }
  return policy.profiles.some((profile) => {
    const contents = repositoryTransportPermissions(policy, profile)?.contents;
    // The network policy cannot preserve an existing push-ref restriction.
    return (
      (grant.access === "read" && (contents === "read" || contents === "write")) ||
      (grant.access === "write" && contents === "write" && policy.pushRefAllowlist === undefined)
    );
  });
}

/** Changing how the sender may use an installation credential changes the grant and its approval. */
const installationGrantPolicy = Object.freeze({
  repositorySelection: "installation",
  apiPermissions: "inherited-from-github-app-installation",
  deliveryPolicy: "github-installation-git-basic-api-bearer-online-authorization-v1",
} as const);

// The standalone credential service cannot load workspace code at runtime.
function parseApiLimits(input: unknown): RepositoryApiLimits {
  const limits = object(input, ["default", "issues", "pull_requests"]);
  if (
    !Object.keys(limits).length ||
    (Object.hasOwn(limits, "default") && limits.default !== "none")
  ) {
    return invalid();
  }
  function level(value: unknown): RepositoryApiLevel {
    return value === "none" || value === "read" || value === "write" ? value : invalid();
  }
  // Fix key order so the same limits always produce the same grant ID.
  return Object.freeze({
    ...(Object.hasOwn(limits, "default") && { default: "none" as const }),
    ...(Object.hasOwn(limits, "issues") && { issues: level(limits.issues) }),
    ...(Object.hasOwn(limits, "pull_requests") && { pull_requests: level(limits.pull_requests) }),
  });
}

function scopedRestPermissions(policy: GitHubRepositoryRegistration["namespaces"][number]) {
  const { permissions, apiLimits } = policy;
  if (policy.nativeGit !== "v1" || (!permissions?.issues && !permissions?.pull_requests)) {
    return undefined;
  }
  const access = (resource: "issues" | "pull_requests"): RepositoryApiLevel => {
    const permission = permissions[resource];
    return limitRepositoryApi(
      apiLimits,
      resource,
      permission === "read" || permission === "write",
      permission === "write",
    );
  };
  const issues = access("issues");
  const pulls = access("pull_requests");
  return {
    readIssues: issues !== "none",
    ...(issues === "write" && { createIssues: true as const }),
    ...(pulls !== "none" && { readPullRequests: true as const }),
    ...(pulls === "write" && { createPullRequests: true as const }),
  };
}

export function githubCredentialRule(request: DeploymentRequestMatch): CredentialInjectionRule {
  return { ...request, presentation: { header: "authorization" } };
}

export type GitHubRequestSubject =
  | { readonly binary: string; readonly subject?: never }
  | { readonly subject: "agent"; readonly binary?: never };

/** Request subjects and route availability supplied by the selected Sandbox. */
export interface GitHubRepositoryRequestScope {
  readonly git: GitHubRequestSubject;
  readonly api:
    | {
        readonly publication: GitHubRequestSubject;
        readonly read:
          | { readonly binary: "/**"; readonly subject?: never }
          | { readonly subject: "agent"; readonly binary?: never };
        readonly metadata: GitHubRequestSubject;
      }
    | undefined;
  readonly downloads: "binary" | "agent" | undefined;
}

export function githubGitOperations(repository: string, access: RepositoryNetworkGrant["access"]) {
  const root = `/${repository}.git`;
  const operations: { method: "GET" | "POST"; path: string }[] = [
    { method: "GET", path: `${root}/info/refs` },
    { method: "POST", path: `${root}/git-upload-pack` },
  ];
  if (access === "write") {
    operations.push({ method: "POST", path: `${root}/git-receive-pack` });
  }
  return operations;
}

export function githubRepositoryGitRequests(
  grants: readonly RepositoryNetworkGrant[],
  caller: GitHubRequestSubject,
): readonly DeploymentRequestMatch[] {
  return grants.flatMap(({ repository, access }) =>
    githubGitOperations(repository, access).map((operation) => ({
      ...caller,
      host: "github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", ...operation },
    })),
  );
}

/** Public metadata retains its own subject and survives credential withdrawal. */
export function githubRepositoryMetadataRequest(
  repository: string,
  caller: GitHubRequestSubject = { binary: "/usr/bin/curl" },
) {
  return {
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: `/repos/${repository}` },
  } satisfies DeploymentRequestMatch;
}

/** The Sandbox selects the caller for publication in an authorized repository. */
export function githubPullRequestCreationRequest(repository: string, caller: GitHubRequestSubject) {
  return {
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: `/repos/${repository}/pulls` },
  } satisfies DeploymentRequestMatch;
}

const canonicalRepositoryPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/;

function canonicalRepositorySlug(repository: string) {
  const normalized = repository.toLowerCase();
  if (!canonicalRepositoryPattern.test(normalized) || normalized.endsWith(".git")) {
    throw new Error("A verified GitHub repository name is required.");
  }
  return normalized;
}

/** Read private issues and pull requests by verified slug, plus numeric-ID pagination links. */
export function githubRepositoryReadRequests(
  kind: "repos" | "repositories",
  target: string,
): readonly DeploymentRequestMatch[] {
  const identifier = kind === "repos" ? canonicalRepositorySlug(target) : numericId(target);
  return (["issues", "pulls"] as const).map(
    (resource) =>
      ({
        binary: "/**",
        host: "api.github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: {
          type: "http",
          method: "GET",
          path: `/${kind}/${identifier}/${resource}/**`,
        },
      }) satisfies DeploymentRequestMatch,
  );
}

/** Read the run/job/artifact families needed to discover and download Actions output. */
export function githubActionsReadRequests(
  repository: string,
  subject: "binary" | "agent",
): readonly DeploymentRequestMatch[] {
  const slug = canonicalRepositorySlug(repository);
  return ["runs", "jobs", "artifacts"].map((resource) => ({
    ...(subject === "agent" ? { subject: "agent" as const } : { binary: "/usr/local/bin/gh" }),
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http",
      method: "GET",
      path: `/repos/${slug}/actions/${resource}/**`,
    },
  }));
}

export function isGitHubActionsReadRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/repos\/([^/]+\/[^/]+)\/actions\/(runs|jobs|artifacts)\/\*\*$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  const repository = match?.[1];
  return (
    repository !== undefined &&
    canonicalRepositoryPattern.test(repository) &&
    !repository.endsWith(".git") &&
    githubActionsReadRequests(repository, request.subject === "agent" ? "agent" : "binary").some(
      (expected) => isDeepStrictEqual(request, expected),
    )
  );
}

export type GitHubCheckStatusReadScope = {
  readonly checks: boolean;
  readonly statuses: boolean;
};

/** Read commit checks and statuses families permitted by the App installation. */
export function githubCheckStatusReadRequests(
  repository: string,
  caller:
    | { readonly binary: "/**"; readonly subject?: never }
    | { readonly subject: "agent"; readonly binary?: never },
  scope: GitHubCheckStatusReadScope,
): readonly DeploymentRequestMatch[] {
  if (!scope.checks && !scope.statuses) {
    return [];
  }
  const slug = canonicalRepositorySlug(repository);
  const resources = scope.checks
    ? (["commits", "check-runs", "check-suites"] as const)
    : (["commits"] as const);
  return resources.map((resource) => ({
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http",
      method: "GET",
      path: `/repos/${slug}/${resource}/**`,
    },
  }));
}

export function isGitHubCheckStatusReadRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/repos\/([^/]+\/[^/]+)\/(commits|check-runs|check-suites)\/\*\*$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  const repository = match?.[1];
  const caller =
    request.subject === "agent" ? ({ subject: "agent" } as const) : ({ binary: "/**" } as const);
  return (
    repository !== undefined &&
    canonicalRepositoryPattern.test(repository) &&
    !repository.endsWith(".git") &&
    githubCheckStatusReadRequests(repository, caller, { checks: true, statuses: true }).some(
      (expected) => isDeepStrictEqual(request, expected),
    )
  );
}

/** Credentialed GitHub API reads: issues and pull requests, checks and statuses, Actions. */
export function isGitHubApiReadRequest(request: DeploymentRequestMatch): boolean {
  return (
    isGitHubRepositoryReadRequest(request) ||
    isGitHubCheckStatusReadRequest(request) ||
    isGitHubActionsReadRequest(request)
  );
}

/** Only whole-workload reads can be projected onto an Agent subject. */
export function githubRepositoryReadForAgent({
  binary,
  host,
  ports,
  requestPolicy,
}: DeploymentRequestMatch): DeploymentRequestMatch {
  if (binary !== "/**" || requestPolicy?.type !== "http" || requestPolicy.method !== "GET") {
    throw new Error("An Agent repository read requires a whole-workload GET.");
  }
  return { subject: "agent", host, ports, requestPolicy };
}

export function isGitHubRepositoryReadRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/(repos|repositories)\/([^/]+(?:\/[^/]+)?)\/(issues|pulls)\/\*\*$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  if (!match) {
    return false;
  }
  const kind = match[1] as "repos" | "repositories";
  const target = match[2]!;
  if (
    kind === "repos"
      ? !canonicalRepositoryPattern.test(target) || target.endsWith(".git")
      : parseGitHubNumericId(target) === undefined
  ) {
    return false;
  }
  return githubRepositoryReadRequests(kind, target).some((expected) =>
    isDeepStrictEqual(
      request,
      request.subject === "agent" ? githubRepositoryReadForAgent(expected) : expected,
    ),
  );
}

/** Bind the verified repository slug on both runtimes. Only their Agent subject differs. */
export function githubIssueCreationRequest(
  repository: string,
  caller: { binary: "/**"; subject?: never } | { subject: "agent"; binary?: never },
) {
  const normalized = canonicalRepositorySlug(repository);
  return {
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: `/repos/${normalized}/issues` },
  } satisfies DeploymentRequestMatch;
}

export function isGitHubIssueCreationRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/repos\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99})\/issues$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  const repository = match?.[1];
  return (
    repository !== undefined &&
    !repository.endsWith(".git") &&
    isDeepStrictEqual(
      request,
      githubIssueCreationRequest(
        repository,
        request.subject === "agent" ? { subject: "agent" } : { binary: "/**" },
      ),
    )
  );
}

type GitHubWholeWorkloadCaller =
  | { readonly binary: "/**"; readonly subject?: never }
  | { readonly subject: "agent"; readonly binary?: never };

const GITHUB_ISSUE_NUMBERED_WRITE_OPERATIONS = [
  { method: "POST", suffix: "/comments" },
  { method: "PATCH", suffix: "" },
  { method: "POST", suffix: "/labels" },
  { method: "DELETE", suffix: "/labels" },
  { method: "POST", suffix: "/assignees" },
  { method: "DELETE", suffix: "/assignees" },
] as const;

const GITHUB_PULL_REQUEST_NUMBERED_WRITE_OPERATIONS = [
  { method: "PATCH", suffix: "" },
  { method: "POST", suffix: "/requested_reviewers" },
  { method: "DELETE", suffix: "/requested_reviewers" },
  { method: "POST", suffix: "/reviews" },
  { method: "POST", suffix: "/comments" },
] as const;

/** Issue commenting and triage routes admitted under write + issues: write. */
export function githubIssueNumberedWriteRequests(
  repository: string,
  caller: GitHubWholeWorkloadCaller,
): readonly DeploymentRequestMatch[] {
  const normalized = canonicalRepositorySlug(repository);
  return GITHUB_ISSUE_NUMBERED_WRITE_OPERATIONS.map(({ method, suffix }) => ({
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http",
      method,
      path: `/repos/${normalized}/issues/{number}${suffix}`,
    },
  }));
}

export function isGitHubIssueNumberedWriteRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/repos\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99})\/issues\/\{number\}(?:\/(?:comments|labels|assignees))?$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  const repository = match?.[1];
  const caller: GitHubWholeWorkloadCaller =
    request.subject === "agent" ? { subject: "agent" } : { binary: "/**" };
  return (
    repository !== undefined &&
    !repository.endsWith(".git") &&
    githubIssueNumberedWriteRequests(repository, caller).some((expected) =>
      isDeepStrictEqual(request, expected),
    )
  );
}

/** Pull request edit, reviewer, review submission, and inline reply routes under write + pull_requests: write. */
export function githubPullRequestNumberedWriteRequests(
  repository: string,
  caller: GitHubWholeWorkloadCaller,
): readonly DeploymentRequestMatch[] {
  const normalized = canonicalRepositorySlug(repository);
  return GITHUB_PULL_REQUEST_NUMBERED_WRITE_OPERATIONS.map(({ method, suffix }) => ({
    ...caller,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http",
      method,
      path: `/repos/${normalized}/pulls/{number}${suffix}`,
    },
  }));
}

export function isGitHubPullRequestNumberedWriteRequest(request: DeploymentRequestMatch): boolean {
  const match =
    request.requestPolicy?.type === "http"
      ? /^\/repos\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99})\/pulls\/\{number\}(?:\/(?:requested_reviewers|reviews|comments))?$/u.exec(
          request.requestPolicy.path,
        )
      : null;
  const repository = match?.[1];
  const caller: GitHubWholeWorkloadCaller =
    request.subject === "agent" ? { subject: "agent" } : { binary: "/**" };
  return (
    repository !== undefined &&
    !repository.endsWith(".git") &&
    githubPullRequestNumberedWriteRequests(repository, caller).some((expected) =>
      isDeepStrictEqual(request, expected),
    )
  );
}

function registryGrantId(
  registry: GitHubRepositoryRegistry,
  fields: Readonly<Record<string, unknown>>,
): string {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        version: registry.version,
        backendId: registry.backendId,
        providerInstanceId: registry.providerInstanceId,
        appId: registry.appId,
        githubInstallationId: registry.githubInstallationId,
        maximumDurationSeconds: registry.maximumDurationSeconds,
        ...fields,
      }),
    )
    .digest("hex")}`;
}

export function resolveGitHubRepositoryBinding(
  registry: GitHubRepositoryRegistry,
  input: RepositoryBindingRequest & { readonly namespaceId: string },
): AdmittedRepositoryBinding {
  const request = object(input, ["namespaceId", "repositoryRef", "profile"]);
  const namespaceId = text(request.namespaceId);
  const repositoryRef = text(request.repositoryRef);
  const installation = registry.installationAccess;
  if (installation && installation.repositoryRef === repositoryRef) {
    const policy = installation.namespaces.find((entry) => entry.namespaceId === namespaceId);
    if (request.profile !== githubInstallationProfile || policy?.accessMode !== "installation") {
      throw new Error("repository-binding-not-authorized");
    }
    const { backendId, providerInstanceId, githubInstallationId } = registry;
    const grantId = registryGrantId(registry, {
      namespaceId,
      repositoryRef,
      profile: githubInstallationProfile,
      ...installationGrantPolicy,
    });
    // The shared grant identity is opaque. This selector is not a GitHub repository ID.
    const repositoryId = `github-installation:${githubInstallationId}`;
    return Object.freeze({
      repositoryRef,
      backendId,
      profile: githubInstallationProfile,
      grant: Object.freeze({ providerInstanceId, repositoryId, grantId }),
    });
  }
  const resolved = resolveRepositoryNamespacePolicy(
    registry.repositories.find((entry) => entry.repositoryRef === repositoryRef),
    namespaceId,
  );
  if (resolved === undefined) {
    throw new Error("repository-binding-not-authorized");
  }
  const { repository, policy } = resolved;
  const selectedProfile = profile(
    request.profile === undefined
      ? policy.profiles.length === 1 && policy.profiles[0] === "github-repository"
        ? "github-repository"
        : "git-write"
      : request.profile,
  );
  if (!policy.profiles.includes(selectedProfile)) {
    throw new Error("repository-binding-not-authorized");
  }
  // Policy changes cannot preserve an earlier grant merely by retaining an operator label.
  const repositoryId = githubRepositoryGrantRepositoryId(repository);
  const identity = {
    repositoryRef,
    repositoryId,
    repository: repository.repository,
    namespaceId,
  };
  // For live policy, compare the immutable identity here. The Source and the
  // revision's exact routes are checked against current limits on each delivery.
  const grantId = registryGrantId(
    registry,
    registry.live
      ? { ...identity, profile: selectedProfile }
      : {
          ...identity,
          allowedProfiles: policy.profiles,
          ...(policy.pushRefAllowlist === undefined
            ? {}
            : { pushRefAllowlist: policy.pushRefAllowlist }),
          profile: selectedProfile,
          ...(policy.pullRequestBase === undefined
            ? {}
            : { pullRequestBase: policy.pullRequestBase }),
          ...(policy.draftPullLimit === undefined ? {} : { draftPullLimit: policy.draftPullLimit }),
          permissions: repositoryTransportPermissions(policy, selectedProfile),
          scopedRest: scopedRestPermissions(policy),
          // Bind restrictions even if they currently permit no routes.
          ...(policy.apiLimits && { apiLimits: policy.apiLimits }),
          ...(policy.nativeGit === "v1" && { nativeGit: "v1" as const }),
          capabilityPolicy:
            policy.transport === "git-only"
              ? gitOnlyCapabilityPolicy
              : policy.transport === "git-and-draft-pr"
                ? draftPullCapabilityPolicy
                : githubCapabilityPolicy,
        },
  );
  return Object.freeze({
    repositoryRef,
    profile: selectedProfile,
    backendId: registry.backendId,
    grant: Object.freeze({
      providerInstanceId: registry.providerInstanceId,
      repositoryId,
      grantId,
    }),
  });
}

/** Re-resolve saved authority and require the entire admitted binding to remain current. */
export function resolveCurrentGitHubRepositoryBinding(
  registry: GitHubRepositoryRegistry,
  namespaceId: string,
  binding: AdmittedRepositoryBinding,
): AdmittedRepositoryBinding | undefined {
  const current = resolveGitHubRepositoryBinding(registry, {
    namespaceId,
    repositoryRef: binding.repositoryRef,
    profile: binding.profile,
  });
  return isDeepStrictEqual(current, binding) ? current : undefined;
}

/** Resolve the policy ceiling independently of provider token material. */
export function resolveGitHubStandingApprovalScope(
  registry: GitHubRepositoryRegistry,
  input: {
    namespaceId: string;
    binding: AdmittedRepositoryBinding;
  },
): RepositoryApprovalScope | undefined {
  const scope = standingApprovalScope(registry, input);
  if (!scope) {
    return;
  }
  if (!resolveCurrentGitHubRepositoryBinding(registry, input.namespaceId, input.binding)) {
    return;
  }
  return scope;
}

/** Only the standing ceiling; callers must also verify the exact grant. */
function standingApprovalScope(
  registry: GitHubRepositoryRegistry,
  input: { namespaceId: string; binding: AdmittedRepositoryBinding },
): RepositoryApprovalScope | undefined {
  const installation = input.binding.profile === githubInstallationProfile;
  const repository = registry.repositories.find(
    (r) => r.repositoryRef === input.binding.repositoryRef,
  );
  const registration = installation ? registry.installationAccess : repository;
  const policy = registration?.namespaces.find((p) => p.namespaceId === input.namespaceId);
  if (
    registration?.repositoryRef !== input.binding.repositoryRef ||
    registry.allowStandingApprovals !== true ||
    policy?.allowStandingApproval !== true
  ) {
    return;
  }
  if (installation) {
    return Object.freeze({
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      providerInstanceId: registry.providerInstanceId,
      ...installationGrantPolicy,
      profile: githubInstallationProfile,
      maximumSessionDurationSeconds: registry.maximumDurationSeconds,
      installationPolicyAllowsStanding: true,
      namespacePolicyAllowsStanding: true,
    });
  }
  if (!repository || repository.repositoryId === undefined || "accessMode" in policy) {
    return;
  }
  return Object.freeze({
    appId: registry.appId,
    installationId: registry.githubInstallationId,
    providerInstanceId: registry.providerInstanceId,
    repositorySelection: "repository",
    repositoryId: repository.repositoryId,
    repository: repository.repository,
    profile: input.binding.profile,
    allowedProfiles: policy.profiles,
    pushRefAllowlist: policy.pushRefAllowlist ?? null,
    transport: policy.transport ?? null,
    pullRequestBase: policy.pullRequestBase ?? null,
    draftPullLimit:
      policy.transport === "git-and-draft-pr" ? (policy.draftPullLimit ?? "one-per-grant") : null,
    apiPermissions: repositoryTransportPermissions(
      policy,
      input.binding.profile as GitHubProfile | "github-repository",
    )!,
    maximumSessionDurationSeconds: registry.maximumDurationSeconds,
    installationPolicyAllowsStanding: true,
    namespacePolicyAllowsStanding: true,
  });
}

/** Repo owns the policy ceiling; OCC still owns approval validity and withdrawal. */
export function createGitHubRepositoryDeliveryResolver(
  registry: GitHubRepositoryRegistry,
): RepositoryGitDeliveryResolver {
  return (revision) => {
    const state = revision.repositoryCredentials;
    const binding = state?.bindings[0];
    if (
      state?.standingApprovalId !== undefined &&
      (state.bindings.length !== 1 ||
        !binding ||
        !resolveGitHubStandingApprovalScope(registry, {
          namespaceId: revision.namespaceId,
          binding,
        }))
    ) {
      throw new Error("Standing repository policy is unavailable.");
    }
    const savedPolicy = revision.sandboxPolicy?.repositoryNetworkPolicy;
    const agentLimited = savedPolicy?.grants.some((grant) => grant.apiLimits !== undefined);
    if (state?.bindings.length && state.bindings.every((b) => b.profile === "github-repository")) {
      const scope = resolveSelectedRepositoryScope(registry, revision.namespaceId, state.bindings);
      const repositories = requireRepositoryIds(scope.repositories);
      if (savedPolicy !== undefined && scope.mixedNativeGit) {
        throw new Error("selected-repository-native-git-differs");
      }
      const nativeGit = savedPolicy !== undefined && scope.nativeGit === "v1";
      if (
        (scope.requiresNetworkPolicy || agentLimited) &&
        (!nativeGit || revision.egressPlan?.repositoryGitAuthorization !== "network-policy")
      ) {
        throw new Error("API limits require a native repository network policy.");
      }
      if (nativeGit && (state.standingApprovalId !== undefined || !savedPolicy.grants.length)) {
        throw new Error(
          "Native Git requires finite repository access with a nonempty network policy.",
        );
      }
      const scopedRest =
        nativeGit && scope.scopedRest.length > 0
          ? restrictRepositoryPullRequestCreation(
              scope.scopedRest,
              repositories,
              savedPolicy.grants,
            )
          : undefined;
      const permissions = nativeGit
        ? narrowNativeGitPermissions(scope.permissions, savedPolicy.grants, scopedRest)
        : scope.permissions;
      return Object.freeze({
        binding: state.bindings[0]!,
        delivery: Object.freeze({
          scope: "github-repository" as const,
          installationId: registry.githubInstallationId,
          repositories,
          permissions,
          ...(nativeGit && { nativeGit: "v1" as const }),
          ...(scopedRest !== undefined && { scopedRest }),
        }),
      });
    }
    if (agentLimited) {
      throw new Error("API limits require a native repository network policy.");
    }
    if (!state || state.bindings.length !== 1 || !binding) {
      throw new Error("Repository Git delivery requires one admitted binding.");
    }
    const resolved = resolveCurrentGitHubRepositoryBinding(registry, revision.namespaceId, binding);
    if (!resolved) {
      throw new Error("Repository Git delivery requires the current exact registry grant.");
    }
    if (binding.profile === githubInstallationProfile) {
      return Object.freeze({
        binding: resolved,
        delivery: Object.freeze({ installationId: registry.githubInstallationId }),
      });
    }
    const repository = registry.repositories.find((r) => r.repositoryRef === binding.repositoryRef);
    const policy = repository?.namespaces.find((p) => p.namespaceId === revision.namespaceId);
    if (
      binding.profile !== "git-write" ||
      !repository ||
      policy?.pushRefAllowlist?.length !== 1 ||
      !["git-only", "git-and-draft-pr"].includes(policy.transport ?? "")
    ) {
      throw new Error("Repository Git delivery requires one explicit review ref and transport.");
    }
    return Object.freeze({
      binding: resolved,
      delivery: Object.freeze({ repository: repository.repository }),
      repository: Object.freeze({
        pushRef: policy.pushRefAllowlist[0]!,
        draftPullRequest: policy.transport === "git-and-draft-pr",
        ...(policy.pullRequestBase === undefined
          ? {}
          : { pullRequestBase: policy.pullRequestBase }),
      }),
    });
  };
}

function capRepositoryPermission(
  approved: string | undefined,
  allowWrite: boolean,
): "read" | "write" | undefined {
  if (approved === "write") {
    return allowWrite ? "write" : "read";
  }
  return approved === "read" ? "read" : undefined;
}

/** Narrow per-revision native Git token permissions with coarse-grained v1 scoping. */
function narrowNativeGitPermissions(
  permissions: Readonly<Record<string, string>>,
  grants: readonly RepositoryNetworkGrant[],
  scopedRest: RepositoryGitRestAuthority | undefined,
): Readonly<Record<string, string>> {
  const contents = capRepositoryPermission(
    permissions.contents,
    grants.some(({ access }) => access === "write"),
  );
  const workflows = contents === "write" && permissions.workflows === "write" ? "write" : undefined;
  const operations = repositoryGitRestOperations(grants, scopedRest);
  // Bundle issues and pull requests behind the same REST gate; Git-only grants omit both.
  const allowRest = operations.some(
    (operation) => operation.issues !== "none" || operation.pull_requests !== "none",
  );
  const issues = allowRest
    ? capRepositoryPermission(
        permissions.issues,
        operations.some((operation) => operation.issues === "write"),
      )
    : undefined;
  const pullRequests = allowRest
    ? capRepositoryPermission(
        permissions.pull_requests,
        operations.some((operation) => operation.pull_requests === "write"),
      )
    : undefined;
  return canonicalPermissions({
    metadata: "read",
    ...(contents !== undefined && { contents }),
    ...(workflows !== undefined && { workflows }),
    ...(issues !== undefined && { issues }),
    ...(pullRequests !== undefined && { pull_requests: pullRequests }),
  });
}

/** Read-only App permissions a Source may carry for API-eligible repositories. */
export type GitHubApiReadPermission = "actions" | "checks" | "statuses";

/** Narrow TokenService Source permissions to capabilities reachable through staged OpenShell policy. */
function narrowGitHubRepositorySourcePermissions(
  selected: readonly NonNullable<ReturnType<typeof resolveRepositoryNamespacePolicy>>[],
  permissions: Readonly<Record<string, string>>,
  createIssues: boolean,
  repositoryReads: boolean,
  apiReads: readonly GitHubApiReadPermission[],
): Readonly<Record<string, string>> {
  const contents = permissions.contents;
  const workflows = contents === "write" && permissions.workflows === "write" ? "write" : undefined;
  const createPullRequests =
    contents === "write" &&
    permissions.pull_requests === "write" &&
    selected.some(({ policy }) => scopedRestPermissions(policy)?.createPullRequests === true);
  // Storage downloads and checks/statuses reads need read permission on an API-eligible repository.
  // The Sandbox and repository operation policy still gate every request independently.
  const hasApiRepo = selected.some(({ policy }) => policy.apiLimits?.default !== "none");
  const readable = (key: GitHubApiReadPermission) =>
    apiReads.includes(key) &&
    (permissions[key] === "read" || permissions[key] === "write") &&
    hasApiRepo;
  return canonicalPermissions({
    metadata: "read",
    ...(readable("actions") && { actions: "read" }),
    ...(readable("checks") && { checks: "read" }),
    ...(readable("statuses") && { statuses: "read" }),
    ...(contents !== undefined && { contents }),
    ...(workflows !== undefined && { workflows }),
    ...(repositoryReads && { issues: "read", pull_requests: "read" }),
    ...(createPullRequests && { pull_requests: "write" }),
    ...(createIssues && { issues: "write" }),
  });
}

export function resolveSelectedRepositoryGrant(
  registry: GitHubRepositoryRegistry,
  namespaceId: string,
  revisionId: string,
  bindings: readonly AdmittedRepositoryBinding[],
  repositoryNetworkGrants?: readonly RepositoryNetworkGrant[],
): GitHubRepositoryGrant {
  const scope = resolveSelectedRepositoryScope(registry, namespaceId, bindings);
  const repositories = requireRepositoryIds(scope.repositories);
  const agentLimited = repositoryNetworkGrants?.some((grant) => grant.apiLimits !== undefined);
  if (repositoryNetworkGrants !== undefined && scope.mixedNativeGit) {
    throw new Error("selected-repository-native-git-differs");
  }
  const nativeGit = repositoryNetworkGrants !== undefined && scope.nativeGit === "v1";
  if ((scope.requiresNetworkPolicy || agentLimited) && !nativeGit) {
    throw new Error("API limits require a native repository network policy.");
  }
  if (nativeGit && !repositoryNetworkGrants.length) {
    throw new Error("Native Git requires finite repository access with a nonempty network policy.");
  }
  const scopedRest =
    nativeGit && scope.scopedRest.length > 0
      ? restrictRepositoryPullRequestCreation(
          scope.scopedRest,
          repositories,
          repositoryNetworkGrants,
        )
      : undefined;
  const permissions = nativeGit
    ? narrowNativeGitPermissions(scope.permissions, repositoryNetworkGrants, scopedRest)
    : scope.permissions;
  return Object.freeze({
    id: bindings[0]!.grant.grantId,
    isolationId: revisionId,
    appId: registry.appId,
    installationId: registry.githubInstallationId,
    profile: "github-repository",
    repositories,
    permissions,
  });
}

function requireRepositoryIds(
  repositories: readonly Readonly<{ repositoryId?: string; repository: string }>[],
): readonly Readonly<{ repositoryId: string; repository: string }>[] {
  return Object.freeze(
    repositories.map(({ repositoryId, repository }) => {
      if (repositoryId === undefined) {
        throw new Error(
          "Repository credential delivery requires registered numeric repository IDs.",
        );
      }
      return Object.freeze({ repositoryId, repository });
    }),
  );
}

/** Resolve every admitted member; neither registry inventory nor installation membership grants access. */
export function resolveSelectedRepositoryScope(
  registry: GitHubRepositoryRegistry,
  namespaceId: string,
  bindings: readonly AdmittedRepositoryBinding[],
) {
  if (
    !bindings.length ||
    bindings.length > 16 ||
    new Set(bindings.map((b) => b.repositoryRef)).size !== bindings.length
  ) {
    throw new Error("invalid-selected-repository-set");
  }
  const selected = bindings.map((binding) => {
    if (
      binding.profile !== "github-repository" ||
      !resolveCurrentGitHubRepositoryBinding(registry, namespaceId, binding)
    ) {
      throw new Error("selected-repository-grant-changed");
    }
    const repo = registry.repositories.find((r) => r.repositoryRef === binding.repositoryRef)!;
    const policy = repo.namespaces.find((p) => p.namespaceId === namespaceId)!;
    return { repo, policy };
  });
  const { permissions, repositories, createIssues } = repositoryCredentialScope(
    registry,
    selected.map(({ repo, policy }) => ({ repository: repo, policy })),
  );
  const scopedRest: RepositoryGitRestAuthority[number][] = selected.flatMap(({ repo, policy }) => {
    const rest = scopedRestPermissions(policy);
    return rest ? [Object.freeze({ repository: repo.repository, ...rest })] : [];
  });
  const nativeGitModes = new Set(selected.map(({ policy }) => policy.nativeGit));
  return Object.freeze({
    repositories,
    permissions,
    createIssues,
    requiresNetworkPolicy: selected.some(({ policy }) => policy.apiLimits !== undefined),
    ...(nativeGitModes.size > 1 && { mixedNativeGit: true }),
    ...(nativeGitModes.size === 1 && nativeGitModes.has("v1") && { nativeGit: "v1" as const }),
    scopedRest: Object.freeze(scopedRest.sort((a, b) => a.repository.localeCompare(b.repository))),
  });
}

/** Apply the same Namespace policy to the caller's refs and to the issuer's repository identities. */
export function resolveGitHubRepositorySourceScope(
  registry: GitHubRepositoryRegistry,
  namespaceId: string,
  selection: readonly string[] | GitHubAppRepositorySelection["repositories"],
  deployment = false,
  apiReads: readonly GitHubApiReadPermission[] = [],
) {
  if (!selection.length || selection.length > 16) {
    throw new Error("invalid-selected-repository-set");
  }
  const selected = selection.map((requested) => {
    const registered = registry.repositories.find((entry) => {
      if (typeof requested === "string") {
        return entry.repositoryRef === requested;
      }
      if (!requested.repository.includes("/")) {
        return entry.repository === requested.repository && requested.repositoryId === undefined;
      }
      return matchesConfiguredGitHubRepository(entry, requested);
    });
    const resolved = resolveRepositoryNamespacePolicy(registered, namespaceId);
    if (!resolved?.policy.profiles.includes("github-repository")) {
      throw new Error("repository-binding-not-authorized");
    }
    return resolved;
  });
  if (
    new Set(selected.map(({ repository }) => repository.repositoryRef)).size !== selected.length
  ) {
    throw new Error("invalid-selected-repository-set");
  }
  const { repositories, permissions, createIssues } = repositoryCredentialScope(registry, selected);
  return {
    repositories,
    permissions: narrowGitHubRepositorySourcePermissions(
      selected,
      permissions,
      deployment && createIssues,
      deployment && registry.repositoryReads === true,
      apiReads,
    ),
  };
}

function repositoryCredentialScope(
  registry: GitHubRepositoryRegistry,
  selected: readonly NonNullable<ReturnType<typeof resolveRepositoryNamespacePolicy>>[],
) {
  let permissions = selected[0]?.policy.permissions;
  if (!permissions) {
    throw new Error("selected-repository-permissions-differ");
  }
  if (selected.some(({ policy }) => !isDeepStrictEqual(policy.permissions, permissions))) {
    if (!registry.live) {
      throw new Error("selected-repository-permissions-differ");
    }
    // An existing reader still fits when one Namespace limit changes. A live
    // token can use only the operations common to all members. Different live
    // maps cannot all include PR publication, which also requires Git Write.
    const write = selected.every(({ policy }) => policy.permissions?.contents === "write");
    const readable = (key: "checks" | "statuses") =>
      selected.every(
        ({ policy }) =>
          policy.permissions?.[key] === "read" || policy.permissions?.[key] === "write",
      );
    permissions = Object.freeze({
      metadata: "read",
      contents: write ? "write" : "read",
      ...(readable("checks") && { checks: "read" }),
      ...(readable("statuses") && { statuses: "read" }),
    });
  }
  const repositories = selected.map(({ repository: { repositoryId, repository } }) =>
    Object.freeze({ ...(repositoryId === undefined ? {} : { repositoryId }), repository }),
  );
  repositories.sort(
    repositories.every((entry) => entry.repositoryId !== undefined)
      ? (a, b) => Number(a.repositoryId) - Number(b.repositoryId)
      : (a, b) => a.repository.localeCompare(b.repository, "en"),
  );
  // An issue may name a parent on any repository covered by this token.
  const createIssues =
    registry.live === true &&
    permissions.contents === "write" &&
    selected.every(
      ({ repository, policy }) =>
        repository.repositoryId !== undefined && scopedRestPermissions(policy)?.createIssues,
    );
  return { repositories: Object.freeze(repositories), permissions, createIssues };
}
