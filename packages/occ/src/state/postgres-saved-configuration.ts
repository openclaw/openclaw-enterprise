import type {
  Agent,
  ConfigurationReadError,
  PluginApprovers,
  PluginDesiredState,
  SecretBindings,
} from "@openclaw-enterprise/contracts";
import {
  normalizeAgentNetworkProxy,
  normalizePluginApprovers,
  normalizePluginDesiredState,
  normalizeSecretBindings,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import {
  DependencyUnavailableError,
  PersistedStateInvalidError,
  ScopeViolationError,
} from "../errors.ts";
import {
  decodeQueryRows,
  jsonObject,
  optionalText,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

const CREDENTIAL_SOURCE_IDENTIFIER =
  /^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NAMESPACE_IDENTIFIER =
  /^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class SavedConfigurationReadError extends PersistedStateInvalidError {
  readonly field: ConfigurationReadError["field"];

  constructor(field: ConfigurationReadError["field"], message: string) {
    super(message);
    this.field = field;
  }
}

export function configurationRead<T>(field: ConfigurationReadError["field"], read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof DependencyUnavailableError || error instanceof SyntaxError) {
      throw new SavedConfigurationReadError(field, "Persisted saved configuration is invalid.");
    }
    throw error;
  }
}

function invalidPersistedPluginState(message: string): never {
  throw new PersistedStateInvalidError(message);
}

export function browseSavedConfiguration<T extends object, M extends object>(
  metadata: M,
  read: () => T,
): T | (M & { readonly configurationReadError: ConfigurationReadError }) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof SavedConfigurationReadError)) {
      throw error;
    }
    // Only payload decoding is recoverable here. Queries and identity/lifecycle
    // reads stay outside this boundary; invalid settings never become defaults.
    return immutableCopy({
      ...metadata,
      configurationReadError: {
        code: "SAVED_CONFIGURATION_UNREADABLE" as const,
        field: error.field,
      },
    });
  }
}

function invalidPluginState(message: string): never {
  throw new ScopeViolationError(message);
}

export function normalizedPlugins(plugins?: PluginDesiredState): PluginDesiredState | undefined {
  return normalizePluginDesiredState(plugins, invalidPluginState);
}

export function normalizedPluginApprovers(
  approvers?: PluginApprovers,
): PluginApprovers | undefined {
  return normalizePluginApprovers(approvers, invalidPluginState);
}

export function pluginApproversFromJson(value: unknown): PluginApprovers | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  return normalizePluginApprovers(value, invalidPersistedPluginState);
}

export function pluginStateFromJson(value: unknown): PluginDesiredState | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = jsonObject(value);
  return normalizePluginDesiredState(parsed, invalidPersistedPluginState);
}

export function networkProxyFromRow(row: PostgresRow): Agent["networkProxy"] {
  const url = optionalText(row, "network_proxy_url");
  const credentialSourceId = optionalText(row, "network_proxy_credential_source_id");
  if (url === undefined) {
    if (credentialSourceId !== undefined) {
      throw new Error("Invalid persisted Network proxy selection.");
    }
    return undefined;
  }
  const selection = normalizeAgentNetworkProxy({
    url,
    ...(credentialSourceId === undefined ? {} : { credentialSourceId }),
  });
  if (selection.url !== url) {
    throw new Error("Invalid persisted Network proxy selection.");
  }
  return selection;
}

export function secretBindingsFromJson(
  value: unknown,
  namespaceId: string,
): SecretBindings | undefined {
  if (!NAMESPACE_IDENTIFIER.test(namespaceId)) {
    throw new PersistedStateInvalidError("Persisted Secret bindings have an invalid Namespace.");
  }
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  } catch {
    throw new PersistedStateInvalidError("Persisted Secret bindings are invalid.");
  }
  let normalized: SecretBindings;
  try {
    normalized = normalizeSecretBindings(parsed);
  } catch {
    throw new PersistedStateInvalidError("Persisted Secret bindings are invalid.");
  }
  for (const { source } of Object.values(normalized)) {
    if (source.namespaceId !== namespaceId || !CREDENTIAL_SOURCE_IDENTIFIER.test(source.id)) {
      throw new PersistedStateInvalidError(
        "Persisted Secret bindings reference invalid resources.",
      );
    }
  }
  return Object.keys(normalized).length === 0 ? undefined : immutableCopy(normalized);
}

export function secretBindingsFromState(
  value: SecretBindings,
  namespaceId: string,
): SecretBindings | undefined {
  try {
    return secretBindingsFromJson(value, namespaceId);
  } catch (error) {
    if (error instanceof DependencyUnavailableError) {
      throw new ScopeViolationError("Secret bindings are invalid.");
    }
    throw error;
  }
}

export function serializeSecretBindings(
  namespaceId: string,
  bindings: SecretBindings | undefined,
): string | null {
  const normalized =
    bindings === undefined ? undefined : secretBindingsFromState(bindings, namespaceId);
  return normalized === undefined ? null : JSON.stringify(normalized);
}

function referencedBindingIds(namespaceId: string, bindings?: SecretBindings): readonly string[] {
  const normalized = bindings && secretBindingsFromState(bindings, namespaceId);
  return [...new Set(Object.values(normalized ?? {}).map(({ source }) => source.id))];
}

export async function validateSecretBindingsAvailable(
  client: PostgresQueryClient,
  namespaceId: string,
  bindings: SecretBindings | undefined,
  gatewayTokenServiceInstanceId?: string,
): Promise<void> {
  const sourceIds = referencedBindingIds(namespaceId, bindings);
  if (sourceIds.length > 0) {
    const found = decodeQueryRows(
      await client.query(
        `SELECT id FROM occ.credential_sources
           WHERE namespace_id = $1 AND id = ANY($2::text[])
             AND type = 'static' AND state = 'ready' AND owner_capability = 'token_service'
             AND ($3::text IS NULL OR token_service_instance_id = $3)
           ORDER BY id FOR SHARE`,
        [namespaceId, sourceIds, gatewayTokenServiceInstanceId ?? null],
      ),
    );
    if (found.length !== sourceIds.length) {
      throw new ScopeViolationError(
        "Secret bindings reference unavailable static CredentialSources.",
      );
    }
  }
}
