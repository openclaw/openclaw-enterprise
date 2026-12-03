import type { JSONSchema } from "@openclaw-enterprise/contracts";

export const VAULT_PATH_PATTERN = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

const path = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  pattern: "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$",
};
const file = { type: "string", minLength: 2, maxLength: 4096, pattern: "^/", writeOnly: true };

export function isValidVaultOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isValidVaultPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 512 &&
    VAULT_PATH_PATTERN.test(value)
  );
}

function isValidAbsoluteFile(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 2 && value.length <= 4096 && value.startsWith("/")
  );
}

/** Defense-in-depth validation for direct callers that bypass Installation schema checks. */
export function isValidVaultConfiguration(configuration: VaultPrivateStoreConfiguration): boolean {
  return (
    isValidVaultOrigin(configuration.origin) &&
    (configuration.caFile === undefined || isValidAbsoluteFile(configuration.caFile)) &&
    isValidVaultPath(configuration.mount) &&
    isValidVaultPath(configuration.prefix) &&
    (configuration.namespace === undefined || isValidVaultPath(configuration.namespace)) &&
    isValidVaultPath(configuration.authentication.mount) &&
    isValidVaultPath(configuration.authentication.role) &&
    typeof configuration.authentication.audience === "string" &&
    configuration.authentication.audience.length >= 1 &&
    configuration.authentication.audience.length <= 256 &&
    isValidAbsoluteFile(configuration.authentication.jwtFile)
  );
}

export const vaultPrivateStoreSchema: JSONSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "configuration"],
  properties: {
    id: { const: "vault-kv-v2" },
    configuration: {
      type: "object",
      additionalProperties: false,
      required: ["origin", "mount", "prefix", "authentication"],
      properties: {
        origin: { type: "string", minLength: 1, maxLength: 2048, pattern: "^https://" },
        caFile: file,
        mount: path,
        prefix: path,
        namespace: path,
        authentication: {
          type: "object",
          additionalProperties: false,
          writeOnly: true,
          required: ["mount", "role", "audience", "jwtFile"],
          properties: {
            mount: path,
            role: path,
            audience: { type: "string", minLength: 1, maxLength: 256 },
            jwtFile: file,
          },
        },
      },
    },
  },
};

export interface VaultPrivateStoreConfiguration {
  readonly origin: string;
  readonly caFile?: string;
  readonly mount: string;
  readonly prefix: string;
  readonly namespace?: string;
  readonly authentication: {
    readonly mount: string;
    readonly role: string;
    readonly audience: string;
    readonly jwtFile: string;
  };
}
