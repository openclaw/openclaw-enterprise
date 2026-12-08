import { createServer, type Server } from "node:http";
import {
  createArchiveReader,
  createArchiveWriter,
  validArchiveLocationId,
  type ArchiveAvailability,
} from "@openclaw-enterprise/occ";

const statusPath = "/internal/audit-archive/status";

export interface ArchiveServiceOptions {
  readonly role: "reader" | "writer";
  readonly directory: string;
  readonly locationId: string;
  readonly host: string;
  readonly port: number;
  readonly writerStatusUrl?: string;
}

export function unavailableArchive(locationId: string): ArchiveAvailability {
  return { state: "unavailable", locationId, availableBytes: null, totalBytes: null };
}

export async function fetchArchiveStatus(
  url: string,
  locationId: string,
): Promise<ArchiveAvailability> {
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
    const validBytes = (bytes: unknown) =>
      bytes === null || (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0);
    if (!validBytes(value.availableBytes) || !validBytes(value.totalBytes)) {
      return unavailableArchive(locationId);
    }
    return {
      state: value.state as ArchiveAvailability["state"],
      locationId,
      availableBytes: value.availableBytes as number | null,
      totalBytes: value.totalBytes as number | null,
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
  const server = createServer(async (request, reply) => {
    if (request.method !== "GET" || request.url !== statusPath) {
      reply.writeHead(404).end();
      return;
    }
    let status = await backend.availability(options.locationId);
    if (options.role === "reader") {
      const writer =
        options.writerStatusUrl === undefined
          ? unavailableArchive(options.locationId)
          : await fetchArchiveStatus(options.writerStatusUrl, options.locationId);
      status = writer.state === "unavailable" || status.state === "available" ? writer : status;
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
