import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

async function createRepositoryFixture(
  t: TestContext,
  { initializeGit = true }: { initializeGit?: boolean } = {},
) {
  const fixtureRoot = await temporaryDirectory(t, "openclaw-enterprise-git-hooks-");

  await mkdir(join(fixtureRoot, "scripts"));
  await mkdir(join(fixtureRoot, ".githooks"));
  await copyFile(
    join(repositoryRoot, "scripts/install-git-hooks.mjs"),
    join(fixtureRoot, "scripts/install-git-hooks.mjs"),
  );
  for (const name of ["pre-commit", "pre-push"]) {
    await copyFile(join(repositoryRoot, ".githooks", name), join(fixtureRoot, ".githooks", name));
  }

  if (initializeGit) {
    const initialize = spawnSync("git", ["init", "--quiet"], {
      cwd: fixtureRoot,
      encoding: "utf8",
    });
    assert.equal(initialize.status, 0, initialize.stderr);
  }

  return fixtureRoot;
}

function installHooks(fixtureRoot: string) {
  return spawnSync(process.execPath, ["scripts/install-git-hooks.mjs"], {
    cwd: fixtureRoot,
    encoding: "utf8",
  });
}

test("automatic installation skips packaged environments without a Git checkout", async (t) => {
  const fixtureRoot = await createRepositoryFixture(t, { initializeGit: false });

  const automaticInstallation = spawnSync(
    process.execPath,
    ["scripts/install-git-hooks.mjs", "--if-git-present"],
    {
      cwd: fixtureRoot,
      encoding: "utf8",
    },
  );
  assert.equal(automaticInstallation.status, 0, automaticInstallation.stderr);
  assert.match(automaticInstallation.stdout, /Skipping Git hook installation/);

  const explicitInstallation = installHooks(fixtureRoot);
  assert.notEqual(explicitInstallation.status, null);
  assert.notEqual(explicitInstallation.status, 0);
  assert.match(explicitInstallation.stderr, /outside a Git checkout/);
});

test("hook installation preserves core.hooksPath and is safely repeatable", async (t) => {
  const fixtureRoot = await createRepositoryFixture(t);
  const protectedHooksPath = join(fixtureRoot, "protected-organization-hooks");
  const configureProtectedHooks = spawnSync(
    "git",
    ["config", "core.hooksPath", protectedHooksPath],
    {
      cwd: fixtureRoot,
      encoding: "utf8",
    },
  );
  assert.equal(configureProtectedHooks.status, 0, configureProtectedHooks.stderr);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = installHooks(fixtureRoot);
    assert.equal(result.status, 0, result.stderr);
  }

  const nativeHookPath = join(fixtureRoot, ".git/hooks/pre-push");
  assert.equal(
    await readFile(nativeHookPath, "utf8"),
    await readFile(join(fixtureRoot, ".githooks/pre-push"), "utf8"),
  );
  assert.notEqual((await stat(nativeHookPath)).mode & 0o111, 0);

  const currentHooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], {
    cwd: fixtureRoot,
    encoding: "utf8",
  });
  assert.equal(currentHooksPath.status, 0, currentHooksPath.stderr);
  assert.equal(currentHooksPath.stdout.trim(), protectedHooksPath);
});

test("hook installation refuses to replace an existing unmanaged native hook", async (t) => {
  const fixtureRoot = await createRepositoryFixture(t);
  const nativeHookPath = join(fixtureRoot, ".git/hooks/pre-push");
  const unmanagedHook = "#!/bin/sh\n# Existing user-managed pre-push hook\nexit 0\n";
  await writeFile(nativeHookPath, unmanagedHook);
  await chmod(nativeHookPath, 0o755);

  const result = installHooks(fixtureRoot);

  assert.notEqual(result.status, null);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unmanaged.*pre-push/i);
  assert.equal(await readFile(nativeHookPath, "utf8"), unmanagedHook);
  assert.notEqual((await stat(nativeHookPath)).mode & 0o111, 0);
  await assert.rejects(stat(join(fixtureRoot, ".git/hooks/pre-commit")), { code: "ENOENT" });
});

test("the installed documentation hook checks staged Markdown and the staged template", async (t) => {
  const root = await createRepositoryFixture(t);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const stage = () => {
    const result = git("add", "--", "docs", ".agents");
    assert.equal(result.status, 0, result.stderr);
  };
  const run = () => git("-c", "core.hooksPath=.git/hooks", "hook", "run", "pre-commit");
  const templates = ".agents/skills/technical-writing/assets";
  await mkdir(join(root, templates), { recursive: true });
  await mkdir(join(root, "docs/nested"), { recursive: true });
  await symlink(join(repositoryRoot, "scripts/docs-site"), join(root, "scripts/docs-site"), "dir");
  for (const name of ["reference-driver", "reference-driver-impl", "reference-ci"]) {
    await copyFile(
      join(repositoryRoot, templates, name + ".md"),
      join(root, templates, name + ".md"),
    );
  }
  const installed = installHooks(root);
  assert.equal(installed.status, 0, installed.stderr);
  const page = join(root, "docs/nested/driver contract.md");
  const template = await readFile(join(root, templates, "reference-driver.md"), "utf8");
  const contract = template.replace(
    "## Implementations",
    "## Implementations\n\n[Example](../implementation.md)",
  );
  await writeFile(page, contract);
  const implementation = await readFile(join(root, templates, "reference-driver-impl.md"), "utf8");
  await writeFile(
    join(root, "docs/implementation.md"),
    implementation
      .replace("## Overview", "## Overview\n\n[Contract](nested/driver%20contract.md)")
      .replace("## Configuration", "## Configuration\n\n```yaml\nconfiguration: {}\n```"),
  );
  await copyFile(join(root, templates, "reference-ci.md"), join(root, "docs/workflow.md"));
  await writeFile(join(root, "docs/plain.md"), "# Notes\n\n```yaml\nkind: Job\n```\n");
  stage();
  await writeFile(page, "---\nkind: unknown\n---\n");
  await writeFile(join(root, templates, "reference-driver.md"), "## Unstaged change\n");
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);

  const invalid = [
    [contract.replace("## IAM", "## Authorization"), /H2 sections/u],
    [contract.replace("](#method-required-method)", "](#broken)"), /Interface contents/u],
    [contract.replace("| Required ", "| Conditional "), /Required or Optional/u],
    [contract.replace("sequenceDiagram", "flowchart TB"), /sequence diagram/u],
    ["---\nkind: unknown\n---\n", /Expected kind/u],
    ["---\ntags: human_verified\n---\n", /tags/u],
    ["---\ntags: [human_verified]\nlast_verified: 2026-02-30\n---\n", /last_verified/u],
    ["---\nverified_by: 'invalid--reviewer'\n---\n", /verified_by/u],
    ["---\nkind: reference/driver\n", /Close YAML/u],
  ] as const;
  await writeFile(join(root, templates, "reference-driver.md"), template);
  for (const [content, message] of invalid) {
    await writeFile(page, content);
    stage();
    await writeFile(page, contract);
    const rejected = run();
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /driver contract\.md/u);
    assert.match(rejected.stderr, message);
  }
  await writeFile(page, "---\npublished: false\n---\n# Unpublished note\n");
  await writeFile(join(root, "docs/implementation.md"), implementation);
  await writeFile(join(root, "docs/workflow.md"), "---\nkind: reference/ci\n---\n# Workflow\n");
  stage();
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /implementation\.md: Link the shared Driver contract/u);
  assert.match(rejected.stderr, /workflow\.md: Expected these H2 sections/u);
  assert.doesNotMatch(rejected.stderr, /driver contract\.md/u);
});

test("hook installation preserves a pre-existing temporary hook on collision", async (t) => {
  const fixtureRoot = await createRepositoryFixture(t);

  // Preload the collision in the installer's own process so it uses the same PID.
  await writeFile(
    join(fixtureRoot, "collision.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync(".git/hooks/pre-push.openclaw-enterprise-" + process.pid, "collision", { flag: "wx" });
`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "./collision.ts", "scripts/install-git-hooks.mjs"],
    { cwd: fixtureRoot, encoding: "utf8" },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /EEXIST/);
  const nativeHookPath = join(fixtureRoot, ".git/hooks/pre-push");
  assert.equal(
    await readFile(`${nativeHookPath}.openclaw-enterprise-${result.pid}`, "utf8"),
    "collision",
  );
  await assert.rejects(stat(nativeHookPath), { code: "ENOENT" });
});

test("the native pre-push hook runs the pinned formatter and blocks formatting failures", async (t) => {
  const installationRoot = await createRepositoryFixture(t);
  const install = installHooks(installationRoot);
  assert.equal(install.status, 0, install.stderr);

  // Fixture setup must not invoke the contributor's hooks or signing agent.
  const setupHooks = join(installationRoot, "empty-setup-hooks");
  await mkdir(setupHooks);

  // The common hook also runs in sibling worktrees whose scripts were never installed.
  const commit = spawnSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      `core.hooksPath=${setupHooks}`,
      "commit",
      "--no-gpg-sign",
      "--allow-empty",
      "-m",
      "Fixture",
    ],
    { cwd: installationRoot, encoding: "utf8" },
  );
  assert.equal(commit.status, 0, commit.stderr);
  const fixtureRoot = join(await temporaryDirectory(t, "openclaw-hook-worktree-"), "checkout");
  const worktree = spawnSync(
    "git",
    ["-c", `core.hooksPath=${setupHooks}`, "worktree", "add", "--detach", fixtureRoot],
    { cwd: installationRoot, encoding: "utf8" },
  );
  assert.equal(worktree.status, 0, worktree.stderr);

  for (const filename of [".prettierrc.json", ".prettierignore", ".bun-version"]) {
    await copyFile(join(repositoryRoot, filename), join(fixtureRoot, filename));
  }
  const manifest: unknown = JSON.parse(
    await readFile(join(repositoryRoot, "package.json"), "utf8"),
  );
  assert.ok(manifest !== null && typeof manifest === "object" && "scripts" in manifest);
  const { scripts } = manifest;
  assert.ok(scripts !== null && typeof scripts === "object" && "format:check" in scripts);
  assert.equal(typeof scripts["format:check"], "string");
  const fixturePackage = {
    name: "hook-fixture",
    private: true,
    scripts: {
      "preformat:check": "printf invoked > lifecycle-script-invoked",
      "format:check": `printf invoked > package-script-invoked; ${scripts["format:check"]}`,
    },
  };
  const nativeHookPath = join(installationRoot, ".git/hooks/pre-push");
  const runHook = () =>
    spawnSync(nativeHookPath, ["origin", "https://example.test/repository"], {
      cwd: fixtureRoot,
      encoding: "utf8",
    });

  const cases: [string, string][] = [
    ["packages/utils/src/example.ts", "export const answer={value:42};\n"],
    ["apps/controller/src/drivers/compute/ssh/example.cjs", "module.exports={value:42};\n"],
    ["package.json", `${JSON.stringify(fixturePackage)}\n`],
    ["apps/console/public/index.html", "<!doctype html><html><body><p>Example</p></body></html>\n"],
    ["apps/console/public/styles.css", "body{color:red}\n"],
    ["docs/guides/example.md", "# Example\n\n-   item\n"],
    [".github/workflows/check.yml", "name: Checks\non: [ push,pull_request ]\n"],
    [
      ".github/actions/example/action.yml",
      "name: Example\ndescription: Example\nruns: {using: composite,steps: []}\n",
    ],
  ];
  for (const [relativePath, unformatted] of cases) {
    const path = join(fixtureRoot, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, unformatted);
  }

  const format = spawnSync("bun", ["fmt", "--no-script", ...cases.map(([path]) => path)], {
    cwd: fixtureRoot,
    encoding: "utf8",
  });
  assert.equal(format.status, 0, format.stdout + format.stderr);

  // Package-script PATH handling must not replace the already resolved formatter.
  const localBinaries = join(fixtureRoot, "node_modules/.bin");
  await mkdir(localBinaries, { recursive: true });
  const localBun = join(localBinaries, "bun");
  await writeFile(localBun, "#!/bin/sh\nprintf invoked > local-bun-invoked\nexit 0\n");
  await chmod(localBun, 0o755);

  // Generated API documentation is checked by openapi:check, not the formatter.
  const generatedPath = join(fixtureRoot, "docs/reference/api.md");
  const generatedContent = "# Generated API\n\n-   generated entry\n";
  await mkdir(dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, generatedContent);
  const baseline = runHook();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  for (const marker of [
    "lifecycle-script-invoked",
    "package-script-invoked",
    "local-bun-invoked",
  ]) {
    await t.test(`${marker} stays absent`, async () => {
      await assert.rejects(stat(join(fixtureRoot, marker)), { code: "ENOENT" });
    });
  }

  for (const [relativePath, unformatted] of cases) {
    await t.test(relativePath, async () => {
      const path = join(fixtureRoot, relativePath);
      const formatted = await readFile(path, "utf8");
      try {
        await writeFile(path, unformatted);
        const rejected = runHook();
        assert.equal(
          rejected.status,
          1,
          `Expected ${relativePath} to block the push.\n${rejected.stdout}${rejected.stderr}`,
        );
        assert.ok(rejected.stderr.includes(relativePath), rejected.stderr);
        assert.equal(await readFile(path, "utf8"), unformatted, "Rejected file was modified");
      } finally {
        await writeFile(path, formatted);
      }
    });
  }
  const accepted = runHook();
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.equal(await readFile(generatedPath, "utf8"), generatedContent);

  // A real installed Bun must match the checkout's pin before it checks files.
  await writeFile(join(fixtureRoot, ".bun-version"), "0.0.0\n");
  const wrongVersion = runHook();
  assert.equal(wrongVersion.status, 1);
  assert.match(wrongVersion.stderr, /Bun 0\.0\.0 is required by \.bun-version/);

  // Keep Git available while removing Bun from this invocation's PATH.
  const binariesPath = join(fixtureRoot, "bin");
  await mkdir(binariesPath);
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  await symlink(git.stdout.trim(), join(binariesPath, "git"));
  const missingBun = spawnSync(nativeHookPath, [], {
    cwd: fixtureRoot,
    encoding: "utf8",
    env: { ...process.env, PATH: binariesPath },
  });
  assert.equal(missingBun.status, 1);
  assert.match(missingBun.stderr, /Bun is unavailable/);
});
