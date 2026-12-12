import type { KeyObject } from "node:crypto";
import type { Clock } from "../../access/backend-contracts.ts";

export const GITHUB_SESSION_PROFILES = Object.freeze([
  "git-read",
  "git-write",
  "git-full",
] as const);
export type GitHubProfile = (typeof GITHUB_SESSION_PROFILES)[number];

export function isGitHubProfile(value: unknown): value is GitHubProfile {
  return GITHUB_SESSION_PROFILES.some((profile) => profile === value);
}

/** Additional token scopes are internal and cannot be selected for a session. */
export type GitHubTokenProfile =
  GitHubProfile | "metadata-read" | "git-ref-write" | "git-ref-draft-pr";

export interface GitHubKeyOwner {
  readonly kind: "github-app";
  withJwt<T>(consume: (jwt: string, assertCurrent: () => void) => Promise<T>): Promise<T>;
  close(): void;
}

export type GitHubKeyOptions = Readonly<{ privateKey: KeyObject; appId: string; clock: Clock }>;
