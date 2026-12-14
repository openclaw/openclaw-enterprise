// Shared Installation value validation. File loading, environment access and
// Driver binding remain in their owning composition modules.
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

export type ConfigurationRecord = Readonly<Record<string, unknown>>;

export function object(value: unknown, path: string): ConfigurationRecord {
  const result = asRecord(value);
  if (result === undefined) {
    throw new Error(`${path} must be one object.`);
  }
  return result;
}

export function closed(value: ConfigurationRecord, keys: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new Error(`${path} contains unsupported option ${key}.`);
    }
  }
}

export function nonempty(value: unknown, path: string): string {
  if (!isNonEmptyString(value)) {
    throw new Error(`${path} must be a nonempty string.`);
  }
  return value;
}

/** A dotted Installation setting as the JSON Pointer that startup diagnostics carry. */
function settingPointer(setting: string): string {
  return setting === ""
    ? ""
    : "/" +
        setting
          .split(".")
          .map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1"))
          .join("/");
}

export interface InstallationFieldDetail {
  readonly path: string;
  readonly code:
    | "REQUIRED"
    | "UNKNOWN_FIELD"
    | "INVALID_TYPE"
    | "INVALID_FORMAT"
    | "INVALID_RANGE"
    | "INVALID_VALUE";
  readonly message: string;
}

/**
 * Refused Installation fields. Each detail holds the field's JSON Pointer, a schema error code
 * and a message that names the field, never its value. Startup logs these details and the
 * chart's upgrade check prints them, as for Driver configuration.
 */
export class InstallationFieldError extends Error {
  override readonly name = "InstallationFieldError";
  readonly details: readonly [InstallationFieldDetail, ...InstallationFieldDetail[]];
  constructor(details: readonly [InstallationFieldDetail, ...InstallationFieldDetail[]]) {
    // The same bound as ConfigurationValidationError and the startup log filter.
    const bounded = details.slice(0, 32) as [InstallationFieldDetail, ...InstallationFieldDetail[]];
    super(bounded.map((detail) => detail.message).join(" "));
    this.details = bounded;
  }
}

/** Startup and upgrade checks report conflicts between Helm listeners and the Installation. */
export class ChartListenerMismatchError extends Error {
  override readonly name = "ChartListenerMismatchError";
  readonly code = "CHART_LISTENER_MISMATCH";
  readonly path: string;
  constructor(message: string, setting: string) {
    super(message);
    this.path = settingPointer(setting);
  }
}
