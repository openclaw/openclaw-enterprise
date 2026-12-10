export const repositoryProfiles = Object.freeze([
  Object.freeze({
    id: "github-repository",
    label: "Repository collaborator",
    help: "Collaborate in the approved repositories using the configured GitHub App permissions.",
    writes: true,
  }),
  Object.freeze({
    id: "git-read",
    label: "Read-only",
    help: "Read code, issues, pull requests, and checks. No writes.",
    writes: false,
  }),
  Object.freeze({
    id: "git-write",
    label: "Contributor · no issue management",
    help: "Read, push code, create pull requests, and join PR discussions. Does not grant ordinary issue management.",
    writes: true,
  }),
  Object.freeze({
    id: "git-full",
    label: "Contributor",
    help: "Read, push code, work with pull requests, and manage issues by default.",
    writes: true,
  }),
]);

export const repositoryWriteAccessHelp =
  "With profile-based access, GraphQL can permit merges and branch changes within the installation token’s permissions. The optional Git branch push allowlist is best effort and does not restrict GraphQL. Repository administration and workflow permissions are not granted by default.";

export function repositoryProfile(id: unknown) {
  return repositoryProfiles.find((profile) => profile.id === id);
}

export function githubAccessSummary(
  access: "read" | "write" | undefined,
  permissions: { issues: boolean | undefined; pullRequests: boolean },
) {
  if (!access) {
    return "No repository access through this account.";
  }
  if (access === "read") {
    return "Clone and fetch code without pushing changes.";
  }
  if (permissions.issues) {
    return permissions.pullRequests
      ? "Read and push code, and write issues and PRs (including merges) where permitted."
      : "Read and push code, and create issues.";
  }
  const write = permissions.pullRequests
    ? "Read and push code, and write PRs (including merges) where permitted."
    : "Read and push code.";
  return permissions.issues === false ? write : write + " Issue write access unknown.";
}

export function githubAccessLabel(access: "read" | "write") {
  return access === "read" ? "Read-only" : "Contributor";
}
