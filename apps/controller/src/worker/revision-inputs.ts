import {
  assertExecutionAdmission,
  assertExecutionReleaseAllowed,
  credentialSourceMatchesSnapshot,
  revisionCredentialSourceSnapshot,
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
  type WorkspaceSetup,
} from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  type PlatformReadView,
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
  assertExecutionAdmission(revision);
  if (
    revision.credentialDeployment !== undefined &&
    (credentialDeliveryRef === undefined ||
      !isDeepStrictEqual(revision.credentialDeployment.driver, credentialDeliveryRef))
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
    if (revision.credentialDeployment !== undefined) {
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
  readonly state: Pick<PostgresPlatformState, "read" | "transactWithQueue">;
  readonly compute: ComputeDriver;
  readonly credentialDeliveryRef:
    NonNullable<AgentRevision["credentialDeployment"]>["driver"] | undefined;
  readonly currentTokenServiceInstanceId: () => string | undefined;
}

/** Resolve the admitted model dependency using the caller's read view when supplied. */
export async function resolveRevisionHarnessAuth(
  revision: Readonly<AgentRevision>,
  {
    state,
    currentTokenServiceInstanceId,
  }: Pick<RevisionCredentialDependencies, "state" | "currentTokenServiceInstanceId">,
  view?: PlatformReadView,
): Promise<
  | { readonly harnessAuth: ResolvedHarnessAuth }
  | { readonly result: ReturnType<typeof refuseRevisionInputs>["result"] }
> {
  const auth = revision.harnessAuth;
  if (auth.method === "credential_source") {
    const startupModel = startupModelSourceAuth(revision.harness, auth);
    const snapshot = revisionCredentialSourceSnapshot(revision, auth.sourceId);
    if (
      !snapshot ||
      (startupModel
        ? snapshot.sourceType !== "static" || revision.credentialDeployment !== undefined
        : revision.credentialDeployment === undefined) ||
      currentTokenServiceInstanceId() !== snapshot.tokenServiceInstanceId
    ) {
      return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
    }
    const { source, withdrawal } = await resolveRevisionCredentialSource(
      state,
      revision,
      snapshot,
      view,
    );
    if (withdrawal !== undefined) {
      return refuseRevisionInputs("CREDENTIAL_WITHDRAWN");
    }
    if (
      source === undefined ||
      (auth.startup !== undefined &&
        startupCodexLogin(source, auth.startup.delivery) !== auth.startup.loginMode)
    ) {
      return refuseRevisionInputs("HARNESS_AUTH_SOURCE_UNAVAILABLE");
    }
  }
  return { harnessAuth: auth };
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
          revision.credentialDeployment === undefined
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
        source.tokenServiceInstanceId !== snapshot.tokenServiceInstanceId
      ) {
        return refuseRevisionInputs("CREDENTIAL_SOURCE_UNAVAILABLE");
      }
    }
    const workspaceSetup = await state.read((view) =>
      view.workspaceSetups.find(revision.namespaceId, revision.agentId),
    );
    if (workspaceSetup !== undefined && compute.supportsWorkspaceSetup !== true) {
      return refuseRevisionInputs("WORKSPACE_SETUP_UNSUPPORTED");
    }
    // An Agent without initial files never promised the setup roster or workspace contract, so
    // its recorded live writes ride a verification-only delivery: no files, the Agent's own
    // durable storage, and a refusal when a recorded file is missing because storage was
    // replaced. Setup-capable Drivers only; other Drivers cannot verify the record.
    // The delivery changes the launch command, so it may enter only through a deployment
    // boundary: the reconcile of a revision that is not yet the Agent's active revision. A
    // revision activated with the delivery is anchored on the record, so its maintenance
    // keeps that admitted shape; revisions admitted before any recorded write keep their
    // original no-setup shape, so a running provider workload never fails its
    // desired-workload comparison on a repair pass.
    let liveWriteSetup: WorkspaceSetup | undefined;
    if (
      workspaceSetup === undefined &&
      revision.harness.mode === "dedicated" &&
      compute.supportsWorkspaceSetup === true
    ) {
      const { activeRevision, liveWrites } = await state.read(async (view) => {
        const activeRevisionId = (
          await view.agents.findAgent(revision.namespaceId, revision.agentId)
        )?.activeRevisionId;
        return {
          activeRevision:
            activeRevisionId === undefined
              ? undefined
              : await view.revisions.findRevision(
                  revision.namespaceId,
                  revision.agentId,
                  activeRevisionId,
                ),
          liveWrites: await view.workspaceLiveWrites.find(revision.namespaceId, revision.agentId),
        };
      });
      if (
        (activeRevision === undefined ||
          activeRevision.revision < revision.revision ||
          liveWrites?.verifiedRevisionId === revision.id) &&
        liveWrites !== undefined &&
        liveWrites.names.length > 0
      ) {
        liveWriteSetup = {
          id: liveWrites.id,
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          completed: false,
          liveWrites: liveWrites.names,
        };
      }
    }
    const delivery = workspaceSetup ?? liveWriteSetup;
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
        ...(delivery === undefined ? {} : { workspaceSetup: delivery }),
      },
    };
  }

  return resolveRevisionSecretContext;
}
