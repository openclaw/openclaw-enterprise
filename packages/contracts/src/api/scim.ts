import { Type, type Static } from "typebox";

const strict = { additionalProperties: false } as const;

export const ScimConfigurationStatusSchema = Type.Object(
  {
    configured: Type.Boolean(),
    enabled: Type.Boolean(),
    lastOperation: Type.Union([
      Type.Null(),
      Type.Literal("enable"),
      Type.Literal("disable"),
      Type.Literal("issue"),
      Type.Literal("rotate"),
      Type.Literal("revoke"),
      Type.Literal("groups.enable"),
      Type.Literal("groups.disable"),
    ]),
    version: Type.Integer({ minimum: 0, maximum: 2147483647 }),
    sourceId: Type.Union([Type.String(), Type.Null()]),
    providerId: Type.Union([Type.String(), Type.Null()]),
    baseUrl: Type.String(),
    oidc: Type.Union([
      Type.Object(
        {
          displayName: Type.String(),
          issuer: Type.String(),
          clientId: Type.String(),
          enrollment: Type.Object(
            { createAccount: Type.Boolean(), assignGroups: Type.Boolean() },
            strict,
          ),
        },
        strict,
      ),
      Type.Null(),
    ]),
    token: Type.Object(
      { active: Type.Boolean(), generation: Type.Integer({ minimum: 0, maximum: 2147483647 }) },
      strict,
    ),
    capabilities: Type.Object({ users: Type.Literal(true), groups: Type.Boolean() }, strict),
    availability: Type.Union([
      Type.Object({ available: Type.Literal(true) }, strict),
      Type.Object(
        {
          available: Type.Literal(false),
          reason: Type.Union([
            Type.Literal("missing_oidc"),
            Type.Literal("named_oidc_unsupported"),
            Type.Literal("missing_recovery"),
            Type.Literal("missing_source"),
            Type.Literal("provider_mismatch"),
          ]),
        },
        strict,
      ),
    ]),
  },
  strict,
);

export const ScimConfigurationMutationSchema = Type.Object(
  {
    expectedSourceId: Type.Union([Type.String(), Type.Null()]),
    expectedVersion: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  },
  strict,
);

export const ScimConfigurationMutationResultSchema = Type.Object(
  { status: ScimConfigurationStatusSchema },
  strict,
);

export const ScimTokenResultSchema = Type.Object(
  {
    status: ScimConfigurationStatusSchema,
    bearer: Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }),
  },
  strict,
);

export type ScimConfigurationStatus = Static<typeof ScimConfigurationStatusSchema>;
export type ScimConfigurationAvailability = ScimConfigurationStatus["availability"];
export type ScimConfigurationMutation = Static<typeof ScimConfigurationMutationSchema>;
export type ScimConfigurationMutationResult = Static<typeof ScimConfigurationMutationResultSchema>;
export type ScimTokenResult = Static<typeof ScimTokenResultSchema>;
