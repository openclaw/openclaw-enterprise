import type { OpenClawConfigurationDocument } from "@openclaw-enterprise/contracts";
import { asRecord, splitModelRef } from "@openclaw-enterprise/utils";

import { GatewayProjectionError } from "./configuration-failure.ts";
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
    throw new GatewayProjectionError("Dedicated Codex model selection is missing.");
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
      throw new GatewayProjectionError(
        "Dedicated Codex model reference must include its provider.",
      );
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
  // Index each catalog model ID once on first occurrence so API admission does not
  // scan the full catalog per reference when modelPolicy.allow and models.providers are large.
  const catalogIndex = new Map<string, { index: number; row: Record<string, unknown> }>();
  if (Array.isArray(source.models)) {
    for (let index = 0; index < source.models.length; index += 1) {
      const entry = asRecord(source.models[index]);
      if (typeof entry?.id === "string" && !catalogIndex.has(entry.id)) {
        catalogIndex.set(entry.id, { index, row: entry });
      }
    }
  }
  // Match each declared ref, not a prefix heuristic: a native ID may itself
  // start with "codex/", while a catalog may also contain full OCE refs.
  // When both the qualified and bare IDs exist, keep whichever appears earlier.
  const projected = new Map<string, Record<string, unknown>>();
  for (const [reference, id] of references) {
    const qualifiedMatch = catalogIndex.get(reference);
    const bareMatch = catalogIndex.get(id);
    const matched =
      qualifiedMatch !== undefined && bareMatch !== undefined
        ? qualifiedMatch.index <= bareMatch.index
          ? qualifiedMatch
          : bareMatch
        : (qualifiedMatch ?? bareMatch);
    const row = matched?.row;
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
