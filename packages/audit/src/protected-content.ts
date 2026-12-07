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

// Use the same names in object keys, text assignments and URL queries.
// A space in a query name can also appear as + or %20.
const separator = "(?:[ _+-]|%20)?";
const credentialKey = new RegExp(
  `(?:authorization|cookie|credential|password|passwd|secret|token|client${separator}secret` +
    `|(?:access|refresh|id)${separator}token|(?:api|access|private)${separator}key)`,
  "iu",
);
const attachmentDetailKey =
  /^(?:name|filename|file_name|mimeType|mime_type|type|size|sizeBytes|size_bytes|count)$/u;
const credentialHeader =
  /(\b(?:cookie|set-cookie|authorization|proxy-authorization)[ \t]*:[ \t]*)[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/giu;
const credentialField = new RegExp(
  String.raw`\b${credentialKey.source}(?:\\*["'])?\s*[:=]\s*`,
  "giu",
);
const privateKey =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;
const signedParameter = new RegExp(
  `[?&](?:x-amz-|(?:signature|sig|key|se|sp|${credentialKey.source})=)`,
  "iu",
);
const attachmentContainer = /^(?:attachments?|files?|media|images?|audio|video|documents?)$/iu;
const attachmentWrapper = /^(?:metadata|details)$/iu;
const attachmentType =
  /^(?:(?:input|output)[_-])?(?:image|audio|video|file|document|attachment)(?:[_-]|$)/iu;
const attachmentPayloadKey =
  /^(?:(?:image|audio|video|file|attachment)[_-]?(?:url|data|bytes|content)|download[_-]?url|signed[_-]?url|base64|binary|bytes|raw[_-]?data|inline[_-]?data)$/iu;
// Stop instead of collecting unbounded ranges or repeatedly scanning long,
// overlapping assignments. In both cases the uncertain text stays hidden.
const MAX_REDACTIONS = 1024;
const MAX_ASSIGNMENT_LENGTH = 4096;
const MAX_NODES = 10_000;
const MAX_MEMBERS = 1024;
interface SanitizeState {
  remaining: number;
  nodes: number;
  redacted: boolean;
  truncated: boolean;
  seen: WeakSet<object>;
}
function ownData(object: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(object, key);
  return property && "value" in property ? property.value : undefined;
}
function isAttachment(object: object): boolean {
  const type = ownData(object, "type");
  if (typeof type === "string" && attachmentType.test(type)) {
    return true;
  }
  return ["filename", "file_name", "mimeType", "mime_type"].some(
    (key) => ownData(object, key) !== undefined,
  );
}
function safeAttachmentDetail(key: string, value: unknown): boolean {
  if (["size", "sizeBytes", "size_bytes", "count"].includes(key)) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }
  if (typeof value !== "string" || value.length > 255) {
    return false;
  }
  if (key === "type" && attachmentType.test(value) && /^[a-z0-9_-]+$/iu.test(value)) {
    return true;
  }
  if (key === "type" || key === "mimeType" || key === "mime_type") {
    return /^(?:application|audio|font|image|message|model|multipart|text|video)\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/iu.test(
      value,
    );
  }
  const name = value.trim();
  return (
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith("{") &&
    !name.startsWith("[") &&
    !/[\\/:<>"|?*\p{Cc}]|%2f|%5c/iu.test(value)
  );
}

// Recognize at most one quoted fragment within a word. If escaping, a
// second fragment or the inspection limit obscures its end, omit the rest.
function assignmentEnd(text: string, start: number): number {
  const sample = text.slice(start, start + MAX_ASSIGNMENT_LENGTH);
  const value = /^[^\s"'\\]*(?:(?:"(?:[^"\\]|\\"(?!"))*"|'(?:[^'\\]|\\'(?!'))*')[^\s"'\\]*)?/u;
  const end = start + value.exec(sample)![0].length;
  return end === text.length || /\s/u.test(text.charAt(end)) ? end : text.length;
}

function sensitiveWord(word: string, cut: boolean): boolean {
  // The last word can lack the @, signature or required token length.
  if (cut && /[:_-]|\b(?:AKIA|ASIA|AIza)/u.test(word)) {
    return true;
  }
  if (word.includes("://") && (/:\/\/[^/]*@/u.test(word) || signedParameter.test(word))) {
    return true;
  }
  if (word.includes(",") && /\bdata:/iu.test(word)) {
    return true;
  }
  // Many possible JWT starts can make the exact pattern rescan a long
  // suffix. Withhold that word without trying to parse it.
  return /\beyJ/u.test(word) || redactAuditText(word) !== word;
}

type SensitiveRange = [start: number, end: number];

// Find every range on the same input. Replacing even one match early can
// erase another match's closing quote, header continuation or URL authority.
function* sensitiveRanges(text: string, cut: boolean): Generator<SensitiveRange> {
  for (const match of text.matchAll(/\S+/gu)) {
    const end = match.index + match[0].length;
    if (sensitiveWord(match[0], cut && end === text.length)) {
      yield [match.index, end];
    }
  }
  for (const match of text.matchAll(privateKey)) {
    const nested = match[0].includes("-----BEGIN ", 1);
    yield [match.index, nested ? text.length : match.index + match[0].length];
  }
  for (const match of text.matchAll(credentialHeader)) {
    yield [match.index + match[1]!.length, match.index + match[0].length];
  }
  // Leave the following word available to match another authentication scheme.
  for (const match of text.matchAll(/\b(?:Basic|Bearer)\s+(?=(\S+))/giu)) {
    const start = match.index + match[0].length;
    yield [start, start + match[1]!.length];
  }
  for (const match of text.matchAll(credentialField)) {
    const start = match.index + match[0].length;
    const end = assignmentEnd(text, start);
    yield [start, end];
    if (end === text.length) {
      break;
    }
  }
}

function filterText(input: string, cut: boolean): string {
  // Keep line boundaries for headers and normalize other controls as spaces.
  const text = input.replace(/[^\P{Cc}\r\n]|\r(?!\n)/gu, " ");
  const ranges: SensitiveRange[] = [];
  for (const range of sensitiveRanges(text, cut)) {
    if (ranges.length === MAX_REDACTIONS) {
      return REDACTED;
    }
    ranges.push(range);
  }
  let result = "";
  let from = 0;
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    // Overlapping matches extend the current omission without another marker.
    if (start >= from) {
      result += text.slice(from, start) + REDACTED;
    }
    from = Math.max(from, end);
  }
  return result + text.slice(from);
}

function omitKey(key: string): boolean {
  // A serialized key can hide a field name or an attachment behind JSON
  // escaping. Keep ordinary names literal, including names like [REDACTED].
  if (/^\s*["[{]/u.test(key)) {
    try {
      JSON.parse(key);
      return true;
    } catch {
      // A literal key can still contain sensitive text.
    }
  }
  return filterText(key, false) !== key;
}

function sanitizedText(value: string, decoded: string, state: SanitizeState): string {
  // Slice before encoding or running regular expressions. No operation below sees
  // an unbounded source string, even when a provider returns a huge result.
  const candidate = value.slice(0, state.remaining + 1);
  const bounded = cappedUtf8(candidate, state.remaining);
  if (candidate.length < value.length || bounded.truncated) {
    state.truncated = true;
  }
  state.remaining -= Buffer.byteLength(bounded.text);
  // Fully decoded strings already passed the byte limit at every layer.
  // Filter at that depth so escaped whitespace and quotes have their real meaning.
  const text = decoded === value ? bounded.text : decoded;
  const safe = filterText(text, bounded.truncated);
  if (safe === text) {
    // Keep the original spelling of ordinary quoted messages.
    return bounded.text;
  }
  state.redacted = true;
  return safe;
}
function decodeAuditText(value: string, limit: number, depth: number) {
  let candidate = value;
  for (let layer = depth; layer <= 16; layer++) {
    const prefix = candidate.slice(0, limit + 1).trimStart();
    if (prefix.length === 0 && candidate.length > limit) {
      return { kind: "redacted", truncated: true } as const;
    }
    if (!["{", "[", '"'].includes(prefix[0] ?? "")) {
      break;
    }
    if (candidate.length > limit || Buffer.byteLength(candidate) > limit) {
      return { kind: "redacted", truncated: true } as const;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      if (prefix.startsWith("{") || prefix.startsWith("[")) {
        return { kind: "redacted", truncated: false } as const;
      }
      break;
    }
    if (typeof parsed === "object" && parsed !== null) {
      return { kind: "structured", value: parsed, depth: layer + 1 } as const;
    }
    if (typeof parsed !== "string") {
      break;
    }
    candidate = parsed;
    if (layer === 16) {
      return { kind: "redacted", truncated: true } as const;
    }
  }
  return { kind: "text", value: candidate } as const;
}

function sanitize(
  value: unknown,
  attachment: boolean,
  state: SanitizeState,
  depth: number,
): unknown {
  if (++state.nodes > MAX_NODES || depth > 16 || state.remaining <= 0) {
    state.truncated = true;
    return REDACTED;
  }
  // Attachment containers carry records. Only validated detail fields (such
  // as size and count) leave this restricted context before recursion.
  if (attachment && (value === null || typeof value !== "object")) {
    state.redacted = true;
    return REDACTED;
  }
  if (typeof value === "string") {
    const decoded = decodeAuditText(value, Math.min(state.remaining, 1024 * 1024), depth);
    if (decoded.kind === "redacted") {
      state.redacted = true;
      state.truncated ||= decoded.truncated;
      return REDACTED;
    }
    if (decoded.kind === "structured") {
      return sanitize(decoded.value, false, state, decoded.depth);
    }
    return sanitizedText(value, decoded.value, state);
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    state.redacted = true;
    return REDACTED;
  }
  if (state.seen.has(value)) {
    state.redacted = true;
    return REDACTED;
  }
  state.seen.add(value);
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (
      let i = 0;
      i < Math.min(value.length, MAX_MEMBERS) && state.remaining > 0 && state.nodes < MAX_NODES;
      i++
    ) {
      result.push(sanitize(ownData(value, String(i)), attachment, state, depth + 1));
    }
    if (result.length < value.length) {
      state.truncated = true;
    }
    // Omit rejected elements instead of storing one marker per file byte.
    return attachment ? result.filter((item) => item !== REDACTED) : result;
  }
  const restricted = attachment || isAttachment(value);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let members = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    if (++members > MAX_MEMBERS || state.remaining <= 0 || state.nodes >= MAX_NODES) {
      state.truncated = true;
      break;
    }
    if (key.length > 256 || /^(?:__proto__|constructor|prototype)$/u.test(key)) {
      state.redacted = true;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      state.redacted = true;
      continue;
    }
    const item = descriptor.value;
    if (attachmentPayloadKey.test(key)) {
      state.redacted = true;
      continue;
    }
    const detail = restricted && attachmentDetailKey.test(key);
    const nestedAttachment =
      attachmentContainer.test(key) || (restricted && attachmentWrapper.test(key));
    if (restricted && !nestedAttachment && !(detail && safeAttachmentDetail(key, item))) {
      state.redacted = true;
      continue;
    }
    state.remaining -= Buffer.byteLength(key);
    // Omit the whole entry. Replacing a sensitive key could overwrite a
    // different entry and leave the associated value under the wrong name.
    if (omitKey(key)) {
      state.redacted = true;
      continue;
    }
    if (credentialKey.test(key)) {
      out[key] = REDACTED;
      state.redacted = true;
      continue;
    }
    out[key] = sanitize(item, nestedAttachment, state, depth + 1);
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

type FittedJson = { value: unknown; bytes: number; partial: boolean };
// Count JSON punctuation and escaping as well as text. Preserve earlier object
// fields (the current model prompt is first) when later history cannot fit.
function fitJson(value: unknown, limit: number): FittedJson | undefined {
  if (typeof value === "string") {
    const encoded = JSON.stringify(value);
    const bytes = Buffer.byteLength(encoded);
    if (bytes <= limit) {
      return { value, bytes, partial: false };
    }
    if (limit < 2) {
      return undefined;
    }
    let used = 2;
    let end = 0;
    while (end < value.length) {
      const c = value.charCodeAt(end);
      let width = 1;
      let cost;
      if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) {
        cost = 2;
      } else if (c < 32) {
        cost = 6;
      } else if (c < 128) {
        cost = 1;
      } else if (c < 2048) {
        cost = 2;
      } else if (
        c >= 0xd800 &&
        c <= 0xdbff &&
        end + 1 < value.length &&
        value.charCodeAt(end + 1) >= 0xdc00 &&
        value.charCodeAt(end + 1) <= 0xdfff
      ) {
        cost = 4;
        width = 2;
      } else if (c >= 0xd800 && c <= 0xdfff) {
        cost = 6;
      } else {
        cost = 3;
      }
      if (used + cost > limit) {
        break;
      }
      used += cost;
      end += width;
    }
    return { value: value.slice(0, end), bytes: used, partial: true };
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    const encoded = JSON.stringify(value);
    const bytes = Buffer.byteLength(encoded);
    return bytes <= limit ? { value, bytes, partial: false } : undefined;
  }
  if (!value || typeof value !== "object" || limit < 2) {
    return undefined;
  }
  const array = Array.isArray(value);
  const result: unknown[] | Record<string, unknown> = array
    ? []
    : (Object.create(null) as Record<string, unknown>);
  let bytes = 2;
  let partial = false;
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    const prefix = (count ? 1 : 0) + (array ? 0 : Buffer.byteLength(JSON.stringify(key)) + 1);
    const fitted = fitJson(item, limit - bytes - prefix);
    if (!fitted) {
      partial = true;
      break;
    }
    if (array) {
      (result as unknown[]).push(fitted.value);
    } else {
      (result as Record<string, unknown>)[key] = fitted.value;
    }
    bytes += prefix + fitted.bytes;
    partial ||= fitted.partial;
    count++;
    if (fitted.partial) {
      partial = true;
      break;
    }
  }
  return { value: result, bytes, partial };
}

// Model history and the last assistant message mix ordinary text with calls,
// results and reasoning. With tool collection off, retain only the separate
// text fields. Apply the same projection before transport and again at ingress.
export function runtimeContentWithoutTools(kind: AuditContentKind, value: unknown): unknown {
  if (kind === "attachment_details") {
    return value;
  } // The attachment filter admits only file metadata.
  if (kind === "message_input" || kind === "message_output" || kind === "channel_message_edit") {
    if (!Array.isArray(value)) {
      return plainText(value);
    }
    if (value.length > MAX_MEMBERS) {
      return undefined;
    }
    const blocks = [];
    for (let index = 0; index < value.length; index++) {
      const block = ownData(value, String(index));
      if (!block || typeof block !== "object") {
        continue;
      }
      const type = ownData(block, "type");
      const text = plainText(ownData(block, "text"));
      if (
        (type === "text" || type === "input_text" || type === "output_text") &&
        text !== undefined
      ) {
        blocks.push({ type, text });
      }
    }
    return blocks.length ? blocks : undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  if (kind === "model_request") {
    const prompt = plainText(ownData(value, "prompt"));
    const systemPrompt = plainText(ownData(value, "systemPrompt"));
    const imagesCount = ownData(value, "imagesCount");
    return prompt === undefined
      ? undefined
      : {
          prompt,
          ...(systemPrompt !== undefined && { systemPrompt }),
          ...(Number.isSafeInteger(imagesCount) && { imagesCount }),
        };
  }
  if (kind !== "model_response") {
    return undefined;
  }
  const texts = ownData(value, "assistantTexts");
  if (!Array.isArray(texts) || texts.length > MAX_MEMBERS) {
    return undefined;
  }
  const assistantTexts: string[] = [];
  for (let index = 0; index < texts.length; index++) {
    const text = plainText(ownData(texts, String(index)));
    if (text !== undefined) {
      assistantTexts.push(text);
    }
  }
  return assistantTexts.length ? { assistantTexts } : undefined;
}

// A serialized object in a text slot would otherwise become structured
// content when the common filter decodes it.
function plainText(value: unknown): string | undefined {
  return typeof value === "string" && decodeAuditText(value, 1024 * 1024, 0).kind === "text"
    ? value
    : undefined;
}

/** Bound and remove credentials and media payloads before any runtime-to-controller transport. */
export function prepareRuntimeAuditContent(
  kind: AuditContentKind,
  value: unknown,
  maxBytes: number,
): { value: unknown; redacted: boolean; partial: boolean; bytes: number } | undefined {
  if (
    value === undefined ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 8_388_608
  ) {
    return undefined;
  }
  try {
    const state: SanitizeState = {
      remaining: maxBytes,
      nodes: 0,
      redacted: false,
      truncated: false,
      seen: new WeakSet(),
    };
    const safe = sanitize(value, kind === "attachment_details", state, 0);
    const fitted = fitJson(safe, maxBytes);
    if (!fitted) {
      return undefined;
    }
    return {
      value: fitted.value,
      redacted: state.redacted,
      partial: state.truncated || fitted.partial,
      bytes: fitted.bytes,
    };
  } catch {
    return undefined;
  }
}

/** Only ciphertext may leave this call for a delivery queue or database writer. */
export function auditContentCipher(secret: string) {
  if (Buffer.byteLength(secret) < 32) {
    throw new RangeError("Audit content encryption requires a strong Installation secret.");
  }
  const key = createHmac("sha256", secret).update("oce-audit-content-v1").digest();
  const keyId = createHmac("sha256", key).update("key-id").digest("hex").slice(0, 24);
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
        const state: SanitizeState = {
          remaining: max,
          nodes: 0,
          redacted: false,
          truncated: false,
          seen: new WeakSet(),
        };
        const safe = sanitize(value, kind === "attachment_details", state, 0);
        const json = typeof safe !== "string";
        const text = json ? JSON.stringify(safe) : safe;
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
            state.truncated || bounded.truncated
              ? "truncated"
              : state.redacted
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
        cipher.setAAD(aad(scope, ref, kind, policy.version));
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
