import type {
  AdmittedRepositoryBinding,
  GitCommitIdentity,
  GitIdentityRequest,
} from "@openclaw-enterprise/contracts";
import type { GitHubAppSourceIssuer } from "../../../connections/github-app-issuer.ts";

export type GitHubIdentityIssuer = Pick<GitHubAppSourceIssuer, "origin" | "app" | "publicUser">;

export type ClientIdentityLookup = (
  source: Extract<GitIdentityRequest["source"], { kind: "client" }>,
  namespaceId: string,
  bindings: readonly AdmittedRepositoryBinding[],
  signal: AbortSignal,
) => Promise<GitCommitIdentity | undefined>;

/** GitHub uses the bot's numeric user ID in its noreply address. */
export async function resolveGitHubBotIdentity(
  issuer: GitHubIdentityIssuer,
  appId: string,
  jwt: string,
  signal: AbortSignal,
): Promise<GitCommitIdentity> {
  const { slug } = await issuer.app(appId, jwt, signal);
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) {
    throw new Error("The GitHub App slug is invalid.");
  }
  const name = `${slug}[bot]`;
  const user = await issuer.publicUser(name, signal);
  if (
    user?.login !== name ||
    user.type !== "Bot" ||
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0
  ) {
    throw new Error("The GitHub App bot identity could not be verified.");
  }
  return { name, email: `${user.id}+${name}@users.noreply.github.com` };
}
