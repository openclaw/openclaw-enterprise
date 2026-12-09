import { randomUUID } from "node:crypto";
import { constants, type BigIntStatsFs } from "node:fs";
import { link, lstat, mkdir, open, readdir, statfs, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

export type ArchiveLocations = Readonly<Record<string, string>>;
export type ArchiveAvailabilityState =
  "available" | "missing" | "read_only" | "full" | "unavailable";
export interface ArchiveAvailability {
  readonly state: ArchiveAvailabilityState;
  readonly locationId: string;
  readonly availableBytes: number | null;
  readonly totalBytes: number | null;
  /** Allocated blocks on the containing filesystem, not bytes owned by the archive. */
  readonly usedBytes: number | null;
}

/** Measured summary supplied by the State archive job owner; unknown until a job exists. */
export interface ArchiveProgress {
  readonly scope: "archive_worker_process";
  readonly pendingEvents: number;
  readonly oldestPendingAt: string | null;
  readonly completedEvents: number;
  readonly lastFailureAt: string | null;
  readonly reasonCode: string | null;
}

const locationPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const segmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const ARCHIVE_MIN_FREE_BYTES = 16 * 1024 * 1024;
const MIN_FREE_INODES = 256n;
const RESERVE_PERCENT = 5n;

export function validArchiveLocationId(id: string): boolean {
  return locationPattern.test(id);
}

function validateKey(key: string): string[] {
  const parts = key.split("/");
  if (key.length > 1024 || parts.some((part) => !segmentPattern.test(part))) {
    throw new TypeError("Archive keys must contain validated relative path segments.");
  }
  return parts;
}

function locationsFrom(input: ArchiveLocations): Map<string, string> {
  const entries = Object.entries(input);
  if (
    entries.length === 0 ||
    entries.some(([id, directory]) => !validArchiveLocationId(id) || !isAbsolute(directory))
  ) {
    throw new TypeError("Archive locations require valid IDs and absolute private directories.");
  }
  return new Map(entries);
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function directoryAt(path: string): Promise<void> {
  const record = await lstat(path);
  if (!record.isDirectory() || record.isSymbolicLink()) {
    throw new Error("Archive directory is not a private directory.");
  }
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function stateOf(error: unknown): ArchiveAvailabilityState {
  switch (codeOf(error)) {
    case "ENOENT":
      return "missing";
    case "EROFS":
    case "EACCES":
    case "EPERM":
      return "read_only";
    case "ENOSPC":
    case "EDQUOT":
      return "full";
    default:
      return "unavailable";
  }
}

function safeBytes(value: bigint): number | null {
  if (value < 0n) {
    return 0;
  }
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

// Sample the containing filesystem, including interrupted writes and every retained
// generation. Allow for a temporary inode, missing ancestors and directory growth.
// This is admission control for the single writer, not a reservation against other users.
function hasWriteRoom(stats: BigIntStatsFs, bytes: number, entries: number): boolean {
  if (stats.bsize <= 0n || stats.blocks <= 0n) {
    return false;
  }
  const inodes = BigInt(entries);
  const dataBlocks = (BigInt(bytes) + stats.bsize - 1n) / stats.bsize;
  const freeBlocks = stats.bavail - dataBlocks - 2n * inodes;
  const freeInodes = stats.ffree - inodes;
  return (
    freeBlocks * stats.bsize >= BigInt(ARCHIVE_MIN_FREE_BYTES) &&
    freeBlocks * 100n >= stats.blocks * RESERVE_PERCENT &&
    // btrfs and other filesystems without a fixed inode table report zero inodes.
    (stats.files === 0n ||
      (freeInodes >= MIN_FREE_INODES && freeInodes * 100n >= stats.files * RESERVE_PERCENT))
  );
}

function storage(input: ArchiveLocations) {
  const locations = locationsFrom(input);
  function root(id: string): string {
    const directory = locations.get(id);
    if (directory === undefined) {
      throw new TypeError("Unknown archive location.");
    }
    return directory;
  }
  async function pathFor(
    id: string,
    key: string,
    writeBytes?: number,
    reserve = true,
  ): Promise<string> {
    const parts = validateKey(key);
    let current = root(id);
    await directoryAt(current);
    const writing = writeBytes !== undefined;
    const reuseOnly =
      writing &&
      reserve &&
      !hasWriteRoom(await statfs(current, { bigint: true }), writeBytes, parts.length);
    function pathError(error: unknown): never {
      if (reuseOnly && codeOf(error) === "ENOENT") {
        throw Object.assign(new Error("Archive capacity reserve reached."), { code: "ENOSPC" });
      }
      throw error;
    }
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (writing && !reuseOnly) {
        try {
          await mkdir(current, { mode: 0o700 });
        } catch (error) {
          if (codeOf(error) !== "EEXIST") {
            throw error;
          }
        }
      }
      await directoryAt(current).catch(pathError);
      if (writing) {
        // EEXIST can be a directory created immediately before a prior process crashed.
        await syncDirectory(dirname(current));
      }
    }
    const path = join(current, parts.at(-1)!);
    if (reuseOnly) {
      // The immutable file may already have been linked before a crash. Flush
      // that link and require the caller's bounded checksum readback on EEXIST.
      const record = await lstat(path).catch(pathError);
      if (!record.isFile()) {
        throw new Error("Archive destination is not a regular file.");
      }
      await syncDirectory(current);
      throw Object.assign(new Error("EEXIST: immutable archive file exists."), { code: "EEXIST" });
    }
    return path;
  }
  async function availability(id: string, writable: boolean): Promise<ArchiveAvailability> {
    const directory = root(id);
    let availableBytes: number | null = null;
    let totalBytes: number | null = null;
    let usedBytes: number | null = null;
    try {
      await directoryAt(directory);
      const stats = await statfs(directory, { bigint: true });
      availableBytes = safeBytes(stats.bavail * stats.bsize);
      totalBytes = safeBytes(stats.blocks * stats.bsize);
      usedBytes = safeBytes((stats.blocks - stats.bfree) * stats.bsize);
      if (stats.bavail <= 0n || (writable && !hasWriteRoom(stats, 1, 1))) {
        return { state: "full", locationId: id, availableBytes, totalBytes, usedBytes };
      }
      if (writable) {
        const probe = join(directory, `.oce-archive-probe-${randomUUID()}`);
        const file = await open(
          probe,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await file.writeFile("1");
          await file.sync();
        } finally {
          await file.close();
          await unlink(probe);
        }
      }
      return { state: "available", locationId: id, availableBytes, totalBytes, usedBytes };
    } catch (error) {
      return { state: stateOf(error), locationId: id, availableBytes, totalBytes, usedBytes };
    }
  }
  async function read(id: string, key: string, maximumBytes: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) {
      throw new TypeError("Archive reads require a positive byte limit.");
    }
    const path = await pathFor(id, key);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const record = await file.stat();
      if (!record.isFile() || record.size > maximumBytes) {
        throw new Error("Archive file is not a bounded regular file.");
      }
      const bytes = Buffer.alloc(record.size);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await file.read(bytes, offset, bytes.length - offset, offset);
        if (result.bytesRead === 0) {
          throw new Error("Archive file changed while reading.");
        }
        offset += result.bytesRead;
      }
      if ((await file.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0) {
        throw new Error("Archive file changed while reading.");
      }
      return bytes;
    } finally {
      await file.close();
    }
  }
  return { root, pathFor, availability, read };
}

export function createArchiveReader(locations: ArchiveLocations) {
  const backend = storage(locations);
  return Object.freeze({
    read: backend.read,
    availability: (id: string) => backend.availability(id, false),
  });
}

export function createArchiveWriter(locations: ArchiveLocations) {
  const backend = storage(locations);
  return Object.freeze({
    read: backend.read,
    availability: (id: string) => backend.availability(id, true),
    /** Remove one file that State no longer references. A missing file is already removed. */
    async remove(id: string, key: string): Promise<void> {
      const path = await backend.pathFor(id, key).catch((error) => {
        if (codeOf(error) === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (path === undefined) {
        return;
      }
      try {
        await unlink(path);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") {
          throw error;
        }
      }
      await syncDirectory(dirname(path));
    },
    /** Whether a directory holds no entry. A missing directory is empty. */
    async empty(id: string, key: string): Promise<boolean> {
      const path = await backend.pathFor(id, key);
      try {
        await directoryAt(path);
      } catch (error) {
        if (codeOf(error) === "ENOENT") {
          return true;
        }
        throw error;
      }
      return (await readdir(path)).length === 0;
    },
    /**
     * Publish one synced file under a new key. A replacement for a file that is about to be
     * removed may use the capacity reserve, because it returns more space than it takes.
     */
    async writeImmutable(
      id: string,
      key: string,
      bytes: Uint8Array,
      replacement = false,
    ): Promise<void> {
      const path = await backend.pathFor(id, key, bytes.byteLength, !replacement);
      const parent = dirname(path);
      const temporary = join(backend.root(id), `.oce-archive-write-${randomUUID()}`);
      const file = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        // A hard link publishes the fully synced inode atomically and refuses an existing key.
        try {
          await link(temporary, path);
        } catch (error) {
          if (codeOf(error) === "EEXIST") {
            // A prior process may have linked its synced inode but died before syncing this directory.
            await syncDirectory(parent);
          }
          throw error;
        }
        await syncDirectory(parent);
      } finally {
        await unlink(temporary);
        await syncDirectory(backend.root(id));
      }
    },
  });
}
