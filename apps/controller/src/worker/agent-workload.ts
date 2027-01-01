import { setTimeout as delay } from "node:timers/promises";
import {
  postgresAgentWorkloads,
  type PostgresPlatformState,
  type PostgresQueryClient,
} from "@openclaw-enterprise/occ";
import type { AgentWorkloadSettings } from "../composition/agent-workload.ts";

export async function enrollAgentWorkloads(
  settings: AgentWorkloadSettings,
  db: PostgresQueryClient,
  state: PostgresPlatformState,
  installationId: string,
  signal: AbortSignal,
  emit: (event: Readonly<Record<string, unknown>>) => void,
) {
  const registry = postgresAgentWorkloads(db, installationId);
  let cursor = "";
  while (!signal.aborted) {
    try {
      const candidates = await registry.candidates(settings.profile.driverIds, cursor);
      cursor = candidates.at(-1)?.agentId ?? "";
      for (const candidate of candidates) {
        if (signal.aborted) {
          return;
        }
        try {
          const proof = await settings.verifyExecution(
            state,
            installationId,
            candidate,
            AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          );
          if (proof && (await registry.enroll(proof, candidate.version))) {
            emit({
              event: "agent_workload.enrolled",
              agentId: candidate.agentId,
              assignmentId: proof.id,
            });
          }
        } catch {
          if (!signal.aborted) {
            emit({ event: "agent_workload.enrollment_failed", agentId: candidate.agentId });
          }
        }
      }
      if (candidates.length > 0) {
        continue;
      }
    } catch {
      emit({ event: "agent_workload.enrollment_failed" });
    }
    await delay(5000, undefined, { signal }).catch(() => {});
  }
}
