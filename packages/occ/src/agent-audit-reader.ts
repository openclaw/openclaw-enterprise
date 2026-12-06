import { isDeepStrictEqual } from "node:util";
import type { AgentRevision, AuditEvent } from "@openclaw-enterprise/contracts";

import type {
  AuthorityFence,
  AuthorizationSnapshot,
  ControllerAuthority,
} from "./controller-authority.ts";
import {
  AgentAuditDisclosureUnavailableError,
  AgentAuditRevisionUnavailableError,
  DependencyUnavailableError,
  NotImplementedError,
  ScopeViolationError,
} from "./errors.ts";
import type {
  AgentAuditMaterialization,
  AgentAuditRead,
  AgentAuditSelection,
  AgentAuditState,
  WithAuditSession,
} from "./ports/agent-audit.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

interface AgentAuditReaderDependencies {
  readonly installationId: string;
  readonly platformState: PlatformStateStore;
  readonly auditState: AgentAuditState<PlatformUnitOfWork> | undefined;
  readonly authority: Pick<ControllerAuthority, "authorizationAuthority" | "authorize">;
  readonly hasAuthorizationOverride: boolean;
}

export function createAgentAuditReader({
  installationId,
  platformState,
  auditState,
  authority,
  hasAuthorizationOverride,
}: AgentAuditReaderDependencies) {
  async function withAgentAuditAuthority<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
    withSession: WithAuditSession,
    access: "metadata" | "message",
    read: (
      state: AgentAuditState<PlatformUnitOfWork>,
      unit: PlatformUnitOfWork,
      materialized?: AgentAuditMaterialization,
    ) => Promise<AgentAuditRead<T>>,
    disclose?: (result: T, decision: AuthorizationSnapshot) => AuditEvent,
    previous?: {
      readonly identity: string;
      readonly value: T;
      readonly materialized: AgentAuditMaterialization | undefined;
    },
  ) {
    const state = auditState;
    const target = { kind: "agent", id: agentId, namespaceId } as const;
    const phase = (materialized?: AgentAuditMaterialization) =>
      withSession(async () => {
        const driver = authority.authorizationAuthority(principalId);
        const authorize = driver.authorize;
        if (
          state === undefined ||
          hasAuthorizationOverride ||
          !state.supportsAuthorization(platformState, driver, authorize)
        ) {
          throw new NotImplementedError(
            "The selected State and IAM Driver do not support Agent audit.",
          );
        }
        const check = async () => {
          const metadata = await authority.authorize(
            principalId,
            "read_audit",
            target,
            driver,
            authorize,
          );
          if (access === "message") {
            return authority.authorize(
              principalId,
              "read_audit_content",
              target,
              driver,
              authorize,
            );
          }
          return metadata;
        };
        return state.transact(installationId, async (unit) => {
          await holdSession(unit);
          // Check before locking resources and again with the policy barrier held.
          await check();
          if (!(await state.holdResource(unit, installationId, namespaceId, agentId))) {
            throw new ScopeViolationError(
              "The active Agent does not belong to the exact ready Namespace.",
            );
          }
          const decision = await check();
          const selected = await read(state, unit, materialized);
          if (
            previous !== undefined &&
            (selected.kind !== "ready" ||
              selected.identity !== previous.identity ||
              !isDeepStrictEqual(selected.value, previous.value))
          ) {
            throw new DependencyUnavailableError();
          }
          if (selected.kind === "ready" && disclose !== undefined) {
            const disclosure = disclose(selected.value, decision);
            try {
              await unit.audit.append(disclosure);
            } catch {
              throw new AgentAuditDisclosureUnavailableError();
            }
          }
          await holdSession(unit);
          return selected;
        });
      });
    let materialized = previous?.materialized;
    let selected = await phase(materialized);
    if (selected.kind === "load") {
      // The transaction committed and the session queue is free. Re-enter both
      // after I/O, reauthorize and repeat the complete selection before disclosure.
      materialized = await selected.load();
      selected = await phase(materialized);
      if (selected.kind !== "ready") {
        throw new DependencyUnavailableError();
      }
    }
    return { identity: selected.identity, value: selected.value, materialized };
  }

  async function listAgentAuditEvents(
    principalId: string,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
    holdSession: AuthorityFence,
    withSession: WithAuditSession,
    disclosure: (count: number, decision: AuthorizationSnapshot) => AuditEvent,
  ) {
    const page = await withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      withSession,
      "metadata",
      (state, unit, materialized) =>
        state.list(unit, namespaceId, agentId, selection, materialized),
      (entries, decision) => disclosure(Math.min(entries.length, selection.limit), decision),
    );
    return {
      events: page.value.slice(0, selection.limit),
      hasNextPage: page.value.length > selection.limit,
    };
  }

  async function selectAgentAuditMessage(
    principalId: string,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    holdSession: AuthorityFence,
    withSession: WithAuditSession,
  ) {
    let selectedRevision: AgentRevision | undefined;
    const select = async (
      state: AgentAuditState<PlatformUnitOfWork>,
      unit: PlatformUnitOfWork,
      materialized?: AgentAuditMaterialization,
    ) => {
      const selected = await state.findMessageLink(
        unit,
        namespaceId,
        agentId,
        auditEventId,
        materialized,
      );
      if (selected.kind === "ready" && selected.value === undefined) {
        throw new ScopeViolationError("The Agent has no current message link for this event.");
      }
      const revisionId =
        selected.kind === "load" ? selected.revisionId : selected.value!.details.agentRevisionId;
      const agent = await unit.agents.findAgent(namespaceId, agentId);
      if (agent?.desiredRuntimeState !== "running" || agent.activeRevisionId !== revisionId) {
        throw new AgentAuditRevisionUnavailableError();
      }
      const revision = await unit.revisions.findRevision(namespaceId, agentId, revisionId);
      if (
        revision === undefined ||
        (selectedRevision !== undefined && !isDeepStrictEqual(revision, selectedRevision))
      ) {
        throw new AgentAuditRevisionUnavailableError();
      }
      if (selected.kind === "load") {
        selectedRevision = revision;
        return selected;
      }
      return {
        kind: "ready" as const,
        identity: selected.identity,
        value: { event: selected.value!, revision },
      };
    };
    const args = [
      principalId,
      namespaceId,
      agentId,
      holdSession,
      withSession,
      "message",
      select,
    ] as const;
    const previous = await withAgentAuditAuthority(...args);
    return {
      ...previous.value,
      release: async (disclose: (decision: AuthorizationSnapshot) => AuditEvent) => {
        const current = await withAgentAuditAuthority(
          ...args,
          (_, decision) => disclose(decision),
          previous,
        );
        return current.value.event;
      },
    };
  }

  return { listAgentAuditEvents, selectAgentAuditMessage };
}
