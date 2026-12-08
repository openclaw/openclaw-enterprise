import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isName,
  NAME_RULE,
  validateInstallationPresetTemplate,
  type PresetDraftDefinition,
} from "@openclaw-enterprise/contracts";
import type { BundledPresetVersion } from "@openclaw-enterprise/occ";
import {
  closed,
  type ConfigurationRecord,
  nonempty,
  object,
  withoutByteOrderMark,
} from "./startup-file.ts";

/** A bundled default skipped because a `presets.files` entry uses its name. */
export interface ShadowedDefaultPreset {
  readonly presetName: string;
  /** Resolved path of the operator's file. */
  readonly presetFile: string;
}

function presetDefinition(value: unknown, path: string): PresetDraftDefinition {
  const preset = object(value, path);
  closed(preset, ["name", "template"], path);
  const name = nonempty(preset.name, `${path}.name`);
  if (!isName(name)) {
    throw new Error(`${path}.name must follow the Name rule: ${NAME_RULE}.`);
  }
  return Object.freeze({
    name,
    template: validateInstallationPresetTemplate(preset.template),
  });
}

/**
 * A `presets.files` list or entry that cannot become a default Preset: not a list of
 * paths, or a file that is missing, unreadable, malformed, invalid, or a duplicate name. API and worker startup report it as
 * `PRESET_FILE_INVALID` without the path or message, which stay in the thrown error.
 */
export class PresetFileError extends Error {
  override readonly name = "PresetFileError";
}

async function loadPresetDefinition(
  path: string | URL,
  archived = false,
): Promise<PresetDraftDefinition> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    throw new Error(`Preset file ${path} is unavailable.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutByteOrderMark(contents));
  } catch {
    throw new Error(`Preset file ${path} must contain valid JSON.`);
  }
  // Compare immutable archives against the same prompt-free shape as upgraded
  // Namespace copies. Live files and API writes always use current admission.
  if (archived) {
    const template = object(object(parsed, "Preset").template, "template");
    const variables =
      template.variables === undefined ? undefined : object(template.variables, "variables");
    if (variables && Object.hasOwn(variables, "modelSecret")) {
      const agent = object(template.agent, "agent");
      const auth = object(agent.harnessAuth, "harnessAuth");
      if (
        auth.secret === "{{ vars.modelSecret }}" &&
        object(variables.modelSecret, "modelSecret").type === "password"
      ) {
        Reflect.deleteProperty(auth, "secret");
        Reflect.deleteProperty(variables, "modelSecret");
      }
    }
  }
  return presetDefinition(parsed, `Preset file ${path}`);
}

const bundledPresetDirectory = new URL("../../../../deploy/presets/", import.meta.url);

/**
 * Load every shipped version of the bundled defaults. `archive/versions.json` lists each
 * bundled file's versions oldest first; the last is the file itself and the others are
 * archived as `archive/<file stem>/<version>.json`. A conformance test keeps it complete.
 */
async function loadBundledPresetVersions(): Promise<readonly BundledPresetVersion[]> {
  const indexPath = new URL("archive/versions.json", bundledPresetDirectory);
  let index: unknown;
  try {
    index = JSON.parse(await readFile(indexPath, "utf8"));
  } catch (cause) {
    throw new Error(
      `Bundled Preset version index ${fileURLToPath(indexPath)} is unavailable or invalid.`,
      { cause },
    );
  }
  const versions: BundledPresetVersion[] = [];
  for (const [file, history] of Object.entries(object(index, "Bundled Preset versions"))) {
    if (
      !/^[a-z0-9-]+\.json$/.test(file) ||
      !Array.isArray(history) ||
      history.length === 0 ||
      history.some((version) => typeof version !== "string" || !/^[0-9a-f]{16}$/.test(version))
    ) {
      throw new Error(`Bundled Preset versions for ${file} are invalid.`);
    }
    const stem = file.slice(0, -".json".length);
    for (const [position, version] of (history as string[]).entries()) {
      const current = position === history.length - 1;
      const preset = await loadPresetDefinition(
        new URL(current ? file : `archive/${stem}/${version}.json`, bundledPresetDirectory),
        !current,
      );
      versions.push(Object.freeze({ ...preset, file, version, current }));
    }
  }
  return Object.freeze(versions);
}

export async function loadInstallationPresets(
  configuration: ConfigurationRecord,
  configurationPath: string | undefined,
): Promise<{
  readonly includeDefaults: boolean;
  readonly bundledPresetVersions: readonly BundledPresetVersion[];
  readonly defaultPresets: PresetDraftDefinition[];
  readonly shadowedDefaultPresets: ShadowedDefaultPreset[];
}> {
  const presets = object(
    configuration.presets === undefined ? {} : configuration.presets,
    "presets",
  );
  closed(presets, ["includeDefaults", "files"], "presets");
  if (presets.includeDefaults !== undefined && typeof presets.includeDefaults !== "boolean") {
    throw new Error("presets.includeDefaults must be a boolean.");
  }
  if (
    presets.files !== undefined &&
    (!Array.isArray(presets.files) || presets.files.some((entry) => typeof entry !== "string"))
  ) {
    throw new PresetFileError("presets.files must be an array of Preset JSON file paths.");
  }
  const includeDefaults = presets.includeDefaults === true;
  const bundledPresetVersions = await loadBundledPresetVersions();
  // File order becomes default order; retain the first file for duplicate diagnostics.
  const filePresets = new Map<
    string,
    { readonly path: string; readonly preset: PresetDraftDefinition }
  >();
  for (const entry of (presets.files ?? []) as readonly string[]) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      throw new PresetFileError("presets.files entries must be nonempty file paths.");
    }
    if (!isAbsolute(trimmed) && configurationPath === undefined) {
      throw new PresetFileError(
        "Relative presets.files entries require an Installation startup YAML path.",
      );
    }
    const path = isAbsolute(trimmed) ? trimmed : resolve(dirname(configurationPath!), trimmed);
    let preset: PresetDraftDefinition;
    try {
      preset = await loadPresetDefinition(path);
    } catch (error) {
      throw new PresetFileError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    const earlier = filePresets.get(preset.name);
    if (earlier !== undefined) {
      throw new PresetFileError(
        `Default Preset ${preset.name} is configured more than once: ${earlier.path} and ${path}.`,
      );
    }
    filePresets.set(preset.name, { path, preset });
  }
  // An operator file named like a bundled default replaces that default: a later release can
  // bundle a name an operator already uses (default-codex), and startup must not stop for it.
  const defaultPresets: PresetDraftDefinition[] = [];
  const shadowedDefaultPresets: ShadowedDefaultPreset[] = [];
  if (includeDefaults) {
    for (const version of bundledPresetVersions) {
      if (!version.current) {
        continue;
      }
      const shadow = filePresets.get(version.name);
      if (shadow !== undefined) {
        shadowedDefaultPresets.push(
          Object.freeze({ presetName: version.name, presetFile: shadow.path }),
        );
        continue;
      }
      defaultPresets.push(Object.freeze({ name: version.name, template: version.template }));
    }
  }
  defaultPresets.push(...Array.from(filePresets.values(), ({ preset }) => preset));
  return { includeDefaults, bundledPresetVersions, defaultPresets, shadowedDefaultPresets };
}
