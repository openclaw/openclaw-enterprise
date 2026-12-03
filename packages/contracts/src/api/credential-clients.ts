import { Type } from "typebox";
import { CredentialClientId, Meta, NamespaceId } from "./common.ts";
import { HttpsUrl } from "./oauth.ts";

const strict = { additionalProperties: false };
const ClientSecret = Type.String({ minLength: 1, maxLength: 4096, writeOnly: true });
const AuthMethod = Type.Union([
  Type.Literal("none"),
  Type.Literal("client_secret_basic"),
  Type.Literal("client_secret_post"),
]);

export const CredentialClientParams = Type.Object(
  { credentialClientId: CredentialClientId },
  strict,
);
const clientRegistration = {
  displayName: Type.String({ minLength: 1, maxLength: 200 }),
  namespaceId: Type.Optional(NamespaceId),
};
const oauthRegistration = {
  kind: Type.Literal("oauth2"),
  ...clientRegistration,
  clientId: Type.String({ minLength: 1, maxLength: 256 }),
  tokenEndpointAuthMethod: AuthMethod,
  issuer: HttpsUrl,
};
const createOAuthClient = Type.Object(
  {
    ...oauthRegistration,
    allowedTokenUrls: Type.Array(HttpsUrl, {
      minItems: 1,
      uniqueItems: true,
      description:
        "Exact HTTPS token URLs this Client can use for code exchange and renewal. OCC matches the path and any query. Rotating the Client secret preserves this list.",
    }),
    clientSecret: Type.Optional(ClientSecret),
  },
  strict,
);
const appId = Type.String({ pattern: "^[1-9][0-9]{0,15}$" });
const privateKey = Type.String({ minLength: 1, maxLength: 20000, writeOnly: true });
const createGitHubAppClient = Type.Object(
  {
    kind: Type.Literal("github-app"),
    ...clientRegistration,
    appId,
    expectedTokenUrl: Type.Optional(
      Type.String({
        format: "uri",
        description:
          "Reject registration if the configured installation token URL differs from the one reviewed by the caller.",
      }),
    ),
    privateKey,
  },
  strict,
);
export const CreateCredentialClientBody = Type.Union([createOAuthClient, createGitHubAppClient]);
export const RotateCredentialClientBody = Type.Union([
  Type.Object({ kind: Type.Literal("oauth2"), clientSecret: ClientSecret }, strict),
  Type.Object({ kind: Type.Literal("github-app"), privateKey }, strict),
]);

export const OAuthClientSchema = Type.Object(
  {
    ...oauthRegistration,
    allowedTokenUrls: Type.Array(HttpsUrl, {
      uniqueItems: true,
      readOnly: true,
      description:
        "Exact token URLs for this Client. An empty list prevents code exchange and renewal.",
    }),
    id: CredentialClientId,
    createdAt: Type.String(),
  },
  strict,
);
const gitHubAppClientSchema = Type.Object(
  {
    kind: Type.Literal("github-app"),
    id: CredentialClientId,
    ...clientRegistration,
    appId,
    allowedTokenUrls: Type.Array(HttpsUrl, {
      uniqueItems: true,
      readOnly: true,
      description:
        "The installation token URL saved from the repository registry. Re-register a Client with no approved URL.",
    }),
    createdAt: Type.String(),
  },
  strict,
);
const clientMetadata = Type.Union([OAuthClientSchema, gitHubAppClientSchema]);

export const CredentialClientResponse = Type.Object({ data: clientMetadata, meta: Meta }, strict);
export const CredentialClientListResponse = Type.Object(
  {
    data: Type.Array(clientMetadata),
    meta: Type.Object(
      {
        ...Meta.properties,
        githubAppRegistration: Type.Optional(Type.Object({ appId, tokenUrl: HttpsUrl }, strict)),
      },
      strict,
    ),
  },
  strict,
);
