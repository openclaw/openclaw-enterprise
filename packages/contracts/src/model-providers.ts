import {
  ConnectionTemplateValidationError,
  isApprovedDestinationHost,
  isAuthorizationCodeTemplate,
  isJwtBearerTemplate,
  type ConnectionEndpoint,
  type ConnectionTemplateSettings,
} from "./connection-templates.ts";

const inferenceOperations = {
  "openai-responses": "/responses",
  "openai-completions": "/chat/completions",
} as const;

export type InferenceProtocol = keyof typeof inferenceOperations;

const sourceProviderPresetIds = ["openai", "codex-pat"] as const;

/** An approved provider preset that OCC can associate with a credential source. */
export type SourceProviderPresetId = (typeof sourceProviderPresetIds)[number];

export const SOURCE_PROVIDER_PRESET_CONFIG_KEY = "provider_preset";

export function isSourceProviderPresetId(value: unknown): value is SourceProviderPresetId {
  return typeof value === "string" && sourceProviderPresetIds.some((id) => id === value);
}

export const MODEL_PROVIDER_MODEL_ID_PATTERN = "^[^\\s\\x00-\\x1f\\x7f]+$";
export const MODEL_PROVIDER_MODEL_ID_MAX_LENGTH = 256;
const modelProviderModelIdPattern = new RegExp(MODEL_PROVIDER_MODEL_ID_PATTERN, "u");

/** Apply the same ID rules to discovered and manually selected models as to catalog rows. */
export function isModelProviderModelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    modelProviderModelIdPattern.test(value) &&
    Array.from(value).length <= MODEL_PROVIDER_MODEL_ID_MAX_LENGTH
  );
}

export interface ModelProviderModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly cost?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
}

export interface ModelProviderSettings {
  readonly displayName: string;
  readonly baseUrl: string;
  readonly protocol: InferenceProtocol;
  /** With no discovery, the saved rows are the entire catalog. */
  readonly discovery?: "all" | "specific";
  readonly models: readonly ModelProviderModel[];
  readonly defaultModelId?: string;
  readonly connectionTemplateIds: readonly string[];
}

export interface ModelProvider extends ModelProviderSettings {
  readonly id: string;
}

/** The API includes a fingerprint of the saved settings for conditional replacement. */
export interface ModelProviderView extends ModelProvider {
  readonly settingsFingerprint: string;
}

export function normalizeInferenceBaseUrl(value: string): string {
  // Reject URL parser rewrites before interpreting a credential destination.
  if (
    !/^https:\/\/[A-Za-z0-9.-]+(?::[1-9][0-9]{0,4})?(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..") ||
    !URL.canParse(value)
  ) {
    throw new ConnectionTemplateValidationError(
      "baseUrl",
      "Choose an HTTPS inference base URL without credentials, a query, or a fragment.",
    );
  }
  const url = new URL(value);
  const originalHost = value.slice("https://".length).split(/[/:]/, 1)[0]?.toLowerCase();
  if (originalHost !== url.hostname || !isApprovedDestinationHost(url.hostname)) {
    throw new ConnectionTemplateValidationError(
      "baseUrl",
      "Choose an exact DNS host or private IPv4 address for inference.",
    );
  }
  return url.href.replace(/\/$/, "");
}

export function inferenceKeyDestination(baseUrl: string, protocol: InferenceProtocol) {
  const normalizedBaseUrl = normalizeInferenceBaseUrl(baseUrl);
  if (typeof protocol !== "string" || !Object.hasOwn(inferenceOperations, protocol)) {
    throw new ConnectionTemplateValidationError(
      "protocol",
      "Choose a supported inference protocol.",
    );
  }
  const url = new URL(normalizedBaseUrl + inferenceOperations[protocol]);
  return {
    method: "POST" as const,
    host: url.hostname,
    port: Number(url.port || 443),
    path: url.pathname,
  };
}

/** Preselect only the inference operation when creating a Connection Template. */
export function inferenceTemplateDestination(baseUrl: string, protocol: InferenceProtocol) {
  const { method, ...endpoint } = inferenceKeyDestination(baseUrl, protocol);
  return { ...endpoint, methods: [method] };
}

/** An OAuth destination without an explicit POST does not authorize model inference. */
export function modelProviderRequestApproved(
  provider: Pick<ModelProviderSettings, "baseUrl" | "protocol">,
  template: Readonly<ConnectionTemplateSettings>,
): boolean {
  const request = inferenceKeyDestination(provider.baseUrl, provider.protocol);
  function matches(destination: ConnectionEndpoint) {
    if (destination.host !== request.host || destination.port !== request.port) {
      return false;
    }
    if (!destination.path.endsWith("/**")) {
      return destination.path === request.path;
    }
    const prefix = destination.path.slice(0, -3);
    return request.path === prefix || request.path.startsWith(prefix + "/");
  }
  return (
    (template.mode === "static" ||
      template.mode === "gcp-workload-identity" ||
      isJwtBearerTemplate(template) ||
      (isAuthorizationCodeTemplate(template) &&
        template.oauthMetadata.setup === "manual" &&
        template.oauthMetadata.configured)) &&
    template.destinations.some((row) => row.methods?.includes(request.method) && matches(row))
  );
}
