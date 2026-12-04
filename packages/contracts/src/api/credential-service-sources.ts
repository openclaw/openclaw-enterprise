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

const material = { ...SecretValue, writeOnly: true, description: "Opaque credential value." };

const managedConfig = {
  ...CredentialSourceConfig,
  description:
    "Non-secret configuration. provider_preset selects an approved model operation: openai or codex-pat.",
};

export const RegisterCredentialServiceSourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("static"),
    config: Type.Optional(managedConfig),
    connectionTemplateId: Type.Optional(ConnectionTemplateId),
    secret: material,
  },
  {
    $id: "RegisterCredentialServiceSourceBody",
    additionalProperties: false,
    description:
      "Register a managed static Source. If you supply connectionTemplateId, OCC validates the static Template before CredentialService takes custody.",
  },
);

export const RegisterGitHubAppCredentialServiceSourceBody = Type.Object(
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
    $id: "RegisterGitHubAppCredentialServiceSourceBody",
    additionalProperties: false,
    description:
      "Register a GitHub App installation Source. Select a registered App client. OCC verifies the App, installation and permissions for the selected repositories. Agent access requires a separate grant.",
  },
);

export const UpdateCredentialServiceSourceBody = Type.Object(
  { config: Type.Optional(managedConfig), secret: Type.Optional(material) },
  {
    $id: "UpdateCredentialServiceSourceBody",
    minProperties: 1,
    additionalProperties: false,
    description:
      "Update a managed static Source through its persisted owner. Supply at least one of config or secret. Omitted fields retain their values. An effective provider_preset change or removal combined with replacement credential material returns 409 RESOURCE_CONFLICT. Repeating the current preset with replacement material is allowed.",
  },
);

export type RegisterCredentialServiceSourceBody = Type.Static<
  typeof RegisterCredentialServiceSourceBody
>;
export type UpdateCredentialServiceSourceBody = Type.Static<
  typeof UpdateCredentialServiceSourceBody
>;
