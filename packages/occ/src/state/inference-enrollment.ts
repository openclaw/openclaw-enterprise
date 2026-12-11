import { isDeepStrictEqual } from "node:util";
import {
  resolveInferenceGrant,
  type CredentialSource,
  type InferenceCredentialSource,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { ResourceStateConflictError } from "../errors.ts";
import { validEnrollment } from "../inference-receipts.ts";
import type { StoredCredentialClient } from "../ports/credential-clients.ts";
import type { InferenceEnrollmentStep } from "../ports/credential-sources.ts";

type Enrollment = InferenceCredentialSource["enrollment"];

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
