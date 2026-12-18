import {
  inferenceKeyDestination,
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
  type StaticKeyTemplateValues,
} from "@openclaw-enterprise/contracts";
import type { ControllerOptions, ModelCredentialPreset } from "@openclaw-enterprise/occ";
import { asRecord, splitModelRef } from "@openclaw-enterprise/utils";

const authorization = { header: "authorization" } as const;
function modelRequest(destination: StaticKeyTemplateValues["destinations"][number]) {
  return { ...destination, presentation: authorization };
}

const openAiStaticTemplate = {
  mode: "static",
  destinations: [{ method: "POST", host: "api.openai.com", port: 443, path: "/v1/responses" }],
} as const satisfies StaticKeyTemplateValues;

// TODO: Remove this accepted transport limitation when OpenShell can require HTTPS during
// credential substitution. A matching plaintext request to port 443 can otherwise receive it.
const codexAccountDestinations = [
  { method: "POST", host: "chatgpt.com", port: 443, path: "/backend-api/codex/responses" },
  { method: "GET", host: "chatgpt.com", port: 443, path: "/backend-api/wham/accounts/check" },
  { method: "GET", host: "chatgpt.com", port: 443, path: "/backend-api/wham/config/bundle" },
] as const satisfies StaticKeyTemplateValues["destinations"];

/** The source preset or Connection Template chooses credential authority; the saved model selection chooses its consumer. */
export const resolveModelCredentialPreset: NonNullable<
  ControllerOptions["modelCredentialPreset"]
> = ({ presetId, template, configuration, harness }): ModelCredentialPreset | undefined => {
  if (harness.id !== "openclaw" && harness.id !== "codex") {
    return undefined;
  }
  const selection = asRecord(asRecord(configuration.agents)?.defaults)?.model;
  const primary = typeof selection === "string" ? selection : asRecord(selection)?.primary;
  if (typeof primary !== "string" || primary !== primary.trim()) {
    return undefined;
  }
  const selected = splitModelRef(primary);
  if (presetId === "anthropic") {
    if (
      harness.id !== "openclaw" ||
      harness.mode !== "dedicated" ||
      selected.provider !== "anthropic" ||
      !selected.id?.trim() ||
      Object.hasOwn(harness.overrides ?? {}, "modelProvider")
    ) {
      return undefined;
    }
    return {
      providerId: selected.provider,
      destinations: [
        {
          method: "POST",
          host: "api.anthropic.com",
          port: 443,
          path: "/v1/messages",
          presentation: { header: "x-api-key" },
        },
      ],
      projection: { environment: "ANTHROPIC_API_KEY" },
    };
  }
  if (presetId === "builtin_codex" || presetId === "codex-pat") {
    if (
      harness.id !== "codex" ||
      harness.mode !== "dedicated" ||
      selected.provider !== "codex" ||
      !selected.id?.trim() ||
      Object.hasOwn(harness.overrides ?? {}, "modelProvider")
    ) {
      return undefined;
    }
    return {
      providerId: selected.provider,
      destinations: (presetId === "codex-pat"
        ? [
            {
              method: "GET",
              host: "auth.openai.com",
              port: 443,
              path: "/api/accounts/v1/user-auth-credential/whoami",
            },
            { method: "GET", host: "chatgpt.com", port: 443, path: "/backend-api/codex/models" },
            ...codexAccountDestinations,
            {
              method: "GET",
              host: "chatgpt.com",
              port: 443,
              path: "/backend-api/wham/settings/user",
            },
            { method: "GET", host: "chatgpt.com", port: 443, path: "/backend-api/wham/usage" },
          ]
        : codexAccountDestinations
      ).map(modelRequest),
      hostedAccountPresentation: authorization,
      projection: { environment: "CODEX_ACCESS_TOKEN" },
    };
  }
  if (presetId !== undefined && presetId !== "openai") {
    return undefined;
  }
  const approvedTemplate = presetId === "openai" ? openAiStaticTemplate : template;
  if (!approvedTemplate) {
    return undefined;
  }
  if (
    (selected.provider !== "openai" &&
      !(harness.id === "codex" && selected.provider === "codex")) ||
    !selected.id?.trim()
  ) {
    return undefined;
  }

  const providerSettings = asRecord(harness.configuration?.modelProvider);
  const protocol = providerSettings?.protocol;
  if (
    !providerSettings ||
    typeof providerSettings.baseUrl !== "string" ||
    (protocol !== "openai-responses" && protocol !== "openai-completions")
  ) {
    return undefined;
  }
  try {
    const provider: NonNullable<ModelCredentialPreset["provider"]> = {
      baseUrl: normalizeInferenceBaseUrl(providerSettings.baseUrl),
      protocol,
    };
    if (!modelProviderRequestApproved(provider, approvedTemplate)) {
      return undefined;
    }
    const standaloneWebSearch =
      harness.id === "codex" &&
      harness.mode === "dedicated" &&
      providerSettings.supportsStandaloneWebSearch === true;
    if (standaloneWebSearch && presetId !== "openai") {
      return undefined;
    }
    const inferenceDestination = inferenceKeyDestination(provider.baseUrl, provider.protocol);
    const destinations = standaloneWebSearch
      ? [
          inferenceDestination,
          { method: "POST", host: "api.openai.com", port: 443, path: "/v1/alpha/search" },
        ]
      : [inferenceDestination];
    return {
      providerId: selected.provider,
      provider,
      destinations: destinations.map(modelRequest),
      projection: { environment: "OPENAI_API_KEY" },
    };
  } catch {
    return undefined;
  }
};
