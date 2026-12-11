import { isDeepStrictEqual } from "node:util";
import {
  resolveInferenceGrant,
  type CredentialSource,
  type InferenceCredentialSource,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { ResourceStateConflictError } from "../errors.ts";
import type { StoredCredentialClient } from "../ports/credential-clients.ts";
import type { InferenceEnrollmentStep } from "../ports/credential-sources.ts";

type Enrollment = InferenceCredentialSource["enrollment"];

function reference(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function validEnrollment(enrollment: Enrollment): boolean {
  if (!enrollment) {
    return false;
  }
  const {
    actorId,
    backendId,
    storeIdentity,
    workspace,
    workspaceId,
    profileRequestId,
    providerRequestId,
    profileDispatched,
    providerDispatched,
    profile,
    provider,
    firstMint,
  } = enrollment;
  return (
    [
      actorId,
      backendId,
      storeIdentity,
      workspace,
      workspaceId,
      profileRequestId,
      providerRequestId,
    ].every(reference) &&
    requestId.test(profileRequestId) &&
    requestId.test(providerRequestId) &&
    profileRequestId !== providerRequestId &&
    typeof profileDispatched === "boolean" &&
    typeof providerDispatched === "boolean" &&
    (!providerDispatched || !!profile) &&
    (profile === undefined ||
      (profileDispatched &&
        reference(profile?.profileName) &&
        reference(profile?.profileVersion) &&
        Object.keys(profile).length === 2)) &&
    (provider === undefined ||
      (providerDispatched &&
        reference(provider?.providerId) &&
        reference(provider?.providerVersion) &&
        Object.keys(provider).length === 2)) &&
    (firstMint === undefined ||
      (!!provider &&
        Number.isSafeInteger(firstMint?.generation) &&
        firstMint.generation > 0 &&
        Number.isSafeInteger(firstMint.startedAtMs) &&
        firstMint.startedAtMs > 0 &&
        Number.isSafeInteger(firstMint.usableUntilMs) &&
        firstMint.usableUntilMs > firstMint.startedAtMs &&
        Object.keys(firstMint).length === 3)) &&
    Object.keys(enrollment).length ===
      9 + Number(!!profile) + Number(!!provider) + Number(!!firstMint)
  );
}

export function assertInferenceReservation(
  source: InferenceCredentialSource,
  client: StoredCredentialClient | undefined,
  template: Parameters<typeof resolveInferenceGrant>[2] | undefined,
  deployment: boolean,
): void {
  const { enrollment, grant } = source;
  if (
    deployment ||
    source.state !== "registering" ||
    source.backendRef !== undefined ||
    !validEnrollment(enrollment) ||
    enrollment.profileDispatched ||
    !grant ||
    grant.namespaceId !== source.namespaceId ||
    grant.templateId !== source.connectionTemplateId ||
    grant.credentialClientId !== source.credentialClientId ||
    !client ||
    client.tokenServiceInstanceId !== source.tokenServiceInstanceId ||
    !template ||
    !isDeepStrictEqual(resolveInferenceGrant(grant, client, template), grant)
  ) {
    throw new ResourceStateConflictError("The inference Source reservation is invalid.");
  }
}

function advance(enrollment: Enrollment, step: InferenceEnrollmentStep): Enrollment | undefined {
  switch (step.kind) {
    case "confirm-exchange":
      return { ...enrollment, firstMint: step.exchange };
    case "dispatch-profile":
      return enrollment.profileDispatched ? undefined : { ...enrollment, profileDispatched: true };
    case "confirm-profile": {
      const profile = { profileName: step.profileName, profileVersion: step.profileVersion };
      if (
        !enrollment.profileDispatched ||
        (enrollment.profile && !isDeepStrictEqual(enrollment.profile, profile))
      ) {
        return undefined;
      }
      return { ...enrollment, profile };
    }
    case "dispatch-provider":
      return !enrollment.profile || enrollment.providerDispatched
        ? undefined
        : { ...enrollment, providerDispatched: true };
    case "confirm-provider": {
      const provider = { providerId: step.providerId, providerVersion: step.providerVersion };
      if (
        !enrollment.providerDispatched ||
        (enrollment.provider && !isDeepStrictEqual(enrollment.provider, provider))
      ) {
        return undefined;
      }
      return { ...enrollment, provider };
    }
  }
}

/** Only the winning dispatch may call the backend. Exact receipt replay never dispatches. */
export function nextInferenceEnrollment(
  current: CredentialSource | undefined,
  expected: InferenceCredentialSource,
  step: InferenceEnrollmentStep,
): InferenceCredentialSource | undefined {
  if (
    current?.type !== "oauth2-client-credentials" ||
    current.state !== "registering" ||
    !validEnrollment(expected.enrollment)
  ) {
    return undefined;
  }
  const enrollment = advance(expected.enrollment, step);
  if (!enrollment || !validEnrollment(enrollment)) {
    return undefined;
  }
  if (step.kind === "confirm-exchange") {
    const now = Date.now();
    if (
      !isDeepStrictEqual(current, expected) ||
      !(step.exchange.startedAtMs >= Date.parse(current.createdAt)) ||
      step.exchange.startedAtMs > now ||
      step.exchange.usableUntilMs <= now
    ) {
      return undefined;
    }
    return immutableCopy({ ...current, state: "ready", enrollment });
  }
  const next = { ...expected, enrollment };
  if (
    (step.kind === "confirm-profile" || step.kind === "confirm-provider") &&
    isDeepStrictEqual(current, next)
  ) {
    return current;
  }
  return isDeepStrictEqual(current, expected) ? immutableCopy(next) : undefined;
}
