export interface AdmissionScope {
  readonly installationId: string;
  readonly namespaceId?: string;
}

export type AdmissionHeaders =
  Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface TrustedTransportEvidence {
  readonly remoteAddress: string;
  readonly localAddress?: string;
  readonly trustProxy?: boolean;
}

export interface AdmissionRequest {
  readonly requestId: string;
  readonly method: string;
  readonly routeId: string;
  /** The route pattern (`/agents/:agentId/chat`), for log lines; never the request's path. */
  readonly route?: string;
  readonly requestedScope: AdmissionScope;
  readonly transport: TrustedTransportEvidence;
  readonly authorizationHeader?: string;
  readonly headers?: AdmissionHeaders;
  readonly includeAccountProfile?: boolean;
  // TODO(production-admission): Replace this placeholder with verified OAG admission evidence.
  readonly futureAdmissionEvidence?: unknown;
}

interface AdmittedCallerBase {
  readonly externalIdentity: {
    readonly issuer: string;
    readonly subject: string;
  };
  readonly admittedScope: AdmissionScope;
  readonly decisionId: string;
}

export interface AuthenticatedAccountProfile {
  readonly name: string;
  readonly email: string;
  readonly emailVerified: boolean;
}

export interface AdmittedSession {
  readonly id: string;
  readonly userId: string;
  readonly expiresAt: string;
  readonly accountProfile?: AuthenticatedAccountProfile;
}

export interface AdmittedWorkload extends AdmittedCallerBase {
  readonly method: "agent_workload";
  readonly workload: {
    readonly agentId: string;
    readonly revisionId: string;
    readonly spiffeId: string;
    readonly assignmentId: string;
    readonly callerSpiffeId?: string;
  };
}

export type AdmittedCaller =
  | AdmittedWorkload
  | (AdmittedCallerBase & {
      readonly method: "session";
      readonly session: AdmittedSession;
    })
  | (AdmittedCallerBase & {
      readonly method: "api_key";
      /** The non-secret ID of the verified service key, recorded on the request's audit rows. */
      readonly serviceKeyId?: string;
    })
  | (AdmittedCallerBase & {
      readonly method: "oag";
    });

export interface AdmissionVerifier {
  verify(request: AdmissionRequest): Promise<AdmittedCaller>;
}

// The only admission reason explained to callers, shared by the API error mapper and the
// auth endpoints (sign-in, sign-out, provider start and result) so both say the same thing.
export const UNTRUSTED_ORIGIN_MESSAGE =
  "A trusted browser origin is required: session-cookie requests that change state must come from the console and send its Origin header.";

export class AdmissionFailure extends Error {
  readonly status: 401 | 403;
  readonly code: "UNAUTHENTICATED" | "FORBIDDEN";
  // A reason that is safe to explain to the caller, from the caller's own request; other
  // admission failures stay generic.
  readonly reason: "untrusted_origin" | "authorization_header" | undefined;

  constructor(
    status: 401 | 403,
    code: "UNAUTHENTICATED" | "FORBIDDEN",
    message: string,
    reason?: "untrusted_origin" | "authorization_header",
  ) {
    super(message);
    this.name = "AdmissionFailure";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}
