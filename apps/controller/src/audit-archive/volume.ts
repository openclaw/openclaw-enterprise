import { opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createArchiveWriter } from "@openclaw-enterprise/occ";

const identityKey = "archive-identity.json";
const scratch = /^\.oce-archive-(?:write|probe)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

// Only the writer may initialize a volume or reap scratch files. Kubernetes
// runs one Pod of the StatefulSet identity at a time, and the volume is
// ReadWriteOnce. A published hard link survives deletion of its temporary name.
export async function prepareArchiveVolume(
  directory: string,
  locationId: string,
  owner: string | undefined,
) {
  if (!owner) {
    throw new Error("Archive storage requires a volume owner.");
  }
  const writer = createArchiveWriter({ [locationId]: directory });
  const identity = Buffer.from(JSON.stringify({ owner, locationId }));
  try {
    const stored = await writer.read(locationId, identityKey, 1024);
    if (!identity.equals(stored)) {
      throw new Error("Archive volume belongs to a different owner or location.");
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    // Prove the whole disk is safe to initialize before modifying any entry.
    for await (const entry of await opendir(directory)) {
      if (
        (entry.isFile() && scratch.test(entry.name)) ||
        (entry.isDirectory() && entry.name === "lost+found")
      ) {
        continue;
      }
      throw new Error(
        "Refusing to initialize a nonempty archive volume without a confirmed identity.",
        { cause: error },
      );
    }
    await writer.writeImmutable(locationId, identityKey, identity);
  }
  for await (const entry of await opendir(directory)) {
    if (entry.isFile() && scratch.test(entry.name)) {
      await unlink(join(directory, entry.name));
    }
  }
}
