// GitHub App Metadata: read, repository-scoped REST paths only.
const suffixes = [
  "",
  "/collaborators",
  "/collaborators/:username",
  "/collaborators/:username/permission",
  "/comments",
  "/comments/:comment_id",
  "/comments/:comment_id/reactions",
  "/commits/:commit_sha/comments",
  "/contributors",
  "/events",
  "/forks",
  "/hash-algorithm",
  "/issue-types",
  "/languages",
  "/license",
  "/private-vulnerability-reporting",
  "/properties/values",
  "/rules/branches/:branch",
  "/stargazers/count",
  "/stargazers/history",
  "/stats/code_frequency",
  "/stats/commit_activity",
  "/stats/contributors",
  "/stats/participation",
  "/stats/punch_card",
  "/tags",
  "/topics",
];
export function metadataPaths(...repositories: string[]) {
  return suffixes.flatMap((suffix) =>
    repositories.map((repository) => "/repos/" + repository.toLowerCase() + suffix),
  );
}
export function metadataGlobs(...repositories: string[]) {
  return metadataPaths(...repositories).map((path) => path.replace(/:[a-z_]+/u, "*"));
}

export const metadataAllowed = metadataPaths("acme/app").map(
  (path) =>
    [
      "GET",
      path
        .replace(":comment_id", "123")
        .replace(":username", "alice")
        .replace(":commit_sha", "abc1234")
        .replace(":branch", "main"),
    ] as const,
);

export const metadataDenied = [
  ["HEAD", "/repos/acme/app/comments/123"],
  ["POST", "/repos/acme/app/comments/123/reactions"],
  ["PUT", "/repos/acme/app/collaborators/alice"],
  ["GET", "/repos/acme/other/tags"],
  ["GET", "/repos/acme/app2/comments/123"],
  ["GET", "/repos/acme/app/comments/123/reactions/1"],
  ["GET", "/repos/acme/app/comments/123/other"],
  ["GET", "/repos/acme/app/collaborators/alice/other/permission"],
  ["GET", "/repos/acme/app/rules/branches/main/other"],
  ["GET", "/repos/acme/app/commits/abc1234/status"],
  ["GET", "/repos/acme/app/commits/abc1234/other/comments"],
  ["GET", "/repos/acme/app/contents"],
  ["GET", "/repos/acme/app/stats"],
  ["GET", "/repos/acme/app/issues"],
  ["GET", "/orgs/acme/repos"],
  ["GET", "/repositories"],
  ["GET", "/search/labels"],
  ["GET", "/users/alice/repos"],
  ["POST", "/graphql"],
] as const;
