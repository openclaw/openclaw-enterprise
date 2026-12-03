import { execFileSync } from "node:child_process";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const managedMarker = "# OPENCLAW_ENTERPRISE_MANAGED_PRE_PUSH_HOOK";
const arguments_ = process.argv.slice(2);

if (arguments_.length > 1 || (arguments_.length === 1 && arguments_[0] !== "--if-git-present")) {
  throw new Error("Usage: node scripts/install-git-hooks.mjs [--if-git-present]");
}

try {
  await lstat(join(repositoryRoot, ".git"));
} catch (error) {
  if (error?.code === "ENOENT" && arguments_[0] === "--if-git-present") {
    process.stdout.write("Skipping Git hook installation outside a Git checkout.\n");
    process.exit(0);
  }

  if (error?.code === "ENOENT") {
    throw new Error("Cannot install Git hooks outside a Git checkout.", { cause: error });
  }

  throw error;
}

const gitCommonDirectory = execFileSync("git", ["rev-parse", "--git-common-dir"], {
  cwd: repositoryRoot,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
}).trim();

const sourceHookPath = join(repositoryRoot, ".githooks/pre-push");
const hookDirectory = join(resolve(repositoryRoot, gitCommonDirectory), "hooks");
const nativeHookPath = join(hookDirectory, "pre-push");
const sourceHook = await readFile(sourceHookPath, "utf8");

if (!sourceHook.includes(`${managedMarker}\n`)) {
  throw new Error("The tracked pre-push hook is missing its repository-managed marker.");
}

try {
  const existingHookMetadata = await lstat(nativeHookPath);
  if (!existingHookMetadata.isFile()) {
    throw new Error(`Refusing to replace unmanaged pre-push hook: ${nativeHookPath}`);
  }

  const existingHook = await readFile(nativeHookPath, "utf8");
  if (!existingHook.includes(`${managedMarker}\n`)) {
    throw new Error(`Refusing to replace unmanaged pre-push hook: ${nativeHookPath}`);
  }
} catch (error) {
  if (error?.code !== "ENOENT") {
    throw error;
  }
}

await mkdir(dirname(nativeHookPath), { recursive: true });
const temporaryHookPath = `${nativeHookPath}.openclaw-enterprise-${process.pid}`;
const temporaryHook = await open(temporaryHookPath, "wx", 0o755);

try {
  try {
    await temporaryHook.writeFile(sourceHook, "utf8");
    await temporaryHook.chmod(0o755);
  } finally {
    await temporaryHook.close();
  }
  await rename(temporaryHookPath, nativeHookPath);
} catch (error) {
  await rm(temporaryHookPath, { force: true });
  throw error;
}

process.stdout.write(`Installed repository-managed pre-push hook: ${nativeHookPath}\n`);
