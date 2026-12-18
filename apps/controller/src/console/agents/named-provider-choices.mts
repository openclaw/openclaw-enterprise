import type { ModelProviderView } from "@openclaw-enterprise/contracts";
import { requestFailure } from "../api-client.mjs";
import { button, element, field, setFieldError, setUnavailable, validateFields } from "../dom.mjs";
import { providerSupportsCodex } from "../model-provider-options.mjs";
import type { CreateAgentContext } from "./create.mjs";
import { namespacePath } from "./list.mjs";

export async function usableProviders(
  context: Pick<CreateAgentContext, "request" | "namespaceId">,
) {
  return (await context.request(
    namespacePath(context.namespaceId) + "/model-providers",
  )) as ModelProviderView[];
}

// Keep the saved provider identity separate from the Harness's codex/ or openai/ model reference.
export function namedProviderChoices(
  context: CreateAgentContext,
  picker: HTMLSelectElement,
  restoredId: string | undefined,
  needsMethod: () => boolean,
  refresh: () => void,
) {
  const providers = new Map<string, ModelProviderView>();
  let generation = 0;
  const status = element("p", { className: "hint", role: "status", hidden: true });
  const named = () => picker.value.startsWith("mpr_");
  const selected = () => providers.get(picker.value);
  const group = element("optgroup", { label: "Saved providers" });
  // A restored draft must never fall back to OpenAI while the catalog is loading.
  if (restoredId?.startsWith("mpr_")) {
    group.append(element("option", { value: restoredId, disabled: true }, "Saved provider"));
    picker.append(group);
  }
  async function load(dedicatedOpenClaw: boolean) {
    const request = ++generation;
    const isCurrent = () => request === generation && context.isCurrent() && picker.isConnected;
    status.hidden = false;
    status.textContent = "Loading saved providers…";
    try {
      const list = await usableProviders(context);
      if (!isCurrent()) {
        return;
      }
      const current = picker.value;
      providers.clear();
      group.replaceChildren();
      for (const provider of list) {
        providers.set(provider.id, provider);
        const supported = providerSupportsCodex(provider) || dedicatedOpenClaw;
        group.append(
          element(
            "option",
            { value: provider.id, disabled: !supported },
            supported ? provider.displayName : provider.displayName + " · No compatible Harness",
          ),
        );
      }
      if (current.startsWith("mpr_") && !providers.has(current)) {
        group.append(
          element("option", { value: current, disabled: true }, "Saved provider unavailable"),
        );
      }
      if (group.childElementCount) {
        picker.append(group);
        picker.value = current;
      }
      status.hidden = true;
      return true;
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      status.textContent = "Saved providers are unavailable. Refresh the page to try again.";
      if (named() && !selected()) {
        const current = picker.selectedOptions[0];
        if (current) {
          current.textContent = "Saved provider unavailable";
        }
      }
    }
  }

  function select(id: string) {
    if (Array.from(picker.options).some((option) => option.value === id && !option.disabled)) {
      picker.value = id;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return picker.value === id;
  }

  const message = element("p", { className: "hint", role: "status" });
  const retry = button("Retry model discovery", refresh, { size: "sm" });
  const notice = element("div", { hidden: true }, message, retry);
  let request: AbortController | undefined;
  let catalog: ModelProviderView["models"] = [];
  let manual = false;

  function clear() {
    request?.abort();
    catalog = [];
    manual = false;
    notice.hidden = !selected()?.discovery;
    message.textContent = needsMethod()
      ? "Choose an authentication method to see available credentials."
      : "Choose a credential to see available models.";
    retry.hidden = true;
  }

  async function discover(sourceId: string | undefined, ready: () => void) {
    clear();
    const provider = selected();
    if (!provider?.discovery || !sourceId) {
      return;
    }
    request = new AbortController();
    const { signal } = request;
    const current = () => !signal.aborted && context.isCurrent() && picker.isConnected;
    message.textContent = "Loading models for this credential…";
    try {
      const models = await context.request(namespacePath(context.namespaceId) + "/agents/models", {
        method: "POST",
        readOnly: true,
        signal,
        body: { modelProviderId: provider.id, sourceId },
      });
      if (!current()) {
        return;
      }
      catalog = models as ModelProviderView["models"];
      notice.hidden = catalog.length > 0;
      retry.hidden = notice.hidden;
      message.textContent = notice.hidden
        ? ""
        : "This credential lists no matching models. Try another credential.";
    } catch (error) {
      if (!current()) {
        return;
      }
      const { code, status } = requestFailure(error);
      if (status === 401) {
        context.onExpired();
        return;
      }
      retry.hidden = false;
      if (code === "MODEL_DISCOVERY_UNAVAILABLE") {
        manual = provider.discovery === "all";
        catalog = manual ? [] : provider.models;
        message.textContent = manual
          ? "Model discovery is unavailable. Enter a model ID or retry."
          : "Model discovery is unavailable. Showing the configured models without checking access.";
      } else if (code === "MODEL_DISCOVERY_CREDENTIALS_REJECTED" || status === 403) {
        message.textContent =
          "This credential cannot be used to list models. Check permissions or choose another credential.";
      } else {
        message.textContent = "Could not load models. Retry or choose another credential.";
      }
    }
    ready();
  }

  function offered() {
    const provider = selected();
    return provider?.discovery ? catalog : (provider?.models ?? []);
  }

  return {
    status,
    load,
    named,
    selected,
    select,
    offered,
    clear,
    retryAfterEdit() {
      // Do not show a new checklist while the draft still contains the old key's choices.
      clear();
      message.textContent = "Fix Configuration JSON, then retry model discovery.";
      retry.hidden = false;
    },
    showSaved(ids: Set<string>) {
      clear();
      notice.hidden = true;
      catalog = Array.from(ids, (id) => ({ id }));
    },
    discover,
    notice,
    retry,
    get manual() {
      return manual;
    },
    get blocked() {
      return !!selected()?.discovery && !manual && !catalog.length;
    },
  };
}

/** One accessible list. Arrow keys on a radio move only between checked models. */
export function providerModelTable(
  change: (id: string, include: boolean, makeDefault: boolean) => void,
) {
  const label = element(
    "legend",
    { id: "provider-models-label" },
    "Models offered by this provider",
  );
  const hint = element("p", { className: "hint", id: "provider-models-hint" });
  const rows = element("tbody");
  const fields = element(
    "fieldset",
    { className: "provider-model-table", hidden: true },
    label,
    hint,
    element(
      "table",
      { "aria-labelledby": label.id, "aria-describedby": hint.id },
      element(
        "thead",
        {},
        element(
          "tr",
          {},
          element("th", { scope: "col" }, "Model"),
          element("th", { scope: "col" }, "Default"),
        ),
      ),
      rows,
    ),
  );
  const controls = new Map<string, { include: HTMLInputElement; radio: HTMLInputElement }>();
  function row({ id, name }: { id: string; name?: string | undefined }) {
    const include = element("input", { type: "checkbox", "aria-label": `Use ${id}` });
    const radio = element("input", {
      type: "radio",
      name: "provider-default-model",
      value: id,
      "aria-label": `Default ${id}`,
    });
    include.addEventListener("change", () => change(id, include.checked, false));
    radio.addEventListener("change", () => change(id, true, true));
    controls.set(id, { include, radio });
    const title =
      name && name !== id
        ? element("span", {}, name, element("span", { className: "hint" }, id))
        : id;
    return element(
      "tr",
      {},
      element("th", { scope: "row" }, element("label", {}, include, title)),
      element("td", {}, element("label", {}, radio)),
    );
  }
  const modelId = element("input", { maxLength: 256, pattern: "\\S+" });
  function addModel() {
    const id = modelId.value.trim();
    if (id && validateFields([modelId])) {
      change(id, true, false);
      modelId.value = "";
    }
  }
  modelId.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addModel();
    }
  });
  const entry = element(
    "div",
    { hidden: true },
    field({ label: "Add model ID", control: modelId }),
    button("Add model", addModel, { size: "sm" }),
  );
  fields.append(entry);
  let catalog: ModelProviderView["models"] = [];
  function render(
    models: ModelProviderView["models"],
    primary: string,
    selected: Set<string>,
    manual = false,
  ) {
    entry.hidden = modelId.disabled = !manual;
    if (!manual) {
      modelId.value = "";
    }
    // Reuse the controls on every selection to preserve focus and keyboard navigation.
    if (
      models.length !== catalog.length ||
      models.some(
        ({ id, name }, index) => id !== catalog[index]?.id || name !== catalog[index]?.name,
      )
    ) {
      catalog = models;
      controls.clear();
      rows.replaceChildren(...models.map(row));
    }
    hint.textContent =
      "Check the models to offer in chat. The first one you select becomes the default for new sessions.";
    if (selected.size > 1) {
      hint.textContent =
        "New sessions start with the default. Choose another default before removing it.";
    }
    for (const [id, { include, radio }] of controls) {
      include.checked = selected.has(id);
      radio.checked = id === primary;
      radio.disabled = !include.checked;
      setUnavailable(include, radio.checked && selected.size > 1, hint);
    }
    const first = controls.values().next().value;
    if (first) {
      if (controls.has(primary)) {
        first.include.setCustomValidity("");
        setFieldError(first.include, "");
      } else {
        first.include.setCustomValidity("Choose at least one model from this provider.");
      }
    }
  }
  return { fields, render };
}
