import {
  bindingUsesHeader,
  revisionCredentialSourceSnapshot,
  type AgentRevision,
} from "@openclaw-enterprise/contracts";

// The revision pins the Source type. Only a static model binding with the PAT
// projection uses account routing without OAuth.
export function stagedCodexLogin(revision: Readonly<AgentRevision>) {
  const { harness, harnessAuth: auth, credentialDeployment } = revision;
  if (
    harness.id !== "codex" ||
    harness.mode !== "dedicated" ||
    auth.method !== "credential_source" ||
    !credentialDeployment
  ) {
    return undefined;
  }
  const snapshot = revisionCredentialSourceSnapshot(revision, auth.sourceId);
  if (snapshot?.sourceType === "oauth2-refresh-token") {
    return "chatgptAuthTokens";
  }
  if (
    snapshot?.sourceType === "static" &&
    credentialDeployment.bindings.some(
      (binding) =>
        binding.consumer.kind === "model" &&
        binding.consumer.providerId === "codex" &&
        binding.sourceRef.namespaceId === revision.namespaceId &&
        binding.sourceRef.id === auth.sourceId &&
        binding.projection.environment === "CODEX_ACCESS_TOKEN" &&
        bindingUsesHeader(binding, "authorization"),
    )
  ) {
    return "codex_pat";
  }
  return undefined;
}
