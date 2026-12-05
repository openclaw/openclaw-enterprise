import type {
  ChannelProviderDriver,
  OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import {
  ConfigurationHarnessError,
  configurationSettingMessage,
  enabledChannelEntries,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

export interface ChannelCallback {
  readonly provider: string;
  readonly path: string;
}

function refuse(setting: string, requirement: string): never {
  throw new ConfigurationHarnessError(configurationSettingMessage(setting, requirement));
}

// No escaping, dot segments, substitutions, query, or alternate separators.
// The installed Driver must own this fixed handler in the supported Gateway.
function literalPath(path: unknown): path is string {
  return typeof path === "string" && /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(path);
}

function hasInclude(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.hasOwn(value, "$include") || Object.values(value).some(hasInclude))
  );
}

export function resolveChannelCallbacks(
  configuration: OpenClawConfigurationDocument,
  installed: readonly ChannelProviderDriver[],
): readonly ChannelCallback[] {
  const callbacks: ChannelCallback[] = [];
  for (const provider of enabledChannelEntries(configuration).sort()) {
    const matches = installed.filter((entry) => entry.provider === provider);
    const driver = matches.find(({ driver }) => driver.publicCallbackPath)?.driver;
    if (!driver?.publicCallbackPath) {
      continue;
    }
    if (matches.length !== 1 || !/^[a-z][a-z0-9_-]{0,63}$/.test(provider)) {
      refuse(
        "channels",
        "requires one installed Driver and a literal provider ID for each callback",
      );
    }
    const path = driver.publicCallbackPath(configuration);
    if (!literalPath(path) || callbacks.some((callback) => callback.path === path)) {
      refuse(
        `channels.${provider}`,
        "requires a unique literal callback path on the main Gateway port",
      );
    }
    callbacks.push({ provider, path });
  }
  if (callbacks.length === 0) {
    return callbacks;
  }
  if (hasInclude(configuration)) {
    refuse("channels", "requires inline configuration for public callbacks");
  }
  // The pinned Gateway's /debug command sets process-local overrides without
  // going through the managed configuration file writer.
  const debug = asRecord(configuration.commands)?.debug;
  if (debug !== undefined && debug !== false) {
    refuse("commands.debug", "must stay disabled while a channel callback is public");
  }
  const hooks = asRecord(configuration.hooks);
  if (hooks && hooks.enabled !== false && hooks.enabled !== undefined) {
    const raw = typeof hooks.path === "string" ? hooks.path.trim() : "";
    const base = ("/" + (raw || "hooks").replace(/^\//, "")).replace(/\/+$/, "");
    if (
      hooks.enabled !== true ||
      (hooks.path !== undefined && typeof hooks.path !== "string") ||
      !literalPath(base) ||
      callbacks.some(({ path }) => path === base || path.startsWith(base + "/"))
    ) {
      refuse("hooks.path", "must be a literal path that cannot claim a channel callback");
    }
  }
  return callbacks;
}
