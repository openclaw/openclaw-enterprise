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
  marketplaceIndex,
  marketplacePackageRoots,
  packPluginArchive,
  safePath,
  type GithubEntry,
} from "./import-package.ts";

const MiB = 1024 * 1024;
export const maxDownloadBytes = 64 * MiB;
export const maxInflatedBytes = 128 * MiB;
const maxPackageBytes = 32 * MiB;
const maxEntries = 16_384;

interface Selection {
  readonly marketplaceEntries?: readonly string[];
  readonly listOnly?: boolean;
  readonly indexPath?: string;
  readonly root?: string;
  readonly child?: { source: GithubEntry; marketplace: string; budget: { remaining: number } };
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

type PackageFile = { bytes: Buffer; executable: boolean };

function packageReader(
  files: ReadonlyMap<string, PackageFile>,
  indexPath: string,
  entries: ReadonlyMap<string, string | PluginPackageInspectionError>,
  oversized: readonly string[],
) {
  // Keep each file once. Count overlapping sources and aliases on every use so a
  // small index cannot multiply the work of packing and inspecting a large tree.
  let remaining = maxInflatedBytes;
  return async (name = "") => {
    const root = entries.get(name) ?? invalid("The marketplace entry was not selected.");
    if (root instanceof PluginPackageInspectionError) {
      throw root;
    }
    if (oversized.some((path) => path.startsWith(root))) {
      invalid("The selected GitHub package exceeds the archive file size limit.");
    }
    const selected = new Map<string, PackageFile>();
    let bytes = 0;
    for (const [path, file] of files) {
      if (path === indexPath || path.startsWith(root)) {
        selected.set(path, file);
        bytes += 512 + Math.ceil(file.bytes.length / 512) * 512;
      }
    }
    if (selected.size === 1) {
      invalid("The marketplace package directory is missing from this archive.");
    }
    if (bytes > maxPackageBytes) {
      invalid("The selected GitHub package exceeds the archive file size limit.");
    }
    if (bytes > remaining) {
      invalid("The selected GitHub packages exceed 128 MiB when unpacked.");
    }
    remaining -= bytes;
    return packPluginArchive(selected);
  };
}

async function selectFiles(
  tar: Extract,
  {
    listOnly,
    marketplaceEntries,
    indexPath: requestedIndex,
    child,
    root = child?.source.root ?? "",
  }: Selection,
  knownRoots?: readonly string[],
) {
  const files = new Map<string, PackageFile>();
  const oversized: string[] = [];
  const beforeIndex: string[] = [];
  const paths = new Set<string>();
  const directories = new Set<string>();
  let indexPath: string | undefined;
  const entries = new Map<string, string | PluginPackageInspectionError>();
  const external = new Map<string, GithubEntry>();
  const batch = (marketplaceEntries?.length ?? 0) > 1;
  let packageRoots = marketplaceEntries ? knownRoots : [""];
  let retryRoots: readonly string[] | undefined;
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
    const relative = full.slice(wrapper.length + 1);
    paths.add(full);
    if (!relative.startsWith(root)) {
      stream.resume();
      continue;
    }
    const path = relative.slice(root.length);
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
    const isMarketplaceIndex = !child && MARKETPLACE_INDEX_PATHS.includes(path);
    const index = requestedIndex !== undefined ? path === requestedIndex : isMarketplaceIndex;
    const skipOtherIndex = requestedIndex !== undefined && isMarketplaceIndex && !index;
    const keep =
      !skipOtherIndex &&
      (listOnly
        ? PLUGIN_MANIFEST_PATHS.some(
            (manifest) => path === manifest || path.endsWith("/" + manifest),
          )
        : packageRoots?.some((root) => path.startsWith(root)));
    if (!index && !keep) {
      if (!packageRoots && !skipOtherIndex) {
        beforeIndex.push(path);
      }
      stream.resume();
      continue;
    }
    retained += size;
    if (size > PLUGIN_ARCHIVE_MAX_BYTES || (!batch && retained > maxPackageBytes)) {
      if (marketplaceEntries && !index) {
        oversized.push(path);
        stream.resume();
        continue;
      }
      invalid("The selected GitHub package exceeds the archive file size limit.");
    }
    const bytes = await buffer(stream);
    // Child content lives below the selected package root, never at the index path.
    files.set(child ? "package/" + path : path, {
      bytes,
      executable: (mode & 0o111) !== 0,
    });
    if (index) {
      if (indexPath) {
        invalid("Supply one marketplace index for the selected entry.");
      }
      indexPath = path;
      if (marketplaceEntries) {
        const { select } = marketplaceIndex(path, bytes);
        const selected = new Set<string>();
        for (const name of marketplaceEntries) {
          try {
            const { dir, remote } = select(name, true);
            if (remote) {
              external.set(name, remote);
              continue;
            }
            entries.set(name, dir);
            selected.add(dir);
          } catch (error) {
            if (!(error instanceof PluginPackageInspectionError)) {
              throw error;
            }
            entries.set(name, error);
          }
        }
        packageRoots = [...selected];
        if (
          knownRoots &&
          (selected.size !== knownRoots.length || knownRoots.some((root) => !selected.has(root)))
        ) {
          invalid("The GitHub marketplace changed while reading the selected entry.");
        }
        if (packageRoots.some((root) => beforeIndex.some((file) => file.startsWith(root)))) {
          retryRoots = packageRoots;
          packageRoots = [];
        }
      }
    }
  }
  if ((child || root) && !files.size && !retryRoots) {
    invalid("The selected package directory is missing from the referenced repository.");
  }
  if (child) {
    // Keep the original marketplace metadata and bind the reviewed archive to both commits.
    // A child is a package only. Its own marketplace declarations are never resolved.
    return {
      packChild(commit: string) {
        const { source, marketplace } = child;
        const index = {
          marketplace,
          repository: source.slug,
          commit,
          plugins: [{ ...source.entry, source: "./package" }],
        };
        files.set(source.indexPath, {
          bytes: Buffer.from(JSON.stringify(index)),
          executable: false,
        });
        return packPluginArchive(files);
      },
    };
  }
  if (requestedIndex !== undefined && indexPath !== requestedIndex) {
    invalid("The linked marketplace index is missing from this repository.");
  }
  if (retryRoots) {
    return { retryRoots };
  }
  if (marketplaceEntries) {
    if (!indexPath) {
      invalid("Supply a marketplace index for the selected entry.");
    }
    return { archive: packageReader(files, indexPath, entries, oversized), external };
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
  return { archive: () => packPluginArchive(files, roots) };
}

export async function readGithubSnapshot(
  response: IncomingMessage,
  selection: Selection,
  pin?: string,
  knownRoots?: readonly string[],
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
      if (selection.child) {
        selection.child.budget.remaining -= chunk.length;
      }
      if (total > maxInflatedBytes || (selection.child && selection.child.budget.remaining < 0)) {
        invalid("The GitHub archive exceeds 128 MiB when unpacked.");
      }
      yield chunk;
    }
  }
  const tar = extract();
  let selected: Awaited<ReturnType<typeof selectFiles>>;
  try {
    [selected] = await Promise.all([
      selectFiles(tar, selection, knownRoots),
      pipeline(response, boundedDownload, createGunzip(), boundedTar, tar),
    ]);
  } finally {
    response.destroy();
    tar.destroy();
  }
  if (!commit) {
    invalid("GitHub returned a missing or mismatched commit SHA.");
  }
  if (selected.packChild) {
    return { commit, archive: selected.packChild.bind(null, commit) };
  }
  return { commit, ...selected };
}
