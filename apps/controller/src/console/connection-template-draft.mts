import type {
  CreateConnectionTemplateBody,
  StandardHttpMethod,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";

export type TemplateDraft = Static<typeof CreateConnectionTemplateBody>;
export type SharedMcpDraft = Extract<TemplateDraft, { mcpServers: unknown }>;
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
function destination(value: unknown, singleMethod: boolean) {
  if (!record(value)) {
    return false;
  }
  const { host, port, path, method, methods, ...extra } = value;
  const validPort =
    typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
  const validPath = typeof path === "string" && /^\/\S*$/.test(path);
  if (Object.keys(extra).length || typeof host !== "string" || !host || /\s/.test(host)) {
    return false;
  }
  if (singleMethod) {
    return (
      validPort &&
      validPath &&
      methods === undefined &&
      typeof method === "string" &&
      /^[!#$%&'*+.^_\x60|~0-9A-Z-]{1,16}$/.test(method)
    );
  }
  return (
    (port === undefined || validPort) &&
    (path === undefined || validPath) &&
    method === undefined &&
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
  const { displayName, mode, destinations, scopes, authorizationParameters } = value;
  if (
    mode !== "manual" &&
    mode !== "mcp_discovery" &&
    mode !== "static" &&
    mode !== "gcp-workload-identity"
  ) {
    return "Set mode to manual, mcp_discovery, static or gcp-workload-identity.";
  }
  const oauth = mode === "manual" || mode === "mcp_discovery";
  const jwtBearer = mode === "manual" && value.grantType === "jwt_bearer";
  const browser = oauth && value.grantType === "authorization_code";
  if (oauth && !browser && !jwtBearer) {
    return "Select authorization_code, or jwt_bearer for a manual service account.";
  }
  if (mode === "mcp_discovery" && "mcpServers" in value) {
    const { mcpServers, ...common } = value;
    if (
      !Array.isArray(mcpServers) ||
      mcpServers.length < 2 ||
      Object.keys(common).some(
        (key) =>
          !["displayName", "mode", "grantType", "issuer", "authorizationParameters"].includes(key),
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
      const problem = templateDraftProblem({ ...common, ...row });
      if (problem) {
        return problem;
      }
    }
    return;
  }
  const fields = ["displayName", "mode"];
  if (jwtBearer) {
    fields.push(
      "scopes",
      "grantType",
      "type",
      "tokenUrl",
      "scopePlacement",
      "subjectMode",
      "audience",
    );
  } else if (browser) {
    fields.push("grantType", "scopes", "issuer", "authorizationParameters");
  }
  if (mode === "manual" && browser) {
    fields.push("authorizationUrl", "tokenUrl", "revocationUrl", "useSharedCallback");
  }
  fields.push(mode === "mcp_discovery" ? "serverUrl" : "destinations");
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    return "Use only template settings. Remove credentials, namespaceId and other extra fields.";
  }
  if (typeof displayName !== "string" || !displayName.trim() || /[\r\n]/.test(displayName)) {
    return "Provide a template name in displayName.";
  }
  if (
    mode !== "mcp_discovery" &&
    (!Array.isArray(destinations) ||
      !destinations.length ||
      !destinations.every((d) => destination(d, !oauth)))
  ) {
    return "Check the API destinations. Use method for static and workload identity templates and methods for manual OAuth templates.";
  }
  if (!oauth) {
    return;
  }
  if (
    !Array.isArray(scopes) ||
    !scopes.every((s) => typeof s === "string" && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(s))
  ) {
    return "Provide scopes as an array of individual OAuth scopes.";
  }
  if (jwtBearer) {
    if (
      value.type !== "oauth2" ||
      !endpoint(value.tokenUrl) ||
      typeof value.audience !== "string" ||
      !value.audience.trim() ||
      (value.scopePlacement !== "form" && value.scopePlacement !== "jwt") ||
      (value.subjectMode !== "client" && value.subjectMode !== "omit")
    ) {
      return "Check the OAuth JWT Bearer token URL, audience, scope placement and subject.";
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
  const urls = mode === "manual" ? [value.authorizationUrl, value.tokenUrl] : [value.serverUrl];
  if (value.revocationUrl !== undefined) {
    urls.push(value.revocationUrl);
  }
  if (!endpoint(value.issuer) || !urls.every(endpoint)) {
    return "Check the issuer and provider URLs. Use HTTPS URLs without credentials.";
  }
  if (value.useSharedCallback !== undefined && typeof value.useSharedCallback !== "boolean") {
    return "Set useSharedCallback to true or false.";
  }
}
