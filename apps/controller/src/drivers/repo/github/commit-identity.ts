import type { GitCommitIdentity } from "@openclaw-enterprise/contracts";
import type { GitHubAppSourceIssuer } from "../../../connections/github-app-issuer.ts";

export type GitHubIdentityIssuer = Pick<GitHubAppSourceIssuer, "origin" | "app" | "publicUser">;

type WithAppJwt = <T>(use: (jwt: string) => Promise<T>) => Promise<T>;

/** One per Worker. Call only after the credential owner checks the current grant. */
export class GitHubBotIdentityCache {
  private readonly verified = new Map<string, GitCommitIdentity>();
  private readonly pending = new Map<string, Promise<GitCommitIdentity>>();

  async resolve(
    issuer: GitHubIdentityIssuer,
    appId: string,
    signal: AbortSignal,
    withJwt: WithAppJwt,
  ): Promise<GitCommitIdentity> {
    signal.throwIfAborted();
    const key = issuer.origin + "/" + appId;
    const hit = this.verified.get(key) ?? this.pending.get(key);
    if (hit) {
      return hit;
    }
    const lookup = withJwt((jwt) => verifyBot(issuer, appId, jwt, signal));
    this.pending.set(key, lookup);
    // A signer can outlive the launch deadline. Let the next launch retry immediately.
    const release = () => {
      if (this.pending.get(key) === lookup) {
        this.pending.delete(key);
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const identity = await lookup;
      signal.throwIfAborted();
      this.verified.set(key, identity);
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
