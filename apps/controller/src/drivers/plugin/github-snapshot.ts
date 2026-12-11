import type { IncomingMessage } from "node:http";
import { posix } from "node:path";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract, type Extract } from "tar-stream";
import { PluginPackageInspectionError } from "@openclaw-enterprise/contracts";
import {
  MARKETPLACE_INDEX_PATHS,
  PLUGIN_ARCHIVE_MAX_BYTES,
  PLUGIN_MANIFEST_PATHS,
  marketplacePackageRoot,
  marketplacePackageRoots,
  packPluginArchive,
  safePath,
} from "./import-package.ts";

const MiB = 1024 * 1024;
export const maxDownloadBytes = 64 * MiB;
const maxInflatedBytes = 128 * MiB;
const maxEntries = 16_384;

interface Selection {
  readonly marketplaceEntry?: string;
  readonly listOnly?: boolean;
  readonly indexPath?: string;
}

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
}

// Git writes the exact commit in the first global PAX header (git get-tar-commit-id).
// Read only its two blocks. tar-stream validates the checksum and parses the same bytes.
function gitCommit(header: Buffer, pin?: string) {
  const size = header.toString("latin1", 124, 136).replace(/[\0 ]+$/u, "");
  const commit = /^52 comment=([a-f0-9]{40})\n$/.exec(header.toString("latin1", 512, 564))?.[1];
  if (header[156] !== 0x67 || !/^0*64$/u.test(size) || !commit || (pin && commit !== pin)) {
    invalid("GitHub returned a missing or mismatched commit SHA.");
  }
  return commit;
}

async function* boundedDownload(source: AsyncIterable<Buffer>) {
  let total = 0;
  for await (const chunk of source) {
    total += chunk.length;
    if (total > maxDownloadBytes) {
      invalid("The GitHub archive exceeds the 64 MiB download limit.");
    }
    yield chunk;
  }
}

async function selectFiles(
  tar: Extract,
  { listOnly, marketplaceEntry, indexPath: requestedIndex }: Selection,
  knownRoot?: string,
) {
  const files = new Map<string, { bytes: Buffer; executable: boolean }>();
  const paths = new Set<string>();
  const directories = new Set<string>();
  let indexPath: string | undefined;
  let packageRoot = marketplaceEntry ? knownRoot : "";
  let retryRoot: string | undefined;
  let wrapper: string | undefined;
  let retained = 0;
  for await (const stream of tar) {
    const { name, type, mode, size } = stream.header;
    if (paths.size >= maxEntries || !Number.isSafeInteger(size) || size < 0) {
      invalid("The GitHub archive exceeds the entry or file size limit.");
    }
    const full = safePath(name);
    if (paths.has(full) || (full !== name && !(type === "directory" && full + "/" === name))) {
      invalid("The GitHub archive contains duplicate or ambiguous paths.");
    }
    wrapper ??= full.split("/")[0]!;
    if (!full.startsWith(wrapper + "/") && !(type === "directory" && full === wrapper)) {
      invalid("The GitHub archive must have a single root directory.");
    }
    const path = full.slice(wrapper.length + 1);
    paths.add(full);
    if (type === "directory" && size === 0) {
      directories.add(path);
      stream.resume();
      continue;
    }
    if (type !== "file") {
      invalid("The GitHub archive contains a link or a special file.");
    }
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
      directories.add(dir);
    }
    const isMarketplaceIndex = MARKETPLACE_INDEX_PATHS.includes(path);
    const index = requestedIndex !== undefined ? path === requestedIndex : isMarketplaceIndex;
    const skipOtherIndex = requestedIndex !== undefined && isMarketplaceIndex && !index;
    const keep =
      !skipOtherIndex &&
      (listOnly
        ? PLUGIN_MANIFEST_PATHS.some(
            (manifest) => path === manifest || path.endsWith("/" + manifest),
          )
        : packageRoot !== undefined && path.startsWith(packageRoot));
    if (!index && !keep) {
      stream.resume();
      continue;
    }
    retained += size;
    if (size > PLUGIN_ARCHIVE_MAX_BYTES || retained > 32 * MiB) {
      invalid("The selected GitHub package exceeds the archive file size limit.");
    }
    const bytes = await buffer(stream);
    files.set(path, { bytes, executable: (mode & 0o111) !== 0 });
    if (index) {
      if (indexPath) {
        invalid("Supply one marketplace index for the selected entry.");
      }
      indexPath = path;
      if (marketplaceEntry) {
        packageRoot = marketplacePackageRoot(path, bytes, marketplaceEntry);
        if (knownRoot !== undefined && packageRoot !== knownRoot) {
          invalid("The GitHub marketplace changed while reading the selected entry.");
        }
        if (
          knownRoot === undefined &&
          [...paths].some((item) => {
            const prior = item.slice(wrapper!.length + 1);
            return (
              prior !== path &&
              !directories.has(prior) &&
              !(requestedIndex !== undefined && MARKETPLACE_INDEX_PATHS.includes(prior)) &&
              prior.startsWith(packageRoot!)
            );
          })
        ) {
          retryRoot = packageRoot;
        }
      }
    }
  }
  if (requestedIndex !== undefined && indexPath !== requestedIndex) {
    invalid("The linked marketplace index is missing from this repository.");
  }
  if (marketplaceEntry !== undefined && !indexPath) {
    invalid("Supply a marketplace index for the selected entry.");
  }
  if (retryRoot !== undefined) {
    return { retryRoot };
  }
  // Preserve actual local directories for Claude entries that omit a manifest, even
  // when preview metadata has filtered out every other file under that directory.
  const roots = new Set<string>();
  if (listOnly && indexPath) {
    const sources = marketplacePackageRoots(indexPath, files.get(indexPath)!.bytes);
    const allowed = new Set([indexPath]);
    for (const source of sources) {
      for (const manifest of PLUGIN_MANIFEST_PATHS) {
        allowed.add(source + manifest);
      }
      const dir = source.slice(0, -1);
      if (dir && directories.has(dir)) {
        roots.add(dir);
      }
    }
    for (const path of files.keys()) {
      if (!allowed.has(path)) {
        files.delete(path);
      }
    }
  }
  return { files, roots };
}

export async function readGithubSnapshot(
  response: IncomingMessage,
  selection: Selection,
  pin?: string,
  knownRoot?: string,
) {
  const header = Buffer.alloc(1024);
  let commit: string | undefined;
  async function* boundedTar(source: AsyncIterable<Buffer>) {
    let total = 0;
    for await (const chunk of source) {
      if (total < header.length) {
        chunk.copy(header, total);
        if (total + chunk.length >= header.length) {
          commit = gitCommit(header, pin);
        }
      }
      total += chunk.length;
      if (total > maxInflatedBytes) {
        invalid("The GitHub archive exceeds 128 MiB when unpacked.");
      }
      yield chunk;
    }
  }
  const tar = extract();
  let selected: Awaited<ReturnType<typeof selectFiles>>;
  try {
    [selected] = await Promise.all([
      selectFiles(tar, selection, knownRoot),
      pipeline(response, boundedDownload, createGunzip(), boundedTar, tar),
    ]);
  } finally {
    response.destroy();
    tar.destroy();
  }
  if (!commit) {
    invalid("GitHub returned a missing or mismatched commit SHA.");
  }
  if (selected.retryRoot !== undefined) {
    return { commit, retryRoot: selected.retryRoot };
  }
  return { commit, archive: await packPluginArchive(selected.files, selected.roots) };
}
