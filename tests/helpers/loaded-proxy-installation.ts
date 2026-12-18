import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadInstallationConfiguration } from "../../apps/controller/src/composition/installation-config.ts";
import { createCredentialProxyInstallationConfiguration } from "./installation-driver-configuration.ts";
import { loadInstallationFile } from "./installation-file.ts";
import { gatewayRouting } from "./kubernetes-routed-options.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

/** Startup owns the profile; a test must not manufacture the installed-owner exception. */
export async function loadedProxyInstallation(
  t: Parameters<typeof temporaryDirectory>[0],
  input: {
    id: string;
    createOpenShellBackend: NonNullable<
      Parameters<typeof loadInstallationConfiguration>[0]["createOpenShellBackend"]
    >;
  } & ({ registry: { backendId: string } } | { liveBackendId: string }),
) {
  const directory = await temporaryDirectory(t, "proxy-installation-");
  const registryPath = join(directory, "registry.json");
  if ("registry" in input) {
    await writeFile(registryPath, JSON.stringify(input.registry), { mode: 0o644 });
  }
  const base = createCredentialProxyInstallationConfiguration();
  // Repository credentials require the inspected Workspace route. Let
  // Kubernetes Compute supply the same Agent endpoint used at launch.
  const { compute } = base.drivers;
  const { gatewayClients: _gatewayClients, ...network } = compute.configuration.network;
  const configuration = {
    ...base,
    backend: [
      { ...base.backend[0], drivers: { sandbox: input.id } },
      {
        id: "registry" in input ? input.registry.backendId : input.liveBackendId,
        type: "github",
        configuration: "registry" in input ? { registryPath } : {},
        drivers: { repo: "repository-credentials" },
      },
    ],
    drivers: {
      ...base.drivers,
      compute: { ...compute, configuration: { ...compute.configuration, gatewayRouting, network } },
      credential_proxy: { ...base.drivers.credential_proxy, id: input.id },
      sandbox: {
        ...base.drivers.sandbox,
        id: input.id,
        configuration: {
          ...base.drivers.sandbox.configuration,
          kubernetes: { ...base.drivers.sandbox.configuration.kubernetes, userNamespaces: false },
        },
      },
    },
    repository: {
      id: "repository-credentials",
      configuration: { sessionDurationSeconds: 600 },
    },
  };
  const loaded = await loadInstallationFile(t, configuration, {
    mode: "development",
    createOpenShellBackend: input.createOpenShellBackend,
  });
  assert.ok(loaded);
  return loaded;
}
