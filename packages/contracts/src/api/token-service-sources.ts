import { Type } from "typebox";

import {
  ConnectionTemplateId,
  CredentialClientId,
  CredentialSourceConfig,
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
      description: "OCC registration ID of the GitHub App client.",
    },
    installationId: Type.Optional(
      Type.String({
        pattern: "^[1-9][0-9]{0,15}$",
        description:
          "Required with live policy. Choose an approved GitHub installation on this Client.",
      }),
    ),
    policyVersion: Type.Optional(
      Type.String({
        format: "uuid",
        description:
          "Required with live policy. Use the version returned with the reviewed repository limits.",
      }),
    ),
    repositoryRefs: Type.Array(RepositoryBindingRequestSchema.properties.repositoryRef, {
      minItems: 1,
      maxItems: 16,
      uniqueItems: true,
      description:
        "Approved repository references. Use the stable numeric repository IDs with live policy.",
    }),
  },
  {
    $id: "RegisterGitHubAppTokenServiceSourceBody",
    additionalProperties: false,
    description:
      "Register a GitHub App installation Source. Select a registered App client. OCC verifies the App, installation and permissions for the selected repositories. Agent access requires a separate grant.",
  },
);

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
