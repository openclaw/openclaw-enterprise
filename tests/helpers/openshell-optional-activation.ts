import { asRecord } from "../../packages/utils/src/index.ts";
import {
  OpenShellDeploymentFailedError,
  waitForOpenShellRevisionActivation,
} from "./openshell-kubernetes-real.mjs";

type Activation = Parameters<typeof waitForOpenShellRevisionActivation>;
type Completion = Readonly<Record<string, unknown>>;

type Observation = { operation: string } | { atCleanup: string };

const multiple: Observation = {
  atCleanup:
    " At cleanup, the test had seen multiple matching Worker completions at the attempt limit.",
};

// Only a recognized operation and status may appear in the QA stage.
// At cleanup we can also explain why the single completion was insufficient.
function describeCompletion(event: Completion): Observation {
  const prefix = " At cleanup, one Worker completion matched the attempt limit, but ";
  const { method, grpcStatus } = event;
  if (
    event.result !== "retry" ||
    (event.outcome !== "retry" && event.outcome !== "permanent") ||
    event.code !== "DEPENDENCY_UNAVAILABLE"
  ) {
    return { atCleanup: prefix + "its result, outcome or code did not match a dependency retry." };
  }
  if (
    typeof method !== "string" ||
    !method.trim() ||
    typeof grpcStatus !== "number" ||
    !Number.isInteger(grpcStatus) ||
    grpcStatus < 1 ||
    grpcStatus > 16
  ) {
    return { atCleanup: prefix + "its Gateway method or gRPC status was missing or invalid." };
  }
  if (method !== "CreateSandbox" && method !== "AttachSandboxProvider") {
    return { atCleanup: prefix + "the test does not report that Gateway method." };
  }
  return { operation: `${method} (gRPC ${grpcStatus})` };
}

// Only this fresh deployment's Worker calls emit. It reports the last ordinary
// dependency retry after committing terminal failure. Deferral can reuse an
// attempt number, so two completions at the limit invalidate the observation.
export function observeOptionalActivation(target: {
  namespaceId: string;
  agentId: string;
  revisionId: string;
  maxAttempts: number;
}) {
  const { namespaceId, agentId, revisionId, maxAttempts } = target;
  const path = `/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}`;
  let observation: Observation | undefined;
  return {
    emit(event: Completion) {
      if (
        event.event !== "worker.completed" ||
        event.workId !== `agent_revision:${revisionId}:reconcile` ||
        event.operation !== "agent_revision.reconcile" ||
        event.namespaceId !== namespaceId ||
        event.agentId !== agentId ||
        event.revisionId !== revisionId ||
        event.attempt !== maxAttempts
      ) {
        return;
      }
      observation = observation ? multiple : describeCompletion(event);
    },

    async wait(
      waitFor: Activation[0],
      options: Activation[1],
      afterCleanup?: (report: () => void) => void,
    ) {
      let atRead: Observation | undefined;
      let matchingFailure = false;
      try {
        return await waitForOpenShellRevisionActivation(waitFor, {
          ...options,
          async request(method, url) {
            const response = await options.request(method, url);
            const data = asRecord(response.data);
            matchingFailure =
              url === path &&
              response.status === 200 &&
              data?.namespaceId === namespaceId &&
              data.agentId === agentId &&
              data.deploymentId === revisionId &&
              data.status === "failed" &&
              asRecord(data.error)?.code === "DEPENDENCY_UNAVAILABLE";
            atRead = observation;
            return response;
          },
        });
      } catch (error) {
        if (
          matchingFailure &&
          error instanceof OpenShellDeploymentFailedError &&
          error.code === "DEPENDENCY_UNAVAILABLE"
        ) {
          const report = () => {
            if (
              error.code !== "DEPENDENCY_UNAVAILABLE" ||
              !Object.getOwnPropertyDescriptor(error, "message")?.writable
            ) {
              return;
            }
            if (observation && "operation" in observation) {
              error.message += ` Worker observed ${observation.operation}.`;
            } else if (afterCleanup) {
              error.message +=
                observation?.atCleanup ??
                " At cleanup, the test had seen no matching Worker completion at the attempt limit.";
            }
          };
          if (afterCleanup) {
            // Node reports the standalone failure after its cleanup hooks.
            afterCleanup(report);
          } else if (atRead === observation) {
            // The QA stage saves its reason before the parent stops the Worker.
            // Use only evidence already present at the failed read.
            report();
          }
        }
        throw error;
      }
    },
  };
}
