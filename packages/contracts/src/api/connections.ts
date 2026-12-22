import { Type } from "typebox";
import { ConnectionTemplateId, CredentialClientId, Meta } from "./common.ts";
import { ConnectionTemplateResponse } from "./connection-templates.ts";
import { OAuthClientSchema } from "./credential-clients.ts";
import { OAuthScope } from "./oauth.ts";

/** The Namespace catalog includes Installation-wide and local Templates, even those awaiting setup. */
export const UsableConnectionTemplatesResponse = Type.Object(
  {
    data: Type.Array(ConnectionTemplateResponse.properties.data),
    meta: Type.Object(
      {
        ...Meta.properties,
        repositoryTokenEnrollment: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const EligibleOAuthClientsQuery = Type.Object(
  { connectionTemplateId: ConnectionTemplateId },
  { additionalProperties: false },
);
export const EligibleOAuthClientsResponse = Type.Object(
  { data: Type.Array(OAuthClientSchema), meta: Meta },
  { additionalProperties: false },
);

export const StartNamespaceConnectionBody = Type.Object(
  {
    connectionTemplateId: ConnectionTemplateId,
    expectedTemplateVersion: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "Required for shared MCP templates. Use the version reviewed at sign-in to pin the recipients of each scope.",
      }),
    ),
    oauthClientId: CredentialClientId,
    selectedScopes: Type.Optional(Type.Array(OAuthScope, { uniqueItems: true })),
  },
  { additionalProperties: false },
);

export const ConnectionStartResponse = Type.Object(
  {
    data: Type.Object(
      {
        authorizationUrl: Type.String(),
        expiresAt: Type.String(),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);
