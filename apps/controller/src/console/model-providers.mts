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
  installationWide,
  availabilitySelect,
  availabilityNamespace,
  connectionTemplates,
  openConnectionTemplateEditor,
} from "./connection-templates.mjs";
import { button, element, field, setText, validateFields, validateOnSubmit } from "./dom.mjs";
import {
  inferenceKeyDestination,
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
} from "./model-provider-contract.mjs";
import { hasOpenClawMetadata, providerSupportsCodex } from "./model-provider-options.mjs";
import { oauthCatalog } from "./oauth-catalog.mjs";
import {
  availabilityLabel,
  availableInNamespace,
  oauthFailure,
} from "./oauth-client-registration.mjs";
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
  return (
    saved.id &&
    (!id || saved.id === id) &&
    saved.settingsFingerprint &&
    saved.displayName === expected.displayName &&
    saved.baseUrl === expected.baseUrl &&
    saved.protocol === expected.protocol &&
    saved.connectionTemplateId === expected.connectionTemplateId &&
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

function providerCatalog(add: HTMLButtonElement | null) {
  return oauthCatalog(add ? "Saved providers" : "Available providers", add, "Provider", [
    ...(add ? ["Availability"] : []),
    "Models",
    "API format",
    "Endpoint",
  ]);
}

function providerRow(
  provider: ModelProviderSettings,
  actions: HTMLButtonElement[] = [],
  namespaces?: readonly Namespace[],
) {
  const models = provider.models.map((model) => {
    const name = model.name && model.name !== model.id ? model.name + " · " + model.id : model.id;
    return element("div", {}, name + (model.id === provider.defaultModelId ? " (default)" : ""));
  });
  return {
    name: provider.displayName,
    details: [
      ...(namespaces ? [availabilityLabel(provider, namespaces)] : []),
      element("div", {}, ...models),
      formats[provider.protocol],
      provider.baseUrl,
    ],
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
      templates = available.filter((t) => t.current.mode === "static");
      showRows(
        providers.map((provider) =>
          providerRow(
            provider,
            [
              button("Edit", () => edit(provider), {
                size: "sm",
                "aria-label": "Edit " + provider.displayName,
              }),
            ],
            namespaces,
          ),
        ),
      );
      notice.textContent =
        saved ||
        (providers.length
          ? ""
          : "Share a provider with one Namespace or the whole Installation. Each team supplies its own credential.");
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
    const scope = availabilitySelect(namespaces, null, provider);
    if (!provider) {
      scope.value = installationWide;
    }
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
    const defaultModel = element("select");
    const template = element("select", { required: true });
    const preview = element("span");
    const approvals = element("div");
    const compatibility = element("p", { className: "hint", role: "status" });
    const status = element("p", { className: "hint", role: "status" });
    let templateId = provider?.connectionTemplateId ?? "";

    function showCompatibility() {
      if (!baseUrl.value || !baseUrl.validity.valid) {
        setText(compatibility, "");
        return;
      }
      const codex = providerSupportsCodex(route());
      const allModelsReady =
        rows.length > 0 && rows.every((row) => hasOpenClawMetadata(row.read()));
      if (allModelsReady) {
        setText(
          compatibility,
          codex
            ? "This format and model catalog support Dedicated Codex and Dedicated OpenClaw."
            : "This format supports Dedicated OpenClaw. Dedicated Codex requires Responses.",
        );
        return;
      }
      const limits =
        "Dedicated OpenClaw needs token limits and all four costs for each model it uses.";
      setText(compatibility, codex ? limits : `Dedicated Codex requires Responses. ${limits}`);
    }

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
        showCompatibility();
      });
      row.modelId.addEventListener("input", syncModels);
      rows.push(row);
      models.append(row.node);
      return row.modelId;
    }
    for (const model of provider?.models ?? []) {
      addModel(model);
    }
    if (!rows.length) {
      addModel();
    }
    models.addEventListener("input", showCompatibility);
    syncModels();
    defaultModel.value = provider?.defaultModelId ?? "";

    function showApprovals() {
      approvals.replaceChildren();
      const selected = templates.find((t) => t.id === template.value)?.current;
      if (
        selected?.mode === "static" &&
        (selected.destinations.length > 1 || selected.destinations[0]?.path.endsWith("/**"))
      ) {
        approvals.append(
          element(
            "details",
            {},
            element("summary", {}, "This template approves additional requests"),
            ...selected.destinations.map((d) =>
              element("p", { className: "hint" }, d.method + " " + d.host + ":" + d.port + d.path),
            ),
          ),
        );
      }
    }
    function syncTemplates() {
      const matching: ConnectionTemplate[] = [];
      baseUrl.setCustomValidity("");
      preview.textContent = "Enter the HTTPS base URL without the API operation.";
      if (baseUrl.value) {
        try {
          const current = route();
          const destination = inferenceKeyDestination(current.baseUrl, current.protocol);
          preview.replaceChildren(
            element(
              "code",
              {},
              destination.method + " " + new URL(current.baseUrl).origin + destination.path,
            ),
          );
          const namespaceId = availabilityNamespace(scope) ?? null;
          matching.push(
            ...templates.filter(
              (t) =>
                availableInNamespace(t, namespaceId) &&
                modelProviderRequestApproved(current, t.current),
            ),
          );
        } catch {
          baseUrl.setCustomValidity(
            "Enter an HTTPS base URL without credentials, a query, or a fragment.",
          );
        }
      }
      template.replaceChildren(
        option("", matching.length ? "Choose a static template" : "No matching static template"),
        ...matching.map((t) =>
          option(t.id, t.namespaceId ? t.displayName + " · This Namespace" : t.displayName),
        ),
      );
      if (matching.some((t) => t.id === templateId)) {
        template.value = templateId;
      }
      showApprovals();
      showCompatibility();
    }
    baseUrl.addEventListener("input", syncTemplates);
    protocol.addEventListener("change", syncTemplates);
    scope.addEventListener("change", syncTemplates);
    template.addEventListener("change", () => {
      templateId = template.value;
      showApprovals();
    });
    syncTemplates();

    function createTemplate() {
      if (!validateFields([baseUrl])) {
        return;
      }
      const current = route();
      openConnectionTemplateEditor(context, {
        parent: dialog,
        namespaces,
        currentNamespace: null,
        initialAvailability: availabilityNamespace(scope) ?? null,
        lockAvailability: true,
        lockAuthentication: true,
        example: {
          displayName: name.value.trim(),
          mode: "static",
          destinations: [inferenceKeyDestination(current.baseUrl, current.protocol)],
        },
        onSaved(saved) {
          templates.push(saved);
          templateId = saved.id;
          syncTemplates();
          status.textContent = template.value
            ? ""
            : "Template saved. Its destinations do not include this request.";
          template.focus();
        },
        onUnconfirmed() {
          status.textContent =
            "Reload the provider list to check whether the template was created.";
          reload.hidden = false;
        },
      });
    }
    const cancel = button("Cancel", () => dialog.close());
    const reload = button("Reload provider list", () => {
      dialog.close();
      void load();
    });
    reload.hidden = true;
    const save = element(
      "button",
      { type: "submit", form: "provider-editor", className: "button button--primary" },
      "Save provider",
    );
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
        field({ label: "Provider availability", control: scope }),
      ),
      field({ label: "API format", control: protocol }),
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
        field({ label: "Connection template", control: template }),
        button("Create connection template", createTemplate, { size: "sm" }),
      ),
      element(
        "p",
        { className: "hint" },
        "New templates use the provider’s availability. You can also reuse a matching Installation-wide template.",
      ),
      approvals,
      element("h3", {}, "Models offered by this provider"),
      compatibility,
      models,
      button(
        "Add model",
        () => {
          addModel().focus();
          showCompatibility();
        },
        { size: "sm" },
      ),
      field({ label: "Default model", control: defaultModel }),
    );
    const form = element(
      "form",
      { id: "provider-editor", className: "dialog-body" },
      fields,
      status,
    );
    validateOnSubmit(form);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (save.disabled) {
        return;
      }
      if (!rows.length) {
        status.textContent = "Add at least one model.";
        return;
      }
      const namespaceId = availabilityNamespace(scope);
      const body = {
        ...(!provider && namespaceId && { namespaceId }),
        displayName: name.value.trim(),
        ...route(),
        models: rows.map((row) => row.read()),
        ...(defaultModel.value ? { defaultModelId: defaultModel.value } : {}),
        connectionTemplateId: template.value,
      };
      fields.disabled = save.disabled = cancel.disabled = true;
      status.textContent = "Saving provider…";
      try {
        const result = (await context.request(
          provider ? "/model-providers/" + encodeURIComponent(provider.id) : "/model-providers",
          {
            method: provider ? "PUT" : "POST",
            expectedStatus: provider ? 200 : 201,
            body: provider
              ? { ...body, expectedSettingsFingerprint: provider.settingsFingerprint }
              : body,
          },
        )) as ModelProviderView;
        if (!context.isCurrent() || !dialog.open) {
          return;
        }
        if (!confirmsProvider(result, body, provider?.id) || result.namespaceId !== namespaceId) {
          throw Error("Unconfirmed provider");
        }
        dialog.close();
        await load("Saved " + body.displayName + ".");
      } catch (error) {
        const { status: code } = requestFailure(error);
        status.textContent = oauthFailure(error, "the provider change");
        reload.hidden = !(code === 409 || code === 408 || code === undefined || code >= 500);
        status.scrollIntoView({ block: "nearest" });
      } finally {
        fields.disabled = cancel.disabled = false;
        save.disabled = !reload.hidden;
      }
    });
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
      form,
      element("div", { className: "dialog-actions" }, cancel, reload, save),
    );
    section.append(dialog);
    dialog.showModal();
  }
  void load();
  return section;
}
