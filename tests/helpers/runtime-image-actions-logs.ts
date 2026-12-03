// Executed as the runtime image's configured user with --network=none.
// The loopback tunnel never opens an outbound socket.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

assert.ok(typeof process.getuid === "function" && process.getuid() !== 0);
const root = mkdtempSync(join(tmpdir(), "oce-job-log-"));
const key = join(root, "key.pem");
const cert = join(root, "cert.pem");
// Check the exact placeholder at the client boundary. This loopback package
// test does not establish substitution by a live OpenShell Provider.
const marker = "openshell:resolve:env:s" + randomBytes(32).toString("hex") + "_GITHUB_TOKEN";
const token = randomBytes(20).toString("hex");
const counter = join(root, "calls");
const audit =
  "data:text/javascript," +
  encodeURIComponent(
    `import {tracingChannel} from "node:diagnostics_channel"; import {appendFileSync} from "node:fs";tracingChannel("child_process.spawn").start.subscribe(({options})=>{if(options.file==="/usr/local/bin/gh")appendFileSync(process.env.COUNT_FILE,"g")});`,
  );
const signature = randomBytes(12).toString("hex");
// A file added to the working directory after this commit must never authorize
// a name from an untrusted log. The helper only reads the committed inventory.
function git(...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();
}
git("init", "--quiet", "--object-format=sha1");
mkdirSync(join(root, "tests/integration"), { recursive: true });
writeFileSync(
  join(root, "tests/integration/migrations.test.ts"),
  'throw Error("never execute fixture source");\n',
);
git("add", "tests/integration/migrations.test.ts");
const head = git("commit-tree", git("write-tree"), "-m", "Fixture");
writeFileSync(join(root, "tests/pin-9271.example.test.ts"), "");
const storage = "productionresultssa14.blob.core.windows.net";
const prefix = "/repositories/76/actions";
const calls: string[] = [];
let body = "";
let issueUrl = "";
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=api.github.com",
    "-addext",
    `subjectAltName=DNS:api.github.com,DNS:${storage}`,
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "ignore" },
);
const origin = createSecureServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  (req, res) => {
    const path = new URL(req.url!, "https://fixture.invalid").pathname;
    if (req.method === "POST") {
      assert.equal(req.headers.host, "api.github.com");
      assert.equal(req.url, "/repositories/76/issues");
      assert.equal(
        ["token " + marker, "Bearer " + marker].includes(req.headers.authorization ?? ""),
        true,
      );
      calls.push("create issue");
      res
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ number: 7, html_url: issueUrl }));
      return;
    }
    assert.equal(req.method, "GET");
    if (req.headers.host === storage) {
      assert.equal(path, "/log");
      assert.equal(req.headers.authorization === undefined, true);
      assert.equal(req.headers.cookie === undefined, true);
      assert.equal(req.headers["proxy-authorization"] === undefined, true);
      calls.push("storage");
      res.writeHead(200, { "content-type": "text/plain" }).end(body);
      return;
    }
    assert.equal(req.headers.host, "api.github.com");
    assert.equal(
      ["token " + marker, "Bearer " + marker].includes(req.headers.authorization ?? ""),
      true,
    );
    const result = { run_attempt: 3, head_sha: head, status: "completed", conclusion: "failure" };
    res.setHeader("content-type", "application/json");
    if (path === prefix + "/runs") {
      calls.push("runs");
      res.end(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{ ...result, id: 12, repository: { id: 76, full_name: "fixture/repo" } }],
        }),
      );
      return;
    }
    if (path === prefix + "/runs/12/jobs") {
      calls.push("jobs");
      res.end(
        JSON.stringify({
          total_count: 1,
          jobs: [
            {
              ...result,
              id: 34,
              run_id: 12,
              steps: [
                {
                  number: 1,
                  status: "completed",
                  conclusion: "success",
                  started_at: "2026-01-06T09:00:00Z",
                  completed_at: "2026-01-06T10:00:00Z",
                },
                {
                  number: 2,
                  status: "completed",
                  conclusion: "failure",
                  started_at: "2026-01-06T10:30:00Z",
                  completed_at: "2026-01-06T11:30:00Z",
                },
              ],
            },
          ],
        }),
      );
      return;
    }
    assert.equal(path, prefix + "/jobs/34/logs");
    calls.push("logs");
    res.writeHead(302, { location: "https://" + storage + "/log?sig=" + signature }).end();
  },
);
const proxy = createServer();
proxy.on("connect", (req, socket, headBytes) => {
  assert.ok(req.url === "api.github.com:443" || req.url === storage + ":443");
  assert.equal(headBytes.length, 0);
  socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
  origin.emit("connection", socket);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const address = proxy.address();
assert.ok(address && typeof address === "object");
const port = address.port;
const run = promisify(execFile);
async function read(vars: NodeJS.ProcessEnv, expected: string[]) {
  calls.length = 0;
  writeFileSync(counter, "");
  const result = await run(
    process.execPath,
    [
      "--import",
      audit,
      "/usr/local/lib/oce/skills/github-repository-rest/read-failed-job.ts",
      "76",
      "fixture/repo",
      head,
    ],
    {
      cwd: root,
      timeout: 20000,
      env: {
        HOME: root,
        COUNT_FILE: counter,
        GH_TOKEN: token,
        GH_DEBUG: "api",
        HTTPS_PROXY: "http://127.0.0.1:" + port,
        SSL_CERT_FILE: cert,
        ...vars,
      },
    },
  ).then(
    (r) => ({ status: 0, ...r }),
    (e: { code: number; stdout?: string; stderr?: string }) => ({
      status: e.code,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }),
  );
  const exposed = result.stdout + result.stderr;
  assert.ok(
    !exposed.includes(marker) &&
      !exposed.includes("pin-9271.example") &&
      !exposed.includes("123456") &&
      !exposed.includes(token) &&
      !exposed.includes(signature) &&
      !exposed.includes("\x1b") &&
      !exposed.includes("https://"),
    "unsafe client output",
  );
  assert.deepEqual(calls, expected);
  assert.equal(readFileSync(counter, "utf8").length, expected.length ? 3 : 0);
  return result;
}
try {
  // Run the installed recipe. GitHub preserves case even when the admitted slug is lowercase.
  const skill = readFileSync("/usr/local/lib/oce/skills/github-repository-rest/SKILL.md", "utf8");
  const recipe = skill.match(
    /## Open an issue with a managed GitHub App Source.*?```sh\n([^`]+)```/s,
  );
  assert.ok(recipe);
  const payload = join(root, "issue.json");
  writeFileSync(payload, JSON.stringify({ title: "Fixture" }));
  for (const [url, accepted] of [
    ["https://github.com/Fixture/Repo/issues/7", true],
    ["https://github.com/fixture/repo/issues/7", true],
    ["https://github.com/Other/Repo/issues/7", false],
    ["https://github.com/Fixture/Other/issues/7", false],
    ["http://github.com/Fixture/Repo/issues/7", false],
    ["https://github.com/Fixture/Repo/issues/7?x", false],
    ["https://example.invalid/Fixture/Repo/issues/7", false],
    ["https://github.com/Fixture/Repo/issues/8", false],
  ] as const) {
    issueUrl = url;
    calls.length = 0;
    const result: { status: number; stdout: string } = await run(
      "/bin/sh",
      ["-eu", "-c", recipe[1]!],
      {
        cwd: root,
        timeout: 20000,
        env: {
          HOME: root,
          PATH: "/usr/local/bin:/usr/bin:/bin",
          GH_TELEMETRY: "disabled",
          HTTPS_PROXY: "http://127.0.0.1:" + port,
          SSL_CERT_FILE: cert,
          marker,
          repository_id: "76",
          repo: "fixture/repo",
          payload,
        },
      },
    ).then(
      ({ stdout }) => ({ status: 0, stdout }),
      (error: { code: number; stdout: string }) => ({ status: error.code, stdout: error.stdout }),
    );
    // A 201 may already have created the issue, even when the receipt is unusable.
    assert.deepEqual(calls, ["create issue"]);
    assert.equal(result.status, accepted ? 0 : 1, url);
    assert.equal(result.stdout, accepted ? url + "\n" : "");
  }
  const good = { GITHUB_TOKEN: marker };
  const full = ["runs", "jobs", "logs", "storage"];
  for (const env of [
    {},
    { GITHUB_TOKEN: token },
    { GITHUB_TOKEN: marker, OPENCLAW_WORKER_TOOL_DATA: "" },
    { GITHUB_TOKEN: marker, OPENCLAW_WORKER_TOOL_DATA: "{}" },
    { GITHUB_TOKEN: marker, OPENCLAW_WORKER_TOOL_DATA: "{" },
    { GITHUB_TOKEN: marker, OPENCLAW_WORKER_TOOL_DATA: JSON.stringify({ gitPlaceholder: token }) },
  ]) {
    const r = await read(env, []);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /missing-binding/);
  }
  body =
    "2026-01-06T09:10:01Z AssertionError [ERR_ASSERTION]: actual = pin-9271.example\n2026-01-06T09:10:02Z 98 !== 99\n##[group]Run echo expected\nAssertionError [ERR_ASSERTION]: setup\n99 !== 100\n##[endgroup]\n##[error]Process completed with exit code 1.\n";
  const generic = await read(good, full);
  assert.equal(generic.status, 0);
  assert.deepEqual(JSON.parse(generic.stdout).evidence, { kind: "job-failure-only", lines: [] });
  body +=
    '\x1b[31mrun-tests: failed tests/integration/migrations.test.ts:17 "migrate": bad input https://fixture.invalid/?sig=' +
    signature +
    "\x1b[0m\n";
  const located = await read(
    {
      GITHUB_TOKEN: "other",
      OPENCLAW_WORKER_TOOL_DATA: JSON.stringify({ gitPlaceholder: marker }),
    },
    full,
  );
  assert.equal(located.status, 0);
  assert.deepEqual(JSON.parse(located.stdout).evidence, {
    kind: "runner-diagnostic",
    lines: ["run-tests: failed tests/integration/migrations.test.ts"],
  });
  const prefix = 'run-tests: failed tests/integration/migrations.test.ts "case": ';
  // Many quote delimiters must not cause another scan of the suffix at each one.
  body = prefix + '" '.repeat(192 * 1024);
  const longLine = await read(good, full);
  assert.equal(longLine.status, 0);
  assert.deepEqual(JSON.parse(longLine.stdout).evidence, {
    kind: "runner-diagnostic",
    lines: ["run-tests: failed tests/integration/migrations.test.ts"],
  });
  body = prefix + "Invalid input syntax for type UUID: hidden";
  const diagnosed = await read(good, full);
  assert.equal(diagnosed.status, 0);
  assert.deepEqual(JSON.parse(diagnosed.stdout).evidence, {
    kind: "runner-diagnostic",
    lines: [
      "run-tests: failed tests/integration/migrations.test.ts — invalid input syntax for type uuid",
    ],
  });
  body = 'run-tests: failed tests/pin-9271.example.test.ts:123456 "secret": stop\n';
  const untracked = await read(good, full);
  assert.equal(untracked.status, 0);
  assert.deepEqual(JSON.parse(untracked.stdout).evidence, {
    kind: "runner-diagnostic",
    lines: ["run-tests: failed"],
  });
  body =
    "2026-01-06T11:00:00Z \x1b[1;31mAssertionError [ERR_ASSERTION]: actual = pin-9271.example\n2026-01-06T11:00:01Z 123456 !== 0\x1b[0m\n";
  const colored = await read(good, full);
  assert.equal(colored.status, 0);
  assert.deepEqual(JSON.parse(colored.stdout).evidence, {
    kind: "assertion",
    lines: ["AssertionError [ERR_ASSERTION]", "number !== number"],
  });
  for (const invalid of ["\x1b]52;c;Zm9v\x07", "\0", "\rspoof"]) {
    body = invalid + "\nAssertionError [ERR_ASSERTION]\n41 !== 42";
    const r = await read(good, full);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /terminal-controls/);
  }
  body = "X".repeat(5 * 1024 * 1024);
  const big = await read(good, full);
  assert.equal(big.status, 1);
  assert.match(big.stderr, /output-limit/);
  console.log("packaged-actions-log-ready");
} finally {
  proxy.close();
  origin.close();
  rmSync(root, { recursive: true, force: true });
}
