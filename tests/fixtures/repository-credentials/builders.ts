import type { RepositoryCredentialClientConfiguration } from "../../../apps/controller/src/drivers/repo/access/client-contracts.ts";

// These are validator inputs. Tests can override individual fields with malformed values.
type ConfigurationLayer = Readonly<Record<string, unknown>>;

export function serviceConfigurationData({
  gateway = {},
  sessionPolicy = {},
  limits = {},
}: {
  gateway?: ConfigurationLayer;
  sessionPolicy?: ConfigurationLayer;
  limits?: ConfigurationLayer;
} = {}): {
  gateway: ConfigurationLayer;
  sessionPolicy: ConfigurationLayer;
  limits: ConfigurationLayer;
} {
  return {
    gateway: {
      publicOrigin: "https://credentials.example",
      listen: "127.0.0.1:443",
      controlSocket: "/run/credentials/control.sock",
      ...gateway,
    },
    sessionPolicy: {
      maximumDurationSeconds: 86400,
      defaultProfile: "git-write",
      allowedProfiles: ["git-read", "git-write", "git-full"],
      ...sessionPolicy,
    },
    limits: { ...limits },
  };
}

// A session's client settings (client.json) for `repository` behind the fixture gateway
// origin. `overrides` adds or replaces settings, such as pushRefAllowlist.
export function repositoryClientData({
  repository = "example/project",
  ...overrides
}: Partial<RepositoryCredentialClientConfiguration> = {}): RepositoryCredentialClientConfiguration {
  return {
    gatewayOrigin: "https://credentials.example.test",
    gitRemote: `https://credentials.example.test/${repository}.git`,
    gitUsername: "gateway-session",
    canonicalApiHost: "github.com",
    apiHost: "credentials.example.test",
    repository,
    ...overrides,
  };
}

/** Custody limits for driver tests: two slots and callbacks, 16 KiB access and renewal bodies. */
export const custodyLimits = Object.freeze({
  maximumSlots: 2,
  maximumAccessBytes: 16384,
  maximumRenewalBytes: 16384,
  maximumCallbacks: 2,
});
