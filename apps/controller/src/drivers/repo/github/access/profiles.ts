import type { GitHubTokenProfile } from "./types.ts";

const profiles = Object.freeze({
  "metadata-read": Object.freeze({ metadata: "read" }),
  "git-ref-write": Object.freeze({ metadata: "read", contents: "write" }),
  "git-ref-draft-pr": Object.freeze({
    metadata: "read",
    contents: "write",
    pull_requests: "write",
  }),
  "git-read": Object.freeze({
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
  }),
  "git-write": Object.freeze({
    metadata: "read",
    contents: "write",
    issues: "read",
    pull_requests: "write",
    checks: "read",
    statuses: "read",
  }),
  "git-full": Object.freeze({
    metadata: "read",
    contents: "write",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    statuses: "read",
  }),
});

// Bump when route or capability semantics change without changing token permissions.
// Registry grants bind this policy, including token-bounded GraphQL.
export const githubCapabilityPolicy = "permission-aligned-rest-token-bounded-graphql-v1";
export const gitOnlyCapabilityPolicy = "git-smart-http-receive-pack-ref-policy-v1";
export const draftPullCapabilityPolicy = "git-exact-review-ref-and-one-draft-pr-v1";

export function permissionsForProfile(
  profile: GitHubTokenProfile,
): Readonly<Record<string, string>> {
  if (typeof profile !== "string" || !Object.hasOwn(profiles, profile)) {
    throw new Error("unsupported-profile");
  }
  return profiles[profile];
}
