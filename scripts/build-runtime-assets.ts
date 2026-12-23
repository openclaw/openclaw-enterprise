// Assemble the pinned upstream distribution without an intermediate compressed archive.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readOpenclawSource } from "./lib/openclaw-source.ts";

interface AppliedPatch {
  file: string;
  sha256: string;
  field?: string;
}

type RuntimeAsset =
  { path: string; link: string } | { path: string; size: number; mode: number; sha256: string };

// deploy/runtime/Dockerfile owns the list of OpenClaw plugins that the runtime builds and ships
// (ARG OPENCLAW_PLUGINS); packaging reads the same build argument.
function selectedPlugins(): string[] {
  const plugins = process.env.OPENCLAW_PLUGINS?.split(",").filter(Boolean) ?? [];
  if (plugins.length === 0) {
    throw new Error("Runtime packaging requires OPENCLAW_PLUGINS");
  }
  return plugins;
}

// Every OpenClaw patch deploy/runtime/Dockerfile applies, in order, as provenance records it under
// `patches` (finding 2290). runtime-assets.test.ts checks this list against the Dockerfile.
// `field` keeps the per-patch provenance names that existed before `patches`.
const appliedPatches: readonly AppliedPatch[] = [
  {
    file: "openclaw-codex-read-only-paths.patch",
    sha256: "c2e477ff0acacad2bacac966516d4b36d784caf4624df85a316465ff489bc30f",
    field: "openclawBridgePatchSha256",
  },
  {
    file: "openclaw-codex-full-access-profile.patch",
    sha256: "ef0f4c95a58df3ad3c028ca803b067a017f61f993f79a0e00837a471fdc26fe2",
  },
  {
    file: "stock-codex-0.164.0-dependency-pin.patch",
    sha256: "d841a2acb2501b17eaeb3241dc05f89c7dd74c518bb6370f9fa0ea14df0baa9a",
  },
  {
    file: "openclaw-node-setup-renewal.patch",
    sha256: "d333da824bf07ff32653d09f10c8ce41e3d66b5239740b16b359076040ac017f",
  },
  {
    file: "openclaw-planned-completion.patch",
    sha256: "ca51b94d2c259cb78492c6f379675a564a6efd7f9dd6a19b52c1d482a95247d2",
  },
  {
    file: "openclaw-http-chat-input.patch",
    sha256: "d281f5796e06e19393b8f5b81ded203a23b2db7c504760f09c480b2ce02add29",
  },
  {
    file: "openclaw-worker-fallback-checkpoint.patch",
    sha256: "9c200a675b2ecfda384100892b544cf3dc76a7a7b93585122b71912af569f5d8",
  },
];
const runtimePaths = new Set([
  "dist",
  "node_modules",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "patches",
  "scripts",
  "extensions",
  "skills",
  "docs",
  "LICENSE",
  "README.md",
  "THIRD_PARTY_NOTICES.md",
]);
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const codexPlatformByArchitecture = {
  x64: {
    targetArch: "amd64",
    packageName: "@openai/codex-linux-x64",
    packageDirectory: "codex-linux-x64",
    binaryPath: "vendor/x86_64-unknown-linux-musl/bin/codex",
  },
  arm64: {
    targetArch: "arm64",
    packageName: "@openai/codex-linux-arm64",
    packageDirectory: "codex-linux-arm64",
    binaryPath: "vendor/aarch64-unknown-linux-musl/bin/codex",
  },
};

function relativeRuntimePath(root: string, absolute: string, label: string): string {
  const path = relative(root, absolute);
  if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`${label} must live under the runtime root.`);
  }
  return path;
}

function readPnpmIntegrity(lockfile: string, packageName: string, version: string): string {
  const key = `${" ".repeat(2)}'${packageName}@${version}':`;
  const start = lockfile.indexOf(key);
  if (start === -1) {
    throw new Error(`Missing pnpm lockfile entry for ${packageName}@${version}`);
  }
  const rest = lockfile.slice(start + key.length);
  const nextPackage = rest.search(/\n {2}'[^']+@[^']+':/);
  const block = nextPackage === -1 ? rest : rest.slice(0, nextPackage);
  const integrity = block.match(/\n\s+resolution: \{integrity: ([^}]+)\}/)?.[1];
  if (!integrity) {
    throw new Error(`Missing pnpm integrity for ${packageName}@${version}`);
  }
  return integrity;
}

function isMissingPath(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonObject(path: string, bytes?: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(bytes ?? (await readFile(path, "utf8")));
  if (!isJsonObject(value)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  return value;
}

async function readPackageVersion(path: string): Promise<string> {
  const { version } = await readJsonObject(path);
  if (typeof version !== "string") {
    throw new Error(`Expected a package version in ${path}`);
  }
  return version;
}

async function readCodexRuntimeIdentity(root: string) {
  const { arch } = process;
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported Codex runtime architecture: ${arch}`);
  }
  const platform = codexPlatformByArchitecture[arch];
  const lockfile = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  const require = createRequire(join(root, "dist/extensions/codex/package.json"));
  const codexPackageJson = require.resolve("@openai/codex/package.json");
  const version = await readPackageVersion(codexPackageJson);
  const codexPackageRoot = dirname(codexPackageJson);
  const platformPackageJson = resolve(
    codexPackageRoot,
    "..",
    platform.packageDirectory,
    "package.json",
  );
  const packageVersion = await readPackageVersion(platformPackageJson);
  const installedBinary = resolve(
    codexPackageRoot,
    "..",
    platform.packageDirectory,
    platform.binaryPath,
  );
  const resolvedBinary = await realpath(installedBinary);
  return {
    source: "npm:@openai/codex",
    version,
    packageIntegrity: readPnpmIntegrity(lockfile, "@openai/codex", version),
    package: platform.packageName,
    packageVersion,
    platformPackageIntegrity: readPnpmIntegrity(lockfile, "@openai/codex", packageVersion),
    architecture: platform.targetArch,
    installedBinary: relativeRuntimePath(root, installedBinary, "Codex platform binary"),
    resolvedBinary: relativeRuntimePath(root, resolvedBinary, "Codex platform binary target"),
    binarySha256: hash(await readFile(resolvedBinary)),
  };
}

async function writeRuntimeInventory(
  root: string,
  output: string,
  { pruneSourceAssets = false } = {},
): Promise<string> {
  const inventory: RuntimeAsset[] = [];
  function walk(relative = ""): void {
    const entries = readdirSync(join(root, relative), { withFileTypes: true });
    entries.sort((left, right) => {
      if (left.name === right.name) {
        return 0;
      }
      return left.name < right.name ? -1 : 1;
    });
    for (const entry of entries) {
      const { name } = entry;
      const path = join(relative, name);
      const absolute = join(root, path);
      const sourceAsset = path.startsWith("extensions/") || path.startsWith("docs/");
      if (
        pruneSourceAssets &&
        sourceAsset &&
        (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name) ||
          name === "__tests__" ||
          (path.startsWith("docs/") && /\.(?:png|jpe?g|webp)$/i.test(name)))
      ) {
        rmSync(absolute, { recursive: true });
      } else if (entry.isSymbolicLink()) {
        inventory.push({ path, link: readlinkSync(absolute) });
      } else if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        // Refuse final-component symlinks and avoid blocking if a FIFO replaced the file.
        const fd = openSync(
          absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const info = fstatSync(fd);
          if (!info.isFile()) {
            throw new Error(`Unsupported runtime asset: ${path}`);
          }
          inventory.push({
            path,
            size: info.size,
            mode: info.mode & 0o777,
            sha256: hash(readFileSync(fd)),
          });
        } finally {
          closeSync(fd);
        }
      } else {
        throw new Error(`Unsupported runtime asset: ${path}`);
      }
    }
  }
  walk();
  await mkdir(output, { recursive: true });
  const contents = `${JSON.stringify(inventory)}\n`;
  await writeFile(join(output, "contents.json"), contents);
  return contents;
}

async function writeDependencyInputs(root: string, output: string): Promise<void> {
  const plugins = selectedPlugins();
  await mkdir(output, { recursive: true });
  for (const name of await readdir(root)) {
    if (
      ["scripts", "patches"].includes(name) ||
      ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"].includes(name) ||
      name.endsWith(".mjs")
    ) {
      await cp(join(root, name), join(output, name), { recursive: true });
    }
  }
  const selected = execFileSync(
    process.execPath,
    [
      join(root, "scripts/lib/docker-plugin-selection.mjs"),
      join(root, "extensions"),
      plugins.join(","),
      "--required-bundled",
      join(root, "package.json"),
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  await writeFile(join(output, "openclaw-workspace-plugin-dirs"), `${selected.join("\n")}\n`);
  // Upstream asset preparation builds external plugin assets before pruning.
  // Keep their build dependencies here; the production install stays selected.
  for (const dir of [
    "ui",
    "examples/ai-chat",
    "tools/solid-lint",
    ...(await readdir(join(root, "packages"))).map((name) => `packages/${name}`),
    ...(await readdir(join(root, "extensions"))).map((name) => `extensions/${name}`),
  ]) {
    try {
      const manifest = await readFile(join(root, dir, "package.json"));
      await mkdir(join(output, dir), { recursive: true });
      await writeFile(join(output, dir, "package.json"), manifest);
    } catch (error) {
      if (!isMissingPath(error)) {
        throw error;
      }
    }
  }
}

async function readDirectoryIfPresent(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if (!isMissingPath(error)) {
      throw error;
    }
    return [];
  }
}

async function pruneUnusedDependencies(root: string): Promise<void> {
  // pnpm's isolated store can retain packages belonging to omitted workspaces.
  // Follow importer-relative runtime dependencies, preserving distinct versions
  // and installed optional peers, then remove only unreachable store entries.
  const store = join(root, "node_modules/.pnpm");
  const retained = new Set<string>();
  const visited = new Set<string>();
  async function visit(importer: string, manifestBytes?: string): Promise<void> {
    const canonical = await realpath(importer);
    if (visited.has(canonical)) {
      return;
    }
    visited.add(canonical);
    const packagePath = relative(store, canonical);
    const [storeEntry] = packagePath.split(sep, 1);
    if (storeEntry !== undefined && !packagePath.startsWith("..")) {
      retained.add(storeEntry);
    }
    const { dependencies, optionalDependencies, peerDependencies } = await readJsonObject(
      join(canonical, "package.json"),
      manifestBytes,
    );
    for (const name of Object.keys({
      ...(isJsonObject(dependencies) ? dependencies : undefined),
      ...(isJsonObject(optionalDependencies) ? optionalDependencies : undefined),
      ...(isJsonObject(peerDependencies) ? peerDependencies : undefined),
    })) {
      let directory = canonical;
      while (true) {
        const candidate = join(directory, "node_modules", name);
        try {
          const manifestBytes = await readFile(join(candidate, "package.json"), "utf8");
          await visit(candidate, manifestBytes);
          break;
        } catch (error) {
          if (!isMissingPath(error)) {
            throw error;
          }
        }
        const parent = dirname(directory);
        if (parent === directory || directory === root) {
          break;
        }
        directory = parent;
      }
    }
  }
  await visit(root);
  for (const directory of ["extensions", "dist/extensions"]) {
    for (const name of await readDirectoryIfPresent(join(root, directory))) {
      const candidate = join(root, directory, name);
      try {
        const manifestBytes = await readFile(join(candidate, "package.json"), "utf8");
        await visit(candidate, manifestBytes);
      } catch (error) {
        if (!isMissingPath(error)) {
          throw error;
        }
      }
    }
  }
  for (const name of await readDirectoryIfPresent(store)) {
    // Keep pnpm metadata and the hoisted resolver directory. Removing a package
    // target does not follow or delete a retained package's symlink.
    if (name.includes("@") && !retained.has(name)) {
      await rm(join(store, name), { recursive: true });
    }
  }
}

async function packageRuntime(root: string, output: string, manifestPath: string): Promise<void> {
  const plugins = selectedPlugins();
  const source = await readOpenclawSource(manifestPath);
  if (process.env.GIT_COMMIT !== source.commit) {
    throw new Error("GIT_COMMIT must match the OpenClaw source manifest");
  }
  const { files, packageManager } = await readJsonObject(join(root, "package.json"));
  if (!Array.isArray(files)) {
    throw new Error("Expected a files array in the OpenClaw package.json");
  }
  if (packageManager !== undefined && typeof packageManager !== "string") {
    throw new Error("Expected a package manager name and version in package.json");
  }
  // Upstream declares its launcher modules in files. Add only literal root filenames.
  const publishedModules = new Set(
    files.filter(
      (name: unknown): name is string =>
        typeof name === "string" && name.endsWith(".mjs") && !/[^\w.-]/.test(name),
    ),
  );
  const rootEntries = await readdir(root, { withFileTypes: true });
  if (
    !publishedModules.has("openclaw.mjs") ||
    !rootEntries.some((entry) => entry.name === "openclaw.mjs" && entry.isFile())
  ) {
    throw new Error("Expected openclaw.mjs in the OpenClaw source root and package.json files");
  }
  // Preserve runtime templates and help text; omit upstream development/QA trees.
  for (const entry of rootEntries) {
    if (!runtimePaths.has(entry.name) && !(entry.isFile() && publishedModules.has(entry.name))) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
  for (const name of ["assets", "images", ".generated", ".i18n", "refactor", "releases"]) {
    await rm(join(root, "docs", name), { recursive: true, force: true });
  }
  await pruneUnusedDependencies(root);
  const contents = await writeRuntimeInventory(root, output, { pruneSourceAssets: true });
  await writeFile(
    join(output, "provenance.json"),
    `${JSON.stringify(
      {
        source: "https://github.com/openclaw/openclaw",
        commit: source.commit,
        sourceArchiveSha256: source.sourceArchiveSha256,
        ...Object.fromEntries(
          appliedPatches.flatMap(({ field, sha256 }) => (field ? [[field, sha256]] : [])),
        ),
        patches: Object.fromEntries(appliedPatches.map(({ file, sha256 }) => [file, sha256])),
        artifactKind: "assembled-runtime-root",
        runtimeContentsSha256: hash(contents),
        lockfileSha256: hash(await readFile(join(root, "pnpm-lock.yaml"))),
        codex: await readCodexRuntimeIdentity(root),
        packageManager,
        platform: process.platform,
        architecture: process.arch,
        plugins,
      },
      null,
      2,
    )}\n`,
  );
}

async function inventoryFinalImage(
  root: string,
  output: string,
  downloadClientSelectionPath: string,
): Promise<void> {
  const { parseRuntimeDownloadClientSelection, readRuntimeDownloadClients } =
    await import("./lib/runtime-download-clients.ts");
  const selection = parseRuntimeDownloadClientSelection(
    await readFile(downloadClientSelectionPath, "utf8"),
  );
  const downloadClients = await readRuntimeDownloadClients(selection);
  const contents = await writeRuntimeInventory(root, output);
  const provenancePath = join(output, "provenance.json");
  const provenance = await readJsonObject(provenancePath);
  provenance.runtimeContentsSha256 = hash(contents);
  provenance.codex = await readCodexRuntimeIdentity(root);
  provenance.downloadClients = downloadClients;
  await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
}

const [command, sourceRoot, output, manifestPath] = process.argv.slice(2);
const usage = "Expected inputs, package, or inventory with source root and output directory.";
if (sourceRoot === undefined || output === undefined) {
  throw new Error(usage);
}
const root = await realpath(sourceRoot);
if (command === "inputs") {
  await writeDependencyInputs(root, output);
} else if (command === "package") {
  if (!manifestPath) {
    throw new Error("Runtime packaging requires the OpenClaw source manifest path");
  }
  await packageRuntime(root, output, manifestPath);
} else if (command === "inventory") {
  if (manifestPath === undefined) {
    throw new Error("Runtime inventory requires the download client selection path");
  }
  await inventoryFinalImage(root, output, manifestPath);
} else {
  throw new Error(usage);
}
