import type { ModelProvider } from "@openclaw-enterprise/contracts";
import { requestFailure } from "../api-client.mjs";
import { element } from "../dom.mjs";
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
    status.hidden = false;
    status.textContent = "Loading saved providers…";
    try {
      const list = await usableProviders(context);
      if (!context.isCurrent() || !picker.isConnected) {
        return;
      }
      const current = picker.value;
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
    } catch (error) {
      if (!context.isCurrent() || !picker.isConnected) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      status.textContent = "Saved providers are unavailable. Refresh the page to try again.";
      if (group.firstElementChild) {
        group.firstElementChild.textContent = "Saved provider unavailable";
      }
    }
  }

  function offered(harness: string) {
    const models = selected()?.models ?? [];
    return harness === "openclaw" ? models.filter(hasOpenClawMetadata) : models;
  }

  return { status, load, named, selected, offered };
}
