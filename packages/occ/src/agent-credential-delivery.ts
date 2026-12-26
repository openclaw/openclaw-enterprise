import type {
  HarnessAuthBinding,
  HarnessAuthSnapshot,
  HarnessExecutionMode,
  RepositoryAccess,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError } from "./errors.ts";

export type DedicatedModelDelivery = "direct" | "interceptor" | "proxy";

export interface CredentialDeliveryPolicy {
  readonly dedicatedModelDelivery?: (
    sandbox: SandboxDriver | undefined,
  ) => DedicatedModelDelivery | undefined;
}

interface Delivery {
  readonly mode: HarnessExecutionMode;
  readonly sandbox: SandboxDriver | undefined;
  readonly harnessAuth: Pick<HarnessAuthBinding | HarnessAuthSnapshot, "method"> | null | undefined;
  readonly development: boolean;
  readonly repositorySession: boolean;
}

function usesRepositorySession(access: RepositoryAccess | undefined): boolean {
  return !!access?.repositories.length && access.githubAppClientId === undefined;
}

// Embedded tools share the Gateway, including its startup credentials. A separate
// Gateway, Envoy or trusted interceptor can keep its copy outside Agent execution.
export function developmentCredentialRefusal(
  policy: CredentialDeliveryPolicy,
  delivery: Delivery,
): string | undefined {
  if (delivery.development === true) {
    return undefined;
  }
  if (delivery.mode === "embedded") {
    return "Embedded Agents share the Gateway and its startup credentials.";
  }
  if (delivery.repositorySession) {
    return "Agent tools can copy the repository broker session token.";
  }
  if (!delivery.sandbox?.provisionHarness) {
    return "The Agent runs without an execution Sandbox.";
  }
  if (delivery.harnessAuth && delivery.harnessAuth.method !== "runtime") {
    const placement = policy.dedicatedModelDelivery?.(delivery.sandbox);
    if (placement !== "proxy" && placement !== "interceptor") {
      return "The selected Harness can read the model credential.";
    }
  }
  return undefined;
}

export function requireCredentialDelivery(
  policy: CredentialDeliveryPolicy,
  sandbox: SandboxDriver | undefined,
  workload: {
    readonly executionMode: HarnessExecutionMode;
    readonly harnessAuth: Delivery["harnessAuth"];
    readonly repositoryAccess?: RepositoryAccess | undefined;
  },
  development: boolean,
  registrySourceSelected = false,
): void {
  const refusal = developmentCredentialRefusal(policy, {
    mode: workload.executionMode,
    sandbox,
    harnessAuth: workload.harnessAuth,
    development,
    repositorySession: !registrySourceSelected && usesRepositorySession(workload.repositoryAccess),
  });
  if (refusal) {
    throw new ResourceStateConflictError(
      `${refusal} For testing, select Development mode or send development: true for this deployment.`,
    );
  }
}
