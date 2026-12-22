import { DEFAULT_AGENT_SYSTEM_PROMPT, validateAgentSystemPrompt } from "./agent-system-prompt.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ScopeViolationError } from "./errors.ts";
import type { InstallationAgentSystemPrompt } from "./ports/installations.ts";

export function createAgentSystemPromptOperations({
  installationId,
  authority,
  transactions,
  timestamp,
}: {
  readonly installationId: string;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly timestamp: () => string;
}) {
  const target = { kind: "installation", id: installationId } as const;

  function view(prompt: Readonly<InstallationAgentSystemPrompt> | undefined) {
    if (prompt !== undefined && prompt.installationId !== installationId) {
      throw new ScopeViolationError("The Agent system prompt belongs to another Installation.");
    }
    return { template: prompt?.template ?? DEFAULT_AGENT_SYSTEM_PROMPT };
  }

  async function get(principalId: string) {
    await authority.authorize(principalId, "administer", target);
    return transactions.read(async (state) =>
      view(await state.installations.getAgentSystemPrompt()),
    );
  }

  async function update(principalId: string, template: string | null, requestId?: string) {
    return transactions.transact(
      async (state) => {
        await authority.holdAuthority(state);
        const authorization = await authority.authorize(principalId, "administer", target);
        if (template !== null) {
          validateAgentSystemPrompt(template);
        }
        const saved = await state.installations.saveAgentSystemPrompt({
          installationId,
          template,
          updatedAt: timestamp(),
          updatedBy: principalId,
        });
        await state.audit.append({
          id: `aud_${crypto.randomUUID()}`,
          installationId,
          occurredAt: saved.updatedAt,
          kind: "mutation",
          source: "occ",
          actorId: principalId,
          ...(requestId === undefined ? {} : { requestId }),
          action: "openclaw.installation.agent_system_prompt.update",
          resource: target,
          iamDriverId: authorization.decision.driverId,
          authorization: authorization.request,
          outcome: "success",
        });
        return view(saved);
      },
      { readCommitted: true },
    );
  }

  return { get, update };
}
