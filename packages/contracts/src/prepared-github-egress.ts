import type { PreparedTokenSource } from "./prepared-token.ts";

/** Explicit consent to one metadata read, never inherited from a repository or Git transport grant. */
export interface GitHubMetadataGrant {
  readonly kind: "github_repository_metadata";
  readonly appId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly repository: string;
  readonly isolationId: string;
  readonly profile: "metadata-read";
}

/** Source projection. The GitHub App key and its Secret reference remain with the lifecycle owner. */
export interface PreparedGitHubEgressSource extends PreparedTokenSource<GitHubMetadataGrant> {
  readonly schemaVersion: 2;
}

/** Trusted broker to worker, once per validated Git exchange. Never sent to the Agent. */
export interface PreparedGitHubUseRequest {
  readonly providerInstanceId: string;
  readonly repositoryId: string;
  readonly grantId: string;
  readonly sessionId: string;
  readonly exchangeId: string;
  readonly operation:
    | "advertise-upload-pack"
    | "upload-pack"
    | "advertise-receive-pack"
    | "receive-pack"
    | "create-draft-pull";
  readonly pull?: PreparedGitHubPullScope;
  readonly requestDigestSha256: string;
  /** The admitted full review ref, also required on reads to bind the policy. */
  readonly pushRef: string;
  readonly deadlineAt: string;
}

/** The selected sender binds the actual Git (Basic) or GitHub API (Bearer) request. The
 * digest covers method, destination, path, forwarded headers and body at its send boundary. */
export interface PreparedGitHubInstallationUseRequest extends Pick<
  PreparedGitHubUseRequest,
  | "providerInstanceId"
  | "grantId"
  | "sessionId"
  | "exchangeId"
  | "requestDigestSha256"
  | "deadlineAt"
> {
  readonly scope: "github-installation";
  readonly installationId: string;
  readonly operation:
    | Exclude<PreparedGitHubUseRequest["operation"], "create-draft-pull">
    | "github-rest"
    | "github-graphql";
}

export interface PreparedGitHubRepositoryUseRequest extends Omit<
  PreparedGitHubInstallationUseRequest,
  "scope"
> {
  readonly scope: "github-repository";
  readonly repositories: readonly Readonly<{ repositoryId: string; repository: string }>[];
}

/** A possible disclosure, not evidence that GitHub received or performed the operation. */
export interface PreparedGitHubUseResponse {
  readonly value: string;
  readonly sendStartBy: string;
  readonly exchangeId: string;
  readonly preparationAttemptId: string;
  readonly materialVersion: string;
}

/** Additional, explicitly admitted one-draft capability. All fields are nonsecret. */
export interface PreparedGitHubPullScope {
  operationId: string;
  apiOrigin: string;
  repository: string;
  head: string;
  base: string;
}
export interface PreparedGitHubPullProjection {
  id: string;
  number: number;
  url: string;
  state: "open";
  draft: true;
  head: { repositoryId: string; ref: string; sha: string };
  base: { repositoryId: string; ref: string; sha: string };
}
export type PreparedGitHubPullResult =
  { created: PreparedGitHubPullProjection } | "not-submitted" | "outcome_unknown";
