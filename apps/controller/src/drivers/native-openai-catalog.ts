import { modelCatalogChoices } from "@openclaw-enterprise/occ";
import { asRecord, splitModelRef } from "@openclaw-enterprise/utils";

/** A model reference a Dedicated OpenClaw Configuration selects, split at its first slash. */
export interface NativeOpenAiModelSelection {
  /** The model reference as written. */
  readonly reference: string;
  readonly provider: string;
  readonly id: string | undefined;
  /** The `models.providers.openai.models` entries whose trimmed id is the model ID or reference. */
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
  // are refused.
  const sameId = (value: unknown, expected: string) =>
    typeof value === "string" && value.trim() === expected.trim();
  const catalog = asRecord(asRecord(asRecord(configuration.models)?.providers)?.openai)?.models;
  const entries = Array.isArray(catalog) ? catalog.map((value) => asRecord(value)) : [];
  const selected = new Set(references as string[]);
  const choices = modelCatalogChoices(agents);
  for (const row of entries) {
    const id = row?.id;
    // A full primary or fallback reference is already claimed by that selection.
    if (
      typeof id === "string" &&
      !selected.has(id) &&
      choices.get(`openai/${id}`)?.runtime === "openclaw"
    ) {
      selected.add(`openai/${id}`);
    }
  }
  return [...selected].map((reference) => {
    const { provider, id } = splitModelRef(reference);
    return {
      reference,
      provider,
      id,
      matches: entries.flatMap((entry, index) =>
        entry !== undefined &&
        ((id !== undefined && sameId(entry.id, id)) || sameId(entry.id, reference))
          ? [{ entry, index }]
          : [],
      ),
    };
  });
}
