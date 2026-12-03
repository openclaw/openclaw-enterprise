import { Type } from "typebox";
import { maxGitHubPolicyRepositories } from "../credential-clients.ts";
import { CredentialClientId, GitHubNumericId, Meta, NamespaceId } from "./common.ts";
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
const privateKey = Type.String({ minLength: 1, maxLength: 20000, writeOnly: true });
const registrationId = Type.String({
  format: "uuid",
  description:
    "Generate this ID once per registration. If the reply is lost, look for it in the Client list before retrying.",
});
const version = Type.String({
  format: "uuid",
  description:
    "Administrators send this policy version when saving approvals. Reload after a conflict. Agent editors use the separate review value for each repository.",
});
const installation = Type.Object(
  {
    installationId: GitHubNumericId,
    accountId: GitHubNumericId,
    accountLogin: Type.String({ minLength: 1, maxLength: 100 }),
    accountType: Type.Union([Type.Literal("User"), Type.Literal("Organization")]),
    permissions: Type.Record(Type.String(), Type.String({ maxLength: 64 })),
    suspended: Type.Boolean(),
    tokenUrl: HttpsUrl,
  },
  strict,
);
const installations = Type.Array(installation);
const app = { appId: GitHubNumericId, appName: Type.String(), installations };
const repository = {
  repositoryId: GitHubNumericId,
  repository: Type.String({ minLength: 3, maxLength: 140 }),
};
const access = Type.Union([Type.Literal("read"), Type.Literal("write")]);
const installationLimit = Type.Union([Type.Literal("none"), ...access.anyOf]);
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
  { appId: GitHubNumericId, privateKey, namespaceId: Type.Optional(NamespaceId) },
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
  {
    data: Type.Object(
      {
        appId: GitHubNumericId,
        version,
        approved: installations,
        appName: Type.Optional(app.appName),
        installations: Type.Optional(installations),
      },
      strict,
    ),
    meta: Meta,
  },
  strict,
);
export const GitHubInstallationsBody = Type.Object({ version, installations }, strict);
export const GitHubInstallationParams = Type.Object(
  { ...CredentialClientParams.properties, installationId: GitHubNumericId },
  strict,
);
export const GitHubRepositoriesResponse = Type.Object(
  {
    data: Type.Object(
      {
        version,
        installation,
        repositories: Type.Optional(Type.Array(Type.Object(repository, strict))),
        limits: Type.Array(
          Type.Object(
            {
              ...repository,
              ...assignments,
              installationLimit: Type.Optional(installationLimit),
            },
            strict,
          ),
          {
            description:
              "Saved grants for this Client and GitHub installation, with any applicable OCE Installation maximum. An absent maximum adds no restriction. An explicit none blocks all grants.",
          },
        ),
      },
      strict,
    ),
    meta: Meta,
  },
  strict,
);
const changeCount = { minItems: 1, maxItems: maxGitHubPolicyRepositories };
export const GitHubRepositoriesBody = Type.Union([
  Type.Object(
    {
      version,
      changes: Type.Array(Type.Object({ ...repository, ...assignments }, strict), {
        ...changeCount,
        description:
          "Replace only these repositories’ Namespace grants through this Client and GitHub installation. An empty namespaces list removes those grants. This never edits an Installation maximum.",
      }),
    },
    strict,
  ),
  Type.Object(
    {
      version,
      installationLimits: Type.Array(
        Type.Object(
          { ...repository, access: Type.Union([...installationLimit.anyOf, Type.Null()]) },
          strict,
        ),
        {
          ...changeCount,
          description:
            "Separately restrict these repository IDs across all Clients. Use none to deny access or null to clear the maximum. A reduction can withdraw deployed access. Raising or clearing the maximum never grants or restores access.",
        },
      ),
    },
    strict,
  ),
]);
export const GitHubPolicyResponse = Type.Object(
  { data: Type.Object({ version }, strict), meta: Meta },
  strict,
);
const registerDiscoveredApp = Type.Object(
  {
    kind: Type.Literal("github-app"),
    ...clientRegistration,
    appId: GitHubNumericId,
    privateKey,
    registrationId,
    installations: Type.Array(installation, {
      minItems: 1,
      description:
        "Choose at least one installation from the preview. OCC verifies each choice and derives its token URL before storing the key.",
    }),
  },
  strict,
);
const registerConfiguredApp = Type.Object(
  {
    kind: Type.Literal("github-app"),
    ...clientRegistration,
    appId: GitHubNumericId,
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
  registerConfiguredApp,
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
    appId: GitHubNumericId,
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
        githubAppRegistration: Type.Optional(
          Type.Object({ appId: GitHubNumericId, tokenUrl: HttpsUrl }, strict),
        ),
      },
      strict,
    ),
  },
  strict,
);
