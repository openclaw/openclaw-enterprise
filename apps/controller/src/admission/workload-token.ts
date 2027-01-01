import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SignJWT, jwtVerify } from "jose";
import {
  DependencyUnavailableError,
  type PostgresPlatformState,
  type WorkloadAssignment,
  type postgresAgentWorkloads,
} from "@openclaw-enterprise/occ";
import { assignmentId, type AgentWorkloadSettings } from "../composition/agent-workload.ts";
import { AdmissionFailure, type AdmittedWorkload } from "./admission-verifier.ts";
import { brokeredCertificate, type WorkloadPeer } from "./workload-certificate.ts";
import { trustedPeer, type WorkloadTrust } from "./workload-trust.ts";

const accessTokenType = "urn:ietf:params:oauth:token-type:access_token";
const jwtAlgorithms = [
  "ES256",
  "ES384",
  "ES512",
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
];

export function denied() {
  return new AdmissionFailure(401, "UNAUTHENTICATED", "Agent workload authentication failed.");
}

function subjectToken(body: string, origin: string) {
  const form = new URLSearchParams(body);
  const token = form.get("subject_token");
  if (
    form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
    form.get("subject_token_type") !== "urn:ietf:params:oauth:token-type:jwt" ||
    !token ||
    (form.get("requested_token_type") ?? accessTokenType) !== accessTokenType ||
    (form.get("audience") ?? origin) !== origin ||
    [...form.keys()].some(
      (key) =>
        ![
          "subject_token",
          "subject_token_type",
          "grant_type",
          "requested_token_type",
          "audience",
        ].includes(key) || form.getAll(key).length !== 1,
    )
  ) {
    throw denied();
  }
  return token;
}

function apiCaller(assignment: WorkloadAssignment) {
  return assignment.proxySpiffeId ?? assignment.workloadSpiffeId;
}

export function agentTokens(
  settings: AgentWorkloadSettings,
  installationId: string,
  state: PostgresPlatformState,
  registry: ReturnType<typeof postgresAgentWorkloads>,
) {
  const { origin, trustDomain, driverIds, requireBinding, trustedBrokers, tokenLifetimeSeconds } =
    settings.profile;

  async function active(id: unknown) {
    if (typeof id !== "string" || !assignmentId.test(id)) {
      throw denied();
    }
    const record = await registry.active(id).catch(() => {
      throw new DependencyUnavailableError("Workload assignment is unavailable.");
    });
    if (!record || !driverIds.includes(record.driverId)) {
      throw denied();
    }
    return record;
  }

  function exchangeCertificate(
    assignment: WorkloadAssignment,
    trust: WorkloadTrust,
    peer?: WorkloadPeer,
    clientCert?: string,
  ) {
    if (!requireBinding || !assignment.brokerSpiffeId) {
      if (clientCert !== undefined) {
        throw denied();
      }
      return requireBinding ? peer : undefined;
    }
    if (!trustedBrokers.has(assignment.brokerSpiffeId) || !clientCert) {
      throw denied();
    }
    try {
      return brokeredCertificate(clientCert, trustDomain, trust.roots);
    } catch {
      throw denied();
    }
  }

  async function exchange(
    body: string,
    trust: WorkloadTrust,
    peer?: WorkloadPeer,
    clientCert?: string,
  ) {
    const { payload, protectedHeader } = await jwtVerify(
      subjectToken(body, origin),
      trust.jwtKeys,
      {
        algorithms: jwtAlgorithms,
        requiredClaims: ["sub", "exp", "aud"],
      },
    ).catch(() => {
      throw denied();
    });
    const { typ } = protectedHeader;
    const aud =
      Array.isArray(payload.aud) && payload.aud.length === 1 ? payload.aud[0] : payload.aud;
    const prefix = `${origin}/oauth/token?assignment_id=`;
    if (
      (typ !== undefined && typ !== "JWT" && typ !== "JOSE") ||
      Object.keys(protectedHeader).some((k) => !["alg", "typ", "kid"].includes(k)) ||
      !Number.isSafeInteger(payload.exp) ||
      typeof aud !== "string" ||
      !aud.startsWith(prefix)
    ) {
      throw denied();
    }
    // SPIRE signs the exact assignment audience. An unexpired proof for an earlier
    // assignment cannot be redeemed even if this workload keeps its SPIFFE ID.
    const assignment = await active(aud.slice(prefix.length));
    const caller = apiCaller(assignment);
    if (
      payload.sub !== assignment.workloadSpiffeId ||
      (peer && peer.spiffeId !== (assignment.brokerSpiffeId ?? caller)) ||
      ((assignment.proxySpiffeId || requireBinding) && !peer)
    ) {
      throw denied();
    }
    const certificate = exchangeCertificate(assignment, trust, peer, clientCert);
    if (requireBinding && certificate?.spiffeId !== caller) {
      throw denied();
    }
    const current = await settings.verifyExecution(
      state,
      installationId,
      assignment,
      AbortSignal.timeout(5000),
    );
    // The provider lookup can straddle retirement. Recheck the assignment after it returns.
    if (
      !isDeepStrictEqual(assignment, current) ||
      !(await registry.active(assignment.id)) ||
      (peer && !trustedPeer(trust, peer)) ||
      (requireBinding && !trustedPeer(trust, certificate))
    ) {
      throw denied();
    }
    const now = Math.floor(Date.now() / 1000);
    const expires = Math.min(
      now + tokenLifetimeSeconds,
      payload.exp!,
      certificate ? Math.floor(certificate.until / 1000) : Infinity,
    );
    if (expires <= now) {
      throw denied();
    }
    const token = await new SignJWT({
      installation_id: installationId,
      assignment_id: assignment.id,
      ...(certificate && { cnf: { "x5t#S256": certificate.fingerprint } }),
    })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuer(origin)
      .setAudience(origin)
      .setSubject(assignment.principalId)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(expires)
      .sign(trust.signer);
    return {
      access_token: token,
      issued_token_type: accessTokenType,
      token_type: "Bearer",
      expires_in: expires - now,
    };
  }

  async function verify(
    token: string,
    trust: WorkloadTrust,
    peer?: WorkloadPeer,
  ): Promise<AdmittedWorkload> {
    const { payload } = await jwtVerify(token, trust.publicKey, {
      algorithms: ["ES256"],
      typ: "at+jwt",
      issuer: origin,
      audience: origin,
      requiredClaims: ["sub", "exp", "iat", "assignment_id", "installation_id"],
      maxTokenAge: tokenLifetimeSeconds,
    }).catch(() => {
      throw denied();
    });
    if (payload.installation_id !== installationId || payload.aud !== origin) {
      throw denied();
    }
    const assignment = await active(payload.assignment_id);
    if (payload.sub !== assignment.principalId || payload.exp! <= Date.now() / 1000) {
      throw denied();
    }
    const bound = payload.cnf !== undefined;
    if (bound || requireBinding) {
      if (
        !peer ||
        !trustedPeer(trust, peer) ||
        peer.spiffeId !== apiCaller(assignment) ||
        !isDeepStrictEqual(payload.cnf, { "x5t#S256": peer.fingerprint })
      ) {
        throw denied();
      }
    }
    return {
      method: "agent_workload",
      decisionId: randomUUID(),
      admittedScope: { installationId, namespaceId: assignment.namespaceId },
      externalIdentity: { issuer: origin, subject: assignment.principalId },
      workload: {
        agentId: assignment.agentId,
        revisionId: assignment.revisionId,
        assignmentId: assignment.id,
        spiffeId: assignment.workloadSpiffeId,
        ...(bound && peer && { callerSpiffeId: peer.spiffeId }),
      },
    };
  }
  return { exchange, verify };
}
