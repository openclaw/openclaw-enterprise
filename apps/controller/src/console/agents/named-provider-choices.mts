import type { ModelProvider } from "@openclaw-enterprise/contracts";
import { requestFailure } from "../api-client.mjs";
import { element, setFieldError, setUnavailable } from "../dom.mjs";
import {
  hasOpenClawMetadata,
  providerSupportsCodex,
  providerSupportsOpenClaw,
} from "../model-provider-options.mjs";
import type { CreateAgentContext } from "./create.mjs";
import { namespacePath } from "./list.mjs";

export async function usableProviders(
  context: Pick<CreateAgentContext, "request" | "namespaceId">,
) {
  return (await context.request(
    namespacePath(context.namespaceId) + "/model-providers",
  )) as ModelProvider[];
}

// Keep the saved provider identity separate from the Harness's codex/ or openai/ model reference.
export function namedProviderChoices(
  context: CreateAgentContext,
  picker: HTMLSelectElement,
  restoredId: string | undefined,
) {
  const providers = new Map<string, ModelProvider>();
  let generation = 0;
  const status = element("p", { className: "hint", role: "status", hidden: true });
  const named = () => picker.value.startsWith("mpr_");
  const selected = () => providers.get(picker.value);
  const group = element("optgroup", { label: "Saved providers" });
  // A restored draft must never fall back to OpenAI while the catalog is loading.
  if (restoredId?.startsWith("mpr_")) {
    group.append(element("option", { value: restoredId }, "Loading saved provider…"));
    picker.append(group);
  }
  async function load(dedicatedOpenClaw: boolean, onRestore: () => void) {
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
        const supported =
          providerSupportsCodex(provider) ||
          (dedicatedOpenClaw && providerSupportsOpenClaw(provider));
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
      if (named()) {
        onRestore();
      }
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

  function offered(harness: string) {
    const models = selected()?.models ?? [];
    return harness === "openclaw" ? models.filter(hasOpenClawMetadata) : models;
  }

  return { status, load, named, selected, select, offered };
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
  let catalog: ModelProvider["models"] = [];
  function render(models: ModelProvider["models"], primary: string, selected: Set<string>) {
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
