import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import type {
  AuditContentDescriptor,
  AuditContentKind,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";
import { REDACTED, redactAuditText } from "./runtime-reference.ts";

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
  if (selected.capacityBytes < selected.maxItemBytes) {
    throw new RangeError("Audit content capacity must cover one item.");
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

const credentialKey =
  /(?:authorization|cookie|credential|password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)/iu;
const attachmentDetailKey =
  /^(?:name|filename|file_name|mimeType|mime_type|type|size|sizeBytes|size_bytes|count)$/u;
const credentialAssignment =
  /\b(?:password|passwd|secret|token|api[_ -]?key|access[_ -]?key|authorization)\s*[:=]\s*[^\s,;]+/giu;
const privateKey =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;
const basic = /\bBasic\s+[A-Za-z0-9+/=]{8,}/giu;
const urlCredential = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@[^\s]+/giu;

function sanitizedText(value: string) {
  // Preserve ordinary line breaks in protected content; redactAuditText removes controls.
  return value
    .split(/(\r?\n)/u)
    .map((part) => (part === "\n" || part === "\r\n" ? part : redactAuditText(part)))
    .join("")
    .replace(privateKey, REDACTED)
    .replace(basic, REDACTED)
    .replace(urlCredential, REDACTED)
    .replace(credentialAssignment, REDACTED);
}
function sanitize(
  value: unknown,
  kind: AuditContentKind,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (depth > 16) {
    return REDACTED;
  }
  if (typeof value === "string") {
    return sanitizedText(value);
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return REDACTED;
  }
  if (seen.has(value)) {
    return REDACTED;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitize(item, kind, seen, depth + 1));
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:__proto__|constructor|prototype)$/u.test(key)) {
      continue;
    }
    if (kind === "attachment_details" && !attachmentDetailKey.test(key)) {
      continue;
    }
    if (credentialKey.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = sanitize(item, kind, seen, depth + 1);
  }
  return out;
}
function aad(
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
function cappedUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) {
    return { text: value, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

/** Only ciphertext may leave this call for a delivery queue or database writer. */
export function auditContentCipher(secret: string) {
  if (Buffer.byteLength(secret) < 32) {
    throw new RangeError("Audit content encryption requires a strong Installation secret.");
  }
  const key = createHmac("sha256", secret).update("oce-audit-content-v1").digest();
  const keyId = createHmac("sha256", key).update("key-id").digest("hex").slice(0, 24);
  return {
    protect(
      scope: AuditContentScope,
      kind: AuditContentKind,
      value: unknown,
      policy: EffectiveCapturePolicy,
      now = new Date(),
    ): ProtectedAuditContent {
      if (!policy.enabled) {
        return { descriptor: { kind, status: "disabled", capturePolicyVersion: policy.version } };
      }
      if (value === undefined || !policy.maxItemBytes || !policy.contentRetentionDays) {
        return {
          descriptor: { kind, status: "unavailable", capturePolicyVersion: policy.version },
        };
      }
      const safe = sanitize(value, kind, new WeakSet(), 0);
      const json = typeof safe !== "string";
      const text = json ? JSON.stringify(safe) : safe;
      const bounded = cappedUtf8(text, policy.maxItemBytes);
      const ref = randomUUID();
      let original: string | undefined;
      try {
        original = typeof value === "string" ? value : JSON.stringify(value);
      } catch {
        /* Cyclic or non-JSON input was sanitized. */
      }
      const descriptor: AuditContentDescriptor = {
        kind,
        status: bounded.truncated ? "truncated" : text !== original ? "redacted" : "captured",
        capturePolicyVersion: policy.version,
        ref,
      };
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad(scope, ref, kind, policy.version));
      const encrypted = Buffer.concat([cipher.update(bounded.text, "utf8"), cipher.final()]);
      const payload = {
        descriptor,
        keyId,
        sealed: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64"),
        expiresAt: new Date(now.getTime() + policy.contentRetentionDays * 86_400_000).toISOString(),
        mediaType:
          json && !bounded.truncated ? ("application/json" as const) : ("text/plain" as const),
      };
      return { descriptor, payload };
    },
    open(scope: AuditContentScope, payload: SealedAuditContent): string {
      if (payload.keyId !== keyId || !("ref" in payload.descriptor) || !payload.descriptor.ref) {
        throw new Error("Audit content key or reference is unavailable.");
      }
      const bytes = Buffer.from(payload.sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(
        aad(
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
