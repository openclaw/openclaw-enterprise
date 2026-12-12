import { execFileSync } from "node:child_process";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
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

const hookDirectory = join(resolve(repositoryRoot, gitCommonDirectory), "hooks");
const hooks = [];
// Check both destinations before replacing either managed hook.
for (const [name, marker] of [
  ["pre-commit", "// OPENCLAW_ENTERPRISE_MANAGED_PRE_COMMIT_HOOK"],
  ["pre-push", "# OPENCLAW_ENTERPRISE_MANAGED_PRE_PUSH_HOOK"],
]) {
  const destination = join(hookDirectory, name);
  const source = await readFile(join(repositoryRoot, ".githooks", name), "utf8");
  if (!source.includes(`${marker}\n`)) {
    throw new Error(`The tracked ${name} hook is missing its repository-managed marker.`);
  }
  try {
    const metadata = await lstat(destination);
    if (!metadata.isFile() || !(await readFile(destination, "utf8")).includes(`${marker}\n`)) {
      throw new Error(`Refusing to replace unmanaged ${name} hook: ${destination}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  // Shared hooks must not load JavaScript from an arbitrary sibling worktree.
  const placeholder = "/* installation root */ process.cwd()";
  if (name === "pre-commit" && !source.includes(placeholder)) {
    throw new Error("The pre-commit hook is missing its installation root.");
  }
  const content = source.replace(placeholder, () => JSON.stringify(repositoryRoot));
  hooks.push({ name, destination, content });
}

await mkdir(hookDirectory, { recursive: true });
for (const { name, destination, content } of hooks) {
  const temporary = `${destination}.openclaw-enterprise-${process.pid}`;
  const handle = await open(temporary, "wx", 0o755);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(0o755);
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  process.stdout.write(`Installed repository-managed ${name} hook: ${destination}\n`);
}
