import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const destination = resolve("node_modules/@openclaw/ai");

// The copy sits one level deeper than the workspace package. Resolve each
// original link before moving it and rebase it from its final parent directory.
function rebaseLinks(source: string, copy: string, store: string, entry: string): void {
  const path = join(source, entry);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    const dependency = realpathSync(path);
    if (!dependency.startsWith(store + sep)) {
      throw new Error(`AI dependency link leaves the runtime package store: ${path}`);
    }
    const link = join(copy, entry);
    unlinkSync(link);
    symlinkSync(relative(dirname(join(destination, entry)), dependency), link);
  } else if (stat.isDirectory()) {
    for (const child of readdirSync(path)) {
      rebaseLinks(source, copy, store, join(entry, child));
    }
  }
}

if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
  const source = realpathSync(destination);
  const temporary = mkdtempSync(join(tmpdir(), "runtime-ai-"));
  const copy = join(temporary, "ai");
  try {
    // Preserve package modes, timestamps, hard links and ownership across the copy.
    execFileSync("cp", ["-a", source, copy]);
    if (lstatSync(join(source, "node_modules"), { throwIfNoEntry: false })) {
      rebaseLinks(source, copy, realpathSync("node_modules/.pnpm"), "node_modules");
    }
    unlinkSync(destination);
    execFileSync("mv", [copy, destination]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
