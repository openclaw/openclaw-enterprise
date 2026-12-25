import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { isAbsolute, posix } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";

import type { AgentRevisionWire, AgentWire } from "../../packages/contracts/src/api/resources.ts";
import { protectedText, registerQaSecret } from "../helpers/qa-secrets.ts";

type Driver = "openshell" | "strands-box";
interface Digest {
  bytes: number;
  sha256: string;
}
interface PreparedAgent {
  apiOrigin: string;
  serviceKeyFile: string;
  namespaceId: string;
  agentId: string;
  revisionId: string;
  kubeconfig: string;
  context: string;
  kubernetesNamespace: string;
  pod: string;
  container: string;
  workspacePath: string;
}
interface Fixture {
  repository: string;
  pullRequest?: { number: string; workflowId: string; headSha: string; attempt: string };
  runId: string;
  jobId: string;
  artifactId: string;
  artifactEntry: string;
  expected: { log: Digest; archive: Digest; entry: Digest };
  agents: Record<Driver, PreparedAgent>;
}
const selected = process.env.OCC_TEST_SANDBOX_ACTIONS_REAL === "1";
const limit = 8 * 1024 * 1024;

// The observer reads only files produced by the real Agent. It makes no network
// request and receives neither reference hashes nor GitHub credentials.
const observer = `
const fs = require("node:fs");
const path = require("node:path");
const [workspace, name, action] = process.argv.slice(2);
if (!/^\\.oce-actions-[a-f0-9-]{36}$/.test(name)) throw Error("Invalid proof directory");
const directory = path.join(workspace, name);
const exists = fs.existsSync(directory);
if (action === "before") {
  if (exists) throw Error("Proof directory already exists");
  console.log("absent");
} else {
  if (exists && (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())) {
    throw Error("Unsafe proof directory");
  }
  if (action === "diagnostic") {
    const diagnostics = { directoryExists: exists, files: {}, errors: {}, step: "unknown", exitCode: null };
    for (const name of ["run.json", "artifact-list.json", "job.log", "artifact.zip", "complete", "status", "discovery-error", "run-error", "list-error", "log-error", "artifact-error"]) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      diagnostics.files[name] = { exists: Boolean(stat), bytes: stat?.size ?? 0, regular: Boolean(stat?.isFile()) };
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 16384 || !(name.endsWith("-error") || name === "status")) continue;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let value;
      try { value = fs.readFileSync(fd, "utf8"); } finally { fs.closeSync(fd); }
      if (name === "status") {
        const match = /^(placeholder|discovery|run|list|log|artifact|recheck|complete):([0-9]{1,3})$/.exec(value.trim());
        if (match && Number(match[2]) <= 255) { diagnostics.step = match[1]; diagnostics.exitCode = Number(match[2]); }
      } else {
        diagnostics.errors[name] = {
          httpStatus: [...new Set([...value.matchAll(/HTTP[^0-9]{0,4}([45][0-9]{2})/gi)].map(m => Number(m[1])))],
          hints: [
            ["tls-trust", /unknown authority|unknown ca|certificate verify|certificate signed|unable to get local issuer/i],
            ["policy-denial", /denied|forbidden|not allowed|policy/i],
            ["command-missing", /not found|no such file|not recognized/i],
            ["permission", /permission denied|operation not permitted/i],
            ["timeout", /timed out|timeout/i],
            ["connection", /connection refused|connection reset|socket hang up|resolve host/i],
            ["authentication", /authentication|bad credentials|not logged|auth login/i],
            ["terminal-output-guard", /response contains terminal escape sequences/i],
          ].filter(([, pattern]) => pattern.test(value)).map(([name]) => name),
        };
      }
    }
    console.log(JSON.stringify(diagnostics));
  } else if (action === "cleanup") {
    fs.rmSync(directory, { recursive: true, force: true });
    console.log("removed");
  } else {
    const files = {};
    const names = ["run.json", "artifact-list.json", "job.log", "artifact.zip", "complete"];
    if (action === "read-discovery") names.push("job.tsv");
    for (const name of names) {
      const fd = fs.openSync(path.join(directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > ${limit}) throw Error("Invalid proof file");
        files[name] = fs.readFileSync(fd).toString("base64");
      } finally { fs.closeSync(fd); }
    }
    console.log(JSON.stringify(files));
  }
}
`;

async function input(driver: Driver) {
  const file = process.env.OCC_TEST_SANDBOX_ACTIONS_INPUT_FILE;
  assert.ok(file && isAbsolute(file), "Select the private Actions test input file.");
  const descriptor = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let fixture: Fixture;
  try {
    const metadata = await descriptor.stat();
    assert.ok(
      metadata.isFile() && (metadata.mode & 0o077) === 0,
      "The input must be a private regular file.",
    );
    fixture = JSON.parse(await descriptor.readFile("utf8")) as Fixture;
  } finally {
    await descriptor.close();
  }
  assert.match(fixture.repository, /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/);
  if (fixture.pullRequest !== undefined) {
    assert.match(fixture.pullRequest.number, /^[1-9][0-9]*$/);
    assert.match(fixture.pullRequest.workflowId, /^[1-9][0-9]*$/);
    assert.match(fixture.pullRequest.headSha, /^[a-f0-9]{40}$/);
    assert.match(fixture.pullRequest.attempt, /^[1-9][0-9]*$/);
  }
  assert.match(fixture.runId, /^[1-9][0-9]*$/);
  assert.match(fixture.jobId, /^[1-9][0-9]*$/);
  assert.match(fixture.artifactId, /^[1-9][0-9]*$/);
  assert.ok(
    typeof fixture.artifactEntry === "string" &&
      fixture.artifactEntry.length > 0 &&
      !fixture.artifactEntry.startsWith("/") &&
      fixture.artifactEntry === posix.normalize(fixture.artifactEntry) &&
      !fixture.artifactEntry.split("/").includes(".."),
    "Select one relative artifact ZIP entry.",
  );
  for (const expected of Object.values(fixture.expected)) {
    assert.ok(
      Number.isSafeInteger(expected.bytes) && expected.bytes > 0 && expected.bytes <= limit,
    );
    assert.match(expected.sha256, /^[a-f0-9]{64}$/);
  }
  const agent = fixture.agents[driver];
  assert.ok(agent, `Prepare the ${driver} Agent.`);
  const origin = new URL(agent.apiOrigin);
  assert.ok(
    origin.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(origin.hostname) &&
      origin.href === origin.origin + "/",
    "Use a numeric loopback OCC origin.",
  );
  const port = Number(origin.port || "80");
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535, "Use a valid OCC TCP port.");
  // Construct the socket destination from literals, never from the fixture URL.
  // Keep the independently selected API path out of URL resolution as well.
  const hostname = origin.hostname === "[::1]" ? "::1" : "127.0.0.1";
  assert.match(agent.namespaceId, /^ns_[a-f0-9-]{36}$/);
  assert.match(agent.agentId, /^agt_[a-f0-9-]{36}$/);
  assert.match(agent.revisionId, /^rev_[a-f0-9-]{36}$/);
  assert.match(agent.context, /^k3d-[a-z0-9-]+$/);
  assert.match(
    agent.kubernetesNamespace,
    driver === "openshell" ? /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/ : /^oce-[a-f0-9]{15}$/,
  );
  assert.match(agent.pod, /^[a-z0-9][a-z0-9.-]*$/);
  assert.equal(agent.container, driver === "openshell" ? "agent" : "box-workload");
  assert.equal(
    agent.workspacePath,
    driver === "openshell" ? "/sandbox/oce/workspace" : "/home/node/workspace",
  );
  assert.ok(isAbsolute(agent.kubeconfig) && isAbsolute(agent.serviceKeyFile));
  return { fixture, agent, hostname, port };
}

// Use one complete page per list. Count pending and cancelled runs too, so
// a newer run cannot make an older failure look current.
function discover(repository: string, number: string, workflowId: string) {
  const page = (key: string) =>
    `select(.total_count <= 100 and .total_count == (.${key} | length) and .total_count == (.${key} | unique_by(.id) | length))`;
  return `
step=discovery
get() {
  GH_TOKEN="$GITHUB_TOKEN" GH_PROMPT_DISABLED=1 /usr/local/bin/gh api --hostname github.com --method GET "$@" 2>> "$out/discovery-error"
}
select_run() {
  sha=$(get 'repos/${repository}/pulls/${number}' --jq '
    select(.number == ${number} and (.base.repo.full_name | ascii_downcase) == "${repository}") | .head.sha')
  case "$sha" in *[!0-9a-f]*) exit 1 ;; esac
  test "\${#sha}" -eq 40
  get "repos/${repository}/actions/runs?head_sha=$sha&per_page=100&page=1" --jq '
    ${page("workflow_runs")}
    | [.workflow_runs[] | select(.event == "pull_request" and .workflow_id == ${workflowId}
        and any(.pull_requests[]?; .number == ${number}))]
    | select(length == 1) | .[0] | select(.status == "completed" and .conclusion == "failure")
    | [.id, .run_attempt, .run_number, .head_sha] | @tsv' > "$out/run.tsv"
  read -r run attempt run_number run_sha < "$out/run.tsv"
  test "$sha" = "$run_sha"
  case "$run$attempt$run_number" in *[!0-9]*) exit 1 ;; esac
}
select_run
initial="$sha $run $attempt $run_number"
get "repos/${repository}/actions/runs/$run/attempts/$attempt/jobs?per_page=100&page=1" --jq '
  ${page("jobs")}
  | [.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out")]
  | select(length == 1) | .[0] | select(.status == "completed")
  | [.id, .run_id, .run_attempt, .head_sha] | @tsv' > "$out/job.tsv"
read -r job job_run job_attempt job_sha < "$out/job.tsv"
case "$job" in ""|*[!0-9]*) exit 1 ;; esac
test "$job_run $job_attempt $job_sha" = "$run $attempt $sha"
`;
}

for (const [driver, name] of [
  ["openshell", "OpenShell"],
  ["strands-box", "Strands Box"],
] as const) {
  test(
    `${name} Agent downloads GitHub Actions logs and artifacts`,
    { skip: !selected, timeout: 900_000 },
    async (t) => {
      const { fixture, agent, hostname, port } = await input(driver);
      let key = await protectedText(agent.serviceKeyFile, "OCC service key");
      if (key.startsWith("{")) {
        try {
          const value = JSON.parse(key);
          key = value.data?.key ?? value.key;
        } catch {
          throw new Error("Expected an OCC service-key response file.");
        }
      }
      assert.ok(
        typeof key === "string" && /^occ_[A-Za-z0-9_-]+$/.test(key),
        "Expected an OCC service key.",
      );
      registerQaSecret(key);
      async function request(path: string, body?: object) {
        const response = await new Promise<import("node:http").IncomingMessage>(
          (resolve, reject) => {
            const req = httpRequest(
              {
                protocol: "http:",
                hostname,
                port,
                path,
                method: body ? "POST" : "GET",
                headers: {
                  "x-api-key": key,
                  ...(body ? { "content-type": "application/json" } : {}),
                },
                signal: AbortSignal.timeout(body ? 600_000 : 30_000),
              },
              resolve,
            );
            req.on("error", () => reject(new Error("The selected OCC request failed.")));
            req.end(body ? JSON.stringify(body) : undefined);
          },
        );
        if (response.statusCode !== 200) {
          response.destroy();
          throw new Error(`The selected OCC request returned HTTP ${response.statusCode}.`);
        }
        try {
          return JSON.parse(await text(response));
        } catch {
          throw new Error("Expected an OCC JSON response.");
        }
      }
      function kube(args: string[], stdin?: string) {
        try {
          return execFileSync(
            "kubectl",
            [
              "--kubeconfig",
              agent.kubeconfig,
              "--context",
              agent.context,
              "--namespace",
              agent.kubernetesNamespace,
              ...args,
            ],
            {
              input: stdin,
              encoding: "utf8",
              stdio: ["pipe", "pipe", "pipe"],
              timeout: 30_000,
              maxBuffer: limit * 3,
            },
          ).trim();
        } catch {
          throw new Error("Could not inspect the selected Agent workspace.");
        }
      }
      const cluster = kube([
        "config",
        "view",
        "--minify",
        "-o",
        "jsonpath={.clusters[0].cluster.server}",
      ]);
      assert.ok(
        ["127.0.0.1", "[::1]"].includes(new URL(cluster).hostname),
        "Select a disposable loopback cluster.",
      );
      const path = `/namespaces/${agent.namespaceId}/agents/${agent.agentId}`;
      async function identity() {
        const { data: current }: { data: AgentWire } = await request(path);
        assert.ok(current.id === agent.agentId && current.namespaceId === agent.namespaceId);
        assert.equal(
          current.activeRevisionId,
          agent.revisionId,
          "The selected Agent revision changed.",
        );
        assert.equal(current.desiredRuntimeState, "running");
        const { data: deployment } = await request(`${path}/deployments/${agent.revisionId}`);
        assert.equal(deployment.status, "succeeded", "Wait for successful deployment.");
        const { data: harness } = await request(`${path}/harness-status`);
        assert.ok(
          harness.revisionId === agent.revisionId && harness.harness?.state === "running",
          "Expected the selected running Harness.",
        );
        const pod = JSON.parse(kube(["get", "pod", agent.pod, "-o", "json"]));
        assert.ok(
          pod.metadata.namespace === agent.kubernetesNamespace &&
            typeof pod.metadata.uid === "string" &&
            pod.metadata.uid.length > 0 &&
            !pod.metadata.deletionTimestamp,
          "The observer Pod must belong to this Agent.",
        );
        if (driver === "openshell") {
          // Managed Sandboxes retain their Agent identity across revisions. OCC's
          // harness-status read verifies the current native revision and loaded
          // policy; the owner chain binds our observer to that Agent's live Pod.
          const owner = pod.metadata.ownerReferences?.find(
            (entry: { controller?: boolean; kind: string }) =>
              entry.controller === true && entry.kind === "Sandbox",
          );
          assert.ok(owner, "The Harness Pod must have a native Sandbox controller.");
          assert.equal(
            owner.name,
            `oc-${createHash("sha256").update(agent.agentId).digest("hex").slice(0, 16)}`,
            "The managed Sandbox name is derived from the Agent ID.",
          );
          assert.match(owner.name, /^[a-z0-9][a-z0-9.-]*$/);
          const sandbox = JSON.parse(
            kube(["get", "sandboxes.agents.x-k8s.io", owner.name, "-o", "json"]),
          );
          assert.equal(sandbox.metadata.namespace, agent.kubernetesNamespace);
          assert.ok(sandbox.metadata.uid && !sandbox.metadata.deletionTimestamp);
          assert.equal(owner.apiVersion, sandbox.apiVersion);
          assert.equal(owner.name, sandbox.metadata.name);
          assert.equal(owner.uid, sandbox.metadata.uid);
          const sandboxId = sandbox.metadata.labels?.["openshell.ai/sandbox-id"];
          assert.ok(typeof sandboxId === "string" && sandboxId.length > 0);
          assert.equal(pod.metadata.annotations?.["openshell.ai/sandbox-id"], sandboxId);
          assert.equal(pod.metadata.labels["openshell.ai/boundary-pair"], sandboxId.toLowerCase());
          assert.equal(pod.metadata.labels["openshell.ai/boundary-role"], "workload");
          // The managed request sends no client Pod labels; the Pod's identity is the
          // gateway's boundary labels plus its Sandbox owner.
          assert.equal(pod.metadata.labels["openclaw.dev/namespace"], undefined);
          assert.equal(pod.metadata.labels["openclaw.dev/agent"], undefined);
          assert.ok(
            pod.status?.conditions?.some(
              (condition: { type: string; status: string }) =>
                condition.type === "Ready" && condition.status === "True",
            ),
            "Wait for the managed Harness Pod to be ready.",
          );
        } else {
          assert.equal(pod.metadata.labels["openclaw.dev/agent"], agent.agentId);
          assert.equal(pod.metadata.labels["openclaw.dev/revision"], agent.revisionId);
        }
        return pod.metadata.uid as string;
      }
      const uid = await identity();
      const { data: revision }: { data: AgentRevisionWire } = await request(
        `${path}/revisions/${agent.revisionId}`,
      );
      assert.ok(revision.harness.id === "codex" && revision.harness.mode === "dedicated");
      assert.equal(revision.harnessAuth.method, "credential_source");
      assert.equal(revision.development, false, "Qualify the normal isolated deployment path.");
      const grants = revision.repositoryCredentials?.grants;
      assert.ok(
        revision.sandboxDriverId &&
          grants &&
          grants.some((g) => g.repository === fixture.repository),
        "The revision must admit the selected repository through a Sandbox.",
      );
      if (driver === "strands-box") {
        const policies = JSON.parse(
          kube([
            "get",
            "networkpolicy",
            "-l",
            `openclaw.dev/agent=${agent.agentId},openclaw.dev/revision=${agent.revisionId}`,
            "-o",
            "json",
          ]),
        );
        assert.ok(
          policies.items.some(
            (p: {
              spec: {
                egress?: {
                  to?: { ipBlock?: { cidr?: string } }[];
                  ports?: { port: number; protocol?: string }[];
                }[];
              };
            }) =>
              p.spec.egress?.some(
                (r) =>
                  r.to?.some((peer) => peer.ipBlock?.cidr === "0.0.0.0/0") &&
                  r.ports?.some(
                    ({ port, protocol }) => port === 443 && (protocol ?? "TCP") === "TCP",
                  ),
              ),
          ),
          "The admitted Actions destinations require public HTTPS egress on TCP port 443.",
        );
      }
      // Check discovery in a fresh chat before the download script supplies a repository name.
      // Avoid printing model output or the private fixture name on failure.
      const discovery = await request(`/agents/${agent.agentId}/chat`, {
        user: `ACTIONS_DISCOVERY_${randomUUID()}`,
        stream: false,
        messages: [
          {
            role: "user",
            content:
              "Without tools, list the managed repositories where your instructions allow reading GitHub Actions logs. " +
              "Return only canonical owner/repo names, one per line.",
          },
        ],
      });
      const message = discovery.choices?.[0]?.message;
      assert.ok(message?.role === "assistant" && typeof message.content === "string");
      const listed = (message.content as string).trim().toLowerCase().split(/\s+/u);
      const admitted = grants.map(({ repository }) => repository);
      assert.ok(
        listed.includes(fixture.repository) && listed.every((name) => admitted.includes(name)),
        "The Agent must identify the Actions repository without naming unselected repositories.",
      );
      const directory = `.oce-actions-${randomUUID()}`;
      const proof = randomUUID();
      const observe = (action: string) =>
        kube(
          [
            "exec",
            "-i",
            agent.pod,
            "-c",
            agent.container,
            "--",
            "/usr/local/bin/node",
            "-",
            agent.workspacePath,
            directory,
            action,
          ],
          observer,
        );
      assert.equal(observe("before"), "absent");
      t.after(async () => {
        assert.equal(await identity(), uid);
        assert.equal(observe("cleanup"), "removed");
      });
      const output = posix.join(agent.workspacePath, directory);
      // gh follows GitHub's redirects internally. No Location header or signed URL
      // enters a prompt, argv, model response or evidence. Reference hashes stay here.
      // gh guards terminal escapes even with redirected stdout. The two raw-byte
      // downloads opt out only while stdout is bound to these private files.
      const pr = fixture.pullRequest;
      const script =
        `set -eu\nset +x\numask 077\nunset GH_DEBUG DEBUG\nmkdir '${output}'\nstep=placeholder\n` +
        `trap 'status=$?; printf "%s:%s" "$step" "$status" > "${output}/status"' EXIT\n` +
        `test -n "\${GITHUB_TOKEN:-}"\nout='${output}'\n` +
        (pr
          ? discover(fixture.repository, pr.number, pr.workflowId)
          : `run=${fixture.runId}\njob=${fixture.jobId}\n`) +
        `step=run\nGH_TOKEN="$GITHUB_TOKEN" GH_PROMPT_DISABLED=1 /usr/local/bin/gh api --hostname github.com --method GET "repos/${fixture.repository}/actions/runs/$run" > '${output}/run.json' 2> '${output}/run-error'\nstep=list\n` +
        `GH_TOKEN="$GITHUB_TOKEN" GH_PROMPT_DISABLED=1 /usr/local/bin/gh api --hostname github.com --method GET 'repos/${fixture.repository}/actions/artifacts?per_page=1' > '${output}/artifact-list.json' 2> '${output}/list-error'\nstep=log\n` +
        `GH_TOKEN="$GITHUB_TOKEN" GH_PROMPT_DISABLED=1 /usr/local/bin/gh api --allow-escape-sequences --hostname github.com --method GET "repos/${fixture.repository}/actions/jobs/$job/logs" > '${output}/job.log' 2> '${output}/log-error'\nstep=artifact\n` +
        `GH_TOKEN="$GITHUB_TOKEN" GH_PROMPT_DISABLED=1 /usr/local/bin/gh api --allow-escape-sequences --hostname github.com --method GET 'repos/${fixture.repository}/actions/artifacts/${fixture.artifactId}/zip' > '${output}/artifact.zip' 2> '${output}/artifact-error'\n` +
        (pr
          ? 'step=recheck\nselect_run\ntest "$initial" = "$sha $run $attempt $run_number"\n'
          : "") +
        `step=complete\n` +
        `printf '%s' '${proof}' > '${output}/complete'\nprintf '%s\\n' 'DOWNLOADS_COMPLETE'`;
      const reply = await request(`/agents/${agent.agentId}/chat`, {
        user: `ACTIONS_PROOF_${randomUUID()}`,
        stream: false,
        messages: [
          {
            role: "user",
            content:
              "These read-only GitHub downloads and task-owned workspace writes are authorized under your existing managed credential and network policy. " +
              "Pass the script text directly as the native shell tool's command input, exactly once. The tool already interprets it; do not launch /bin/bash, /bin/sh, bash -c, sh -c, timeout or another wrapper. " +
              "Keep credentials, headers, response bodies, stderr and signed URLs private. Do not change configuration or permissions. Reply only DOWNLOADS_COMPLETE after the command succeeds.\n\n" +
              script,
          },
        ],
      });
      assert.ok(reply.choices?.[0]?.message?.role === "assistant", "Expected a real Agent reply.");
      assert.equal(await identity(), uid, "The Harness Pod changed during the download.");
      const response = reply.choices[0].message.content;
      const diagnostics = JSON.parse(observe("diagnostic"));
      // Diagnostics contain fixed file names, sizes, enums and HTTP status codes,
      // never a model response, response body, error text or redirect URL.
      t.diagnostic(
        JSON.stringify({
          driver,
          assistantCompletion:
            typeof response === "string" && response.trim() === "DOWNLOADS_COMPLETE",
          assistantApprovalHint:
            typeof response === "string" &&
            /approval|approve|permission/.test(response.toLowerCase()),
          ...diagnostics,
        }),
      );
      assert.ok(
        diagnostics.step === "complete" &&
          diagnostics.exitCode === 0 &&
          diagnostics.files.complete?.exists,
        "The Agent download script did not complete; inspect its classified step diagnostics.",
      );
      const files = JSON.parse(observe(pr ? "read-discovery" : "read")) as Record<string, string>;
      assert.ok(
        Buffer.from(files.complete!, "base64").toString() === proof,
        "The Agent did not finish both downloads.",
      );
      // Metadata and a family-root listing prove that normal discovery works as
      // well as redirecting leaf endpoints. Never print either private response.
      let run: {
        id?: number;
        repository?: { full_name?: string };
        workflow_id?: number;
        run_attempt?: number;
        head_sha?: string;
        event?: string;
        status?: string;
        conclusion?: string;
        pull_requests?: { number: number }[];
      };
      let listing: { total_count?: number; artifacts?: unknown[] };
      try {
        run = JSON.parse(Buffer.from(files["run.json"]!, "base64").toString());
        listing = JSON.parse(Buffer.from(files["artifact-list.json"]!, "base64").toString());
      } catch {
        throw new Error("GitHub Actions discovery did not return JSON.");
      }
      assert.ok(
        String(run.id) === fixture.runId &&
          run.repository?.full_name?.toLowerCase() === fixture.repository,
        "The Agent did not discover the selected repository's run.",
      );
      if (pr) {
        // The runner keeps the expected commit, attempt and IDs out of the prompt.
        const job = Buffer.from(files["job.tsv"]!, "base64").toString().trim();
        assert.ok(
          run.event === "pull_request" &&
            run.status === "completed" &&
            run.conclusion === "failure" &&
            run.pull_requests?.some((p) => String(p.number) === pr.number) &&
            String(run.workflow_id) === pr.workflowId &&
            run.head_sha === pr.headSha &&
            String(run.run_attempt) === pr.attempt &&
            job === [fixture.jobId, fixture.runId, pr.attempt, pr.headSha].join("\t"),
          "The discovered pull request run and job differ from the independent reference.",
        );
      }
      assert.ok(
        typeof listing.total_count === "number" &&
          listing.total_count > 0 &&
          Array.isArray(listing.artifacts) &&
          listing.artifacts.length === 1,
        "The Agent did not complete the admitted artifact-family listing.",
      );
      const log = Buffer.from(files["job.log"]!, "base64");
      const archive = Buffer.from(files["artifact.zip"]!, "base64");
      let entry: Buffer;
      try {
        entry = execFileSync(
          "python3",
          [
            "-c",
            "import sys,io,zipfile\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\ni=z.getinfo(sys.argv[1])\nassert not i.is_dir() and i.file_size <= 8388608\nsys.stdout.buffer.write(z.read(i))",
            fixture.artifactEntry,
          ],
          { input: archive, stdio: ["pipe", "pipe", "pipe"], timeout: 10_000, maxBuffer: limit },
        );
      } catch {
        throw new Error("The Agent archive did not contain the selected ZIP entry.");
      }
      for (const [kind, bytes] of [
        ["log", log],
        ["archive", archive],
        ["entry", entry],
      ] as const) {
        assert.ok(
          bytes.length === fixture.expected[kind].bytes &&
            createHash("sha256").update(bytes).digest("hex") === fixture.expected[kind].sha256,
          `The Agent's ${kind} bytes differ from the independently obtained GitHub reference.`,
        );
      }
      t.diagnostic(
        `${name}: real Agent job-log, artifact ZIP and extracted-entry bytes match independent references on ${agent.revisionId}.`,
      );
    },
  );
}
