import { isDeepStrictEqual } from "node:util";
import { ResourceStateConflictError } from "./errors.ts";
import type { AgentRevision, AuditEvent } from "@openclaw-enterprise/contracts";
import type { AuthorizationSnapshot, ControllerAuthority } from "./controller-authority.ts";

export interface DeployAgentInput {
  readonly development?: boolean | undefined;
  readonly harnessOverrides?: Readonly<Record<string, unknown>> | undefined;
  readonly namespaceId: string;
  readonly agentId: string;
}

export type NormalizedDeploymentInput = DeployAgentInput & {
  readonly development: boolean;
  readonly harnessOverrides: Readonly<Record<string, unknown>>;
};

/** An exact first-admission intent. The key is nonsecret and scoped to the caller and Agent. */
export interface FirstDeploymentIntent {
  readonly key: string;
  readonly expectedConfigurationId: string;
  readonly expectedPlatformDrivers?: readonly string[];
  readonly expectedGeneration: number;
}

export function requireExpectedPlatformDrivers(
  intent: FirstDeploymentIntent,
  current?: readonly string[],
) {
  if (!isDeepStrictEqual(intent.expectedPlatformDrivers ?? [], current ?? [])) {
    throw new ResourceStateConflictError(
      "The Platform Driver selection changed. Recover the original first-deployment receipt after an uncertain result, then review the current selection.",
    );
  }
}

export interface AuthorizedAgentDeployment {
  readonly revision: Readonly<AgentRevision>;
  readonly authorization: Readonly<AuthorizationSnapshot>;
}

export type DeploymentAudit = (
  result: Readonly<AuthorizedAgentDeployment>,
) => AuditEvent | readonly AuditEvent[];

export async function authorizeFirstDeploymentReceipt(
  authority: Pick<ControllerAuthority, "authorize">,
  principalId: string,
  input: DeployAgentInput,
  intent: FirstDeploymentIntent,
): Promise<AuthorizationSnapshot> {
  const authorization = await authority.authorize(principalId, "deploy", {
    kind: "agent",
    id: input.agentId,
    namespaceId: input.namespaceId,
  });
  await authority.authorize(principalId, "read", {
    kind: "configuration",
    id: intent.expectedConfigurationId,
    namespaceId: input.namespaceId,
  });
  return authorization;
}
