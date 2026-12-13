import type { OpenClawConfigurationDocument } from "@openclaw-enterprise/contracts";
import { asRecord, splitModelRef } from "@openclaw-enterprise/utils";

import { ConfigurationFailure } from "./configuration-failure.ts";
import { rewriteModelSelections } from "./kubernetes/configuration-rules.ts";
import type { CodexModelEndpoint } from "./plugin-runtime.ts";

/** Compile the admitted selection into stock OpenClaw's explicit native-provider syntax. */
export function codexGatewayModelConfiguration(
  configuration: OpenClawConfigurationDocument,
  endpoint: CodexModelEndpoint,
): OpenClawConfigurationDocument {
  const document = structuredClone(configuration);
  const agents = asRecord(document.agents);
  const defaults = asRecord(agents?.defaults);
  const entries = Object.values(asRecord(agents?.entries) ?? {}).map(asRecord);
  const primary =
    typeof defaults?.model === "string" ? defaults.model : asRecord(defaults?.model)?.primary;
  const entryPrimary = entries
    .map((entry) =>
      typeof entry?.model === "string" ? entry.model : asRecord(entry?.model)?.primary,
    )
    .find((value) => typeof value === "string");
  const selected = typeof primary === "string" ? primary : entryPrimary;
  if (typeof selected !== "string") {
    throw new ConfigurationFailure("Dedicated Codex model selection is missing.");
  }
  const sourceProvider = splitModelRef(selected).provider;
  const references = new Map<string, string>();
  const selections = new Set<string>();
  const qualify = (reference: string): string => {
    const { provider, id } = splitModelRef(reference);
    if (provider !== sourceProvider) {
      return reference;
    }
    if (id === undefined) {
      throw new ConfigurationFailure("Dedicated Codex model reference must include its provider.");
    }
    references.set(reference, id);
    return `codex/${endpoint.modelProvider}/${id}`;
  };
  // Every setting the Harness model rule checks (requireSelectedModelProvider): the primary,
  // subagent, image, PDF, heartbeat, compaction and other model selections, hook and channel
  // models, and policy selectors (`models` keys and `modelPolicy.allow` entries). Rewriting all
  // of them before the source provider block is dropped leaves no selection on it. Media and
  // voice models are not chat models: admission refuses them on Dedicated Codex, and the
  // projection leaves them as written, never adding them to the chat catalog.
  rewriteModelSelections(document, (reference, policy) => {
    if (policy) {
      return qualify(reference);
    }
    // Bare selections remain native aliases, even when named like the source provider.
    if (!reference.includes("/")) {
      return reference;
    }
    selections.add(reference);
    return qualify(reference);
  });
  const models = asRecord(document.models) ?? {};
  const providers = asRecord(models.providers) ?? {};
  const source = asRecord(providers[sourceProvider]) ?? {};
  const catalog = Array.isArray(source.models) ? source.models.map(asRecord) : [];
  // Match each declared ref, not a prefix heuristic: a native ID may itself
  // start with "codex/", while a catalog may also contain full OCE refs.
  const projected = new Map<string, Record<string, unknown>>();
  for (const [reference, id] of references) {
    const row = catalog.find((entry) => entry?.id === reference || entry?.id === id);
    // Policy selectors can name wildcards or discovery hints, not catalog rows.
    if (row === undefined && !selections.has(reference)) {
      continue;
    }
    projected.set(id, {
      ...(row ?? { name: id }),
      id: `${endpoint.modelProvider}/${id}`,
    });
  }
  if (sourceProvider !== "codex") {
    delete providers[sourceProvider];
  }
  // The pinned OpenClaw's startup migrations move an unmarked codex provider catalog to
  // models.providers.openai while keeping its codex/<model> refs, so those selections stop
  // resolving (openclaw/openclaw#216474). The projection is exactly the explicitly
  // configured native Codex catalog that opt-in keeps in place.
  providers.codex = { ...source, nativeCodexRouting: true, models: [...projected.values()] };
  models.providers = providers;
  return { ...document, models: models as OpenClawConfigurationDocument };
}
