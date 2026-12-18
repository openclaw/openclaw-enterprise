import type { RevisionHarnessDescriptor } from "@openclaw-enterprise/contracts";
import { modelCatalogChoices } from "@openclaw-enterprise/occ";
import { asRecord, splitModelRef } from "@openclaw-enterprise/utils";

/** The provider key selects OpenClaw replay behavior, independently of the HTTP API. */
export function supportsOpenAiCompatibleProvider(
  harness: RevisionHarnessDescriptor,
  provider: string | undefined,
): provider is "openai" | "google" | "codex" {
  return (
    provider === "openai" ||
    (provider === "codex" && harness.id === "codex") ||
    (provider === "google" && harness.id === "openclaw" && harness.mode === "dedicated")
  );
}

/** A model reference a Dedicated OpenClaw Configuration selects, split at its first slash. */
export interface NativeOpenAiModelSelection {
  /** The model reference as written. */
  readonly reference: string;
  readonly provider: string;
  readonly id: string | undefined;
  /** Entries in the selected provider's catalog whose trimmed id is the model ID or reference. */
  readonly matches: readonly {
    readonly entry: Readonly<Record<string, unknown>>;
    readonly index: number;
  }[];
}

/**
 * Primary and fallback models, then session alternatives with catalog rows. Compute
 * checks the destinations of the same entries it renders for the native worker.
 * Undefined when a selection is not a nonblank string.
 */
export function nativeOpenAiModelSelections(
  configuration: Readonly<Record<string, unknown>>,
): readonly NativeOpenAiModelSelection[] | undefined {
  const agents = asRecord(configuration.agents);
  const selections = [
    asRecord(agents?.defaults)?.model,
    ...Object.values(asRecord(agents?.entries) ?? {}).map((entry) => asRecord(entry)?.model),
  ].filter((value) => value !== undefined);
  const references = selections.flatMap((selection) => {
    const value = asRecord(selection);
    return typeof selection === "string"
      ? [selection]
      : [value?.primary, ...(Array.isArray(value?.fallbacks) ? value.fallbacks : [])];
  });
  if (
    references.some((reference) => typeof reference !== "string" || reference.trim().length === 0)
  ) {
    return undefined;
  }
  // OpenClaw trims catalog ids and merges rows whose trimmed ids collide, the earlier row's
  // fields first, so such a row also names the model: it counts as a match, and two matches
  // are refused. Index by trimmed id once so admission stays linear in catalog and fallback size.
  type IndexedCatalogEntry = {
    readonly entry: Readonly<Record<string, unknown>>;
    readonly index: number;
  };
  const primary = references[0];
  if (typeof primary !== "string") {
    return [];
  }
  const { provider: providerId } = splitModelRef(primary);
  const providers = asRecord(asRecord(configuration.models)?.providers);
  const catalog = asRecord(providers?.[providerId])?.models;
  const byTrimmedId = new Map<string, IndexedCatalogEntry[]>();
  if (Array.isArray(catalog)) {
    for (let index = 0; index < catalog.length; index += 1) {
      const entry = asRecord(catalog[index]);
      if (entry === undefined || typeof entry.id !== "string") {
        continue;
      }
      const key = entry.id.trim();
      const item: IndexedCatalogEntry = { entry, index };
      const bucket = byTrimmedId.get(key);
      if (bucket === undefined) {
        byTrimmedId.set(key, [item]);
      } else {
        bucket.push(item);
      }
    }
  }
  const selected = new Set(references as string[]);
  const choices = modelCatalogChoices(agents);
  for (const id of byTrimmedId.keys()) {
    // A full primary or fallback reference is already claimed by that selection.
    const reference = `${providerId}/${id}`;
    if (!selected.has(id) && choices.get(reference)?.runtime === "openclaw") {
      selected.add(reference);
    }
  }
  return [...selected].map((reference) => {
    const { provider, id } = splitModelRef(reference);
    const refKey = reference.trim();
    const idKey = id?.trim();
    const refMatches = byTrimmedId.get(refKey);
    const idMatches = idKey !== undefined && idKey !== refKey ? byTrimmedId.get(idKey) : undefined;
    const matches: readonly IndexedCatalogEntry[] =
      refMatches !== undefined && idMatches !== undefined
        ? [...refMatches, ...idMatches].sort((a, b) => a.index - b.index)
        : refMatches !== undefined
          ? [...refMatches]
          : idMatches !== undefined
            ? [...idMatches]
            : [];
    return {
      reference,
      provider,
      id,
      matches,
    };
  });
}
