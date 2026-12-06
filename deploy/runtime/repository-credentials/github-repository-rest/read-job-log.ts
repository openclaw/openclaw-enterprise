import { execFileSync } from "node:child_process";

import { githubActionsStorageHosts } from "/usr/local/lib/oce/skills/github-repository-rest/actions-storage.ts";

const limit = 4 * 1024 * 1024;

function decimal(value: string | undefined): string {
  if (!value || !/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Error();
  }
  return value;
}

function placeholder(): string {
  const worker = process.env.OPENCLAW_WORKER_TOOL_DATA;
  const marker: unknown =
    worker === undefined ? process.env.GITHUB_TOKEN : JSON.parse(worker).gitPlaceholder;
  if (
    typeof marker !== "string" ||
    !/^openshell:resolve:env:s[0-9a-f]{64}_GITHUB_TOKEN$/u.test(marker)
  ) {
    throw Error();
  }
  return marker;
}

async function download(repository: string, job: string) {
  const signal = AbortSignal.timeout(20_000);
  const response = await fetch(
    `https://api.github.com/repositories/${repository}/actions/jobs/${job}/logs`,
    {
      headers: { authorization: "Bearer " + placeholder() },
      redirect: "manual",
      signal,
    },
  );
  await response.body?.cancel();
  if (response.status !== 302) {
    throw Error();
  }
  const target = new URL(response.headers.get("location") ?? "");
  if (
    target.protocol !== "https:" ||
    target.port ||
    target.username ||
    target.password ||
    !githubActionsStorageHosts.includes(target.hostname)
  ) {
    throw Error();
  }
  // Start a separate, unauthenticated request. Automatically following another
  // redirect can reveal the signed storage URL in Referer.
  const log = await fetch(target, { redirect: "error", signal });
  if (log.status !== 200 || !log.body) {
    await log.body?.cancel();
    throw Error();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of log.body) {
    size += chunk.length;
    if (size > limit) {
      throw Error();
    }
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

// A log is untrusted and can contain credentials. Report only structured
// diagnostics. Include a path only if it also exists in the local commit.
function trackedFiles() {
  try {
    return new Set(
      execFileSync(
        "/usr/bin/git",
        ["--no-replace-objects", "ls-tree", "-rz", "--name-only", "HEAD"],
        {
          env: {
            PATH: "/usr/bin:/bin",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_NO_LAZY_FETCH: "1",
            GIT_ALLOW_PROTOCOL: "",
            GIT_TERMINAL_PROMPT: "0",
          },
          encoding: "utf8",
          timeout: 3000,
          maxBuffer: limit,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).split("\0"),
    );
  } catch {
    return new Set<string>();
  }
}

function diagnostics(log: string) {
  const results = new Set<string>();
  const errorLines: number[] = [];
  const color = new RegExp(String.fromCharCode(27) + "\\[[0-9;:]{0,64}m", "gu");
  let files: Set<string> | undefined;
  for (const [index, raw] of log.split("\n").entries()) {
    const line = raw
      .replace(color, "")
      .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /u, "")
      .trim();
    if (line.startsWith("##[error]") && errorLines.length < 12) {
      errorLines.push(index + 1);
    }
    if (results.size === 12) {
      if (errorLines.length === 12) break;
      continue;
    }
    const ts = /^([A-Za-z0-9_./-]{1,180})\((\d{1,7}),(\d{1,7})\): error (TS\d{3,6}):/u.exec(line);
    const test = /^run-tests: failed ([A-Za-z0-9_./-]{1,180})(?::([1-9]\d{0,6}))? /u.exec(line);
    const exit = /^##\[error\]Process completed with exit code ([1-9]\d{0,2})\.$/u.exec(line);
    const path = ts?.[1] ?? test?.[1];
    const location = path && (files ??= trackedFiles()).has(path) ? path : "";
    if (ts) {
      results.add(`${ts[4]} at ${location || "unknown file"}(${ts[2]},${ts[3]})`);
    } else if (test) {
      results.add(
        "Failed test" +
          (location ? " " + location + (test[2] ? ":" + test[2] : "") : "") +
          (/invalid input syntax for type uuid/iu.test(line) ? " (invalid UUID)" : ""),
      );
    } else if (exit) {
      results.add("Exit code " + exit[1]);
    } else if (/^AssertionError \[ERR_ASSERTION\]/u.test(line)) {
      results.add("AssertionError [ERR_ASSERTION]");
    } else if (/^(?:Error: )?Cannot find (?:module|package) /u.test(line)) {
      results.add("Missing module or package");
    }
  }
  return { diagnostics: [...results], errorLines };
}

async function main() {
  const repository = decimal(process.argv[2]);
  const job = decimal(process.argv[3]);
  const log = await download(repository, job);
  console.log(JSON.stringify({ repository, job, ...diagnostics(log) }));
}

main().catch(() => {
  // HTTP exceptions and response bodies can include signed URLs.
  console.error(
    "Could not read the Actions job log. Check the job ID, repository grant and log availability.",
  );
  process.exitCode = 1;
});
