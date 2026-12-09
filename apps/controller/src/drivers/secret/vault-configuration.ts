import type { ConfigurationDefinition, ErrorDetail } from "@openclaw-enterprise/contracts";

export const VAULT_PATH_PATTERN = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

const path = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  pattern: VAULT_PATH_PATTERN.source,
};
const file = { type: "string", minLength: 2, maxLength: 4096, pattern: "^/", writeOnly: true };

function isValidVaultOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

export const vaultConfiguration: ConfigurationDefinition<VaultSecretDriverConfiguration> = {
  configurationSchema: {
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
  validateConfiguration(
    configuration: Readonly<VaultSecretDriverConfiguration>,
  ): readonly ErrorDetail[] {
    return isValidVaultOrigin(configuration.origin)
      ? []
      : [
          {
            path: "/origin",
            code: "INVALID_FORMAT",
            message: "Vault origin must be an HTTPS origin.",
          },
        ];
  },
};

export interface VaultSecretDriverConfiguration {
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
