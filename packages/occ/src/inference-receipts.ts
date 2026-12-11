import type { InferenceCredentialSource } from "@openclaw-enterprise/contracts";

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
