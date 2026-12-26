import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

import { failure } from "./errors.ts";

const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

export interface SealedCursorOptions<T extends { readonly expiresAt: number }> {
  readonly secret: string;
  readonly purpose: string;
  readonly invalidMessage: string;
  readonly validate?: (value: T) => boolean;
}

export interface SealedCursorCodec<T extends { readonly expiresAt: number }> {
  seal(value: T, scope: Buffer): string;
  open(token: string, scope: Buffer, validate?: (value: T) => boolean): T;
}

export function sealedCursorScope(...parts: readonly unknown[]): Buffer {
  return Buffer.from(JSON.stringify(parts));
}

export function createSealedCursorCodec<T extends { readonly expiresAt: number }>(
  options: SealedCursorOptions<T>,
): SealedCursorCodec<T> {
  const key = createHmac("sha256", options.secret).update(options.purpose).digest();

  function seal(value: T, scope: Buffer): string {
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(scope);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }

  function open(token: string, scope: Buffer, validate?: (value: T) => boolean): T {
    try {
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token || bytes.length <= NONCE_LENGTH + TAG_LENGTH) {
        throw new Error();
      }
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, NONCE_LENGTH));
      decipher.setAAD(scope);
      decipher.setAuthTag(bytes.subarray(NONCE_LENGTH, NONCE_LENGTH + TAG_LENGTH));
      const value = JSON.parse(
        Buffer.concat([
          decipher.update(bytes.subarray(NONCE_LENGTH + TAG_LENGTH)),
          decipher.final(),
        ]).toString("utf8"),
      ) as T;
      if (
        value === null ||
        typeof value !== "object" ||
        !Number.isSafeInteger(value.expiresAt) ||
        Date.now() >= value.expiresAt ||
        (options.validate !== undefined && !options.validate(value)) ||
        (validate !== undefined && !validate(value))
      ) {
        throw new Error();
      }
      return value;
    } catch {
      throw failure(400, "INVALID_REQUEST", options.invalidMessage);
    }
  }

  return { seal, open };
}
