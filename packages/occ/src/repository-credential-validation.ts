import { revisionCredentialSourceSnapshot } from "@openclaw-enterprise/contracts";
import type {
  AdmittedRepositoryBinding,
  AgentRevision,
  GitHubAppInstallationCredentialSource,
  StaticCredentialSource,
  RepositoryAccess,
  RepositoryRevisionState,
  SourceBackedRepositoryRevisionState,
  CredentialSource,
} from "@openclaw-enterprise/contracts";
import { isInstallationRepositoryProfile } from "@openclaw-enterprise/contracts";
import { hasControlCharacter, immutableCopy } from "@openclaw-enterprise/utils";
import { ScopeViolationError } from "./errors.ts";

const token = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const backendIdentifier = /^(?!\s)(?!.*\s$).{1,200}$/;
const credentialClientIdentifier =
  /^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function boundedToken(value: unknown): value is string {
  return typeof value === "string" && token.exec(value)?.[0] === value;
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function opaqueIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 512 &&
    Buffer.from(value, "utf8").toString("utf8") === value &&
    !hasControlCharacter(value)
  );
}

function selection(value: unknown, admitted: boolean): boolean {
  if (
    !exactObject(
      value,
      admitted ? ["repositoryRef", "profile", "backendId", "grant"] : ["repositoryRef", "profile"],
    ) ||
    !boundedToken(value.repositoryRef) ||
    !boundedToken(value.profile)
  ) {
    return false;
  }
  return (
    !admitted ||
    (typeof value.backendId === "string" &&
      backendIdentifier.test(value.backendId) &&
      !hasControlCharacter(value.backendId) &&
      Buffer.from(value.backendId, "utf8").toString("utf8") === value.backendId &&
      exactObject(value.grant, ["providerInstanceId", "repositoryId", "grantId"]) &&
      opaqueIdentity(value.grant.providerInstanceId) &&
      opaqueIdentity(value.grant.repositoryId) &&
      opaqueIdentity(value.grant.grantId))
  );
}

function bindingArray(value: unknown, admitted: boolean): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    return false;
  }
  const refs = new Set<string>();
  for (const binding of value) {
    if (!selection(binding, admitted) || refs.has(binding.repositoryRef)) {
      return false;
    }
    refs.add(binding.repositoryRef);
  }
  return true;
}

export function validRepositoryAccess(value: unknown): value is RepositoryAccess {
  const hasClient =
    value !== null && typeof value === "object" && Object.hasOwn(value, "githubAppClientId");
  const live = hasClient && Object.hasOwn(value, "githubInstallationId");
  const assigned = live && Object.hasOwn(value, "assignmentVersion");
  const numericId = /^[1-9][0-9]{0,15}$/;
  if (
    !exactObject(value, [
      "defaultProfile",
      "repositories",
      ...(hasClient ? ["githubAppClientId"] : []),
      ...(live ? ["githubInstallationId"] : []),
      ...(assigned ? ["assignmentVersion"] : []),
    ]) ||
    (assigned &&
      (typeof value.assignmentVersion !== "string" ||
        !/^[a-f0-9]{32}$/.test(value.assignmentVersion))) ||
    (live &&
      (typeof value.githubInstallationId !== "string" ||
        !numericId.test(value.githubInstallationId))) ||
    !boundedToken(value.defaultProfile) ||
    isInstallationRepositoryProfile(value.defaultProfile) ||
    (hasClient &&
      (typeof value.githubAppClientId !== "string" ||
        credentialClientIdentifier.exec(value.githubAppClientId)?.[0] !== value.githubAppClientId ||
        value.defaultProfile !== "github-repository")) ||
    !Array.isArray(value.repositories) ||
    value.repositories.length > 16
  ) {
    return false;
  }
  const seen = new Set<string>();
  return value.repositories.every((entry: unknown) => {
    if (entry === null || typeof entry !== "object") {
      return false;
    }
    const hasProfile = Object.hasOwn(entry, "profile");
    const hasAccess = Object.hasOwn(entry, "access");
    const keys = [
      "repositoryRef",
      ...(hasProfile ? ["profile"] : []),
      ...(hasAccess ? ["access"] : []),
      ...(live ? ["repository", "review"] : []),
    ];
    if (
      !exactObject(entry, keys) ||
      !boundedToken(entry.repositoryRef) ||
      (live &&
        (!numericId.test(entry.repositoryRef) ||
          typeof entry.repository !== "string" ||
          !/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/i.test(entry.repository) ||
          typeof entry.review !== "string" ||
          !/^[a-f0-9]{64}$/.test(entry.review))) ||
      (hasProfile && !boundedToken(entry.profile)) ||
      (hasClient
        ? !hasAccess ||
          (entry.access !== "read" && entry.access !== "write") ||
          (entry.profile ?? value.defaultProfile) !== "github-repository"
        : hasAccess &&
          ((entry.access !== "read" && entry.access !== "write") ||
            (entry.profile ?? value.defaultProfile) !== "github-repository")) ||
      seen.has(entry.repositoryRef)
    ) {
      return false;
    }
    seen.add(entry.repositoryRef);
    return true;
  });
}

export function normalizedRepositoryAccess(value: unknown): RepositoryAccess | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!validRepositoryAccess(value)) {
    throw new ScopeViolationError("The Agent repository access is invalid.");
  }
  return immutableCopy(value);
}

export function validAdmittedRepositoryBindings(
  value: unknown,
): value is readonly AdmittedRepositoryBinding[] {
  return bindingArray(value, true);
}

/** Mirrors the database's closed, material-free immutable snapshot shape. */
export function validRepositoryRevisionState(
  value: unknown,
): value is RepositoryRevisionState | SourceBackedRepositoryRevisionState {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const sourceBacked = Object.hasOwn(value, "authorization");
  if (
    !exactObject(value, [
      "driver",
      "bindings",
      ...(sourceBacked ? ["authorization"] : ["deadlineWallMs"]),
      ...(Object.hasOwn(value, "standingApprovalId") && !sourceBacked
        ? ["standingApprovalId", "standingApprovalGeneration", "standingApprovalScopeFingerprint"]
        : []),
    ]) ||
    !exactObject(value.driver, ["id", "implementation"]) ||
    !opaqueIdentity(value.driver.id) ||
    !opaqueIdentity(value.driver.implementation) ||
    !validAdmittedRepositoryBindings(value.bindings)
  ) {
    return false;
  }
  if (sourceBacked) {
    return value.authorization === "credential_source";
  }
  return (
    (!Object.hasOwn(value, "standingApprovalId") ||
      (boundedToken(value.standingApprovalId) &&
        typeof value.standingApprovalScopeFingerprint === "string" &&
        /^[0-9a-f]{64}$/.test(value.standingApprovalScopeFingerprint) &&
        Number.isSafeInteger(value.standingApprovalGeneration) &&
        Number(value.standingApprovalGeneration) > 0 &&
        Array.isArray(value.bindings) &&
        value.bindings.length === 1)) &&
    typeof value.deadlineWallMs === "number" &&
    Number.isSafeInteger(value.deadlineWallMs) &&
    value.deadlineWallMs > 0
  );
}

/**
 * Owning Repo-boundary callback that resolves an admitted binding (whose grant identity is opaque
 * to OCC) to the canonical verified repository name in the staged GitHub App Source.
 */
export type ResolveStagedRepositoryBinding = (input: {
  readonly namespaceId: string;
  readonly binding: AdmittedRepositoryBinding;
  readonly source: Readonly<GitHubAppInstallationCredentialSource | StaticCredentialSource>;
}) => string | undefined;

/**
 * Whether an Agent's saved `repositoryAccess` still authorizes every admitted repository
 * binding and access level of a staged GitHub App Source revision under the same Client.
 */
export function repositoryAccessAuthorizesStagedRevision(
  access: Readonly<RepositoryAccess> | undefined,
  revision: Readonly<
    Pick<
      AgentRevision,
      | "namespaceId"
      | "harnessAuth"
      | "credentialSources"
      | "credentialDeployment"
      | "repositoryCredentials"
      | "sandboxPolicy"
    >
  >,
  source: Readonly<CredentialSource> | undefined,
  resolveBinding: ResolveStagedRepositoryBinding | undefined,
): boolean {
  const repositoryBinding = revision.credentialDeployment?.bindings.find(
    ({ consumer }) => consumer.kind === "repository",
  );
  const repositoryCredentials = revision.repositoryCredentials;
  const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants;
  if (source?.type === "static") {
    if (
      !access?.repositories.length ||
      access.githubAppClientId !== undefined ||
      !resolveBinding ||
      !repositoryBinding ||
      repositoryBinding.sourceRef.namespaceId !== revision.namespaceId ||
      repositoryBinding.sourceRef.id !== source.id ||
      source.namespaceId !== revision.namespaceId ||
      source.state !== "ready" ||
      repositoryCredentials?.authorization !== "credential_source" ||
      !grants?.length ||
      grants.length !== repositoryCredentials.bindings.length ||
      revision.harnessAuth.method !== "credential_source" ||
      source.tokenServiceInstanceId !==
        revisionCredentialSourceSnapshot(revision, revision.harnessAuth.sourceId)
          ?.tokenServiceInstanceId
    ) {
      return false;
    }
    const matched = new Set<string>();
    return repositoryCredentials.bindings.every((binding) => {
      const selected = access.repositories.find(
        ({ repositoryRef, profile }) =>
          repositoryRef === binding.repositoryRef &&
          (profile ?? access.defaultProfile) === binding.profile,
      );
      const repository = resolveBinding({ namespaceId: revision.namespaceId, binding, source });
      if (!repository || matched.has(repository) || !selected?.access) {
        return false;
      }
      matched.add(repository);
      return grants.some(
        (grant) =>
          grant.repository === repository &&
          grant.apiLimits === undefined &&
          (selected.access === "write" || grant.access === "read"),
      );
    });
  }
  if (
    (!resolveBinding && !access?.githubInstallationId) ||
    !access?.githubAppClientId ||
    access.repositories.length === 0 ||
    !repositoryBinding ||
    repositoryBinding.sourceRef.namespaceId !== revision.namespaceId ||
    repositoryCredentials?.authorization !== "credential_source" ||
    repositoryCredentials.bindings.length === 0 ||
    !grants?.length ||
    source === undefined ||
    source.type !== "github-app-installation" ||
    source.namespaceId !== revision.namespaceId ||
    source.id !== repositoryBinding.sourceRef.id ||
    source.state !== "ready" ||
    source.credentialClientId !== access.githubAppClientId ||
    (access.githubInstallationId !== undefined &&
      source.scope.installationId !== access.githubInstallationId) ||
    revision.harnessAuth.method !== "credential_source" ||
    source.tokenServiceInstanceId !==
      revisionCredentialSourceSnapshot(revision, revision.harnessAuth.sourceId)
        ?.tokenServiceInstanceId
  ) {
    return false;
  }
  const contents = source.scope.permissions.contents;
  if (contents !== "read" && contents !== "write") {
    return false;
  }
  const authorized = new Map<string, "read" | "write">();
  for (const admitted of repositoryCredentials.bindings) {
    if (admitted.profile !== "github-repository") {
      return false;
    }
    const selection = access.repositories.find(
      (entry) =>
        entry.repositoryRef === admitted.repositoryRef &&
        (entry.profile ?? access.defaultProfile) === admitted.profile,
    );
    if (selection?.access !== "read" && selection?.access !== "write") {
      return false;
    }
    // Withdrawal also runs after the assignment has gone. Match immutable identity
    // against the saved selection without consulting a now-missing policy row.
    const repository = access.githubInstallationId
      ? source.scope.repositories
          .find(
            (entry) =>
              entry.repositoryId === admitted.grant.repositoryId &&
              entry.repositoryId === selection.repositoryRef &&
              entry.repository.toLowerCase() === selection.repository?.toLowerCase(),
          )
          ?.repository.toLowerCase()
      : resolveBinding?.({
          namespaceId: revision.namespaceId,
          binding: admitted,
          source,
        })?.toLowerCase();
    if (
      !repository ||
      authorized.has(repository) ||
      !source.scope.repositories.some((entry) => entry.repository.toLowerCase() === repository)
    ) {
      return false;
    }
    authorized.set(repository, selection.access);
  }
  return (
    authorized.size === grants.length &&
    grants.every(({ repository, access: granted }) => {
      const allowed = authorized.get(repository.toLowerCase());
      if (allowed === undefined) {
        return false;
      }
      // A broader draft never upgrades the running revision's token. Both the
      // draft and the token must still cover what that revision actually uses.
      return granted === "read" || (allowed === "write" && contents === "write");
    })
  );
}
