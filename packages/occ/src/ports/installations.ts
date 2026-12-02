import type { TokenServiceInstance } from "./token-service.ts";
import type { Installation, PlatformUninstall } from "@openclaw-enterprise/contracts";

export interface InstallationReadRepository {
  findPlatformUninstall(driverId: string): Promise<Readonly<PlatformUninstall> | undefined>;
  listPlatformUninstalls(): Promise<readonly Readonly<PlatformUninstall>[]>;
  findInstallation(installationId: string): Promise<Readonly<Installation> | undefined>;
  getInstallation(): Promise<Readonly<Installation> | undefined>;
}

export interface InstallationRepository extends InstallationReadRepository {
  /** Serializes admission/setup (shared) against uninstall and its cleanup (exclusive). */
  holdPlatformDriver(driverId: string, mode: "shared" | "exclusive"): Promise<void>;
  savePlatformUninstall(record: PlatformUninstall): Promise<void>;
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
}
