import type {
  CredentialClientSecretRegistration,
  GitHubAppDiscovery,
  GitHubAppInstallation,
  GitHubAppRegistration,
  GitHubAppRepositorySelection,
  GitHubDiscoveredRepository,
  GitHubRepositoryDiscovery,
} from "@openclaw-enterprise/contracts";

type StoredApp = Extract<CredentialClientSecretRegistration, { kind: "github-app" }> & {
  readonly origin: string;
};

interface ConfiguredGitHubApp {
  readonly registration: GitHubAppRegistration;
  resolveScope(namespaceId: string, refs: readonly string[]): GitHubAppRepositorySelection;
}

/** OCC uses the same GitHub protocol for either private store. */
export interface GitHubAppIntegration {
  readonly configured: ConfiguredGitHubApp | undefined;
  readonly limits: {
    readonly requiresSecretReveal: boolean;
    readonly fixedTokenUrlLimit?: number;
  };
  /** Reject material the store cannot accept before sending a JWT to GitHub. */
  validateKeyForStorage(key: string): void;
  verifySigningKey(
    client: { readonly appId: string; readonly origin?: string },
    privateKey: string,
    signal: AbortSignal,
  ): Promise<void>;
  listGitHubInstallations(
    app: { readonly appId: string; readonly privateKey: string } | StoredApp,
    signal: AbortSignal,
    installationIds?: readonly string[],
  ): Promise<GitHubAppDiscovery>;
  listGitHubRepositories(
    client: StoredApp,
    installation: GitHubAppInstallation,
    signal: AbortSignal,
    assigned?: readonly GitHubDiscoveredRepository[],
  ): Promise<GitHubRepositoryDiscovery>;
}

/** GitHub confirmed a change to this Client's approved account or permissions.
 * An absent installation means an exact lookup and the inventory both confirmed removal. */
export class GitHubInstallationChangedError extends Error {
  readonly installation: GitHubAppInstallation | undefined;
  constructor(installation?: GitHubAppInstallation) {
    super("GitHub no longer confirms the approved installation. Review its access.");
    this.installation = installation;
  }
}

/** Keep confirmed repository removals even if a later lookup or cleanup fails. */
export class GitHubRepositoryDiscoveryError extends Error {
  readonly reason: "cleanup" | "incomplete";
  readonly removed: readonly GitHubDiscoveredRepository[];
  constructor(
    reason: "cleanup" | "incomplete",
    removed: readonly GitHubDiscoveredRepository[] = [],
  ) {
    super(
      reason === "cleanup"
        ? "A temporary GitHub discovery token may remain valid until it expires."
        : "GitHub repository discovery was incomplete.",
    );
    this.reason = reason;
    this.removed = removed;
  }
}
