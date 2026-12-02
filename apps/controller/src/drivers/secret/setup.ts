import type { SecretDriver } from "@openclaw-enterprise/contracts";
import type { PlatformStateStore } from "@openclaw-enterprise/occ";

import { KubernetesSecretDriver } from "./kubernetes/index.ts";

/** Finish state-dependent private custody setup before its first consumer is installed. */
export async function initializeSecretDriver(
  driver: SecretDriver,
  state: PlatformStateStore,
): Promise<void> {
  if (driver instanceof KubernetesSecretDriver) {
    await driver.initializePrivateSecrets(state);
  }
}
