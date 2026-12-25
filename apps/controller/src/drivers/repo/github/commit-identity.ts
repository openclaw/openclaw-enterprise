import type { GitCommitIdentity } from "@openclaw-enterprise/contracts";
import type { GitHubAppSourceIssuer } from "../../../connections/github-app-issuer.ts";

export type GitHubIdentityIssuer = Pick<GitHubAppSourceIssuer, "origin" | "app" | "publicUser">;

type WithAppJwt = <T>(use: (jwt: string) => Promise<T>) => Promise<T>;

/** Each credential owner has one issuer. Check the current grant before every lookup. */
export class GitHubBotIdentityCache {
  private readonly issuer: GitHubIdentityIssuer;
  private readonly entries = new Map<string, GitCommitIdentity | Promise<GitCommitIdentity>>();

  constructor(issuer: GitHubIdentityIssuer) {
    this.issuer = issuer;
  }

  async resolve(
    appId: string,
    signal: AbortSignal,
    withJwt: WithAppJwt,
  ): Promise<GitCommitIdentity> {
    signal.throwIfAborted();
    const hit = this.entries.get(appId);
    if (hit) {
      return hit;
    }
    const lookup = withJwt((jwt) => verifyBot(this.issuer, appId, jwt, signal));
    this.entries.set(appId, lookup);
    // A signer can outlive the launch deadline. Let the next launch retry immediately.
    const release = () => {
      if (this.entries.get(appId) === lookup) {
        this.entries.delete(appId);
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const identity = await lookup;
      signal.throwIfAborted();
      this.entries.set(appId, identity);
      return identity;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }
}

/** GitHub uses the bot's numeric user ID in its noreply address. */
async function verifyBot(
  issuer: GitHubIdentityIssuer,
  appId: string,
  jwt: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { slug } = await issuer.app(appId, jwt, signal);
  signal.throwIfAborted();
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) {
    throw new Error("The GitHub App slug is invalid.");
  }
  const name = `${slug}[bot]`;
  const user = await issuer.publicUser(name, signal);
  signal.throwIfAborted();
  if (
    user?.login !== name ||
    user.type !== "Bot" ||
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0
  ) {
    throw new Error("The GitHub App bot identity could not be verified.");
  }
  return Object.freeze({ name, email: `${user.id}+${name}@users.noreply.github.com` });
}
