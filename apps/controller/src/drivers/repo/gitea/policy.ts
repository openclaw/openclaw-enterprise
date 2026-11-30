import { createHash } from "node:crypto";

import type {
  AdmittedRepositoryBinding,
  ErrorDetail,
  JSONSchema,
  RepositoryBindingRequest,
  RepositoryCredentialResolution,
  RepositoryOptions,
  RepositoryPolicyDriver,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";

import {
  type GiteaAccess,
  type GiteaRepositoryRegistry,
  validateGiteaRepositoryRegistry,
} from "./registry.ts";

const profileAccess = new Map<string, GiteaAccess>([
  ["git-read", "read"],
  ["git-write", "write"],
]);

const maxSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

export interface GiteaGitBinding {
  readonly origin: string;
  readonly repository: string;
  readonly sourceId: string;
  readonly access: GiteaAccess;
  readonly grant: AdmittedRepositoryBinding["grant"];
}

function validConfiguration(value: unknown): value is { sessionDurationSeconds: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 1 &&
    "sessionDurationSeconds" in value &&
    typeof value.sessionDurationSeconds === "number" &&
    Number.isSafeInteger(value.sessionDurationSeconds) &&
    value.sessionDurationSeconds >= 1 &&
    value.sessionDurationSeconds <= maxSeconds
  );
}

export class GiteaRepositoryDriver implements RepositoryPolicyDriver {
  static readonly configurationSchema: JSONSchema = {
    type: "object",
    additionalProperties: false,
    required: ["sessionDurationSeconds"],
    properties: {
      sessionDurationSeconds: { type: "integer", minimum: 1, maximum: maxSeconds },
    },
  };

  static validateConfiguration(value: unknown): readonly ErrorDetail[] {
    return validConfiguration(value)
      ? []
      : [
          {
            path: "",
            code: "INVALID_VALUE",
            message: "Gitea Repository Driver configuration is invalid.",
          },
        ];
  }

  readonly capability = "repo" as const;
  readonly implementation = "gitea";
  readonly id: string;
  readonly #registry: GiteaRepositoryRegistry;
  readonly #sessionDurationSeconds: number;

  constructor(
    owner: Readonly<{ driverId: string; backendId: string }>,
    registry: unknown,
    configuration: Readonly<{ sessionDurationSeconds: number }>,
  ) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(owner.driverId) ||
      !validConfiguration(configuration)
    ) {
      throw new Error("Gitea Repository Driver configuration is invalid.");
    }
    this.id = owner.driverId;
    this.#registry = validateGiteaRepositoryRegistry(registry, owner.backendId);
    this.#sessionDurationSeconds = configuration.sessionDurationSeconds;
  }

  listOptions(input: { readonly namespaceId: string }): Promise<RepositoryOptions> {
    return this.listCatalog(input);
  }

  async listCatalog({ namespaceId }: { readonly namespaceId: string }): Promise<RepositoryOptions> {
    const options = this.#registry.repositories.flatMap((entry) => {
      const authority = entry.namespaces.find(
        (registered) => registered.namespaceId === namespaceId,
      );
      if (!authority) {
        return [];
      }
      return [
        {
          repositoryRef: entry.repositoryRef,
          displayName: entry.repository,
          allowedProfiles:
            authority.maximumAccess === "write" ? ["git-read", "git-write"] : ["git-read"],
        },
      ];
    });
    return { options };
  }

  resolve(input: {
    readonly namespaceId: string;
    readonly bindings: readonly RepositoryBindingRequest[];
  }): RepositoryCredentialResolution {
    return this.resolveBindings(input);
  }

  resolveBindings({
    namespaceId,
    bindings,
  }: {
    readonly namespaceId: string;
    readonly bindings: readonly RepositoryBindingRequest[];
  }): RepositoryCredentialResolution {
    if (!Array.isArray(bindings) || bindings.length > 1) {
      throw new ScopeViolationError(
        "The requested Gitea repository bindings are not permitted for this Namespace.",
      );
    }
    const resolved = bindings.map((binding) => {
      const plan = this.#binding(namespaceId, binding);
      if (!plan) {
        throw new ScopeViolationError(
          "The requested Gitea repository bindings are not permitted for this Namespace.",
        );
      }
      return Object.freeze({
        repositoryRef: binding.repositoryRef,
        profile: binding.profile ?? "git-read",
        backendId: this.#registry.backendId,
        grant: plan.grant,
      });
    });
    return { bindings: resolved, sessionDurationSeconds: this.#sessionDurationSeconds };
  }

  resolveGitBinding({
    namespaceId,
    binding,
  }: {
    readonly namespaceId: string;
    readonly binding: AdmittedRepositoryBinding;
  }): GiteaGitBinding | undefined {
    const plan = this.#binding(namespaceId, binding);
    if (
      !plan ||
      binding.backendId !== this.#registry.backendId ||
      plan.grant.providerInstanceId !== binding.grant.providerInstanceId ||
      plan.grant.repositoryId !== binding.grant.repositoryId ||
      plan.grant.grantId !== binding.grant.grantId
    ) {
      return undefined;
    }
    return plan;
  }

  #binding(namespaceId: string, binding: RepositoryBindingRequest): GiteaGitBinding | undefined {
    const access = profileAccess.get(binding.profile ?? "git-read");
    const entry = this.#registry.repositories.find(
      (registered) => registered.repositoryRef === binding.repositoryRef,
    );
    const authority = entry?.namespaces.find(
      (registered) => registered.namespaceId === namespaceId,
    );
    if (
      !access ||
      !entry ||
      !authority ||
      (access === "write" && authority.maximumAccess !== "write")
    ) {
      return undefined;
    }
    const { origin, providerInstanceId } = this.#registry;
    const { repository, repositoryId } = entry;
    const { sourceId } = authority;
    const grantId = createHash("sha256")
      .update(
        JSON.stringify([
          this.#registry.backendId,
          providerInstanceId,
          origin,
          repository,
          repositoryId,
          namespaceId,
          sourceId,
          access,
        ]),
      )
      .digest("hex");
    return Object.freeze({
      origin,
      repository,
      sourceId,
      access,
      grant: Object.freeze({ providerInstanceId, repositoryId, grantId }),
    });
  }
}
