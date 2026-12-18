import { Type } from "typebox";
import {
  MODEL_PROVIDER_MODEL_ID_MAX_LENGTH,
  MODEL_PROVIDER_MODEL_ID_PATTERN,
} from "../model-providers.ts";
import { ConnectionTemplateId, ModelProviderId, RequestId } from "./common.ts";

export const InferenceBaseUrlSchema = Type.String({
  maxLength: 2048,
  pattern: "^https://",
  description:
    "HTTPS inference base URL with a DNS hostname or private IPv4 address and an optional path prefix. Omit the API operation.",
});
export const InferenceProtocolSchema = Type.Union([
  Type.Literal("openai-responses"),
  Type.Literal("openai-completions"),
]);
const strict = { additionalProperties: false };
const modelId = Type.String({
  minLength: 1,
  maxLength: MODEL_PROVIDER_MODEL_ID_MAX_LENGTH,
  pattern: MODEL_PROVIDER_MODEL_ID_PATTERN,
});
const nonnegative = Type.Number({ minimum: 0 });
export const ModelProviderModelSchema = Type.Object(
  {
    id: modelId,
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    cost: Type.Optional(
      Type.Object(
        {
          input: nonnegative,
          output: nonnegative,
          cacheRead: nonnegative,
          cacheWrite: nonnegative,
        },
        { ...strict, description: "Cost in USD per million tokens." },
      ),
    ),
  },
  { ...strict, $id: "ModelProviderModel", title: "Model offered by this provider" },
);
const fields = {
  displayName: Type.String({ minLength: 1, maxLength: 200 }),
  baseUrl: InferenceBaseUrlSchema,
  protocol: InferenceProtocolSchema,
  discovery: Type.Optional(
    Type.Union([Type.Literal("all"), Type.Literal("specific")], {
      description:
        "Show all discovered models or only those in the configured list. Omit to use the list without discovery.",
    }),
  ),
  models: Type.Array(Type.Ref("ModelProviderModel"), {
    maxItems: 256,
    description:
      "List each model ID once. With discovery set to 'all', the list supplies metadata overrides and can be empty. Otherwise, list at least one model.",
  }),
  defaultModelId: Type.Optional(
    Type.String({
      ...modelId,
      description: "Preferred model if available. List this ID unless discovery is set to 'all'.",
    }),
  ),
};
const settings = {
  ...fields,
  connectionTemplateIds: Type.Array(ConnectionTemplateId, {
    minItems: 1,
    uniqueItems: true,
    description:
      "Installation Connection Templates. Each must approve the provider's inference POST.",
  }),
};
const settingsFingerprint = Type.String({
  pattern: "^[a-f0-9]{64}$",
  description: "Fingerprint of the saved settings, used for conditional updates.",
});
export const ModelProviderBody = Type.Object(settings, strict);
export const UpdateModelProviderBody = Type.Object(
  { ...settings, expectedSettingsFingerprint: settingsFingerprint },
  strict,
);
export const ModelProviderParams = Type.Object({ modelProviderId: ModelProviderId }, strict);
export const ModelProviderSchema = Type.Object(
  {
    id: ModelProviderId,
    ...fields,
    authenticationOptions: Type.Array(
      Type.Object(
        {
          connectionTemplateId: ConnectionTemplateId,
          credentialType: Type.Union([
            Type.Literal("static"),
            Type.Literal("oauth2-refresh-token"),
          ]),
          displayName: Type.Optional(
            Type.String({ description: "Template name, if the caller can list Templates." }),
          ),
        },
        strict,
      ),
      {
        description:
          "Select one Credential Source from one of these Templates. The Namespace catalog omits Templates that no longer approve the request.",
      },
    ),
    settingsFingerprint,
  },
  { ...strict, $id: "ModelProvider", title: "Model Provider" },
);
const provider = Type.Ref("ModelProvider");
const meta = Type.Object({ requestId: RequestId }, strict);
export const ModelProviderResponse = Type.Object({ data: provider, meta }, strict);
export const ModelProviderListResponse = Type.Object({ data: Type.Array(provider), meta }, strict);
