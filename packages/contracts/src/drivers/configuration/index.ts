import type { Driver } from "../index.ts";
import type {
  Configuration,
  ConfigurationReference,
  OpenClawConfigurationDocument,
} from "../../index.ts";

/**
 * Options for Configuration rules that also run on Preset defaults. `unresolved` locates text its
 * writer fills in later (an unfilled Preset variable): for the string at `path` in the values (an
 * object key: `key` true, `path` ending in the key), the literal text around each unfilled
 * variable, or undefined. A rule checks that text with a stand-in for each variable, and the
 * Configuration the filled Preset creates is checked like any other. Text is located by path, so
 * literal text that reads the same elsewhere (an escaped token) is checked as written.
 */
export interface ConfigurationValidationOptions {
  readonly unresolved?: (
    path: readonly (string | number)[],
    key?: boolean,
  ) => readonly string[] | undefined;
  /**
   * The declared type of an unfilled variable that is the whole value at `path`, or undefined:
   * a number or boolean fills a field that takes text with no string.
   */
  readonly unresolvedType?: (
    path: readonly (string | number)[],
  ) => "string" | "number" | "boolean" | "password" | undefined;
}

/** One provisioning job and its original Configuration create. Neither ID changes on inspection. */
export interface GatewayConfigurationOperation {
  readonly workId: string;
  readonly operationId: string;
  readonly configuration: Configuration;
}

interface StoredConfiguration {
  readonly outcome: "stored";
  /** Opaque nonsecret visible ASCII, 1 to 1024 characters. */
  readonly receipt: string;
}

interface ReservedConfiguration {
  readonly outcome: "reserved";
  /** Cleanup only. The original reservation succeeded and no document write was issued. */
  readonly receipt: string;
}

interface UnknownConfiguration {
  readonly outcome: "unknown";
}

interface ChangedConfiguration {
  readonly outcome: "changed";
}

interface UnsentConfiguration {
  readonly outcome: "not-sent";
}

type ConfigurationCreateOutcome =
  StoredConfiguration | ReservedConfiguration | UnsentConfiguration | UnknownConfiguration;
type ConfigurationInspection = StoredConfiguration | UnknownConfiguration | ChangedConfiguration;

export interface GatewayConfigurationRecovery {
  /** First sender only. Report a confirmed reservation only when no document write was sent.
   * Once a mutation might have landed without confirmation, its outcome is unknown. */
  create(
    operation: GatewayConfigurationOperation,
    dispatch: {
      /** The live claim's cancellation and a local performance.now() deadline conservatively
       * derived from the database. Check both immediately before every mutating request. */
      readonly signal: AbortSignal;
      readonly until: number;
    },
  ): Promise<ConfigurationCreateOutcome>;
  /** Inspect only. A missing object cannot exclude a late create. */
  inspect(operation: GatewayConfigurationOperation): Promise<ConfigurationInspection>;
  /** Verify the receipted document or empty reservation; delete only its unchanged identity and version. */
  compensate(
    operation: GatewayConfigurationOperation,
    receipt: string,
    signal: AbortSignal,
  ): Promise<{ readonly outcome: "deleted" | "absent" | "changed" | "unknown" }>;
}

export function isGatewayConfigurationRecovery(
  value: unknown,
): value is GatewayConfigurationRecovery {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    ["create", "inspect", "compensate"].every(
      (method) => typeof Reflect.get(value, method) === "function",
    )
  );
}

export interface ConfigurationDriver extends Driver {
  readonly gatewayImportRecovery?: GatewayConfigurationRecovery;
  readonly capability: "configuration";
  /**
   * Side-effect-free admission of partial native values before Preset storage. `unresolved`
   * locates the text that waits on a Preset variable without a default.
   */
  validateValues?(
    values: OpenClawConfigurationDocument,
    options?: ConfigurationValidationOptions,
  ): Promise<void>;
  /**
   * Refuses values too large to store, as `validate` would. OCC calls it before its content
   * rules on Configuration create and update and Agent provisioning, so no rule walks them.
   * Throw OCC's `ConfigurationSizeError` so the API names the limit to the caller.
   */
  validateSize?(values: OpenClawConfigurationDocument): Promise<void>;
  create(configuration: Configuration): Promise<Configuration>;
  createExact?(configuration: Configuration): Promise<Configuration>;
  inspectExact?(configuration: Configuration): Promise<Configuration | undefined>;
  read(reference: ConfigurationReference): Promise<Configuration>;
  update(configuration: Configuration): Promise<Configuration>;
  delete(reference: ConfigurationReference): Promise<void>;
  validate(configuration: Configuration): Promise<void>;
}
