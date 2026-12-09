import { readFile } from "node:fs/promises";

import {
  isValidVaultConfiguration,
  type VaultSecretDriverConfiguration,
} from "../../apps/controller/src/drivers/secret/vault-configuration.ts";

/** Live tests may send real credentials only to the disposable local Vault. */
export async function readTestVaultConfiguration(
  file: string,
): Promise<VaultSecretDriverConfiguration> {
  const configuration: VaultSecretDriverConfiguration = JSON.parse(await readFile(file, "utf8"));
  if (
    !isValidVaultConfiguration(configuration) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(new URL(configuration.origin).hostname)
  ) {
    throw new Error("Use a disposable loopback Vault with a valid HTTPS configuration.");
  }
  return configuration;
}
