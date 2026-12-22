import { validRequestPath } from "./request-path.ts";

export const STANDARD_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
export type StandardHttpMethod = (typeof STANDARD_HTTP_METHODS)[number];

export function isStandardHttpMethod(value: unknown): value is StandardHttpMethod {
  return STANDARD_HTTP_METHODS.some((method) => method === value);
}

/** A destination that can receive a connected credential. */
export interface ConnectionEndpoint {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Omitted for plugin-defined requests only. */
  readonly methods?: readonly string[];
}

/** A single HTTP operation, not a Template policy. */
export interface HttpRequestDestination extends Omit<ConnectionEndpoint, "methods"> {
  readonly method: string;
}

/** Uppercase HTTP token syntax, bounded for credential request policy. */
export const explicitHttpMethodPattern = /^[!#$%&'*+.^_`|~0-9A-Z-]{1,16}$/;

/** Public metadata observed during MCP discovery. The administrator selects a subset. */
export interface McpAuthorizationMetadata {
  readonly serverUrl: string;
  readonly resource: string;
  readonly issuers: readonly string[];
  readonly resourceScopes?: readonly string[];
  readonly requestedScopes: readonly string[];
  readonly issuer?: string;
  readonly authorizationUrl?: string;
  readonly tokenUrl?: string;
  readonly revocationUrl?: string;
  readonly registrationUrl?: string;
  readonly authorizationResponseIssParameterSupported?: boolean;
  readonly supportedScopes?: readonly string[];
  readonly tokenEndpointAuthMethods?: readonly string[];
}

/** How an administrator configures OAuth, independent of where an Agent can use it. */
export interface OAuthTemplateMetadata {
  readonly grantType: "authorization_code";
  readonly setup: "manual" | "mcp_discovery";
  readonly issuer: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly revocationUrl?: string;
  /** Fixed scopes for manual Templates or a selection limit for MCP. An empty list sets no limit. */
  readonly scopes: readonly string[];
  readonly authorizationParameters: Readonly<Record<string, string>>;
  readonly mcp?: { readonly serverUrl: string; readonly resource: string };
  /** All MCP resources in a shared grant, including the first resource in mcp. */
  readonly mcpServers?: readonly {
    readonly serverUrl: string;
    readonly resource: string;
    readonly scopes: readonly string[];
    readonly requestedScopes: readonly string[];
  }[];
  readonly observed?: McpAuthorizationMetadata;
  /** Manual Templates choose the callback. MCP discovery derives it from issuer metadata. */
  readonly useSharedCallback: boolean;
  /** False when an administrator must save the settings before consent can start. */
  readonly configured: boolean;
  /** OCC supplies this for configured Templates when it has a public origin. */
  readonly redirectUri?: string;
}

interface TemplateBase {
  readonly destinations: readonly ConnectionEndpoint[];
}

export interface StaticTemplateSettings extends TemplateBase {
  readonly mode: "static";
}

export interface GcpWorkloadIdentityTemplateSettings extends TemplateBase {
  readonly mode: "gcp-workload-identity";
}

export interface OAuthTemplateSettings extends TemplateBase {
  readonly mode: "oauth";
  readonly oauthMetadata: OAuthTemplateMetadata;
}

export interface JwtBearerTemplateMetadata {
  readonly grantType: "jwt_bearer";
  readonly setup: "manual";
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  readonly audience: string;
  readonly subjectMode: "client" | "omit";
  readonly scopePlacement: "form" | "jwt";
}

export interface JwtBearerTemplateSettings extends TemplateBase {
  readonly mode: "oauth";
  readonly oauthMetadata: JwtBearerTemplateMetadata;
}

export type ConnectionTemplateSettings =
  | StaticTemplateSettings
  | GcpWorkloadIdentityTemplateSettings
  | OAuthTemplateSettings
  | JwtBearerTemplateSettings;

export function isAuthorizationCodeTemplate(
  template: ConnectionTemplateSettings,
): template is OAuthTemplateSettings {
  return template.mode === "oauth" && template.oauthMetadata.grantType === "authorization_code";
}

export function isJwtBearerTemplate(
  template: ConnectionTemplateSettings,
): template is JwtBearerTemplateSettings {
  return template.mode === "oauth" && template.oauthMetadata.grantType === "jwt_bearer";
}

interface VersionFields {
  readonly templateId: string;
  readonly version: number;
  readonly createdAt: string;
}

export type ConnectionTemplateVersion = ConnectionTemplateSettings & VersionFields;
export type JwtBearerConnectionTemplateVersion = JwtBearerTemplateSettings & VersionFields;
export type OAuthConnectionTemplateVersion = OAuthTemplateSettings & VersionFields;

/** Names and availability belong to the Template; credentials refer to versioned settings. */
export interface ConnectionTemplate {
  readonly id: string;
  readonly namespaceId?: string;
  readonly displayName: string;
  readonly current: Readonly<ConnectionTemplateVersion>;
  readonly createdAt: string;
}

const flowParameters = new Set([
  "resource",
  "client_secret",
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
]);

export function isFlowOwnedOAuthParameter(name: string): boolean {
  return flowParameters.has(name);
}

export class ConnectionTemplateValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.field = field;
    this.name = "ConnectionTemplateValidationError";
  }
}

/** Compare the issuer exactly. A saved token URL must survive transport parsing unchanged. */
export function validateOAuthUrl(
  field: "issuer" | "authorizationUrl" | "tokenUrl" | "revocationUrl",
  value: string,
): void {
  const parts =
    typeof value === "string" && value.length <= 2048
      ? /^https:\/\/[^/?#@\s\\]+(?:([/?])[^#\s\\]*)?$/.exec(value)
      : null;
  if (!parts || !URL.canParse(value) || (field === "issuer" && value.includes("?"))) {
    throw new ConnectionTemplateValidationError(
      field,
      `${field} must be a valid HTTPS URL without userinfo or a fragment${field === "issuer" ? " or query." : "."}`,
    );
  }
  const url = new URL(value);
  if (
    url.hostname.includes("*") ||
    url.port === "0" ||
    // Stored authorization URLs require a slash before any query.
    (field === "authorizationUrl" && parts[1] === "?") ||
    (field === "tokenUrl" && url.href !== value)
  ) {
    throw new ConnectionTemplateValidationError(
      field,
      "Use an exact HTTPS endpoint in its serialized URL form.",
    );
  }
}

export function validateConnectionTemplateAuthorization(
  values: Pick<
    OAuthTemplateMetadata,
    "issuer" | "authorizationUrl" | "tokenUrl" | "revocationUrl" | "authorizationParameters"
  >,
): void {
  for (const field of ["issuer", "authorizationUrl", "tokenUrl", "revocationUrl"] as const) {
    const value = values[field];
    if (value === undefined) {
      continue;
    }
    validateOAuthUrl(field, value);
  }
  const endpointParameters = new URL(values.authorizationUrl).searchParams;
  if ([...endpointParameters.keys()].some(isFlowOwnedOAuthParameter)) {
    throw new ConnectionTemplateValidationError(
      "authorizationUrl",
      "The authorization URL contains a parameter that the OAuth flow supplies.",
    );
  }
  if (
    Object.keys(values.authorizationParameters).some(
      (name) => isFlowOwnedOAuthParameter(name) || endpointParameters.has(name),
    )
  ) {
    throw new ConnectionTemplateValidationError(
      "authorizationParameters",
      "The template cannot override a parameter from the authorization URL or OAuth flow.",
    );
  }
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left === right ? 0 : 1;
}

function compareEndpoint(left: ConnectionEndpoint, right: ConnectionEndpoint): number {
  return (
    compareText(left.host, right.host) ||
    left.port - right.port ||
    compareText(left.path, right.path)
  );
}

const dnsHostPattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ipv4Pattern = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;

/** Accept a canonical lowercase multi-label DNS hostname (no IP literals, wildcards, or single-label hosts). */
export function isDirectTemplateDnsHost(host: string): boolean {
  return host.length <= 253 && dnsHostPattern.test(host);
}

/** A request for a direct credential Source: one DNS host, port 443 only and a standard HTTP method. */
export function isDirectCredentialSourceRequest(request: {
  readonly host: string;
  readonly ports: readonly { readonly from: number; readonly to: number }[];
  readonly requestPolicy?: { readonly type: string; readonly method: string };
}): boolean {
  const { host, ports, requestPolicy } = request;
  return (
    isDirectTemplateDnsHost(host) &&
    ports.length === 1 &&
    ports[0]?.from === 443 &&
    ports[0]?.to === 443 &&
    requestPolicy?.type === "http" &&
    isStandardHttpMethod(requestPolicy.method)
  );
}

/** Accept an exact DNS name or canonical RFC 1918 IPv4 address. */
export function isApprovedDestinationHost(host: string): boolean {
  if (isDirectTemplateDnsHost(host)) {
    return true;
  }
  if (host.length > 253 || !ipv4Pattern.test(host)) {
    return false;
  }
  const octets = host.split(".").map(Number);
  return (
    octets.every((octet) => octet <= 255) &&
    (octets[0] === 10 ||
      (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
      (octets[0] === 192 && octets[1] === 168))
  );
}

function validEndpoint(port: number, path: string): boolean {
  return (
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    path.length <= 512 &&
    /^\/[!-~]*$/.test(path) &&
    !/[?#\\]/.test(path)
  );
}

type DestinationProfile = "static" | "gcp-workload-identity" | OAuthTemplateMetadata["setup"];

function requiresExplicitMethods(profile: DestinationProfile): boolean {
  return profile === "static" || profile === "gcp-workload-identity";
}

function normalizeEndpointMethods(
  methods: readonly string[] | undefined,
  profile: DestinationProfile,
): readonly string[] | undefined {
  if (methods === undefined && !requiresExplicitMethods(profile)) {
    return;
  }
  if (!Array.isArray(methods) || !methods.length || profile === "mcp_discovery") {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Specify HTTP methods unless OAuth uses MCP discovery.",
    );
  }
  if (requiresExplicitMethods(profile)) {
    if (
      !Array.from(methods).every(
        (method) => typeof method === "string" && explicitHttpMethodPattern.test(method),
      )
    ) {
      throw new ConnectionTemplateValidationError("destinations", "Use uppercase HTTP methods.");
    }
    return [...new Set<string>(methods)].sort();
  }
  if (!Array.from(methods).every(isStandardHttpMethod)) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Choose one or more standard uppercase HTTP methods (GET, POST, PUT, PATCH, DELETE, HEAD).",
    );
  }
  return STANDARD_HTTP_METHODS.filter((method) => methods.includes(method));
}

/** Save exact HTTPS routes in a stable order regardless of editor row order or omitted defaults. */
export function normalizeConnectionDestinations(
  rows: readonly {
    readonly host: string;
    readonly port?: number;
    readonly path?: string;
    readonly methods?: readonly string[];
  }[],
  profile: DestinationProfile = "manual",
): ConnectionEndpoint[] {
  if (!rows.length) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Choose at least one HTTPS destination.",
    );
  }
  const explicit = requiresExplicitMethods(profile);
  const destinations: ConnectionEndpoint[] = rows
    .map((row) => {
      const host = row.host.toLowerCase();
      const { port = 443, path = "/**" } = row;
      const validHost = explicit ? isApprovedDestinationHost(host) : isDirectTemplateDnsHost(host);
      if (
        !validHost ||
        !validEndpoint(port, path) ||
        (explicit && (row.port === undefined || row.path === undefined))
      ) {
        throw new ConnectionTemplateValidationError(
          "destinations",
          "Choose a valid host, HTTPS port and request path for each destination.",
        );
      }
      const methods = normalizeEndpointMethods(row.methods, profile);
      if (methods && !validRequestPath(path, true)) {
        throw new ConnectionTemplateValidationError(
          "destinations",
          "Destinations with HTTP methods require a canonical request path.",
        );
      }
      return { host, port, path, ...(methods && { methods }) };
    })
    .sort(compareEndpoint);
  const unique: ConnectionEndpoint[] = [];
  for (const row of destinations) {
    const previous = unique[unique.length - 1];
    if (previous !== undefined && compareEndpoint(row, previous) === 0) {
      if (!sameMethods(row.methods, previous.methods)) {
        throw new ConnectionTemplateValidationError(
          "destinations",
          "Combine HTTP methods on a single destination entry for each host, port and path.",
        );
      }
      continue;
    }
    unique.push(row);
  }
  if (explicit && unique.reduce((count, row) => count + (row.methods?.length ?? 0), 0) > 128) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Choose at most 128 HTTP requests.",
    );
  }
  return unique;
}

/** The in-memory repository mirrors the persisted version's nonempty, canonical destination set. */
export function validateConnectionTemplateDestinations(values: ConnectionTemplateSettings): void {
  const { destinations } = values;
  const profile = values.mode === "oauth" ? values.oauthMetadata.setup : values.mode;
  const canonical = normalizeConnectionDestinations(destinations, profile);
  if (
    !sameDestinations(destinations, canonical) ||
    (values.mode === "oauth" &&
      values.oauthMetadata.setup === "mcp_discovery" &&
      canonical.length !== (values.oauthMetadata.mcpServers?.length ?? 1))
  ) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "The saved destinations must be canonical. An MCP template requires one destination per server.",
    );
  }
}

function sameMethods(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return left.length === right.length && left.every((method, index) => method === right[index]);
}

function sameDestinations(
  left: readonly ConnectionEndpoint[],
  right: readonly ConnectionEndpoint[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (row, index) =>
        compareEndpoint(row, right[index]!) === 0 &&
        sameMethods(row.methods, right[index]!.methods),
    )
  );
}

/** True when `next` changes settings that require a new template version. */
export function connectionValuesChanged(
  saved: Readonly<ConnectionTemplateSettings>,
  proposed: Readonly<ConnectionTemplateSettings>,
): boolean {
  if (!sameDestinations(saved.destinations, proposed.destinations)) {
    return true;
  }
  switch (saved.mode) {
    case "static":
    case "gcp-workload-identity":
      return proposed.mode !== saved.mode;
    case "oauth":
      return (
        proposed.mode !== "oauth" ||
        oauthSettingsChanged(saved.oauthMetadata, proposed.oauthMetadata)
      );
  }
}

function oauthSettingsChanged(
  current: OAuthTemplateMetadata | JwtBearerTemplateMetadata,
  next: OAuthTemplateMetadata | JwtBearerTemplateMetadata,
): boolean {
  if (
    current.tokenUrl !== next.tokenUrl ||
    current.scopes.length !== next.scopes.length ||
    current.scopes.some((scope, index) => scope !== next.scopes[index])
  ) {
    return true;
  }
  if (current.grantType === "jwt_bearer") {
    return (
      next.grantType !== "jwt_bearer" ||
      current.audience !== next.audience ||
      current.subjectMode !== next.subjectMode ||
      current.scopePlacement !== next.scopePlacement
    );
  }
  return (
    next.grantType !== "authorization_code" ||
    current.setup !== next.setup ||
    current.mcpServers?.length !== next.mcpServers?.length ||
    current.mcpServers?.some((row, i) => {
      const other = next.mcpServers?.[i];
      return (
        !other ||
        row.serverUrl !== other.serverUrl ||
        row.resource !== other.resource ||
        row.scopes.join(" ") !== other.scopes.join(" ") ||
        row.requestedScopes.join(" ") !== other.requestedScopes.join(" ")
      );
    }) === true ||
    current.mcp?.serverUrl !== next.mcp?.serverUrl ||
    current.mcp?.resource !== next.mcp?.resource ||
    current.issuer !== next.issuer ||
    current.authorizationUrl !== next.authorizationUrl ||
    current.revocationUrl !== next.revocationUrl ||
    current.configured !== next.configured ||
    current.useSharedCallback !== next.useSharedCallback ||
    current.observed?.tokenEndpointAuthMethods?.join(",") !==
      next.observed?.tokenEndpointAuthMethods?.join(",") ||
    !sameParameters(current.authorizationParameters, next.authorizationParameters)
  );
}

function sameParameters(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
  );
}
