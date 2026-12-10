import { Type } from "typebox";
import { maxGitHubPolicyRepositories } from "../credential-clients.ts";
import {
  CredentialClientDisplayName,
  CredentialClientId,
  GitHubApiLimits,
  GitHubNumericId,
  Meta,
  NamespaceId,
} from "./common.ts";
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
  displayName: CredentialClientDisplayName,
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
const entraPublicCloudRegistration = {
  kind: Type.Literal("oauth2-client-credentials"),
  displayName: CredentialClientDisplayName,
  namespaceId: NamespaceId,
  clientId: Type.String({ format: "uuid", description: "Microsoft Entra application ID." }),
};
const createInferenceClient = Type.Object(
  {
    ...entraPublicCloudRegistration,
    issuerProfile: Type.Object(
      {
        kind: Type.Literal("entra-public-cloud"),
        tenantId: Type.String({ format: "uuid", description: "Microsoft Entra directory ID." }),
      },
      strict,
    ),
    clientSecret: ClientSecret,
  },
  { ...strict, title: "Register a managed client secret for team inference only" },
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
const repositoryGrants = {
  ...repository,
  namespaces: Type.Array(
    Type.Object(
      {
        namespaceId: NamespaceId,
        access,
        apiLimits: Type.Optional(GitHubApiLimits),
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
const discoveryEffect =
  "If GitHub confirms lost access, OCC withdraws access for affected queued or running revisions. An outage alone does not remove grants.";
export const GitHubInstallationsResponse = Type.Object(
  {
    data: Type.Object(
      {
        appId: GitHubNumericId,
        version,
        approved: installations,
        appName: Type.Optional(app.appName),
        installations: Type.Optional(
          Type.Array(installation, {
            description: `GitHub installations found on refresh. An empty list means none were found. With savedOnly=true, OCC skips GitHub and omits installations and appName. ${discoveryEffect}`,
          }),
        ),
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
        repositories: Type.Optional(
          Type.Array(Type.Object(repository, strict), {
            description: `Repositories found on refresh. An empty list means none were found. With savedOnly=true, OCC skips GitHub and omits repositories. ${discoveryEffect}`,
          }),
        ),
        limits: Type.Array(
          Type.Object(
            {
              ...repositoryGrants,
              installationLimit: Type.Optional(installationLimit),
            },
            strict,
          ),
          {
            description:
              "Saved Namespace grants through this Client and GitHub installation. A repository can have an OCE Installation maximum even with no Namespace grants. An absent maximum adds no restriction. An explicit none blocks all grants.",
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
      changes: Type.Array(Type.Object(repositoryGrants, strict), {
        ...changeCount,
        description:
          "Replace only these repositories’ Namespace grants through this Client and GitHub installation. An empty namespaces list removes those grants. This never edits an Installation maximum.",
      }),
    },
    { ...strict, title: "Edit Namespace grants through this Client" },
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
    { ...strict, title: "Set or clear Installation limits across Clients" },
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
  { ...strict, title: "Register a GitHub App with installations selected in the Console" },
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
  { ...strict, title: "Register the GitHub App configured in the registry file" },
);
export const CreateCredentialClientBody = Type.Union([
  createOAuthClient,
  createInferenceClient,
  registerConfiguredApp,
  registerDiscoveredApp,
]);
export const RotateCredentialClientBody = Type.Union([
  Type.Object({ kind: Type.Literal("oauth2"), clientSecret: ClientSecret }, strict),
  Type.Object(
    { kind: Type.Literal("oauth2-client-credentials"), clientSecret: ClientSecret },
    { ...strict, description: "Inference Clients require replacement. Rotation returns 409." },
  ),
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
const inferenceClientSchema = Type.Object(
  {
    ...entraPublicCloudRegistration,
    id: CredentialClientId,
    createdAt: Type.String(),
    issuerProfile: Type.Literal("entra-public-cloud"),
    issuer: HttpsUrl,
    tokenEndpointAuthMethod: Type.Literal("client_secret_post"),
    allowedTokenUrls: Type.Array(HttpsUrl, { minItems: 1, maxItems: 1, readOnly: true }),
  },
  strict,
);
const clientMetadata = Type.Union([
  OAuthClientSchema,
  inferenceClientSchema,
  gitHubAppClientSchema,
]);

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
        githubDiscovery: Type.Optional(
          Type.Object(
            {
              requiresSecretReveal: Type.Boolean({
                description:
                  "Checking GitHub with the saved key requires Gateway-wide Secret reveal. This does not indicate whether the operator has enabled it.",
              }),
              fixedTokenUrlLimit: Type.Optional(
                Type.Integer({
                  minimum: 1,
                  description:
                    "When present, registration fixes up to this many installation token URLs. A new URL requires a separate Client.",
                }),
              ),
            },
            strict,
          ),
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
