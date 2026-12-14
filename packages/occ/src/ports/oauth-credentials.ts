import type { OAuthCredentialSource, PrivateSecretRef } from "@openclaw-enterprise/contracts";

/** Private OAuth custody and refresh scheduling, keyed only by the canonical Source. */
export interface OAuthTokenCustody {
  readonly namespaceId: string;
  readonly sourceId: string;
  readonly secret: PrivateSecretRef;
  readonly scheduledVersion?: string;
  readonly nextRefreshAt?: string;
}

export interface OAuthCredentialReadRepository {
  findTokenCustody(
    namespaceId: string,
    sourceId: string,
  ): Promise<Readonly<OAuthTokenCustody & { due: boolean }> | undefined>;
  listDueOAuthSources(
    tokenServiceInstanceId: string,
    limit: number,
    afterSourceId?: string,
  ): Promise<readonly Readonly<Pick<OAuthCredentialSource, "namespaceId" | "id">>[]>;
  listRevokingOAuthSources(
    installationId: string,
    limit: number,
    afterSourceId?: string,
  ): Promise<readonly Readonly<Pick<OAuthCredentialSource, "namespaceId" | "id">>[]>;
}

type ScheduledOAuthRefresh = {
  readonly scheduledVersion: string;
  readonly nextRefreshAt: string;
  readonly grantedScopes: readonly string[];
};

type OAuthRefreshSchedule = "due" | "stopped" | ScheduledOAuthRefresh;

export interface OAuthCredentialRepository extends OAuthCredentialReadRepository {
  createTokenCustody(custody: OAuthTokenCustody): Promise<void>;
  /** Bring forward a pending refresh without acknowledging delivery of the observed grant. */
  bringForwardTokenRefresh(
    namespaceId: string,
    sourceId: string,
    observedVersion: string,
    nextRefreshAt: string,
  ): Promise<void>;
  /** Reduce the Source grant without acknowledging delivery of the new token. */
  recordGrantedScopes(
    namespaceId: string,
    sourceId: string,
    scopes: readonly string[],
  ): Promise<void>;
  recordTokenSchedule(
    namespaceId: string,
    sourceId: string,
    schedule: OAuthRefreshSchedule,
  ): Promise<void>;
}
