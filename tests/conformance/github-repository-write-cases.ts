// Write on GitHub issues and pull requests: one table for the OpenShell and Strands Box tests.
// The uniform Agent has `acme/app` at Write. The mixed Agent adds `acme/docs` at Read on the same token.

export type GitHubWriteCase = readonly [method: string, path: string];

const WRITE_METHODS = ["POST", "PATCH", "PUT", "DELETE"] as const;

/** Admitted for the uniform Write Agent. */
export const UNIFORM_WRITE_ADMITTED: readonly GitHubWriteCase[] = [
  ["POST", "/repos/acme/app/issues"],
  ["POST", "/repos/acme/app/pulls"],
  ["POST", "/repos/acme/app/issues/7/comments"],
  ["PATCH", "/repos/acme/app/issues/7"],
  ["PUT", "/repos/acme/app/issues/7/labels"],
  ["DELETE", "/repos/acme/app/issues/7/labels/bug"],
  ["DELETE", "/repos/acme/app/issues/comments/99"],
  ["PUT", "/repos/acme/app/issues/7/lock"],
  ["PATCH", "/repos/acme/app/pulls/7"],
  ["POST", "/repos/acme/app/pulls/7/reviews"],
  ["POST", "/repos/acme/app/pulls/7/reviews/5/events"],
  ["POST", "/repos/acme/app/pulls/7/comments/9/replies"],
  ["PUT", "/repos/acme/app/pulls/7/merge"],
];

/** Refused for the uniform Write Agent: other APIs, other families, HEAD, numeric-ID paths. */
export const UNIFORM_WRITE_REFUSED: readonly GitHubWriteCase[] = [
  ["POST", "/graphql"],
  ["HEAD", "/repos/acme/app/issues/7"],
  ["HEAD", "/repos/acme/app/pulls/7"],
  ["PUT", "/repositories/1001/pulls/7/merge"],
  ["PATCH", "/repositories/1001/issues/7"],
  ["PUT", "/repos/acme/app/contents/x"],
  ["DELETE", "/repos/acme/app/git/refs/heads/main"],
  ["POST", "/repos/acme/app/releases"],
  ["POST", "/repos/acme/app/actions/runs/1/rerun"],
  ["POST", "/repos/acme/app/check-runs"],
  ["POST", "/repos/acme/app/pullsx"],
  ["PATCH", "/repos/acme/app"],
  ["POST", "/repos/other/app/issues/7/comments"],
  ["PUT", "/repos/other/app/pulls/7/merge"],
];

/** Admitted for the mixed Agent: only pull request creation on the Write repository. */
export const MIXED_WRITE_ADMITTED: readonly GitHubWriteCase[] = [["POST", "/repos/acme/app/pulls"]];

/** Refused for the mixed Agent: both write subtrees, issue creation, and every write on the Read repository. */
export const MIXED_WRITE_REFUSED: readonly GitHubWriteCase[] = [
  ["PUT", "/repos/acme/app/pulls/7/merge"],
  ["POST", "/repos/acme/app/pulls/7/reviews"],
  ["PUT", "/repos/acme/app/pulls/7/update-branch"],
  ["POST", "/repos/acme/app/issues"],
  ["POST", "/repos/acme/app/issues/7/comments"],
  ["POST", "/repos/acme/docs/pulls"],
  ["POST", "/repos/acme/docs/issues"],
  ...WRITE_METHODS.flatMap((method): GitHubWriteCase[] => [
    [method, "/repos/acme/docs/issues/7"],
    [method, "/repos/acme/docs/pulls/7/merge"],
  ]),
];

/** Admitted for the uniform Agent when the token has Issues write but no pull request write. */
export const ISSUES_ONLY_WRITE_ADMITTED: readonly GitHubWriteCase[] = [
  ["POST", "/repos/acme/app/issues"],
];

/** Refused for that Agent: issue routes also change pull requests, so no write subtree. */
export const ISSUES_ONLY_WRITE_REFUSED: readonly GitHubWriteCase[] = [
  ["POST", "/repos/acme/app/pulls"],
  ["POST", "/repos/acme/app/issues/7/comments"],
  ["PATCH", "/repos/acme/app/issues/7"],
  ["PUT", "/repos/acme/app/issues/7/labels"],
  ["DELETE", "/repos/acme/app/issues/comments/99"],
  ["PUT", "/repos/acme/app/pulls/7/merge"],
  ["POST", "/repos/acme/app/pulls/7/reviews"],
];

/** Plain and encoded traversal out of a write family. The Strands Box guard refuses these. */
export const WRITE_TRAVERSAL_REFUSED: readonly GitHubWriteCase[] = [
  ["PUT", "/repos/acme/app/pulls/../contents/x"],
  ["PUT", "/repos/acme/app/pulls/7/../../../contents/x"],
  ["PUT", "/repos/acme/app/issues/%2e%2e/contents/x"],
  ["DELETE", "/repos/acme/app/issues/7;/../../git/refs/heads/main"],
  ["PUT", "/repos/acme/app/pulls//../contents/x"],
];
