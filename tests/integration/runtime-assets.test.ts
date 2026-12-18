import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runtimeConfigSchemaStaleness } from "../../scripts/generate-runtime-config-schema.ts";
import {
  parseRuntimeDownloadClientSelection,
  readRuntimeDownloadClients,
} from "../../scripts/lib/runtime-download-clients.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

type RuntimeAsset =
  { path: string; link: string } | { path: string; size: number; mode: number; sha256: string };

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
}

function parseInventory(contents: string): ReadonlyMap<string, RuntimeAsset> {
  const inventory: unknown = JSON.parse(contents);
  assert.ok(Array.isArray(inventory), "Expected a runtime asset inventory");
  const entries: readonly unknown[] = inventory;
  const assets = new Map<string, RuntimeAsset>();
  for (const entry of entries) {
    assertRecord(entry);
    const { path, link, size, mode, sha256 } = entry;
    assert.ok(typeof path === "string" && !assets.has(path), "Expected a unique inventory path");
    if (typeof link === "string") {
      assets.set(path, { path, link });
    } else {
      assert.ok(
        typeof size === "number" && typeof mode === "number" && typeof sha256 === "string",
        `Expected file metadata for ${path}`,
      );
      assets.set(path, { path, size, mode, sha256 });
    }
  }
  return assets;
}

test("final image inventory measures selected native download clients and rejects invalid executables", async (t) => {
  const directory = await temporaryDirectory(t, "runtime-clients-");
  const root = join(directory, "image");

  const added = "/opt/tools/bin/downloader";
  const selection = parseRuntimeDownloadClientSelection(JSON.stringify([added]));
  for (const invalid of [
    [added, added],
    ["/usr/bin/curl"],
    ["/opt/tools/../bin/downloader"],
    ["opt/tools/bin/downloader"],
  ]) {
    assert.throws(
      () => parseRuntimeDownloadClientSelection(JSON.stringify(invalid)),
      /Invalid or duplicate/,
    );
  }

  const curl = join(root, "usr/bin/curl");
  const http = join(root, "usr/lib/apt/methods/http");
  const https = join(root, "usr/lib/apt/methods/https");
  const node = join(root, "usr/local/bin/node");
  const additional = join(root, added);
  await assert.rejects(readRuntimeDownloadClients(selection, root), { code: "ENOENT" });
  // The fixture header lets the test distinguish native and foreign binaries without running either.
  const native = Buffer.alloc(64);
  native.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  native.writeUInt16LE(3, 16);
  const machine = process.arch === "arm64" ? 183 : 62;
  native.writeUInt16LE(machine, 18);
  for (const path of [curl, node, additional]) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, native, { mode: 0o755 });
  }
  const digest = createHash("sha256").update(native).digest("hex");
  // A base without apt has no apt download client to record. An unrecorded client
  // gets no network allowance, and the release projection still requires the full selection.
  assert.deepEqual(await readRuntimeDownloadClients(selection, root), {
    "/usr/bin/curl": { resolvedBinary: "/usr/bin/curl", binarySha256: digest },
    "/usr/local/bin/node": { resolvedBinary: "/usr/local/bin/node", binarySha256: digest },
    [added]: { resolvedBinary: added, binarySha256: digest },
  });
  // Only apt may be absent. Every other selected client must be in the image.
  await rm(node);
  await assert.rejects(readRuntimeDownloadClients(selection, root), { code: "ENOENT" });
  await writeFile(node, native, { mode: 0o755 });
  // Installed apt tools with both methods missing are a broken base, not a base without apt.
  for (const tool of ["usr/bin/apt", "usr/bin/apt-get"]) {
    await writeFile(join(root, tool), native, { mode: 0o755 });
    await assert.rejects(readRuntimeDownloadClients(selection, root), { code: "ENOENT" });
    await rm(join(root, tool));
  }
  // The same holds for apt with one method missing or dangling.
  await mkdir(join(http, ".."), { recursive: true });
  await writeFile(http, native, { mode: 0o755 });
  await assert.rejects(readRuntimeDownloadClients(selection, root), { code: "ENOENT" });
  await rm(http);
  await symlink("http", https);
  await assert.rejects(readRuntimeDownloadClients(selection, root), { code: "ENOENT" });
  await writeFile(http, native, { mode: 0o755 });

  assert.deepEqual(await readRuntimeDownloadClients(selection, root), {
    "/usr/bin/curl": { resolvedBinary: "/usr/bin/curl", binarySha256: digest },
    "/usr/lib/apt/methods/http": {
      resolvedBinary: "/usr/lib/apt/methods/http",
      binarySha256: digest,
    },
    "/usr/lib/apt/methods/https": {
      resolvedBinary: "/usr/lib/apt/methods/http",
      binarySha256: digest,
    },
    "/usr/local/bin/node": { resolvedBinary: "/usr/local/bin/node", binarySha256: digest },
    [added]: { resolvedBinary: added, binarySha256: digest },
  });

  await chmod(additional, 0o644);
  await assert.rejects(readRuntimeDownloadClients(selection, root), /must be an executable file/);
  await chmod(additional, 0o755);
  await writeFile(additional, "#!/bin/sh\n");
  await assert.rejects(readRuntimeDownloadClients(selection, root), /Expected a native .* ELF/);
  native.writeUInt16LE(machine === 183 ? 62 : 183, 18);
  await writeFile(additional, native);
  await assert.rejects(readRuntimeDownloadClients(selection, root), /Expected a native .* ELF/);

  await rm(additional);
  await symlink(curl, additional);
  await assert.rejects(
    readRuntimeDownloadClients(selection, root),
    /resolves to an unexpected path/,
  );
  await rm(additional);
  const outside = join(directory, "outside");
  await writeFile(outside, native, { mode: 0o755 });
  await symlink(outside, additional);
  await assert.rejects(readRuntimeDownloadClients(selection, root), /resolves outside the image/);
});

test("only the Debian base stages of the image recipes use Debian package tools", async () => {
  // A build can replace the base stages through BUILD_BASE, SLIM_BUILD_BASE and RUNTIME_BASE.
  // Every other stage then runs on a base that may have no apt, so a package step outside
  // the Debian stages breaks that build while the default build still passes.
  for (const [file, debianStage] of [
    ["Dockerfile", /^debian-/u],
    ["deploy/runtime/Dockerfile", /^(?:debian-.+|curl-packages)$/u],
  ] as const) {
    const recipe = await readFile(file, "utf8");
    const stages = recipe.split(/^(?=FROM\s)/imu).map((text, index) => ({
      name: text.match(/^FROM\s+(?:--\S+\s+)*\S+\s+AS\s+(\S+)/iu)?.[1] ?? `unnamed part ${index}`,
      instructions: text.replace(/^\s*#.*$/gmu, ""),
    }));
    const debianStages = stages.map(({ name }) => name).filter((name) => debianStage.test(name));
    for (const name of ["debian-build-base", "debian-runtime-base"]) {
      assert.ok(debianStages.includes(name), `${file} must define ${name}`);
    }
    // A stage that builds on, copies from or mounts a Debian stage keeps Debian in the build
    // whatever base the arguments select. The Debian image arguments have the same effect.
    const debianSource = new RegExp(
      `(?:^FROM\\s+(?:--\\S+\\s+)*|\\bfrom=)(?:${debianStages.join("|")}|\\$\\{?NODE_(?:RUNTIME_)?BASE_IMAGE\\b\\}?)(?=[\\s,]|$)`,
      "imu",
    );
    for (const { name, instructions } of stages) {
      if (debianStage.test(name)) {
        continue;
      }
      assert.doesNotMatch(
        instructions,
        /\bapt(?:-get|-cache)?\b|\bdpkg\b|\.deb\b/u,
        `${file}: ${name} must not use Debian package tools`,
      );
      assert.doesNotMatch(
        instructions,
        debianSource,
        `${file}: ${name} must not use a Debian stage`,
      );
    }
  }
});

test(
  "Code Mode image verification rejects replies that skip the handshake",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await temporaryDirectory(t, "code-mode-handshake-");
    const vendor = join(directory, "vendor/aarch64-unknown-linux-musl");
    // The verifier checks /proc/<pid>/exe, so the fixture must start a native executable directly.
    for (const location of ["bin", "codex-resources"]) {
      await mkdir(join(vendor, location), { recursive: true });
      await symlink(process.execPath, join(vendor, location, "codex-code-mode-host"));
    }
    await writeFile(join(vendor, "codex-package.json"), '{"resourcesDir":"codex-resources"}');
    // Redirect only package discovery in the verifier. The stock child sends its scripted
    // frames after hello. Reaching the packaged child means the incomplete exchange passed.
    const preload = join(directory, "host.cjs");
    await writeFile(
      preload,
      `
    const { registerHooks } = require("node:module");
    if (process.argv0.endsWith("/codex-resources/codex-code-mode-host")) {
      throw new Error("verifier accepted an incomplete stock handshake");
    } else if (process.argv0.endsWith("/bin/codex-code-mode-host")) {
      process.stdin.once("data", () => process.stdout.write(Buffer.from(process.env.HOST_REPLIES, "base64")));
      process.stdin.once("end", () => process.exit(0));
    } else {
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === "@openai/codex/package.json" || specifier === "@openai/codex-linux-arm64/package.json") {
          return { url: ${JSON.stringify(pathToFileURL(join(directory, "package.json")).href)}, shortCircuit: true };
        }
        return next(specifier, context);
      } });
    }
  `,
    );
    // Codex 0.164.0's replies to the verifier's arithmetic request, with timings zeroed.
    // Drop one acknowledgment at a time, leaving even the intermediate notifications intact.
    const exchange = `
{"type":"connection/ready","selectedVersion":1,"capabilities":[]}
{"type":"operation/response","id":1,"result":{"status":"ok","value":{"type":"session/ready","sessionId":"package-verification"}}}
{"type":"operation/response","id":2,"result":{"status":"ok","value":{"type":"execution/started","cellId":"1"}}}
{"type":"execute/initialResponse","id":2,"result":{"status":"ok","value":{"Result":{"cell_id":"1","content_items":[{"type":"input_text","text":"42"}],"error_text":null,"result_buffered_for_ns":0,"code_mode_host_duration_ns":0}}}}
{"type":"cell/closed","sessionId":"package-verification","cellId":"1"}
{"type":"operation/response","id":3,"result":{"status":"ok","value":{"type":"session/closed","sessionId":"package-verification"}}}
`
      .trim()
      .split("\n")
      .map((line) => {
        const payload = Buffer.from(line);
        const header = Buffer.alloc(4);
        header.writeUInt32LE(payload.length);
        return Buffer.concat([header, payload]);
      });
    for (const [name, omitted, error] of [
      ["missing connection/ready", 0, /acknowledged open before it was requested/],
      [
        "missing session/open acknowledgment",
        1,
        /returned a result before execution was requested/,
      ],
    ] as const) {
      await t.test(name, () => {
        const replies = Buffer.concat(exchange.filter((_, index) => index !== omitted));
        const run = spawnSync(process.execPath, ["deploy/runtime/code-mode/verify.mjs"], {
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
            HOST_REPLIES: replies.toString("base64"),
          },
          timeout: 10_000,
        });
        assert.equal(run.status, 1, run.stderr);
        assert.doesNotMatch(run.stderr, /verifier accepted an incomplete stock handshake/);
        assert.match(run.stderr, error);
      });
    }
  },
);

test("runtime build metadata matches the packaged source before recording the OCE revision", async (t) => {
  const directory = await temporaryDirectory(t, "runtime-build-");
  const script = fileURLToPath(
    new URL("../../deploy/runtime/image-build/record-build.mts", import.meta.url),
  );
  const source = "a".repeat(40);
  const revision = "b".repeat(40);
  const output = join(directory, "build.json");
  await writeFile(join(directory, "provenance.json"), JSON.stringify({ commit: source }));
  const run = (label: string, build: string) =>
    spawnSync(process.execPath, [script, directory, label, build], { encoding: "utf8" });

  const mismatch = run(revision, revision);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /OpenClaw label must match packaged provenance/);
  const invalid = run(source, "main");
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid OCE build revision/);
  await assert.rejects(readFile(output), { code: "ENOENT" });

  for (const build of ["", revision]) {
    const result = run(source, build);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { commit: build || null });
  }
});

test("bundled chunks resolve plugin dependencies after relocation without replacing core versions", async (t) => {
  const directory = await temporaryDirectory(t, "runtime-plugin-links-");
  const root = join(directory, "source");
  const core = join(root, "node_modules/shared");
  await mkdir(core, { recursive: true });
  await writeFile(join(core, "index.js"), 'module.exports = "core";');
  const plugins = ["codex", "slack", "msteams", "fixture-only"];
  for (const plugin of plugins) {
    const extension = join(root, "dist/extensions", plugin);
    const name = `@example/${plugin}`;
    await mkdir(join(extension, "node_modules", name), { recursive: true });
    await writeFile(
      join(extension, "node_modules", name, "index.js"),
      `module.exports = "${plugin}";`,
    );
    await mkdir(join(extension, "node_modules/shared"));
    await writeFile(join(extension, "node_modules/shared/index.js"), 'module.exports = "plugin";');
    await writeFile(
      join(extension, "package.json"),
      JSON.stringify({ dependencies: { shared: "1", [name]: "1" } }),
    );
  }
  await writeFile(
    join(root, "dist/chunk.cjs"),
    [
      `const plugins = ${JSON.stringify(plugins)};`,
      'console.log(require("shared"), ...plugins.map((name) => require("@example/" + name)));',
    ].join("\n"),
  );
  const link = fileURLToPath(
    new URL("../../deploy/runtime/image-build/link-plugin-dependencies.mts", import.meta.url),
  );
  // Put a loadable plugin beside extensions so a missing manifest cannot explain the refusal.
  const plugin = join(root, "dist/extensions/fixture-only");
  const outside = join(root, "dist/fixture-only");
  await rename(plugin, outside);
  for (const selection of ["../fixture-only", outside]) {
    const invalid = spawnSync(process.execPath, [link], {
      cwd: root,
      env: { ...process.env, OPENCLAW_PLUGINS: `codex,${selection}` },
      encoding: "utf8",
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid OPENCLAW_PLUGINS plugin ID/u);
    assert.deepEqual(await readdir(join(root, "node_modules")), ["shared"]);
  }
  await rename(outside, plugin);

  execFileSync(process.execPath, [link], {
    cwd: root,
    env: { ...process.env, OPENCLAW_PLUGINS: plugins.join(",,\t") },
  });

  // The final image copies /source elsewhere. Absolute links would still point at the build stage.
  const installed = join(directory, "installed");
  await rename(root, installed);
  assert.equal(
    execFileSync(process.execPath, ["dist/chunk.cjs"], { cwd: installed, encoding: "utf8" }).trim(),
    "core codex slack msteams fixture-only",
  );
});

test("runtime assembly preserves executable assets and links while excluding development files", async (t) => {
  const directory = await temporaryDirectory(t, "runtime-assets-");
  const root = join(directory, "source");
  const output = join(directory, "output");
  const files = {
    "package.json": JSON.stringify({
      packageManager: "pnpm@12.4.2",
      dependencies: { dep: "1.0.0" },
      files: [
        "openclaw.mjs",
        "release-launcher-forward.mjs",
        "node-runtime-recovery.mjs",
        "node-runtime-env.mjs",
        "node-compile-cache.mjs",
        "additional-launcher.mjs",
        "linked-launcher.mjs",
        "*.mjs",
        "wildcard[selectors].mjs",
        "qa/nested-selector.mjs",
        "!negated-selector.mjs",
      ],
    }),
    "pnpm-lock.yaml": `lockfileVersion: '9.0'

packages:
  '@openai/codex@0.158.0':
    resolution: {integrity: sha512-codex}
  '@openai/codex-linux-arm64@0.158.0':
    resolution: {integrity: sha512-codexlinuxarm}
  '@openai/codex-linux-x64@0.158.0':
    resolution: {integrity: sha512-codexlinux}
`,
    "dist/index.js": "export const ready = true;\n",
    "openclaw.mjs":
      'import "./release-launcher-forward.mjs"; import { ready } from "./node-runtime-recovery.mjs"; process.stdout.write(ready);\n',
    "release-launcher-forward.mjs": "export {};\n",
    "node-runtime-recovery.mjs": 'export { ready } from "./node-runtime-env.mjs";\n',
    "node-runtime-env.mjs": 'export { ready } from "./node-compile-cache.mjs";\n',
    "node-compile-cache.mjs": 'export { ready } from "./additional-launcher.mjs";\n',
    "additional-launcher.mjs": 'export const ready = "runtime-ready";\n',
    "development-only.mjs": "export {};\n",
    "wildcard[selectors].mjs": "export {};\n",
    "nested-selector.mjs": "export {};\n",
    "qa/nested-selector.mjs": "export {};\n",
    "!negated-selector.mjs": "export {};\n",
    "extensions/slack/skills/slack/SKILL.md": "Slack runtime skill",
    "extensions/slack/src/client.test.ts": "development test",
    "extensions/slack/__tests__/fixture.json": "{}",
    "docs/help.md": "Runtime help",
    "docs/images/screenshot.png": "image bytes",
    "qa/scenario.json": "{}",
    "src/server.ts": "development source",
    "dist/extensions/codex/package.json": '{"dependencies":{"@openai/codex":"0.158.0"}}',
    "node_modules/codex/bin.js": { bytes: "#!/usr/bin/env node\n", mode: 0o755 },
    "node_modules/.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex/package.json":
      '{"name":"@openai/codex","version":"0.158.0","optionalDependencies":{"@openai/codex-linux-x64":"0.158.0"}}',
    "node_modules/.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-arm64/package.json":
      '{"name":"@openai/codex-linux-arm64","version":"0.158.0"}',
    "node_modules/.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex":
      {
        bytes: "#!/usr/bin/env node\nconsole.log('codex-cli 0.158.0');\n",
        mode: 0o755,
      },
    "node_modules/.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-x64/package.json":
      '{"name":"@openai/codex-linux-x64","version":"0.158.0"}',
    "node_modules/.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex":
      {
        bytes: "#!/usr/bin/env node\nconsole.log('codex-cli 0.158.0');\n",
        mode: 0o755,
      },
    LICENSE: "license notice",
    "node_modules/.pnpm/dep@1.0.0/node_modules/dep/package.json":
      '{"name":"dep","version":"1.0.0"}',
    "node_modules/.pnpm/dep@2.0.0/node_modules/dep/package.json":
      '{"name":"dep","version":"2.0.0","optionalDependencies":{"optional":"1.0.0"}}',
    "node_modules/.pnpm/optional@1.0.0/node_modules/optional/package.json":
      '{"name":"optional","version":"1.0.0"}',
    "node_modules/.pnpm/unused@1.0.0/node_modules/unused/package.json":
      '{"name":"unused","version":"1.0.0"}',
    "extensions/slack/package.json": '{"dependencies":{"dep":"2.0.0"}}',
    "extensions/.npmignore": "*.test.ts",
  };
  for (const [name, file] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, typeof file === "string" ? file : file.bytes, { mode: 0o644 });
    // The executable mode must survive a restrictive umask in the test runner.
    if (typeof file !== "string") {
      await chmod(path, file.mode);
    }
  }
  await symlink("additional-launcher.mjs", join(root, "linked-launcher.mjs"));
  await mkdir(join(root, "node_modules/.bin"));
  await symlink("../codex/bin.js", join(root, "node_modules/.bin/codex"));
  await mkdir(join(root, "node_modules/@openai"), { recursive: true });
  await symlink(
    "../.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex",
    join(root, "node_modules/@openai/codex"),
  );
  await symlink(
    "../.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-arm64",
    join(root, "node_modules/@openai/codex-linux-arm64"),
  );
  await symlink(
    "../.pnpm/@openai+codex@0.158.0/node_modules/@openai/codex-linux-x64",
    join(root, "node_modules/@openai/codex-linux-x64"),
  );
  await symlink(".pnpm/dep@1.0.0/node_modules/dep", join(root, "node_modules/dep"));
  await mkdir(join(root, "extensions/slack/node_modules"));
  await symlink(
    "../../../node_modules/.pnpm/dep@2.0.0/node_modules/dep",
    join(root, "extensions/slack/node_modules/dep"),
  );
  await symlink(
    "../../optional@1.0.0/node_modules/optional",
    join(root, "node_modules/.pnpm/dep@2.0.0/node_modules/optional"),
  );
  const sourceAlias = join(directory, "source-alias");
  await symlink(root, sourceAlias, "dir");
  // This assembly fixture has its own identity; it is not an upstream source checkout.
  const sourceManifest = join(directory, "openclaw-source.json");
  const sourceIdentity = {
    commit: "a".repeat(40),
    sourceArchiveSha256: "b".repeat(64),
    buildTimestamp: "2026-01-01T00:00:00Z",
  };
  await writeFile(sourceManifest, JSON.stringify(sourceIdentity));
  // Refuse stale metadata before pruning the input tree or writing provenance.
  const refused = spawnSync(
    process.execPath,
    ["scripts/build-runtime-assets.ts", "package", sourceAlias, output, sourceManifest],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_COMMIT: "c".repeat(40), OPENCLAW_PLUGINS: "codex,slack,msteams" },
    },
  );
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /GIT_COMMIT must match the OpenClaw source manifest/);
  assert.equal(await readFile(join(root, "src/server.ts"), "utf8"), files["src/server.ts"]);
  execFileSync(
    process.execPath,
    ["scripts/build-runtime-assets.ts", "package", sourceAlias, output, sourceManifest],
    {
      env: { ...process.env, GIT_COMMIT: "a".repeat(40), OPENCLAW_PLUGINS: "codex,slack,msteams" },
    },
  );
  for (const name of [
    "src",
    "qa",
    "development-only.mjs",
    "wildcard[selectors].mjs",
    "nested-selector.mjs",
    "!negated-selector.mjs",
    "linked-launcher.mjs",
    "docs/images",
    "extensions/slack/src/client.test.ts",
    "extensions/slack/__tests__",
    "node_modules/.pnpm/unused@1.0.0/node_modules/unused/package.json",
  ]) {
    await assert.rejects(readFile(join(root, name)), { code: "ENOENT" });
  }
  const contents = await readFile(join(output, "contents.json"));
  const provenancePath = join(output, "provenance.json");
  // The launcher must retain transitive root-level imports before loading dist.
  assert.equal(
    execFileSync(process.execPath, [join(root, "openclaw.mjs")], { encoding: "utf8" }),
    "runtime-ready",
  );
  const inventory = parseInventory(contents.toString("utf8"));
  // Preserve inventory order because the serialized bytes determine runtimeContentsSha256 in provenance.
  const orderedPaths = [
    "LICENSE",
    "additional-launcher.mjs",
    "dist/extensions/codex/package.json",
    "dist/index.js",
    "docs/help.md",
  ];
  assert.deepEqual(
    [...inventory.keys()].filter((path) => orderedPaths.includes(path)),
    orderedPaths,
  );
  for (const name of [
    "node_modules/.pnpm/dep@1.0.0/node_modules/dep/package.json",
    "node_modules/.pnpm/dep@2.0.0/node_modules/dep/package.json",
    "node_modules/.pnpm/optional@1.0.0/node_modules/optional/package.json",
    "dist/index.js",
    "docs/help.md",
    "extensions/slack/skills/slack/SKILL.md",
    "LICENSE",
  ] as const) {
    assert.equal(await readFile(join(root, name), "utf8"), files[name]);
    const entry = inventory.get(name);
    assert.ok(entry && "sha256" in entry, `Missing file entry for ${name}`);
    assert.equal(entry.sha256, createHash("sha256").update(files[name]).digest("hex"));
  }
  const executable = inventory.get("node_modules/codex/bin.js");
  assert.ok(executable && "mode" in executable, "Missing Codex executable entry");
  assert.equal(executable.mode, 0o755);
  const launcher = inventory.get("node_modules/.bin/codex");
  assert.ok(launcher && "link" in launcher, "Missing Codex launcher symlink entry");
  assert.equal(await readlink(join(root, launcher.path)), "../codex/bin.js");
  assert.equal(launcher.link, "../codex/bin.js");

  const provenanceBytes = await readFile(provenancePath);
  const provenance: unknown = JSON.parse(provenanceBytes.toString("utf8"));
  assertRecord(provenance);
  assertRecord(provenance.codex);
  const patches = provenance.patches;
  assertRecord(patches);
  assert.equal(provenance.commit, sourceIdentity.commit);
  assert.equal(provenance.sourceArchiveSha256, sourceIdentity.sourceArchiveSha256);
  assert.equal(
    provenance.runtimeContentsSha256,
    createHash("sha256").update(contents).digest("hex"),
  );
  assert.equal(provenance.codex.version, "0.158.0");
  assert.equal(Object.hasOwn(provenance, "downloadClients"), false);
  const unselected = spawnSync(
    process.execPath,
    ["scripts/build-runtime-assets.ts", "inventory", sourceAlias, output],
    { encoding: "utf8" },
  );
  assert.notEqual(unselected.status, 0);
  assert.match(unselected.stderr, /Runtime inventory requires the download client selection path/);
  assert.deepEqual(
    await readFile(join(output, "contents.json")),
    contents,
    "contents.json changed",
  );
  assert.deepEqual(await readFile(provenancePath), provenanceBytes, "provenance.json changed");
  assert.equal(Object.hasOwn(provenance, "codexPatchSha256"), false);
  assert.equal(Object.hasOwn(provenance, "codexVersion"), false);
  // Provenance must name every patch the image build applies, in order, so images with and
  // without a patch differ there (finding 2290: four applied patches were missing).
  const dockerfile = await readFile("deploy/runtime/Dockerfile", "utf8");
  const applied = [
    ...dockerfile.matchAll(
      /^COPY deploy\/runtime\/(\S+\.patch) \/tmp\/\1\nRUN echo '([a-f0-9]{64}) {2}\/tmp\/\1' \| sha256sum --check --strict \\\n\s+&& git apply /gm,
    ),
  ].map(([, file, sha256]): [string, string] => {
    assert.ok(file && sha256, "Expected an applied patch path and digest");
    return [file, sha256];
  });
  // Every patch kept beside the Dockerfile is copied, verified and applied in that form, and
  // each pinned hash is the file's own (a format the pattern misses fails here, not silently).
  const patchFiles = (await readdir("deploy/runtime")).filter((name) => name.endsWith(".patch"));
  assert.ok(patchFiles.length > 0);
  assert.deepEqual(applied.map(([file]) => file).sort(), patchFiles.sort());
  for (const [file, sha256] of applied) {
    const bytes = await readFile(join("deploy/runtime", file));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, file);
  }
  assert.deepEqual(Object.entries(patches), applied);
  assert.equal(Object.hasOwn(provenance, "codexDependencyPinPatchSha256"), false);
  assert.equal(
    Object.hasOwn(provenance, "openclawRequiredWorkerAuthorityRegressionPatchSha256"),
    false,
  );
  // The remaining per-patch field keeps its name and value.
  assert.equal(
    provenance.openclawBridgePatchSha256,
    patches["openclaw-codex-read-only-paths.patch"],
  );
});

test("the committed OpenClaw configuration schema describes the pinned commit", async () => {
  // The API serves deploy/runtime/openclaw-config-schema.json as the pinned runtime's schema. A
  // new pin needs `pnpm config-schema:generate`; `pnpm config-schema:check` runs this same
  // comparison. runtime-image-config-schema.test.ts compares the file's content with an image.
  assert.deepEqual(await runtimeConfigSchemaStaleness(), []);
});
