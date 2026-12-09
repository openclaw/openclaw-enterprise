const FORBIDDEN_SECRET_VALUE =
  /\bBearer\s+[A-Za-z0-9._~-]+|\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[oprsu]|github_pat)_[A-Za-z0-9_]{12,}|\bAKIA[0-9A-Z]{16}\b/i;

/** Inspect decoded strings. JSON escaping can hide whitespace in an Authorization value. */
export function containsInlineCredential(value: unknown): boolean {
  if (typeof value === "string") {
    return FORBIDDEN_SECRET_VALUE.test(value);
  }
  if (value === null || typeof value !== "object") {
    return false;
  }
  return Object.entries(value).some(
    ([name, item]) => FORBIDDEN_SECRET_VALUE.test(name) || containsInlineCredential(item),
  );
}
