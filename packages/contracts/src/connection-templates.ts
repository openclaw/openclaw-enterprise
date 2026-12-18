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
  readonly methods?: readonly StandardHttpMethod[];
}

/** An allowed HTTP request that can receive a static credential. */
export interface StaticKeyDestination extends Omit<ConnectionEndpoint, "methods"> {
  readonly method: string;
}

/** Uppercase HTTP token syntax, bounded for credential request policy. */
export const staticKeyHttpMethodPattern = /^[!#$%&'*+.^_`|~0-9A-Z-]{1,16}$/;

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

interface OAuthTemplateBase {
  readonly tokenUrl: string;
  /** Requested scopes for manual grants, or a selection limit for discovered MCP servers. */
  readonly scopes: readonly string[];
  readonly destinations: readonly ConnectionEndpoint[];
}

/** The grant selects browser consent; mode records how the endpoints were configured. */
export interface ConnectionTemplateValues extends OAuthTemplateBase {
  readonly grantType: "authorization_code";
  readonly mode: "manual" | "mcp_discovery";
  readonly issuer: string;
  readonly authorizationUrl: string;
  readonly revocationUrl?: string;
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
}

/** Service-to-service OAuth, without browser authorization or a callback. */
export interface JwtBearerTemplateValues extends OAuthTemplateBase {
  readonly type: "oauth2";
  readonly grantType: "jwt_bearer";
  readonly mode: "manual";
  readonly audience: string;
  readonly scopePlacement: "form" | "jwt";
  readonly subjectMode: "client" | "omit";
}

export type OAuthTemplateSettings = ConnectionTemplateValues | JwtBearerTemplateValues;

export interface StaticKeyTemplateValues {
  readonly grantType?: never;
  readonly mode: "static";
  readonly destinations: readonly StaticKeyDestination[];
}
export interface GcpWorkloadIdentityTemplateValues {
  readonly grantType?: never;
  readonly mode: "gcp-workload-identity";
  readonly destinations: readonly StaticKeyDestination[];
}
export type DestinationTemplateValues = StaticKeyTemplateValues | GcpWorkloadIdentityTemplateValues;
export type ConnectionTemplateSettings = OAuthTemplateSettings | DestinationTemplateValues;
export type ConnectionTemplateVersion =
  | OAuthConnectionTemplateVersion
  | ((DestinationTemplateValues | JwtBearerTemplateValues) & {
      readonly templateId: string;
      readonly version: number;
      readonly createdAt: string;
    });
export interface OAuthConnectionTemplateVersion extends ConnectionTemplateValues {
  /** OCC supplies the callback for a configured Template when it has a public origin. */
  readonly redirectUri?: string;
  readonly templateId: string;
  readonly version: number;
  readonly createdAt: string;
}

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
    ConnectionTemplateValues,
    "issuer" | "authorizationUrl" | "tokenUrl" | "revocationUrl" | "authorizationParameters"
  >,
): void {
  for (const field of ["issuer", "authorizationUrl", "tokenUrl"] as const) {
    validateOAuthUrl(field, values[field]);
  }
  if (values.revocationUrl !== undefined) {
    validateOAuthUrl("revocationUrl", values.revocationUrl);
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

function normalizeEndpointMethods(
  methods: readonly string[],
  allowMethods: boolean,
): StandardHttpMethod[] {
  if (!allowMethods) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "HTTP methods are supported only on manual OAuth connection templates.",
    );
  }
  if (
    !Array.isArray(methods) ||
    methods.length === 0 ||
    !Array.from(methods).every(isStandardHttpMethod)
  ) {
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
  options?: { readonly allowMethods?: boolean },
): ConnectionEndpoint[] {
  if (!rows.length) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Choose at least one HTTPS destination.",
    );
  }
  const allowMethods = options?.allowMethods ?? true;
  const destinations: ConnectionEndpoint[] = rows
    .map(({ host, port = 443, path = "/**", methods }) => {
      host = host.toLowerCase();
      if (host.length > 253 || !dnsHostPattern.test(host) || !validEndpoint(port, path)) {
        throw new ConnectionTemplateValidationError(
          "destinations",
          "Choose a DNS host, HTTPS port and request path for each destination.",
        );
      }
      if (methods !== undefined) {
        const normalizedMethods = normalizeEndpointMethods(methods, allowMethods);
        if (!validRequestPath(path, true)) {
          throw new ConnectionTemplateValidationError(
            "destinations",
            "Destinations with HTTP methods require a canonical request path.",
          );
        }
        return { host, port, path, methods: normalizedMethods };
      }
      return { host, port, path };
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
  return unique;
}

function compareStaticDestination(left: StaticKeyDestination, right: StaticKeyDestination): number {
  return compareEndpoint(left, right) || compareText(left.method, right.method);
}

/** Canonicalize the configured HTTP destination set, including each method. */
export function normalizeStaticKeyDestinations(
  rows: readonly StaticKeyDestination[],
): StaticKeyDestination[] {
  if (!rows.length || rows.length > 128) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "Choose 1 to 128 HTTP destinations.",
    );
  }
  const destinations = rows
    .map(({ host, port, path, method }) => {
      host = host.toLowerCase();
      if (
        !isApprovedDestinationHost(host) ||
        !validEndpoint(port, path) ||
        !validRequestPath(path, true) ||
        !staticKeyHttpMethodPattern.test(method)
      ) {
        throw new ConnectionTemplateValidationError(
          "destinations",
          "Choose an exact DNS host or private IPv4 address, port, request path and uppercase HTTP method for each destination.",
        );
      }
      return { host, port, path, method };
    })
    .sort(compareStaticDestination);
  return destinations.filter(
    (row, index) => index === 0 || compareStaticDestination(row, destinations[index - 1]!) !== 0,
  );
}

/** The in-memory repository mirrors the persisted version's nonempty, canonical destination set. */
export function validateConnectionTemplateDestinations(values: ConnectionTemplateSettings): void {
  if (!values.grantType) {
    const canonical = normalizeStaticKeyDestinations(values.destinations);
    if (
      values.destinations.length !== canonical.length ||
      values.destinations.some(
        (row, index) => compareStaticDestination(row, canonical[index]!) !== 0,
      )
    ) {
      throw new ConnectionTemplateValidationError(
        "destinations",
        "The saved destinations must be canonical.",
      );
    }
    return;
  }
  const canonical = normalizeConnectionDestinations(values.destinations, {
    allowMethods: values.mode === "manual",
  });
  if (
    !sameDestinations(values.destinations, canonical) ||
    (values.mode === "mcp_discovery" && canonical.length !== (values.mcpServers?.length ?? 1))
  ) {
    throw new ConnectionTemplateValidationError(
      "destinations",
      "The saved destinations must be canonical. An MCP template requires one destination per server.",
    );
  }
}

function sameMethods(
  left: readonly StandardHttpMethod[] | undefined,
  right: readonly StandardHttpMethod[] | undefined,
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
  current: Readonly<ConnectionTemplateSettings>,
  next: Readonly<ConnectionTemplateSettings>,
): boolean {
  if (!current.grantType || !next.grantType) {
    return (
      current.mode !== next.mode ||
      current.grantType !== undefined ||
      next.grantType !== undefined ||
      !sameStaticDestinations(current.destinations, next.destinations)
    );
  }
  if (current.grantType === "jwt_bearer" || next.grantType === "jwt_bearer") {
    return (
      current.grantType !== "jwt_bearer" ||
      next.grantType !== "jwt_bearer" ||
      current.tokenUrl !== next.tokenUrl ||
      current.audience !== next.audience ||
      current.scopePlacement !== next.scopePlacement ||
      current.subjectMode !== next.subjectMode ||
      current.scopes.join(" ") !== next.scopes.join(" ") ||
      !sameDestinations(current.destinations, next.destinations)
    );
  }
  return (
    current.mode !== next.mode ||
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
    current.tokenUrl !== next.tokenUrl ||
    current.revocationUrl !== next.revocationUrl ||
    current.configured !== next.configured ||
    current.useSharedCallback !== next.useSharedCallback ||
    current.observed?.tokenEndpointAuthMethods?.join(",") !==
      next.observed?.tokenEndpointAuthMethods?.join(",") ||
    !sameDestinations(current.destinations, next.destinations) ||
    current.scopes.length !== next.scopes.length ||
    current.scopes.some((scope, index) => scope !== next.scopes[index]) ||
    !sameParameters(current.authorizationParameters, next.authorizationParameters)
  );
}

function sameStaticDestinations(
  left: readonly StaticKeyDestination[],
  right: readonly StaticKeyDestination[],
): boolean {
  const canonicalLeft = normalizeStaticKeyDestinations(left);
  const canonicalRight = normalizeStaticKeyDestinations(right);
  return (
    canonicalLeft.length === canonicalRight.length &&
    canonicalLeft.every((row, index) => compareStaticDestination(row, canonicalRight[index]!) === 0)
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
