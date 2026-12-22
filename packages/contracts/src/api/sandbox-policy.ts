import {
  configurationValidationResponse,
  DriverConfigurationDescriptorSchema,
} from "./driver-configurations.ts";
import { Type } from "typebox";
import {
  AgentId,
  NamespaceId,
  RevisionId,
  Meta,
  SandboxPolicyVersion,
  RepositoryNetworkGrantSchema,
} from "./common.ts";
import { maxRepositoryNetworkGrants } from "../repository-network-policy.ts";
import {
  SandboxNetworkAdditionsSchema,
  SandboxNetworkGrantSchema,
  SandboxNetworkGrantsSchema,
} from "../sandbox-policy.ts";

export const SandboxPolicyParams = Type.Object(
  {
    namespaceId: NamespaceId,
    agentId: AgentId,
    facet: Type.Union([
      Type.Literal("networking"),
      Type.Literal("filesystem"),
      Type.Literal("process"),
    ]),
  },
  { additionalProperties: false },
);
export const SandboxPolicyRevisionParams = Type.Object(
  { ...SandboxPolicyParams.properties, revisionId: RevisionId },
  { additionalProperties: false },
);

export const SandboxPolicyApplicationSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    revisionId: RevisionId,
    policyVersion: SandboxPolicyVersion,
    state: Type.Union([Type.Literal("pending"), Type.Literal("applied"), Type.Literal("failed")]),
    requestedBy: Type.String(),
    requestedAt: Type.String(),
    providerVersion: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export const SandboxPolicySchema = Type.Object(
  {
    id: Type.String({ pattern: "^sbp_[0-9a-f-]{36}$" }),
    namespaceId: NamespaceId,
    agentId: AgentId,
    version: SandboxPolicyVersion,
    additions: SandboxNetworkGrantsSchema,
    application: Type.Optional(SandboxPolicyApplicationSchema),
    applied: Type.Optional(
      Type.Object(
        {
          revisionId: RevisionId,
          policyVersion: SandboxPolicyVersion,
          providerVersion: Type.String(),
          appliedAt: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export const SandboxPolicyResponse = Type.Object(
  { data: SandboxPolicySchema, meta: Meta },
  { additionalProperties: false },
);
export const SandboxPolicyViewResponse = Type.Object(
  {
    data: Type.Object(
      {
        policy: SandboxPolicySchema,
        configuration: Type.Optional(DriverConfigurationDescriptorSchema),
        editingEnabled: Type.Boolean(),
        protectedExecution: Type.Boolean({
          description:
            "True when the active revision requires a new deployment to apply network additions.",
        }),
        ceiling: SandboxNetworkGrantsSchema,
        repositoryNetworkPolicyCeiling: Type.Array(RepositoryNetworkGrantSchema, {
          description:
            "Repository access levels the current policy owner approved for this Namespace when the view was generated.",
          maxItems: maxRepositoryNetworkGrants,
        }),
        defaults: Type.Union([Type.Null(), Type.Record(Type.String(), Type.Unknown())]),
        defaultsRevisionId: Type.Optional(RevisionId),
        deployedPolicyVersion: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 2147483647,
            description:
              "The saved policy version the active revision (defaultsRevisionId) was deployed with. Its Sandbox enforces that version without a live application.",
          }),
        ),
        capability: Type.Union([
          Type.Null(),
          Type.Object(
            {
              distinguishesExecutable: Type.Boolean({
                description: "When false, the Sandbox supports only whole-Agent additions (/**).",
              }),
              wildcards: Type.Boolean(),
              portRanges: Type.Boolean(),
              live: Type.Boolean(),
            },
            { additionalProperties: false },
          ),
        ]),
        unavailableReason: Type.Optional(
          Type.String({
            description: "Why per-Agent network policy is unavailable when capability is null.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);
export type SandboxPolicyViewWire = Type.Static<typeof SandboxPolicyViewResponse>["data"];

export const SandboxPolicyUpdateBody = Type.Object(
  {
    expectedVersion: SandboxPolicyVersion,
    additions: SandboxNetworkAdditionsSchema,
  },
  { additionalProperties: false },
);
export const SandboxPolicyValidateBody = Type.Object(
  { expectedVersion: SandboxPolicyVersion, additions: Type.Unknown() },
  { additionalProperties: false },
);
export const SandboxPolicyValidateResponse = configurationValidationResponse(
  Type.Object(
    {
      additions: SandboxNetworkGrantsSchema,
      restrictions: Type.Array(
        Type.Object(
          {
            host: Type.String(),
            port: Type.Integer({ minimum: 1, maximum: 65535 }),
            requests: Type.Array(
              Type.Object(
                { method: Type.String(), path: Type.String() },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        {
          description:
            "Model and direct API bindings restrict these ports without changing saved additions. The requests list is empty when you cannot read the binding details.",
        },
      ),
    },
    { additionalProperties: false },
  ),
);
export const SandboxPolicyApplyBody = Type.Object(
  {
    expectedVersion: SandboxPolicyVersion,
    revisionId: RevisionId,
    additions: Type.Optional(SandboxNetworkAdditionsSchema),
  },
  {
    additionalProperties: false,
    description:
      "Omit additions to apply the saved version. Supply the complete additions array (empty to clear) to save the next version and queue its application in one transaction. If the active revision has a repository network policy, this operation returns HTTP 409. Deploy a new revision to apply the saved additions.",
  },
);
export const SandboxPolicyEditingBody = Type.Object(
  { enabled: Type.Boolean() },
  { additionalProperties: false },
);
export const SandboxPolicyRecommendationsResponse = Type.Object(
  {
    data: Type.Object(
      {
        recommendations: Type.Array(
          Type.Object(
            {
              id: Type.String(),
              status: Type.Union([
                Type.Literal("pending"),
                Type.Literal("approved"),
                Type.Literal("rejected"),
              ]),
              grant: SandboxNetworkGrantSchema,
              observations: Type.Optional(Type.Integer({ minimum: 0 })),
            },
            { additionalProperties: false },
          ),
          { maxItems: 32 },
        ),
        truncated: Type.Boolean(),
        providerVersion: Type.Optional(Type.String({ maxLength: 128 })),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);

export const InstallationSandboxNetworkPolicyCeilingSchema = Type.Object(
  {
    installationId: Type.String(),
    version: SandboxPolicyVersion,
    rules: SandboxNetworkGrantsSchema,
    updatedAt: Type.String(),
    updatedBy: Type.String(),
  },
  { additionalProperties: false },
);
export const InstallationSandboxNetworkPolicyCeilingResponse = Type.Object(
  {
    data: InstallationSandboxNetworkPolicyCeilingSchema,
    meta: Meta,
  },
  { additionalProperties: false },
);
export const InstallationSandboxNetworkPolicyCeilingUpdateBody = Type.Object(
  {
    expectedVersion: SandboxPolicyVersion,
    rules: SandboxNetworkGrantsSchema,
  },
  { additionalProperties: false },
);

export const InstallationSandboxNetworkPolicyCeilingValidateBody = Type.Object(
  { expectedVersion: SandboxPolicyVersion, rules: Type.Unknown() },
  { additionalProperties: false },
);
