import assert from "node:assert/strict";
import { keycloakHost, keycloakTokenHost } from "../../scripts/ci/keycloak.ts";

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error("invalid Keycloak fixture URL");
  }
}

function keycloakOrigin(url: URL): string {
  assert.ok(
    url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "",
    "Keycloak fixture requests require HTTPS on port 443 without userinfo",
  );
  if (url.hostname === keycloakHost) {
    return `https://${keycloakHost}`;
  }
  if (url.hostname === keycloakTokenHost) {
    return `https://${keycloakTokenHost}`;
  }
  assert.fail("Keycloak fixture requests require a lane-owned host");
}

function realmName(value: string): string {
  assert.match(value, /^[A-Za-z0-9_-]+$/, "invalid Keycloak fixture realm");
  return value;
}

function parseIssuer(issuer: string): { origin: string; realm: string } {
  const url = parseUrl(issuer);
  const origin = keycloakOrigin(url);
  const match = /^\/realms\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
  assert.ok(match?.[1] && url.search === "" && url.hash === "", "invalid Keycloak fixture issuer");
  return { origin, realm: match[1] };
}

/** Credential-bearing fixture requests must stay on the prepared Keycloak server. */
export function keycloakIssuerOrigin(issuer: string): string {
  return parseIssuer(issuer).origin;
}

/** Keep caller-supplied paths inside one selected realm, including before URL normalization. */
export function keycloakAdminRequestUrl(issuer: string, path: string, realm?: string): string {
  const selected = parseIssuer(issuer);
  const targetRealm = realmName(realm ?? selected.realm);
  const pathname = path.split("?", 1)[0]!;
  assert.ok(
    (pathname === "" || /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(pathname)) &&
      [...path].every((character) => {
        const code = character.charCodeAt(0);
        return code > 0x20 && code !== 0x7f && character !== "\\" && character !== "#";
      }),
    "invalid Keycloak realm admin path",
  );
  return `${selected.origin}/admin/realms/${targetRealm}${path}`;
}

/** The alternate lane token host is allowed, but a different realm or endpoint is not. */
export function keycloakClientTokenUrl(issuer: string, tokenUrl: string, realm?: string): string {
  const selected = parseIssuer(issuer);
  const targetRealm = realmName(realm ?? selected.realm);
  const url = parseUrl(tokenUrl);
  const origin = keycloakOrigin(url);
  const pathname = `/realms/${targetRealm}/protocol/openid-connect/token`;
  assert.ok(
    url.pathname === pathname && url.search === "" && url.hash === "",
    "invalid Keycloak fixture token endpoint",
  );
  return `${origin}${pathname}`;
}
