import { DEFAULT_AGENT_SYSTEM_PROMPT, validateAgentSystemPrompt } from "./agent-system-prompt.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import type { InstallationAgentSystemPrompt } from "./ports/installations.ts";

const VERSION_CONFLICT = "The Installation Agent system prompt changed. Reload before saving.";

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
    return {
      version: prompt?.version ?? 0,
      template: prompt?.template ?? null,
      defaultTemplate: DEFAULT_AGENT_SYSTEM_PROMPT,
      variables: ["repository_access"] as const,
    };
  }

  async function get(principalId: string) {
    await authority.authorize(principalId, "administer", target);
    return transactions.read(async (state) =>
      view(await state.installations.getAgentSystemPrompt()),
    );
  }

  async function update(
    principalId: string,
    expectedVersion: number,
    template: string | null,
    requestId?: string,
  ) {
    return transactions.transact(
      async (state) => {
        await authority.holdAuthority(state);
        const authorization = await authority.authorize(principalId, "administer", target);
        if (template !== null) {
          validateAgentSystemPrompt(template);
        }
        const previous = view(await state.installations.getAgentSystemPrompt());
        if (previous.version !== expectedVersion) {
          throw new ResourceStateConflictError(VERSION_CONFLICT);
        }
        if (previous.template === template) {
          return previous;
        }
        const saved = await state.installations.saveAgentSystemPrompt(
          {
            installationId,
            version: expectedVersion + 1,
            template,
            updatedAt: timestamp(),
            updatedBy: principalId,
          },
          expectedVersion,
        );
        if (saved === undefined) {
          throw new ResourceStateConflictError(VERSION_CONFLICT);
        }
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
          details: { previousVersion: previous.version, version: saved.version },
        });
        return view(saved);
      },
      { readCommitted: true },
    );
  }

  return { get, update };
}
