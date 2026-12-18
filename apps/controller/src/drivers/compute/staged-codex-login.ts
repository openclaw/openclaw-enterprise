import {
  bindingUsesHeader,
  revisionCredentialSourceSnapshot,
  type ExecutionAdmissionRevision,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";

// A connected provider still uses its API-key placeholder; TokenService renews
// the token behind it. Only a Codex account binding requires account routing.
export function stagedModelLogin(revision: ExecutionAdmissionRevision) {
  const { harness, harnessAuth: auth, credentialDeployment } = revision;
  if (!credentialDeployment || auth.method !== "credential_source") {
    return undefined;
  }
  const snapshot = revisionCredentialSourceSnapshot(revision, auth.sourceId);
  const binding = credentialDeployment.bindings.find(({ consumer }) => consumer.kind === "model");
  if (
    !snapshot ||
    binding?.consumer.kind !== "model" ||
    binding.sourceRef.id !== auth.sourceId ||
    ("namespaceId" in revision && binding.sourceRef.namespaceId !== revision.namespaceId) ||
    !bindingUsesHeader(
      binding,
      binding.consumer.providerId === "anthropic" ? "x-api-key" : "authorization",
    )
  ) {
    throw new DependencyUnavailableError("The staged model credential binding is invalid.");
  }
  const { providerId } = binding.consumer;
  const { environment } = binding.projection;
  if (
    providerId === "anthropic" &&
    (harness.id !== "openclaw" ||
      harness.mode !== "dedicated" ||
      snapshot.sourceType !== "static" ||
      snapshot.connectionTemplate !== undefined ||
      environment !== "ANTHROPIC_API_KEY")
  ) {
    throw new DependencyUnavailableError(
      "The model credential does not match the Anthropic preset.",
    );
  }
  if (environment === "CODEX_ACCESS_TOKEN") {
    if (
      harness.id !== "codex" ||
      harness.mode !== "dedicated" ||
      providerId !== "codex" ||
      harness.modelProviderId !== undefined ||
      snapshot.connectionTemplate !== undefined
    ) {
      throw new DependencyUnavailableError(
        "The model credential does not match Codex account login.",
      );
    }
    return {
      providerId,
      loginMode: snapshot.sourceType === "static" ? "codex_pat" : "chatgptAuthTokens",
    } as const;
  }
  if (
    (snapshot.sourceType === "oauth2-refresh-token" || harness.modelProviderId !== undefined) &&
    (!snapshot.connectionTemplate || !harness.modelProviderId || environment !== "OPENAI_API_KEY")
  ) {
    throw new DependencyUnavailableError("The model credential does not match the saved provider.");
  }
  return { providerId, loginMode: "api_key", environment } as const;
}

export function stagedCodexLogin(revision: ExecutionAdmissionRevision) {
  const mode = stagedModelLogin(revision)?.loginMode;
  return mode === "api_key" ? undefined : mode;
}
