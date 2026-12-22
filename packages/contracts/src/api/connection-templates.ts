import { Type } from "typebox";
import { STANDARD_HTTP_METHODS, explicitHttpMethodPattern } from "../connection-templates.ts";
import { ConnectionTemplateId, Meta, NamespaceId } from "./common.ts";
import { HttpsUrl, OAuthScope } from "./oauth.ts";

const ConnectionDestinationMethodsSchema = Type.Array(Type.Enum(STANDARD_HTTP_METHODS), {
  minItems: 1,
  maxItems: STANDARD_HTTP_METHODS.length,
  uniqueItems: true,
  description:
    "Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates.",
});

const Destination = {
  host: Type.String({ minLength: 1, maxLength: 253 }),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  path: Type.String({ minLength: 1, maxLength: 512, pattern: "^/" }),
};
const strict = { additionalProperties: false };
const ConnectionEndpointSchema = Type.Object(
  {
    ...Destination,
    port: Type.Optional(Destination.port),
    path: Type.Optional(Destination.path),
    methods: Type.Optional(ConnectionDestinationMethodsSchema),
  },
  strict,
);
const ExplicitDestinationsSchema = Type.Array(
  Type.Object(
    {
      ...Destination,
      methods: Type.Array(Type.String({ pattern: explicitHttpMethodPattern.source }), {
        minItems: 1,
        maxItems: 128,
        uniqueItems: true,
        description:
          "Explicit uppercase HTTP methods. The Template can authorize up to 128 requests in total.",
      }),
    },
    strict,
  ),
  { minItems: 1, maxItems: 128 },
);

export const ConnectionDestinationsSchema = Type.Array(
  Type.Object(
    {
      host: Type.String(),
      port: Type.Integer(),
      path: Type.String(),
      methods: Type.Optional(ConnectionDestinationMethodsSchema),
    },
    { additionalProperties: false },
  ),
  { minItems: 1 },
);

const DisplayName = Type.String({ minLength: 1, maxLength: 200 });
const Scopes = Type.Array(OAuthScope, {
  uniqueItems: true,
  description:
    "Manual Templates request all listed scopes. MCP Templates limit scope selection to this list. An empty list sets no Template limit. The account owner must include any scopes required by the resource.",
});
const Parameters = Type.Record(
  Type.String({ minLength: 1, maxLength: 128 }),
  Type.String({ maxLength: 1024 }),
  { maxProperties: 32 },
);
const authorizationCode = Type.Literal("authorization_code");
const fields = {
  grantType: authorizationCode,
  scopes: Scopes,
  authorizationParameters: Type.Optional(Parameters),
};
const explicitTemplate = {
  mode: Type.Union([Type.Literal("static"), Type.Literal("gcp-workload-identity")]),
  destinations: ExplicitDestinationsSchema,
};
const manual = {
  setup: Type.Literal("manual"),
  useSharedCallback: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "Use /oauth/callback. Every authorization response, including errors, must then include an iss parameter that exactly matches the issuer. By default OCC derives the callback from the issuer, authorization URL and token URL.",
    }),
  ),
  issuer: HttpsUrl,
  authorizationUrl: HttpsUrl,
  tokenUrl: HttpsUrl,
  revocationUrl: Type.Optional(HttpsUrl),
};
const mcp = { setup: Type.Literal("mcp_discovery"), serverUrl: HttpsUrl, issuer: HttpsUrl };
const serverScopes = {
  serverUrl: HttpsUrl,
  scopes: Type.Array(OAuthScope, { minItems: 1, uniqueItems: true }),
};
const sharedMcp = {
  grantType: authorizationCode,
  setup: Type.Literal("mcp_discovery"),
  issuer: HttpsUrl,
  authorizationParameters: Type.Optional(Parameters),
  mcpServers: Type.Array(Type.Object(serverScopes, strict), {
    minItems: 2,
    maxItems: 16,
    description:
      "The Installation administrator approves these MCP servers to share an OAuth grant. A selected scope includes every server that lists it. Each selected server can receive the token with all granted scopes.",
  }),
};
const expectedVersion = Type.Integer({ minimum: 1 });
const create = { displayName: DisplayName, namespaceId: Type.Optional(NamespaceId) };
const rename = { displayName: Type.Optional(DisplayName) };
const jwtBearer = Type.Object(
  {
    grantType: Type.Literal("jwt_bearer"),
    setup: Type.Literal("manual"),
    tokenUrl: HttpsUrl,
    audience: Type.String({ minLength: 1, pattern: "\\S" }),
    subjectMode: Type.Union([Type.Literal("client"), Type.Literal("omit")]),
    scopePlacement: Type.Union([Type.Literal("form"), Type.Literal("jwt")]),
    scopes: Type.Array(OAuthScope, { uniqueItems: true }),
  },
  { ...strict, title: "JWT Bearer" },
);
const manualTemplate = {
  mode: Type.Literal("oauth"),
  oauthMetadata: Type.Object({ ...fields, ...manual }, strict),
  destinations: Type.Array(ConnectionEndpointSchema, { minItems: 1 }),
};
const signingTemplate = { ...manualTemplate, oauthMetadata: jwtBearer };
const singleServer = {
  mode: Type.Literal("oauth"),
  oauthMetadata: Type.Object({ ...fields, ...mcp }, strict),
};
const sharedServers = {
  mode: Type.Literal("oauth"),
  oauthMetadata: Type.Object(sharedMcp, strict),
};
export const CreateConnectionTemplateBody = Type.Union([
  Type.Object(
    { ...create, ...explicitTemplate },
    { ...strict, title: "Static key or Google workload identity" },
  ),
  Type.Object({ ...create, ...manualTemplate }, { ...strict, title: "Manual OAuth" }),
  Type.Object({ ...create, ...signingTemplate }, { ...strict, title: "JWT Bearer" }),
  Type.Object({ ...create, ...singleServer }, { ...strict, title: "OAuth via MCP discovery" }),
  Type.Object(
    { ...create, ...sharedServers },
    { ...strict, title: "OAuth with multiple MCP servers" },
  ),
]);
export const UpdateConnectionTemplateBody = Type.Union([
  Type.Object({ displayName: DisplayName }, { ...strict, title: "Rename only" }),
  Type.Object(
    { ...rename, ...explicitTemplate },
    { ...strict, title: "Static key or Google workload identity" },
  ),
  Type.Object(
    { ...rename, ...manualTemplate, expectedVersion: Type.Optional(expectedVersion) },
    { ...strict, title: "Manual OAuth" },
  ),
  Type.Object(
    { ...rename, ...signingTemplate, expectedVersion: Type.Optional(expectedVersion) },
    { ...strict, title: "JWT Bearer" },
  ),
  Type.Object(
    { ...rename, ...singleServer, expectedVersion: Type.Optional(expectedVersion) },
    { ...strict, title: "OAuth via MCP discovery" },
  ),
  Type.Object(
    { ...rename, ...sharedServers, expectedVersion },
    { ...strict, title: "OAuth with multiple MCP servers" },
  ),
]);
export type CreateConnectionTemplateInput = Type.Static<typeof CreateConnectionTemplateBody>;
export type UpdateConnectionTemplateInput = Type.Static<typeof UpdateConnectionTemplateBody>;

export const ConnectionTemplateParams = Type.Object(
  { connectionTemplateId: ConnectionTemplateId },
  strict,
);
export const DiscoverTemplateBody = Type.Object(
  { serverUrl: HttpsUrl, issuer: Type.Optional(HttpsUrl) },
  strict,
);
const Observed = Type.Object(
  {
    serverUrl: HttpsUrl,
    resource: HttpsUrl,
    issuers: Type.Array(HttpsUrl),
    requestedScopes: Type.Array(OAuthScope),
    resourceScopes: Type.Optional(Type.Array(OAuthScope)),
    issuer: Type.Optional(HttpsUrl),
    authorizationUrl: Type.Optional(HttpsUrl),
    tokenUrl: Type.Optional(HttpsUrl),
    revocationUrl: Type.Optional(HttpsUrl),
    registrationUrl: Type.Optional(HttpsUrl),
    supportedScopes: Type.Optional(Type.Array(OAuthScope)),
    tokenEndpointAuthMethods: Type.Optional(Type.Array(Type.String())),
    authorizationResponseIssParameterSupported: Type.Optional(Type.Boolean()),
  },
  strict,
);
export const OAuthConnectionTemplateVersionSchema = Type.Object(
  {
    templateId: ConnectionTemplateId,
    version: Type.Integer({ minimum: 1 }),
    createdAt: Type.String(),
    mode: Type.Literal("oauth"),
    oauthMetadata: Type.Object(
      {
        grantType: authorizationCode,
        setup: Type.Union([Type.Literal("manual"), Type.Literal("mcp_discovery")]),
        issuer: HttpsUrl,
        authorizationUrl: HttpsUrl,
        tokenUrl: HttpsUrl,
        revocationUrl: Type.Optional(HttpsUrl),
        scopes: Scopes,
        authorizationParameters: Parameters,
        mcp: Type.Optional(Type.Object({ serverUrl: HttpsUrl, resource: HttpsUrl }, strict)),
        mcpServers: Type.Optional(
          Type.Array(
            Type.Object(
              { ...serverScopes, resource: HttpsUrl, requestedScopes: Type.Array(OAuthScope) },
              strict,
            ),
          ),
        ),
        observed: Type.Optional(Observed),
        useSharedCallback: Type.Boolean({
          readOnly: true,
          description:
            "Whether this version uses /oauth/callback and requires a matching iss parameter on every response, including errors. Manual Templates use the saved choice. For configured MCP Templates, discovery determines whether the issuer supports iss.",
        }),
        configured: Type.Boolean({
          readOnly: true,
          description:
            "Whether this version has a callback policy. If false, an administrator must save the Template settings before anyone can start consent.",
        }),
        redirectUri: Type.Optional(
          Type.String({
            readOnly: true,
            description:
              "Register this exact callback URI with the authorization server. OCC supplies it for configured Templates when it has a public origin.",
          }),
        ),
      },
      strict,
    ),
    destinations: ConnectionDestinationsSchema,
  },
  { $id: "OAuthConnectionTemplateVersion", title: "OAuth connection template version", ...strict },
);
export const JwtBearerConnectionTemplateVersionSchema = Type.Object(
  { ...OAuthConnectionTemplateVersionSchema.properties, oauthMetadata: jwtBearer },
  { ...strict, $id: "JwtBearerConnectionTemplateVersion", title: "JWT Bearer template version" },
);
export const ExplicitMethodsConnectionTemplateVersionSchema = Type.Object(
  {
    ...explicitTemplate,
    templateId: ConnectionTemplateId,
    version: Type.Integer({ minimum: 1 }),
    createdAt: Type.String(),
  },
  {
    ...strict,
    $id: "ExplicitMethodsConnectionTemplateVersion",
    title: "Template version (static key or Google workload identity)",
  },
);
export const ConnectionTemplateSchema = Type.Object(
  {
    ...create,
    id: ConnectionTemplateId,
    current: Type.Union([
      Type.Ref("OAuthConnectionTemplateVersion"),
      Type.Ref("JwtBearerConnectionTemplateVersion"),
      Type.Ref("ExplicitMethodsConnectionTemplateVersion"),
    ]),
    createdAt: Type.String(),
  },
  { $id: "ConnectionTemplate", title: "Connection template", ...strict },
);
const template = Type.Ref("ConnectionTemplate");
export const ConnectionTemplateResponse = Type.Object({ data: template, meta: Meta }, strict);
export const ConnectionTemplateListResponse = Type.Object(
  { data: Type.Array(template), meta: Meta },
  strict,
);
export const DiscoverTemplateResponse = Type.Object({ data: Observed, meta: Meta }, strict);
