import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import { startGitSmartHttpFixture } from "../fixtures/repository-credentials/git.ts";
import {
  cleanEnvironment,
  run,
  temporaryDirectory,
} from "../fixtures/repository-credentials/process.ts";

async function destinations(cwd: string, repository: string, access: "read" | "write") {
  const policy = {
    driverId: "sandbox",
    implementation: "strands-box",
    version: 1,
    defaults: {},
    additions: [],
    repositoryNetworkPolicy: admitRepositoryNetworkPolicy(
      [{ repository, access }],
      [{ repository, access: "write" }],
    ),
  };
  const layout = {
    name: "git",
    command: ["/usr/bin/git"],
    workspace: "/workspace",
    read: [],
    write: [],
    exec: [],
  };
  const delegation = (repo: string, limit: string) => ({
    binary: "/**",
    repositoryNetworkPolicyCeiling: [{ repository: repo, access: limit }],
  });
  const paths = ["policy", "delegation", "layout"].map((name) => join(cwd, name + ".json"));
  for (const [index, body] of [policy, delegation(repository, "write"), layout].entries()) {
    await writeFile(paths[index]!, JSON.stringify(body));
  }
  const args = ["scripts/render-strands-box-git.ts", ...paths];
  const rendered = await run(process.execPath, args);
  // Refuse the same policy if its repository or requested access exceeds the independent ceiling.
  await writeFile(
    paths[1]!,
    JSON.stringify(
      access === "write" ? delegation(repository, "read") : delegation("other/repository", "write"),
    ),
  );
  const denied = await run(process.execPath, args, { allowFailure: true });
  assert.equal(denied.code, 1);
  assert.equal(denied.stdout, "");
  if (access === "read") {
    // A standalone Box cannot enforce an executable restriction or accept legacy delegation.
    for (const selector of [{ binary: "/usr/bin/git" }, { subject: "agent" }]) {
      await writeFile(
        paths[1]!,
        JSON.stringify({ ...delegation(repository, "write"), ...selector }),
      );
      const refused = await run(process.execPath, args, { allowFailure: true });
      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, "");
    }
  }
  const files = JSON.parse(rendered.stdout);
  // Parse the file Box would consume independently of the writer's quoting and layout.
  const { stdout } = await run(
    "python3",
    [
      "-I",
      "-c",
      'import json,sys,tomllib; print(json.dumps(tomllib.load(sys.stdin.buffer)["egress"]["git"]["destinations"]))',
    ],
    { input: files["box.toml"] },
  );
  return JSON.parse(stdout) as unknown;
}

test("stock Git destinations match real smart HTTP and the remote decides which refs may change", async (t) => {
  const key = randomBytes(32).toString("hex");
  const authorization = "Basic " + Buffer.from("x-access-token:" + key).toString("base64");
  const arrivals: string[] = [];
  const remote = await startGitSmartHttpFixture(t, {
    authorize: (header) => header === authorization,
    observeRequest: (method, url) => arrivals.push(method + " " + url),
  });
  const url = remote.origin + "/" + remote.repository + ".git";
  // Keep Git on loopback. Compare the observed paths under the renderer’s fixed authority.
  const observedDestinations = (requests: string[]) =>
    requests.map(
      (request) => "github.com:443" + new URL(request.split(" ")[1]!, remote.origin).pathname,
    );
  const cwd = await temporaryDirectory(t, "box-git-");
  // This client supplies a disposable credential directly. No Box proxy runs in this wire check.
  const env = cleanEnvironment({
    HOME: cwd,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_SSL_CAINFO: remote.tls.certFile,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "http.extraHeader",
    GIT_CONFIG_VALUE_2: "Authorization: " + authorization,
  });
  const git = (args: string[]) => run("git", ["-c", "protocol.version=0", ...args], { cwd, env });
  await git(["init", "--initial-branch=main"]);
  await git(["fetch", url, "main"]);
  const seed = await remote.ref("refs/heads/main");
  assert.equal((await git(["rev-parse", "FETCH_HEAD"])).stdout.trim(), seed);
  const base = "/" + remote.repository + ".git";
  const fetchWire = arrivals.splice(0);
  assert.deepEqual(fetchWire, [
    "GET " + base + "/info/refs?service=git-upload-pack",
    "POST " + base + "/git-upload-pack",
  ]);
  const read = observedDestinations(fetchWire);
  const readConfig = await destinations(cwd, remote.repository, "read");
  assert.deepEqual(readConfig, read);

  // Fetch into an empty repository so the v2 client must transfer the seed.
  // A requested v2 header alone cannot distinguish a silent fallback to v0.
  const v2 = await temporaryDirectory(t, "box-git-v2-");
  await git(["init", "--initial-branch=main", v2]);
  const traceStart = remote.trace.length;
  await run("git", ["-c", "protocol.version=2", "fetch", url, "main"], { cwd: v2, env });
  assert.equal(remote.trace[traceStart]?.gitProtocol, "version=2");
  const fetched = await git(["-C", v2, "rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  assert.equal(fetched.stdout.trim(), seed);
  const v2Wire = arrivals.splice(0);
  assert.ok(v2Wire.length >= 3, "expected discovery and at least two upload-pack requests");
  assert.equal(v2Wire[0], fetchWire[0]);
  for (const request of v2Wire.slice(1)) {
    assert.equal(request, fetchWire[1]);
  }
  assert.deepEqual([...new Set(observedDestinations(v2Wire))], readConfig);

  await git(["reset", "--hard", "FETCH_HEAD"]);
  const commit = async (message: string) => {
    await git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      message,
    ]);
    return (await git(["rev-parse", "HEAD"])).stdout.trim();
  };
  // A branch can itself be named "refs/heads/contribution". Only its full ref should resolve.
  const shorterRef = "refs/heads/contribution";
  const branch = "refs/heads/" + shorterRef;
  const first = await commit("first");
  const push = ["push", "--atomic", url, "HEAD:" + branch];
  await git(push);
  assert.equal(await remote.ref(branch), first);
  await assert.rejects(remote.ref(shorterRef), { message: "command failed (exit 128)" });
  const wire = [
    "GET " + base + "/info/refs?service=git-receive-pack",
    "POST " + base + "/git-receive-pack",
  ];
  const pushWire = arrivals.splice(0);
  assert.deepEqual(pushWire, wire);
  // The real push discovers the service on a Read destination, but its POST
  // has no Read destination. This compares the configuration, before any Box run.
  const [discovery, receive] = observedDestinations(pushWire);
  assert.ok(readConfig.includes(discovery!));
  assert.ok(!readConfig.includes(receive!));
  assert.deepEqual(await destinations(cwd, remote.repository, "write"), [
    ...new Set([...read, ...observedDestinations(pushWire)]),
  ]);

  // Both pushes use the same URLs. Only the remote sees the protected ref in the second update.
  const protectedRef = "refs/heads/existing-branch";
  await writeFile(
    join(remote.bare, "hooks/pre-receive"),
    `#!/bin/sh
while read -r old new ref; do
  if test "$ref" = "${protectedRef}"; then
    echo "protected fixture branch" >&2
    exit 1
  fi
done
`,
    { mode: 0o700 },
  );
  const second = await commit("second");
  assert.notEqual(first, second);
  const denied = await run("git", [...push, "HEAD:" + protectedRef], {
    cwd,
    env,
    allowFailure: true,
  });
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /protected fixture branch/u);
  assert.deepEqual(arrivals.splice(0), wire);
  assert.equal(await remote.ref(branch), first);
  assert.equal(await remote.ref(protectedRef), seed);
  await git(push);
  assert.equal(await remote.ref(branch), second);
  assert.deepEqual(arrivals.splice(0), wire);

  // A client without the credential fails at discovery, before a receive-pack POST.
  const unauthenticated = await run("git", [...push, "HEAD:" + protectedRef], {
    cwd,
    env: { ...env, GIT_CONFIG_VALUE_2: "Authorization:" },
    allowFailure: true,
  });
  assert.equal(unauthenticated.code, 128);
  assert.match(unauthenticated.stderr, /401|Authentication failed|terminal prompts disabled/u);
  assert.deepEqual(arrivals, [wire[0]]);
  assert.equal(await remote.ref(branch), second);
  assert.equal(await remote.ref(protectedRef), seed);
});
