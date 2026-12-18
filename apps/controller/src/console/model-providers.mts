import type {
  ConnectionTemplate,
  InferenceProtocol,
  ModelProviderModel,
  ModelProviderSettings,
  ModelProviderView,
  Namespace,
} from "@openclaw-enterprise/contracts";

import { usableProviders } from "./agents/named-provider-choices.mjs";
import {
  INSTALLATION_ADMINISTRATION,
  requestFailure,
  refusedAsNonAdministrator,
} from "./api-client.mjs";
import {
  connectionTemplates,
  openConnectionTemplateEditor,
  templateAuthentication,
} from "./connection-templates.mjs";
import {
  button,
  element,
  field,
  setFieldError,
  setText,
  validateFields,
  validateOnSubmit,
} from "./dom.mjs";
import {
  inferenceTemplateDestination,
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
} from "./model-provider-contract.mjs";
import { providerSupportsCodex } from "./model-provider-options.mjs";
import { oauthCatalog } from "./oauth-catalog.mjs";
import { availabilityLabel, oauthFailure } from "./oauth-client-registration.mjs";
import type { ConsolePageContext } from "./page-context.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
const option = (value: string, label: string) => element("option", { value }, label);
const formats = {
  "openai-responses": "OpenAI Responses",
  "openai-completions": "OpenAI Chat Completions",
};

function modelRow(initial: ModelProviderModel | undefined, remove: () => void) {
  const modelId = element("input", {
    required: true,
    maxLength: 256,
    "data-trim": "",
    value: initial?.id ?? "",
    placeholder: "e.g. qwen3-8b",
  });
  const name = element("input", { maxLength: 200, value: initial?.name ?? "" });
  function number(value?: number, min = 1) {
    return element("input", {
      type: "number",
      min,
      step: min ? "1" : "any",
      value: value?.toString() ?? "",
    });
  }
  const contextWindow = number(initial?.contextWindow);
  const maxTokens = number(initial?.maxTokens);
  const costKeys = ["input", "output", "cacheRead", "cacheWrite"] as const;
  const costs = costKeys.map((key) => number(initial?.cost?.[key], 0));
  const costLabels = ["Input", "Output", "Cache read", "Cache write"];
  const advanced = element(
    "details",
    {},
    element("summary", {}, "Token limits and costs for Dedicated OpenClaw"),
    element(
      "div",
      { className: "provider-fields" },
      field({ label: "Context window (tokens)", control: contextWindow }),
      field({ label: "Maximum output tokens", control: maxTokens }),
    ),
    element(
      "p",
      { className: "hint" },
      "Enter all four costs in USD per million tokens. Use 0 for free usage.",
    ),
    element(
      "div",
      { className: "provider-fields" },
      ...costs.map((input, i) => field({ label: costLabels[i]!, control: input })),
    ),
  );
  advanced.addEventListener("input", () => {
    const someCosts = costs.some((input) => input.value !== "");
    for (const input of costs) {
      input.required = someCosts;
    }
  });
  const node = element(
    "fieldset",
    { className: "connection-template-fields provider-model" },
    element(
      "div",
      { className: "provider-fields" },
      field({ label: "Model ID", control: modelId }),
      field({ label: "Display name (optional)", control: name }),
      button("Remove model", remove, { size: "sm" }),
    ),
    advanced,
  );
  return {
    node,
    modelId,
    read(): ModelProviderModel {
      return {
        id: modelId.value.trim(),
        ...(name.value.trim() ? { name: name.value.trim() } : {}),
        ...(contextWindow.value ? { contextWindow: contextWindow.valueAsNumber } : {}),
        ...(maxTokens.value ? { maxTokens: maxTokens.valueAsNumber } : {}),
        ...(costs.every((input) => input.value !== "")
          ? {
              cost: {
                input: costs[0]!.valueAsNumber,
                output: costs[1]!.valueAsNumber,
                cacheRead: costs[2]!.valueAsNumber,
                cacheWrite: costs[3]!.valueAsNumber,
              },
            }
          : {}),
      };
    },
  };
}

function confirmsProvider(saved: ModelProviderView, expected: ModelProviderSettings, id?: string) {
  if (!Array.isArray(saved.connectionTemplateIds)) {
    return false;
  }
  const templates = new Set(saved.connectionTemplateIds);
  return (
    saved.id &&
    (!id || saved.id === id) &&
    saved.settingsFingerprint &&
    saved.displayName === expected.displayName &&
    saved.baseUrl === expected.baseUrl &&
    saved.protocol === expected.protocol &&
    saved.discovery === expected.discovery &&
    templates.size === expected.connectionTemplateIds.length &&
    expected.connectionTemplateIds.every((id) => templates.has(id)) &&
    saved.defaultModelId === expected.defaultModelId &&
    saved.models.length === expected.models.length &&
    saved.models.every((model, i) => {
      const row = expected.models[i]!;
      return (
        model.id === row.id &&
        model.name === row.name &&
        model.contextWindow === row.contextWindow &&
        model.maxTokens === row.maxTokens &&
        model.cost?.input === row.cost?.input &&
        model.cost?.output === row.cost?.output &&
        model.cost?.cacheRead === row.cost?.cacheRead &&
        model.cost?.cacheWrite === row.cost?.cacheWrite
      );
    })
  );
}

function formatLink(path: string, text: string) {
  return element(
    "a",
    {
      href: "https://developers.openai.com/api/reference/resources/" + path + "/methods/create",
      target: "_blank",
      rel: "noopener noreferrer",
    },
    text,
  );
}

function providerPresets(forms: Record<string, HTMLFormElement>) {
  const picker = element("select", {}, option("", "Choose a preset"));
  const panel = element(
    "details",
    {},
    element("summary", {}, "Presets"),
    field({ label: "Provider preset", control: picker }),
  );
  for (const [name, form] of Object.entries(forms)) {
    picker.append(option(name, name));
    form.hidden = true;
    panel.append(form);
    picker.addEventListener("change", () => {
      form.hidden = picker.value !== name;
    });
  }
  panel.addEventListener("submit", () => {
    panel.open = false;
  });
  return panel;
}

function vertexPreset(apply: (url: string) => void) {
  const project = element("input", {
    required: true,
    placeholder: "my-project",
    pattern: "[a-zA-Z0-9\\-]+",
  });
  const location = element("input", { required: true, value: "global", pattern: "[a-z0-9\\-]+" });
  const setup = element(
    "form",
    { className: "connection-template-fields" },
    element(
      "p",
      { className: "hint" },
      "Set up Chat Completions for your project and location. Review the model IDs and token limits before saving.",
    ),
    element(
      "div",
      { className: "provider-fields" },
      field({ label: "Google Cloud project ID", control: project }),
      field({
        label: "Location",
        control: location,
        help: "Use global or a region such as us-central1.",
      }),
    ),
    element("button", { type: "submit", className: "button button--sm" }, "Apply preset"),
  );
  validateOnSubmit(setup);
  setup.addEventListener("submit", (event) => {
    event.preventDefault();
    const prefix = location.value === "global" ? "" : location.value + "-";
    apply(
      `https://${prefix}aiplatform.googleapis.com/v1/projects/${project.value}/locations/${location.value}/endpoints/openapi`,
    );
  });
  return setup;
}

function providerCatalog(add: HTMLButtonElement | null) {
  return oauthCatalog(add ? "Saved providers" : "Available providers", add, "Provider", [
    "Models",
    "API format",
    "Endpoint",
  ]);
}

function providerRow(provider: ModelProviderView, actions: HTMLButtonElement[] = []) {
  const models =
    provider.discovery === "all"
      ? [
          element(
            "div",
            {},
            "All discovered models",
            provider.defaultModelId ? " · " + provider.defaultModelId + " (preferred)" : "",
          ),
        ]
      : provider.models.map((model) => {
          const name =
            model.name && model.name !== model.id ? model.name + " · " + model.id : model.id;
          return element(
            "div",
            {},
            name + (model.id === provider.defaultModelId ? " (default)" : ""),
          );
        });
  if (provider.discovery === "specific") {
    models.push(element("div", { className: "hint" }, "Filtered by credential"));
  }
  return {
    name: provider.connectionTemplateIds.length
      ? provider.displayName
      : provider.displayName + " (Unpublished)",
    details: [element("div", {}, ...models), formats[provider.protocol], provider.baseUrl],
    actions,
  };
}

export function renderAvailableProviders(
  context: Context & Pick<ConsolePageContext, "onExpired"> & { namespaceId: string },
  canCreateAgent: boolean | undefined,
) {
  const { section, list, notice, showRows } = providerCatalog(null);
  const denied =
    "You need permission to create Agents in this Namespace to view its model providers.";
  if (canCreateAgent === false) {
    notice.textContent = denied;
    return section;
  }
  async function load() {
    list.replaceChildren();
    notice.textContent = "Loading model providers…";
    try {
      const providers = await usableProviders(context);
      if (!context.isCurrent()) {
        return;
      }
      showRows(providers.map((provider) => providerRow(provider)));
      notice.textContent = providers.length
        ? ""
        : "No saved providers are available in this Namespace. Ask an Installation administrator to add a provider.";
    } catch (error) {
      if (!context.isCurrent()) {
        return;
      }
      const { status } = requestFailure(error);
      if (status === 401) {
        context.onExpired();
      } else if (status === 403) {
        notice.textContent = denied;
      } else {
        notice.textContent = "Could not load model providers.";
        list.replaceChildren(button("Reload model providers", () => void load()));
      }
    }
  }
  void load();
  return section;
}

export async function providerEnrollmentTemplates(
  context: Context,
  base: string,
  provider: ModelProviderView,
) {
  const templates = (await context.request(base + "/connection-templates")) as ConnectionTemplate[];
  return templates.filter(
    (t) =>
      provider.connectionTemplateIds.includes(t.id) &&
      modelProviderRequestApproved(provider, t.current),
  );
}

export function providerTemplateLabel(
  template: ConnectionTemplate,
  choices: ConnectionTemplate[],
  namespaces?: readonly Namespace[],
) {
  const { id, displayName, current } = template;
  const { credential } = templateAuthentication[current.mode];
  const scope =
    !namespaces && template.namespaceId
      ? "This Namespace"
      : availabilityLabel(template, namespaces ?? []);
  const duplicate = choices.some(
    (other) =>
      other.id !== id &&
      other.namespaceId === template.namespaceId &&
      other.displayName === displayName &&
      other.current.mode === current.mode,
  );
  return `${displayName} · ${credential} · ${scope}` + (duplicate ? " · " + id : "");
}

export function renderModelProviders(context: Context, namespaces: readonly Namespace[]) {
  let templates: ConnectionTemplate[] = [];
  const add = button("Add model provider", () => edit(), { tone: "primary", size: "sm" });
  const { section, list, notice, showRows } = providerCatalog(add);
  async function load(saved = "") {
    add.disabled = true;
    list.replaceChildren();
    notice.textContent = "Loading model providers…";
    try {
      const [providers, available] = await Promise.all([
        context.request("/model-providers", INSTALLATION_ADMINISTRATION) as Promise<
          ModelProviderView[]
        >,
        connectionTemplates(context),
      ]);
      if (!context.isCurrent()) {
        return;
      }
      templates = available;
      showRows(
        providers.map((provider) =>
          providerRow(provider, [
            button("Edit", () => edit(provider), {
              size: "sm",
              "aria-label": "Edit " + provider.displayName,
            }),
          ]),
        ),
      );
      notice.textContent =
        saved ||
        (providers.length
          ? ""
          : "Add a provider to share a model catalog and endpoint across Namespaces. Each team supplies its own credential.");
      add.disabled = false;
    } catch (error) {
      if (!context.isCurrent() || refusedAsNonAdministrator(error)) {
        return;
      }
      notice.textContent = oauthFailure(error, "the model provider list");
      list.replaceChildren(button("Reload model providers", () => void load()));
    }
  }

  function edit(provider?: ModelProviderView) {
    openModelProviderEditor(context, {
      parent: section,
      namespaces,
      templates,
      provider,
      onReload: () => void load(),
      onSaved(saved) {
        if (provider?.connectionTemplateIds.length && !saved.connectionTemplateIds.length) {
          void load("Unpublished " + saved.displayName + ".");
        } else {
          void load("Saved " + saved.displayName + ".");
        }
      },
    });
  }
  void load();
  return section;
}

export function openModelProviderEditor(
  context: Context,
  {
    parent,
    namespaces,
    templates,
    provider,
    onReload,
    onSaved,
  }: {
    parent: HTMLElement;
    namespaces: readonly Namespace[];
    templates: ConnectionTemplate[];
    provider?: ModelProviderView | undefined;
    onReload(): void;
    onSaved(provider: ModelProviderView): void;
  },
) {
  const dialog = element("dialog", {
    className: "dialog dialog--framed connection-template-dialog model-provider-dialog",
    "aria-labelledby": "provider-editor-title",
  });
  const name = element("input", {
    required: true,
    "data-trim": "",
    maxLength: 200,
    value: provider?.displayName ?? "",
  });
  const baseUrl = element("input", {
    type: "url",
    required: true,
    maxLength: 2048,
    placeholder: "https://inference.example.com/v1",
    value: provider?.baseUrl ?? "",
  });
  const protocol = element(
    "select",
    {},
    ...Object.entries(formats).map(([id, label]) => option(id, label)),
  );
  protocol.value = provider?.protocol ?? "openai-responses";
  const route = () => ({
    baseUrl: normalizeInferenceBaseUrl(baseUrl.value.trim()),
    protocol: protocol.value as InferenceProtocol,
  });
  const models = element("div");
  const rows: ReturnType<typeof modelRow>[] = [];
  const all = element("input", {
    type: "radio",
    name: "model-scope",
    checked: !provider || provider.discovery === "all",
  });
  const specific = element("input", {
    type: "radio",
    name: "model-scope",
    checked: !all.checked,
  });
  const filter = element("input", {
    type: "checkbox",
    checked: !provider || !!provider.discovery,
  });
  const filterField = element(
    "label",
    {},
    filter,
    " Show only models listed for the selected credential",
  );
  function discovery(): ModelProviderSettings["discovery"] {
    if (all.checked) {
      return "all";
    }
    return filter.checked ? "specific" : undefined;
  }
  const defaultModel = element("select");
  const preferred = element("input", {
    maxLength: 256,
    value: provider?.defaultModelId ?? "",
    placeholder: "No default",
  });
  const specificDefault = field({ label: "Default model", control: defaultModel });
  const discoveredDefault = field({
    label: "Default model ID (optional)",
    control: preferred,
    help: "Preselected only when the credential lists this model.",
  });
  const lookup = element("p", { className: "hint" });
  const addRow = button("Add model", () => addModel().focus(), { size: "sm" });
  const templateChecks = new Map<string, HTMLInputElement>();
  const choices = element("div");
  const templateHint = element("p", { className: "hint", role: "status" });
  const save = element("button", {
    type: "submit",
    form: "provider-editor",
    className: "button button--primary",
  });
  // Unpublishing is a separate action, never an implicit submit after editing a field.
  const unpublish = button(
    "Unpublish provider",
    () => {
      if (provider) {
        const { id: _id, settingsFingerprint: _fingerprint, ...saved } = provider;
        void saveProvider({ ...saved, connectionTemplateIds: [] });
      }
    },
    { tone: "danger" },
  );
  choices.addEventListener("change", syncPublication);
  const create = button("Create connection template", createTemplate, { size: "sm" });
  const preview = element("span");
  const compatibility = element("p", { className: "hint", role: "status" });
  const status = element("p", { className: "hint", role: "status" });

  function syncPublication() {
    setFieldError(choices, "");
    const linked = !!choices.querySelector("input:checked");
    const unpublished = provider?.connectionTemplateIds.length === 0;
    save.hidden = !!provider && !unpublished && !linked;
    unpublish.hidden = !save.hidden;
    save.textContent = unpublished && linked ? "Publish provider" : "Save provider";
    if (save.hidden) {
      templateHint.textContent =
        "Unpublishing removes all template links and blocks new deployments with this provider. It does not save other edits.";
    } else if (unpublished && !linked) {
      templateHint.textContent =
        "Unpublished. Select a template to make this provider available to Agent creators again.";
    } else {
      templateHint.textContent =
        "Agent creators see this provider only where a selected template is available. Create API key templates here or set up OAuth in Credentials.";
    }
  }

  function showDiscovery() {
    lookup.hidden = !discovery();
    const url = baseUrl.value && baseUrl.validity.valid ? route().baseUrl : null;
    lookup.replaceChildren(
      "When an Agent creator chooses a credential, the control plane uses it to list models: ",
      element("code", {}, url ? "GET " + url + "/models" : "GET <base URL>/models"),
      ". This does not grant the Agent access to that request.",
    );
    setText(
      compatibility,
      providerSupportsCodex({ protocol: protocol.value as InferenceProtocol })
        ? "Responses supports Dedicated Codex and Dedicated OpenClaw."
        : "Chat Completions supports Dedicated OpenClaw. Dedicated Codex requires Responses.",
    );
  }

  function showScope() {
    const isAll = all.checked;
    filterField.hidden = specificDefault.hidden = defaultModel.disabled = isAll;
    discoveredDefault.hidden = preferred.disabled = !isAll;
    addRow.textContent = isAll ? "Add model override" : "Add model";
    if (!isAll && !rows.length) {
      addModel();
    }
    showDiscovery();
  }
  filter.addEventListener("change", showDiscovery);
  defaultModel.addEventListener("change", () => {
    preferred.value = defaultModel.value;
  });
  function removeEmptyStarter() {
    if (
      rows.length === 1 &&
      Array.from(rows[0]!.node.querySelectorAll("input")).every((input) => !input.value)
    ) {
      rows.pop()!.node.remove();
    }
  }
  all.addEventListener("change", () => {
    removeEmptyStarter();
    showScope();
  });
  specific.addEventListener("change", () => {
    defaultModel.value = preferred.value.trim();
    showScope();
  });

  function syncModels() {
    const seen = new Set<string>();
    for (const { modelId } of rows) {
      const id = modelId.value.trim();
      modelId.setCustomValidity(id && seen.has(id) ? "Each model ID must be unique." : "");
      if (id) {
        seen.add(id);
      }
    }
    const previous = defaultModel.value;
    defaultModel.replaceChildren(
      option("", "No default"),
      ...Array.from(seen, (id) => option(id, id)),
    );
    if (seen.has(previous)) {
      defaultModel.value = previous;
    }
  }

  function addModel(initial?: ModelProviderModel) {
    const row = modelRow(initial, () => {
      rows.splice(rows.indexOf(row), 1);
      row.node.remove();
      syncModels();
    });
    row.modelId.addEventListener("input", syncModels);
    rows.push(row);
    models.append(row.node);
    return row.modelId;
  }
  for (const model of provider?.models ?? []) {
    addModel(model);
  }
  showScope();
  syncModels();
  defaultModel.value = provider?.defaultModelId ?? "";

  function templateChoice(template: ConnectionTemplate, matching: ConnectionTemplate[]) {
    const { id, current } = template;
    // Keep checks across URL edits, but only submit templates that still match.
    const checkbox =
      templateChecks.get(id) ??
      element("input", {
        type: "checkbox",
        value: id,
        checked: provider?.connectionTemplateIds.includes(id) ?? false,
      });
    templateChecks.set(id, checkbox);
    const row = element(
      "div",
      {},
      element("label", {}, checkbox, " " + providerTemplateLabel(template, matching, namespaces)),
    );
    const { destinations } = current;
    if (
      destinations.length > 1 ||
      destinations.some((d) => d.path.endsWith("/**") || d.methods?.length !== 1)
    ) {
      row.append(
        element(
          "details",
          {},
          element("summary", {}, "This template approves additional requests"),
          ...destinations.map((d) => {
            const methods = d.methods?.join(", ") ?? "Plugin only";
            return element("p", { className: "hint" }, `${methods} ${d.host}:${d.port}${d.path}`);
          }),
        ),
      );
    }
    return row;
  }
  function syncTemplates() {
    const matching: ConnectionTemplate[] = [];
    baseUrl.setCustomValidity("");
    preview.textContent = "Enter the HTTPS base URL without the API operation.";
    if (baseUrl.value) {
      try {
        const current = route();
        const destination = inferenceTemplateDestination(current.baseUrl, current.protocol);
        preview.replaceChildren(
          element(
            "code",
            {},
            destination.methods.join(", ") +
              " " +
              new URL(current.baseUrl).origin +
              destination.path,
          ),
        );
        matching.push(...templates.filter((t) => modelProviderRequestApproved(current, t.current)));
      } catch {
        baseUrl.setCustomValidity(
          "Enter an HTTPS base URL without credentials, a query, or a fragment.",
        );
      }
    }
    choices.replaceChildren(...matching.map((t) => templateChoice(t, matching)));
    if (!matching.length) {
      choices.append(
        element(
          "p",
          { className: "hint" },
          baseUrl.value && baseUrl.validity.valid
            ? "No templates approve this request."
            : "Enter a base URL to see matching templates.",
        ),
      );
    }
    const removed = provider?.connectionTemplateIds.filter(
      (id) => !matching.some((t) => t.id === id),
    );
    if (removed?.length && baseUrl.value && baseUrl.validity.valid) {
      const names = removed.map((id) => {
        const template = templates.find((t) => t.id === id);
        return template ? providerTemplateLabel(template, templates, namespaces) : id;
      });
      choices.append(
        element(
          "p",
          { className: "hint" },
          "These templates no longer match and will be removed: " + names.join(", ") + ".",
        ),
      );
    }
    syncPublication();
    showDiscovery();
  }
  baseUrl.addEventListener("input", syncTemplates);
  protocol.addEventListener("change", syncTemplates);
  syncTemplates();

  function applyVertexPreset(url: string) {
    name.value ||= "Google Vertex AI";
    baseUrl.value = url;
    protocol.value = "openai-completions";
    // Vertex lists publisher models separately, not at the inference endpoint's /models.
    specific.checked = true;
    filter.checked = false;
    removeEmptyStarter();
    if (!rows.length) {
      const id = "google/gemini-3.1-flash-lite";
      addModel({ id, contextWindow: 1048576, maxTokens: 65536 });
      syncModels();
      preferred.value = defaultModel.value = id;
    }
    syncTemplates();
    showScope();
    if (validateFields([name, baseUrl])) {
      name.focus();
    }
  }

  function createTemplate() {
    if (!validateFields([baseUrl])) {
      return;
    }
    const current = route();
    openConnectionTemplateEditor(context, {
      parent: dialog,
      namespaces,
      currentNamespace: null,
      initialAvailability: null,
      lockAuthentication: true,
      example: {
        displayName: name.value.trim(),
        mode: "static",
        destinations: [inferenceTemplateDestination(current.baseUrl, current.protocol)],
      },
      onSaved(saved) {
        templates.push(saved);
        syncTemplates();
        const added = templateChecks.get(saved.id);
        if (added) {
          added.checked = true;
          syncPublication();
          status.textContent = "";
          added.focus();
        } else {
          status.textContent = "Template saved. Its destinations do not include this request.";
          create.focus();
        }
      },
      onUnconfirmed() {
        status.textContent = "Reload the provider list to check whether the template was created.";
        reload.hidden = false;
      },
    });
  }
  const cancel = button("Cancel", () => dialog.close());
  const reload = button("Reload provider list", () => {
    dialog.close();
    onReload();
  });
  reload.hidden = true;
  const fields = element(
    "fieldset",
    { className: "connection-template-fields" },
    provider
      ? element(
          "p",
          { className: "hint" },
          "Agents use changes on their next deployment. Running revisions keep their current settings.",
        )
      : null,
    element(
      "div",
      { className: "provider-fields" },
      field({ label: "Provider name", control: name }),
      field({ label: "API format", control: protocol }),
    ),
    element(
      "p",
      { className: "hint" },
      "Check the server’s request examples. ",
      formatLink("responses", "Responses"),
      " uses ",
      element("code", {}, "input"),
      ". ",
      formatLink("chat/subresources/completions", "Chat Completions"),
      " uses ",
      element("code", {}, "messages"),
      ".",
    ),
    field({
      label: "Inference base URL",
      control: baseUrl,
      help: preview,
    }),
    element(
      "div",
      { className: "provider-template" },
      element(
        "fieldset",
        { className: "connection-template-fields" },
        element("legend", {}, "Connection templates"),
        choices,
      ),
      create,
    ),
    templateHint,
    compatibility,
    element(
      "fieldset",
      { className: "connection-template-fields" },
      element("legend", {}, "Models offered by this provider"),
      element(
        "div",
        { className: "provider-fields" },
        element("label", {}, all, " All discovered models"),
        element("label", {}, specific, " Specific models"),
      ),
      filterField,
      lookup,
      models,
      addRow,
      discoveredDefault,
      specificDefault,
    ),
  );
  const form = element("form", { id: "provider-editor" }, fields, status);
  validateOnSubmit(form);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (save.disabled || save.hidden) {
      return;
    }
    const connectionTemplateIds = Array.from(
      choices.querySelectorAll<HTMLInputElement>("input:checked"),
      (input) => input.value,
    );
    if (!provider && !connectionTemplateIds.length) {
      setFieldError(choices, "Choose at least one matching connection template.");
      (choices.querySelector("input") ?? create).focus();
      return;
    }
    if (!all.checked && !rows.length) {
      status.textContent = "Add at least one model.";
      return;
    }
    const defaultModelId = all.checked ? preferred.value.trim() : defaultModel.value;
    const mode = discovery();
    void saveProvider({
      displayName: name.value.trim(),
      ...(mode ? { discovery: mode } : {}),
      ...route(),
      models: rows.map((row) => row.read()),
      ...(defaultModelId ? { defaultModelId } : {}),
      connectionTemplateIds,
    });
  });

  async function saveProvider(body: ModelProviderSettings) {
    fields.disabled = save.disabled = unpublish.disabled = cancel.disabled = true;
    status.textContent = "Saving provider…";
    try {
      const result = (await context.request(
        provider ? "/model-providers/" + encodeURIComponent(provider.id) : "/model-providers",
        {
          method: provider ? "PUT" : "POST",
          ...INSTALLATION_ADMINISTRATION,
          expectedStatus: provider ? 200 : 201,
          body: provider
            ? { ...body, expectedSettingsFingerprint: provider.settingsFingerprint }
            : body,
        },
      )) as ModelProviderView;
      if (!context.isCurrent() || !dialog.open) {
        return;
      }
      if (!confirmsProvider(result, body, provider?.id)) {
        throw Error("Unconfirmed provider");
      }
      dialog.close();
      onSaved(result);
    } catch (error) {
      const { status: code } = requestFailure(error);
      status.textContent = oauthFailure(error, "the provider change");
      reload.hidden = !(code === 409 || code === 408 || code === undefined || code >= 500);
      status.scrollIntoView({ block: "nearest" });
    } finally {
      fields.disabled = cancel.disabled = false;
      save.disabled = unpublish.disabled = !reload.hidden;
    }
  }
  dialog.addEventListener("cancel", (event) => {
    if (fields.disabled) {
      event.preventDefault();
    }
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.append(
    element(
      "header",
      { className: "dialog-header" },
      element(
        "h2",
        { id: "provider-editor-title" },
        provider ? "Edit model provider" : "Add model provider",
      ),
    ),
    element(
      "div",
      { className: "dialog-body" },
      provider ? null : providerPresets({ "Google Vertex AI": vertexPreset(applyVertexPreset) }),
      form,
    ),
    element("div", { className: "dialog-actions" }, cancel, reload, save, unpublish),
  );
  parent.append(dialog);
  dialog.showModal();
}
