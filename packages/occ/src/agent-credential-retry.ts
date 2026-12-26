import {
  credentialSourceMatchesSnapshot,
  revisionCredentialSourceSnapshot,
  type AgentRevision,
  type AuditEvent,
  type CredentialSourceReference,
  type CredentialUpdateRecipient,
  type PushAgentCredentialsBody,
  type PushAgentCredentialsResponse,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";

import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  AgentDeletingError,
  DependencyUnavailableError,
  NamespaceNotReadyError,
  NoActiveAgentRevisionError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { InstalledDriver } from "./installed-driver.ts";
import { lockNamespace, namespaceIdentity } from "./resource-scope.ts";

export type AgentCredentialPushResult = PushAgentCredentialsResponse["data"]["results"][number];

export interface PushAgentCredentialsInput {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly sources: PushAgentCredentialsBody["sources"];
}

export interface AgentCredentialPushAudit {
  readonly started: () => AuditEvent;
  readonly empty: () => AuditEvent;
  readonly result: (result: AgentCredentialPushResult) => AuditEvent;
}

interface RetryDependencies {
  readonly transactions: Pick<ControllerTransactions, "transact" | "requireIndependentMutation">;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizeAgentPrincipal" | "holdAuthority"
  >;
  readonly proxyOwner: () => InstalledDriver;
  readonly tokenService: (instanceId: string) => TokenServiceDriver;
  readonly timeoutMs: number;
}

interface SelectedSource {
  readonly sourceRef: CredentialSourceReference;
  readonly tokenServiceInstanceId: string;
}

export function createAgentCredentialRetry(dependencies: RetryDependencies) {
  function deployedProxyRequiresRetirementForStaticUpdate(
    deployment: AgentRevision["credentialDeployment"],
  ): boolean {
    if (deployment === undefined) {
      return false;
    }
    try {
      const owner = dependencies.proxyOwner();
      const proxy = owner.require("credential_proxy");
      return (
        proxy.id === deployment.proxyDriverId &&
        owner.ref.id === deployment.driver.id &&
        owner.ref.implementation === deployment.driver.implementation &&
        proxy.requiresRuntimeRetirementForStaticUpdate === true
      );
    } catch {
      return false;
    }
  }

  async function pushAgentCredentials(
    principalId: string,
    input: PushAgentCredentialsInput,
    audit: AgentCredentialPushAudit,
  ): Promise<readonly AgentCredentialPushResult[]> {
    dependencies.transactions.requireIndependentMutation("Agent credential delivery retry");
    namespaceIdentity(input.namespaceId);
    if (!isNonEmptyString(input.agentId)) {
      throw new ScopeViolationError("The exact Agent identity is missing.");
    }

    const { sources, deployment, recipient } = await dependencies.transactions.transact(
      async (state) => {
        await dependencies.authority.holdAuthority(state);
        await dependencies.authority.authorize(principalId, "operate", {
          kind: "agent",
          id: input.agentId,
          namespaceId: input.namespaceId,
        });
        const namespace = await lockNamespace(state, input.namespaceId);
        if (namespace.status !== "ready") {
          throw new NamespaceNotReadyError();
        }
        const agent = await state.agents.lockAgent(namespace.id, input.agentId);
        if (agent === undefined) {
          throw new ScopeViolationError("The Agent does not belong to the exact Namespace.");
        }
        if (agent.status !== "active") {
          throw new AgentDeletingError();
        }
        if (!isNonEmptyString(agent.activeRevisionId)) {
          throw new NoActiveAgentRevisionError(agent.desiredRuntimeState !== "running");
        }
        if (agent.desiredRuntimeState !== "running") {
          throw new ResourceStateConflictError("The Agent is stopping or stopped.");
        }
        const revision = await state.revisions.findRevision(
          namespace.id,
          agent.id,
          agent.activeRevisionId,
        );
        if (
          revision === undefined ||
          revision.namespaceId !== namespace.id ||
          revision.agentId !== agent.id ||
          revision.id !== agent.activeRevisionId
        ) {
          throw new DependencyUnavailableError("The active Agent revision is unavailable.");
        }
        const deployment = revision.credentialDeployment;
        const recipient: CredentialUpdateRecipient = {
          agentId: agent.id,
          revisionId: revision.id,
        };
        const withdrawn = new Set(
          (await state.credentialSources.listCredentialWithdrawals(namespace.id, revision.id)).map(
            ({ credentialSourceId }) => credentialSourceId,
          ),
        );
        const eligible = new Map<string, CredentialSourceReference>();
        for (const { sourceRef, consumer } of deployment?.bindings ?? []) {
          const usesRepositoryLoan =
            consumer.kind === "repository" &&
            revisionCredentialSourceSnapshot(revision, sourceRef.id)?.sourceType === "static";
          if (
            !usesRepositoryLoan &&
            sourceRef.namespaceId === namespace.id &&
            !withdrawn.has(sourceRef.id)
          ) {
            eligible.set(sourceRef.id, sourceRef);
          }
        }
        const ids = input.sources === "all" ? [...eligible.keys()] : input.sources;
        const skipStatic =
          input.sources === "all" && deployedProxyRequiresRetirementForStaticUpdate(deployment);
        const selected: SelectedSource[] = [];
        for (const id of ids) {
          const sourceRef = eligible.get(id);
          if (sourceRef === undefined) {
            throw new ResourceStateConflictError(
              "The selected source has no effective Credential Proxy binding in the deployed Agent revision.",
            );
          }
          const snapshot = revisionCredentialSourceSnapshot(revision, id);
          if (skipStatic && snapshot?.sourceType === "static") {
            continue;
          }
          await dependencies.authority.authorize(principalId, "update", sourceRef);
          await dependencies.authority.authorizeAgentPrincipal(
            principalId,
            agent,
            "operate",
            sourceRef,
          );
          const source = await state.credentialSources.lockCredentialSource(namespace.id, id);
          if (
            source === undefined ||
            source.state !== "ready" ||
            !credentialSourceMatchesSnapshot(source, snapshot)
          ) {
            throw new ResourceStateConflictError(
              "The deployed credential source is unavailable or has changed owner.",
            );
          }
          if (skipStatic && source.type === "static") {
            continue;
          }
          selected.push({ sourceRef, tokenServiceInstanceId: source.tokenServiceInstanceId });
        }
        // External delivery cannot roll back with PostgreSQL. Record the authorized attempt before it starts.
        await state.audit.append(selected.length === 0 ? audit.empty() : audit.started());
        return { sources: selected, deployment, recipient };
      },
    );

    const results: AgentCredentialPushResult[] = [];
    for (const source of sources) {
      let outcome: AgentCredentialPushResult["outcome"] = "succeeded";
      let resolutionFailed = false;
      try {
        const owner = dependencies.proxyOwner();
        const proxy = owner.require("credential_proxy");
        if (
          proxy.id !== deployment?.proxyDriverId ||
          owner.ref.id !== deployment?.driver.id ||
          owner.ref.implementation !== deployment.driver.implementation ||
          proxy.notifyCredentialUpdated === undefined
        ) {
          throw new DependencyUnavailableError(
            "The deployed Credential Proxy cannot retry delivery.",
          );
        }
        const signal = AbortSignal.timeout(dependencies.timeoutMs);
        await proxy.notifyCredentialUpdated(
          {
            sourceRef: { ...source.sourceRef },
            recipient: { agentId: recipient.agentId, revisionId: recipient.revisionId },
          },
          async () => {
            try {
              return await dependencies
                .tokenService(source.tokenServiceInstanceId)
                .resolveCredential(
                  {
                    sourceRef: { ...source.sourceRef },
                    tokenServiceInstanceId: source.tokenServiceInstanceId,
                  },
                  signal,
                );
            } catch (error) {
              resolutionFailed = true;
              throw error;
            }
          },
          signal,
        );
        if (resolutionFailed) {
          outcome = "resolution_failed";
        }
      } catch {
        outcome = resolutionFailed ? "resolution_failed" : "delivery_failed";
      }
      const result: AgentCredentialPushResult = { sourceId: source.sourceRef.id, outcome };
      await dependencies.transactions.transact((state) => state.audit.append(audit.result(result)));
      results.push(result);
    }
    return results;
  }

  return { pushAgentCredentials };
}
