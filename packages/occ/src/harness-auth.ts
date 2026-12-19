import type { DedicatedModelDelivery } from "./agent-credential-delivery.ts";
import type { AgentCredentialAccess } from "./agent-credential-access.ts";
import {
  startupCodexLogin,
  normalizeHarnessAuthBinding,
  type Agent,
  type CredentialSource,
  type HarnessAuthBinding,
  type HarnessAuthSnapshot,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { InstalledDriver } from "./installed-driver.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

interface HarnessAuthDependencies {
  readonly authority: Pick<ControllerAuthority, "authorize" | "authorizeAgentPrincipal">;
  readonly authorizeBoundCredentialSources: AgentCredentialAccess["authorizeBoundCredentialSources"];
  readonly dedicatedModelDelivery: () => DedicatedModelDelivery | undefined;
  readonly hasCredentialProxyDelivery: () => boolean;
  readonly selectedCredentialDeliveryOwner: () => InstalledDriver;
  readonly ownedTokenServiceDriver: (instanceId: string) => unknown;
}

// The request alone determines this refusal before any grant or account lookup.
export const SERVICE_ACCOUNT_CROSS_NAMESPACE =
  "Agent setting harnessAuth.source names a ServiceAccount in another Namespace. Harness authentication can use only a ServiceAccount in the Agent's own Namespace: select one from this Namespace.";

export const ISSUED_ACCOUNT_SOURCE_REQUIRED =
  "Bind the issued ServiceAccount's Credential Source instead.";

export function harnessAuthBinding(value: unknown): HarnessAuthBinding | null {
  try {
    return normalizeHarnessAuthBinding(value);
  } catch {
    throw new ScopeViolationError("The Agent Harness authentication binding is invalid.");
  }
}

export function requireCredentialSourceSandbox(sandbox: SandboxDriver | undefined): void {
  if (sandbox === undefined) {
    throw new ResourceStateConflictError(
      "Credential-source Harness authentication requires a selected Sandbox Driver.",
    );
  }
}

export function createHarnessAuthOperations(dependencies: HarnessAuthDependencies) {
  async function authorizeModelSource(
    state: PlatformReadView | PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    sourceId: string,
  ): Promise<Readonly<CredentialSource>> {
    await dependencies.authority.authorize(principalId, "operate", {
      kind: "credential_source",
      namespaceId,
      id: sourceId,
    });
    const sources = state.credentialSources;
    const source =
      "lockCredentialSource" in sources
        ? await sources.lockCredentialSource(namespaceId, sourceId)
        : await sources.findCredentialSource(namespaceId, sourceId);
    if (source === undefined || source.state !== "ready") {
      throw new ScopeViolationError(
        "The selected Harness requires a ready TokenService Source in this Namespace.",
      );
    }
    dependencies.ownedTokenServiceDriver(source.tokenServiceInstanceId);
    return source;
  }

  async function authorizeHarnessAuthSource(
    state: PlatformReadView | PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    binding: HarnessAuthBinding | null,
  ): Promise<Readonly<CredentialSource> | undefined> {
    if (binding === null || binding.method === "runtime") {
      return;
    }
    if (binding.method !== "credential_source") {
      throw new ResourceStateConflictError(ISSUED_ACCOUNT_SOURCE_REQUIRED);
    }
    return authorizeModelSource(state, principalId, namespaceId, binding.sourceId);
  }

  async function authorizeBoundHarnessAuth(
    principalId: string,
    namespaceId: string,
    binding: HarnessAuthBinding | null,
  ): Promise<void> {
    if (binding === null || binding.method === "runtime") {
      return;
    }
    if (binding.method === "credential_source") {
      await dependencies.authorizeBoundCredentialSources(principalId, namespaceId, [
        { sourceId: binding.sourceId },
      ]);
    } else {
      await dependencies.authority.authorize(principalId, "read", {
        kind: "service_account",
        namespaceId,
        id: binding.source.id,
      });
    }
  }

  async function admitHarnessAuth(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    harness: RevisionHarnessDescriptor,
  ): Promise<{ harnessAuth: HarnessAuthSnapshot; source?: Readonly<CredentialSource> }> {
    const binding = harnessAuthBinding(agent.harnessAuth);
    if (binding === null) {
      throw new ResourceStateConflictError(
        "Deployment requires an explicit Harness authentication binding.",
      );
    }
    if (binding.method === "runtime") {
      return { harnessAuth: binding };
    }
    if (binding.method !== "credential_source") {
      throw new ResourceStateConflictError(ISSUED_ACCOUNT_SOURCE_REQUIRED);
    }
    const source = await authorizeModelSource(
      state,
      principalId,
      agent.namespaceId,
      binding.sourceId,
    );
    await dependencies.authority.authorizeAgentPrincipal(principalId, agent, "operate", {
      kind: "credential_source",
      namespaceId: agent.namespaceId,
      id: binding.sourceId,
    });
    return { harnessAuth: credentialSourceHarnessAuthSnapshot(source, harness), source };
  }

  function credentialSourceHarnessAuthSnapshot(
    source: Readonly<CredentialSource>,
    harness: RevisionHarnessDescriptor,
  ): HarnessAuthSnapshot {
    const delivery =
      harness.id === "codex" && harness.mode === "dedicated"
        ? dependencies.dedicatedModelDelivery()
        : undefined;
    const identity = {
      method: "credential_source" as const,
      sourceId: source.id,
    };
    if (harness.id === "pi" && harness.mode === "dedicated") {
      // Pi reads its key from its own models.json on the Harness Pod. No interceptor
      // or Credential Proxy delivers to Pi yet, so only a plain static key is admitted.
      if (
        dependencies.dedicatedModelDelivery() !== "direct" ||
        startupCodexLogin(source, "direct") !== "api_key"
      ) {
        throw new ResourceStateConflictError(
          "Dedicated Pi requires direct model delivery and a static API key Source without a preset or Connection Template.",
        );
      }
      return immutableCopy({ ...identity, startup: { delivery: "direct", loginMode: "api_key" } });
    }
    if (delivery === "direct" || delivery === "interceptor") {
      const loginMode = startupCodexLogin(source, delivery);
      if (loginMode === undefined) {
        throw new ResourceStateConflictError(
          delivery === "interceptor"
            ? "This stock launcher requires a plain static API key Source without a preset or Connection Template."
            : "Direct Codex startup requires a static API key or imported Codex PAT Source without a Connection Template.",
        );
      }
      return immutableCopy({
        ...identity,
        startup: { delivery, loginMode },
      });
    }
    if (harness.mode === "embedded" && source.type !== "static") {
      throw new ResourceStateConflictError(
        "Embedded OpenClaw requires a static TokenService Source.",
      );
    }
    if (source.type === "github-app-installation") {
      throw new ResourceStateConflictError(
        "This TokenService source cannot authenticate a staged model deployment.",
      );
    }
    return immutableCopy(identity);
  }

  function requireCredentialSourceDrivers(
    auth: HarnessAuthSnapshot,
    sandbox: SandboxDriver | undefined,
  ): void {
    if (auth.method === "credential_source" && auth.startup === undefined) {
      requireCredentialSourceSandbox(sandbox);
      if (!dependencies.hasCredentialProxyDelivery()) {
        throw new ResourceStateConflictError(
          "A staged credential deployment requires a selected Credential Proxy.",
        );
      }
      dependencies.selectedCredentialDeliveryOwner();
    }
  }

  return {
    authorizeHarnessAuthSource,
    authorizeModelSource,
    authorizeBoundHarnessAuth,
    admitHarnessAuth,
    credentialSourceHarnessAuthSnapshot,
    requireCredentialSourceDrivers,
  };
}
