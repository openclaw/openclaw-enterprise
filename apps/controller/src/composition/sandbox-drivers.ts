import type {
  CredentialSourceReference,
  DriverRegistrationRef,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import {
  CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE,
  ResourceStateConflictError,
  type InstalledDriver,
  type OpenClawController,
  type PlatformReadView,
} from "@openclaw-enterprise/occ";

export async function requireCredentialProxySelection(
  revisions: PlatformReadView["revisions"],
  selection: DriverRegistrationRef | undefined,
  source?: CredentialSourceReference,
): Promise<void> {
  if (await revisions.hasConflictingCredentialProxyRevision(selection, source)) {
    throw new ResourceStateConflictError(CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE);
  }
}

/** Select Sandbox and Credential Proxy views, registering a shared owner once. */
export function installSelectedSandboxDrivers(
  controller: OpenClawController,
  drivers: {
    readonly sandboxDriver?: SandboxDriver | undefined;
    readonly sandboxRegistration?: InstalledDriver | undefined;
    readonly credentialDeliveryRegistration?: InstalledDriver | undefined;
  },
): void {
  const sandbox = drivers.sandboxRegistration;
  const proxy = drivers.credentialDeliveryRegistration;
  if (sandbox !== undefined) {
    controller.installDriver(
      sandbox,
      sandbox === proxy ? ["sandbox", "credential_proxy"] : ["sandbox"],
    );
  } else if (drivers.sandboxDriver !== undefined) {
    controller.registerDriver(drivers.sandboxDriver);
    controller.selectDriver("sandbox", drivers.sandboxDriver.id);
  }
  if (proxy !== undefined && proxy !== sandbox) {
    controller.installDriver(proxy, ["credential_proxy"]);
  }
}
