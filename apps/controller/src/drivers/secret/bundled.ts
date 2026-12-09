import type { DriverImplementation, SecretDriver } from "@openclaw-enterprise/contracts";

import { KubernetesSecretDriver, type KubernetesSecretDriverOptions } from "./kubernetes/index.ts";
import { VaultSecretDriver } from "./vault.ts";
import type { VaultSecretDriverConfiguration } from "./vault-configuration.ts";

interface SecretDriverSelection {
  readonly id: string;
  readonly installationSecretNamespace?: string | undefined;
  readonly role?: "api" | "worker" | undefined;
}

interface BundledSecretDriver {
  readonly implementation: string;
  readonly definition: DriverImplementation;
  readonly usesKubernetesSecretStore: boolean;
  create(
    configuration: Readonly<Record<string, unknown>>,
    selection: SecretDriverSelection,
  ): SecretDriver;
}

const kubernetes: BundledSecretDriver = {
  implementation: "occ/kubernetes-secret",
  definition: KubernetesSecretDriver,
  usesKubernetesSecretStore: true,
  create: (configuration, selection) =>
    new KubernetesSecretDriver(
      configuration as unknown as KubernetesSecretDriverOptions,
      selection,
    ),
};

const vault: BundledSecretDriver = {
  implementation: VaultSecretDriver.implementation,
  definition: VaultSecretDriver,
  usesKubernetesSecretStore: false,
  create: (configuration, selection) =>
    new VaultSecretDriver(configuration as unknown as VaultSecretDriverConfiguration, selection),
};

/** Select the bundled implementation at the Secret Driver boundary. */
export function bundledSecretDriver(id: string): BundledSecretDriver {
  return id === "vault-kv-v2" ? vault : kubernetes;
}
