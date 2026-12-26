import { readFile } from "node:fs/promises";

import { requireConfiguration } from "../../packages/contracts/src/index.ts";
import {
  vaultConfiguration,
  type VaultSecretDriverConfiguration,
} from "../../apps/controller/src/drivers/secret/vault-configuration.ts";

/** Live tests may send real credentials only to the disposable local Vault. */
export async function readTestVaultConfiguration(
  file: string,
): Promise<VaultSecretDriverConfiguration> {
  const configuration = requireConfiguration(
    vaultConfiguration,
    JSON.parse(await readFile(file, "utf8")),
  );
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(configuration.origin).hostname)) {
    throw new Error("Use a disposable loopback Vault with a valid HTTPS configuration.");
  }
  return configuration;
}
