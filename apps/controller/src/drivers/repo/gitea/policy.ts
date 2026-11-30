import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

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
import { asRecord, readCappedBody } from "@openclaw-enterprise/utils";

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

export type GiteaGitRule =
  | {
      readonly method: "GET";
      readonly path: string;
      readonly service: "git-upload-pack" | "git-receive-pack";
    }
  | { readonly method: "POST"; readonly path: string };

export interface GiteaGitBinding {
  readonly origin: string;
  readonly repository: string;
  readonly sourceId: string;
  readonly access: GiteaAccess;
  readonly grant: AdmittedRepositoryBinding["grant"];
  readonly rules: readonly GiteaGitRule[];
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

function gitRules(repository: string, access: GiteaAccess): readonly GiteaGitRule[] {
  const base = "/" + repository + ".git";
  const services =
    access === "read"
      ? (["git-upload-pack"] as const)
      : (["git-upload-pack", "git-receive-pack"] as const);
  return Object.freeze(
    services.flatMap((service): GiteaGitRule[] => [
      Object.freeze({ method: "GET", path: base + "/info/refs", service }),
      Object.freeze({ method: "POST", path: base + "/" + service }),
    ]),
  );
}

function repositoryResponse(
  plan: GiteaGitBinding,
  credential: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      plan.origin + "/api/v1/repos/" + plan.repository,
      {
        method: "GET",
        headers: { accept: "application/json", authorization: "Bearer " + credential },
        rejectUnauthorized: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      },
      resolve,
    );
    request.once("error", reject);
    request.end();
  });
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

  async verifyRepositoryIdentity(input: {
    readonly namespaceId: string;
    readonly binding: AdmittedRepositoryBinding;
    readonly credential: string;
    readonly signal: AbortSignal;
  }): Promise<boolean> {
    const plan = this.resolveGitBinding(input);
    if (!plan || !/^[A-Za-z0-9._~+/-]+=*$/u.test(input.credential)) {
      return false;
    }
    try {
      const response = await repositoryResponse(plan, input.credential, input.signal);
      if (response.statusCode !== 200) {
        response.destroy();
        return false;
      }
      const bytes = await readCappedBody(Readable.toWeb(response), 64 * 1024);
      if (!bytes) {
        return false;
      }
      const identity = asRecord(JSON.parse(bytes.toString("utf8")));
      return (
        identity !== undefined &&
        identity.private === true &&
        typeof identity.full_name === "string" &&
        identity.full_name.toLowerCase() === plan.repository &&
        typeof identity.id === "number" &&
        Number.isSafeInteger(identity.id) &&
        String(identity.id) === plan.grant.repositoryId
      );
    } catch {
      return false;
    }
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
      rules: gitRules(repository, access),
    });
  }
}
