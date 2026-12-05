import { isDeepStrictEqual } from "node:util";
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
  input: OpenClawConfigurationDocument,
  installed: readonly ChannelProviderDriver[],
): { configuration: OpenClawConfigurationDocument; callbacks: ChannelCallback[] } {
  let configuration = input;
  const callbacks: ChannelCallback[] = [];
  for (const provider of enabledChannelEntries(input).sort()) {
    const matches = installed.filter((entry) => entry.provider === provider);
    const driver = matches.find(({ driver }) => driver.enablePublicListener)?.driver;
    if (!driver?.enablePublicListener) {
      continue;
    }
    if (matches.length !== 1 || !/^[a-z0-9][a-z0-9_-]*$/.test(provider)) {
      refuse(
        "channels",
        "requires one installed Driver and a literal provider ID for each callback",
      );
    }
    const setting = `channels.${provider}`;
    const result = driver.enablePublicListener(structuredClone(configuration));
    if (
      !result ||
      "port" in result ||
      !literalPath(result.path) ||
      callbacks.some(({ path }) => path === result.path)
    ) {
      refuse(setting, "requires a unique literal callback path on the main Gateway port");
    }
    // Each Driver sees earlier changes but can replace only its own enabled
    // section. This also protects Gateway authentication and native hooks.
    const section = asRecord(result.configuration?.channels)?.[provider];
    const expected = {
      ...configuration,
      channels: { ...asRecord(configuration.channels), [provider]: section },
    };
    if (
      !asRecord(section) ||
      asRecord(section)?.enabled === false ||
      !isDeepStrictEqual(result.configuration, expected)
    ) {
      refuse(setting, "may change only its own enabled channel settings");
    }
    configuration = result.configuration;
    callbacks.push({ provider, path: result.path });
  }
  if (callbacks.length === 0) {
    return { configuration, callbacks };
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
  return { configuration, callbacks };
}
