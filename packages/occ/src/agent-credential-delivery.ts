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
  readonly development?: boolean;
  readonly dedicatedModelDelivery?: (
    sandbox: SandboxDriver | undefined,
  ) => DedicatedModelDelivery | undefined;
}

interface Delivery {
  readonly mode: HarnessExecutionMode;
  readonly sandbox: SandboxDriver | undefined;
  readonly harnessAuth: Pick<HarnessAuthBinding | HarnessAuthSnapshot, "method"> | null | undefined;
  readonly gatewayBindings: object | undefined;
  readonly repositorySession: boolean;
}

function usesRepositorySession(access: RepositoryAccess | undefined): boolean {
  return !!access?.repositories.length && access.githubAppClientId === undefined;
}

// Count each usable copy. Native Git, managed Plugin and Template bindings expose only
// placeholders. Envoy holds its own upstream account outside the Agent workload.
export function developmentCredentialRefusal(
  policy: CredentialDeliveryPolicy,
  delivery: Delivery,
): string | undefined {
  if (policy.development === true) {
    return undefined;
  }
  if (delivery.mode === "embedded" && Object.keys(delivery.gatewayBindings ?? {}).length > 0) {
    return "Embedded Agent tools can read Gateway credentials.";
  }
  if (delivery.repositorySession) {
    return "Agent tools can copy the repository broker session token.";
  }
  if (delivery.harnessAuth && delivery.harnessAuth.method !== "runtime") {
    const placement =
      delivery.mode === "embedded" ? "direct" : policy.dedicatedModelDelivery?.(delivery.sandbox);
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
  gatewayBindings: Delivery["gatewayBindings"],
): void {
  const refusal = developmentCredentialRefusal(policy, {
    mode: workload.executionMode,
    sandbox,
    harnessAuth: workload.harnessAuth,
    gatewayBindings,
    repositorySession: usesRepositorySession(workload.repositoryAccess),
  });
  if (refusal) {
    throw new ResourceStateConflictError(
      `${refusal} Choose an isolated credential delivery path or ask the Installation operator to set occ.development to true for testing.`,
    );
  }
}
