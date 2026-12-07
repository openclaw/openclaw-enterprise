import assert from "node:assert/strict";
import { keycloakHost, keycloakTokenHost } from "../../scripts/ci/keycloak.ts";

// Read the original path. URL would resolve literal and encoded parent segments first.
function parseFixtureUrl(value: string) {
  const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/.*)$/i.exec(value);
  assert.ok(match?.[1] && match[2], "invalid Keycloak fixture URL");
  return { host: match[1].toLowerCase(), path: match[2] };
}

/** Keycloak advertises one issuer host even when the token request uses the lane alias. */
export function parseKeycloakIssuer(issuer: string) {
  const { host, path } = parseFixtureUrl(issuer);
  const match = /^\/realms\/([A-Za-z0-9_-]+)\/?$/.exec(path);
  assert.ok(host === keycloakHost && match?.[1], "invalid Keycloak fixture issuer");
  return { origin: `https://${keycloakHost}`, realm: match[1] };
}

/** Keep caller-supplied paths inside the issuer realm before URL normalization. */
export function keycloakAdminRequestUrl(issuer: string, path: string): string {
  const { origin, realm } = parseKeycloakIssuer(issuer);
  const pathname = path.split("?", 1)[0]!;
  assert.ok(
    (pathname === "" || /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(pathname)) &&
      [...path].every((character) => {
        const code = character.charCodeAt(0);
        return code > 0x20 && code !== 0x7f && character !== "\\" && character !== "#";
      }),
    "invalid Keycloak realm admin path",
  );
  return `${origin}/admin/realms/${realm}${path}`;
}

/** Rebuild the credential destination from the lane hosts and the checked issuer realm. */
export function keycloakClientTokenUrl(issuer: string, tokenUrl: string): string {
  const { origin, realm } = parseKeycloakIssuer(issuer);
  const { host, path } = parseFixtureUrl(tokenUrl);
  const endpoint = `/realms/${realm}/protocol/openid-connect/token`;
  assert.ok(
    (host === keycloakHost || host === keycloakTokenHost) && path === endpoint,
    "invalid Keycloak fixture token endpoint",
  );
  return host === keycloakHost ? `${origin}${endpoint}` : `https://${keycloakTokenHost}${endpoint}`;
}
