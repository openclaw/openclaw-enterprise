import { repositoryGitRestOperations } from "../access/delivery.ts";
import { hasControlCharacter } from "../access/client-contracts.ts";
import type {
  ErrorDetail,
  GitCommitIdentity,
  GitIdentityRequest,
  JSONSchema,
  RepositoryPolicyDriver,
  RepositoryBindingRequest,
  RepositoryCredentialResolution,
  RepositoryNetworkGrant,
  RepositoryOption,
  RepositoryOptions,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";
import {
  allowsGitHubRepositoryNetworkGrant,
  githubInstallationProfile,
  resolveCurrentGitHubRepositoryBinding,
  resolveGitHubRepositoryBinding,
  resolveSelectedRepositoryScope,
  resolveGitHubStandingApprovalScope,
  validateGitHubRepositoryRegistry,
  type GitHubRepositoryRegistry,
} from "./access/registry.ts";
import type { ClientIdentityLookup } from "./commit-identity.ts";

/** Desired-state bounds only. Release checks the credential’s actual delivery scope. */
function selectedRepositoryGitNetworkGrants({
  repositories,
  permissions,
  mixedNativeGit,
}: ReturnType<typeof resolveSelectedRepositoryScope>): readonly RepositoryNetworkGrant[] {
  if (mixedNativeGit) {
    return [];
  }
  const access = permissions.contents;
  return access === "read" || access === "write"
    ? Object.freeze(repositories.map(({ repository }) => Object.freeze({ repository, access })))
    : [];
}

/** Repository selection and approval policy, independent of credential transport. */
export class GitHubRepositoryPolicy implements RepositoryPolicyDriver {
  static readonly configurationSchema: JSONSchema = {
    type: "object",
    additionalProperties: false,
    required: ["sessionDurationSeconds"],
    properties: {
      sessionDurationSeconds: {
        type: "integer",
        minimum: 1,
        maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000),
      },
    },
  };
  static validateConfiguration(configuration: unknown): readonly ErrorDetail[] {
    const value = configuration;
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).some((key) => key !== "sessionDurationSeconds") ||
      !("sessionDurationSeconds" in value) ||
      typeof value.sessionDurationSeconds !== "number" ||
      !Number.isSafeInteger(value.sessionDurationSeconds) ||
      value.sessionDurationSeconds < 1 ||
      value.sessionDurationSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
    ) {
      return [
        {
          path: "",
          code: "INVALID_VALUE",
          message: "Repository policy configuration is invalid.",
        },
      ];
    }
    return [];
  }
  readonly capability = "repo" as const;
  readonly implementation = "github";
  readonly id: string;
  #clientIdentity?: ClientIdentityLookup;
  #preparedIdentity?: (signal: AbortSignal) => Promise<GitCommitIdentity>;
  readonly #configured: GitHubRepositoryRegistry | undefined;
  get registry(): GitHubRepositoryRegistry {
    if (!this.#configured) {
      throw new ScopeViolationError("Select a GitHub App Client and installation.");
    }
    return this.#configured;
  }
  readonly #duration: number;
  constructor(
    owner: { readonly driverId: string; readonly backendId: string },
    registry: GitHubRepositoryRegistry | undefined,
    options: {
      readonly sessionDurationSeconds: number;
      readonly allowNameOnlyNativeRepositories?: boolean;
      readonly live?: boolean;
      readonly repositoryReads?: boolean;
    },
  ) {
    const { driverId: id, backendId } = owner;
    if (typeof id !== "string" || !id || Buffer.byteLength(id) > 512 || hasControlCharacter(id)) {
      throw new Error("The GitHub Backend must declare its repository policy Driver.");
    }
    this.id = id;
    if (typeof backendId !== "string") {
      throw new Error("The GitHub repository policy must declare its owning Backend.");
    }
    this.#configured = registry && validateGitHubRepositoryRegistry(registry, backendId, options);
    if (
      !Number.isSafeInteger(options.sessionDurationSeconds) ||
      options.sessionDurationSeconds < 1 ||
      (registry !== undefined && options.sessionDurationSeconds > registry.maximumDurationSeconds)
    ) {
      throw new Error("Repository credential session duration exceeds the registry policy.");
    }
    this.#duration = options.sessionDurationSeconds;
  }

  bindClientIdentity(lookup: ClientIdentityLookup) {
    this.#clientIdentity = lookup;
  }

  bindPreparedIdentity(lookup: (signal: AbortSignal) => Promise<GitCommitIdentity>) {
    this.#preparedIdentity = lookup;
  }

  async resolveGitCommitIdentity(
    { namespaceId, bindings, source }: GitIdentityRequest,
    signal: AbortSignal,
  ): Promise<GitCommitIdentity | undefined> {
    if (!bindings.length) {
      return undefined;
    }
    if (source.kind === "client") {
      if (!this.#clientIdentity) {
        throw new Error("The GitHub App signer is unavailable.");
      }
      return this.#clientIdentity(source, namespaceId, bindings, signal);
    }
    const registry = this.#configured;
    if (
      !registry ||
      registry.backendId !== source.backendId ||
      !bindings.every(
        (binding) =>
          binding.profile === "git-write" &&
          resolveCurrentGitHubRepositoryBinding(registry, namespaceId, binding),
      )
    ) {
      return undefined;
    }
    if (!this.#preparedIdentity) {
      throw new Error("The prepared Git signer is unavailable.");
    }
    return this.#preparedIdentity(signal);
  }

  async listOptions(input: { readonly namespaceId: string }): Promise<RepositoryOptions> {
    return this.listCatalog(input);
  }

  /** Provider catalog shared by the Installation picker and the legacy Driver adapter. */
  async listCatalog(input: { readonly namespaceId: string }): Promise<RepositoryOptions> {
    const options: RepositoryOption[] = [];
    this.registry.repositories.forEach((repository) => {
      const policy = repository.namespaces.find(
        (candidate) => candidate.namespaceId === input.namespaceId,
      );
      if (policy === undefined) {
        return;
      }
      options.push(
        Object.freeze({
          repositoryRef: repository.repositoryRef,
          displayName: repository.repository,
          ...(policy.nativeGit === "v1" ? { githubRepository: repository.repository } : {}),
          allowedProfiles: Object.freeze([...policy.profiles]),
        }),
      );
    });
    const installation = this.registry.installationAccess;
    if (installation?.namespaces.some((policy) => policy.namespaceId === input.namespaceId)) {
      options.push(
        Object.freeze({
          repositoryRef: installation.repositoryRef,
          displayName: "All repositories and permissions available to this GitHub App installation",
          allowedProfiles: Object.freeze([githubInstallationProfile]),
        }),
      );
    }
    return Object.freeze({ options: Object.freeze(options) });
  }

  /** Installation composition supplies this check without opening a credential session. */
  repositoryNetworkPolicyAllows(input: {
    readonly namespaceId: string;
    readonly grant: RepositoryNetworkGrant;
  }): boolean {
    return allowsGitHubRepositoryNetworkGrant(this.registry, input);
  }

  standingApprovalScope(input: {
    namespaceId: string;
    binding: import("@openclaw-enterprise/contracts").AdmittedRepositoryBinding;
  }): import("@openclaw-enterprise/contracts").RepositoryApprovalScope | undefined {
    return resolveGitHubStandingApprovalScope(this.registry, input);
  }

  allowsStandingApproval(input: {
    namespaceId: string;
    binding: import("@openclaw-enterprise/contracts").AdmittedRepositoryBinding;
  }): boolean {
    return this.standingApprovalScope(input) !== undefined;
  }

  resolve(input: {
    readonly namespaceId: string;
    readonly bindings: readonly RepositoryBindingRequest[];
  }): RepositoryCredentialResolution {
    const { bindings, sessionDurationSeconds } = this.resolveBindings(input);
    return Object.freeze({ bindings, sessionDurationSeconds });
  }

  /** Provider policy shared by Installation admission and the legacy Driver adapter. */
  resolveBindings(input: {
    readonly namespaceId: string;
    readonly bindings: readonly RepositoryBindingRequest[];
  }) {
    try {
      if (
        !Array.isArray(input.bindings) ||
        input.bindings.length > 16 ||
        new Set(input.bindings.map((entry) => entry.repositoryRef)).size !== input.bindings.length
      ) {
        throw new Error("invalid-bindings");
      }
      const bindings = Object.freeze(
        input.bindings.map((entry) =>
          resolveGitHubRepositoryBinding(this.registry, {
            ...entry,
            namespaceId: input.namespaceId,
          }),
        ),
      );
      const selected = bindings.some((binding) => binding.profile === "github-repository")
        ? resolveSelectedRepositoryScope(this.registry, input.namespaceId, bindings)
        : undefined;
      const selectedGrants = selected && selectedRepositoryGitNetworkGrants(selected);
      return Object.freeze({
        bindings,
        sessionDurationSeconds: this.#duration,
        ...(selected &&
          selectedGrants && {
            requiresNetworkPolicy: selected.requiresNetworkPolicy,
            ...(selected.credentialSource && { credentialSourceId: selected.credentialSource }),
            selectedRepositoryNetworkGrants: selectedGrants,
            ...(selected.nativeGit && {
              nativeGit: selected.nativeGit,
              repositoryApiMaxima: repositoryGitRestOperations(selectedGrants, selected.scopedRest),
            }),
          }),
      });
    } catch {
      throw new ScopeViolationError(
        "The requested repository bindings are not permitted for this Namespace.",
      );
    }
  }
}
