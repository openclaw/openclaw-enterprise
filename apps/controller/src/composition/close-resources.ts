import type { InstallationRuntimeDrivers } from "./installation-config.ts";

type Resource = { close(): void | Promise<void> } | undefined;

/** The OpenShell Gateway can own credentials without a Sandbox registration. */
export function closeDriverResources(
  drivers: InstallationRuntimeDrivers | undefined,
  ...resources: readonly Resource[]
): Promise<void> {
  return closeResources(
    drivers?.credentialDeliveryRegistration,
    drivers?.sandboxRegistration,
    drivers?.openShellTokenServiceBackend?.client,
    ...resources,
  );
}

/** Close composition-owned resources in dependency order, preserving the first failure. */
export async function closeResources(...resources: readonly Resource[]): Promise<void> {
  let firstFailure: unknown;
  for (const resource of new Set(resources)) {
    try {
      await resource?.close();
    } catch (error) {
      // Fastify treats falsey hook rejections as successful shutdown.
      firstFailure ??= error || new Error("Resource cleanup failed.", { cause: error });
    }
  }
  if (firstFailure !== undefined) {
    throw firstFailure;
  }
}
