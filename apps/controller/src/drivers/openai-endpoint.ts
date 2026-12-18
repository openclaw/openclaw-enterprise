import { openAiBaseUrlSpellingProblem } from "./openai-endpoint-url.ts";

export { normalizeOpenAiBaseUrl, openAiBaseUrlSpellingProblem } from "./openai-endpoint-url.ts";

/**
 * The refusal for a spelling problem, after `subject` (such as "Codex model endpoint"); the
 * slashes and userinfo texts match the shared baseUrl and `auth.baseUrl` rules.
 */
export function openAiBaseUrlSpellingMessage(subject: string, value: string): string | undefined {
  switch (openAiBaseUrlSpellingProblem(value)) {
    case "characters":
      return `${subject} must not contain spaces or control characters.`;
    case "slashes":
      return `${subject} must start with https:// (the // after the scheme is missing).`;
    case "userinfo":
      return `${subject} must not contain user info or an @ before the host.`;
    default:
      return undefined;
  }
}
