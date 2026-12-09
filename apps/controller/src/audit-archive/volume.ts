import { opendir, unlink } from "node:fs/promises";
import { join } from "node:path";

const scratch = /^\.oce-archive-(?:write|probe)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

// Only the writer reaps scratch files left by an interrupted write or probe.
// A published hard link survives deletion of its temporary name.
export async function removeArchiveScratch(directory: string) {
  for await (const entry of await opendir(directory)) {
    if (entry.isFile() && scratch.test(entry.name)) {
      await unlink(join(directory, entry.name));
    }
  }
}
