import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { describe, it, test, type TestContext } from "node:test";
import { createServer } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import type { RepositoryCredentialSessionResult } from "../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import {
  writeClientConfiguration,
  encodeRepositoryCredentialSessionFiles,
  readClientConfiguration,
  requireGhMaterial,
} from "../../apps/controller/src/drivers/repo/github/access/client/config.ts";
import { launchClient } from "../../apps/controller/src/drivers/repo/github/access/client/launch.ts";
import {
  prepareNativeGitConfiguration,
  renderNativeGitConfiguration,
} from "../../apps/controller/src/drivers/repo/github/access/client/native-git.ts";
import { readRuntimeRepositoryManifest } from "../../apps/controller/src/drivers/repo/github/access/client/manifest.ts";
import { createNativeClientMaterial } from "../fixtures/repository-credentials/clients.ts";
import { startCredentialServiceFixture } from "../fixtures/repository-credentials/service-fixture.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { fileCompileCache } from "../helpers/compile-cache.ts";
import { socketDirectory } from "../helpers/socket-directory.ts";
import { relaySockets } from "../helpers/socket-relay.ts";
import {
  cleanEnvironment,
  listen,
  run,
  temporaryDirectory,
} from "../fixtures/repository-credentials/process.ts";

// Both process-wide child_process mocks run before the concurrent suite.
const launcher = resolve("apps/controller/src/drivers/repo/github/access/client/launch.ts");
const helper = resolve("apps/controller/src/drivers/repo/github/access/client/git-helper.ts");
const opened: RepositoryCredentialSessionResult = {
  session: {
    sessionId: "session-test",
    state: "OPEN",
    deadlineWallMs: Date.now() + 86400000,
    binding: {
      providerInstanceId: "provider-test",
      repositoryId: "repository-test",
      grantId: "grant-test",
    },
    activeUses: 0,
    cleanup: {
      active: 0,
      pending: 0,
      revoked: 0,
      expired: 0,
      uncertain: 0,
      auxiliaryPending: false,
    },
  },
  bearer: "controlled_gateway_bearer_0000000000000000000000",
  client: {
    gatewayOrigin: "https://credentials.example.test",
    gitRemote: "https://credentials.example.test/example/project.git",
    gitUsername: "gateway-session",
    canonicalApiHost: "github.com",
    apiHost: "credentials.example.test",
    repository: "example/project",
  },
};
function operatorRequest() {
  return {
    namespaceId: "namespace-test",
    repositoryRef: "project",
    durationSeconds: 60,
    profile: "git-write",
    preparedOnly: true,
    deadlineWallMs: Date.now() + 60_000,
    expectedBinding: opened.session.binding,
  };
}

const protocol = (path = "example/project.git", extra = "") =>
  `protocol=https\nhost=credentials.example.test\npath=${path}\n${extra}\n`;
// Children get an allowlisted environment, so they only share the Node compile cache when
// it is passed explicitly. Git starts the credential helper, and in the push-policy case
// the hook dispatcher for every hook (three times per ref update), as Node children.
const compileCache = await fileCompileCache("repository-credentials-client-config");
const clean = (extra: NodeJS.ProcessEnv = {}) =>
  cleanEnvironment({ NODE_COMPILE_CACHE: compileCache, ...extra });
const gitEnvironment = (root: string, extra: NodeJS.ProcessEnv = {}) => {
  const env: NodeJS.ProcessEnv = clean({
    HOME: root,
    GIT_CONFIG_SYSTEM: join(root, "gitconfig"),
    ...extra,
  });
  delete env.GIT_CONFIG_NOSYSTEM;
  return env;
};
const git = (root: string, args: string[], input?: string) =>
  run("/usr/bin/git", args, { env: gitEnvironment(root), input, allowFailure: true });

test("gh refuses mixed and unsafe session files before starting a child", async (t) => {
  const parent = await temporaryDirectory(t);
  const session = join(parent, "session");
  await writeClientConfiguration(opened, session, undefined);
  const configuration = await readClientConfiguration(session);
  const bearer = join(session, "bearer");
  const hosts = join(session, "gh", "hosts.yml");
  const originalHosts = await readFile(hosts, "utf8");
  await requireGhMaterial(configuration, session);

  const spawned: string[] = [];
  t.mock.method(childProcess, "spawn", () => {
    spawned.push("spawn");
    throw new Error("unexpected-child");
  });
  t.mock.method(childProcess, "spawnSync", () => {
    spawned.push("spawnSync");
    throw new Error("unexpected-child");
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const refuses = async (reason: RegExp) => {
    await assert.rejects(launchClient(session, "gh", ["api", "repos/example/project"]), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, reason);
      assert.equal(error.message.includes(opened.bearer), false);
      return true;
    });
    assert.deepEqual(spawned, []);
  };

  const otherBearer = "another_valid_gateway_bearer_00000000000000";
  await writeFile(hosts, originalHosts.replace(opened.bearer, otherBearer));
  await refuses(/invalid-client-gh-material/);
  await writeFile(hosts, originalHosts.replace("credentials.example.test", "other.example.test"));
  await refuses(/invalid-client-gh-material/);
  await writeFile(hosts, originalHosts.replace("github.com", "other.example.test"));
  await refuses(/invalid-client-gh-material/);
  await writeFile(hosts, originalHosts);
  await writeFile(bearer, otherBearer);
  await refuses(/invalid-client-gh-material/);
  await writeFile(bearer, "invalid bearer");
  await refuses(/invalid-client-gh-material/);
  await writeFile(bearer, opened.bearer);
  await chmod(hosts, 0o644);
  await refuses(/unsafe-client-file/);
  await chmod(hosts, 0o600);
  await rm(hosts);
  await refuses(/ENOENT/);
  await writeFile(hosts, "x".repeat(16 * 1024 + 1), { mode: 0o600 });
  await refuses(/unsafe-client-file/);
  await rm(hosts);
  const saved = join(session, "gh", "hosts.saved");
  await writeFile(saved, originalHosts, { mode: 0o600 });
  await symlink(saved, hosts);
  await refuses(/ELOOP/);
  await rm(hosts);
  await link(saved, hosts);
  await refuses(/unsafe-client-file/);
  await rm(hosts);
  await rename(saved, hosts);
  const savedBearer = join(session, "bearer.saved");
  await rename(bearer, savedBearer);
  await symlink(savedBearer, bearer);
  await refuses(/ELOOP/);
  await rm(bearer);
  await link(savedBearer, bearer);
  await refuses(/unsafe-client-file/);
});

test("gh rechecks expiry after reading private session files", async (t) => {
  const parent = await temporaryDirectory(t);
  const session = join(parent, "session");
  await writeClientConfiguration(opened, session, undefined);
  const spawned: string[] = [];
  t.mock.method(childProcess, "spawn", () => {
    spawned.push("spawn");
    throw new Error("unexpected-child");
  });
  t.mock.method(childProcess, "spawnSync", () => {
    spawned.push("spawnSync");
    throw new Error("unexpected-child");
  });
  let checks = 0;
  t.mock.method(Date, "now", () =>
    checks++ === 0 ? opened.session.deadlineWallMs - 1 : opened.session.deadlineWallMs,
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(
    launchClient(session, "gh", ["api", "repos/example/project"]),
    /repository-session-expired/,
  );
  assert.equal(checks, 2);
  assert.deepEqual(spawned, []);
});

const malformedSessionIds: readonly unknown[] = [
  undefined,
  null,
  123,
  true,
  ["session-test"],
  "",
  "a".repeat(129),
  "a.b",
  " a",
  "a\n",
];

// Call the encoder with deliberately malformed wire data at its runtime boundary.
function encodeUnchecked(input: unknown): unknown {
  return Reflect.apply(encodeRepositoryCredentialSessionFiles, undefined, [input]);
}

// Join both workers before surfacing a failure so no Git process races fixture cleanup.
async function runPushPairs(tasks: readonly (() => Promise<void>)[]): Promise<void> {
  const pending = tasks.values();
  const push = async () => {
    for (const task of pending) {
      await task();
    }
  };
  const results = await Promise.allSettled([push(), push()]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}

function reachedReceivePack(entries: readonly unknown[]): boolean {
  return entries.some((entry) => {
    assert.ok(entry && typeof entry === "object" && "path" in entry);
    assert.ok(typeof entry.path === "string");
    return entry.path.endsWith("/git-receive-pack");
  });
}

async function loopbackBrokerTunnel(t: TestContext, port: number) {
  // Preserve the service's canonical HTTPS origin while tunneling stock Git to
  // its ephemeral loopback listener. TLS, authentication and Git RPC remain real.
  const proxy = createHttpServer();
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== "localhost:443") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    // Bytes the client sent after CONNECT go first; the socket queues them until connected.
    upstream.write(head);
    relaySockets(socket, upstream);
  });
  return (await listen(t, proxy)).replace("https:", "http:");
}

describe("repository credential client configuration", { concurrency: 2 }, () => {
  it("published client files stay owner-readable when umask masks owner read", async (t) => {
    const parent = await realpath(await temporaryDirectory(t));
    const session = join(parent, "session");
    const script = `
    import { lstat, readFile } from "node:fs/promises";
    import { join } from "node:path";
    import { writeClientConfiguration, readClientConfiguration } from ${JSON.stringify(
      resolve("apps/controller/src/drivers/repo/github/access/client/config.ts"),
    )};
    process.umask(0o400);
    await writeClientConfiguration(${JSON.stringify(opened)}, ${JSON.stringify(session)}, undefined);
    const mode = (await lstat(join(${JSON.stringify(session)}, "client.json"))).mode & 0o777;
    const directory = (await lstat(${JSON.stringify(session)})).mode & 0o777;
    await readClientConfiguration(${JSON.stringify(session)});
    await readFile(join(${JSON.stringify(session)}, "bearer"));
    process.stdout.write(JSON.stringify({ mode, directory }));
  `;
    const result = childProcess.spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { mode: 0o600, directory: 0o700 });
  });

  it("session ID encoder rejects nonstring and out-of-grammar material", () => {
    for (const sessionId of malformedSessionIds) {
      const { sessionId: _omitted, ...status } = opened.session;
      const session = sessionId === undefined ? status : { ...status, sessionId };
      assert.throws(
        () => encodeUnchecked({ ...opened, session }),
        { message: "invalid-client-configuration" },
        `sessionId=${JSON.stringify(sessionId)}`,
      );
    }
  });

  it("session ID reader rejects nonstring and out-of-grammar material", async (t) => {
    const parent = await temporaryDirectory(t);
    const fields = {
      deadlineWallMs: opened.session.deadlineWallMs,
      client: opened.client,
      hasPublicCa: false,
    };
    for (const sessionId of malformedSessionIds) {
      await writeFile(join(parent, "client.json"), JSON.stringify({ ...fields, sessionId }), {
        mode: 0o600,
      });
      await assert.rejects(
        readClientConfiguration(parent),
        { message: "invalid-client-configuration" },
        `sessionId=${JSON.stringify(sessionId)}`,
      );
    }
  });

  it("session ID strings retain their value through encoding and private-file reading", async (t) => {
    const parent = await temporaryDirectory(t);
    for (const sessionId of [
      "a",
      "a".repeat(128),
      "null",
      "123",
      "undefined",
      "_session",
      "-session",
      "AZaz09_-",
    ]) {
      const files = encodeRepositoryCredentialSessionFiles({
        ...opened,
        session: { ...opened.session, sessionId },
      });
      const expected = {
        sessionId,
        deadlineWallMs: opened.session.deadlineWallMs,
        client: opened.client,
        hasPublicCa: false,
      };
      assert.equal(files["client.json"], JSON.stringify(expected) + "\n");
      await writeFile(join(parent, "client.json"), files["client.json"], { mode: 0o600 });
      assert.deepEqual(await readClientConfiguration(parent), expected);
    }
  });

  it("session ID encoder serializes the validated value and refuses invalid bearer first", () => {
    let reads = 0;
    const input = {
      ...opened,
      session: {
        ...opened.session,
        get sessionId() {
          reads += 1;
          return reads === 1 ? "session-test" : null;
        },
      },
    };
    assert.throws(() => encodeUnchecked({ ...input, bearer: "invalid" }), {
      message: "invalid-client-configuration",
    });
    assert.equal(reads, 0);
    const encoded = encodeUnchecked(input);
    assert.ok(encoded && typeof encoded === "object" && "client.json" in encoded);
    assert.ok(typeof encoded["client.json"] === "string");
    const parsed: unknown = JSON.parse(encoded["client.json"]);
    assert.ok(parsed && typeof parsed === "object" && "sessionId" in parsed);
    assert.equal(parsed.sessionId, "session-test");
    assert.equal(reads, 1);
  });

  it("push-ref policies use the existing complete client metadata size limit", () => {
    const encode = (rules: string[]) =>
      encodeRepositoryCredentialSessionFiles({
        ...opened,
        client: { ...opened.client, pushRefAllowlist: rules },
      });
    const rules = Array.from(
      { length: 40 },
      (_, index) => `refs/heads/${"topic/".repeat(45)}${index}`,
    );
    const encoded = encode(rules);
    const parsed: unknown = JSON.parse(encoded["client.json"]);
    assert.ok(parsed && typeof parsed === "object" && "client" in parsed);
    const { client } = parsed;
    assert.ok(client && typeof client === "object" && "pushRefAllowlist" in client);
    assert.ok(Array.isArray(client.pushRefAllowlist));
    assert.equal(client.pushRefAllowlist.length, 40);
    assert.throws(() => encode([...rules, ...rules]), /client-configuration-too-large/);
  });

  // The actual credential protocol protects endpoint authority, independent of Git command spelling.
  it("generated native configuration selects exact endpoint authority through stock Git", async (t) => {
    const material = await createNativeClientMaterial(t, [{ opened, repositoryRef: "project" }]);
    assert.equal(material.config.includes(opened.bearer), false);
    const [binding] = material.manifest.bindings;
    assert.ok(binding);
    for (const file of ["bearer", "client.json", "gitconfig", "gh/hosts.yml", "gh/config.yml"]) {
      assert.equal((await lstat(join(binding.directory, file))).mode & 0o777, 0o600);
    }
    for (const path of [
      "example/project",
      "EXAMPLE/PrOjEcT.git",
      "example/project.git",
      "example/project.git/",
    ]) {
      const result = await git(material.root, ["credential", "fill"], protocol(path));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes(`password=${opened.bearer}\n`), true);
      assert.equal(result.stderr.includes(opened.bearer), false);
      const url = await git(material.root, [
        "ls-remote",
        "--get-url",
        `https://github.com/${path}`,
      ]);
      assert.equal(url.stdout.trim(), `https://credentials.example.test/${path}`);
    }
    // The host rewrite routes unknown names too, but the helper grants no authority to them.
    for (const input of [
      protocol("example/other.git"),
      protocol("example/project.git/extra"),
      protocol("example/project.git.git"),
      protocol("example/%70roject.git"),
      protocol("example/../project.git"),
      protocol("example/project.git-extra"),
      protocol("example/project.git", "username=other\n"),
      protocol().replace("protocol=https", "protocol=http"),
      protocol().replace("host=credentials.example.test", "host=credentials.example.test:443"),
      protocol().replace("host=credentials.example.test", "host=elsewhere.example.test"),
    ]) {
      const result = await git(material.root, ["credential", "fill"], input);
      assert.notEqual(result.code, 0);
      assert.equal(result.stdout.includes(opened.bearer), false);
      assert.equal(result.stderr.includes(opened.bearer), false);
    }
    const accepted = await run(
      process.execPath,
      [helper, "manifest", material.root, material.manifest.generation, "get"],
      { env: clean(), input: protocol(undefined, "wwwauth[]=realm=café\n") },
    );
    assert.equal(accepted.code, 0);
    assert.equal(accepted.stdout.includes(`password=${opened.bearer}\n`), true);
    assert.equal(accepted.stderr, "");
    for (const input of [
      protocol() + "path=example/project.git\n",
      protocol().replace("\n\n", "\npath=example/project.git\n\n"),
      protocol(undefined, "wwwauth[]=" + "a".repeat(17000) + "\n"),
      protocol(undefined, "wwwauth[]=realm=ca\tfé\n"),
      protocol(undefined, "wwwauth[]=realm=ca\0fé\n"),
      protocol(undefined, "wwwauth[]=realm=ca\x7ffé\n"),
      protocol(undefined, "wwwauth[]\n"),
      protocol() + "\n",
      protocol().replace("example/project.git", "example/project.git\r"),
    ]) {
      const result = await run(
        process.execPath,
        [helper, "manifest", material.root, material.manifest.generation, "get"],
        { env: clean(), input, allowFailure: true },
      );
      assert.notEqual(result.code, 0);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "credential-helper-failed\n");
    }
    for (const operation of ["store", "erase"]) {
      const result = await run(
        process.execPath,
        [helper, "manifest", "/absent", "invalid", operation],
        { env: clean(), input: "ignored\n", allowFailure: true },
      );
      assert.equal(result.code, 0);
      assert.equal(result.stdout, "");
    }
  });

  it("single-session launcher preserves native Git signal exit statuses", async (t) => {
    const parent = await realpath(await temporaryDirectory(t));
    const session = join(parent, "signal-session");
    const repository = join(parent, "repository.git");
    await writeClientConfiguration(opened, session, undefined);
    const env = clean({ HOME: parent, GIT_CONFIG_GLOBAL: "/dev/null" });
    await run("/usr/bin/git", ["init", "--bare", "--quiet", repository], { env });

    // Numeric Git errors must remain numeric; only signal termination gets 128 + signal.
    const invalid = await run(
      process.execPath,
      [launcher, session, "git", "-C", repository, "rev-parse", "--verify", "missing-ref"],
      { env, allowFailure: true },
    );
    assert.equal(invalid.code, 128);
    for (const [signal, expected] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] satisfies readonly (readonly [NodeJS.Signals, number])[]) {
      const child = childProcess.spawn(
        process.execPath,
        [launcher, session, "git", "-C", repository, "cat-file", "--batch"],
        { env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      let output = "";
      let errors = "";
      const ready = Promise.withResolvers<void>();
      const close = new Promise<{ code: number | null; endedBy: NodeJS.Signals | null }>(
        (resolve) => {
          child.once("error", ready.reject);
          child.once("close", (code, endedBy) => {
            ready.reject(new Error("Git ended before readiness"));
            resolve({ code, endedBy });
          });
        },
      );
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes(`${"0".repeat(40)} missing\n`)) {
          ready.resolve();
        }
      });
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      child.stdin.on("error", () => {});
      const pid = child.pid;
      const stop = () => {
        if (pid === undefined) {
          return;
        }
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
            throw error;
          }
        }
      };
      // A hang guard only: on a loaded host, 10 s could expire after readiness and
      // kill Git before the process check below.
      const timer = setTimeout(() => {
        ready.reject(new Error("native Git signal test timed out"));
        stop();
      }, 30000);
      try {
        // A batch reply proves Git is alive, not that the launcher installed its handlers.
        // Signal the owned native child to exercise the launcher's child-exit mapping.
        child.stdin.write(`${"0".repeat(40)}\n`);
        await ready.promise;
        assert.ok(pid);
        const processes = await run("/bin/ps", ["-axo", "pid=,ppid=,comm="], { env });
        const children = processes.stdout
          .split("\n")
          .map((line) => line.trim().split(/\s+/))
          .filter((fields) => Number(fields[1]) === pid);
        assert.equal(children.length, 1, "launcher must own exactly one native Git child");
        const [gitChild] = children;
        assert.ok(gitChild);
        const [gitPid, , command] = gitChild;
        assert.ok(command && gitPid && /^[1-9]\d*$/.test(gitPid));
        assert.match(command, /(?:^|\/)git$/);
        process.kill(Number(gitPid), signal);
        const result = await close;
        assert.equal(result.endedBy, null, errors);
        assert.equal(result.code, expected, `${signal}: ${errors}`);
      } finally {
        clearTimeout(timer);
        stop();
        await close;
      }
    }
  });

  it("single-session operator helper remains usable and rejects unsafe material", async (t) => {
    const parent = await temporaryDirectory(t);
    const session = join(parent, "session");
    await writeClientConfiguration(opened, session, undefined);
    const invoke = (command: "git" | "gh", args: string[] = [], input?: string) =>
      run(process.execPath, [launcher, session, command, ...args], {
        env: clean({ HOME: parent }),
        input,
        allowFailure: true,
      });
    const filled = await invoke("git", ["credential", "fill"], protocol());
    assert.equal(filled.code, 0, filled.stderr);
    assert.equal(filled.stdout.includes(opened.bearer), true);
    const denied = await invoke("gh", ["api", "https://api.github.com/repos/example/project"]);
    assert.notEqual(denied.code, 0);
    assert.equal(denied.stdout, "");
    await assert.rejects(
      writeClientConfiguration(opened, session, undefined),
      /client-directory-exists/,
    );
    const unsafe = join(parent, "unsafe");
    await mkdir(unsafe);
    await chmod(unsafe, 0o755);
    await assert.rejects(
      writeClientConfiguration(opened, join(unsafe, "session"), undefined),
      /unsafe-client-directory/,
    );
    const alias = join(parent, "alias");
    await symlink(parent, alias);
    await assert.rejects(
      writeClientConfiguration(opened, join(alias, "session"), undefined),
      /unsafe-client-directory/,
    );
    const bearer = join(session, "bearer");
    await rename(bearer, `${bearer}.saved`);
    for (const makeUnsafe of [
      () => symlink(`${bearer}.saved`, bearer),
      () => link(`${bearer}.saved`, bearer),
      async () => {
        await writeFile(bearer, opened.bearer);
        await chmod(bearer, 0o644);
      },
    ]) {
      await makeUnsafe();
      const result = await invoke("git", ["credential", "fill"], protocol());
      assert.notEqual(result.code, 0);
      assert.equal(result.stdout.includes(opened.bearer), false);
      await rm(bearer);
    }
  });

  it("native preparer validates staged identity and writes exclusive final-path configuration", async (t) => {
    const material = await createNativeClientMaterial(t, [{ opened, repositoryRef: "project" }]);
    await rm(join(material.root, "gitconfig"));
    const finalRoot = join(material.root, "final destination 'quoted'");
    const [binding] = material.manifest.bindings;
    assert.ok(binding);
    const stagedBinding = {
      ...binding,
      directory: binding.directory.replace(material.root, finalRoot),
    };
    const staged = { ...material.manifest, bindings: [stagedBinding] };
    const manifestPath = join(material.root, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(staged), { mode: 0o600 });
    await prepareNativeGitConfiguration(material.root, finalRoot);
    const emitted = await readFile(join(material.root, "gitconfig"), "utf8");
    assert.equal((await lstat(join(material.root, "gitconfig"))).mode & 0o777, 0o600);
    assert.equal(emitted.includes(opened.bearer), false);
    const parsed = await git(material.root, [
      "config",
      "--get-all",
      "credential.https://credentials.example.test.helper",
    ]);
    assert.equal(parsed.code, 0, parsed.stderr);
    assert.match(parsed.stdout, /git-helper\.js.*manifest/);
    await assert.rejects(prepareNativeGitConfiguration(material.root, finalRoot), /EEXIST/);
    await rm(join(material.root, "gitconfig"));
    await symlink(join(material.root, "manifest.json"), join(material.root, "gitconfig"));
    await assert.rejects(prepareNativeGitConfiguration(material.root, finalRoot), /EEXIST/);
    await rm(join(material.root, "gitconfig"));
    const mismatched = {
      ...stagedBinding,
      client: { ...stagedBinding.client, repository: "example/other" },
    };
    await writeFile(manifestPath, JSON.stringify({ ...staged, bindings: [mismatched] }), {
      mode: 0o600,
    });
    await assert.rejects(
      prepareNativeGitConfiguration(material.root, finalRoot),
      /invalid-repository-material/,
    );
    await assert.rejects(lstat(join(material.root, "gitconfig")), /ENOENT/);
  });

  it("same-origin trust and canonical host conflicts prevent native configuration publication", async (t) => {
    const second = { ...opened, session: { ...opened.session, sessionId: "second" } };
    await assert.rejects(
      createNativeClientMaterial(t, [
        { opened, repositoryRef: "first", publicCa: Buffer.from("public-ca-one") },
        { opened: second, repositoryRef: "second", publicCa: Buffer.from("public-ca-two") },
      ]),
      /conflicting-gateway-trust/,
    );
    await assert.rejects(
      createNativeClientMaterial(t, [
        { opened, repositoryRef: "first" },
        {
          opened: {
            ...second,
            client: {
              ...second.client,
              gatewayOrigin: "https://other.example.test",
              gitRemote: "https://other.example.test/example/project.git",
              apiHost: "other.example.test",
            },
          },
          repositoryRef: "second",
        },
      ]),
      /multiple-gateway-origins-for-host/,
    );
    const material = await createNativeClientMaterial(t, [{ opened, repositoryRef: "project" }]);
    // Shell quoting and Git config quoting are independent; run the emitted helper from a quoted path.
    const quotedRoot = join(material.root, "client 'quoted'");
    const quotedDirectory = join(quotedRoot, "github/access/client");
    await mkdir(join(quotedRoot, "access"), { recursive: true });
    await cp(
      resolve("apps/controller/src/drivers/repo/access/client-contracts.ts"),
      join(quotedRoot, "access/client-contracts.ts"),
    );
    await cp(resolve("apps/controller/src/drivers/repo/github/access/client"), quotedDirectory, {
      recursive: true,
    });
    const quoted = join(quotedDirectory, "git-helper.ts");
    const config = await renderNativeGitConfiguration(
      await readRuntimeRepositoryManifest(material.root),
      material.root,
      { node: process.execPath, helper: quoted },
    );
    await writeFile(join(material.root, "gitconfig"), config, { mode: 0o600 });
    const result = await git(material.root, ["credential", "fill"], protocol());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.includes(opened.bearer), true);
  });

  it(
    "actual native Git uses generated TLS and redirect defaults",
    { timeout: 30000 },
    async (t) => {
      const parent = await temporaryDirectory(t);
      const { key, cert, certPath } = await selfSigned(parent, {
        commonName: "localhost",
        subjectAltName: "IP:127.0.0.1",
      });
      const requests: { url: string | undefined; authorization: string | undefined }[] = [];
      let redirect = false;
      const server = createServer({ key, cert }, (request, response) => {
        requests.push({ url: request.url, authorization: request.headers.authorization });
        response.writeHead(
          redirect ? 302 : request.headers.authorization ? 403 : 401,
          redirect ? { location: "/redirected" } : { "www-authenticate": 'Basic realm="fixture"' },
        );
        response.end();
      });
      const origin = await listen(t, server);
      const input = {
        ...opened,
        client: {
          ...opened.client,
          gatewayOrigin: origin,
          gitRemote: `${origin}/example/project.git`,
          apiHost: "127.0.0.1",
        },
      };
      const untrusted = await createNativeClientMaterial(t, [
        { opened: input, repositoryRef: "project" },
      ]);
      const trusted = await createNativeClientMaterial(
        t,
        [{ opened: input, repositoryRef: "project" }],
        { ca: await readFile(certPath) },
      );
      const refused = await git(untrusted.root, [
        "ls-remote",
        "https://github.com/example/project",
      ]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /certificate|SSL/i);
      assert.equal(requests.length, 0);
      for (const path of ["example/project", "ExAmPlE/PrOjEcT.git"]) {
        requests.length = 0;
        const authenticated = await git(trusted.root, ["ls-remote", `https://github.com/${path}`]);
        assert.notEqual(authenticated.code, 0); // The controlled HTTPS peer deliberately returns 403 after authentication.
        assert.equal(requests.length, 2, authenticated.stderr);
        const [unauthenticated, retried] = requests;
        assert.ok(unauthenticated && retried);
        assert.equal(unauthenticated.authorization, undefined);
        assert.equal(
          retried.authorization,
          `Basic ${Buffer.from(`${opened.client.gitUsername}:${opened.bearer}`).toString("base64")}`,
        );
        assert.ok(requests.every(({ url }) => url?.startsWith(`/${path}/info/refs?`)));
        assert.equal(authenticated.stderr.includes(opened.bearer), false);
      }
      requests.length = 0;
      redirect = true;
      const redirected = await git(trusted.root, ["ls-remote", input.client.gitRemote]);
      assert.notEqual(redirected.code, 0);
      assert.equal(requests.length, 1, redirected.stderr);
      const [initial] = requests;
      assert.ok(initial);
      assert.equal(initial.authorization, undefined);
    },
  );

  it("encoded session files support the actual client without the operator writer", async (t) => {
    const parent = await temporaryDirectory(t);
    await mkdir(join(parent, "gh"), { mode: 0o700 });
    const files = encodeRepositoryCredentialSessionFiles(opened);
    for (const [name, value] of Object.entries(files)) {
      await writeFile(join(parent, name), value, { mode: 0o600 });
    }
    const result = await run(process.execPath, [launcher, parent, "git", "credential", "fill"], {
      env: clean({ HOME: parent }),
      input: protocol(),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(`password=${opened.bearer}\n`));
    assert.equal(result.stderr.includes(opened.bearer), false);
    const parsed: unknown = JSON.parse(files["client.json"]);
    assert.ok(parsed && typeof parsed === "object" && "hasPublicCa" in parsed);
    assert.equal(parsed.hasPublicCa, false);
  });

  it("operator rejects unsafe or conflicting bound request files before admission", async (t) => {
    const parent = await temporaryDirectory(t);
    const requestPath = join(parent, "request.json");
    const socket = join(await socketDirectory(t, "operator-control-"), "control.sock");
    const requests: { method: string | undefined; path: string | undefined; body: unknown }[] = [];
    // Observe the actual operator's HTTP boundary; this does not emulate admission.
    const server = createHttpServer(async (incoming, response) => {
      let body = "";
      for await (const chunk of incoming) {
        body += chunk;
      }
      requests.push({ method: incoming.method, path: incoming.url, body: JSON.parse(body) });
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not-found" }));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    server.listen(socket);
    await once(server, "listening");
    const request = operatorRequest();
    const invoke = (path: string | undefined, extra: string[] = []) =>
      run(
        process.execPath,
        [
          resolve("apps/controller/src/drivers/repo/github/access/client/operator.ts"),
          "open",
          "--socket",
          socket,
          "--output",
          join(parent, "session"),
          ...(path ? ["--request-json", path] : []),
          ...extra,
        ],
        { env: clean(), allowFailure: true },
      );
    // A valid request must reach the peer, so a dead socket cannot satisfy the
    // subsequent assertions that invalid files are rejected before admission.
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
    const admitted = await invoke(requestPath);
    assert.equal(admitted.code, 1);
    assert.equal(admitted.stdout, "");
    assert.match(
      admitted.stderr,
      /^credential-admission [0-9]{13}-[0-9a-f-]{36}; if the outcome is uncertain, inspect the original owner and use status for any known session\ncredential-operator-not-found\n$/,
    );
    assert.deepEqual(requests, [
      { method: "POST", path: "/v1/sessions", body: { ...request, durableAdmission: true } },
    ]);
    requests.length = 0;
    const refused = (result: Awaited<ReturnType<typeof run>>) => {
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "credential-operator-failed\n");
      assert.equal(requests.length, 0, "invalid request reached admission");
    };
    const { preparedOnly: _preparedOnly, ...unprepared } = request;
    for (const value of [
      unprepared,
      { ...request, preparedOnly: false },
      { ...request, bearer: "unexpected-secret-field" },
      { ...request, recoverOnly: false },
      { ...request, expectedBinding: { ...request.expectedBinding, token: "unexpected" } },
      { ...request, deadlineWallMs: "60000" },
    ]) {
      await writeFile(requestPath, JSON.stringify(value), { mode: 0o600 });
      refused(await invoke(requestPath));
    }
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
    // The retired command must fail before the broker can reserve an admission.
    const retired = await invoke(undefined, ["--duration-seconds", "60", "--profile", "git-write"]);
    assert.equal(retired.code, 1);
    assert.match(retired.stderr, /retired.*--request-json/);
    assert.equal(requests.length, 0);
    await chmod(requestPath, 0o644);
    refused(await invoke(requestPath));
    await chmod(requestPath, 0o600);
    const alias = join(parent, "alias.json");
    await symlink(requestPath, alias);
    refused(await invoke(alias));
  });

  it("operator open refuses an unusable --output before admission and names the rule", async (t) => {
    const parent = await temporaryDirectory(t);
    const socket = join(await socketDirectory(t, "operator-output-"), "control.sock");
    const requests: string[] = [];
    // A path that appears while the session is admitted, as from a concurrent operator.
    const racing = join(parent, "racing");
    // This peer answers with an admitted session in the owner's reply shape. It proves how the
    // actual operator handles a client directory it cannot publish, not admission itself.
    const server = createHttpServer(async (incoming, response) => {
      for await (const _chunk of incoming) {
        // Drain the request body.
      }
      requests.push(`${incoming.method} ${incoming.url}`);
      if (incoming.url === "/v1/sessions") {
        await mkdir(racing, { mode: 0o700 });
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          incoming.url === "/v1/sessions"
            ? opened
            : {
                ...opened.session,
                state: "CLOSED",
                cleanup: { ...opened.session.cleanup, auxiliaryPending: true },
              },
        ),
      );
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    server.listen(socket);
    await once(server, "listening");
    const requestPath = join(parent, "request.json");
    await writeFile(requestPath, JSON.stringify(operatorRequest()), { mode: 0o600 });
    const open = (output: string) =>
      run(
        process.execPath,
        [
          resolve("apps/controller/src/drivers/repo/github/access/client/operator.ts"),
          "open",
          "--socket",
          socket,
          "--output",
          output,
          "--request-json",
          requestPath,
        ],
        { env: clean(), allowFailure: true },
      );
    const refusedBeforeAdmission = async (output: string, refusal: string) => {
      requests.length = 0;
      const result = await open(output);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      // Only the fixed rule text: no admission, no session, no OS error or path.
      assert.equal(result.stderr, `${refusal}\ncredential-operator-failed\n`);
      assert.deepEqual(requests, []);
    };

    // A group-writable parent, such as a shared 0775 directory, is not private.
    const shared = join(parent, "shared");
    await mkdir(shared);
    await chmod(shared, 0o775);
    await refusedBeforeAdmission(
      join(shared, "session"),
      "unsafe-client-directory: the --output parent must be a real directory you own with no group or other access (0700); no ancestor may be a symbolic link, or group- or world-writable without the sticky bit",
    );
    await assert.rejects(lstat(join(shared, "session")), { code: "ENOENT" });

    // An existing output directory is never replaced.
    const existing = join(parent, "existing");
    await mkdir(existing, { mode: 0o700 });
    await refusedBeforeAdmission(
      existing,
      "client-directory-exists: the --output directory must not exist yet; choose a new path",
    );

    // A missing parent (here also a missing grandparent) gets its own reason, not the ENOENT text.
    await refusedBeforeAdmission(
      join(parent, "missing", "deeper", "session"),
      "client-parent-missing: the --output parent directory must exist; create it first with mode 0700",
    );
    await assert.rejects(lstat(join(parent, "missing")), { code: "ENOENT" });

    // The publish checks again: a path created after the early check refuses after admission,
    // keeps the session ID for cleanup and closes the session. The bearer never reaches output.
    requests.length = 0;
    const raced = await open(racing);
    assert.equal(raced.code, 1);
    assert.equal(raced.stdout, "");
    assert.match(raced.stderr, /client-configuration-failed session=session-test;/);
    assert.match(
      raced.stderr,
      /\nclient-directory-exists: the --output directory must not exist yet/,
    );
    assert.equal(raced.stderr.includes(opened.bearer), false);
    assert.deepEqual(requests, ["POST /v1/sessions", "POST /v1/sessions/session-test/close"]);
  });

  // Keep the long case late so it shares the CPU with fewer cases on a loaded host.
  it(
    "prepared push policy protects native destinations and preserves common-directory hooks",
    { timeout: 120000 },
    async (t) => {
      const origin = "https://localhost";
      const fixture = await startCredentialServiceFixture(t, {
        gateway: { listen: "127.0.0.1:0", publicOrigin: origin },
        pushRef: "refs/heads/exact",
      });
      assert.ok(fixture);
      const ca: unknown = fixture.tls.ca;
      assert.ok(Buffer.isBuffer(ca));
      const port: unknown = fixture.listeners.address.port;
      assert.ok(typeof port === "number" && Number.isInteger(port) && port > 0);
      const material = await createNativeClientMaterial(t, [
        { opened: fixture.opened, repositoryRef: "guarded", publicCa: ca },
      ]);
      const work = await temporaryDirectory(t);
      const proxyOrigin = await loopbackBrokerTunnel(t, port);
      const env = gitEnvironment(material.root, { https_proxy: proxyOrigin });
      const invoke = (args: string[], options: { allowFailure?: boolean } = {}) =>
        run("/usr/bin/git", args, { env, cwd: work, ...options });
      const snapshot = async () =>
        (
          await run("/usr/bin/git", ["for-each-ref", "--format=%(refname) %(objectname)"], {
            cwd: fixture.git.bare,
          })
        ).stdout;
      await invoke(["clone", "https://github.com/fixture/repository.git", "checkout"]);
      const checkout = join(work, "checkout");
      await invoke(["-C", checkout, "config", "user.name", "Native fixture"]);
      await invoke(["-C", checkout, "config", "user.email", "fixture@example.test"]);
      const marker = join(work, "pre-commit");
      const pushedInput = join(work, "pre-push");
      const pushedArguments = join(work, "pre-push-arguments");
      await writeFile(
        join(checkout, ".git/hooks/pre-commit"),
        "#!/bin/sh\nprintf 'called\\n' >> '" + marker + "'\n",
        { mode: 0o755 },
      );
      await writeFile(
        join(checkout, ".git/hooks/pre-push"),
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" +
          pushedArguments +
          "'\ncat > '" +
          pushedInput +
          "'\n",
        { mode: 0o755 },
      );
      await invoke(["-C", checkout, "commit", "--allow-empty", "-m", "Ordinary checkout commit"]);
      assert.equal(await readFile(marker, "utf8"), "called\n");
      const linked = join(work, "linked");
      await invoke(["-C", checkout, "worktree", "add", "--detach", linked]);
      await invoke(["-C", linked, "commit", "--allow-empty", "-m", "Linked worktree commit"]);
      assert.equal(await readFile(marker, "utf8"), "called\ncalled\n");
      const head = (await invoke(["-C", linked, "rev-parse", "HEAD"])).stdout.trim();
      await invoke(["-C", linked, "push", "origin", "HEAD:refs/heads/exact"]);
      assert.equal(await fixture.git.ref("refs/heads/exact"), head);
      assert.equal(
        await readFile(pushedArguments, "utf8"),
        "origin\nhttps://localhost/fixture/repository.git\n",
      );
      assert.equal(
        await readFile(pushedInput, "utf8"),
        "HEAD " + head + " refs/heads/exact " + "0".repeat(40) + "\n",
      );
      // Advance the same permitted ref for each spelling. A no-op push would
      // not exercise the hook or send receive-pack to the broker.
      const spellings = [
        "https://github.com/fixture/repository.git/",
        "https://github.com/fixture/repository/",
        "https://gateway-session@localhost/fixture/repository.git",
        "https://gateway-session@localhost/fixture/repository.git/",
      ];
      for (const destination of spellings) {
        await invoke([
          "-C",
          linked,
          "commit",
          "--allow-empty",
          "-m",
          "Advance the admitted branch",
        ]);
        const updated = (await invoke(["-C", linked, "rev-parse", "HEAD"])).stdout.trim();
        await invoke(["-C", linked, "push", destination, "HEAD:refs/heads/exact"]);
        assert.equal(await fixture.git.ref("refs/heads/exact"), updated);
      }
      await invoke(["-C", linked, "commit", "--allow-empty", "-m", "Attempt mixed push"]);
      const before = await snapshot();
      const gitTrace: readonly unknown[] = fixture.git.trace;
      const trace = gitTrace.length;
      await runPushPairs(
        [
          ...spellings.map((destination) => [destination, "HEAD:refs/heads/main"]),
          ["origin", "HEAD:refs/heads/exact", "HEAD:refs/heads/main"],
          ["origin", "HEAD:refs/tags/v1"],
          ["origin", ":refs/heads/main"],
          ["origin", "HEAD:refs/heads/agents/outside"],
        ].map((destinationAndRefs) => async () => {
          const denied = await invoke(["-C", linked, "push", ...destinationAndRefs], {
            allowFailure: true,
          });
          assert.notEqual(denied.code, 0, destinationAndRefs.join(" "));
          assert.match(
            denied.stderr,
            /repository-push-ref-not-allowed/,
            destinationAndRefs.join(" "),
          );
        }),
      );
      // Mixed-case HTTPS schemes must still engage the pre-push ref allowlist check rather
      // than failing open when hook-dispatch inspects the destination directly.
      const hookDispatch = resolve(
        "apps/controller/src/drivers/repo/github/access/client/hook-dispatch.ts",
      );
      for (const destination of [
        "HTTPS://localhost/fixture/repository.git",
        "HTTPS://github.com/fixture/repository.git",
        "HtTpS://gateway-session@localhost/fixture/repository.git",
      ]) {
        const refused = await run(
          process.execPath,
          [hookDispatch, "pre-push", "origin", destination],
          {
            env,
            cwd: linked,
            input: `HEAD ${head} refs/heads/main ${"0".repeat(40)}\n`,
            allowFailure: true,
          },
        );
        assert.notEqual(refused.code, 0, destination);
        assert.match(refused.stderr, /repository-push-ref-not-allowed/, destination);
      }
      assert.equal(await snapshot(), before);
      assert.equal(reachedReceivePack(gitTrace.slice(trace)), false);
      await invoke(["-C", linked, "push", "origin", ":refs/heads/exact"]);
      assert.equal(
        (await invoke(["-C", linked, "ls-remote", "origin", "refs/heads/exact"])).stdout,
        "",
      );
      await writeFile(join(checkout, ".git/hooks/pre-push"), "#!/bin/sh\nexit 7\n", {
        mode: 0o755,
      });
      const beforeVeto = await snapshot();
      const vetoTrace = gitTrace.length;
      const vetoed = await invoke(["-C", linked, "push", "origin", "HEAD:refs/heads/exact"], {
        allowFailure: true,
      });
      assert.notEqual(vetoed.code, 0);
      assert.equal(await snapshot(), beforeVeto);
      assert.equal(reachedReceivePack(gitTrace.slice(vetoTrace)), false);
    },
  );

  it("a public CA with a leading UTF-8 BOM stays usable by Git", async (t) => {
    const parent = await realpath(await temporaryDirectory(t));
    const { key, cert, certPath } = await selfSigned(parent, {
      commonName: "localhost",
      subjectAltName: "IP:127.0.0.1",
    });
    const pem = await readFile(certPath);
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), pem]);
    // The sender's UTF-8 check uses the default decoder, which accepts this file.
    new TextDecoder("utf-8", { fatal: true }).decode(withBom);
    const files = encodeRepositoryCredentialSessionFiles(opened, withBom);
    const caPath = join(parent, "ca.pem");
    const ca = files["ca.pem"];
    assert.ok(ca);
    await writeFile(caPath, ca, { mode: 0o600 });
    let requests = 0;
    const server = createServer({ key, cert }, (_request, response) => {
      requests++;
      response.writeHead(200);
      response.end();
    });
    const origin = await listen(t, server);
    const result = await run("/usr/bin/git", ["ls-remote", `${origin}/example/project.git`], {
      env: clean({
        HOME: parent,
        GIT_SSL_CAINFO: caPath,
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "maintenance.auto",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "http.sslCAInfo",
        GIT_CONFIG_VALUE_1: caPath,
      }),
      allowFailure: true,
    });
    assert.equal(result.stderr.includes("certificate verify locations"), false, result.stderr);
    assert.ok(requests > 0, result.stderr);
  });
});
