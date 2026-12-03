import type { ToolApprovalInput } from "./tool-audit-types.ts";

export type GuardianEvent = {
  sessionId?: string;
  runId?: string;
  ts?: number;
  data?: {
    phase?: string;
    method?: string;
    status?: unknown;
    actionType?: unknown;
    pluginId?: string;
    reviewId?: unknown;
    targetItemId?: string;
  };
};

type GuardianApi = {
  agent: {
    events: {
      registerAgentEventSubscription(subscription: {
        id: string;
        streams: string[];
        phases: string[];
        payload: "metadata";
        handle(event: GuardianEvent): void;
      }): void;
    };
  };
};

const guardianActionTypes = new Set<unknown>(["command", "applyPatch", "mcpToolCall"]);
const guardianDecisions = new Map<unknown, "allow-once" | "deny" | "expired" | "cancelled">([
  ["approved", "allow-once"],
  ["denied", "deny"],
  ["timedOut", "expired"],
  ["aborted", "cancelled"],
]);

export function registerCodexGuardianSubscription(
  api: GuardianApi,
  getToolAudit: () => { recordApproval(approval: ToolApprovalInput): void } | undefined,
) {
  api.agent.events.registerAgentEventSubscription({
    id: "oce-runtime-audit-guardian",
    streams: ["codex_app_server.guardian"],
    phases: ["started", "completed"],
    payload: "metadata",
    handle({ sessionId, runId, ts, data }) {
      if (!data) {
        return;
      }
      const { phase, method, status, actionType, reviewId, targetItemId } = data;
      // A stdin or execve review can target its parent command. A network
      // review has no target item. Only link reviews for the tool itself.
      if (
        (data.pluginId !== undefined && data.pluginId !== "codex") ||
        !guardianActionTypes.has(actionType)
      ) {
        return;
      }
      const started =
        phase === "started" &&
        method === "item/autoApprovalReview/started" &&
        status === "inProgress";
      const decision =
        phase === "completed" && method === "item/autoApprovalReview/completed"
          ? guardianDecisions.get(status)
          : undefined;
      if (!started && !decision) {
        return;
      }
      const occurredAt =
        ts !== undefined && Number.isFinite(ts) && ts > 0 && ts < 253402300800000
          ? new Date(ts).toISOString()
          : new Date().toISOString();
      // A command type identifies the action, not the rule that required review.
      return getToolAudit()?.recordApproval({
        sessionId,
        runId,
        toolCallId: targetItemId,
        approvalId: reviewId,
        decision,
        policy: "codex_guardian",
        reviewerType: "auto",
        reviewTrigger: "unavailable",
        occurredAt,
      });
    },
  });
}
