/// <reference lib="es2024.string" />
import { type BigIntStats, constants, lstatSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { prepareStockBoxTransition } from "./lib/stock-box-transition.ts";
import { renderInstallationProfile } from "./render-installation-profile.ts";

const usage =
  "Usage: node scripts/prepare-stock-box-transition.ts --input /private/request.json --out-dir /private/NEW";
const maxInputBytes = 16 * 1024 * 1024;

function requireCondition(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error("invalid transition input");
  }
}

function record(value: unknown, keys?: string[]): Record<string, unknown> {
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value));
  const result = value as Record<string, unknown>;
  if (keys) {
    requireCondition(
      Object.keys(result).length === keys.length && keys.every((key) => Object.hasOwn(result, key)),
    );
  }
  return result;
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
            context?.source?.replace(/\.0+$/, "") === JSON.stringify(item),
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
  const parent = dirname(path);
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
  const parts = dirname(resolve(file)).split(sep).filter(Boolean);
  requireCondition(parts.length > 0);
  let directory = await open("/", directoryFlags);
  try {
    for (const [index, part] of parts.entries()) {
      const previous = directory;
      directory = await open(`/proc/self/fd/${previous.fd}/${part}`, directoryFlags);
      await previous.close();
      checkDirectory(await directory.stat({ bigint: true }), index === parts.length - 1);
    }
    const info = await directory.stat({ bigint: true });
    requireCondition(`${info.dev}:${info.ino}` === parent);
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
  const parent = await checkParent(file);
  if (process.platform === "linux") {
    return readLinuxInput(file, parent, used);
  }
  // Avoid opening a device or FIFO for I/O. Only the descriptor checks below
  // authorize reading. The operator must still serialize directory writers.
  const expected = await lstat(file, { bigint: true });
  requireCondition(expected.isFile());
  return readCheckedInput(file, parent, used, file, readFlags | constants.O_NOFOLLOW, expected);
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
    if (typeof fallback === "object" && fallback !== null && !Array.isArray(fallback)) {
      result[key] = helmOverrides(record(fallback), record(value));
    }
  }
  return result;
}

async function chartDefaults() {
  const require = createRequire(new URL("../apps/controller/package.json", import.meta.url));
  const yaml = require("yaml") as { parse(source: string): unknown };
  const path = new URL("../deploy/helm/openclaw-enterprise/values.yaml", import.meta.url);
  return record(yaml.parse(await readFile(path, "utf8")));
}

function requireUnused(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  requireCondition(!existing);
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
  try {
    requireCondition(argv.length === 4);
    const options = new Map<string, string>();
    for (let i = 0; i < argv.length; i += 2) {
      const flag = argv[i]!;
      const value = text(argv[i + 1]);
      requireCondition((flag === "--input" || flag === "--out-dir") && !value.startsWith("--"));
      requireCondition(!options.has(flag));
      options.set(flag, value);
    }
    const requestPath = resolve(text(options.get("--input")));
    const outDir = resolve(text(options.get("--out-dir")));
    process.umask(0o077);
    stage = "output path";
    await checkParent(outDir);
    requireUnused(outDir);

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

    // A partial snapshot must never select a default image, auth or database
    // credential. Validate against the effective release before adding nulls.
    const effective = record(values);
    text(record(effective.images).controller);
    const database = record(effective.database);
    text(database.secretName);
    text(database.appUrlKey);
    text(database.migrationUrlKey);
    const auth = record(effective.auth);
    text(auth.secretName);
    text(auth.secretKey);
    text(record(record(effective.gatewayRouting).private).apiKeySecretName);
    const dns = record(effective.dns);
    text(dns.namespace);
    requireCondition(Object.keys(record(dns.podLabels)).length > 0);

    stage = "chart defaults";
    const defaults = await chartDefaults();
    const apiValues = helmOverrides(defaults, result.apiValues);
    const workerValues = helmOverrides(defaults, result.workerValues);
    stage = "private output";
    await rm(temp, { recursive: true });
    await writeJson(join(scratch, "successor-secret.json"), result.secret);
    await writeJson(join(scratch, "api-values.json"), apiValues);
    await writeJson(join(scratch, "worker-values.json"), workerValues);
    // Publish the complete directory in one rename on the same filesystem.
    requireUnused(outDir);
    await rename(scratch, outDir);
    scratch = undefined;
  } catch {
    // Diagnostics from the renderer, JSON decoder and OS can contain input
    // material. Only report a fixed stage, even on a filesystem failure.
    process.stderr.write(`prepare-stock-box-transition: refused at ${stage}.\n`);
    if (stage === "arguments") {
      process.stderr.write(`${usage}\n`);
    }
    process.exitCode = 1;
  } finally {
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
