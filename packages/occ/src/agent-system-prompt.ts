import { parse, type AST } from "@handlebars/parser";
import {
  repositoryNetworkGrantPattern,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError, ResourceStateConflictError } from "./errors.ts";
import type { InstallationAgentSystemPrompt } from "./ports/installations.ts";
import type { StagedRepositoryCredentialAdmission } from "./repository-policy.ts";

export const MAX_PROMPT_TEMPLATE_BYTES = 8 * 1024;
export const MAX_PROMPT_ADDITION_BYTES = 16 * 1024;
export const DEFAULT_AGENT_SYSTEM_PROMPT = `{{#if repository_access}}
You have access to these repositories.
{{repository_access}}
{{/if}}`;

type RepositoryAccess = NonNullable<
  ReturnType<StagedRepositoryCredentialAdmission>
>["repositoryAccess"];

function invalidTemplate(): never {
  throw new ConfigurationHarnessError(
    "Use plain text, {{repository_access}} and {{#if repository_access}} with optional {{else}} and {{/if}}. Limit the template to 8 KiB of UTF-8 text.",
  );
}

function isPath(path: AST.Node | undefined, name: string): boolean {
  return path?.type === "PathExpression" && (path as AST.PathExpression).original === name;
}

// Interpret only the admitted nodes. No helper lookup, object traversal or generated code.
// Visit inactive branches as well, so a PUT cannot hide an invalid expression.
function render(template: string, repositories: string): string {
  if (
    typeof template !== "string" ||
    template.includes("\0") ||
    (template && !template.trim()) ||
    Buffer.byteLength(template) > MAX_PROMPT_TEMPLATE_BYTES ||
    /[\uD800-\uDFFF]/u.test(template)
  ) {
    invalidTemplate();
  }
  let program: AST.Program;
  try {
    program = parse(template);
  } catch {
    // Parser diagnostics can quote administrator text.
    invalidTemplate();
  }
  const output: string[] = [];
  function visit(branch: AST.Program, active: boolean) {
    if (branch.blockParams?.length || ("chained" in branch && branch.chained)) {
      invalidTemplate();
    }
    for (const node of branch.body) {
      if (node.type === "ContentStatement") {
        if (active) {
          output.push((node as AST.ContentStatement).value);
        }
      } else if (node.type === "MustacheStatement") {
        const token = node as AST.MustacheStatement;
        if (
          !isPath(token.path, "repository_access") ||
          !token.escaped ||
          token.params.length ||
          token.hash
        ) {
          invalidTemplate();
        }
        if (active) {
          output.push(repositories);
        }
      } else if (node.type === "BlockStatement") {
        const block = node as AST.BlockStatement;
        if (
          !isPath(block.path, "if") ||
          block.params.length !== 1 ||
          !isPath(block.params[0], "repository_access") ||
          block.hash ||
          !block.program
        ) {
          invalidTemplate();
        }
        visit(block.program, active && repositories !== "");
        if (block.inverse) {
          visit(block.inverse, active && repositories === "");
        }
      } else {
        invalidTemplate();
      }
    }
  }
  visit(program, true);
  const addition = output.join("");
  if (Buffer.byteLength(addition) > MAX_PROMPT_ADDITION_BYTES) {
    throw new ConfigurationHarnessError(
      "The rendered Agent system prompt exceeds 16 KiB. Shorten the template or reduce the repository selection.",
    );
  }
  return addition.trim() ? addition : "";
}

export function validateAgentSystemPrompt(template: string): void {
  render(template, "");
}

function repositoryLines(
  grants: readonly RepositoryNetworkGrant[],
  access: RepositoryAccess | undefined,
): string {
  const byName = new Map(access?.map((entry) => [entry.repository, entry]));
  function mismatch(): never {
    throw new ResourceStateConflictError(
      "The admitted repository permissions do not match the selected grants.",
    );
  }
  if (access?.length !== grants.length || byName.size !== grants.length) {
    mismatch();
  }
  return grants
    .map(({ repository, access }) => {
      const admitted = byName.get(repository);
      if (!repositoryNetworkGrantPattern.test(repository) || admitted?.access !== access) {
        mismatch();
      }
      byName.delete(repository);
      const git = access === "write" ? "Git read/write" : "Git read-only";
      return `- ${repository} — ${[git, ...admitted.operations].join(", ")}`;
    })
    .sort()
    .join("\n");
}

export function resolveAgentSystemPrompt(
  saved: Readonly<InstallationAgentSystemPrompt> | undefined,
  grants: readonly RepositoryNetworkGrant[] | undefined,
  access: RepositoryAccess | undefined,
) {
  const repositories = grants ? repositoryLines(grants, access) : "";
  return {
    templateVersion: saved?.version ?? 0,
    addition: render(saved?.template ?? DEFAULT_AGENT_SYSTEM_PROMPT, repositories),
  };
}
