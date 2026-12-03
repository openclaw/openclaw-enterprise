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
const registrationId = Type.String({
  format: "uuid",
  description: "Reuse this request ID to find a registration after a lost reply.",
});
const version = Type.String({
  format: "uuid",
  description: "The current repository policy version. Reload after a conflict.",
});
const installation = Type.Object(
  {
    installationId: appId,
    accountId: appId,
    accountLogin: Type.String({ minLength: 1, maxLength: 100 }),
    accountType: Type.Union([Type.Literal("User"), Type.Literal("Organization")]),
    permissions: Type.Record(Type.String(), Type.String({ maxLength: 64 })),
    suspended: Type.Boolean(),
    tokenUrl: HttpsUrl,
  },
  strict,
);
const installations = Type.Array(installation);
const app = { appId, appName: Type.String(), installations };
const repository = {
  repositoryId: appId,
  repository: Type.String({ minLength: 3, maxLength: 140 }),
};
const access = Type.Union([Type.Literal("read"), Type.Literal("write")]);
const level = Type.Union([Type.Literal("none"), ...access.anyOf]);
const assignments = {
  namespaces: Type.Array(
    Type.Object(
      {
        namespaceId: NamespaceId,
        access,
        apiLimits: Type.Optional(Type.Object({ pull_requests: Type.Literal("write") }, strict)),
      },
      strict,
    ),
    { maxItems: 128 },
  ),
};
export const GitHubPreviewBody = Type.Object(
  { appId, privateKey, namespaceId: Type.Optional(NamespaceId) },
  strict,
);
export const GitHubPreviewResponse = Type.Object(
  { data: Type.Object(app, strict), meta: Meta },
  strict,
);
export const GitHubSavedQuery = Type.Object(
  {
    savedOnly: Type.Optional(
      Type.Literal("true", {
        description:
          "Read saved approvals without contacting GitHub. Use this to remove access during an outage.",
      }),
    ),
  },
  strict,
);
export const GitHubInstallationsResponse = Type.Object(
  { data: Type.Object({ ...app, version, approved: installations }, strict), meta: Meta },
  strict,
);
export const GitHubInstallationsBody = Type.Object({ version, installations }, strict);
export const GitHubInstallationParams = Type.Object(
  { ...CredentialClientParams.properties, installationId: appId },
  strict,
);
export const GitHubRepositoriesResponse = Type.Object(
  {
    data: Type.Object(
      {
        version,
        installation,
        repositories: Type.Array(Type.Object(repository, strict)),
        limits: Type.Array(Type.Object({ ...repository, access, ...assignments }, strict)),
      },
      strict,
    ),
    meta: Meta,
  },
  strict,
);
export const GitHubRepositoriesBody = Type.Object(
  {
    version,
    changes: Type.Array(Type.Object({ ...repository, access: level, ...assignments }, strict), {
      minItems: 1,
      maxItems: 1000,
      description:
        "Replace the listed Installation limits and the assignments through this Client and installation. Removing a limit removes every assignment for that repository. Reductions can withdraw deployed access.",
    }),
  },
  strict,
);
export const GitHubPolicyResponse = Type.Object(
  { data: Type.Object({ version }, strict), meta: Meta },
  strict,
);
const registerDiscoveredApp = Type.Object(
  {
    kind: Type.Literal("github-app"),
    ...clientRegistration,
    appId,
    privateKey,
    registrationId,
    installations: Type.Array(installation, {
      minItems: 1,
      description:
        "Only the reviewed installations. OCC verifies the facts and derives the approved URLs before storing the key.",
    }),
  },
  strict,
);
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
export const CreateCredentialClientBody = Type.Union([
  createOAuthClient,
  createGitHubAppClient,
  registerDiscoveredApp,
]);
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
    registrationId: Type.Optional(registrationId),
    installations: Type.Optional(installations),
    allowedTokenUrls: Type.Array(HttpsUrl, {
      uniqueItems: true,
      readOnly: true,
      description:
        "Exact mint URLs for the signing key. OpenShell fixes these at registration. A removed installation loses local access even if its original URL remains.",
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
        githubAppScopes: Type.Optional(
          Type.Array(Type.Union([Type.Literal("namespace"), Type.Literal("installation")])),
        ),
        githubAppCustody: Type.Optional(
          Type.Union([Type.Literal("occ"), Type.Literal("openshell")]),
        ),
        githubAppRegistration: Type.Optional(Type.Object({ appId, tokenUrl: HttpsUrl }, strict)),
      },
      strict,
    ),
  },
  strict,
);
