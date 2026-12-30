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
    "Non-secret configuration. Use openai or codex-pat for a model credential. For Git-only repository access through OCC TokenService, use github and supply repositories as comma-separated lowercase owner/name:read or owner/name:write entries.",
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

export const RegisterJwtBearerSourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("oauth2-jwt-bearer"),
    connectionTemplateId: ConnectionTemplateId,
    clientId: CredentialClientId,
  },
  {
    $id: "RegisterJwtBearerSourceBody",
    additionalProperties: false,
    description:
      "An Installation administrator enrolls a signing Client in the Namespace with the JWT Bearer Template approved at registration. Requires Source create in the Namespace.",
  },
);

export const RegisterGcpWorkloadIdentitySourceBody = Type.Object(
  {
    name: Name,
    type: Type.Literal("gcp-workload-identity"),
    connectionTemplateId: ConnectionTemplateId,
    serviceAccountEmail: Type.String({
      maxLength: 254,
      pattern: "^[a-z0-9][-a-z0-9.]*@[a-z0-9][-a-z0-9.]*[.]gserviceaccount[.]com$",
    }),
  },
  {
    $id: "RegisterGcpWorkloadIdentitySourceBody",
    additionalProperties: false,
    description:
      "An Installation administrator selects a workload identity Template and the Google service account OCC impersonates.",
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

export const CredentialSourceRegistrationSchemas = {
  RegisterTokenServiceSourceBody,
  RegisterGcpWorkloadIdentitySourceBody,
  RegisterJwtBearerSourceBody,
  RegisterGitHubAppTokenServiceSourceBody,
};

export type CreateCredentialSourceBody = Type.Static<
  (typeof CredentialSourceRegistrationSchemas)[keyof typeof CredentialSourceRegistrationSchemas]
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
