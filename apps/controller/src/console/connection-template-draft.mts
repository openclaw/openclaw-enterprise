import type {
  CreateConnectionTemplateInput,
  StandardHttpMethod,
} from "@openclaw-enterprise/contracts";

export type TemplateDraft = CreateConnectionTemplateInput;
export type SharedMcpDraft = Extract<TemplateDraft, { oauthMetadata: { mcpServers: unknown } }>;
export function isSharedMcpDraft(draft: TemplateDraft): draft is SharedMcpDraft {
  return draft.mode === "oauth" && "mcpServers" in draft.oauthMetadata;
}
export const STANDARD_HTTP_METHODS: readonly StandardHttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
];

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function publicParameter(key: string) {
  return !/^(?:client_secret|access_token|refresh_token|api_key|password|id_token|token|secret|private_key)$/i.test(
    key,
  );
}

function endpoint(value: unknown) {
  if (typeof value !== "string" || !/^https:\/\/[^\s\\#]+$/.test(value) || !URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return !url.username && !url.password && [...url.searchParams.keys()].every(publicParameter);
}

// Only load settings the editor can represent. In particular, dropping an unknown method
// would leave the row unchecked and allow every method the plugin declares for this route.
function destination(value: unknown, requireMethods: boolean) {
  if (!record(value)) {
    return false;
  }
  const { host, port, path, methods, ...extra } = value;
  const validPort =
    typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
  const validPath = typeof path === "string" && /^\/\S*$/.test(path);
  if (Object.keys(extra).length || typeof host !== "string" || !host || /\s/.test(host)) {
    return false;
  }
  if (requireMethods) {
    return (
      validPort &&
      validPath &&
      Array.isArray(methods) &&
      methods.length > 0 &&
      methods.every(
        (method) => typeof method === "string" && /^[!#$%&'*+.^_\x60|~0-9A-Z-]{1,16}$/.test(method),
      )
    );
  }
  return (
    (port === undefined || validPort) &&
    (path === undefined || validPath) &&
    (methods === undefined ||
      (Array.isArray(methods) &&
        methods.length > 0 &&
        methods.every((m) => STANDARD_HTTP_METHODS.includes(m))))
  );
}

export function templateDraftProblem(value: unknown): string | undefined {
  if (!record(value)) {
    return "Provide a JSON object.";
  }
  const { displayName, mode, oauthMetadata, destinations, ...extra } = value;
  if (
    (mode !== "static" && mode !== "oauth" && mode !== "gcp-workload-identity") ||
    Object.keys(extra).length
  ) {
    return "Choose static, oauth or gcp-workload-identity. Remove credentials, namespaceId and other extra fields.";
  }
  if (typeof displayName !== "string" || !displayName.trim() || /[\r\n]/.test(displayName)) {
    return "Provide a template name in displayName.";
  }
  if (
    !(mode === "oauth" && record(oauthMetadata) && oauthMetadata.setup === "mcp_discovery") &&
    (!Array.isArray(destinations) ||
      !destinations.length ||
      !destinations.every((d) => destination(d, mode !== "oauth")))
  ) {
    return "Check the API destinations. Use a nonempty methods array for each static or Google workload identity destination.";
  }
  if (mode !== "oauth") {
    return "oauthMetadata" in value ? "Only OAuth templates accept oauthMetadata." : undefined;
  }
  if (!record(oauthMetadata)) {
    return "Provide oauthMetadata for an OAuth template.";
  }
  const { setup, grantType, scopes, authorizationParameters } = oauthMetadata;
  if (setup !== "manual" && setup !== "mcp_discovery") {
    return "Set OAuth setup to manual or mcp_discovery.";
  }
  const jwt = grantType === "jwt_bearer" && setup === "manual";
  if (!jwt && grantType !== "authorization_code") {
    return "Set grantType to authorization_code, or jwt_bearer for a manual service account.";
  }
  if (setup === "mcp_discovery" && "destinations" in value) {
    return "MCP destinations come from the selected servers.";
  }
  if (setup === "mcp_discovery" && "mcpServers" in oauthMetadata) {
    const { mcpServers, ...common } = oauthMetadata;
    if (
      !Array.isArray(mcpServers) ||
      mcpServers.length < 2 ||
      Object.keys(common).some(
        (key) => !["setup", "grantType", "issuer", "authorizationParameters"].includes(key),
      )
    ) {
      return "Use an MCP template with at least two servers and no extra fields.";
    }
    const seen = new Set<string>();
    for (const row of mcpServers) {
      if (
        !record(row) ||
        Object.keys(row).some((key) => key !== "serverUrl" && key !== "scopes") ||
        typeof row.serverUrl !== "string" ||
        seen.has(row.serverUrl) ||
        !Array.isArray(row.scopes) ||
        !row.scopes.length ||
        new Set(row.scopes).size !== row.scopes.length
      ) {
        return "Use a different serverUrl for each row. List each scope once per row.";
      }
      seen.add(row.serverUrl);
      const problem = templateDraftProblem({
        displayName,
        mode,
        oauthMetadata: { ...common, ...row },
      });
      if (problem) {
        return problem;
      }
    }
    return;
  }
  const fields = ["setup", "grantType", "scopes"];
  if (jwt) {
    fields.push("tokenUrl", "audience", "scopePlacement", "subjectMode");
  } else {
    fields.push("issuer", "authorizationParameters");
  }
  if (!jwt && setup === "manual") {
    fields.push("authorizationUrl", "tokenUrl", "revocationUrl", "useSharedCallback");
  }
  if (setup === "mcp_discovery") {
    fields.push("serverUrl");
  }
  if (Object.keys(oauthMetadata).some((key) => !fields.includes(key))) {
    return "Use only template settings. Remove credentials, namespaceId and other extra fields.";
  }

  if (
    !Array.isArray(scopes) ||
    !scopes.every((s) => typeof s === "string" && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(s))
  ) {
    return "Provide scopes as an array of individual OAuth scopes.";
  }
  if (jwt) {
    const { tokenUrl, audience, scopePlacement, subjectMode } = oauthMetadata;
    if (
      !endpoint(tokenUrl) ||
      typeof audience !== "string" ||
      !audience.trim() ||
      (scopePlacement !== "form" && scopePlacement !== "jwt") ||
      (subjectMode !== "client" && subjectMode !== "omit")
    ) {
      return "Check the JWT Bearer token URL, audience, scope placement and subject.";
    }
    return;
  }
  if (
    authorizationParameters !== undefined &&
    (!record(authorizationParameters) ||
      !Object.entries(authorizationParameters).every(
        ([key, v]) =>
          key &&
          publicParameter(key) &&
          !/[=\r\n]/.test(key) &&
          typeof v === "string" &&
          !/[\r\n]/.test(v),
      ))
  ) {
    return "Use only public authorization parameters with single-line names and string values.";
  }
  const urls =
    setup === "manual"
      ? [oauthMetadata.authorizationUrl, oauthMetadata.tokenUrl]
      : [oauthMetadata.serverUrl];
  if (oauthMetadata.revocationUrl !== undefined) {
    urls.push(oauthMetadata.revocationUrl);
  }
  if (!endpoint(oauthMetadata.issuer) || !urls.every(endpoint)) {
    return "Check the issuer and provider URLs. Use HTTPS URLs without credentials.";
  }
  if (
    oauthMetadata.useSharedCallback !== undefined &&
    typeof oauthMetadata.useSharedCallback !== "boolean"
  ) {
    return "Set useSharedCallback to true or false.";
  }
}
