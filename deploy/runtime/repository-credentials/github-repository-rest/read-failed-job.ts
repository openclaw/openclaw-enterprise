// Run with Node 24 and the managed runtime’s gh binary.
// The caller supplies the verified repository ID, full name, and the PR's current head SHA.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const [repositoryId, repository, head] = process.argv.slice(2);
const deadline = Date.now() + 60_000;
const maxPages = 3;
let failure = "invalid-response";

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error();
  return value as Record<string, unknown>;
}

async function get(path: string, kind: "json" | "log" = "json"): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Error();
  // A worker envelope, when present, owns the credential selection. Never fall back
  // to an ambient gh login or another Agent's placeholder when its marker is absent.
  const envelope = process.env.OPENCLAW_WORKER_TOOL_DATA;
  failure = "missing-binding";
  const marker =
    envelope === undefined ? process.env.GITHUB_TOKEN : record(JSON.parse(envelope)).gitPlaceholder;
  if (
    typeof marker !== "string" ||
    !/^openshell:resolve:env:s[0-9a-f]{64}_GITHUB_TOKEN$/u.test(marker)
  ) {
    throw Error();
  }
  failure = "invalid-response";
  const env: NodeJS.ProcessEnv = {
    GH_TOKEN: marker,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    SSL_CERT_DIR: process.env.SSL_CERT_DIR,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? process.env.https_proxy,
    NO_PROXY: process.env.NO_PROXY ?? process.env.no_proxy,
    GH_PROMPT_DISABLED: "1",
    GH_TELEMETRY: "disabled",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
  };
  const { stdout } = await run(
    "/usr/local/bin/gh",
    // Only the log request may carry terminal bytes. execFile always pipes them.
    // Nothing is printed before the complete bounded result passes plainLog.
    [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      ...(kind === "log" ? ["--allow-escape-sequences"] : []),
      path,
    ],
    {
      env,
      timeout: Math.min(remaining, 20_000),
      maxBuffer: 4 * 1024 * 1024,
      encoding: "buffer",
    },
  ).catch((e: unknown) => {
    const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
    failure =
      typeof code === "number"
        ? "gh-exit-" + code
        : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? "output-limit"
          : "transport";
    throw Error();
  });
  const body = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  return kind === "log" ? plainLog(body) : body;
}

async function find(
  path: string,
  field: "workflow_runs" | "jobs",
  accept: (row: Record<string, unknown>) => boolean,
) {
  for (let page = 1; page <= maxPages; page++) {
    const data = record(JSON.parse(await get(path + "&per_page=100&page=" + page)));
    const rows = data[field];
    if (
      !Array.isArray(rows) ||
      !Number.isSafeInteger(data.total_count) ||
      (data.total_count as number) < 0
    )
      throw Error();
    for (const row of rows) {
      const candidate = record(row);
      if (accept(candidate)) return candidate;
    }
    if (page * 100 >= (data.total_count as number)) break;
  }
  throw Error();
}

// Accept only CSI Select Graphic Rendition (colors and emphasis). Remove it
// before matching sensitive text, including secrets split across color spans.
function plainLog(raw: string): string {
  const text = raw.replace(/\u001b\[[0-9;:]{0,64}m/gu, "").replaceAll("\r\n", "\n");
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if ((code < 0x20 && code !== 9 && code !== 10) || (code >= 0x7f && code <= 0x9f)) {
      failure = "terminal-controls";
      throw Error();
    }
  }
  return text;
}

// A log can put a secret in something that looks like a source path. Only
// report names already present in the local Git tree at the requested SHA.
// Ignore working files, replacements and credentials. Never fetch a missing tree.
async function trackedTests(revision: string): Promise<Set<string>> {
  const remaining = deadline - Date.now();
  const names = new Set<string>();
  if (remaining <= 0) return names;
  try {
    const { stdout } = await run(
      "/usr/bin/git",
      [
        "--no-pager",
        "--no-replace-objects",
        "ls-tree",
        "-rz",
        "--full-tree",
        revision,
        "--",
        "tests",
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "",
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: Math.min(remaining, 5_000),
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    for (const row of stdout.split("\0")) {
      const name = /^100(?:644|755) blob [a-f0-9]{40}\t(.+)$/u.exec(row)?.[1];
      if (name) names.add(name);
    }
  } catch {
    // Missing local objects or an oversized inventory cannot verify a name.
  }
  return names;
}

// Return only structured, bounded evidence from the failed job. Never copy arbitrary
// error lines, commands, URLs or assertion messages into the Agent response.
async function excerpt(body: string, steps: readonly unknown[], revision: string) {
  const intervals = steps.map(record).map((s) => ({
    failed: s.conclusion === "failure",
    start: typeof s.started_at === "string" ? Date.parse(s.started_at) : NaN,
    end: typeof s.completed_at === "string" ? Date.parse(s.completed_at) : NaN,
  }));
  const failures = new Set<string>();
  let tracked: Set<string> | undefined;
  let insidePem = false;
  let setup = false;
  let assertionLines = 0;
  let comparison: string | undefined;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /u, "").trim();
    if (line.startsWith("##[group]Run ")) setup = true;
    if (line === "##[endgroup]") setup = false;
    if (line.includes("-----BEGIN ")) insidePem = true;
    const skip = setup || insidePem;
    if (line.includes("-----END ")) insidePem = false;
    if (skip) {
      assertionLines = 0;
      continue;
    }
    const timestamp = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) /u.exec(raw)?.[1];
    const at = timestamp === undefined ? NaN : Date.parse(timestamp);
    const matching = intervals.filter((s) => at >= s.start && at <= s.end);
    if (matching.some((s) => !s.failed)) {
      assertionLines = 0;
      continue;
    }
    const inFailure = intervals.length === 1 || (matching.length === 1 && matching[0]!.failed);
    const match =
      /^run-tests: failed (tests\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.test\.[cm]?[jt]s)(?::[1-9]\d{0,6})? "/u.exec(
        line,
      );
    if (match?.[1] && failures.size < 6) {
      tracked ??= await trackedTests(revision);
      const path = match[1].length <= 180 && tracked.has(match[1]) ? " " + match[1] : "";
      const delimiter = line.search(/"(?:: | )/u);
      const uuid =
        delimiter >= 0 && /invalid input syntax for type uuid\b/iu.test(line.slice(delimiter));
      failures.add(
        "run-tests: failed" + path + (uuid ? " — invalid input syntax for type uuid" : ""),
      );
    }
    if (!inFailure) {
      assertionLines = 0;
      continue;
    }
    if (/^AssertionError \[ERR_ASSERTION\](?::|$)/u.test(line)) {
      assertionLines = 5;
    } else if (assertionLines > 0) {
      assertionLines--;
      const operator = /^-?\d{1,9} (!==|===) -?\d{1,9}$/u.exec(line)?.[1];
      if (operator) comparison ??= "number " + operator + " number";
    }
  }
  if (failures.size) return { kind: "runner-diagnostic", lines: [...failures] };
  if (comparison)
    return { kind: "assertion", lines: ["AssertionError [ERR_ASSERTION]", comparison] };
  return { kind: "job-failure-only", lines: [] };
}

async function main() {
  if (
    !repositoryId ||
    !/^[1-9]\d*$/u.test(repositoryId) ||
    !positiveId(Number(repositoryId)) ||
    !repository ||
    !/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/iu.test(repository) ||
    !head ||
    !/^[0-9a-f]{40}$/u.test(head)
  )
    throw Error();
  const base = "/repositories/" + repositoryId + "/actions";
  const selected = await find(
    base + "/runs?head_sha=" + head + "&status=failure",
    "workflow_runs",
    (r) =>
      positiveId(r.id) &&
      positiveId(r.run_attempt) &&
      record(r.repository).id === Number(repositoryId) &&
      typeof record(r.repository).full_name === "string" &&
      (record(r.repository).full_name as string).toLowerCase() === repository.toLowerCase() &&
      r.head_sha === head &&
      r.status === "completed" &&
      r.conclusion === "failure",
  );
  const job = await find(
    base + "/runs/" + String(selected.id) + "/jobs?filter=latest",
    "jobs",
    (j) =>
      positiveId(j.id) &&
      j.run_id === selected.id &&
      j.run_attempt === selected.run_attempt &&
      j.head_sha === head &&
      j.status === "completed" &&
      j.conclusion === "failure" &&
      Array.isArray(j.steps) &&
      j.steps.some((s) => record(s).conclusion === "failure"),
  );
  const evidence = await excerpt(
    await get(base + "/jobs/" + String(job.id) + "/logs", "log"),
    job.steps as unknown[],
    head,
  );
  process.stdout.write(
    JSON.stringify({
      repositoryId,
      repository,
      headSha: head,
      testedCommit: null,
      runId: selected.id,
      attempt: selected.run_attempt,
      jobId: job.id,
      evidenceScope: "job-log",
      evidence,
    }) + "\n",
  );
}
main().catch(() => {
  process.stderr.write(
    "No verified failed-job excerpt was returned (" +
      failure +
      "). Check repository access, the current head, and the run in GitHub.\n",
  );
  process.exitCode = 1;
});
