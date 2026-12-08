import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

interface AutomationRequester {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly principalId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly delegatedSubject: string;
}

const fields = [
  "installationId",
  "namespaceId",
  "agentId",
  "principalId",
  "issuer",
  "subject",
  "delegatedSubject",
] as const;

function isAutomationRequester(value: unknown): value is AutomationRequester {
  return (
    typeof value === "object" &&
    value !== null &&
    fields.every((field) => {
      const item = (value as Record<string, unknown>)[field];
      return typeof item === "string" && item.length > 0;
    })
  );
}

export function createAutomationRequesterReferences(secret: string) {
  const key = createHmac("sha256", secret).update("occ:automation-requester:v1").digest();
  return {
    issue(requester: AutomationRequester): string {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(requester), "utf8"),
        cipher.final(),
      ]);
      const reference = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
        "base64url",
      );
      if (reference.length > 2048) {
        throw new Error("The automation requester reference exceeds its limit.");
      }
      return reference;
    },
    open(reference: string): AutomationRequester | undefined {
      if (!/^[A-Za-z0-9_-]{43,2048}$/u.test(reference)) {
        return undefined;
      }
      try {
        const bytes = Buffer.from(reference, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const value: unknown = JSON.parse(
          Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
        );
        return isAutomationRequester(value) ? value : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
