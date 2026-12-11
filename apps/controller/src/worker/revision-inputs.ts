import {
  type InferenceCredentialSource,
  assertExecutionReleaseAllowed,
  credentialSourceMatchesSnapshot,
  startupModelSourceAuth,
  isNativeStagedRepositoryRevision,
  startupCodexLogin,
  publishedPluginId,
  normalizeSecretBindings,
  type AgentRevision,
  type ComputeDriver,
  type ComputeRevisionContext,
  type CredentialSourceSnapshot,
  type InspectedPluginPackage,
  type ResolvedHarnessAuth,
  type SecretBindings,
} from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  type PlatformReadView,
  inferenceRevisionMatches,
  inferenceSourceApproved,
  type PostgresPlatformState,
} from "@openclaw-enterprise/occ";
import { isDeepStrictEqual } from "node:util";

export const UNSUPPORTED_REPOSITORY_POLICY_PLACEMENT = "REPOSITORY_POLICY_PLACEMENT_UNSUPPORTED";

function refuseRevisionInputs(code: string) {
  return { result: { outcome: "permanent", code } } as const;
}

export function revisionSecretBindings(
  revision: Readonly<AgentRevision>,
):
  | { readonly bindings: SecretBindings }
  | { readonly result: ReturnType<typeof refuseRevisionInputs>["result"] } {
  try {
    return { bindings: normalizeSecretBindings(revision.secretBindings) };
  } catch {
    return refuseRevisionInputs("INVALID_SECRET_BINDINGS");
  }
}

export function revisionHarnessSourceId(revision: Readonly<AgentRevision>): string | undefined {
  return revision.harnessAuth.method === "credential_source"
    ? revision.harnessAuth.sourceId
    : undefined;
}

export function validateExecutionAdmission(
  compute: ComputeDriver,
  revision: AgentRevision,
  credentialDeliveryRef?: NonNullable<AgentRevision["credentialDeployment"]>["driver"],
): void {
  if (revision.executionAdmission.mode === "protected" || revision.egressPlan !== undefined) {
    throw new DependencyUnavailableError("This revision uses retired protected egress.");
  }
  if (
    revision.executionAdmission.mode === "standalone" &&
    (credentialDeliveryRef === undefined ||
      !isDeepStrictEqual(revision.credentialDeployment?.driver, credentialDeliveryRef))
  ) {
    throw new DependencyUnavailableError("The staged credential Driver registration changed.");
  }
  if (compute.validateExecutionAdmission === undefined) {
    assertExecutionReleaseAllowed(revision);
  } else {
    compute.validateExecutionAdmission(revision, "stored");
  }
}

export function validateRepositoryNetworkPolicy(
  compute: ComputeDriver,
  revision: AgentRevision,
): void {
  if (revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined) {
    if (revision.executionAdmission.mode === "standalone") {
      if (!isNativeStagedRepositoryRevision(revision) || !compute.validateRepositoryCredentials) {
        throw new DependencyUnavailableError(
          "The staged revision has no supported native Repository binding.",
        );
      }
      compute.validateRepositoryCredentials(revision.harness, revision.sandboxDriverId);
      return;
    }
    throw new DependencyUnavailableError(
      "The selected Compute cannot enforce this repository network policy.",
    );
  }
}

export async function resolveRevisionCredentialSource(
  state: Pick<PostgresPlatformState, "read">,
  revision: Readonly<AgentRevision>,
  snapshot: CredentialSourceSnapshot,
  view?: PlatformReadView,
) {
  const { namespaceId, id: revisionId } = revision;
  const { sourceId } = snapshot;
  const loadSource = async (readView: PlatformReadView) => {
    const withdrawal = await readView.credentialSources.findCredentialWithdrawal(
      namespaceId,
      revisionId,
      sourceId,
    );
    if (withdrawal !== undefined) {
      return { source: undefined, withdrawal };
    }
    const source = await readView.credentialSources.findCredentialSource(namespaceId, sourceId);
    return {
      source:
        source?.state === "ready" && credentialSourceMatchesSnapshot(source, snapshot)
          ? source
          : undefined,
      withdrawal,
    };
  };
  return view === undefined ? state.read(loadSource) : loadSource(view);
}

interface RevisionCredentialDependencies {
  readonly qualifyInferenceSource?:
    ((source: InferenceCredentialSource, revision: AgentRevision) => boolean) | undefined;
  readonly state: Pick<PostgresPlatformState, "read" | "transactWithQueue">;
  readonly compute: ComputeDriver;
  readonly credentialDeliveryRef:
    NonNullable<AgentRevision["credentialDeployment"]>["driver"] | undefined;
  readonly currentTokenServiceInstanceId: () => string | undefined;
}

/** Resolve the admitted model dependency using the caller's read view when supplied. */
export async function resolveRevisionHarnessAuth(
  revision: Readonly<AgentRevision>,
  dependencies: Pick<
    RevisionCredentialDependencies,
    "currentTokenServiceInstanceId" | "qualifyInferenceSource"
  > & { state: Pick<PostgresPlatformState, "read"> },
  view?: PlatformReadView,
): Promise<
  | { readonly harnessAuth: ResolvedHarnessAuth }
  | { readonly result: ReturnType<typeof refuseRevisionInputs>["result"] }
> {
  const { state, currentTokenServiceInstanceId, qualifyInferenceSource } = dependencies;
  let harnessAuth: ResolvedHarnessAuth;
  if (revision.harnessAuth.method === "credential_source") {
    const auth = revision.harnessAuth;
    if (auth.sourceType === "oauth2-client-credentials" && !view) {
      return state.read((unit) => resolveRevisionHarnessAuth(revision, dependencies, unit));
    }
    const startupModel = startupModelSourceAuth(revision.harness, auth);
    if (
      auth.tokenServiceInstanceId === undefined ||
      (startupModel
        ? auth.sourceType !== "static" || revision.credentialDeployment !== undefined
        : revision.credentialDeployment === undefined) ||
      currentTokenServiceInstanceId() !== auth.tokenServiceInstanceId
    ) {
      return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
    }
    const { source, withdrawal } = await resolveRevisionCredentialSource(
      state,
      revision,
      auth,
      view,
    );
    if (withdrawal !== undefined) {
      return refuseRevisionInputs("CREDENTIAL_WITHDRAWN");
    }
    if (
      source === undefined ||
      source.ownerCapability !== "token_service" ||
      source.tokenServiceInstanceId !== auth.tokenServiceInstanceId ||
      (auth.startup !== undefined &&
        startupCodexLogin(source, auth.startup.delivery) !== auth.startup.loginMode)
    ) {
      return refuseRevisionInputs("HARNESS_AUTH_SOURCE_UNAVAILABLE");
    }
    if (
      source.type === "oauth2-client-credentials" &&
      (!view ||
        qualifyInferenceSource?.(source, revision) !== true ||
        !(await inferenceSourceApproved(view, source)) ||
        !inferenceRevisionMatches(revision, source))
    ) {
      return refuseRevisionInputs("HARNESS_AUTH_SOURCE_UNAVAILABLE");
    }
    harnessAuth = auth;
  } else {
    harnessAuth = revision.harnessAuth;
  }
  return { harnessAuth };
}

export function createRevisionCredentialResolver(dependencies: RevisionCredentialDependencies) {
  const { state, compute, credentialDeliveryRef, currentTokenServiceInstanceId } = dependencies;

  async function resolveRevisionSecretContext(
    revision: Readonly<AgentRevision>,
    operation: "reconcile" | "withdraw",
  ): Promise<
    | { readonly context: ComputeRevisionContext }
    | { readonly result: { readonly outcome: "pending" | "permanent"; readonly code: string } }
  > {
    try {
      validateExecutionAdmission(compute, revision, credentialDeliveryRef);
    } catch {
      return refuseRevisionInputs("EXECUTION_ADMISSION_UNAVAILABLE");
    }
    // Withdrawal can remove existing access even when the placement cannot install the policy.
    if (operation === "reconcile") {
      try {
        validateRepositoryNetworkPolicy(compute, revision);
      } catch {
        return refuseRevisionInputs(
          revision.executionAdmission.mode === "unprotected"
            ? UNSUPPORTED_REPOSITORY_POLICY_PLACEMENT
            : "EXECUTION_ADMISSION_UNAVAILABLE",
        );
      }
    }
    const bindings = revisionSecretBindings(revision);
    if ("result" in bindings) {
      return bindings;
    }
    const targets = Object.values(bindings.bindings);
    if (operation === "reconcile" && targets.length > 0) {
      const available = await state.read(async (view) => {
        for (const binding of targets) {
          const source = await view.credentialSources.findCredentialSource(
            binding.source.namespaceId,
            binding.source.id,
          );
          const withdrawal = await view.credentialSources.findCredentialWithdrawal(
            revision.namespaceId,
            revision.id,
            binding.source.id,
          );
          if (
            source?.namespaceId !== revision.namespaceId ||
            binding.source.namespaceId !== revision.namespaceId ||
            source.state !== "ready" ||
            source.type !== "static" ||
            source.ownerCapability !== "token_service" ||
            !revision.gatewayTokenServiceInstanceId ||
            source.tokenServiceInstanceId !== revision.gatewayTokenServiceInstanceId ||
            currentTokenServiceInstanceId() !== revision.gatewayTokenServiceInstanceId ||
            withdrawal !== undefined
          ) {
            return false;
          }
        }
        return true;
      });
      if (!available) {
        return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
      }
    }

    const model = await resolveRevisionHarnessAuth(revision, dependencies);
    if ("result" in model) {
      return model;
    }
    for (const snapshot of revision.credentialSources ?? []) {
      // The Harness source is listed too; it resolves above through the Harness binding.
      if (snapshot.sourceId === revisionHarnessSourceId(revision)) {
        continue;
      }
      if (snapshot.tokenServiceInstanceId !== undefined) {
        if (
          !revision.credentialDeployment ||
          currentTokenServiceInstanceId() !== snapshot.tokenServiceInstanceId
        ) {
          return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
        }
        const bindings = revision.credentialDeployment.bindings.filter(
          ({ sourceRef }) => sourceRef.id === snapshot.sourceId,
        );
        if (
          bindings.length === 0 ||
          bindings.some(
            ({ consumer }) =>
              consumer.kind !== "plugin" &&
              consumer.kind !== "repository" &&
              consumer.kind !== "credential_source",
          )
        ) {
          return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
        }
        const { source, withdrawal } = await resolveRevisionCredentialSource(
          state,
          revision,
          snapshot,
        );
        if (withdrawal?.state === "pending") {
          return { result: { outcome: "pending", code: "CREDENTIAL_WITHDRAWAL_PENDING" } };
        }
        if (withdrawal?.state === "revoked") {
          continue;
        }
        if (
          source === undefined ||
          source.ownerCapability !== "token_service" ||
          source.tokenServiceInstanceId !== snapshot.tokenServiceInstanceId
        ) {
          return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
        }
        continue;
      }
      return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
    }
    const workspaceSetup = await state.read((view) =>
      view.workspaceSetups.find(revision.namespaceId, revision.agentId),
    );
    if (workspaceSetup !== undefined && compute.supportsWorkspaceSetup !== true) {
      return refuseRevisionInputs("WORKSPACE_SETUP_UNSUPPORTED");
    }
    const imported = Object.values(revision.plugins?.importedReleases ?? {});
    let importedMaterial:
      Promise<Readonly<Record<string, InspectedPluginPackage>> | undefined> | undefined;
    return {
      context: {
        ...(imported.length > 0 && {
          loadImportedPluginReleases: () =>
            (importedMaterial ??= state.read(async (view) => {
              const releases: Record<string, InspectedPluginPackage> = {};
              for (const { id, digest } of imported) {
                const release = await view.pluginReleases.findPinned(revision.namespaceId, digest);
                if (!release || release.digest !== digest || publishedPluginId(release) !== id) {
                  return undefined;
                }
                releases[id] = release;
              }
              return releases;
            })),
        }),
        harnessAuth: model.harnessAuth,
        ...(workspaceSetup === undefined ? {} : { workspaceSetup }),
      },
    };
  }

  return resolveRevisionSecretContext;
}
