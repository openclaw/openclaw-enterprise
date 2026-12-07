import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, symlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { OpenShellSandboxLogLine } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { openShellProjectedCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import {
  downloadRule,
  downloadRuleName,
} from "../../apps/controller/src/drivers/sandbox/openshell/repository-downloads.ts";
import { listen } from "../helpers/listen.ts";
import { runActionsScenario } from "../helpers/openshell-actions-logs.ts";
import { selectQaMatrix, validateQaInputs } from "../helpers/qa-selection.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import matrix from "../../scripts/ci/test-suites/qa-matrix.json" with { type: "json" };

async function runShell(
  executable: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
) {
  // Writing even an empty string can race a short shell that already exited.
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: [input.length ? "pipe" : "ignore", "pipe", "ignore"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let failure: Error | undefined;
  const failed = (error: Error) => {
    failure ??= error;
  };
  child.on("error", failed);
  assert.ok(child.stdout);
  const output: string[] = [];
  child.stdout
    .on("error", failed)
    .setEncoding("utf8")
    .on("data", (part) => output.push(part));
  // A failed write must fail the fixture, but the caller still owns the child
  // until close. Observe both before returning or cleaning its directory.
  const sent = child.stdin && finished(child.stdin, { readable: false }).catch(failed);
  child.stdin?.end(input);
  const code = await closed;
  await sent;
  if (failure) {
    throw failure;
  }
  return { code: code ?? -1, output: output.join("").trim() };
}

test("the fixture waits for the shell and reports failed script delivery", async (t) => {
  const env = { PATH: process.env.PATH };
  assert.deepEqual(await runShell("sh", ["-c", "printf done"], "", env), {
    code: 0,
    output: "done",
  });
  assert.deepEqual(await runShell("sh", ["-s"], "printf staged\n", env), {
    code: 0,
    output: "staged",
  });
  const dir = await temporaryDirectory(t, "qa-actions-pipe-");
  const marker = dir + "/done";
  // Close the read end without consuming the pending input. Use more than
  // the pipe buffer so this checks a real write error without a timing delay.
  await assert.rejects(
    runShell(
      "sh",
      ["-c", 'exec 0<&-; printf closed > "$1"', "sh", marker],
      "x".repeat(4 * 1024 * 1024),
      env,
    ),
    { code: /^(EPIPE|ECONNRESET)$/ },
  );
  assert.equal(await readFile(marker, "utf8"), "closed");
});

const expectedJob = "https://api.github.com/repositories/76/actions/jobs/34/logs";
const expectedCurl = `response=$(/usr/bin/curl -q --proto '=https' --max-time 20 --silent --output /dev/null --write-out '%{http_code}' ${expectedJob} 2>/dev/null) || status=$?`;

function simulateRefusal(script: string, tcp: boolean) {
  // Check the complete generated command, including the only URL, before
  // substituting the fixture. A fragment or a second target must not pass.
  const commands = script.split("\n").filter((line) => line.includes("/usr/bin/curl"));
  assert.ok(commands.length === 1 && commands[0] === expectedCurl, "unexpected withdrawal command");
  return (
    `probe(){ printf 000; return ${tcp ? 35 : 6}; }\n` + script.replace("/usr/bin/curl", "probe")
  );
}

test("the withdrawal fixture rejects a different URL or second request", () => {
  for (const script of [
    expectedCurl.replace(expectedJob, "https://other.invalid/#" + expectedJob),
    expectedCurl.replace(expectedJob, expectedJob + "/extra"),
    expectedCurl + "\n" + expectedCurl,
  ]) {
    assert.throws(() => simulateRefusal(script, false), {
      name: "AssertionError",
      message: "unexpected withdrawal command",
    });
  }
});

const selector = {
  OCC_TEST_QA_INSTALLATION: "kubernetes",
  OCC_TEST_QA_PRESET: "OpenClaw",
  OCC_TEST_QA_SCENARIOS: "openshell-actions-logs",
};
test("the prepared job pair requires explicit exclusive selection and all operator inputs", () => {
  const name = selector.OCC_TEST_QA_SCENARIOS;
  assert.ok(!selectQaMatrix({}).scenarios.includes(name));
  for (const change of [
    { OCC_TEST_QA_INSTALLATION: "compose" },
    { OCC_TEST_QA_PRESET: "Codex" },
    { OCC_TEST_QA_SCENARIOS: name + ",http-chat" },
  ]) {
    assert.throws(() => selectQaMatrix({ ...selector, ...change }), {
      name: "AssertionError",
      message: /Job log withdrawal requires/,
    });
  }
  const selected = selectQaMatrix(selector);
  assert.ok(
    selected.actionsLogs &&
      !selected.repository &&
      selected.cells.every((c) => !c.scenarios.length),
  );
  assert.equal(selected.scope, "partial:selected");
  const inputs = Object.fromEntries(selected.requiredEnv.map((k) => [k, "fixture"]));
  validateQaInputs(selected, inputs);
  for (const k of selected.requiredEnv) {
    assert.ok(matrix.optionalEnv.includes(k));
    assert.throws(() => validateQaInputs(selected, { ...inputs, [k]: "" }), {
      name: "AssertionError",
      message: k + " is required for the selected QA scenarios",
    });
  }
});

test("the real QA runner records a selected failure when the prepared pair is absent", async (t) => {
  const artifacts = await temporaryDirectory(t, "qa-actions-stage-");
  const result = spawnSync(
    process.execPath,
    ["--test", "tests/integration/qa-matrix-real.test.mjs"],
    {
      env: {
        PATH: process.env.PATH,
        HOME: artifacts,
        ...Object.fromEntries(
          selectQaMatrix(selector).requiredEnv.map((k) => [k, artifacts + "/absent"]),
        ),
        ...selector,
        OCC_TEST_QA_MATRIX: "1",
        OCC_TEST_QA_ARTIFACTS: artifacts,
        OCC_URL: "http://127.0.0.1",
      },
      timeout: 45_000,
    },
  );
  assert.equal(result.status, 1);
  const evidence = JSON.parse(await readFile(artifacts + "/matrix.json", "utf8"));
  assert.equal(evidence.scope, "partial:selected");
  assert.equal(evidence.outcomes.length, 1);
  assert.equal(evidence.outcomes[0].scenario, selector.OCC_TEST_QA_SCENARIOS);
  assert.equal(evidence.outcomes[0].outcome, "failed");
  assert.match(evidence.outcomes[0].reason, /private OpenShell job QA inputs/);
});

const refusals = [
  ["symlink", "read the first job", 0],
  ["failed-digest", "read the first job", 0],
  ["wrong-nonce", "read the first job", 0],
  ["late", "refuse that same job", 0],
  ["tcp-stale", "observe the host refusal", 1],
  ["tcp-reversed", "observe the host refusal", 1],
  ["tcp-after", "observe the host refusal", 1],
  ["unpaired", "observe the host refusal", 1],
  ["wrong-exit", "read the first job", 0],
  ["missing-job", "read the first job", 0],
  ["expired-storage", "read the first job", 0],
  ["empty-log", "read the first job", 0],
  ["missing-marker", "read the first job", 0],
  ["stale", "refuse that same job", 0],
  ["wrong-sandbox", "refuse that same job", 0],
  ["network-error", "refuse that same job", 0],
  ["unrelated-denial", "refuse that same job", 0],
  ["lost-turn", "read the first job", 0],
  ["lost-clear", "clear the exact reviewed assignment", 1],
  ["peer-lost", "read the same peer job after withdrawal", 1],
  ["stale-version", "check the exclusive prepared pair", 0],
  ["wrong-installation", "check the exclusive prepared pair", 0],
  ["bad-clear", "clear the exact reviewed assignment", 1],
  ["replaced", "confirm withdrawal", 1],
  ["still-allowed", "refuse a fresh job request", 1],
  ["duplicate-denial", "refuse that same job", 0],
  ["late-duplicate", "confirm the final exclusion observation", 1],
  ["outside-withdrawal", "confirm the final withdrawal observations", 1],
  ["outside-allow", "confirm the final exclusion observation", 1],
  ["duplicate-positive", "read the first job", 0],
  ["repeat-first", "repeat the first positive control", 0],
  ["repeat-before-clear", "confirm both successful reads", 0],
  ["peer-before-clear", "confirm both successful reads", 0],
  ["peer-at-boundary", "read the same peer job after withdrawal", 1],
  ["peer-after-read", "confirm the final peer read", 1],
  ["late-excluded", "confirm the excluded request stayed denied", 0],
  ["public-metadata", "check the exclusive prepared pair", 0],
  ["independent-storage", "check the exclusive prepared pair", 0],
  ["final-allow", "confirm the final withdrawal observations", 1],
  ["loaded-storage", "confirm withdrawal on the original revision", 1],
  ["admitted-storage", "confirm withdrawal on the original revision", 1],
  ["admitted-api", "confirm withdrawal on the original revision", 1],
  ["late-allow", "confirm the final withdrawal observations", 1],
  ["later-grant", "observe the host refusal", 1],
] as const;
type Fault = (typeof refusals)[number][0] | "tcp" | "tcp-equal";
const secret = "private-fixture-canary";
const hook = new URL("../fixtures/qa-actions-reader.ts", import.meta.url).href;
const reader = fileURLToPath(
  new URL(
    "../../deploy/runtime/repository-credentials/github-repository-rest/read-job-log.ts",
    import.meta.url,
  ),
);

// Only the workload path and network boundary are simulated. Exercise the QA
// sequence, OCC wire calls, staged shell, packaged reader and result checks.
async function pair(t: TestContext, fault?: Fault, node = process.execPath) {
  const directory = await temporaryDirectory(t, "qa-actions-");
  const work = "/sandbox/work/";
  const localArg = (arg: string) => (arg.startsWith(work) ? "./" + arg.slice(work.length) : arg);
  const namespaceId = "ns_" + randomUUID();
  const model = "cs_" + randomUUID();
  const client = "ccr_" + randomUUID();
  const runtimeImage = "fixture@sha256:" + "a".repeat(64);
  const target = (repository: string, job: string, exitCode: number) => ({
    repository,
    job,
    exitCode,
    errorLine: 2,
    agentId: "agt_" + randomUUID(),
    revisionId: "rev_" + randomUUID(),
    version: randomUUID().replaceAll("-", ""),
    source: "cs_" + randomUUID(),
    configurationId: "cfg_" + randomUUID(),
  });
  const a = target("76", "34", 7);
  const b = target("77", "35", 9);
  const version = (u: typeof a) => (fault === "stale-version" ? "0".repeat(32) : u.version);
  const events: string[] = [];
  const journal: string[] = [];
  let restored = false;
  let cleared = false;
  let active = a;
  let withdrawnAt: string | undefined;
  let finalSnapshots = 0;

  const storage = "results-receiver.actions.githubusercontent.com";
  const lines: OpenShellSandboxLogLine[] = [];
  function log(message: string, overrides: Partial<OpenShellSandboxLogLine> = {}) {
    lines.push({
      message,
      source: "sandbox",
      target: "ocsf",
      level: "OCSF",
      fields: {},
      sandboxId: active.agentId,
      time: new Date().toISOString().replace("Z", String(lines.length).padStart(6, "0") + "Z"),
      ...overrides,
    });
  }
  const denied =
    "HTTP:GET [MED] DENIED GET https://api.github.com/repositories/77/actions/jobs/35/logs [policy:fixture engine:l7] [reason:L7_REQUEST deny GET api.github.com:443/repositories/77/actions/jobs/35/logs reason=no L7 endpoint path matched request]";
  log(denied); // This old matching denial must never count for a later request.
  let repeated = false;
  function repeatDecision(sandboxId: string) {
    if (repeated) {
      return;
    }
    repeated = true;
    const original = lines.findLast(
      (line) => line.sandboxId === sandboxId && line.message.includes("ALLOWED node(31)"),
    );
    assert.ok(original);
    lines.push({ ...original });
    // A unique final record keeps the next baseline usable. The duplicate
    // decision itself must cause the refusal.
    log("turn complete", { sandboxId, target: "worker", level: "INFO" });
  }
  const run = (command: readonly string[], stdin: string) => {
    const [exe, ...args] = command;
    // Even a failing checksum process can print the expected bytes.
    if (fault === "failed-digest" && args[2]?.includes("rm --")) {
      args[2] = "sha256sum(){ /usr/bin/sha256sum; return 1; }\n" + args[2];
    }
    return runShell(
      exe!,
      args.map(localArg),
      stdin,
      {
        PATH: process.env.PATH,
        QA_LOOPBACK: origin.href,
        QA_NODE: node,
        QA_HOOK: hook,
        QA_READER: reader,
        ...(cleared && active === a
          ? {}
          : {
              OPENCLAW_WORKER_TOOL_DATA: JSON.stringify({
                gitPlaceholder: "openshell:resolve:env:s" + "b".repeat(64) + "_GITHUB_TOKEN",
              }),
            }),
      },
      directory,
    );
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url!;
    const finish = (status: number, value: unknown) =>
      res.writeHead(status).end(JSON.stringify(value));
    if (path.startsWith("/api.github.com/")) {
      assert.match(req.headers.authorization ?? "", /^Bearer openshell:resolve:/);
      const targetPath = path.slice("/api.github.com".length);
      events.push(active.repository + ":" + targetPath);
      if (active === a && targetPath === "/repositories/77/actions/jobs/35/logs") {
        if (fault === "repeat-first" || fault === "peer-before-clear") {
          repeatDecision(fault === "repeat-first" ? a.agentId : b.agentId);
        }
        if (fault === "network-error") {
          req.destroy();
          return;
        }
        if (fault !== "stale") {
          log(
            fault === "unrelated-denial"
              ? denied.replace("no L7 endpoint path matched request", "evaluation failed")
              : denied,
            fault === "wrong-sandbox"
              ? { sandboxId: b.agentId }
              : fault === "late"
                ? { time: "2020-01-01T00:00:00.000000000Z" }
                : {},
          );
        }
        if (fault === "duplicate-denial") {
          lines.push({ ...lines.at(-1)! });
          // Keep the next ring anchor unique. A failure must come from the
          // duplicate decision itself, not a later lost log boundary.
          log("turn complete", { target: "worker", level: "INFO" });
        }
        if (fault === "late-excluded") {
          delayed = {
            ...lines.at(-1)!,
            message:
              "HTTP:GET [INFO] ALLOWED GET https://api.github.com" +
              targetPath +
              " [policy:fixture engine:opa]",
          };
        }
        return finish(403, secret);
      }
      assert.equal(
        targetPath,
        `/repositories/${active.repository}/actions/jobs/${active.job}/logs`,
      );
      log(
        "HTTP:GET [INFO] ALLOWED node(31) -> GET https://api.github.com" +
          targetPath +
          " [policy:fixture engine:opa]",
      );
      if (fault === "duplicate-positive") {
        lines.push({ ...lines.at(-1)! });
      }
      if (fault === "missing-job") {
        return finish(404, secret);
      }
      res.writeHead(302, {
        location: "https://" + storage + "/download?sig=" + secret,
      });
      res.end();
      return;
    }
    if (path === "/" + storage + "/download?sig=" + secret) {
      assert.equal(req.headers.authorization, undefined);
      events.push("download " + active.repository);
      log(
        "HTTP:GET [INFO] ALLOWED GET https://" + storage + "/download [policy:fixture engine:opa]",
      );
      if (fault === "expired-storage" || (cleared && fault === "peer-lost")) {
        return finish(403, secret);
      }
      res.end(
        fault === "empty-log"
          ? secret
          : `${secret}\n##[error]Process completed with exit code ${fault === "wrong-exit" ? 19 : active.exitCode}.\n`,
      );
      return;
    }
    assert.equal(req.headers["x-api-key"], secret);
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const ok = (data: unknown) => finish(200, { data });
    const base = "/namespaces/" + namespaceId;
    for (const user of [a, b]) {
      const agent = base + "/agents/" + user.agentId;
      if (path === agent && req.method === "PATCH") {
        events.push("clear");
        assert.equal(user, a);
        assert.deepEqual(body, {
          configurationId: a.configurationId,
          expectedRepositoryAssignmentVersion: a.version,
          repositoryAccess: {
            defaultProfile: "github-repository",
            repositories: [],
          },
        });
        cleared = true;
        if (fault === "lost-clear") {
          return finish(504, secret);
        }
        if (fault === "bad-clear") {
          return ok({});
        }
      }
      if (path === agent) {
        return ok({
          id: user.agentId,
          namespaceId,
          status: "active",
          desiredRuntimeState: "running",
          configurationId: user.configurationId,
          activeRevisionId: user.revisionId,
          repositoryAssignmentVersion: cleared && user === a ? undefined : version(user),
          repositoryAccess:
            cleared && user === a
              ? { repositories: [] }
              : {
                  githubAppClientId: client,
                  githubInstallationId: fault === "wrong-installation" && user === b ? "2" : "1",
                  repositories: [{ repositoryRef: user.repository, access: "read" }],
                },
        });
      }
      if (path === agent + "/revisions/" + user.revisionId) {
        return ok({
          id: user.revisionId,
          agentId: user.agentId,
          namespaceId,
          configurationId: user.configurationId,
          harness: { id: "openclaw", mode: "dedicated" },
          harnessAuth: { method: "credential_source", sourceId: model },
          credentialSources: [{ sourceId: model }, { sourceId: user.source }],
          repositoryCredentials: {
            bindings: [{ repositoryRef: user.repository }],
          },
        });
      }
      if (path === base + "/credential-sources/" + user.source) {
        return ok({
          id: user.source,
          type: "github-app-installation",
          state: "ready",
          clientId: client,
          scope: {
            installationId: fault === "wrong-installation" && user === b ? "2" : "1",
            repositories: [{ repositoryId: user.repository }],
            permissions: { actions: "read" },
          },
        });
      }
      if (path === "/agents/" + user.agentId + "/chat") {
        active = user;
        polls = 0;
        const file = body.messages[0].content.match(
          /sh (\/sandbox\/work\/\.occ-actions-[a-f0-9-]{36}) /,
        )[1];
        if (fault === "lost-turn") {
          return finish(504, secret);
        }
        // Run the exact reader in place of its image path. Simulate the
        // anonymous workload curl and the corresponding supervisor records.
        const localPath = join(directory, localArg(file));
        let local = await readFile(localPath, "utf8");
        const command =
          "/usr/local/bin/node --use-env-proxy --use-system-ca /usr/local/lib/oce/skills/github-repository-rest/read-job-log.ts";
        if (local.includes(command)) {
          if (cleared && user === a && (fault === "still-allowed" || fault === "late-allow")) {
            log(
              "HTTP:GET [INFO] ALLOWED GET https://api.github.com/repositories/76/actions/jobs/34/logs [policy:fixture engine:opa]",
            );
            if (fault === "late-allow") {
              delayed = lines.pop();
            }
          }
          // This belongs to the first Sandbox. It appears only during the
          // final peer read, well outside the original denial turn.
          if (cleared && user === b && (fault === "late-duplicate" || fault === "outside-allow")) {
            const message =
              fault === "late-duplicate"
                ? denied
                : "HTTP:GET [INFO] ALLOWED GET https://api.github.com/repositories/77/actions/jobs/35/logs [policy:fixture engine:opa]";
            log(message, { sandboxId: a.agentId });
          }
          if (cleared && user === b && fault === "outside-withdrawal") {
            log(
              "HTTP:GET [INFO] ALLOWED GET https://api.github.com/repositories/76/actions/jobs/34/logs [policy:fixture engine:opa]",
              { sandboxId: a.agentId },
            );
          }
          if (delayed && ((cleared && user === b) || fault === "late-excluded")) {
            lines.push(delayed);
            delayed = undefined;
          }
          local = local
            .replace("test -x /usr/local/bin/node", 'test -x "$QA_NODE"')
            .replace(
              "test -r /usr/local/lib/oce/skills/github-repository-rest/read-job-log.ts",
              'test -r "$QA_READER"',
            )
            .replace(command, '"$QA_NODE" --import "$QA_HOOK" "$QA_READER"');
          if (cleared && user === a) {
            withdrawnAt = new Date().toISOString().replace("Z", "000000Z");
          }
          if (fault === "missing-marker") {
            local = "unset OPENCLAW_WORKER_TOOL_DATA\n" + local;
          }
        } else {
          assert.ok(cleared && user === a);
          if (fault === "later-grant") {
            restored = true;
          }
          const tcp = fault?.startsWith("tcp") || fault === "unpaired";
          local = simulateRefusal(local, tcp);
          if (tcp) {
            const now = Date.now();
            const time = (ms: number, nanos: string) =>
              new Date(ms).toISOString().replace("Z", nanos + "Z");
            const terminal = time(now, "000001");
            if (fault !== "unpaired") {
              let warning = time(now, "000000");
              if (fault === "tcp-equal") {
                warning = terminal;
              }
              if (fault === "tcp-stale") {
                warning = time(now - 3600000, "000000");
              }
              if (fault === "tcp-after") {
                warning = time(now + 3600000, "000000");
              }
              if (fault === "tcp-reversed") {
                warning = time(now, "000002");
              }
              log("Denied staged transparent connection", {
                time: warning,
                target: "openshell_supervisor_network::proxy",
                level: "WARN",
                fields: {
                  destination: "192.0.2.7:443",
                  reason: "endpoint api.github.com:443 is not allowed by any policy",
                },
              });
            }
            log(
              "NET:OPEN [MED] DENIED /usr/bin/curl(0) -> api.github.com:443 [reason:transparent_tcp_policy_denied]",
              { time: terminal },
            );
          } else {
            log("NET:REFUSE [MED] DENIED api.github.com [reason:policy_dns_ineligible]");
          }
        }
        const result = await run(["sh", "-c", local, file], "");
        assert.equal(result.code, 0);
        if (fault === "symlink") {
          await rename(localPath, localPath + ".saved");
          await symlink(localPath + ".saved", localPath);
        }
        return finish(200, {
          choices: [
            {
              message: {
                role: "assistant",
                content: fault === "wrong-nonce" ? randomUUID() : result.output,
              },
            },
          ],
        });
      }
    }
    return finish(404, secret);
  }
  const failures: unknown[] = [];
  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      failures.push(error);
      res.destroy();
    });
  });
  const origin = new URL("http://127.0.0.1:" + (await listen(t, server)));
  // Register this check after socket cleanup. A failing hook can prevent
  // later hooks from running and leave the file waiting on its own listener.
  t.after(() => assert.equal(failures.length, 0, "controlled HTTP fixture rejected a request"));
  let polls = 0;
  let delayed: OpenShellSandboxLogLine | undefined;
  const provider = (u: typeof a) =>
    openShellProjectedCredentialProviderName(u.source, "GITHUB_TOKEN");
  const sandbox = (u: typeof a) => ({
    name: u.agentId,
    id: u.agentId,
    mainProcessInstanceId: cleared && u === a && fault === "replaced" ? "new" : "process",
    labels: {},
    serviceUrls: {},
    annotations: {
      "openclaw.dev/namespace-id": namespaceId,
      "openclaw.dev/agent-id": u.agentId,
      "openclaw.dev/revision-id": u.revisionId,
    },
    spec: {
      template: { image: runtimeImage },
      environment: { OPENCLAW_WORKSPACE_DIR: "/sandbox/work" },
      providers: cleared && !restored && u === a ? [] : [provider(u)],
    },
  });
  function independent(u: typeof a) {
    // The peer need not prove host denial. Keep its public metadata route.
    if (u === b || fault === "public-metadata") {
      return [{ host: "api.github.com", ports: [443], path: "/repos/acme/site" }];
    }
    if (fault === "independent-storage") {
      return [{ host: "*.blob.core.windows.net", ports: [443] }];
    }
    return [{ host: "*.blob.core.windows.net", ports: [8443] }];
  }
  function remaining(side: "loaded" | "admitted") {
    // Keep independent public Git and the same storage wildcard on a different
    // port in the positive controls. Vary only one policy view at a time.
    const endpoints = [{ host: "github.com", ports: [443] }, ...independent(a)];
    if (fault === side + "-storage") {
      endpoints.push({ host: "*.blob.core.windows.net", ports: [443] });
    }
    if (side === "admitted" && fault === "admitted-api") {
      endpoints.push({ host: "*.github.com", ports: [443] });
    }
    return { other: { endpoints } };
  }
  const gateway: Parameters<typeof runActionsScenario>[2] = {
    listSandboxes: async () => [sandbox(a), sandbox(b)],
    getSandbox: async ({ name }) => sandbox(name === a.agentId ? a : b),
    getPolicyStatus: async ({ sandbox: name }) => {
      const u = name === a.agentId ? a : b;
      const removed = cleared && u === a;
      return {
        state: "POLICY_STATUS_LOADED",
        version: removed ? 2 : 1,
        activeVersion: removed ? 2 : 1,
        policy: {
          network_policies: removed
            ? remaining("loaded")
            : {
                [downloadRuleName]: downloadRule(),
                other: { endpoints: independent(u) },
                git: {
                  endpoints: [
                    {
                      host: "api.github.com",
                      path: `/repositories/${u.repository}/actions/jobs/**`,
                      credential_binding: { provider: provider(u) },
                    },
                  ],
                },
              },
        },
      };
    },
    getSandboxConfig: async () => ({
      configuration_admitted: true,
      version: 2,
      policy: { network_policies: remaining("admitted") },
    }),
    getSandboxLogs: async ({ sandbox }) => {
      // End a negative fixture promptly if no qualifying new decision arrived.
      if (++polls > 5) {
        throw Error(secret);
      }
      if (
        fault === "repeat-before-clear" &&
        sandbox === b.agentId &&
        events.filter((event) => event === "download 76").length === 2
      ) {
        // The repeated success gains a second decision during the peer check.
        repeatDecision(a.agentId);
      }
      if (fault === "peer-at-boundary" && cleared && active === a && sandbox === b.agentId) {
        repeatDecision(b.agentId);
      }
      if (fault === "peer-after-read" && cleared && active === b && sandbox === a.agentId) {
        repeatDecision(b.agentId);
      }
      if (cleared && active === b && sandbox === a.agentId) {
        finalSnapshots++;
        if (fault === "final-allow") {
          // A contradictory record arrives only at final reconciliation,
          // with a timestamp in the withdrawn reader turn.
          assert.ok(withdrawnAt);
          log(
            "HTTP:GET [INFO] ALLOWED GET https://api.github.com/repositories/76/actions/jobs/34/logs [policy:fixture engine:opa]",
            { sandboxId: a.agentId, time: withdrawnAt },
          );
        }
      }
      const matching = lines.filter((l) => l.sandboxId === sandbox);
      return { lines: matching, bufferTotal: matching.length };
    },
    execSandbox: async ({ command, stdin }) => (await run(command, stdin)).code,
  };
  return {
    a,
    b,
    events,
    directory,
    journal,
    finalSnapshots: () => finalSnapshots,
    start: () =>
      runActionsScenario(
        { namespaceId, runtimeImage, withdraw: a, peer: b },
        a.agentId,
        gateway,
        origin,
        secret,
        async (message) => {
          journal.push(message);
        },
      ),
  };
}

test("a real reader command distinguishes the same excluded job and still works on its peer after Clear", async (t) => {
  const bin = await temporaryDirectory(t, "qa-actions-bin-");
  // If the path enters shell source, the substitution leaves a marker in
  // the fixture directory. The successful run below must leave it empty.
  const node = resolve(bin, `node$(printf expanded>evaluated) "quoted" 'literal' $HOME`);
  await symlink(process.execPath, node);
  const f = await pair(t, undefined, node);
  await f.start();
  // Every final first-Agent decision must be checked through one snapshot.
  assert.equal(f.finalSnapshots(), 1);
  assert.deepEqual(f.events, [
    "76:/repositories/76/actions/jobs/34/logs",
    "download 76",
    "77:/repositories/77/actions/jobs/35/logs",
    "download 77",
    "76:/repositories/77/actions/jobs/35/logs",
    "76:/repositories/76/actions/jobs/34/logs",
    "download 76",
    "clear",
    "77:/repositories/77/actions/jobs/35/logs",
    "download 77",
  ]);
  assert.deepEqual(await readdir(f.directory), []);
});

for (const order of ["tcp", "tcp-equal"] as const) {
  test(`a transport denial accepts ordered evidence (${order})`, async (t) => {
    const f = await pair(t, order);
    await f.start();
    assert.equal(f.events.filter((e) => e === "clear").length, 1);
  });
}

for (const [fault, stage, clears] of refusals) {
  test(`job QA rejects ${fault} without exposing output or retrying withdrawal`, async (t) => {
    const f = await pair(t, fault);
    await assert.rejects(f.start(), (error: Error) => {
      assert.ok(error.message.includes(stage), error.message);
      if (
        [
          "symlink",
          "failed-digest",
          "wrong-nonce",
          "wrong-exit",
          "empty-log",
          "expired-storage",
          "peer-lost",
        ].includes(fault)
      ) {
        assert.match(error.message, /Verify the staged script and receipt/);
      }
      if (
        [
          "stale",
          "wrong-sandbox",
          "network-error",
          "unrelated-denial",
          "late",
          "tcp-stale",
          "tcp-after",
          "tcp-reversed",
          "unpaired",
          "still-allowed",
          "missing-marker",
          "missing-job",
        ].includes(fault)
      ) {
        assert.match(error.message, /Missing or ambiguous network evidence/);
      }
      assert.ok(!error.message.includes(secret) && !error.message.includes("https://"));
      return true;
    });
    assert.equal(f.events.filter((e) => e === "clear").length, clears);
    if (fault === "public-metadata" || fault === "independent-storage") {
      assert.deepEqual(f.events, []);
    }
    if (fault === "peer-at-boundary") {
      assert.equal(f.events.filter((e) => e === "download 77").length, 1);
      const files = await readdir(f.directory);
      assert.equal(files.length, 1);
      assert.match(files[0]!, /^\.occ-actions-[a-f0-9-]{36}$/);
    }
    if (fault === "missing-marker") {
      assert.deepEqual(f.events, []);
    }
    if (fault === "missing-job") {
      assert.deepEqual(f.events, ["76:/repositories/76/actions/jobs/34/logs"]);
    }
    if (fault === "expired-storage") {
      assert.deepEqual(f.events, ["76:/repositories/76/actions/jobs/34/logs", "download 76"]);
    }
    if (["symlink", "failed-digest", "wrong-nonce", "lost-turn"].includes(fault)) {
      const leaf = f.journal.at(-1)!.match(/\.occ-actions-[a-f0-9-]{36}/)![0];
      const files = await readdir(f.directory);
      assert.ok(files.includes(leaf));
      assert.equal(files.includes(leaf + ".result"), fault !== "lost-turn");
    }
    if (fault === "lost-clear") {
      assert.match(f.journal.at(-1)!, /clear the exact reviewed assignment/);
    }
  });
}
