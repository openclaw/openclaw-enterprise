import type {
  CredentialSourceReference,
  HarnessAuthBinding,
  InstallationCapabilities,
  ModelProviderAuthenticationOption,
  ModelProviderView,
} from "@openclaw-enterprise/contracts";
import { namedDenial, requestFailure, responseFields } from "../api-client.mjs";
import { button, element, field, setUnavailable, statusBlock } from "../dom.mjs";
import { normalizeOpenAiBaseUrl } from "../openai-endpoint-url.mjs";
import { providerAccountTemplate } from "../model-providers.mjs";
import { describeFailure } from "./list.mjs";
import {
  createFailure,
  createSourceDialog,
  prepareOAuthSource,
} from "../credential-source-dialog.mjs";
import {
  readCredentialSourceMetadata,
  type CredentialSourceSummary,
} from "../credential-source-metadata.mjs";
import { createStaticCredentialSourcePicker } from "../credential-source-picker.mjs";
import type { AgentAccessContext } from "./credential-access.mjs";
import { createDeviceLogin, deviceLoginOffered, type DeviceLogin } from "./device-login.mjs";

function primaryModel(defaults: Record<string, unknown>, entries: Record<string, unknown>[]) {
  const selection = defaults.model ?? entries.find((entry) => entry.model)?.model;
  const model = typeof selection === "string" ? selection : responseFields(selection).primary;
  return typeof model === "string" ? model : undefined;
}

export function configuredModel(values: unknown) {
  const agents = responseFields(responseFields(values).agents);
  return primaryModel(
    responseFields(agents.defaults),
    Object.values(responseFields(agents.entries)).map(responseFields),
  );
}

// Display native model policy; deployment admission owns full Configuration validation.
export function configuredHarnessId(values: unknown): "codex" | "openclaw" | undefined {
  const { agents, models } = responseFields(values);
  const agentPolicy = responseFields(agents);
  const defaults = responseFields(agentPolicy.defaults);
  const entries = Object.values(responseFields(agentPolicy.entries)).map(responseFields);
  const model = primaryModel(defaults, entries);
  if (typeof model !== "string") {
    return undefined;
  }
  const [providerId = ""] = model.split("/", 1);
  const provider = responseFields(responseFields(models).providers)[providerId];
  const providerModels = responseFields(provider).models;
  const modelId = model.slice(providerId.length + 1);
  const listedModel = Array.isArray(providerModels)
    ? providerModels.find((entry: unknown) => {
        const { id } = responseFields(entry);
        return id === model || id === modelId;
      })
    : undefined;
  const policies = [
    responseFields(defaults.models)[model],
    ...entries.map((entry) => responseFields(entry.models)[model]),
    listedModel,
    provider,
  ];
  const runtimes = new Set(
    policies
      .map((policy) => responseFields(responseFields(policy).agentRuntime).id)
      .filter(Boolean),
  );
  if (runtimes.size === 1) {
    const [runtime] = runtimes;
    return runtime === "codex" || runtime === "openclaw" ? runtime : undefined;
  }
  return runtimes.size === 0 && !provider && !["openai", "codex"].includes(providerId)
    ? "openclaw"
    : undefined;
}

type AuthBinding = HarnessAuthBinding | null | undefined;
export type ModelDeliveryCapabilities = InstallationCapabilities;
export type ModelSourcePurpose =
  | ModelProviderAuthenticationOption
  | "openai"
  | "codex-pat"
  | "builtin_codex"
  | "embedded"
  | "direct-api-key"
  | "direct-codex-pat"
  | "direct-model"
  | "interceptor-api-key";

type ModelCredentialMethod = "api_key" | "codex_pat" | "oauth";

/** Console selection and enrollment follow the Installation-selected model delivery profile. */
export function modelCredentialPolicy(
  executionMode: string | undefined,
  delivery: ModelDeliveryCapabilities["dedicatedModelDelivery"],
  method: ModelCredentialMethod,
): { purpose: ModelSourcePurpose; preset: "openai" | "codex-pat" | undefined; available: boolean } {
  if (method === "oauth") {
    return {
      purpose: "builtin_codex",
      preset: undefined,
      available: executionMode === "dedicated" && delivery === "proxy",
    };
  }
  if (executionMode === "embedded") {
    return { purpose: "embedded", preset: undefined, available: method === "api_key" };
  }
  if (method === "codex_pat") {
    return {
      purpose: delivery === "proxy" ? "codex-pat" : "direct-codex-pat",
      preset: "codex-pat",
      available: delivery === "direct" || delivery === "proxy",
    };
  }
  let purpose: ModelSourcePurpose = "direct-api-key";
  if (delivery === "proxy") {
    purpose = "openai";
  } else if (delivery === "interceptor") {
    purpose = "interceptor-api-key";
  }
  return {
    purpose,
    preset: delivery === "proxy" ? "openai" : undefined,
    available: delivery !== undefined,
  };
}

export const CODEX_SOURCE_DESTINATION_HINT =
  "An OpenAI Source requires the OpenAI Responses destination. The Console cannot check Codex's effective destination before saving; deployment checks it. If the Installation default differs, set Harness destination to an override with Provider base URL https://api.openai.com/v1 and Provider protocol Responses.";

export const STARTUP_MODEL_DESTINATION_HINT =
  "Startup API keys use the Installation-configured provider destination. Codex PATs use their fixed destination. Model provider overrides are unavailable.";

export const EMBEDDED_SOURCE_HINT =
  "Embedded OpenClaw is a testing mode. The Gateway and its tools can read and use the model key directly. Updating the Credential Source requires a managed redeploy.";

/** Return the configured model provider only when managed model Sources can apply. */
export function modelSourceProvider(
  configuration: unknown,
  harnessId: string | undefined,
  executionMode: string | undefined,
): "openai" | "codex" | undefined {
  if (executionMode !== "dedicated") {
    return undefined;
  }
  const selection = responseFields(
    responseFields(responseFields(configuration).agents).defaults,
  ).model;
  const primary = typeof selection === "string" ? selection : responseFields(selection).primary;
  const providerId = typeof primary === "string" ? primary.split("/", 1)[0] : undefined;
  if (harnessId === "codex" && (providerId === "codex" || providerId === "openai")) {
    return providerId;
  }
  const provider = responseFields(
    responseFields(responseFields(configuration).models).providers,
  ).openai;
  const nativeOpenAI = responseFields(provider);
  return harnessId === "openclaw" &&
    providerId === "openai" &&
    nativeOpenAI.api === "openai-responses" &&
    typeof nativeOpenAI.baseUrl === "string" &&
    normalizeOpenAiBaseUrl(nativeOpenAI.baseUrl) === "https://api.openai.com/v1"
    ? "openai"
    : undefined;
}

export function credentialSourceOperateDenial(cause: unknown, id: string, current = false) {
  const denial = namedDenial(cause);
  const target = `CredentialSource ${id}`;
  const qualification = current
    ? ", the Agent's current Harness authentication: every update checks it, even one that replaces it"
    : "";
  return denial ===
    `Not authorized: this needs CredentialSource operate on ${target}${qualification}. Ask an Installation administrator to grant it.`
    ? denial
    : undefined;
}

/** Model-specific admission candidates; saving still checks exact Source operate. */
export const modelCredentialSourceSelection = {
  eligible(source: CredentialSourceSummary, purpose: ModelSourcePurpose | undefined) {
    if (source.state !== "ready") {
      return false;
    }
    if (typeof purpose === "object") {
      return (
        source.type === purpose.credentialType &&
        source.connectionTemplateId === purpose.connectionTemplateId &&
        (source.type === "static" ||
          (source.oauthConsentKind === "connection_template" && !source.reconnectRequired))
      );
    }
    if (purpose === "embedded") {
      return source.type === "static" && source.modelPreset !== "codex-pat";
    }
    if (purpose === "direct-model") {
      return source.type === "static" && source.connectionTemplateId === undefined;
    }
    if (purpose === "direct-api-key") {
      return (
        source.type === "static" &&
        source.modelPreset !== "codex-pat" &&
        source.connectionTemplateId === undefined
      );
    }
    if (purpose === "direct-codex-pat") {
      return (
        source.type === "static" &&
        source.modelPreset === "codex-pat" &&
        source.connectionTemplateId === undefined
      );
    }
    if (purpose === "interceptor-api-key") {
      return (
        source.type === "static" &&
        source.modelPreset === undefined &&
        source.connectionTemplateId === undefined
      );
    }
    if (source.connectionTemplateId !== undefined) {
      return false;
    }
    if (source.type === "oauth2-refresh-token") {
      return (
        (purpose === undefined || purpose === "builtin_codex") &&
        source.oauthConsentKind === "builtin_codex"
      );
    }
    return (
      source.type === "static" &&
      source.modelPreset !== undefined &&
      (purpose === undefined || source.modelPreset === purpose)
    );
  },
  listStatus(hasEligible: boolean, purpose: ModelSourcePurpose | undefined) {
    if (hasEligible) {
      return "Listing confirms read access. Saving the Agent checks Credential Source operate permission.";
    }
    if (typeof purpose === "object") {
      if (purpose.credentialType === "oauth2-refresh-token") {
        return "No matching accounts are available. Choose Connect account… to sign in.";
      }
      return "No matching ready credentials are readable in this Namespace.";
    }
    if (purpose === "builtin_codex") {
      return "No matching ready ChatGPT OAuth Credential Sources are readable in this Namespace.";
    }
    return purpose === undefined
      ? "No matching ready model Credential Sources are readable in this Namespace."
      : "No matching ready static model Credential Sources are readable in this Namespace.";
  },
  listFailure(cause: unknown) {
    return describeFailure(cause, {
      need: {
        task: "listing Credential Sources",
        grant: "Namespace read and Credential Source read",
      },
    });
  },
};

function providerAuthLabel(option: ModelProviderAuthenticationOption) {
  return option.credentialType === "oauth2-refresh-token" ? "OAuth account" : "API key (Bearer)";
}

export function providerAuthOptions(provider: ModelProviderView, currentId?: string) {
  const options = provider.authenticationOptions;
  const choices = options.map((option) => {
    const sameType = options.filter((other) => other.credentialType === option.credentialType);
    const label: string[] = [providerAuthLabel(option)];
    if (sameType.length > 1) {
      if (option.displayName) {
        label.push(option.displayName);
      }
      if (
        !option.displayName ||
        sameType.some((other) => other !== option && other.displayName === option.displayName)
      ) {
        label.push(option.connectionTemplateId);
      }
    }
    return element("option", { value: option.connectionTemplateId }, label.join(" · "));
  });
  if (choices.length > 1 || currentId) {
    const prompt = currentId
      ? `Current Credential Source · ${currentId}`
      : "Choose an authentication method";
    choices.unshift(element("option", { value: "", disabled: true, selected: true }, prompt));
  }
  return choices;
}

/** Ask for creation access only when connecting. Reusing an account does not require it. */
export async function connectModelAccount(
  context: AgentAccessContext,
  provider: ModelProviderView,
  option: ModelProviderAuthenticationOption,
  picker: { control: HTMLSelectElement; selectCreated(source: CredentialSourceSummary): void },
) {
  const anchor = picker.control;
  let attempt: AbortController | null = null;
  const dialog = createSourceDialog(
    anchor.closest("main") ?? document.body,
    provider.displayName,
    () => {
      attempt?.abort();
      dialog.close();
    },
    () => {
      if (context.isCurrent() && anchor.isConnected) {
        anchor.focus();
      }
    },
  );
  dialog.heading.textContent = "Connect account";
  const current = () => context.isCurrent() && anchor.isConnected && dialog.current.open;
  const base = `/namespaces/${encodeURIComponent(context.namespaceId)}`;
  dialog.body.append(
    element("p", { role: "status" }, "Loading the provider’s connection template…"),
  );
  try {
    const selected = await providerAccountTemplate(
      context,
      base,
      provider,
      option.connectionTemplateId,
    );
    if (!current()) {
      return;
    }
    if (!selected) {
      dialog.body.replaceChildren(
        statusBlock(
          "warning",
          null,
          "The provider’s OAuth template is unavailable. Ask an administrator to check the provider.",
        ),
      );
      return;
    }
    const details = element(
      "div",
      { className: "stack" },
      element("p", {}, `${selected.displayName} · ${selected.current.issuer}`),
      element(
        "p",
        { className: "hint" },
        "This account stays in Credentials even if you discard the Agent draft.",
      ),
    );
    const result = element("div", { role: "status" });
    const submit = button("Continue to sign in", () => void start(), { tone: "primary" });
    dialog.body.replaceChildren(details, result);
    dialog.actions.append(submit);
    const start = prepareOAuthSource(context, selected, {
      details,
      result,
      submit,
      onPending(active) {
        attempt = active;
      },
      async onConnected(id) {
        try {
          const response = await context.request(
            base + "/credential-sources/" + encodeURIComponent(id),
          );
          if (!current()) {
            return;
          }
          const source = readCredentialSourceMetadata(response, context.namespaceId);
          if (source?.id === id && modelCredentialSourceSelection.eligible(source, option)) {
            picker.selectCreated(source);
            dialog.close();
            return;
          }
        } catch (error) {
          if (requestFailure(error).status === 401) {
            context.onExpired();
            return;
          }
        }
        if (current()) {
          details.replaceChildren();
          submit.hidden = true;
          dialog.cancel.textContent = "Close";
          result.replaceChildren(
            statusBlock(
              "warning",
              "Account connected",
              "The new credential could not be confirmed. Refresh the Source list or ask an administrator to check your access.",
            ),
          );
        }
      },
    });
  } catch (cause) {
    if (!current()) {
      return;
    }
    const status = requestFailure(cause).status;
    if (status === 401) {
      context.onExpired();
      return;
    }
    dialog.body.replaceChildren(
      statusBlock(
        "danger",
        null,
        status === 403
          ? createFailure(cause)
          : "Could not load the connection template. Close this dialog and try again.",
      ),
    );
  }
}

type HarnessAuthContext = AgentAccessContext & {
  agentId?: string | undefined;
  installationAdmin?: boolean | null;
};

export function harnessAuthDescription(binding: AuthBinding) {
  if (!binding) {
    return "None selected";
  }
  if (binding.method === "credential_source") {
    return `Credential Source · ${binding.sourceId}`;
  }
  if (binding.method === "runtime") {
    return "Operator-managed credentials";
  }
  if (binding.method === "codex_pat" && binding.source.kind === "service_account") {
    return `ChatGPT service account · ${binding.source.id}`;
  }
  return "Unsupported authentication binding";
}

interface HarnessAuthDraft {
  method: string;
  connectionTemplateId?: string;
  credentialSource: CredentialSourceReference | null;
  oauthLogin: DeviceLogin | null;
}

export function createHarnessAuthFields(
  context: HarnessAuthContext,
  binding: AuthBinding,
  harnessId: ReturnType<typeof configuredHarnessId>,
  options: {
    draft?: HarnessAuthDraft | undefined;
    executionMode?: string;
    configuration?: unknown;
    capabilities?: ModelDeliveryCapabilities;
    // null means this Agent has a provider, but its catalog is unavailable to the editor.
    modelProvider?: ModelProviderView | null;
    onChange?(): void;
    onStartSettled?(): void;
    onEnrollmentPending?(pending: boolean): void;
  } = {},
) {
  const provider = options.modelProvider;
  const named = provider !== undefined;
  const draft = options.draft;
  const currentId = binding?.method === "credential_source" ? binding.sourceId : undefined;
  let selectedCredentialSource: CredentialSourceReference | null = currentId
    ? { kind: "credential_source", namespaceId: context.namespaceId, id: currentId }
    : null;
  if (draft) {
    selectedCredentialSource = draft.credentialSource;
  }
  const providerMethod = element("select", { id: "harness-provider-method" });
  const authOption = (id = providerMethod.value) =>
    provider?.authenticationOptions.find((option) => option.connectionTemplateId === id);
  if (provider) {
    // A saved Source need not belong to a method the provider still offers.
    const saved = selectedCredentialSource?.id === currentId ? currentId : undefined;
    providerMethod.append(...providerAuthOptions(provider, saved));
    if (draft?.connectionTemplateId) {
      if (authOption(draft.connectionTemplateId)) {
        providerMethod.value = draft.connectionTemplateId;
      } else {
        selectedCredentialSource = null;
      }
    }
  }
  const providerId = modelSourceProvider(options.configuration, harnessId, options.executionMode);
  const embedded = harnessId === "openclaw" && options.executionMode === "embedded";
  const delivery = options.capabilities?.dedicatedModelDelivery;
  const startupDelivery = delivery === "direct" || delivery === "interceptor";
  const placementUnavailable =
    embedded &&
    options.capabilities !== undefined &&
    options.capabilities.openclaw?.embeddedModelSources !== true;
  let initialPurpose: ModelSourcePurpose | undefined;
  if (named) {
    initialPurpose = authOption();
  } else if (embedded) {
    initialPurpose = "embedded";
  } else if (delivery === "interceptor") {
    initialPurpose = "interceptor-api-key";
  } else if (delivery === "direct") {
    initialPurpose = harnessId === "codex" ? "direct-model" : "direct-api-key";
  } else if (providerId !== "codex") {
    initialPurpose = "openai";
  }
  // Capability discovery authorizes Agent create. Editing relies on exact Agent PATCH and deploy admission.
  const sourceCompatible = named
    ? Boolean(provider)
    : providerId !== undefined || embedded || delivery !== undefined;
  const currentAccount =
    binding?.method === "codex_pat" && binding.source.kind === "service_account"
      ? binding.source
      : undefined;
  const method = element(
    "select",
    { id: "harness-auth-method" },
    element("option", { value: "" }, "None"),
    element("option", { value: "api_key" }, "API key"),
    harnessId === "codex" && !embedded && delivery !== "interceptor"
      ? element("option", { value: "codex_pat" }, "Codex PAT")
      : null,
    sourceCompatible ||
      binding?.method === "credential_source" ||
      options.draft?.method === "credential_source"
      ? element("option", { value: "credential_source" }, "Credential Source")
      : null,
    harnessId === "codex" && delivery !== "direct" && delivery !== "interceptor"
      ? element(
          "option",
          { value: "device_login", disabled: delivery !== "proxy" },
          delivery === "proxy"
            ? "ChatGPT OAuth (Experimental)"
            : "ChatGPT OAuth (placement unavailable)",
        )
      : null,
    element("option", { value: "runtime" }, "Operator-managed credentials"),
    currentAccount
      ? element(
          "option",
          { value: "service_account" },
          "Issued ChatGPT service account (saved binding)",
        )
      : null,
  );
  method.value = currentAccount
    ? "service_account"
    : binding?.method === "runtime" || binding?.method === "credential_source"
      ? binding.method
      : "";
  let clearingReplacement = false;
  if (draft) {
    method.value = draft.method;
  }
  if (named) {
    method.value = "credential_source";
  }
  let disabled = false;
  let disabledReason: HTMLElement | null = null;
  const section = element("fieldset", { className: "harness-auth-fields" });
  const canEnroll = () => {
    const openClawModeOffered =
      harnessId !== "openclaw" ||
      (options.executionMode !== undefined &&
        options.capabilities?.openclaw?.executionModes.some(
          (mode) => mode === options.executionMode,
        ) === true);
    const selectedMethod = method.value === "codex_pat" ? "codex_pat" : "api_key";
    return (
      !disabled &&
      openClawModeOffered &&
      options.capabilities !== undefined &&
      !placementUnavailable &&
      (named
        ? Boolean(authOption()) && delivery === "proxy"
        : method.value === "api_key" || method.value === "codex_pat") &&
      modelCredentialPolicy(options.executionMode, delivery, selectedMethod).available
    );
  };
  const sourcePicker = createStaticCredentialSourcePicker<ModelSourcePurpose>(context, section, {
    id: "harness-auth-existing-source",
    label: "Model credential",
    initial: selectedCredentialSource,
    currentId: currentId ?? null,
    ...(initialPurpose === undefined ? {} : { criteria: initialPurpose }),
    onChange(source: CredentialSourceReference | null) {
      selectedCredentialSource = source;
      options.onChange?.();
    },
    selection: {
      ...modelCredentialSourceSelection,
      onCurrentSource(source) {
        // The Agent stores only the Source ID. Infer its method from the existing list read.
        const current = source.connectionTemplateId && authOption(source.connectionTemplateId);
        if (current && !providerMethod.value) {
          providerMethod.value = current.connectionTemplateId;
          update();
        }
      },
    },
    deliveryHint: "Save authentication and deploy a new version to apply it.",
    enrollmentAllowed: canEnroll,
    get connectionTemplateId() {
      return authOption()?.connectionTemplateId;
    },
    alternateEnrollment() {
      const option = authOption();
      if (provider && option?.credentialType === "oauth2-refresh-token") {
        return {
          label: "Connect account…",
          onCreate(): void {
            void connectModelAccount(context, provider, option, sourcePicker);
          },
        };
      }
      return undefined;
    },
    enrollmentPreset: () =>
      named
        ? undefined
        : modelCredentialPolicy(
            options.executionMode,
            delivery,
            method.value === "codex_pat" ? "codex_pat" : "api_key",
          ).preset,
    onPending: (pending) => options.onEnrollmentPending?.(pending),
  });
  const oauthLogin = createDeviceLogin({
    context,
    agentId: context.agentId,
    initial: draft?.oauthLogin,
    hint: "Sign in to replace this Agent's credential, then save the authentication source. If this Agent has an active revision, complete Stop before deploying the replacement.",
    onChange(source) {
      if (method.value === "device_login") {
        const cleared = selectedCredentialSource !== null && source === null;
        selectedCredentialSource = source;
        if (cleared && binding?.method === "credential_source") {
          clearingReplacement = true;
          method.value = "credential_source";
          update();
          method.focus();
        }
        options.onChange?.();
      } else if (clearingReplacement && source) {
        // A refused discard restores the staged login and its visible replacement choice.
        clearingReplacement = false;
        method.value = "device_login";
        selectedCredentialSource = source;
        update();
        options.onChange?.();
      }
    },
    onStartSettled: () => options.onStartSettled?.(),
  });
  oauthLogin.setOffered(deviceLoginOffered(options.capabilities));
  const currentSourceHint = element("p", { className: "hint" });
  let codexDestinationHint = CODEX_SOURCE_DESTINATION_HINT;
  if (startupDelivery) {
    codexDestinationHint = STARTUP_MODEL_DESTINATION_HINT;
  } else if (providerId === "codex") {
    codexDestinationHint +=
      " Codex PAT and built-in ChatGPT OAuth Sources have fixed destinations. When the Console can read the Source, it selects Use Installation default and disables model provider overrides. Deployment checks compatibility.";
  }
  const codexSourceHint = element("p", { className: "hint" }, codexDestinationHint);
  const accountField = element(
    "p",
    { className: "hint" },
    `This saved binding refers to issued ChatGPT service account ${currentAccount?.id ?? ""}. It cannot be deployed. Choose the account's issued Credential Source under Codex PAT or Credential Source, or clear the binding.`,
  );
  const runtimeHint = element(
    "p",
    { className: "hint" },
    "Configured on the runtime host; OpenClaw Enterprise does not check it.",
  );
  const validationHint = element(
    "p",
    { className: "hint" },
    "Managed sources are checked during deployment. OpenClaw Enterprise does not check operator-managed credentials. Selection does not establish provider login or model readiness.",
  );
  const providerLabel = element("p", {}, provider?.displayName ?? "Saved model provider");
  const providerMethodField = field({
    label: "Authentication method",
    control: providerMethod,
    className: "form-field",
  });
  section.append(
    element("legend", {}, "Harness authentication"),
    ...(named
      ? [providerLabel, providerMethodField]
      : [
          element(
            "div",
            { className: "form-field" },
            element("label", { for: method.id }, "Authentication source"),
            method,
          ),
        ]),
    sourcePicker.field,
    currentSourceHint,
    codexSourceHint,
    oauthLogin.section,
    accountField,
    runtimeHint,
    validationHint,
  );
  function update() {
    runtimeHint.hidden = method.value !== "runtime";
    const directApiKey = method.value === "api_key";
    const directPat = method.value === "codex_pat";
    const picksSource = directApiKey || directPat || method.value === "credential_source";
    const usesOAuth = method.value === "device_login" && harnessId === "codex";
    validationHint.hidden = usesOAuth;
    oauthLogin.setActive(usesOAuth);
    oauthLogin.setDisabled(disabled || delivery !== "proxy");
    currentSourceHint.hidden = !picksSource;
    if (options.modelProvider === null) {
      currentSourceHint.textContent =
        "The saved model provider is unavailable. The current credential is preserved. Ask an administrator to check the provider before replacing it.";
    } else if (placementUnavailable) {
      currentSourceHint.textContent =
        "This Installation does not support Embedded model credential delivery.";
    } else if (embedded) {
      currentSourceHint.textContent = `${EMBEDDED_SOURCE_HINT} Saving changes the draft; deployment checks Source delivery.`;
    } else if (directApiKey || directPat) {
      currentSourceHint.textContent = canEnroll()
        ? "Select a ready static Credential Source. Saving checks exact Source operate permission; deployment checks the configured placement and delivery requirements."
        : "Select a saved Credential Source, or create one in Credentials if you have access. Saving checks exact Source operate permission; deployment checks delivery.";
    } else if (binding?.method === "credential_source") {
      if (!sourceCompatible) {
        currentSourceHint.textContent =
          "The Agent's current credential source is preserved. Source replacement is unavailable for the configured model provider or destination.";
      } else {
        const replacement = startupDelivery
          ? "Deploy a new version to apply the replacement."
          : "If this Agent has an active revision, complete Stop before deploying the replacement.";
        currentSourceHint.textContent = `The Agent's current credential source is preserved until you select and save another authentication source. ${replacement}`;
      }
    } else {
      currentSourceHint.textContent = startupDelivery
        ? "Save this Credential Source and deploy a new version to apply it."
        : "If this Agent has an active revision, complete Stop before deploying this managed Source.";
    }
    codexSourceHint.hidden = named || method.value !== "credential_source" || harnessId !== "codex";
    const option = authOption();
    providerMethodField.hidden =
      !provider || (provider.authenticationOptions.length === 1 && !!option);
    if (provider && option && providerMethodField.hidden) {
      providerLabel.textContent = `${provider.displayName} · ${providerAuthLabel(option)}`;
    }
    const purpose =
      directApiKey || directPat
        ? modelCredentialPolicy(
            options.executionMode,
            delivery,
            directPat ? "codex_pat" : "api_key",
          ).purpose
        : (option ?? initialPurpose);
    sourcePicker.setActive(picksSource && (directApiKey || directPat || sourceCompatible), purpose);
    if (named && !option) {
      sourcePicker.field.hidden = true;
    }
    sourcePicker.setDisabled(disabled || placementUnavailable, disabled ? disabledReason : null);
    sourcePicker.refreshEnrollment();
    accountField.hidden = method.value !== "service_account";
    if (usesOAuth) {
      selectedCredentialSource = oauthLogin.source;
    } else if (picksSource) {
      selectedCredentialSource = sourcePicker.source;
    } else {
      selectedCredentialSource = null;
    }
  }
  method.addEventListener("change", () => {
    clearingReplacement = false;
    update();
  });
  providerMethod.addEventListener("change", () => {
    sourcePicker.reset();
    update();
    options.onChange?.();
  });
  update();
  return {
    section,
    capture: (): HarnessAuthDraft => ({
      method: method.value,
      ...(providerMethod.value &&
        selectedCredentialSource?.id !== currentId && {
          connectionTemplateId: providerMethod.value,
        }),
      credentialSource: selectedCredentialSource,
      oauthLogin: oauthLogin.capture(),
    }),
    // A disabled method with a shown reason remains keyboard-reachable.
    setDisabled(value: boolean, reason: HTMLElement | null = null) {
      disabled = value;
      disabledReason = value ? reason : null;
      setUnavailable(method, value, reason);
      setUnavailable(providerMethod, value, reason);
      sourcePicker.setDisabled(
        value ||
          placementUnavailable ||
          !["api_key", "codex_pat", "credential_source"].includes(method.value),
        disabledReason,
      );
      sourcePicker.refreshEnrollment();
      oauthLogin.setDisabled(value || delivery !== "proxy");
    },
    async readBinding(): Promise<HarnessAuthBinding | null> {
      if (!method.value) {
        return null;
      }
      if (method.value === "runtime") {
        return { method: "runtime" };
      }
      if (method.value === "service_account" && currentAccount) {
        return { method: "codex_pat", source: currentAccount };
      }
      if (["api_key", "codex_pat", "credential_source"].includes(method.value)) {
        if (!selectedCredentialSource) {
          throw new Error("Choose an existing Credential Source.");
        }
        return { method: "credential_source", sourceId: selectedCredentialSource.id };
      }
      if (method.value === "device_login") {
        const sourceId = selectedCredentialSource?.id;
        if (!sourceId) {
          throw new Error("Complete ChatGPT sign-in before saving.");
        }
        return { method: "credential_source", sourceId };
      }
      throw new Error("Choose an authentication source.");
    },
    get managedGrantRequested() {
      if (embedded || delivery !== "proxy") {
        return false;
      }
      return ["api_key", "codex_pat", "credential_source", "device_login"].includes(method.value);
    },
  };
}
