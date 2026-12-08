import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  archiveUnavailable,
  readArchiveEvidence,
  type ArchiveEvidenceClient,
  type ArchiveEvidenceRequest,
  type ArchiveEvidenceResponse,
  type createArchiveReader,
} from "@openclaw-enterprise/occ";

export const archiveEvidencePath = "/internal/audit-archive/evidence";
const MAX_REQUEST = 256 * 1024;
const MAX_METADATA_RESPONSE = 8 * 1024 * 1024;
const MAX_PROTECTED_RESPONSE = 12 * 1024 * 1024;
const responseLimit = (request: ArchiveEvidenceRequest) =>
  request.contentRef ? MAX_PROTECTED_RESPONSE : MAX_METADATA_RESPONSE;
function metadataFits(value: ArchiveEvidenceResponse): boolean {
  const { protectedContent: _content, ...metadata } = value;
  return Buffer.byteLength(JSON.stringify(metadata)) + 28 <= MAX_METADATA_RESPONSE;
}
const MAX_AGE = 30_000;
export type ArchiveCredentialSource = string | (() => Promise<string | undefined>);
export function archiveCredentialFile(path: string): () => Promise<string | undefined> {
  return async () => {
    try {
      const value = await readFile(path, "utf8");
      return Buffer.byteLength(value) >= 32 && Buffer.byteLength(value) <= 1024 ? value : undefined;
    } catch {
      return undefined;
    }
  };
}
async function credential(source: ArchiveCredentialSource): Promise<string> {
  const value = typeof source === "string" ? source : await source();
  if (!value || Buffer.byteLength(value) < 32 || Buffer.byteLength(value) > 1024) {
    return archiveUnavailable();
  }
  return value;
}
const key = (secret: string) => {
  if (Buffer.byteLength(secret) < 32) {
    throw new Error("The archive read credential must contain at least 32 bytes.");
  }
  return createHash("sha256").update("oce-audit-archive-read-v1\0").update(secret).digest();
};
function seal(secret: string, purpose: string, value: unknown): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAAD(Buffer.from(purpose));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}
function open(secret: string, purpose: string, bytes: Uint8Array): unknown {
  if (bytes.byteLength < 28) {
    throw new Error("Invalid encrypted archive request.");
  }
  const data = Buffer.from(bytes);
  const cipher = createDecipheriv("aes-256-gcm", key(secret), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(purpose));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"),
  );
}
async function bounded(stream: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) {
      throw new Error("Archive service message exceeds its limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
export function createArchiveEvidenceClient(
  url: string,
  source: ArchiveCredentialSource,
): ArchiveEvidenceClient {
  return {
    async read(request) {
      try {
        const secret = await credential(source);
        const id = randomBytes(16).toString("hex");
        const body = seal(secret, "request", { id, at: Date.now(), request });
        if (body.byteLength > MAX_REQUEST) {
          return archiveUnavailable();
        }
        const maximum = responseLimit(request);
        const response = await fetch(url, {
          method: "POST",
          body: Uint8Array.from(body).buffer,
          headers: { "content-type": "application/octet-stream" },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        if (
          !response.ok ||
          !response.body ||
          Number(response.headers.get("content-length") ?? 0) > maximum
        ) {
          return archiveUnavailable();
        }
        const value = open(secret, `response:${id}`, await bounded(response.body, maximum));
        if (
          !value ||
          typeof value !== "object" ||
          !("records" in value) ||
          !("identityCoverage" in value) ||
          typeof value.identityCoverage !== "boolean" ||
          !Array.isArray(value.records) ||
          !("descriptors" in value) ||
          !Array.isArray(value.descriptors) ||
          !("legacyDescriptorIds" in value) ||
          !Array.isArray(value.legacyDescriptorIds)
        ) {
          return archiveUnavailable();
        }
        const evidence = value as ArchiveEvidenceResponse;
        if ((!request.contentRef && evidence.protectedContent) || !metadataFits(evidence)) {
          return archiveUnavailable();
        }
        return evidence;
      } catch {
        return archiveUnavailable();
      }
    },
  };
}
export function configuredArchiveEvidenceClient(
  statusUrl: string | undefined,
  credentialPath: string | undefined,
): ArchiveEvidenceClient | undefined {
  return statusUrl && credentialPath
    ? createArchiveEvidenceClient(
        new URL(archiveEvidencePath, statusUrl).href,
        archiveCredentialFile(credentialPath),
      )
    : undefined;
}
export function createArchiveEvidenceHandler(
  reader: ReturnType<typeof createArchiveReader>,
  locationId: string,
  source: ArchiveCredentialSource,
) {
  const seen = new Map<string, number>();
  let active = 0;
  return async (request: IncomingMessage, reply: ServerResponse): Promise<void> => {
    if (request.method !== "POST" || request.url !== archiveEvidencePath || active >= 4) {
      reply.writeHead(404).end();
      return;
    }
    active++;
    try {
      const secret = await credential(source);
      const value = open(secret, "request", await bounded(request, MAX_REQUEST)) as {
        id?: unknown;
        at?: unknown;
        request?: unknown;
      };
      const now = Date.now();
      for (const [id, at] of seen) {
        if (now - at > MAX_AGE) {
          seen.delete(id);
        }
      }
      if (
        typeof value.id !== "string" ||
        !/^[a-f0-9]{32}$/u.test(value.id) ||
        typeof value.at !== "number" ||
        Math.abs(now - value.at) > MAX_AGE ||
        seen.has(value.id) ||
        seen.size >= 4096
      ) {
        throw new Error("Invalid archive request identity.");
      }
      seen.set(value.id, now);
      const records = await readArchiveEvidence(
        reader,
        locationId,
        value.request as ArchiveEvidenceRequest,
      );
      if (!metadataFits(records)) {
        throw new Error("Archive metadata response exceeds its limit.");
      }
      const body = seal(secret, `response:${value.id}`, records);
      if (body.byteLength > responseLimit(value.request as ArchiveEvidenceRequest)) {
        throw new Error("Archive response exceeds its limit.");
      }
      reply
        .writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "content-length": body.byteLength,
        })
        .end(body);
    } catch {
      reply.writeHead(503, { "cache-control": "no-store" }).end();
    } finally {
      active--;
    }
  };
}
