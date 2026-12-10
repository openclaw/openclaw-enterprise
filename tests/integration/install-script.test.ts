import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { machine } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const installScriptPath = join(repoRoot, "install.sh");
const kubectlPinsPath = join(repoRoot, "scripts/ci/kubectl-pins.json");
const setupToolsPath = join(repoRoot, "scripts/ci/setup-tools.sh");
const bashPath = execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim();

interface CommandResult {
  code: number | string;
  stdout: string;
  stderr: string;
}

interface Platform {
  os: "linux" | "darwin";
  arch: "amd64" | "arm64";
}

interface SyntheticArtifacts {
  version: string;
  occBytes: Buffer;
  occSha: string;
  kubectlBytes: Buffer;
  kubectlSha: string;
  k3dBytes: Buffer;
  k3dSha: string;
  helmBytes: Buffer;
  helmArchiveBytes: Buffer;
  helmArchiveSha: string;
  sumsText: string;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function currentPlatform(): Platform | null {
  const os =
    process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : null;
  const hw = machine();
  const arch = hw === "x86_64" ? "amd64" : hw === "aarch64" || hw === "arm64" ? "arm64" : null;
  return os && arch ? { os, arch } : null;
}

function runBash(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  cwd = repoRoot,
): Promise<CommandResult> {
  return new Promise((resolveRun) => {
    execFile(
      bashPath,
      [scriptPath, ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "/tmp",
          NO_PROXY: "127.0.0.1,::1",
          no_proxy: "127.0.0.1,::1",
          ...env,
        },
        timeout: 30_000,
      },
      (error, stdout, stderr) => {
        resolveRun({
          code: error ? (error.code ?? 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

function patchScriptPins(
  source: string,
  platform: Platform,
  pins: { kubectl: string; k3d: string; helm: string },
): string {
  let patched = source;
  for (const [tool, digest] of Object.entries(pins)) {
    const pattern = new RegExp(
      `(${tool}:${platform.os}/${platform.arch}\\) printf ')[0-9a-f]{64}(\\\\n' ;;)`,
    );
    assert.match(
      patched,
      pattern,
      `expected pin entry for ${tool}:${platform.os}/${platform.arch}`,
    );
    patched = patched.replace(pattern, `$1${digest}$2`);
  }
  return patched;
}

async function createHelmArchive(
  workDir: string,
  platform: Platform,
  helmBinary: Buffer,
  options: { asSymlink?: boolean } = {},
): Promise<Buffer> {
  const stage = join(workDir, `helm-stage-${Math.random().toString(16).slice(2)}`);
  const memberDir = `${platform.os}-${platform.arch}`;
  await mkdir(join(stage, memberDir), { recursive: true });
  const helmPath = join(stage, memberDir, "helm");
  if (options.asSymlink) {
    await symlink("/bin/sh", helmPath);
  } else {
    await writeFile(helmPath, helmBinary, { mode: 0o755 });
  }
  const archivePath = join(stage, "helm.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", stage, `${memberDir}/helm`]);
  return readFile(archivePath);
}

async function createSyntheticArtifacts(
  workDir: string,
  platform: Platform,
  options: {
    version?: string;
    occSupportsOpen?: boolean;
    helmSymlink?: boolean;
    occBytes?: Buffer;
  } = {},
): Promise<SyntheticArtifacts> {
  const version = options.version ?? "v0.1.0";
  const helpLine = options.occSupportsOpen ? "  --open    Open browser\n" : "";
  const occBytes =
    options.occBytes ??
    Buffer.from(
      `#!/bin/sh
if [ "$1" = "dev" ] && [ "$2" = "up" ] && [ "$3" = "--help" ]; then
  printf 'Usage: occ dev up [flags]\\n${helpLine}'
  exit 0
fi
if [ -n "\${OCC_LOG_FILE:-}" ]; then
  printf 'ARGS:%s\\nPATH:%s\\n' "$*" "$PATH" > "\${OCC_LOG_FILE}"
fi
printf 'occ-ran:%s\\n' "$*"
`,
    );
  const kubectlBytes = Buffer.from(
    `#!/bin/sh
if [ "$1" = "version" ]; then
  printf 'Client Version: v1.35.0\\n'
  exit 0
fi
exit 1
`,
  );
  const k3dBytes = Buffer.from(
    `#!/bin/sh
if [ "$1" = "version" ]; then
  printf 'k3d version v5.8.3\\n'
  exit 0
fi
exit 1
`,
  );
  const helmBytes = Buffer.from(
    `#!/bin/sh
if [ "$1" = "version" ]; then
  printf 'v3.19.2+g8766e71\\n'
  exit 0
fi
exit 1
`,
  );
  const helmArchiveBytes = await createHelmArchive(workDir, platform, helmBytes, {
    asSymlink: options.helmSymlink === true,
  });
  const occSha = sha256(occBytes);
  const asset = `occ-${version}-${platform.os}-${platform.arch}`;
  const sumsText = `${occSha}  ${asset}\n`;
  return {
    version,
    occBytes,
    occSha,
    kubectlBytes,
    kubectlSha: sha256(kubectlBytes),
    k3dBytes,
    k3dSha: sha256(k3dBytes),
    helmBytes,
    helmArchiveBytes,
    helmArchiveSha: sha256(helmArchiveBytes),
    sumsText,
  };
}

async function startFixtureServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    handler(req, res);
  });
  const port = await listen(t, server);
  return { origin: `http://127.0.0.1:${port}`, requests };
}

function mirrorEnv(origin: string): NodeJS.ProcessEnv {
  return {
    OCC_INSTALL_RELEASES_URL: `${origin}/releases`,
    OCC_INSTALL_KUBECTL_BASE_URL: `${origin}/kubectl`,
    OCC_INSTALL_K3D_BASE_URL: `${origin}/k3d`,
    OCC_INSTALL_HELM_BASE_URL: `${origin}/helm`,
  };
}

function standardRoutes(
  artifacts: SyntheticArtifacts,
  platform: Platform,
  overrides: Record<string, Buffer | string | { status: number; location?: string }> = {},
) {
  const asset = `occ-${artifacts.version}-${platform.os}-${platform.arch}`;
  const routes: Record<string, Buffer | string | { status: number; location?: string }> = {
    "/releases/latest": { status: 302, location: `/releases/tag/${artifacts.version}` },
    [`/releases/tag/${artifacts.version}`]: "ok",
    [`/releases/download/${artifacts.version}/SHA256SUMS`]: artifacts.sumsText,
    [`/releases/download/${artifacts.version}/${asset}`]: artifacts.occBytes,
    [`/kubectl/v1.35.0/bin/${platform.os}/${platform.arch}/kubectl`]: artifacts.kubectlBytes,
    [`/k3d/v5.8.3/k3d-${platform.os}-${platform.arch}`]: artifacts.k3dBytes,
    [`/helm/helm-v3.19.2-${platform.os}-${platform.arch}.tar.gz`]: artifacts.helmArchiveBytes,
    ...overrides,
  };
  return (req: IncomingMessage, res: ServerResponse) => {
    const entry = routes[req.url ?? ""];
    if (entry === undefined) {
      res.writeHead(404).end("not found");
      return;
    }
    if (typeof entry === "string" || Buffer.isBuffer(entry)) {
      const payload = typeof entry === "string" ? Buffer.from(entry) : entry;
      res.writeHead(200, { "content-length": payload.length });
      res.end(payload);
      return;
    }
    const headers: Record<string, string> = {};
    if (entry.location) {
      headers.location = entry.location;
    }
    res.writeHead(entry.status, headers).end();
  };
}

async function createMinimalToolPath(
  dir: string,
  extras: Record<string, string> = {},
  omit: readonly string[] = [],
) {
  const shimDir = join(dir, "path-bin");
  await mkdir(shimDir, { recursive: true });
  const required = [
    "curl",
    "tar",
    "mktemp",
    "uname",
    "awk",
    "grep",
    "chmod",
    "mv",
    "mkdir",
    "rm",
    "cat",
    "gzip",
  ];
  for (const name of required) {
    if (Object.hasOwn(extras, name) || omit.includes(name)) {
      continue;
    }
    const resolved = execFileSync("bash", ["-c", 'command -v "$1"', "_", name], {
      encoding: "utf8",
    }).trim();
    await symlink(resolved, join(shimDir, name));
  }
  const hasher = execFileSync("bash", ["-c", "command -v sha256sum || command -v shasum"], {
    encoding: "utf8",
  }).trim();
  await symlink(hasher, join(shimDir, hasher.split("/").at(-1)!));
  for (const [name, content] of Object.entries(extras)) {
    await writeFile(join(shimDir, name), content, { mode: 0o755 });
  }
  return shimDir;
}

test("install.sh passes bash -n and is executable", async () => {
  const info = await stat(installScriptPath);
  // Git records executability. A private checkout can legitimately mask group and other access.
  assert.equal(info.mode & 0o500, 0o500, "the owner must be able to read and run install.sh");
  assert.equal(info.mode & 0o002, 0, "install.sh must not be world-writable");
  execFileSync(bashPath, ["-n", installScriptPath]);
});

test("a truncated installer stream cannot drop --help and start installing", async (t) => {
  const dir = await temporaryDirectory(t, "install-script-stream-");
  const bin = join(dir, "bin");
  const log = join(dir, "curl.log");
  const path = await createMinimalToolPath(dir, {
    curl: '#!/bin/sh\n: > "$CURL_LOG_FILE"\nexit 1\n',
  });
  const script = await readFile(installScriptPath, "utf8");
  // Cut the last line at every character. A prefix may be a syntax error or do nothing,
  // but it must never run the command without its arguments.
  const start = script.trimEnd().lastIndexOf("\n") + 1;
  for (let cut = start; cut <= script.length; cut++) {
    const result = spawnSync(bashPath, ["-s", "--", "--help"], {
      cwd: dir,
      input: script.slice(0, cut),
      env: {
        HOME: dir,
        PATH: path,
        OCC_VERSION: "v0.1.0",
        OCC_INSTALL_DIR: bin,
        CURL_LOG_FILE: log,
      },
      timeout: 5_000,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    if (cut === script.length) {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Usage: install\.sh/);
    }
  }
  await assert.rejects(stat(log), { code: "ENOENT" });
  await assert.rejects(stat(bin), { code: "ENOENT" });
});

test("HUP during the first download clears staging and preserves the installed CLI", async (t) => {
  const dir = await temporaryDirectory(t, "install-script-hup-");
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "occ"), "previous", { mode: 0o755 });
  // exec keeps the launcher's PID. The download signals only this installer, after staging exists.
  const path = await createMinimalToolPath(dir, {
    curl: '#!/bin/sh\nkill -HUP "$INSTALLER_PID"\n',
  });
  const result = await runBash(
    "-c",
    [
      'export INSTALLER_PID=$$; exec "$@"',
      "_",
      bashPath,
      installScriptPath,
      "--no-start",
      "--skip-tools",
    ],
    { HOME: dir, PATH: path, OCC_VERSION: "v0.1.0", OCC_INSTALL_DIR: bin },
    dir,
  );
  assert.equal(result.code, 129, result.stderr);
  assert.deepEqual(await readdir(bin), ["occ"]);
  assert.equal(await readFile(join(bin, "occ"), "utf8"), "previous");
});

test("install.sh tool versions and SHA-256 pins match repository manifests", async () => {
  const source = await readFile(installScriptPath, "utf8");
  const kubectlPins = JSON.parse(await readFile(kubectlPinsPath, "utf8")) as {
    version: string;
    linux: { amd64: string; arm64: string };
    darwin: { amd64: string; arm64: string };
  };
  const setupTools = await readFile(setupToolsPath, "utf8");

  const scriptVersion = (name: string) =>
    source.match(new RegExp(`^${name}_VERSION="(v[0-9]+\\.[0-9]+\\.[0-9]+)"$`, "m"))?.[1];
  const scriptPin = (tool: string, os: string, arch: string) =>
    source.match(
      new RegExp(`^\\s*${tool}:${os}/${arch}\\) printf '([0-9a-f]{64})\\\\n' ;;$`, "m"),
    )?.[1];

  assert.equal(scriptVersion("KUBECTL"), `v${kubectlPins.version}`);
  for (const os of ["linux", "darwin"] as const) {
    for (const arch of ["amd64", "arm64"] as const) {
      assert.equal(scriptPin("kubectl", os, arch), kubectlPins[os][arch]);
    }
  }

  for (const tool of ["k3d", "helm"] as const) {
    const fnBody = setupTools.match(
      new RegExp(`^install_${tool}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m"),
    )?.[0];
    assert.ok(fnBody, `missing install_${tool} in scripts/ci/setup-tools.sh`);
    const setupVersion = fnBody.match(/local version="([0-9]+\.[0-9]+\.[0-9]+)"/)?.[1];
    assert.ok(setupVersion, `missing version for ${tool} in setup-tools.sh`);
    assert.equal(scriptVersion(tool.toUpperCase()), `v${setupVersion}`);
    for (const arch of ["amd64", "arm64"] as const) {
      const setupPin: string | undefined = fnBody.match(
        new RegExp(`"${arch} ([0-9a-f]{64})"`),
      )?.[1];
      assert.ok(setupPin, `missing ${tool} linux/${arch} pin in setup-tools.sh`);
      assert.equal(scriptPin(tool, "linux", arch), setupPin);
    }
    for (const arch of ["amd64", "arm64"] as const) {
      assert.match(scriptPin(tool, "darwin", arch) ?? "", /^[0-9a-f]{64}$/);
    }
  }

  const allPins = new Set<string>();
  for (const tool of ["kubectl", "k3d", "helm"]) {
    for (const os of ["linux", "darwin"]) {
      for (const arch of ["amd64", "arm64"]) {
        const digest = scriptPin(tool, os, arch);
        assert.ok(digest, `missing pin for ${tool}:${os}/${arch}`);
        allPins.add(digest);
      }
    }
  }
  assert.equal(allPins.size, 12);
});

test("end-to-end download verifies checksums for explicit version and latest redirect", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-e2e-");
  const artifacts = await createSyntheticArtifacts(dir, platform, { version: "v0.1.0" });
  const patchedScript = join(dir, "install.sh");
  const source = await readFile(installScriptPath, "utf8");
  await writeFile(
    patchedScript,
    patchScriptPins(source, platform, {
      kubectl: artifacts.kubectlSha,
      k3d: artifacts.k3dSha,
      helm: artifacts.helmArchiveSha,
    }),
    { mode: 0o755 },
  );

  let observedStageDirMode: number | undefined;
  let observedStageFileMode: number | undefined;
  const binExplicit = join(dir, "bin-explicit");
  const route = standardRoutes(artifacts, platform);
  const { origin, requests } = await startFixtureServer(t, async (req, res) => {
    if (req.url?.includes("/occ-v0.1.0-") && observedStageDirMode === undefined) {
      const entries = await readdir(binExplicit).catch(() => []);
      const stageDir = entries.find((name) => name.startsWith(".occ-install."));
      if (stageDir) {
        const fullDir = join(binExplicit, stageDir);
        observedStageDirMode = (await stat(fullDir)).mode & 0o777;
        const stagedFiles = await readdir(fullDir);
        const occFile = stagedFiles.find((name) => name.startsWith("occ-v0.1.0-"));
        if (occFile) {
          observedStageFileMode = (await stat(join(fullDir, occFile))).mode & 0o777;
        }
      }
    }
    route(req, res);
  });
  const minimalPath = await createMinimalToolPath(dir);

  const explicit = await runBash(
    patchedScript,
    ["--version", "v0.1.0", "--bin-dir", binExplicit, "--no-start"],
    { ...mirrorEnv(origin), PATH: minimalPath },
  );
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.equal(observedStageDirMode, 0o700);
  assert.equal(observedStageFileMode, 0o600);
  assert.ok(
    explicit.stdout.includes(`  export PATH=${binExplicit}:"$PATH"\n`),
    `expected escaped PATH hint in stdout:\n${explicit.stdout}`,
  );
  assert.match(
    explicit.stdout,
    /start a local OpenClaw Enterprise stack with occ v0\.1\.0 \(standalone or from a source checkout\)/,
  );
  assert.ok(
    explicit.stdout.includes(`  PATH=${binExplicit}:"$PATH" occ dev up\n`),
    `expected escaped start hint in stdout:\n${explicit.stdout}`,
  );
  assert.match(
    explicit.stdout,
    /Standalone defaults require a coordinated Release OCE build \(inspect with 'occ version -o json'\)\./,
  );
  assert.deepEqual((await readdir(binExplicit)).sort(), ["helm", "k3d", "kubectl", "occ"]);
  assert.deepEqual(await readFile(join(binExplicit, "occ")), artifacts.occBytes);
  assert.deepEqual(await readFile(join(binExplicit, "kubectl")), artifacts.kubectlBytes);
  assert.deepEqual(await readFile(join(binExplicit, "k3d")), artifacts.k3dBytes);
  assert.deepEqual(await readFile(join(binExplicit, "helm")), artifacts.helmBytes);
  for (const name of ["occ", "kubectl", "k3d", "helm"]) {
    assert.equal((await stat(join(binExplicit, name))).mode & 0o777, 0o755);
  }

  // Resolve `latest` via 302 redirect -> /releases/tag/v0.1.0 (with trailing slash in override URL).
  requests.length = 0;
  const binLatest = join(dir, "bin-latest");
  const latest = await runBash(patchedScript, ["--bin-dir", binLatest, "--no-start"], {
    OCC_INSTALL_RELEASES_URL: `${origin}/releases/`,
    OCC_INSTALL_KUBECTL_BASE_URL: `${origin}/kubectl/`,
    OCC_INSTALL_K3D_BASE_URL: `${origin}/k3d/`,
    OCC_INSTALL_HELM_BASE_URL: `${origin}/helm/`,
    PATH: `${binLatest}:${minimalPath}`,
  });
  assert.equal(latest.code, 0, latest.stderr);
  assert.ok(requests.includes("/releases/latest"));
  assert.ok(requests.includes("/releases/tag/v0.1.0"));
  assert.doesNotMatch(latest.stdout, /export PATH=/);
  assert.deepEqual((await readdir(binLatest)).sort(), ["helm", "k3d", "kubectl", "occ"]);
});

test("tool reuse, --force-tools, and --skip-tools control pinned tool downloads", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-reuse-");
  const artifacts = await createSyntheticArtifacts(dir, platform);
  const patchedScript = join(dir, "install.sh");
  await writeFile(
    patchedScript,
    patchScriptPins(await readFile(installScriptPath, "utf8"), platform, {
      kubectl: artifacts.kubectlSha,
      k3d: artifacts.k3dSha,
      helm: artifacts.helmArchiveSha,
    }),
    { mode: 0o755 },
  );
  const { origin, requests } = await startFixtureServer(t, standardRoutes(artifacts, platform));
  const minimalPath = await createMinimalToolPath(dir);
  const binDir = join(dir, "bin");
  const withInstalledTools = `${binDir}:${minimalPath}`;
  async function install(destination: string, path = minimalPath, ...flags: string[]) {
    requests.length = 0;
    const result = await runBash(
      patchedScript,
      ["--version", "v0.1.0", "--bin-dir", destination, "--no-start", ...flags],
      { ...mirrorEnv(origin), PATH: path },
    );
    assert.equal(result.code, 0, result.stderr);
    return {
      stdout: result.stdout,
      downloads: requests.filter((url) => !url.startsWith("/releases/")),
    };
  }

  const first = await install(binDir);
  assert.equal(first.downloads.length, 3);
  const reused = await install(binDir);
  assert.deepEqual(reused.downloads, []);
  assert.match(reused.stdout, /Reusing kubectl v1\.35\.0/);
  assert.match(reused.stdout, /Reusing k3d v5\.8\.3/);
  assert.match(reused.stdout, /Reusing helm v3\.19\.2/);

  const forced = await install(binDir, minimalPath, "--force-tools");
  assert.deepEqual(forced.downloads, first.downloads);
  const binSkip = join(dir, "bin-skip");
  assert.deepEqual((await install(binSkip, minimalPath, "--skip-tools")).downloads, []);
  assert.deepEqual(await readdir(binSkip), ["occ"]);

  async function writeKubectl(
    destination: string,
    textVersion: string,
    { textExit = 0, yamlExit = 0 } = {},
  ) {
    await writeFile(
      join(destination, "kubectl"),
      `#!/bin/sh
case "$*" in
  "version --client=true") echo 'Client Version: ${textVersion}'; exit ${textExit} ;;
  "version --client -o yaml") echo 'gitVersion: "v1.35.0"'; exit ${yamlExit} ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
  }

  // A matching line before an error cannot authorize reuse. The destination
  // takes precedence over working tools later on PATH.
  const broken = join(dir, "broken");
  await mkdir(broken);
  await writeKubectl(broken, "v1.35.0", { textExit: 7, yamlExit: 7 });
  await writeFile(join(broken, "k3d"), "#!/bin/sh\necho 'k3d version v5.8.3'\nexit 7\n", {
    mode: 0o755,
  });
  await writeFile(join(broken, "helm"), "#!/bin/sh\necho 'v3.19.2+g8766e71'\nexit 7\n", {
    mode: 0o755,
  });
  const repaired = await install(broken, withInstalledTools);
  assert.deepEqual(repaired.downloads, first.downloads);
  assert.doesNotMatch(repaired.stdout, /Reusing /);
  assert.deepEqual(await readFile(join(broken, "kubectl")), artifacts.kubectlBytes);
  assert.deepEqual(await readFile(join(broken, "k3d")), artifacts.k3dBytes);
  assert.deepEqual(await readFile(join(broken, "helm")), artifacts.helmBytes);

  // A stale destination still takes precedence over matching tools on PATH.
  const binStale = join(dir, "bin-stale");
  await mkdir(binStale);
  await writeFile(join(binStale, "k3d"), "#!/bin/sh\necho 'k3d version v5.0.0'\n", { mode: 0o755 });
  assert.deepEqual((await install(binStale, withInstalledTools)).downloads, [
    `/k3d/v5.8.3/k3d-${platform.os}-${platform.arch}`,
  ]);
  assert.deepEqual(await readFile(join(binStale, "k3d")), artifacts.k3dBytes);

  // A successful text probe is decisive, even if YAML would report the pin.
  for (const nearVersion of ["v1.35.00", "v1.35.0-rc.1"]) {
    const binNear = join(dir, `bin-near-${nearVersion}`);
    await mkdir(binNear);
    await writeKubectl(binNear, nearVersion);
    assert.deepEqual((await install(binNear, withInstalledTools)).downloads, [
      `/kubectl/v1.35.0/bin/${platform.os}/${platform.arch}/kubectl`,
    ]);
    assert.deepEqual(await readFile(join(binNear, "kubectl")), artifacts.kubectlBytes);
  }

  // kubectl can reject text but support YAML. k3d must finish writing more
  // than a pipe buffer after its first version line without hitting SIGPIPE.
  await writeKubectl(binDir, "unsupported", { textExit: 7 });
  await writeFile(
    join(binDir, "k3d"),
    `#!/bin/sh
exec awk 'BEGIN {
  print "k3d version v5.8.3"
  for (i = 0; i < 200000; i++) print "more output"
  print "k3d version v0.0.0"
}'
`,
  );
  assert.deepEqual((await install(binDir)).downloads, []);
});

test("checksum mismatches, SHA256SUMS anomalies, and symlinks fail closed without temp debris", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-verify-");
  const artifacts = await createSyntheticArtifacts(dir, platform);
  const patchedScript = join(dir, "install.sh");
  await writeFile(
    patchedScript,
    patchScriptPins(await readFile(installScriptPath, "utf8"), platform, {
      kubectl: artifacts.kubectlSha,
      k3d: artifacts.k3dSha,
      helm: artifacts.helmArchiveSha,
    }),
    { mode: 0o755 },
  );
  const asset = `occ-v0.1.0-${platform.os}-${platform.arch}`;
  const minimalPath = await createMinimalToolPath(dir);
  let overrides: Record<string, Buffer | string | { status: number; location?: string }> = {};
  const { origin, requests } = await startFixtureServer(t, (req, res) =>
    standardRoutes(artifacts, platform, overrides)(req, res),
  );
  const env = { ...mirrorEnv(origin), PATH: minimalPath };

  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const prevOcc = Buffer.from("#!/bin/sh\necho previous-occ\n");
  const prevK3d = Buffer.from("#!/bin/sh\necho 'k3d version v5.0.0'\n");
  // Even a matching version needs a verified replacement if its probe fails.
  const prevHelm = Buffer.from("#!/bin/sh\necho 'v3.19.2+old'\nexit 7\n");
  await writeFile(join(binDir, "occ"), prevOcc, { mode: 0o755 });
  await writeFile(join(binDir, "k3d"), prevK3d, { mode: 0o755 });
  await writeFile(join(binDir, "helm"), prevHelm, { mode: 0o755 });

  async function assertOriginalInstall() {
    assert.deepEqual((await readdir(binDir)).sort(), ["helm", "k3d", "occ"]);
    assert.deepEqual(await readFile(join(binDir, "occ")), prevOcc);
    assert.deepEqual(await readFile(join(binDir, "k3d")), prevK3d);
    assert.deepEqual(await readFile(join(binDir, "helm")), prevHelm);
  }

  // occ checksum mismatch preserves existing occ and leaves no temp files.
  overrides = { [`/releases/download/v0.1.0/${asset}`]: "tampered-occ-bytes" };
  const badOcc = await runBash(
    patchedScript,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--skip-tools", "--no-start"],
    env,
  );
  assert.notEqual(badOcc.code, 0);
  assert.match(badOcc.stderr, /SHA-256 mismatch/);
  await assertOriginalInstall();

  for (const [label, body, expectedErr] of [
    ["missing", `${"a".repeat(64)}  occ-v0.1.0-other-arch\n`, /Missing SHA-256 entry/],
    ["duplicate", artifacts.sumsText.repeat(2), /Duplicate SHA-256 entries/],
    ["CRLF", `${artifacts.occSha}  ${asset}\r\n`, /Missing SHA-256 entry/],
    ["uppercase hex", `${artifacts.occSha.toUpperCase()}  ${asset}\n`, /Malformed SHA-256 entry/],
    ["single space", `${artifacts.occSha} ${asset}\n`, /Missing SHA-256 entry/],
    ["binary mode star", `${artifacts.occSha} *${asset}\n`, /Missing SHA-256 entry/],
  ] as const) {
    overrides = { "/releases/download/v0.1.0/SHA256SUMS": body };
    const badSums = await runBash(
      patchedScript,
      ["--version", "v0.1.0", "--bin-dir", binDir, "--skip-tools", "--no-start"],
      env,
    );
    assert.notEqual(badSums.code, 0, `expected rejection for SHA256SUMS ${label}`);
    assert.match(badSums.stderr, expectedErr, `unexpected stderr for ${label}`);
    await assertOriginalInstall();
  }

  // Even the last tool can fail. Keep the old CLI and tools, and do not add kubectl.
  const helmUrl = `/helm/helm-v3.19.2-${platform.os}-${platform.arch}.tar.gz`;
  for (const [url, response, error] of [
    [`/k3d/v5.8.3/k3d-${platform.os}-${platform.arch}`, "tampered-k3d", /SHA-256 mismatch for k3d/],
    [helmUrl, "tampered-helm", /SHA-256 mismatch for helm/],
    [helmUrl, { status: 404 }, /404/],
  ] as const) {
    overrides = { [url]: response };
    const result = await runBash(
      patchedScript,
      ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
      env,
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, error);
    await assertOriginalInstall();
  }

  await t.test("Helm on PATH must exit successfully to be reused", async () => {
    const destination = join(dir, "without-helm");
    await mkdir(destination);
    await writeFile(join(destination, "occ"), prevOcc, { mode: 0o755 });
    await writeFile(join(destination, "kubectl"), artifacts.kubectlBytes, { mode: 0o755 });
    await writeFile(join(destination, "k3d"), artifacts.k3dBytes, { mode: 0o755 });

    const pathBin = join(dir, "path-helm");
    await mkdir(pathBin);
    const pathHelm = `#!/bin/sh
[ "$1" = version ] || exit 1
echo v3.19.2+local
exit "$HELM_PROBE_EXIT"
`;
    await writeFile(join(pathBin, "helm"), pathHelm, { mode: 0o755 });

    async function install(probeExit: number) {
      requests.length = 0;
      const result = await runBash(
        patchedScript,
        ["--version", "v0.1.0", "--bin-dir", destination, "--no-start"],
        { ...env, PATH: `${pathBin}:${minimalPath}`, HELM_PROBE_EXIT: String(probeExit) },
      );
      assert.equal(await readFile(join(pathBin, "helm"), "utf8"), pathHelm);
      assert.deepEqual(await readFile(join(destination, "kubectl")), artifacts.kubectlBytes);
      assert.deepEqual(await readFile(join(destination, "k3d")), artifacts.k3dBytes);
      return result;
    }

    const release = `/releases/download/${artifacts.version}`;
    const cliRequests = [`${release}/SHA256SUMS`, `${release}/${asset}`];
    const originalFiles = ["k3d", "kubectl", "occ"];

    // A failed probe requires a verified download before even the CLI can change.
    overrides = { [helmUrl]: "tampered-helm" };
    const rejected = await install(7);
    assert.deepEqual(requests, [...cliRequests, helmUrl]);
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.stderr, /SHA-256 mismatch for helm/);
    assert.deepEqual((await readdir(destination)).sort(), originalFiles);
    assert.deepEqual(await readFile(join(destination, "occ")), prevOcc);

    // Change only the exit status. Reuse must skip the same corrupt archive.
    const reused = await install(0);
    assert.equal(reused.code, 0, reused.stderr);
    assert.deepEqual(requests, cliRequests);
    assert.deepEqual((await readdir(destination)).sort(), originalFiles);
    assert.deepEqual(await readFile(join(destination, "occ")), artifacts.occBytes);

    // With a valid archive, a failed probe installs Helm in the destination.
    overrides = {};
    await writeFile(join(destination, "occ"), prevOcc);
    const installed = await install(7);
    assert.equal(installed.code, 0, installed.stderr);
    assert.deepEqual(requests, [...cliRequests, helmUrl]);
    assert.deepEqual((await readdir(destination)).sort(), ["helm", ...originalFiles]);
    assert.deepEqual(await readFile(join(destination, "helm")), artifacts.helmBytes);
    assert.deepEqual(await readFile(join(destination, "occ")), artifacts.occBytes);
  });

  // An invalid CLI destination must stop installation before any local tool runs.
  overrides = {};
  const target = join(dir, "sentinel");
  await writeFile(target, "untouched");
  const probe = join(dir, "kubectl-ran");
  const linkedCli = join(dir, "linked-cli");
  await mkdir(linkedCli);
  await symlink(target, join(linkedCli, "occ"));
  await writeFile(join(linkedCli, "kubectl"), '#!/bin/sh\n: > "$PROBE"\nexit 1\n', { mode: 0o755 });
  requests.length = 0;
  const badCli = await runBash(
    patchedScript,
    ["--version", "v0.1.0", "--bin-dir", linkedCli, "--no-start"],
    { ...env, PROBE: probe },
  );
  assert.notEqual(badCli.code, 0);
  assert.match(badCli.stderr, /Refusing to overwrite symlink/);
  await assert.rejects(stat(probe), { code: "ENOENT" });
  assert.ok(requests.every((url) => url.startsWith("/releases/")));
  assert.deepEqual((await readdir(linkedCli)).sort(), ["kubectl", "occ"]);
  assert.equal(await readlink(join(linkedCli, "occ")), target);

  // Refuse a linked tool even after preparing the other downloads.
  const linkedTool = join(dir, "linked-tool");
  await mkdir(linkedTool);
  await symlink(target, join(linkedTool, "helm"));
  const badTarget = await runBash(
    patchedScript,
    ["--version", "v0.1.0", "--bin-dir", linkedTool, "--no-start"],
    env,
  );
  assert.notEqual(badTarget.code, 0);
  assert.match(badTarget.stderr, /Refusing to overwrite symlink/);
  assert.deepEqual(await readdir(linkedTool), ["helm"]);
  assert.equal(await readlink(join(linkedTool, "helm")), target);
  assert.equal(await readFile(target, "utf8"), "untouched");

  // Helm archive containing a symlink binary is rejected even with matching archive SHA-256.
  const symlinkArtifacts = await createSyntheticArtifacts(dir, platform, { helmSymlink: true });
  const symlinkScript = join(dir, "install-symlink-helm.sh");
  await writeFile(
    symlinkScript,
    patchScriptPins(await readFile(installScriptPath, "utf8"), platform, {
      kubectl: symlinkArtifacts.kubectlSha,
      k3d: symlinkArtifacts.k3dSha,
      helm: symlinkArtifacts.helmArchiveSha,
    }),
    { mode: 0o755 },
  );
  const { origin: symOrigin } = await startFixtureServer(
    t,
    standardRoutes(symlinkArtifacts, platform),
  );
  const binSymHelm = join(dir, "bin-sym-helm");
  const symHelmRes = await runBash(
    symlinkScript,
    ["--version", "v0.1.0", "--bin-dir", binSymHelm, "--no-start"],
    { ...mirrorEnv(symOrigin), PATH: minimalPath },
  );
  assert.notEqual(symHelmRes.code, 0);
  assert.match(symHelmRes.stderr, /not a regular file/);
  assert.deepEqual(await readdir(binSymHelm), []);
});

test("security validations reject invalid URLs, versions, bin-dirs, flags, and platforms", async (t) => {
  const dir = await temporaryDirectory(t, "install-script-validate-");
  const binDir = join(dir, "bin");

  const help = await runBash(installScriptPath, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: install\.sh \[options\]/m);
  assert.match(
    help.stdout,
    /Standalone startup with embedded defaults requires a coordinated\nRelease OCE tag \(not a CLI-only Release OCC CLI tag\)/,
  );
  assert.match(help.stdout, /occ version -o json/);
  assert.match(help.stdout, /OCC_DEVELOPMENT_CONTROLLER_IMAGE/);
  assert.match(help.stdout, /OCC_KUBERNETES_RUNTIME_IMAGE/);
  assert.match(help.stdout, /OCC_DEVELOPMENT_CHART_REF/);
  assert.match(help.stdout, /coordinated Release OCE tag for standalone defaults/);

  for (const args of [["--unknown-flag"], ["unexpected-arg"], ["--version"], ["--bin-dir"]]) {
    const res = await runBash(installScriptPath, args);
    assert.equal(res.code, 2, `expected exit 2 for ${args.join(" ")}, got ${String(res.code)}`);
  }

  for (const badUrl of [
    "http://example.com/releases",
    "http://127.0.0.1:@evil.example/releases",
    "http://127.0.0.1/releases",
    "http://127.0.0.1:0/releases",
    "http://127.0.0.1:00080/releases",
    "http://127.0.0.1:65536/releases",
    "http://127.0.0.1:99999/releases",
    "http://127.0.0.1:80.evil.com/releases",
    "http://127.0.0.1:8080/releases?x=1",
    "http://127.0.0.1:8080/releases#frag",
    syntheticCredentialUrl({
      username: "user",
      password: "topsecret",
      host: "example.com",
      pathname: "/releases",
    }),
    "https://github.com\\@evil.example/releases",
    "https://example.com/releases?query=1",
    "https://example.com/releases#fragment",
    "https://?foo",
    "https://example.com:65536/releases",
    "https://example.com:0/releases",
    "https://example.com/releases\r\n",
    "ftp://example.com/releases",
  ]) {
    const res = await runBash(
      installScriptPath,
      ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
      { OCC_INSTALL_RELEASES_URL: badUrl },
    );
    assert.notEqual(res.code, 0, `expected rejection for ${badUrl}`);
    assert.match(res.stderr, /OCC_INSTALL_RELEASES_URL/);
    assert.ok(!res.stderr.includes("topsecret"), "URL credentials must not leak to stderr");
  }

  for (const badVersion of ["../evil", "v01.0.0", "1.0.0", "v1.0", "v1.0.0-rc1", ""]) {
    const res = await runBash(installScriptPath, [
      "--version",
      badVersion,
      "--bin-dir",
      binDir,
      "--no-start",
    ]);
    assert.notEqual(res.code, 0, `expected rejection for version '${badVersion}'`);
    assert.match(res.stderr, /Invalid version/);
  }

  for (const badBin of [
    "/",
    "///",
    "/tmp/foo:bar",
    "relative/path",
    "/tmp/../tmp/occ-bin",
    "/tmp/occ-bin/..",
    "",
  ]) {
    const res = await runBash(installScriptPath, [
      "--version",
      "v0.1.0",
      "--bin-dir",
      badBin,
      "--no-start",
    ]);
    assert.notEqual(res.code, 0, `expected rejection for bin-dir '${badBin}'`);
    assert.match(res.stderr, /Install directory/);
  }

  const badOsPath = await createMinimalToolPath(join(dir, "os"), {
    uname: '#!/bin/sh\nif [ "$1" = "-s" ]; then echo FreeBSD; else echo x86_64; fi\n',
  });
  const badOs = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
    { PATH: badOsPath },
  );
  assert.notEqual(badOs.code, 0);
  assert.match(badOs.stderr, /Unsupported operating system: FreeBSD/);

  const badArchPath = await createMinimalToolPath(join(dir, "arch"), {
    uname: '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo riscv64; fi\n',
  });
  const badArch = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
    { PATH: badArchPath },
  );
  assert.notEqual(badArch.code, 0);
  assert.match(badArch.stderr, /Unsupported CPU architecture: riscv64/);

  // Verify HTTPS URLs pass strict TLS/protocol lock flags to curl.
  const curlLog = join(dir, "curl.args");
  const spyPath = await createMinimalToolPath(join(dir, "curl-spy"), {
    curl: `#!/bin/sh\nprintf '%s\\n' "$@" > "${curlLog}"\nexit 99\n`,
  });
  const spy = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
    { PATH: spyPath },
  );
  assert.equal(spy.code, 99);
  const curlArgs = (await readFile(curlLog, "utf8")).trim().split("\n");
  assert.ok(curlArgs.includes("--tlsv1.2"));
  assert.equal(curlArgs[curlArgs.indexOf("--proto") + 1], "=https");
  assert.equal(curlArgs[curlArgs.indexOf("--proto-redir") + 1], "=https");

  // Verify IPv6 loopback http://[::1]:<port> uses --proto =http without --tlsv1.2 or --location.
  const v6Spy = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
    { PATH: spyPath, OCC_INSTALL_RELEASES_URL: "http://[::1]:12345/releases" },
  );
  assert.equal(v6Spy.code, 99);
  const v6Args = (await readFile(curlLog, "utf8")).trim().split("\n");
  assert.ok(!v6Args.includes("--tlsv1.2"));
  assert.ok(!v6Args.includes("--location"));
  assert.equal(v6Args[v6Args.indexOf("--proto") + 1], "=http");

  // On Linux without --skip-tools, missing gzip fails upfront before downloading.
  const noGzipPath = await createMinimalToolPath(
    join(dir, "no-gzip"),
    { uname: '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi\n' },
    ["gzip"],
  );
  const noGzip = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", binDir, "--no-start"],
    { PATH: noGzipPath },
  );
  assert.notEqual(noGzip.code, 0);
  assert.match(noGzip.stderr, /Missing required command: gzip/);
});

test("installing occ works anywhere and the installed CLI checks startup", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-checkout-");
  const binary = join(dir, "occ");
  execFileSync("go", ["build", "-trimpath", "-o", binary, "./cmd/occ"], { cwd: repoRoot });
  const artifacts = await createSyntheticArtifacts(dir, platform, {
    occBytes: await readFile(binary),
  });
  const { origin } = await startFixtureServer(t, standardRoutes(artifacts, platform));
  const engineLog = join(dir, "engine.log");
  const state = join(dir, "state");
  // Both engines are present. Only the explicitly selected engine fails its readiness check.
  const engine = `#!/bin/sh
name=\${0##*/}
printf '%s %s\\n' "$name" "$1" >> "$ENGINE_LOG_FILE"
case "$1" in
  version) echo '{"Platform":{"Name":"Docker Engine"}}' ;;
  info) [ "$name" != "$OCC_DEVELOPMENT_CONTAINER_ENGINE" ] ;;
  *) exit 1 ;;
esac
`;
  const unused = "#!/bin/sh\nexit 1\n";
  const env = {
    ...mirrorEnv(origin),
    HOME: dir,
    PATH: await createMinimalToolPath(dir, {
      docker: engine,
      podman: engine,
      kubectl: unused,
      k3d: unused,
      helm: unused,
      python3: unused,
      yq: "#!/bin/sh\ncat\n",
      git: unused,
      node: unused,
    }),
    ENGINE_LOG_FILE: engineLog,
    OCC_DEVELOPMENT_STATE_DIRECTORY: state,
  };
  const bin = join(dir, "bin");
  const args = ["--bin-dir", bin, "--skip-tools", "--no-open"];

  // The root stays outside the checkout even when TMPDIR is inside it.
  // Outside a checkout, install.sh installs occ and hands off directly to standalone `occ dev up`.
  const outside = await runBash(installScriptPath, args, env, "/");
  assert.equal(outside.code, 1, outside.stderr);
  assert.doesNotMatch(outside.stderr, /Installation succeeded, but startup requires/);
  assert.match(outside.stderr, /standalone occ dev up requires pinned release images/);
  assert.equal(sha256(await readFile(join(bin, "occ"))), artifacts.occSha);
  await assert.rejects(stat(engineLog), { code: "ENOENT" });

  // With pinned standalone images and chart configured, startup outside a checkout probes the selected engine.
  const standaloneEngineLog = join(dir, "standalone-docker.log");
  const outsidePinned = await runBash(
    installScriptPath,
    args,
    {
      ...env,
      ENGINE_LOG_FILE: standaloneEngineLog,
      OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
      OCC_DEVELOPMENT_CONTROLLER_IMAGE: `ghcr.io/openclaw/openclaw-enterprise@sha256:${"a".repeat(64)}`,
      OCC_KUBERNETES_RUNTIME_IMAGE: `ghcr.io/openclaw/openclaw-enterprise-runtime@sha256:${"b".repeat(64)}`,
      OCC_DEVELOPMENT_CHART_REF: "oci://ghcr.io/openclaw/charts/openclaw-enterprise",
    },
    "/",
  );
  assert.equal(outsidePinned.code, 1, outsidePinned.stderr);
  assert.match(outsidePinned.stderr, /a running docker container engine is required/);
  assert.deepEqual(
    (await readFile(standaloneEngineLog, "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line === "docker info"),
    ["docker info"],
  );
  await assert.rejects(stat(state), { code: "ENOENT" });

  const installOnly = await runBash(installScriptPath, [...args, "--no-start"], env, "/");
  assert.equal(installOnly.code, 0, installOnly.stderr);
  assert.match(
    installOnly.stdout,
    /start a local OpenClaw Enterprise stack with occ v0\.1\.0 \(standalone or from a source checkout\)/,
  );
  assert.match(
    installOnly.stdout,
    /Standalone defaults require a coordinated Release OCE build \(inspect with 'occ version -o json'\)\./,
  );
  await assert.rejects(stat(engineLog), { code: "ENOENT" });

  await t.test("a profile error stops startup before either engine runs", async () => {
    const inside = await runBash(
      installScriptPath,
      args,
      { ...env, OCC_DEVELOPMENT_COMPUTE_DRIVER: "invalid" },
      join(repoRoot, "tests"),
    );
    assert.equal(inside.code, 1, inside.stderr);
    assert.match(inside.stderr, /OCC_DEVELOPMENT_COMPUTE_DRIVER must be docker or kubernetes/);
    await assert.rejects(stat(engineLog), { code: "ENOENT" });
  });

  for (const selected of ["podman", "docker"]) {
    await t.test(
      `only the selected ${selected} engine is probed, even when unavailable`,
      async () => {
        const log = join(dir, `${selected}.log`);
        const result = await runBash(installScriptPath, args, {
          ...env,
          ENGINE_LOG_FILE: log,
          OCC_DEVELOPMENT_CONTAINER_ENGINE: selected,
        });
        assert.equal(result.code, 1, result.stderr);
        assert.match(
          result.stderr,
          new RegExp(`a running ${selected} container engine is required`),
        );
        const probes = (await readFile(log, "utf8")).trim().split("\n");
        assert.deepEqual(
          probes.filter((line) => !line.startsWith(`${selected} `)),
          [],
        );
        assert.deepEqual(
          probes.filter((line) => line === `${selected} info`),
          [`${selected} info`],
        );
        await assert.rejects(stat(state), { code: "ENOENT" });
        assert.deepEqual(await readdir(bin), ["occ"]);
        assert.equal(sha256(await readFile(join(bin, "occ"))), artifacts.occSha);
      },
    );
  }
});

test("startup works inside and outside a checkout and passes --open only when supported and requested", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-start-");
  const cleanDir = join(dir, "clean-cwd");
  await mkdir(cleanDir);
  const withOpen = await createSyntheticArtifacts(dir, platform, { occSupportsOpen: true });
  const withoutOpen = await createSyntheticArtifacts(dir, platform, { occSupportsOpen: false });

  const { origin: openOrigin } = await startFixtureServer(t, standardRoutes(withOpen, platform));
  const { origin: plainOrigin } = await startFixtureServer(
    t,
    standardRoutes(withoutOpen, platform),
  );

  const path = await createMinimalToolPath(dir);
  for (const [label, slug, cwd] of [
    ["inside a checkout", "checkout", repoRoot],
    ["outside a checkout (/)", "root", "/"],
    ["outside a checkout (clean temp dir)", "temp", cleanDir],
  ] as const) {
    await t.test(label, async () => {
      const openBin = join(dir, `bin-open-${slug}`);
      const openLog = join(dir, `open-${slug}.log`);
      const openRun = await runBash(
        installScriptPath,
        ["--version", "v0.1.0", "--bin-dir", openBin, "--skip-tools"],
        { ...mirrorEnv(openOrigin), PATH: path, OCC_LOG_FILE: openLog },
        cwd,
      );
      assert.equal(openRun.code, 0, openRun.stderr);
      const openRecorded = await readFile(openLog, "utf8");
      assert.match(openRecorded, /^ARGS:dev up --open$/m);
      const recordedPath = openRecorded
        .split("\n")
        .find((line) => line.startsWith("PATH:"))
        ?.slice("PATH:".length);
      assert.ok(
        recordedPath?.startsWith(`${openBin}:`),
        `unexpected PATH: ${String(recordedPath)}`,
      );
      assert.deepEqual(await readdir(openBin), ["occ"]);

      // --no-open omits --open even when occ supports it.
      const noOpenLog = join(dir, `no-open-${slug}.log`);
      const noOpenRun = await runBash(
        installScriptPath,
        ["--version", "v0.1.0", "--bin-dir", openBin, "--skip-tools", "--no-open"],
        { ...mirrorEnv(openOrigin), PATH: path, OCC_LOG_FILE: noOpenLog },
        cwd,
      );
      assert.equal(noOpenRun.code, 0, noOpenRun.stderr);
      assert.match(await readFile(noOpenLog, "utf8"), /^ARGS:dev up$/m);

      // When occ dev up --help does not advertise --open, --open is omitted.
      const plainLog = join(dir, `plain-${slug}.log`);
      const plainRun = await runBash(
        installScriptPath,
        ["--version", "v0.1.0", "--bin-dir", join(dir, `bin-plain-${slug}`), "--skip-tools"],
        { ...mirrorEnv(plainOrigin), PATH: path, OCC_LOG_FILE: plainLog },
        cwd,
      );
      assert.equal(plainRun.code, 0, plainRun.stderr);
      assert.match(await readFile(plainLog, "utf8"), /^ARGS:dev up$/m);

      // --no-start skips invoking occ dev up.
      const noStartLog = join(dir, `no-start-${slug}.log`);
      const noStartRun = await runBash(
        installScriptPath,
        [
          "--version",
          "v0.1.0",
          "--bin-dir",
          join(dir, `bin-nostart-${slug}`),
          "--skip-tools",
          "--no-start",
        ],
        { ...mirrorEnv(openOrigin), PATH: path, OCC_LOG_FILE: noStartLog },
        cwd,
      );
      assert.equal(noStartRun.code, 0, noStartRun.stderr);
      assert.match(
        noStartRun.stdout,
        /start a local OpenClaw Enterprise stack with occ v0\.1\.0 \(standalone or from a source checkout\)/,
      );
      await assert.rejects(stat(noStartLog), { code: "ENOENT" });
    });
  }
});

test("404 or non-tag redirect on /releases/latest reports a friendly no-published-release error", async (t) => {
  const dir = await temporaryDirectory(t, "install-script-404-");
  const missingBin = join(dir, "never-created");
  let mode: "404" | "index" = "404";
  const { origin } = await startFixtureServer(t, (req, res) => {
    if (req.url === "/releases/latest" && mode === "index") {
      res.writeHead(302, { location: "/releases" }).end();
      return;
    }
    if (req.url === "/releases" && mode === "index") {
      res.writeHead(200).end("no releases yet");
      return;
    }
    res.writeHead(404).end("not found");
  });

  const notFound = await runBash(installScriptPath, ["--bin-dir", missingBin, "--no-start"], {
    ...mirrorEnv(origin),
  });
  assert.notEqual(notFound.code, 0);
  assert.match(notFound.stderr, /No published occ CLI release was found yet/);
  await assert.rejects(stat(missingBin), { code: "ENOENT" });

  mode = "index";
  const redirectedToIndex = await runBash(
    installScriptPath,
    ["--bin-dir", missingBin, "--no-start"],
    { ...mirrorEnv(origin) },
  );
  assert.notEqual(redirectedToIndex.code, 0);
  assert.match(redirectedToIndex.stderr, /No published occ CLI release was found yet/);
  await assert.rejects(stat(missingBin), { code: "ENOENT" });
});

test("PATH hint safely escapes metacharacters and loopback redirects never leave loopback", async (t) => {
  const platform = currentPlatform();
  if (!platform) {
    t.skip("unsupported test host platform");
    return;
  }
  const dir = await temporaryDirectory(t, "install-script-hardening-");
  const artifacts = await createSyntheticArtifacts(dir, platform);
  const minimalPath = await createMinimalToolPath(dir);
  const { origin } = await startFixtureServer(t, standardRoutes(artifacts, platform));

  // Spaces, quotes, and command substitution in --bin-dir must be safely %q-escaped.
  const marker = join(dir, "pwned");
  const weirdBin = join(dir, `bin with space "$(touch ${marker})" 'q'`);
  const weirdRun = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", weirdBin, "--skip-tools", "--no-start"],
    { ...mirrorEnv(origin), PATH: minimalPath },
  );
  assert.equal(weirdRun.code, 0, weirdRun.stderr);
  const exportLine = weirdRun.stdout
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("export PATH="));
  assert.ok(exportLine, `missing export PATH hint in:\n${weirdRun.stdout}`);
  const evaluatedPath = execFileSync(
    bashPath,
    ["--norc", "-c", `${exportLine}; printf '%s' "$PATH"`],
    {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  assert.equal(evaluatedPath, `${weirdBin}:/usr/bin:/bin`);
  await assert.rejects(stat(marker), { code: "ENOENT" });

  // Use the same local listener to detect unexpected proxy traffic and followed redirects.
  const { origin: proxyOrigin, requests: proxyRequests } = await startFixtureServer(
    t,
    (_req, res) => {
      res.writeHead(502).end("unexpected proxy or redirect request");
    },
  );
  // Even without a caller-supplied no_proxy list, a local mirror must stay local.
  const direct = await runBash(
    installScriptPath,
    ["--bin-dir", join(dir, "bin-direct"), "--skip-tools", "--no-start"],
    {
      ...mirrorEnv(origin),
      PATH: minimalPath,
      http_proxy: proxyOrigin,
      NO_PROXY: "",
      no_proxy: "",
    },
  );
  assert.equal(direct.code, 0, direct.stderr);
  assert.deepEqual(proxyRequests, []);

  // localhost reaches the listener but is outside the numeric loopback allowlist.
  const alias = `localhost:${new URL(proxyOrigin).port}`;
  let redirectLocation = "";
  const { origin: redirectOrigin } = await startFixtureServer(t, (req, res) => {
    if (req.url === "/releases/latest" || req.url === "/releases/download/v0.1.0/SHA256SUMS") {
      res.writeHead(302, { location: redirectLocation }).end();
      return;
    }
    res.writeHead(404).end();
  });
  const redirectEnv = { ...mirrorEnv(redirectOrigin), PATH: minimalPath };
  for (const location of [
    `http://${alias}/releases/tag/v0.1.0`,
    `https://${alias}/releases/tag/v0.1.0`,
    `//${alias}/releases/tag/v0.1.0`,
  ]) {
    redirectLocation = location;
    const latestBlocked = await runBash(
      installScriptPath,
      ["--bin-dir", join(dir, "bin-redir-latest"), "--skip-tools", "--no-start"],
      redirectEnv,
    );
    assert.notEqual(latestBlocked.code, 0, `expected rejection for redirect to ${location}`);
    assert.match(latestBlocked.stderr, /Refusing off-loopback redirect/);
  }

  redirectLocation = `http://${alias}/unexpected-checksum`;
  const dlBlocked = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", join(dir, "bin-redir-dl"), "--skip-tools", "--no-start"],
    redirectEnv,
  );
  assert.notEqual(dlBlocked.code, 0);
  assert.match(dlBlocked.stderr, /Refusing HTTP 302 redirect/);

  // Keep this control on loopback even if curl follows the redirect before the script can reject it.
  const curlHome = join(dir, "curl-home");
  await mkdir(curlHome);
  await writeFile(join(curlHome, ".curlrc"), "location\n");
  redirectLocation = `${proxyOrigin}/unexpected-redirect`;
  const configured = await runBash(
    installScriptPath,
    ["--version", "v0.1.0", "--bin-dir", join(dir, "bin-curlrc"), "--skip-tools", "--no-start"],
    { ...redirectEnv, CURL_HOME: curlHome },
  );
  assert.notEqual(configured.code, 0);
  assert.match(configured.stderr, /Refusing HTTP 302 redirect/);
  assert.deepEqual(proxyRequests, []);
});
