import type { ScimGroupAllowlist, ScimGroupPin } from "@openclaw-enterprise/occ";
import { domainToASCII } from "node:url";
import { parse as parseDomain } from "tldts";
import {
  asRecord,
  ipv4HostRewritten,
  isNonEmptyString,
  stripUrlEdges,
  writtenUrlHost,
  writtenUserinfo,
} from "@openclaw-enterprise/utils";

// Kept apart from index.ts so callers can check auth configuration and name the issuer
// without loading Better Auth (the initialization Job's already-bootstrapped path).
export const OCC_BETTER_AUTH_ISSUER_PREFIX = "occ:installation:";

/** Check the shared auth requirement before startup opens or changes persistent state. */
export function validateAuthSecret(secret: string): void {
  if (!isNonEmptyString(secret) || secret.length < 32) {
    throw new Error("OCC_AUTH_SECRET must contain at least 256 bits of secret material.");
  }
}

export function betterAuthIssuer(installationId: string): string {
  if (!isNonEmptyString(installationId)) {
    throw new Error("Better Auth issuer requires an Installation.");
  }
  return `${OCC_BETTER_AUTH_ISSUER_PREFIX}${installationId}:better-auth`;
}

/** A bare hostname must parse and must not dial a different IPv4 address. */
export function rewrittenIpv4Hostname(hostname: string): boolean {
  const parsed = URL.parse(`http://${hostname}`);
  return parsed === null || ipv4HostRewritten(parsed, hostname);
}

export function refuseRewrittenIpv4Host(setting: string, raw: string, parsed: URL): void {
  if (!ipv4HostRewritten(parsed, writtenUrlHost(stripUrlEdges(raw)))) {
    return;
  }
  throw new Error(
    `${setting} IPv4 host must be four decimal octets from 0 to 255 with no leading zeros; other spellings parse as a different address.`,
  );
}

export function refuseWrittenUserinfo(setting: string, raw: string): void {
  if (writtenUserinfo(raw)) {
    throw new Error(`${setting} must not contain user info or an @ before the host.`);
  }
}

// A bare ? or # (https://host? or https://host#) parses to an empty search or hash, but it
// survives serialization (https://host/?), so Better Auth's base would become
// https://host/?/auth and every /auth route would 404. Refuse it like any query or fragment.
export function validHttpBaseURL(value: string): boolean {
  if (/[?#]/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      parsed.pathname === "/" &&
      parsed.search.length === 0 &&
      parsed.hash.length === 0
    );
  } catch {
    return false;
  }
}

function validDirectoryText(value: unknown): value is string {
  return isNonEmptyString(value) && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function isScimGroupName(value: unknown): value is string {
  return validDirectoryText(value) && [...value].length <= 200;
}

function parseGroupAllowlist(raw: string): ScimGroupAllowlist {
  const invalid = new Error(
    "OCC_SCIM_GROUP_ALLOWLIST requires a JSON array of unique Group names or displayName and externalId pairs.",
  );
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    throw invalid;
  }
  if (!Array.isArray(entries)) {
    throw invalid;
  }
  const allowed = new Map<string, ScimGroupPin | null>();
  for (const entry of entries) {
    const pin = asRecord(entry);
    const name = pin ? pin.displayName : entry;
    if (!isScimGroupName(name) || allowed.has(name.trim())) {
      throw invalid;
    }
    if (!pin) {
      allowed.set(name.trim(), null);
    } else {
      if (
        Object.keys(pin).some(
          (key) => !["displayName", "externalId", "allowRemovalsWithoutExternalId"].includes(key),
        ) ||
        (pin.allowRemovalsWithoutExternalId !== undefined &&
          typeof pin.allowRemovalsWithoutExternalId !== "boolean") ||
        !validDirectoryText(pin.externalId) ||
        pin.externalId.length > 255
      ) {
        throw invalid;
      }
      allowed.set(name.trim(), {
        externalId: pin.externalId,
        allowRemovalsWithoutExternalId: pin.allowRemovalsWithoutExternalId === true,
      });
    }
  }
  return allowed;
}

export function scimOperatorSettings(env: Readonly<NodeJS.ProcessEnv>) {
  const {
    OCC_SCIM_SOURCE: source,
    OCC_SCIM_BASE_URL: base,
    OCC_SCIM_GROUP_ALLOWLIST: groups,
  } = env;
  validateScimBaseURL(base);
  if (groups !== undefined && !source) {
    throw new Error("OCC_SCIM_GROUP_ALLOWLIST requires OCC_SCIM_SOURCE.");
  }
  return {
    ...(source === undefined ? {} : { scimSource: source }),
    ...(base === undefined ? {} : { scimBaseURL: base }),
    ...(groups === undefined ? {} : { scimGroupAllowlist: parseGroupAllowlist(groups) }),
  };
}

export function validateScimBaseURL(value: string | undefined): void {
  if (value === undefined) {
    return;
  }
  const url = URL.parse(value);
  // Comparing the original spelling also rejects empty user info, bare ? or #,
  // normalized dot segments, backslashes and rewritten hostnames.
  if (
    url?.protocol !== "https:" ||
    value !== url.origin + "/scim/v2" ||
    url.port === "0" ||
    url.hostname.length > 253 ||
    (!url.hostname.startsWith("[") &&
      !url.hostname
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
  ) {
    throw new Error("OCC_SCIM_BASE_URL must be a canonical HTTPS origin followed by /scim/v2.");
  }
}

const DEVELOPMENT_LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The development browser origin rule in docs/reference/settings/development.md. startApi
// refuses a development OCC_AUTH_BASE_URL that breaks it before startup does any other work, and
// createFastifyApp applies it again to the development browser origin it admits.
export const DEVELOPMENT_BROWSER_ORIGIN_RULE =
  "loopback HTTP(S) (localhost, 127.0.0.1 or [::1]) or an HTTPS localhost subdomain, written as an origin with no path, query, fragment or user info";

export function isDevelopmentBrowserOrigin(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  // URL.origin drops user info, a path (even "/"), a query, a fragment and a default port, so an
  // exact match admits only a value already written as an origin.
  if (parsed.origin !== value || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return false;
  }
  if (DEVELOPMENT_LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    return true;
  }
  const labels = parsed.hostname.split(".");
  return (
    parsed.protocol === "https:" &&
    labels.length > 1 &&
    labels.at(-1) === "localhost" &&
    labels.every((label) => label.length > 0)
  );
}

const SAFE_COOKIE_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normalizeSharedCookieDomain(domain: string | undefined): string | undefined {
  const trimmed = domain?.trim().replace(/^\./, "").replace(/\.$/, "");
  if (!isNonEmptyString(trimmed)) {
    return undefined;
  }
  const normalized = domainToASCII(trimmed).toLowerCase();
  if (!SAFE_COOKIE_DOMAIN.test(normalized)) {
    throw new Error("Shared session cookies require a valid DNS domain.");
  }
  const parsed = parseDomain(normalized, { allowPrivateDomains: true, validateHostname: true });
  if (parsed.isIp || parsed.domain === null || parsed.publicSuffix === normalized) {
    throw new Error(
      "Shared session cookies require a registrable DNS domain, not an IP or public suffix.",
    );
  }
  return normalized;
}

/** Derive the narrowest cookie scope shared by the Console and Agent hostnames. */
export function deriveSharedCookieDomain(baseURL: string, agentDomain: string | undefined): string {
  if (!validHttpBaseURL(baseURL) || new URL(baseURL).protocol !== "https:") {
    throw new Error("OCC_AUTH_BASE_URL must be an HTTPS origin for shared session cookies.");
  }
  const consoleDomain = normalizeSharedCookieDomain(new URL(baseURL).hostname);
  const normalizedAgentDomain = normalizeSharedCookieDomain(agentDomain);
  if (consoleDomain === undefined || normalizedAgentDomain === undefined) {
    throw new Error("OCC_AGENT_NATIVE_ADMIN_DOMAIN is required for shared session cookies.");
  }
  const consoleLabels = consoleDomain.split(".").reverse();
  const agentLabels = normalizedAgentDomain.split(".").reverse();
  const common: string[] = [];
  for (let index = 0; index < Math.min(consoleLabels.length, agentLabels.length); index += 1) {
    if (consoleLabels[index] !== agentLabels[index]) {
      break;
    }
    common.unshift(consoleLabels[index]!);
  }
  const domain = normalizeSharedCookieDomain(common.join("."));
  if (domain === undefined) {
    throw new Error("Console and Agent hostnames must share a registrable DNS domain.");
  }
  return domain;
}

export function hostnameMatchesSharedCookieDomain(hostname: string, domain: string): boolean {
  const normalizedHost = domainToASCII(hostname.trim().replace(/\.$/, "")).toLowerCase();
  return normalizedHost === domain || normalizedHost.endsWith(`.${domain}`);
}
