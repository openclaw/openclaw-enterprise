import { Type } from "typebox";

import {
  ConnectionTemplateId,
  CredentialClientId,
  CredentialSourceConfig,
  GitHubNumericId,
  Name,
  RepositoryBindingRequestSchema,
  SecretValue,
} from "./common.ts";

import { OAuthScope } from "./oauth.ts";

const material = { ...SecretValue, writeOnly: true, description: "Opaque credential value." };

const managedConfig = {
  ...CredentialSourceConfig,
  description:
    "Non-secret configuration. provider_preset selects an approved model operation: openai or codex-pat.",
};

export const RegisterTokenServiceSourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("static"),
    config: Type.Optional(managedConfig),
    connectionTemplateId: Type.Optional(ConnectionTemplateId),
    secret: material,
  },
  {
    $id: "RegisterTokenServiceSourceBody",
    additionalProperties: false,
    description:
      "Register a managed static Source. If you supply connectionTemplateId, OCC validates the static Template before TokenService takes custody.",
  },
);

export const RegisterGitHubAppTokenServiceSourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("github-app-installation"),
    clientId: {
      ...CredentialClientId,
      description:
        "Use the GitHub App Credential Client’s id (ccr_…) returned by OCC. The separate registrationId UUID identifies a registration attempt.",
    },
    installationId: Type.Optional({
      ...GitHubNumericId,
      description:
        "For Console-managed Git, supply an approved GitHub installation ID. OCC checks the current policy before publishing the Source.",
    }),
    repositoryRefs: Type.Array(RepositoryBindingRequestSchema.properties.repositoryRef, {
      minItems: 1,
      maxItems: 16,
      uniqueItems: true,
      description:
        "For Console-managed Git, supply the approved numeric repository IDs. For configured Git, supply registry references.",
    }),
  },
  {
    $id: "RegisterGitHubAppTokenServiceSourceBody",
    additionalProperties: false,
    description:
      "Register a GitHub App installation Source. Select a registered App client. OCC verifies the App, installation and permissions for the selected repositories. Agent access requires a separate grant.",
  },
);

export const RegisterInferenceTokenServiceSourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("oauth2-client-credentials"),
    clientId: CredentialClientId,
    connectionTemplateId: ConnectionTemplateId,
    templateVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    scope: OAuthScope,
  },
  {
    $id: "RegisterInferenceTokenServiceSourceBody",
    additionalProperties: false,
    description:
      "Request enrollment for an approved Namespace inference Client and exact Template version. Requires a signed-in Installation administrator and Namespace Source creation authority. Repeat the identical request to check original receipts, resume undispatched work and verify the current exchange.",
  },
);

export type RegisterInferenceTokenServiceSourceBody = Type.Static<
  typeof RegisterInferenceTokenServiceSourceBody
>;

export const UpdateTokenServiceSourceBody = Type.Object(
  { config: Type.Optional(managedConfig), secret: Type.Optional(material) },
  {
    $id: "UpdateTokenServiceSourceBody",
    minProperties: 1,
    additionalProperties: false,
    description:
      "Update a managed static Source through its persisted owner. Supply at least one of config or secret. Omitted fields retain their values. An effective provider_preset change or removal combined with replacement credential material returns 409 RESOURCE_CONFLICT. Repeating the current preset with replacement material is allowed.",
  },
);

export type RegisterTokenServiceSourceBody = Type.Static<typeof RegisterTokenServiceSourceBody>;
export type UpdateTokenServiceSourceBody = Type.Static<typeof UpdateTokenServiceSourceBody>;
