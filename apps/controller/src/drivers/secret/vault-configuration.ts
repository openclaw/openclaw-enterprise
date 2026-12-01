import type { JSONSchema } from "@openclaw-enterprise/contracts";

const path = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  pattern: "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$",
};
const file = { type: "string", minLength: 2, maxLength: 4096, pattern: "^/", writeOnly: true };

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
