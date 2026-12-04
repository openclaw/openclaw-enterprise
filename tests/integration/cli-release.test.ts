import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { missingReleaseAssets, verifyDownload } from "../../scripts/ci/cli-release.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

type ReleasePlatform = {
  os: "darwin" | "linux";
  arch: "amd64" | "arm64";
};

const releasePlatforms: readonly ReleasePlatform[] = [
  { os: "darwin", arch: "amd64" },
  { os: "darwin", arch: "arm64" },
  { os: "linux", arch: "amd64" },
  { os: "linux", arch: "arm64" },
];
const executableHeaders: Record<ReleasePlatform["os"], readonly number[]> = {
  darwin: [0xcf, 0xfa, 0xed, 0xfe],
  linux: [0x7f, 0x45, 0x4c, 0x46],
};

async function stageSourceFixture(
  directory: string,
  prepareSource?: (path: string) => Promise<void>,
) {
  const main = join(directory, "main");
  const source = join(directory, "source");
  await mkdir(main);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Release test",
        "-c",
        "user.email=release@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: main, encoding: "utf8" },
    );
  for (const path of [
    "cmd",
    "internal",
    "go.mod",
    "go.sum",
    "package.json",
    "deploy/helm/openclaw-enterprise",
    "deploy/runtime/Dockerfile",
    "scripts/ci/test-suites/images-packaging.json",
  ]) {
    await cp(path, join(main, path), { recursive: true });
  }
  await prepareSource?.(main);
  git("init", "--quiet", "--initial-branch=main");
  // Current-directory packaging on retry must leave the selected commit clean.
  await appendFile(join(main, ".git/info/exclude"), "\n/occ-v*\n/SHA256SUMS\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Initial CLI source");
  const sha = git("rev-parse", "HEAD").trim();
  git("commit", "--quiet", "--allow-empty", "-m", "Advance main after source selection");
  git("worktree", "add", "--quiet", "--detach", source, sha);
  return { main, source, sha };
}

async function assertPlatformArtifacts(output: string, version: string): Promise<void> {
  for (const { os, arch } of releasePlatforms) {
    const name = `occ-v${version}-${os}-${arch}`;
    const bytes = await readFile(join(output, name));
    assert.deepEqual(
      bytes.subarray(0, 4),
      Buffer.from(executableHeaders[os]),
      `${name} must be a native executable for its named OS.`,
    );
  }
}

test("CLI release builds four installable platform binaries and rejects changed assets", async (t) => {
  const directory = await temporaryDirectory(t, "oce-cli-release-test-");
  // Keep current-directory packaging inside an owned source fixture, never the checkout.
  const { main, source, sha } = await stageSourceFixture(directory);
  const output = join(directory, "dist");
  // Builds use the toolchain's normal cache (GOCACHEPROG or the setup-go cache on CI, the user
  // cache locally). A fresh cache recompiled the standard library for four platforms every run.
  const script = resolve("scripts/ci/cli-release.ts");
  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SOURCE_SHA: sha,
    GITHUB_WORKFLOW_REF: "",
    RELEASE_CONTROLLER_IMAGE: "",
    RELEASE_RUNTIME_IMAGE: "",
  };
  // The latest checkout must fail before compilation. Only the selected ancestor
  // can supply the binary bytes and embedded commit shared by the release.
  const wrongSource = spawnSync(process.execPath, [script, "package", output], {
    cwd: main,
    env: buildEnv,
    encoding: "utf8",
  });
  assert.notEqual(wrongSource.status, 0);
  assert.match(wrongSource.stderr, /CLI checkout differs from the selected release source/u);
  execFileSync(process.execPath, [script, "package", output], { cwd: source, env: buildEnv });

  const manifest: unknown = JSON.parse(await readFile("package.json", "utf8"));
  assert.ok(manifest !== null && typeof manifest === "object" && "version" in manifest);
  const version = manifest.version;
  assert.ok(typeof version === "string");
  await assertPlatformArtifacts(output, version);
  const nativeArch = process.arch === "x64" ? "amd64" : process.arch;
  const native = `occ-v${version}-${process.platform}-${nativeArch}`;
  assert.equal(
    execFileSync(join(output, native), ["--version"], { encoding: "utf8" }).trim(),
    `occ v${version}`,
  );
  assert.match(
    execFileSync(join(output, native), ["installation", "--help"], { encoding: "utf8" }),
    /installation/u,
  );
  execFileSync(process.execPath, [script, "verify", output], { cwd: source });

  // Every partial draft resumes at its missing assets. A public release must already
  // contain all five. Compare real binary downloads with the approved build on disk.
  const names = [
    ...releasePlatforms.map(({ os, arch }) => `occ-v${version}-${os}-${arch}`),
    "SHA256SUMS",
  ];
  for (let count = 0; count <= names.length; count++) {
    const partial = { assets: names.slice(0, count).map((name) => ({ name })) };
    assert.deepEqual(missingReleaseAssets(partial, names, false), names.slice(count));
    if (count < names.length) {
      assert.throws(() => missingReleaseAssets(partial, names, true), /missing CLI assets/u);
    }
  }
  assert.throws(
    () => missingReleaseAssets({ assets: [{ name: "other" }] }, names, false),
    /Unexpected release asset/u,
  );
  const binary = await readFile(join(output, native));
  const server = createServer((req, res) => {
    // A public verification must succeed without an authenticated request.
    if (req.headers.authorization || req.url !== "/binary") {
      res.writeHead(403).end();
      return;
    }
    res.end(binary);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/binary`;
    await verifyDownload(url, join(output, native));
    await assert.rejects(
      verifyDownload(url, join(output, "SHA256SUMS")),
      /differs from prepared bytes/u,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }

  // Rebuilding the same source after a partial publication must preserve the
  // exact binary bytes so a draft-release retry can compare them safely. Use the
  // current source directory on retry, which must execute the built file rather than search PATH.
  const retry = source;
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  execFileSync(process.execPath, [script, "package", "."], { cwd: source, env: buildEnv });
  assert.deepEqual(
    await readFile(join(output, "SHA256SUMS")),
    await readFile(join(retry, "SHA256SUMS")),
  );

  // A changed executable must be rejected before the publication job uploads it.
  await appendFile(join(output, native), "changed");
  const rejected = spawnSync(process.execPath, [script, "verify", output], {
    encoding: "utf8",
    cwd: source,
  });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /differs from SHA256SUMS/u);

  // A replacement bundle can carry internally consistent checksums. Recovery
  // must still reject it against the digest retained by the original prepare job.
  const checksumFile = join(output, "SHA256SUMS");
  const original = await readFile(checksumFile, "utf8");
  const checksum = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const updated = checksum(await readFile(join(output, native)));
  await writeFile(
    checksumFile,
    original.replace(`${checksum(binary)}  ${native}`, `${updated}  ${native}`),
  );
  const substituted = spawnSync(process.execPath, [script, "verify", output], {
    encoding: "utf8",
    cwd: source,
    env: { ...process.env, CLI_SHA256SUMS_DIGEST: checksum(original) },
  });
  assert.notEqual(substituted.status, 0);
  assert.match(substituted.stderr, /SHA256SUMS differs from the prepared artifact/u);
});

test("CLI release stamps the prepared image references and rejects invalid pairs", async (t) => {
  const directory = await temporaryDirectory(t, "oce-cli-release-digests-");
  const { main, source, sha } = await stageSourceFixture(directory);
  const script = resolve("scripts/ci/cli-release.ts");
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, SOURCE_SHA: sha, GITHUB_WORKFLOW_REF: "" };
  const releaseWorkflow =
    "openclaw/openclaw-enterprise/.github/workflows/release-oce.yml@refs/heads/main";
  const controllerDigest = `sha256:${"a".repeat(64)}`;
  const runtimeDigest = `sha256:${"b".repeat(64)}`;

  const controllerDestination = "ghcr.io/openclaw/release-lab/controller";
  const runtimeDestination = "ghcr.io/openclaw/runtime.test_v2";
  const controllerImage = `${controllerDestination}@${controllerDigest}`;
  const runtimeImage = `${runtimeDestination}@${runtimeDigest}`;
  const pairError = /Both RELEASE_CONTROLLER_IMAGE and RELEASE_RUNTIME_IMAGE/u;
  const digestError = /lowercase sha256 image digest/u;
  const repositoryError = /explicit GHCR image in the openclaw organization/u;
  const invalidCases: readonly [
    name: string,
    controller: string,
    runtime: string,
    pattern: RegExp,
  ][] = [
    ["coordinated release without either image", "", "", pairError],
    ["controller only", controllerImage, "", pairError],
    ["runtime only", "", runtimeImage, pairError],
    [
      "uppercase digest",
      `${controllerDestination}@sha256:${"A".repeat(64)}`,
      runtimeImage,
      digestError,
    ],
    ["short digest", controllerImage, `${runtimeDestination}@sha256:1234`, digestError],
    ["missing algorithm", `${controllerDestination}@${"a".repeat(64)}`, runtimeImage, digestError],
    ["bare digest", controllerDigest, runtimeImage, /digest-pinned image repository/u],
    [
      "tag and digest",
      `${controllerDestination}:latest@${controllerDigest}`,
      runtimeImage,
      repositoryError,
    ],
    ["extra separator", controllerImage, `${runtimeImage}@${controllerDigest}`, digestError],
    [
      "wrong organization",
      `ghcr.io/other/controller@${controllerDigest}`,
      runtimeImage,
      repositoryError,
    ],
    ["linker option", controllerImage, `${runtimeImage} -X main.Version=bad`, digestError],
    [
      "overlong repository",
      `ghcr.io/openclaw/${"x".repeat(256)}@${controllerDigest}`,
      runtimeImage,
      /at most 255/u,
    ],
    [
      "same repository",
      controllerImage,
      `${controllerDestination}@${runtimeDigest}`,
      /distinct controller and runtime/u,
    ],
  ];

  for (const [index, [name, controller, runtime, pattern]] of invalidCases.entries()) {
    const rejectedOutput = join(directory, `rejected-${index}`);
    const result = spawnSync(process.execPath, [script, "package", rejectedOutput], {
      cwd: source,
      env: {
        ...baseEnv,
        GITHUB_WORKFLOW_REF: releaseWorkflow,
        RELEASE_CONTROLLER_IMAGE: controller,
        RELEASE_RUNTIME_IMAGE: runtime,
      },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0, `${name} must fail`);
    assert.match(result.stderr, pattern, name);
    assert.equal(existsSync(rejectedOutput), false, `${name} must fail before compilation`);
  }

  const defaultOutput = join(directory, "default");
  execFileSync(process.execPath, [script, "package", defaultOutput], {
    cwd: source,
    env: {
      ...baseEnv,
      RELEASE_CONTROLLER_IMAGE: "",
      RELEASE_RUNTIME_IMAGE: "",
    },
  });

  const stampedOutput = join(directory, "stamped");
  execFileSync(process.execPath, [script, "package", stampedOutput], {
    cwd: source,
    env: {
      ...baseEnv,
      GITHUB_WORKFLOW_REF: releaseWorkflow,
      RELEASE_CONTROLLER_IMAGE: controllerImage,
      RELEASE_RUNTIME_IMAGE: runtimeImage,
    },
  });

  const manifest: unknown = JSON.parse(await readFile("package.json", "utf8"));
  assert.ok(manifest !== null && typeof manifest === "object" && "version" in manifest);
  const version = manifest.version;
  assert.ok(typeof version === "string");
  await assertPlatformArtifacts(defaultOutput, version);
  await assertPlatformArtifacts(stampedOutput, version);
  execFileSync(process.execPath, [script, "verify", defaultOutput], { cwd: source });
  execFileSync(process.execPath, [script, "verify", stampedOutput], { cwd: source });

  // Execute exactly what an operator downloads. A separate Go probe can keep
  // linker targets alive even when the real command never reads them.
  const nativeArch = process.arch === "x64" ? "amd64" : process.arch;
  const native = `occ-v${version}-${process.platform}-${nativeArch}`;
  const inspect = (output: string): unknown =>
    JSON.parse(
      execFileSync(join(output, native), ["version", "-o", "json"], {
        encoding: "utf8",
        env: { OCC_TIMEOUT_SECONDS: "invalid", OCC_SERVICE_KEY_FILE: "/no/such/key" },
      }),
    );
  const chart = {
    version: `v${version}`,
    chartRepository: "oci://ghcr.io/openclaw/charts/openclaw-enterprise",
    chartVersion: version,
  };
  assert.deepEqual(inspect(defaultOutput), { ...chart, controllerImage: null, runtimeImage: null });
  assert.deepEqual(inspect(stampedOutput), { ...chart, controllerImage, runtimeImage });

  // Compare the executable with both the real chart receipt and the outputs
  // consumed by GitHub Actions. CLI-only checks still run on hosts without Helm.
  await t.test("the native CLI matches the packaged chart and its workflow outputs", async (t) => {
    const helm = process.env.OCC_HELM_BIN ?? "helm";
    if (spawnSync(helm, ["version", "--short"]).status !== 0) {
      t.skip("Helm is required to compare the prepared chart with the CLI.");
      return;
    }
    const prepared = join(directory, "chart");
    const output = join(directory, "chart-outputs");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: main, encoding: "utf8" }).trim();
    execFileSync(process.execPath, [resolve("scripts/ci/prepare-release-chart.ts"), prepared], {
      cwd: main,
      env: {
        ...baseEnv,
        GIT_DIR: join(main, ".git"),
        GITHUB_WORKFLOW_REF: releaseWorkflow,
        GITHUB_WORKFLOW_SHA: head,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: output,
        GHCR_CONTROLLER_IMAGE: controllerDestination,
        GHCR_RUNTIME_IMAGE: runtimeDestination,
        CONTROLLER_DIGEST: controllerDigest,
        RUNTIME_DIGEST: runtimeDigest,
      },
    });
    const receipt: unknown = JSON.parse(
      await readFile(join(prepared, "chart-preparation.json"), "utf8"),
    );
    assert.ok(
      receipt && typeof receipt === "object" && "controller" in receipt && "runtime" in receipt,
    );
    assert.deepEqual(inspect(stampedOutput), {
      ...chart,
      controllerImage: receipt.controller,
      runtimeImage: receipt.runtime,
    });
    const outputs = (await readFile(output, "utf8")).split("\n");
    assert.ok(outputs.includes(`controller_image=${controllerImage}`));
    assert.ok(outputs.includes(`runtime_image=${runtimeImage}`));
  });

  // Cross-compiled targets cannot run here. Check the exact image strings
  // in each artifact as well as the native command's interpreted values.
  for (const { os, arch } of releasePlatforms) {
    const name: string = `occ-v${version}-${os}-${arch}`;
    const standalone = await readFile(join(defaultOutput, name));
    const coordinated = await readFile(join(stampedOutput, name));
    for (const image of [controllerImage, runtimeImage]) {
      assert.ok(!standalone.includes(image), `${name} unexpectedly contains ${image}`);
      assert.ok(coordinated.includes(image), `${name} is missing ${image}`);
    }
  }
});

test("coordinated packaging rejects a selected source that loses a linker assignment", async (t) => {
  const directory = await temporaryDirectory(t, "oce-cli-release-missing-stamp-");
  const { source, sha } = await stageSourceFixture(directory, async (checkout) => {
    // Model a different source revision that renamed a linker target. Go still
    // builds a working CLI but silently drops the controller image stamp.
    const path = join(checkout, "internal/occdev/release_defaults.go");
    const original = await readFile(path, "utf8");
    await writeFile(path, original.replaceAll("ReleaseControllerImage", "SelectedControllerImage"));
  });
  const output = join(directory, "dist");
  const result = spawnSync(
    process.execPath,
    [resolve("scripts/ci/cli-release.ts"), "package", output],
    {
      cwd: source,
      env: {
        ...process.env,
        SOURCE_SHA: sha,
        RELEASE_CONTROLLER_IMAGE: `ghcr.io/openclaw/release-lab/controller@sha256:${"a".repeat(64)}`,
        RELEASE_RUNTIME_IMAGE: `ghcr.io/openclaw/runtime.test_v2@sha256:${"b".repeat(64)}`,
      },
      encoding: "utf8",
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Packaged CLI metadata differs from the coordinated release/u);
  assert.equal(existsSync(join(output, "SHA256SUMS")), false);
});
