import type { AgentChatCompletionsParameterPolicy } from "@openclaw-enterprise/contracts";

const PARAMETER_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
const ALLOWED_POLICY_KEYS = new Set(["unsupportedParameters", "omitEmptyArrayParameters"]);
const MAX_CHAT_PARAMETER_ERROR_MESSAGE_LENGTH = 256;

/** Matches `ErrorResponse.error.details` `maxItems: 32` in `@openclaw-enterprise/contracts`. */
export const MAX_UNAPPLIED_CHAT_PARAMETER_DETAILS = 32;

export class InvalidChatParameterPolicyError extends Error {
  constructor() {
    super("Compute Driver returned an invalid chat endpoint parameter policy.");
  }
}

/**
 * Formats a caller-actionable summary of unsupported parameter names within OCE's 256-character
 * error-message ceiling so long parameter names never truncate mid-name.
 */
export function formatUnappliedChatParametersMessage(unapplied: readonly string[]): string {
  const pronoun = unapplied.length === 1 ? "it" : "them";
  const prefix = "This Agent's chat endpoint does not support ";
  const tail = `. Omit ${pronoun} or send null.`;
  const build = (count: number) => {
    const remaining = unapplied.length - count;
    const suffix = remaining > 0 ? ` (and ${remaining} more)` : "";
    return `${prefix}${unapplied.slice(0, count).join(", ")}${suffix}${tail}`;
  };
  let best = build(1);
  for (let count = 2; count <= unapplied.length; count += 1) {
    const candidate = build(count);
    if (candidate.length > MAX_CHAT_PARAMETER_ERROR_MESSAGE_LENGTH) {
      break;
    }
    best = candidate;
  }
  return best;
}

/**
 * Returns own, top-level Chat Completions parameters in `body` that the resolved Compute endpoint
 * declared unsupported in `policy.unsupportedParameters`, preserving declared order without
 * duplicates. Nullish values (`undefined`, `null`) are treated as omitted, and empty arrays (`[]`)
 * are treated as omitted only for parameter names explicitly opted in via
 * `policy.omitEmptyArrayParameters`. Fails closed if a Driver returns malformed policy fields.
 */
export function unappliedChatParameters(
  policy: AgentChatCompletionsParameterPolicy | undefined,
  body: Readonly<Record<string, unknown>>,
): string[] {
  if (policy === undefined) {
    return [];
  }
  if (
    policy === null ||
    typeof policy !== "object" ||
    Array.isArray(policy) ||
    (Object.getPrototypeOf(policy) !== Object.prototype &&
      Object.getPrototypeOf(policy) !== null) ||
    Object.keys(policy).some((key) => !ALLOWED_POLICY_KEYS.has(key))
  ) {
    throw new InvalidChatParameterPolicyError();
  }
  const declared = policy.unsupportedParameters;
  if (declared !== undefined && !Array.isArray(declared)) {
    throw new InvalidChatParameterPolicyError();
  }
  const declaredNames: string[] = [];
  const declaredSet = new Set<string>();
  if (declared !== undefined) {
    for (const name of declared) {
      if (typeof name !== "string" || !PARAMETER_NAME_PATTERN.test(name)) {
        throw new InvalidChatParameterPolicyError();
      }
      if (declaredSet.has(name)) {
        continue;
      }
      declaredSet.add(name);
      declaredNames.push(name);
    }
  }

  const omitEmptyArray = policy.omitEmptyArrayParameters;
  const omitEmptyArraySet = new Set<string>();
  if (omitEmptyArray !== undefined) {
    if (!Array.isArray(omitEmptyArray)) {
      throw new InvalidChatParameterPolicyError();
    }
    for (const name of omitEmptyArray) {
      if (
        typeof name !== "string" ||
        !PARAMETER_NAME_PATTERN.test(name) ||
        !declaredSet.has(name)
      ) {
        throw new InvalidChatParameterPolicyError();
      }
      omitEmptyArraySet.add(name);
    }
  }

  if (declaredNames.length === 0) {
    return [];
  }

  const rejected: string[] = [];
  for (const name of declaredNames) {
    if (!Object.hasOwn(body, name)) {
      continue;
    }
    const value = body[name];
    if (value === undefined || value === null) {
      continue;
    }
    if (omitEmptyArraySet.has(name) && Array.isArray(value) && value.length === 0) {
      continue;
    }
    rejected.push(name);
  }
  return rejected;
}
