import type {
  AgentRevision,
  GitHubAppInstallationCredentialSource,
} from "@openclaw-enterprise/contracts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

/** A queued reconcile can still activate after a quick reapproval. Give it the same
 * permanent removal record as a serving revision, under the original deployment actor. */
export async function withdrawGitHubRepositoryAccess(
  state: PlatformUnitOfWork,
  clientId: string,
  installationId: string,
  affected: (
    source: Readonly<GitHubAppInstallationCredentialSource>,
    revision: Readonly<AgentRevision>,
  ) => boolean,
  at: string,
  requestAuditId?: string,
) {
  for (const namespace of await state.namespaces.listNamespaces()) {
    if (namespace.status !== "ready") {
      continue;
    }
    const sources = new Map(
      (await state.credentialSources.listCredentialSources(namespace.id))
        .filter(
          (source): source is Readonly<GitHubAppInstallationCredentialSource> =>
            source.ownerCapability === "credential_service" &&
            source.type === "github-app-installation" &&
            source.credentialClientId === clientId &&
            source.scope.installationId === installationId,
        )
        .map((source) => [source.id, source]),
    );
    if (!sources.size) {
      continue;
    }
    for (const agent of await state.agents.listAgents(namespace.id)) {
      if (agent.status !== "active") {
        continue;
      }
      await withdrawAgentRepositoryAccess(
        state,
        namespace.id,
        agent.id,
        (revision, sourceId) => {
          const source = sources.get(sourceId);
          return !!source && affected(source, revision);
        },
        at,
        requestAuditId,
      );
    }
  }
}

export async function withdrawAgentRepositoryAccess(
  state: PlatformUnitOfWork,
  namespaceId: string,
  agentId: string,
  affected: (revision: Readonly<AgentRevision>, sourceId: string) => boolean | Promise<boolean>,
  at: string,
  requestAuditId?: string,
) {
  // Admission shares the caller's Agent or policy lock. An existing candidate
  // can still activate. Read pending work first and the active pointer second
  // to cover that handoff without decoding historical revision snapshots.
  const revisions = await state.revisions.listRevisionMetadata(namespaceId, agentId);
  const key = (id: string) => `agent_revision:${id}:reconcile`;
  const work = await state.operations.findWorkByKeys(revisions.map(({ id }) => key(id)));
  const active = (await state.agents.findAgent(namespaceId, agentId))?.activeRevisionId;
  for (const { id: revisionId } of revisions) {
    const pending = work.get(key(revisionId))?.state;
    if (revisionId !== active && pending !== "queued" && pending !== "claimed") {
      continue;
    }
    const revision = await state.revisions.findRevision(namespaceId, agentId, revisionId);
    const binding = revision?.credentialDeployment?.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    if (!revision || !binding || !(await affected(revision, binding.sourceRef.id))) {
      continue;
    }
    const agent = await state.agents.lockAgent(namespaceId, agentId);
    if (agent?.status !== "active") {
      return;
    }
    if (agent.activeRevisionId !== revisionId) {
      const current = await state.operations.findWork(key(revisionId));
      if (current?.state !== "queued" && current?.state !== "claimed") {
        continue;
      }
    }
    await state.repositorySessions.withdrawFinite(
      { namespaceId, agentId, revisionId },
      at,
      requestAuditId,
    );
  }
}
