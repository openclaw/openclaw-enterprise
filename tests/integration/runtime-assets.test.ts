import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  for (const path of [curl, http, node, additional]) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, native, { mode: 0o755 });
  }
  await symlink("http", https);

  const digest = createHash("sha256").update(native).digest("hex");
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

test("Google packaging refuses substituted ClawHub skill bytes before installing the CLI", async (t) => {
  const directory = await temporaryDirectory(t, "runtime-google-");
  const upstream = join(directory, "upstream.md");
  await writeFile(upstream, "Changed instructions under the same ClawHub version.\n");
  const google = new URL("../../apps/controller/plugins/oce-google-workspace/", import.meta.url);
  await symlink(new URL("skills/", google), join(directory, "skills"), "dir");
  const manifest: unknown = JSON.parse(
    await readFile(new URL("ai.openclaw.oce/release.json", google), "utf8"),
  );
  assertRecord(manifest);
  assertRecord(manifest.clawhub);
  assertRecord(manifest.artifacts);
  const artifact = manifest.artifacts["linux-amd64"];
  assertRecord(artifact);
  manifest.clawhub.sourceUrl = pathToFileURL(upstream).href;
  artifact.url = pathToFileURL(join(directory, "unreachable-archive")).href;
  await writeFile(join(directory, "release.json"), JSON.stringify(manifest));
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../deploy/runtime/google/install-gog.mts", import.meta.url)),
      directory,
      "linux-amd64",
      directory,
      fileURLToPath(new URL("../../scripts/ci/download-pinned.sh", import.meta.url)),
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /checksum did NOT match/);
  await assert.rejects(readFile(join(directory, "gog")), { code: "ENOENT" });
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
    { encoding: "utf8", env: { ...process.env, GIT_COMMIT: "c".repeat(40) } },
  );
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /GIT_COMMIT must match the OpenClaw source manifest/);
  assert.equal(await readFile(join(root, "src/server.ts"), "utf8"), files["src/server.ts"]);
  execFileSync(
    process.execPath,
    ["scripts/build-runtime-assets.ts", "package", sourceAlias, output, sourceManifest],
    {
      env: { ...process.env, GIT_COMMIT: "a".repeat(40) },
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

test("Dockerfiles bake portable read-only V8 compile caches that Node reads without writing", async (t) => {
  const controllerDockerfile = await readFile("Dockerfile", "utf8");
  const runtimeDockerfile = await readFile("deploy/runtime/Dockerfile", "utf8");

  // Both controller stages (development and runtime) warm /opt/occ-compile-cache as uid 1000
  // (node), lock it read-only, and export NODE_COMPILE_CACHE + NODE_COMPILE_CACHE_PORTABLE.
  assert.equal(
    controllerDockerfile.match(/NODE_COMPILE_CACHE=\/opt\/occ-compile-cache/g)?.length,
    4,
    "Expected warming and ENV for /opt/occ-compile-cache in both controller stages",
  );
  assert.equal(
    controllerDockerfile.match(/chmod -R a=rX \/opt\/occ-compile-cache/g)?.length,
    2,
    "Expected read-only lockdown of /opt/occ-compile-cache in both controller stages",
  );
  assert.equal(
    controllerDockerfile.match(/NODE_COMPILE_CACHE_PORTABLE=1/g)?.length,
    4,
    "Expected portable compile cache setting in both controller stages",
  );

  // The runtime image warms only the OpenClaw namespace under /opt/openclaw-compile-cache
  // so getCompileCacheDir() stays undefined at boot while OpenClaw CLIs hit the cache.
  // ENV NODE_COMPILE_CACHE must be set after all root RUN node steps so uid 0 never creates
  // a root-owned leaf directory before USER node.
  assert.match(runtimeDockerfile, /resolveOpenClawCompileCacheDirectory/);
  assert.match(runtimeDockerfile, /chmod -R a=rX \/opt\/openclaw-compile-cache/);
  assert.match(
    runtimeDockerfile,
    /ENV NODE_COMPILE_CACHE=\/opt\/openclaw-compile-cache \\\n\s+NODE_COMPILE_CACHE_PORTABLE=1\n\nUSER node/,
  );
  const envIndex = runtimeDockerfile.indexOf("ENV NODE_COMPILE_CACHE=/opt/openclaw-compile-cache");
  const buildJsonIndex = runtimeDockerfile.indexOf("/opt/oce/runtime/build.json");
  assert.ok(
    buildJsonIndex !== -1 && envIndex > buildJsonIndex,
    "Expected ENV NODE_COMPILE_CACHE after root RUN node steps to avoid creating a uid-0 leaf",
  );

  // Verify the real Node.js runtime contract: a read-only portable nested cache leaves
  // getCompileCacheDir() undefined at boot when the parent root is non-writable, enables
  // cleanly on the pre-warmed nested namespace, reads cached modules, and silently ignores
  // write failures for uncached modules with zero stderr output.
  if (process.platform === "win32" || process.getuid?.() === 0) {
    return;
  }
  const root = await temporaryDirectory(t, "oce-ro-compile-cache-");
  const cacheRoot = join(root, "cache");
  const nestedCache = join(cacheRoot, "openclaw", "test", "0123456789abcdef");
  const appDir = join(root, "app");
  await mkdir(nestedCache, { recursive: true });
  await mkdir(appDir, { recursive: true });
  const cachedModule = join(appDir, "cached.mjs");
  const uncachedModule = join(appDir, "uncached.mjs");
  await writeFile(cachedModule, "export const value = 42;\n");
  await writeFile(uncachedModule, "export const extra = 99;\n");

  const warm = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(pathToFileURL(cachedModule).href)}); if (m.value !== 42) process.exit(1);`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        NODE_COMPILE_CACHE: nestedCache,
        NODE_COMPILE_CACHE_PORTABLE: "1",
      },
    },
  );
  assert.equal(warm.status, 0, warm.stdout + warm.stderr);

  // Make the entire cache tree read-only (0555 dirs, 0444 files); restore write bits on cleanup.
  const setTreeModes = async (dir: string, dirMode: number, fileMode: number) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        await setTreeModes(target, dirMode, fileMode);
      } else {
        await chmod(target, fileMode);
      }
    }
    await chmod(dir, dirMode);
  };
  const restoreWritable = async (dir: string) => {
    await chmod(dir, 0o755);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        await restoreWritable(target);
      } else {
        await chmod(target, 0o644);
      }
    }
  };
  await setTreeModes(cacheRoot, 0o555, 0o444);
  try {
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { constants, enableCompileCache, flushCompileCache, getCompileCacheDir } from "node:module";
         const atBoot = getCompileCacheDir();
         const enabled = enableCompileCache(${JSON.stringify(nestedCache)});
         const a = await import(${JSON.stringify(pathToFileURL(cachedModule).href)});
         const b = await import(${JSON.stringify(pathToFileURL(uncachedModule).href)});
         flushCompileCache();
         process.stdout.write(JSON.stringify({
           atBoot: atBoot ?? null,
           status: enabled.status,
           expectedStatus: constants.compileCacheStatus.ENABLED,
           loaded: [a.value, b.extra],
         }));`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          NODE_COMPILE_CACHE: cacheRoot,
          NODE_COMPILE_CACHE_PORTABLE: "1",
        },
      },
    );
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.equal(probe.stderr, "", "Expected zero stderr warnings on read-only compile cache");
    assert.deepEqual(JSON.parse(probe.stdout), {
      atBoot: null,
      status: 1,
      expectedStatus: 1,
      loaded: [42, 99],
    });

    // Verify a genuine V8 compile cache hit on the pre-warmed module via native debug output.
    const hitProbe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { enableCompileCache } from "node:module";
         enableCompileCache(${JSON.stringify(nestedCache)});
         const a = await import(${JSON.stringify(pathToFileURL(cachedModule).href)});
         if (a.value !== 42) process.exit(1);`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          NODE_COMPILE_CACHE: cacheRoot,
          NODE_COMPILE_CACHE_PORTABLE: "1",
          NODE_DEBUG_NATIVE: "COMPILE_CACHE",
        },
      },
    );
    assert.equal(hitProbe.status, 0, hitProbe.stdout + hitProbe.stderr);
    assert.match(
      hitProbe.stderr,
      /was accepted/i,
      `Expected V8 compile cache hit in native debug output; got:\n${hitProbe.stderr}`,
    );
  } finally {
    await restoreWritable(cacheRoot);
  }
});
