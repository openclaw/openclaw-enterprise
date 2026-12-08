import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import type {
  AuditContentDescriptor,
  AuditContentKind,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";

import {
  cappedUtf8,
  prepareRuntimeAuditContent,
  sanitizeAuditContent,
} from "./runtime-protected-content.ts";

export { prepareRuntimeAuditContent };

export interface VersionedPolicy<T> {
  readonly version: string;
  readonly policy: T;
}
export interface EffectiveCapturePolicy {
  readonly version: string;
  readonly enabled: boolean;
  readonly contentRetentionDays?: number;
  readonly maxItemBytes?: number;
  readonly capacityBytes?: number;
}

const DAY_MS = 86_400_000;
const LAST_ISO_TIMESTAMP = Date.parse("9999-12-31T23:59:59.999Z");
function expiryTimestamp(days: number, now: Date): number | undefined {
  const start = now.getTime();
  const expiry = start + days * DAY_MS;
  return Number.isSafeInteger(days) &&
    days > 0 &&
    Number.isFinite(start) &&
    start >= 0 &&
    Number.isSafeInteger(expiry) &&
    expiry <= LAST_ISO_TIMESTAMP
    ? expiry
    : undefined;
}

/** Call at policy save; the schema's absolute bound cannot account for today's date. */
export function validateInstallationAuditCapturePolicy(
  policy: InstallationAuditCapturePolicy,
  now = new Date(),
): void {
  if (!policy.enabled) {
    return;
  }
  if (expiryTimestamp(policy.contentRetentionDays, now) === undefined) {
    throw new RangeError("Audit content retention exceeds the supported timestamp range.");
  }
  if (
    !Number.isSafeInteger(policy.maxItemBytes) ||
    policy.maxItemBytes < 1 ||
    policy.maxItemBytes > 8_388_608 ||
    !Number.isSafeInteger(policy.capacityBytes) ||
    policy.capacityBytes < policy.maxItemBytes + 28
  ) {
    throw new RangeError("Audit content capacity must cover a supported item.");
  }
}

/** Namespace policy can narrow capture only when the Installation permits an override. */
export function effectiveCapturePolicy(
  installation?: VersionedPolicy<InstallationAuditCapturePolicy>,
  namespace?: VersionedPolicy<NamespaceAuditCapturePolicy>,
): EffectiveCapturePolicy {
  if (!installation) {
    return Object.freeze({ version: "off", enabled: false });
  }
  const selected = installation.policy;
  const override = selected.allowNamespaceOverride ? namespace : undefined;
  const version = override ? `${installation.version}.${override.version}` : installation.version;
  if (!selected.enabled || override?.policy.enabled === false) {
    return Object.freeze({ version, enabled: false });
  }
  try {
    validateInstallationAuditCapturePolicy(selected);
  } catch {
    return Object.freeze({ version, enabled: false });
  }
  return Object.freeze({
    version,
    enabled: true,
    contentRetentionDays: selected.contentRetentionDays,
    maxItemBytes: selected.maxItemBytes,
    capacityBytes: selected.capacityBytes,
  });
}

export interface AuditContentScope {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly eventId: string;
}
export interface SealedAuditContent {
  readonly descriptor: AuditContentDescriptor;
  readonly keyId: string;
  readonly sealed: string;
  readonly expiresAt: string;
  readonly mediaType: "text/plain" | "application/json";
}
export interface ProtectedAuditContent {
  readonly descriptor: AuditContentDescriptor;
  readonly payload?: SealedAuditContent;
}

export function auditContentBinding(
  scope: AuditContentScope,
  ref: string,
  kind: AuditContentKind,
  version: string,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "oce-audit-content-v1",
      scope.installationId,
      scope.namespaceId,
      scope.agentId,
      scope.eventId,
      ref,
      kind,
      version,
    ]),
  );
}

export type AuditContentSecret =
  | string
  | {
      readonly primary: string;
      readonly previous?: readonly string[];
    };

function deriveAuditContentKey(secret: string): { readonly key: Buffer; readonly keyId: string } {
  if (Buffer.byteLength(secret) < 32) {
    throw new RangeError("Audit content encryption requires a strong Installation secret.");
  }
  const key = createHmac("sha256", secret).update("oce-audit-content-v1").digest();
  const keyId = createHmac("sha256", key).update("key-id").digest("hex").slice(0, 24);
  return { key, keyId };
}

/** Only ciphertext may leave this call for a delivery queue or database writer. */
export function auditContentCipher(secret: AuditContentSecret) {
  const primarySecret = typeof secret === "string" ? secret : secret.primary;
  const previousSecrets = typeof secret === "string" ? [] : (secret.previous ?? []);
  const primary = deriveAuditContentKey(primarySecret);
  const { key, keyId } = primary;
  const keysById = new Map<string, Buffer>([[keyId, key]]);
  for (const retired of previousSecrets) {
    const derived = deriveAuditContentKey(retired);
    if (!keysById.has(derived.keyId)) {
      keysById.set(derived.keyId, derived.key);
    }
  }
  const runtimeIdentity = (
    scope: AuditContentScope,
    kind: AuditContentKind,
    version: string,
    ordinal: number,
    input: { value: unknown; available?: boolean; partial?: boolean; redacted?: boolean },
  ) => {
    const proof = JSON.stringify([
      input.value,
      input.available ?? null,
      input.partial ?? false,
      input.redacted ?? false,
    ]);
    if (Buffer.byteLength(proof) > 9 * 1024 * 1024) {
      throw new RangeError("Runtime content proof is too large");
    }
    return createHmac("sha256", key)
      .update(JSON.stringify(["runtime-content-ref-v2", scope, kind, version, ordinal]))
      .update(proof)
      .digest("hex");
  };
  const asReference = (identity: string) =>
    `${identity.slice(0, 8)}-${identity.slice(8, 12)}-${identity.slice(12, 16)}-${identity.slice(16, 20)}-${identity.slice(20, 32)}`;
  return {
    runtimeReference(
      scope: AuditContentScope,
      kind: AuditContentKind,
      version: string,
      ordinal: number,
      input: { value: unknown; available?: boolean; partial?: boolean; redacted?: boolean },
    ): string {
      return asReference(runtimeIdentity(scope, kind, version, ordinal, input));
    },
    protect(
      scope: AuditContentScope,
      kind: AuditContentKind,
      value: unknown,
      policy: EffectiveCapturePolicy,
      now = new Date(),
      stableOrdinal?: number,
      stableInput?: { value: unknown; available?: boolean; partial?: boolean; redacted?: boolean },
    ): ProtectedAuditContent {
      if (!policy.enabled) {
        return { descriptor: { kind, status: "disabled", capturePolicyVersion: policy.version } };
      }
      const unavailable = (): ProtectedAuditContent => ({
        descriptor: { kind, status: "unavailable", capturePolicyVersion: policy.version },
      });
      const max = policy.maxItemBytes;
      const expires = expiryTimestamp(policy.contentRetentionDays ?? 0, now);
      if (
        value === undefined ||
        !Number.isSafeInteger(max) ||
        !max ||
        max < 1 ||
        max > 8_388_608 ||
        expires === undefined
      ) {
        return unavailable();
      }
      try {
        const sanitized = sanitizeAuditContent(kind, value, max);
        const json = typeof sanitized.value !== "string";
        const text =
          typeof sanitized.value === "string" ? sanitized.value : JSON.stringify(sanitized.value);
        const bounded = cappedUtf8(text, max);
        // Gateway retries may reach another controller after an acknowledgement is lost.
        // Bind the reference to the exact observation and ordinal, and the nonce to both
        // that reference and the plaintext. Different plaintext can never reuse a nonce.
        const identity =
          stableOrdinal === undefined
            ? undefined
            : runtimeIdentity(scope, kind, policy.version, stableOrdinal, stableInput ?? { value });
        const ref = identity ? asReference(identity) : randomUUID();
        const descriptor: AuditContentDescriptor = {
          kind,
          status:
            sanitized.truncated || bounded.truncated
              ? "truncated"
              : sanitized.redacted
                ? "redacted"
                : "captured",
          capturePolicyVersion: policy.version,
          ref,
        };
        const nonce = identity
          ? createHmac("sha256", key)
              .update("runtime-content-nonce")
              .update(identity)
              .update(json ? "json" : "text")
              .update(bounded.text)
              .digest()
              .subarray(0, 12)
          : randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(auditContentBinding(scope, ref, kind, policy.version));
        const encrypted = Buffer.concat([cipher.update(bounded.text, "utf8"), cipher.final()]);
        return {
          descriptor,
          payload: {
            descriptor,
            keyId,
            sealed: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64"),
            expiresAt: new Date(expires).toISOString(),
            mediaType: json && !bounded.truncated ? "application/json" : "text/plain",
          },
        };
      } catch {
        return unavailable();
      }
    },
    open(scope: AuditContentScope, payload: SealedAuditContent): string {
      const decryptKey = keysById.get(payload.keyId);
      if (decryptKey === undefined || !("ref" in payload.descriptor) || !payload.descriptor.ref) {
        throw new Error("Audit content key or reference is unavailable.");
      }
      const bytes = Buffer.from(payload.sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", decryptKey, bytes.subarray(0, 12));
      decipher.setAAD(
        auditContentBinding(
          scope,
          payload.descriptor.ref,
          payload.descriptor.kind,
          payload.descriptor.capturePolicyVersion,
        ),
      );
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}
