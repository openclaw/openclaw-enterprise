import type { InferenceClient } from "./credential-clients.ts";

export type InferenceIssuerSettings = {
  readonly kind: "entra-public-cloud";
  readonly tenantId: string;
};

type Settings = Readonly<Record<string, unknown>> & { readonly kind: string };
type Authority = Pick<
  InferenceClient,
  "issuerProfile" | "issuer" | "clientId" | "allowedTokenUrls" | "tokenEndpointAuthMethod"
>;

interface IssuerProfile {
  readonly kind: string;
  resolve(
    settings: Settings,
    clientId: string,
  ):
    | (Pick<Authority, "issuer" | "clientId" | "tokenEndpointAuthMethod"> & { tokenUrl: string })
    | undefined;
  fromIssuer(issuer: string): Settings | undefined;
}

/** A profile supplies one exact recipient. No discovery, fallback or URL supplied by the caller. */
export function createInferenceIssuerCatalog(profiles: readonly IssuerProfile[]) {
  const approved = new Map(profiles.map((profile) => [profile.kind, profile]));
  if (approved.size !== profiles.length) {
    throw new Error("Duplicate inference issuer profile.");
  }

  function resolve(settings: Settings, clientId: string): Authority | undefined {
    const profile = approved.get(settings?.kind);
    const identity = profile?.resolve(settings, clientId);
    if (!profile || !identity) {
      return undefined;
    }
    const endpoint = URL.parse(identity.tokenUrl);
    if (
      !endpoint ||
      endpoint.protocol !== "https:" ||
      endpoint.href !== identity.tokenUrl ||
      endpoint.username ||
      endpoint.password ||
      /[?#]/u.test(identity.tokenUrl)
    ) {
      return undefined;
    }
    return {
      issuerProfile: profile.kind,
      issuer: identity.issuer,
      clientId: identity.clientId,
      allowedTokenUrls: [identity.tokenUrl],
      tokenEndpointAuthMethod: identity.tokenEndpointAuthMethod,
    };
  }

  function matches(client: Authority): boolean {
    const settings = approved.get(client.issuerProfile)?.fromIssuer(client.issuer);
    const expected = settings && resolve(settings, client.clientId);
    return (
      expected !== undefined &&
      expected.issuerProfile === client.issuerProfile &&
      expected.issuer === client.issuer &&
      expected.clientId === client.clientId &&
      expected.tokenEndpointAuthMethod === client.tokenEndpointAuthMethod &&
      Array.isArray(client.allowedTokenUrls) &&
      client.allowedTokenUrls.length === 1 &&
      client.allowedTokenUrls[0] === expected.allowedTokenUrls[0]
    );
  }

  return { resolve, matches };
}

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const entraPublicCloud: IssuerProfile = {
  kind: "entra-public-cloud",
  resolve(settings, clientId) {
    const { tenantId } = settings;
    if (
      Object.keys(settings).length !== 2 ||
      typeof tenantId !== "string" ||
      typeof clientId !== "string" ||
      !guid.test(tenantId) ||
      !guid.test(clientId)
    ) {
      return undefined;
    }
    const tenant = "https://login.microsoftonline.com/" + tenantId.toLowerCase();
    return {
      issuer: tenant + "/v2.0",
      clientId: clientId.toLowerCase(),
      tokenUrl: tenant + "/oauth2/v2.0/token",
      tokenEndpointAuthMethod: "client_secret_post",
    };
  },
  fromIssuer(issuer) {
    const tenantId = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0$/.exec(issuer)?.[1];
    return tenantId ? { kind: this.kind, tenantId } : undefined;
  },
};

// Only code-reviewed profiles can participate in registration and persisted readback.
export const inferenceIssuers = createInferenceIssuerCatalog([entraPublicCloud]);
