import { Type } from "typebox";
import { STANDARD_HTTP_METHODS, staticKeyHttpMethodPattern } from "../connection-templates.ts";
import { ConnectionTemplateId, Meta, NamespaceId } from "./common.ts";
import { HttpsUrl, OAuthScope } from "./oauth.ts";

const StandardHttpMethodSchema = Type.Union(
  STANDARD_HTTP_METHODS.map((method) => Type.Literal(method)),
);

const ConnectionDestinationMethodsSchema = Type.Array(StandardHttpMethodSchema, {
  minItems: 1,
  maxItems: STANDARD_HTTP_METHODS.length,
  uniqueItems: true,
  description:
    "Optional standard uppercase HTTP methods permitted on a manual OAuth destination. Omit for Plugin-only OAuth templates.",
});

const ConnectionEndpointSchema = Type.Object(
  {
    host: Type.String({ minLength: 1, maxLength: 253 }),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 512, pattern: "^/" })),
    methods: Type.Optional(ConnectionDestinationMethodsSchema),
  },
  { additionalProperties: false },
);

const StaticKeyDestinationsSchema = Type.Array(
  Type.Object(
    {
      host: Type.String({ minLength: 1, maxLength: 253 }),
      port: Type.Integer({ minimum: 1, maximum: 65535 }),
      path: Type.String({ minLength: 1, maxLength: 512, pattern: "^/" }),
      method: Type.String({
        minLength: 1,
        maxLength: 16,
        pattern: staticKeyHttpMethodPattern.source,
      }),
    },
    { additionalProperties: false },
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
const staticTemplate = {
  mode: Type.Literal("static"),
  destinations: StaticKeyDestinationsSchema,
};
const jwtBearer = {
  type: Type.Literal("oauth2"),
  mode: Type.Literal("manual"),
  grantType: Type.Literal("jwt_bearer"),
  tokenUrl: HttpsUrl,
  audience: Type.String({ minLength: 1, pattern: "\\S" }),
  subjectMode: Type.Union([Type.Literal("client"), Type.Literal("omit")]),
  scopePlacement: Type.Union([Type.Literal("form"), Type.Literal("jwt")]),
  scopes: Type.Array(OAuthScope, { uniqueItems: true }),
  destinations: Type.Array(ConnectionEndpointSchema, { minItems: 1 }),
};

const manual = {
  mode: Type.Literal("manual"),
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
  destinations: Type.Array(ConnectionEndpointSchema, { minItems: 1 }),
};
const mcp = { mode: Type.Literal("mcp_discovery"), serverUrl: HttpsUrl, issuer: HttpsUrl };
const strict = { additionalProperties: false };
const serverScopes = {
  serverUrl: HttpsUrl,
  scopes: Type.Array(OAuthScope, { minItems: 1, uniqueItems: true }),
};
const sharedMcp = {
  grantType: authorizationCode,
  mode: Type.Literal("mcp_discovery"),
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
export const CreateConnectionTemplateBody = Type.Union([
  Type.Object(
    {
      ...create,
      ...staticTemplate,
    },
    strict,
  ),
  Type.Object({ ...create, ...jwtBearer }, strict),
  Type.Object({ ...create, ...fields, ...manual }, strict),
  Type.Object({ ...create, ...fields, ...mcp }, strict),
  Type.Object({ ...create, ...sharedMcp }, strict),
]);
export const UpdateConnectionTemplateBody = Type.Union([
  Type.Object({ displayName: DisplayName }, strict),
  Type.Object({ ...rename, ...jwtBearer, expectedVersion: Type.Optional(expectedVersion) }, strict),
  Type.Object(
    {
      ...rename,
      ...staticTemplate,
    },
    strict,
  ),
  Type.Object(
    { ...rename, ...fields, ...manual, expectedVersion: Type.Optional(expectedVersion) },
    strict,
  ),
  Type.Object(
    { ...rename, ...fields, ...mcp, expectedVersion: Type.Optional(expectedVersion) },
    strict,
  ),
  Type.Object({ ...rename, ...sharedMcp, expectedVersion }, strict),
]);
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
    grantType: authorizationCode,
    mode: Type.Union([Type.Literal("manual"), Type.Literal("mcp_discovery")]),
    issuer: HttpsUrl,
    authorizationUrl: HttpsUrl,
    tokenUrl: HttpsUrl,
    revocationUrl: Type.Optional(HttpsUrl),
    destinations: ConnectionDestinationsSchema,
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
  { $id: "OAuthConnectionTemplateVersion", title: "OAuth connection template version", ...strict },
);
export const JwtBearerConnectionTemplateVersionSchema = Type.Object(
  {
    ...jwtBearer,
    destinations: ConnectionDestinationsSchema,
    templateId: ConnectionTemplateId,
    version: Type.Integer({ minimum: 1 }),
    createdAt: Type.String(),
  },
  {
    ...strict,
    $id: "JwtBearerConnectionTemplateVersion",
    title: "OAuth JWT Bearer template version",
  },
);
export const StaticKeyConnectionTemplateVersionSchema = Type.Object(
  {
    ...staticTemplate,
    templateId: ConnectionTemplateId,
    version: Type.Integer({ minimum: 1 }),
    createdAt: Type.String(),
  },
  {
    ...strict,
    $id: "StaticKeyConnectionTemplateVersion",
    title: "Static-key connection template version",
  },
);
export const ConnectionTemplateSchema = Type.Object(
  {
    ...create,
    id: ConnectionTemplateId,
    current: Type.Union([
      Type.Ref("OAuthConnectionTemplateVersion"),
      Type.Ref("JwtBearerConnectionTemplateVersion"),
      Type.Ref("StaticKeyConnectionTemplateVersion"),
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
