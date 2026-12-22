/// <reference lib="es2024.string" />
import { type BigIntStats, constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "../apps/controller/node_modules/yaml/dist/index.js";
import { isRecord, prepareStockBoxTransition } from "./lib/stock-box-transition.ts";
import { renderInstallationProfile } from "./render-installation-profile.ts";

const usage =
  "Usage: node scripts/prepare-stock-box-transition.ts --input /private/request.json --out-dir /private/NEW";
const maxInputBytes = 16 * 1024 * 1024;

function requireCondition(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error("invalid transition input");
  }
}

function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  requireCondition(isRecord(value));
  if (keys) {
    requireCondition(
      Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    );
  }
  return value;
}

function text(value: unknown): string {
  requireCondition(typeof value === "string" && value.length > 0 && !value.includes("\0"));
  return value;
}

// JSON.parse silently keeps the last spelling of a repeated key. Check for
// duplicates in each object, including escaped spellings, before trusting pins.
function parseJson(bytes: Buffer): unknown {
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(
    json,
    (_key: string, item: unknown, context?: { source?: string }) => {
      if (typeof item === "number") {
        requireCondition(
          Number.isFinite(item) &&
            (!Number.isInteger(item) || Number.isSafeInteger(item)) &&
            (context?.source === undefined || Object.is(Number(context.source), item)),
        );
      }
      if (typeof item === "string") {
        requireCondition(item.isWellFormed());
      }
      return item;
    },
  );
  const stack: Set<string>[] = [];
  for (const token of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token[0] === "{") {
      stack.push(new Set());
    } else if (token[0] === "}") {
      stack.pop();
    } else if (token[2]) {
      const key = JSON.parse(token[1]!) as string;
      const keys = stack.at(-1)!;
      requireCondition(key.isWellFormed() && !keys.has(key));
      keys.add(key);
    }
  }
  return value;
}

// Use a private operator-owned parent, with no symlink ancestors. The operator
// must serialize writers to this directory throughout preparation and review.
function checkDirectory(info: BigIntStats, last: boolean) {
  requireCondition(info.isDirectory());
  if (last) {
    requireCondition(info.uid === BigInt(process.getuid!()) && (info.mode & 0o077n) === 0n);
  } else {
    requireCondition((info.mode & 0o022n) === 0n || (info.mode & 0o1000n) !== 0n);
  }
}

export async function checkParent(path: string) {
  const parent = dirname(resolve(path));
  const root = parse(parent).root;
  let current = root;
  let parentIdentity: string | undefined;
  for (const part of parent.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current, { bigint: true });
    checkDirectory(info, current === parent);
    parentIdentity = `${info.dev}:${info.ino}`;
  }
  requireCondition(parentIdentity !== undefined);
  return parentIdentity;
}

const readFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;

// Node has no openat. On Linux, resolve each component relative to the previous
// directory descriptor. O_PATH (not exported by node:fs) pins the final entry
// without opening a device or FIFO for I/O. Reopen only a pinned regular file.
async function readLinuxInput(file: string, parent: string, used: Set<string>) {
  const pathOnly = 0o10000000;
  const directoryFlags = pathOnly | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const parts = dirname(file).split(sep).filter(Boolean);
  requireCondition(parts.length > 0);
  let directory = await open("/", directoryFlags);
  try {
    let lastInfo: BigIntStats | undefined;
    for (const [index, part] of parts.entries()) {
      const previous = directory;
      directory = await open(`/proc/self/fd/${previous.fd}/${part}`, directoryFlags);
      await previous.close();
      lastInfo = await directory.stat({ bigint: true });
      checkDirectory(lastInfo, index === parts.length - 1);
    }
    requireCondition(lastInfo !== undefined && `${lastInfo.dev}:${lastInfo.ino}` === parent);
    const entry = await open(
      `/proc/self/fd/${directory.fd}/${basename(file)}`,
      pathOnly | constants.O_NOFOLLOW,
    );
    try {
      const expected = await entry.stat({ bigint: true });
      requireCondition(expected.isFile());
      return await readCheckedInput(
        file,
        parent,
        used,
        `/proc/self/fd/${entry.fd}`,
        readFlags,
        expected,
      );
    } finally {
      await entry.close();
    }
  } finally {
    await directory.close();
  }
}

export async function readInput(file: string, used: Set<string>) {
  const resolved = resolve(file);
  const parent = await checkParent(resolved);
  if (process.platform === "linux") {
    return readLinuxInput(resolved, parent, used);
  }
  // Avoid opening a device or FIFO for I/O. Only the descriptor checks below
  // authorize reading. The operator must still serialize directory writers.
  const expected = await lstat(resolved, { bigint: true });
  requireCondition(expected.isFile());
  return readCheckedInput(
    resolved,
    parent,
    used,
    resolved,
    readFlags | constants.O_NOFOLLOW,
    expected,
  );
}

async function readCheckedInput(
  file: string,
  parent: string,
  used: Set<string>,
  path: string,
  flags: number,
  expected: BigIntStats,
) {
  const handle = await open(path, flags);
  try {
    const info = await handle.stat({ bigint: true });
    requireCondition((await checkParent(file)) === parent);
    const entry = await lstat(file, { bigint: true });
    const identity = `${info.dev}:${info.ino}`;
    requireCondition(
      info.isFile() &&
        info.dev === expected.dev &&
        info.ino === expected.ino &&
        info.dev === entry.dev &&
        info.ino === entry.ino &&
        info.uid === BigInt(process.getuid!()) &&
        (info.mode & 0o077n) === 0n &&
        info.nlink === 1n &&
        !used.has(identity) &&
        info.size <= BigInt(maxInputBytes),
    );
    used.add(identity);
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    requireCondition(
      BigInt(bytes.length) === info.size &&
        after.ctimeNs === info.ctimeNs &&
        after.mtimeNs === info.mtimeNs,
    );
    return parseJson(bytes);
  } finally {
    await handle.close();
  }
}

// Helm drops deleted default keys from `helm get values --all`. Replaying that
// snapshot alone would restore those defaults. Use only the keys of this
// release's matching chart, never its values, to reconstruct the deletions.
// Objects merge recursively. Arrays (including maps inside them) replace.
function helmOverrides(
  defaults: Record<string, unknown>,
  effective: Record<string, unknown>,
): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>;
  Object.assign(result, effective);
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!Object.hasOwn(effective, key)) {
      result[key] = null;
      continue;
    }
    const value = effective[key];
    // A null for an existing default would already have been deleted by Helm.
    requireCondition(value !== null);
    if (isRecord(fallback)) {
      result[key] = helmOverrides(fallback, record(value));
    }
  }
  return result;
}

async function chartDefaults() {
  const path = new URL("../deploy/helm/openclaw-enterprise/values.yaml", import.meta.url);
  return record(parseYaml(await readFile(path, "utf8")));
}

async function writeJson(path: string, value: unknown) {
  // Helm accepts JSON as YAML. Escape the raw characters that its YAML reader
  // treats as line breaks, a byte-order mark or invalid input.
  const json = JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  await writeFile(path, `${json}\n`, { flag: "wx", mode: 0o600 });
}

export async function render(dir: string, stage: "bootstrap" | "bound", site: unknown) {
  const input = join(dir, `${stage}.json`);
  const outDir = join(dir, stage);
  await writeJson(input, site);
  const preflight = await renderInstallationProfile({ profile: "stock-box", input, outDir });
  requireCondition(preflight.ok);
  return readFile(join(outDir, "installation.yaml"), "utf8");
}

export function stockTenantPins(value: unknown) {
  const tenant = record(value, ["namespaceId", "namespaceName", "namespaceUid", "policyVersion"]);
  requireCondition(tenant.policyVersion === "v1.36");
  return {
    namespaceId: text(tenant.namespaceId),
    namespaceName: text(tenant.namespaceName),
    namespaceUid: text(tenant.namespaceUid),
    policyVersion: tenant.policyVersion,
  } as const;
}

export function bindStockSite(
  site: Record<string, unknown>,
  pins: ReturnType<typeof stockTenantPins>,
) {
  const stock = record(site.stockBox);
  requireCondition(stock.phase === "bootstrap" && stock.policyVersion === pins.policyVersion);
  const boundStock = { ...stock };
  delete boundStock.bootstrapNamespace;
  return { ...site, stockBox: { ...boundStock, phase: "bound", ...pins } };
}

async function run(argv: string[]) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  let stage = "arguments";
  let scratch: string | undefined;
  let createdOutDir: string | undefined;
  try {
    const { values: cli, positionals } = parseArgs({
      args: argv,
      options: {
        input: { type: "string" },
        "out-dir": { type: "string" },
      },
      allowPositionals: false,
    });
    requireCondition(positionals.length === 0 && cli.input && cli["out-dir"]);
    const requestPath = resolve(text(cli.input));
    const outDir = resolve(text(cli["out-dir"]));
    process.umask(0o077);
    stage = "output path";
    await checkParent(outDir);
    // Atomically fail if outDir already exists (even as an empty directory).
    await mkdir(outDir, { mode: 0o700 });
    createdOutDir = outDir;

    stage = "request";
    const used = new Set<string>();
    const request = record(await readInput(requestPath, used), [
      "direction",
      "bootstrapSite",
      "values",
      "secret",
      "installationId",
      "tenant",
      "predecessor",
      "successorName",
    ]);
    const direction = request.direction;
    requireCondition(direction === "bind" || direction === "unbind");
    const pins = stockTenantPins(request.tenant);
    const predecessor = record(request.predecessor, ["name", "uid", "resourceVersion", "sha256"]);
    const readRelative = (path: unknown) =>
      readInput(resolve(dirname(requestPath), text(path)), used);

    stage = "bootstrap site";
    const site = record(await readRelative(request.bootstrapSite));
    const namespace = text(record(site.controlPlane).namespace);
    const bound = bindStockSite(site, pins);
    stage = "effective values";
    const values = await readRelative(request.values);
    stage = "startup Secret";
    const secret = await readRelative(request.secret);

    stage = "render";
    scratch = await mkdtemp(join(dirname(outDir), ".stock-transition-"));
    const temp = join(scratch, "render");
    await mkdir(temp, { mode: 0o700 });
    const bootstrapInstallation = await render(temp, "bootstrap", site);
    const boundInstallation = await render(temp, "bound", bound);
    // The Installation checksum covers the runtime pair but not the controller in Helm values.
    stage = "controller image comparison";
    requireCondition(
      record(record(values).images).controller === record(site.controlPlane).controllerImage,
    );
    stage = "predecessor and transition";
    const result = prepareStockBoxTransition({
      direction,
      installationId: text(request.installationId),
      namespace,
      tenant: pins,
      predecessor: {
        name: text(predecessor.name),
        uid: text(predecessor.uid),
        resourceVersion: text(predecessor.resourceVersion),
        sha256: text(predecessor.sha256),
      },
      successorName: text(request.successorName),
      values,
      secret,
      bootstrapInstallation,
      boundInstallation,
    });

    stage = "chart defaults";
    const defaults = await chartDefaults();
    const apiValues = helmOverrides(defaults, result.apiValues);
    const workerValues = helmOverrides(defaults, result.workerValues);
    stage = "private output";
    const outputs: readonly [string, unknown][] = [
      ["successor-secret.json", result.secret],
      ["api-values.json", apiValues],
      ["worker-values.json", workerValues],
    ];
    for (const [name, content] of outputs) {
      await writeJson(join(scratch, name), content);
    }
    for (const [name] of outputs) {
      await link(join(scratch, name), join(outDir, name));
    }
    createdOutDir = undefined;
  } catch {
    // Diagnostics from the renderer, JSON decoder and OS can contain input
    // material. Report only fixed stages and instructions, even on a filesystem failure.
    process.stderr.write(`prepare-stock-box-transition: refused at ${stage}.\n`);
    if (stage === "controller image comparison") {
      process.stderr.write(
        "Verify the running release, then recapture Helm images.controller or correct controlPlane.controllerImage in a private copy of the bootstrap site.\n",
      );
    }
    if (stage === "arguments") {
      process.stderr.write(`${usage}\n`);
    }
    process.exitCode = 1;
  } finally {
    if (createdOutDir !== undefined) {
      try {
        await rm(createdOutDir, { recursive: true, force: true });
      } catch {
        process.stderr.write("prepare-stock-box-transition: private output cleanup failed.\n");
        process.exitCode = 1;
      }
    }
    if (scratch !== undefined) {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch {
        process.stderr.write("prepare-stock-box-transition: private scratch cleanup failed.\n");
        process.exitCode = 1;
      }
    }
  }
}

if (import.meta.main) {
  await run(process.argv.slice(2));
}
