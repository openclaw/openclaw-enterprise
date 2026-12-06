import { asRecord } from "../../packages/utils/src/index.ts";
import {
  OpenShellDeploymentFailedError,
  waitForOpenShellRevisionActivation,
} from "./openshell-kubernetes-real.mjs";

type Activation = Parameters<typeof waitForOpenShellRevisionActivation>;
type Completion = Readonly<Record<string, unknown>>;

// Report the operation, even when the Gateway supplied no recognized reason.
// Never project request values, arbitrary error names or provider text.
function sandboxFailure(event: Completion) {
  const { method, grpcStatus } = event;
  if (
    event.result !== "retry" ||
    (event.outcome !== "retry" && event.outcome !== "permanent") ||
    event.code !== "DEPENDENCY_UNAVAILABLE" ||
    (method !== "CreateSandbox" && method !== "AttachSandboxProvider") ||
    typeof grpcStatus !== "number" ||
    !Number.isInteger(grpcStatus) ||
    grpcStatus < 1 ||
    grpcStatus > 16
  ) {
    return undefined;
  }
  return `${method} (gRPC ${grpcStatus})`;
}

function missingRequestDetail(completions: number) {
  if (completions === 0) {
    return " At cleanup, the test had seen no matching Worker completion at the attempt limit.";
  }
  if (completions === 1) {
    return " At cleanup, one Worker completion matched the attempt limit, but it lacked a reportable Gateway method and status.";
  }
  return " At cleanup, the test had seen multiple matching Worker completions at the attempt limit.";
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
  let completions = 0;
  let observation: string | undefined;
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
      completions++;
      observation = completions === 1 ? sandboxFailure(event) : undefined;
    },

    async wait(
      waitFor: Activation[0],
      options: Activation[1],
      afterCleanup?: (report: () => void) => void,
    ) {
      let atRead: string | undefined;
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
            if (observation) {
              error.message += ` Worker observed ${observation}.`;
            } else if (afterCleanup) {
              error.message += missingRequestDetail(completions);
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
