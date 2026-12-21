import type {
  CredentialSource,
  CredentialSourceReference,
  CredentialSourceState,
} from "@openclaw-enterprise/contracts";
import { responseFields } from "./api-client.mjs";

export type CredentialSourceSummary = {
  id: string;
  namespaceId: string;
  name: string;
  type: CredentialSource["type"];
  state: CredentialSourceState;
  createdAt: string;
  ref: CredentialSourceReference;
  connectionTemplateId?: string;
  serviceAccountEmail?: string;
  modelPreset?: "openai" | "codex-pat";
  repositoryToken?: true;
  oauthConsentKind?: "builtin_codex" | "connection_template";
  oauthIssuer?: string;
  reconnectRequired?: true;
  /** From the list: the server accepts this Source as a direct API credential. */
  directCapable?: true;
};

/** Keep only the public fields the Console needs, and require the exact Namespace identity. */
export function readCredentialSourceMetadata(
  value: unknown,
  namespaceId: string,
): CredentialSourceSummary | null {
  const data = responseFields(value);
  const ref = responseFields(data.ref);
  const { state } = data;
  if (state !== "ready" && state !== "registering" && state !== "deleting") {
    return null;
  }
  if (
    typeof data.id !== "string" ||
    !data.id ||
    data.namespaceId !== namespaceId ||
    typeof data.name !== "string" ||
    !data.name ||
    (data.type !== "static" &&
      data.type !== "gcp-workload-identity" &&
      data.type !== "oauth2-refresh-token" &&
      data.type !== "github-app-installation") ||
    Object.hasOwn(data, "ownerCapability") ||
    (data.type === "static" && state === "registering") ||
    typeof data.createdAt !== "string" ||
    !data.createdAt ||
    ref.kind !== "credential_source" ||
    ref.id !== data.id ||
    ref.namespaceId !== namespaceId ||
    Object.keys(ref).length !== 3 ||
    (data.connectionTemplateId !== undefined &&
      (typeof data.connectionTemplateId !== "string" || !data.connectionTemplateId))
  ) {
    return null;
  }
  const preset = data.type === "static" ? responseFields(data.config).provider_preset : undefined;
  const consent = data.type === "oauth2-refresh-token" ? responseFields(data.consent) : undefined;
  const consentKind = consent?.kind;
  const oauthIssuer =
    typeof consent?.issuer === "string" && consent.issuer.trim()
      ? consent.issuer.trim()
      : undefined;
  const refresh = responseFields(responseFields(data.status).refresh);
  const reconnectRequired =
    data.type === "oauth2-refresh-token" &&
    state === "ready" &&
    refresh.recoveryAction === "reauthorize";
  return {
    id: data.id,
    namespaceId,
    name: data.name,
    type: data.type,
    ...(data.type === "gcp-workload-identity" &&
      typeof data.serviceAccountEmail === "string" && {
        serviceAccountEmail: data.serviceAccountEmail,
      }),
    state,
    ...(reconnectRequired ? { reconnectRequired: true as const } : {}),
    createdAt: data.createdAt,
    ref: { kind: "credential_source", namespaceId, id: data.id },
    ...(typeof data.connectionTemplateId === "string"
      ? { connectionTemplateId: data.connectionTemplateId }
      : {}),
    ...(preset === "openai" || preset === "codex-pat" ? { modelPreset: preset } : {}),
    ...(preset === "github" && { repositoryToken: true as const }),
    ...(consentKind === "builtin_codex" || consentKind === "connection_template"
      ? { oauthConsentKind: consentKind }
      : {}),
    ...(oauthIssuer ? { oauthIssuer } : {}),
    ...(data.directCapable === true ? { directCapable: true as const } : {}),
  };
}
