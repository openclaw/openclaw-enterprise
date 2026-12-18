import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readlink, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

test(
  "the runtime Dockerfile preserves AI dependency resolution when copying the workspace package",
  { skip: process.platform !== "linux" && "the runtime image uses Linux cp -a" },
  async (t) => {
    const directory = await realpath(await temporaryDirectory(t, "runtime-ai-relocation-"));
    const sourceRoot = join(directory, "source");
    const sourceAlias = join(directory, "source-link");
    await mkdir(sourceRoot);
    await symlink("source", sourceAlias);
    const root = await realpath(sourceAlias);
    const workspacePackage = join(root, "packages/ai");
    const runtimePackage = join(root, "node_modules/@openclaw/ai");
    const store = join(root, "node_modules/.pnpm");
    const dependencies = ["@opentelemetry/api", "zod"];
    await mkdir(dirname(runtimePackage), { recursive: true });
    await mkdir(workspacePackage, { recursive: true });
    await writeFile(join(workspacePackage, "package.json"), '{"name":"@openclaw/ai"}');
    await symlink(relative(dirname(runtimePackage), workspacePackage), runtimePackage);
    for (const dependency of dependencies) {
      const target = join(store, `${dependency.replace("/", "+")}@1.0.0/node_modules`, dependency);
      const link = join(workspacePackage, "node_modules", dependency);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "index.js"), "module.exports = {};");
      await mkdir(dirname(link), { recursive: true });
      await symlink(relative(dirname(link), target), link);
    }

    // An ancestor copy can conceal the broken unscoped link by loading another version.
    const ancestorZod = join(root, "node_modules/zod");
    await mkdir(ancestorZod);
    await writeFile(join(ancestorZod, "index.js"), "module.exports = {};");

    const fromWorkspace = createRequire(join(workspacePackage, "package.json"));
    const expected = dependencies.map((dependency) => fromWorkspace.resolve(dependency));
    const materialize = fileURLToPath(
      new URL("../../deploy/runtime/image-build/materialize-ai.mts", import.meta.url),
    );

    // Reject a link outside the store before replacing the original workspace link.
    const outside = join(workspacePackage, "node_modules/outside");
    await symlink(ancestorZod, outside);
    const refused = spawnSync(process.execPath, [materialize], {
      cwd: sourceAlias,
      encoding: "utf8",
    });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /AI dependency link leaves the runtime package store/);
    assert.equal(await realpath(runtimePackage), workspacePackage);
    await unlink(outside);

    execFileSync(process.execPath, [materialize], { cwd: sourceAlias });

    assert.equal(await realpath(runtimePackage), runtimePackage);
    const fromRuntime = createRequire(join(runtimePackage, "package.json"));
    assert.deepEqual(
      dependencies.map((dependency) => fromRuntime.resolve(dependency)),
      expected,
    );
    for (const dependency of dependencies) {
      assert.equal(fromRuntime(dependency), fromWorkspace(dependency));
      const link = await readlink(join(runtimePackage, "node_modules", dependency));
      assert.equal(isAbsolute(link), false);
    }
  },
);
