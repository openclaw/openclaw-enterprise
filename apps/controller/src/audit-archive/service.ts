import { createServer, type Server } from "node:http";
import {
  createArchiveReader,
  createArchiveWriter,
  validArchiveLocationId,
  type ArchiveAvailability,
  type ArchiveProgress,
} from "@openclaw-enterprise/occ";
import {
  archiveEvidencePath,
  createArchiveEvidenceHandler,
  type ArchiveCredentialSource,
} from "./evidence.ts";

const statusPath = "/internal/audit-archive/status";

export interface ArchiveServiceOptions {
  readonly role: "reader" | "writer";
  readonly directory: string;
  readonly locationId: string;
  readonly host: string;
  readonly port: number;
  readonly writerStatusUrl?: string;
  readonly readCredential?: ArchiveCredentialSource;
  /** A bounded, already measured State job snapshot; never perform I/O in this callback. */
  readonly progress?: () => ArchiveProgress | null;
}

export type ArchiveServiceStatus = ArchiveAvailability & {
  readonly progress: ArchiveProgress | null;
};

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validBytes = (value: unknown): value is number | null => value === null || count(value);
const timestamp = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value);

function safeProgress(value: unknown): ArchiveProgress | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const v = value as Record<string, unknown>;
  if (
    v.scope !== "archive_worker_process" ||
    !count(v.pendingEvents) ||
    !count(v.completedEvents) ||
    !timestamp(v.oldestPendingAt) ||
    !timestamp(v.lastFailureAt) ||
    (v.pendingEvents === 0 && v.oldestPendingAt !== null) ||
    !(
      v.reasonCode === null ||
      (typeof v.reasonCode === "string" && /^AUDIT_[A-Z0-9_]{1,58}$/u.test(v.reasonCode))
    )
  ) {
    return null;
  }
  return {
    scope: v.scope,
    pendingEvents: v.pendingEvents,
    oldestPendingAt: v.oldestPendingAt,
    completedEvents: v.completedEvents,
    lastFailureAt: v.lastFailureAt,
    reasonCode: v.reasonCode as string | null,
  };
}

export function unavailableArchive(locationId: string): ArchiveServiceStatus {
  return {
    state: "unavailable",
    locationId,
    availableBytes: null,
    totalBytes: null,
    usedBytes: null,
    progress: null,
  };
}

export async function fetchArchiveStatus(
  url: string,
  locationId: string,
): Promise<ArchiveServiceStatus> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(750), redirect: "error" });
    if (!response.ok || Number(response.headers.get("content-length") ?? 0) > 2048) {
      return unavailableArchive(locationId);
    }
    if (response.body === null) {
      return unavailableArchive(locationId);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 2048) {
        return unavailableArchive(locationId);
      }
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      !("state" in value) ||
      typeof value.state !== "string" ||
      !["available", "missing", "read_only", "full", "unavailable"].includes(value.state) ||
      !("locationId" in value) ||
      value.locationId !== locationId ||
      !("availableBytes" in value) ||
      !("totalBytes" in value)
    ) {
      return unavailableArchive(locationId);
    }
    const { availableBytes, totalBytes } = value;
    const usedBytes = "usedBytes" in value ? value.usedBytes : null;
    const rawProgress = "progress" in value ? value.progress : null;
    const progress = safeProgress(rawProgress);
    if (
      !validBytes(availableBytes) ||
      !validBytes(totalBytes) ||
      !validBytes(usedBytes) ||
      // Known counts must fit the filesystem. Reserved blocks can leave space unaccounted for.
      (totalBytes !== null && (usedBytes ?? 0) > totalBytes - (availableBytes ?? 0)) ||
      (rawProgress !== null && progress === null)
    ) {
      return unavailableArchive(locationId);
    }
    return {
      state: value.state as ArchiveAvailability["state"],
      locationId,
      availableBytes,
      totalBytes,
      usedBytes,
      progress,
    };
  } catch {
    return unavailableArchive(locationId);
  }
}

export function startArchiveService(options: ArchiveServiceOptions): Promise<Server> {
  if (!validArchiveLocationId(options.locationId)) {
    throw new TypeError("Invalid archive location ID.");
  }
  const locations = { [options.locationId]: options.directory };
  const backend =
    options.role === "writer" ? createArchiveWriter(locations) : createArchiveReader(locations);
  const evidence =
    options.role === "reader" && options.readCredential
      ? createArchiveEvidenceHandler(
          createArchiveReader(locations),
          options.locationId,
          options.readCredential,
        )
      : undefined;
  const server = createServer(async (request, reply) => {
    if (request.url === archiveEvidencePath && evidence) {
      await evidence(request, reply);
      return;
    }
    if (request.method !== "GET" || request.url !== statusPath) {
      reply.writeHead(404).end();
      return;
    }
    let status: ArchiveServiceStatus = {
      ...(await backend.availability(options.locationId)),
      progress: null,
    };
    if (options.role === "writer" && options.progress) {
      try {
        status = { ...status, progress: safeProgress(options.progress()) };
      } catch {
        /* Status remains independent of job reporting. */
      }
    }
    if (options.role === "reader") {
      const writer =
        options.writerStatusUrl === undefined
          ? unavailableArchive(options.locationId)
          : await fetchArchiveStatus(options.writerStatusUrl, options.locationId);
      status =
        writer.state === "unavailable" || status.state === "available"
          ? writer
          : { ...status, progress: writer.progress };
    }
    reply
      .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify(status));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
