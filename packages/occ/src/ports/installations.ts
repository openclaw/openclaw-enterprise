import type { TokenServiceInstance } from "./token-service.ts";
import type {
  InstallationSandboxNetworkPolicyCeiling,
  Installation,
} from "@openclaw-enterprise/contracts";

export interface InstallationAgentSystemPrompt {
  readonly installationId: string;
  readonly version: number;
  readonly template: string | null;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface InstallationReadRepository {
  getAgentSystemPrompt(): Promise<Readonly<InstallationAgentSystemPrompt> | undefined>;
  getBootstrapActor(): Promise<string | undefined>;
  getSandboxNetworkPolicyCeiling(): Promise<
    Readonly<InstallationSandboxNetworkPolicyCeiling> | undefined
  >;
  findInstallation(installationId: string): Promise<Readonly<Installation> | undefined>;
  getInstallation(): Promise<Readonly<Installation> | undefined>;
}

export interface InstallationRepository extends InstallationReadRepository {
  saveAgentSystemPrompt(
    prompt: InstallationAgentSystemPrompt,
    expectedVersion: number,
  ): Promise<Readonly<InstallationAgentSystemPrompt> | undefined>;
  holdSandboxNetworkPolicyCeiling(mode: "shared" | "exclusive"): Promise<void>;
  saveSandboxNetworkPolicyCeiling(
    ceiling: InstallationSandboxNetworkPolicyCeiling,
    expectedVersion: number,
  ): Promise<Readonly<InstallationSandboxNetworkPolicyCeiling> | undefined>;
  createInstallation(installation: Installation): Promise<Readonly<Installation>>;
  selectTokenServiceInstance(
    candidate: TokenServiceInstance,
  ): Promise<Readonly<TokenServiceInstance>>;
  /**
   * Holds a human Principal's account until COMMIT so a disable cannot commit first.
   * False when the account is disabled; true when it is enabled or the Principal has
   * no human account (its IAM bindings alone decide).
   */
  holdPrincipalAccount(principalId: string): Promise<boolean>;
  /** Holds the user/session through COMMIT and validates expiry at commit; authentication validates its profile. */
  holdAuthenticationSession(sessionId: string, userId: string): Promise<boolean>;
  /**
   * Holds the Installation's IAM configuration lock until COMMIT: shared before a write of
   * durable authority (an Owner binding, a deploy-time grant, or a Group membership), exclusive
   * while OCC applies the `iam` configuration, so the two commit one after the other.
   */
  holdIAMConfiguration(mode: "shared" | "exclusive"): Promise<void>;
  /**
   * Under the exclusive IAM lock, clear the pending Agent chat migration check in this
   * transaction. If true, the caller must verify the converted policy or roll back.
   */
  consumeAgentInteractCheck(): Promise<boolean>;
  /** Serialize admission of Proxy-backed revisions across the Installation. */
  holdCredentialProxyAdmission(): Promise<void>;
}
