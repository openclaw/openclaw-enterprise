import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type * as Fixture from "./installation-driver-configuration.ts";
import type * as Loader from "../../apps/controller/src/composition/installation-config.ts";
import type * as Resources from "../../apps/controller/src/composition/close-resources.ts";
import type * as Diagnostics from "../../apps/controller/src/startup-failure.ts";

// Resolve each import from the selected checkout, including its workspace packages.
function source(root: string, path: string) {
  return pathToFileURL(resolve(root, path)).href;
}

export async function readOpenShellInstallation(root: string) {
  const fixture: typeof Fixture = await import(
    source(root, "tests/helpers/installation-driver-configuration.ts")
  );
  const installation = fixture.createCredentialProxyInstallationConfiguration();
  assert.equal(installation.drivers.compute.id, "compute-kubernetes");
  assert.equal(installation.drivers.sandbox.id, "openshell-sandbox");
  assert.ok(
    !("package" in installation.drivers.compute) && !("package" in installation.drivers.sandbox),
  );
  assert.ok(installation.backend.some((backend) => backend.type === "openshell"));
  assert.ok(!("channelEgress" in installation.drivers.compute.configuration.runtime));
  return installation;
}

export class MissingClusterExclusions extends Error {}

export async function loadPredecessorInstallation(root: string, file: string) {
  const loader: typeof Loader = await import(
    source(root, "apps/controller/src/composition/installation-config.ts")
  );
  const resources: typeof Resources = await import(
    source(root, "apps/controller/src/composition/close-resources.ts")
  );
  const diagnostics: typeof Diagnostics = await import(
    source(root, "apps/controller/src/startup-failure.ts")
  );
  const options = { mode: "production", environment: { OCC_CONFIG_PATH: file } } as const;
  for (const role of ["api", "worker"] as const) {
    const startupConfiguration = await loader.loadStartupConfigurationSnapshot(options);
    try {
      const drivers = await loader.loadInstallationConfiguration({
        ...options,
        processRole: role,
        startupConfiguration,
      });
      try {
        assert.ok(drivers?.sandboxDriver, `${role} must load the OpenShell Sandbox`);
      } finally {
        await resources.closeDriverResources(drivers);
      }
    } catch (cause) {
      const failure = diagnostics.startupConfigurationFailure(cause);
      if (
        failure?.details.some(
          ({ code, path }) =>
            code === "REQUIRED" && path === "/drivers/compute/configuration/network/excludedCidrs",
        )
      ) {
        throw new MissingClusterExclusions(
          `${role} requires Kubernetes Compute cluster exclusions`,
          { cause },
        );
      }
      throw cause;
    }
  }
}
