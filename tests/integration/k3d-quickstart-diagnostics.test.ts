import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  access,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type {
  AgentDeploymentStatusResponse,
  AgentResponse,
  AgentRevisionResponse,
  CreateIAMRoleBody,
  IAMRoleResponse,
} from "@openclaw-enterprise/contracts";
import { commandCalls, commandPath, writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  classifyAssistantFrame,
  createAssistantFrameCounters,
  evaluateAssistantFrames,
  formatTerminalAssistantTimeoutError,
} from "../../scripts/ci/k3d-quickstart/browser.ts";

const wrapper = fileURLToPath(
  new URL("../../scripts/ci/k3d-quickstart/private-step.sh", import.meta.url),
);

const linearEvidence = fileURLToPath(
  new URL("../../scripts/ci/k3d-quickstart/linear-evidence.ts", import.meta.url),
);

const k3dDemoScript = fileURLToPath(new URL("../../scripts/k3d-demo.ts", import.meta.url));

test("quickstart registers the staged token as a Codex PAT and keeps its ready Source ID", async (t) => {
  const run = await mkdtemp(join(tmpdir(), "oce-quickstart-source-"));
  t.after(() => rm(run, { recursive: true, force: true }));
  execFileSync(process.execPath, ["scripts/ci/k3d-quickstart/setup-blocks.ts", run], {
    cwd: new URL("../../", import.meta.url),
    timeout: 30_000,
  });

  // Run only the generated registration step, without starting a cluster or contacting OCC.
  const before = await readFile(join(run, "setup-before-browser.sh"), "utf8");
  const registration = before
    .split("\n\n")
    .find((block) => block.includes('"$base/credential-sources"'));
  assert.ok(registration);
  const token = randomUUID();
  const tokenFile = join(run, "staged token");
  await writeFile(tokenFile, token + "\n", { mode: 0o600 });
  const script = `
base=/namespaces/fixture
resource_prefix=fixture
request() {
  [[ "$*" == "POST $base/credential-sources --data-binary @-" ]]
  cat > "$RUN_DIR/request.json"
  printf '%s\\n' "$FIXTURE_RESPONSE"
}
${registration}
printf '%s\\n' "$modelSource"
`;
  const register = (state: string) =>
    spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd: run,
      env: {
        PATH: process.env.PATH,
        RUN_DIR: run,
        CODEX_TOKEN_FILE: tokenFile,
        FIXTURE_RESPONSE: JSON.stringify({ data: { state, id: "fixture-source" } }),
      },
      encoding: "utf8",
      timeout: 10_000,
    });
  const ready = register("ready");
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(ready.stdout, "fixture-source\n");
  assert.deepEqual(JSON.parse(await readFile(join(run, "request.json"), "utf8")), {
    name: "fixture-model",
    type: "static",
    config: { provider_preset: "codex-pat" },
    secret: token,
  });

  const pending = register("pending");
  assert.equal(pending.status, 4);
  assert.equal(pending.stdout, "");
});

test("quickstart refuses a changed static Source example before writing setup scripts", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "oce-quickstart-review-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const repo = new URL("../../", import.meta.url);
  const scripts = "scripts/ci/k3d-quickstart";
  const guides = "docs/guides/deploy";
  const agent = `${guides}/deploy-first-agent.md`;
  const output = join(cwd, "output");
  await mkdir(output);
  await mkdir(join(cwd, scripts), { recursive: true });
  await mkdir(join(cwd, guides), { recursive: true });
  for (const file of [`${scripts}/guide-bash.ts`, `${guides}/local-setup.md`]) {
    await copyFile(new URL(file, repo), join(cwd, file));
  }
  const guide = await readFile(new URL(agent, repo), "utf8");
  // Change the selected block without breaking its command or the guide extractor.
  const marker = "# inert change to the reviewed example";
  const assignment = "credential_file=/secure/oce/openai-api-key";
  await writeFile(join(cwd, agent), guide.replace(assignment, `${marker}\n${assignment}`));

  const options = { cwd, env: {}, encoding: "utf8", timeout: 30_000 } as const;
  const selected = execFileSync(
    process.execPath,
    [`${scripts}/guide-bash.ts`, agent, 'request POST "$base/credential-sources"'],
    options,
  );
  assert.ok(selected.includes(marker));
  const generator = fileURLToPath(new URL(`${scripts}/setup-blocks.ts`, repo));
  const result = spawnSync(process.execPath, [generator, output], options);
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  const refusal = `Error: Review the changed static Source example in ${agent} before using the CI PAT.`;
  assert.ok(result.stderr.split(/\r?\n/u).includes(refusal), "expected the Source review error");
  assert.deepEqual(await readdir(output), []);
});

test("quickstart requires successful lookups before cleanup, Pod use or deployment confirmation", async (t) => {
  const cwd = await temporaryDirectory(t, "oce-quickstart-cleanup-");
  const bin = join(cwd, "bin");
  await mkdir(bin);
  const repo = new URL("../../", import.meta.url);
  const teardown = fileURLToPath(new URL("scripts/ci/k3d-quickstart/teardown.sh", repo));
  const snippets = new URL("docs/snippets/openshell-quickstart/", repo);

  const namespaceId = `ns_${randomUUID()}`;
  const agentId = `agt_${randomUUID()}`;
  const revisionId = `rev_${randomUUID()}`;
  const previousId = `rev_${randomUUID()}`;
  const sourceId = `cs_${randomUUID()}`;
  const role = {
    name: "example",
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  } satisfies CreateIAMRoleBody;
  const settings = {
    namespaceId,
    configurationId: `cfg_${randomUUID()}`,
    backendId: null,
    gatewayManagedMode: true,
    harnessAuth: { method: "credential_source" as const, sourceId },
    credentialSources: [{ sourceId }],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const agent: AgentResponse["data"] = {
    ...settings,
    id: agentId,
    name: "fred",
    servicePrincipalId: `principal_${randomUUID()}`,
    executionMode: "dedicated",
    desiredRuntimeState: "running",
    status: "active",
    activeRevisionId: revisionId,
  };
  const requested: AgentRevisionResponse["data"] = {
    ...settings,
    id: revisionId,
    agentId,
    revision: 2,
    development: false,
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration: {},
    harness: {
      id: "openclaw",
      version: "1",
      mode: "dedicated",
      overrides: {},
      configuration: {},
    },
    compute: { id: "kubernetes", implementation: "kubernetes" },
    sandboxDriverId: "openshell",
  };
  const deployment: AgentDeploymentStatusResponse["data"] = {
    deploymentId: revisionId,
    namespaceId,
    agentId,
    status: "succeeded",
    cleanup: null,
    progress: null,
    error: null,
    warnings: [],
  };
  const createdRole: IAMRoleResponse["data"] = { ...role, id: `role_${randomUUID()}`, namespaceId };
  const reply = (data: object) =>
    JSON.stringify({ data, meta: { requestId: `req_${randomUUID()}` } });

  // Stop at the remote execution boundary. Record operations only, never the request.
  // Each lookup can print a convincing result and then fail.
  await writeCommand(
    bin,
    "kubectl",
    `
set -eu
emit() {
  echo "$1" >> "$RUN_DIR/calls"
  echo "$2"
  if [ "$FAIL" = "$1" ]; then exit 31; fi
}
case " $* " in
  *" config current-context "*)
    case "$FAIL" in
      wrong) emit context k3d-other ;;
      empty) emit context "" ;;
      *) emit context k3d-demo ;;
    esac ;;
  *" get pods "*)
    # Discovery must not consume the request body.
    cat >/dev/null
    emit pods '{"items":[{"metadata":{"name":"api"},"status":{"podIP":"127.0.0.1","containerStatuses":[{"name":"api","ready":true}]}}]}' ;;
  *" exec -i api -c api -- env "*) emit turn "" ;;
  *" exec -i api -c api -- node "*)
    route=$(jq -er --argjson role '${JSON.stringify(role)}' 'select(.ip=="127.0.0.1") |
      if .path=="/namespaces/${namespaceId}/iam/roles" and .method=="POST" and
        .responseMode=="body" and .body==$role then "post"
      else [.method, .path, .responseMode] | join(" ") end') ||
      { emit unexpected ""; exit 2; }
    agent=/namespaces/${namespaceId}/agents/${agentId}
    case "$route" in
      "GET $agent status")
        if [ -f "$RUN_DIR/deleted" ]; then emit poll 404; else emit get "$INITIAL"; fi ;;
      "DELETE $agent body")
        touch "$RUN_DIR/deleted"
        emit delete '${reply({ ...agent, status: "deleting" })}' ;;
      post) emit post '${reply(createdRole)}' ;;
      "POST $agent/deploy body") emit deploy '${reply(requested)}' ;;
      "GET $agent/deployments/${revisionId} body") emit status '${reply(deployment)}' ;;
      "GET $agent body")
        if [ "$FAIL" = mismatch ]; then emit active '${reply({ ...agent, activeRevisionId: previousId })}'
        else emit active '${reply(agent)}'; fi ;;
      *) emit unexpected ""; exit 2 ;;
    esac ;;
  *) emit unexpected ""; exit 2 ;;
esac
`,
  );
  await writeCommand(
    bin,
    "occ",
    `
echo "$*" >> "$RUN_DIR/calls"
[ "$OCC_DEVELOPMENT_STATE_DIRECTORY" = "$RUN_DIR/k3d-state" ] || exit 2
mv "$RUN_DIR/k3d-state" "$RUN_DIR/removed"
`,
  );
  await writeCommand(bin, "k3d", 'echo "$*" >> "$RUN_DIR/calls"; echo "[]"');

  const lookup = ["context", "pods", "get"];
  const deletion = [...lookup, "pods", "delete"];
  const poll = [...deletion, "pods", "poll"];
  const down = ["dev down", "cluster list -o json"];
  // Discovery must stop a conditional caller even when the caller has pipefail off.
  const turn = 'source "$RUN_DIR/session.sh"; set +o pipefail; turn "$RUN_DIR/prompt" || exit 1';
  const post = 'source "$RUN_DIR/session.sh"; request POST "$base/iam/roles" --data-binary @-';
  const deploy =
    'source "$RUN_DIR/session.sh"; deployment_preflight(){ :; }; deployment_network(){ :; }; deploy_and_wait';
  const submitted = ["pods", "deploy"];
  const checked = [...submitted, "pods", "status"];
  const confirmed = [...checked, "pods", "active"];
  const cases: [string, string, string[], { initial?: string; command?: string }?][] = [
    ["present", "", [...poll, ...down]],
    ["absent", "", [...lookup, ...down], { initial: "404" }],
    ["wrong context", "wrong", ["context"]],
    ["empty context", "empty", ["context"]],
    ["failed matching context", "context", ["context"], { initial: "404" }],
    ["failed Pod list", "pods", ["context", "pods"]],
    ["failed 200", "get", lookup],
    ["failed 404", "get", lookup, { initial: "404" }],
    ["failed deletion", "delete", deletion],
    ["failed confirmation", "poll", poll],
    ["turn", "", ["pods", "turn"], { command: turn }],
    ["failed turn discovery", "pods", ["pods"], { command: turn }],
    ["request keeps stdin", "", ["pods", "post"], { command: post }],
    ["confirmed deployment", "", confirmed, { command: deploy }],
    ["different active revision", "mismatch", confirmed, { command: deploy }],
    ["failed deployment request", "deploy", submitted, { command: deploy }],
    ["failed deployment status", "status", checked, { command: deploy }],
    ["failed matching active revision", "active", confirmed, { command: deploy }],
  ];
  for (const [name, fail, expected, { initial = "200", command } = {}] of cases) {
    await t.test(name, async (t) => {
      const root = await temporaryDirectory(t, "oce-quickstart-session-");
      const run = join(root, "oce-quickstart");
      const state = join(run, "k3d-state");
      await mkdir(state, { recursive: true });
      await writeFile(join(state, "state.json"), '{"cluster":"demo"}');
      await writeFile(join(run, "key"), '{"data":{"key":"fixture"}}');
      await writeFile(join(run, "prompt"), "hello");
      for (const file of ["operator-session.sh", "chat.mts", "request.mts"]) {
        await copyFile(new URL(file, snippets), join(run, file));
      }
      await writeFile(
        join(run, "session.sh"),
        `
PLATFORM=local-k3d
OCC_DEVELOPMENT_STATE_DIRECTORY=$RUN_DIR/k3d-state
KUBECONFIG=$OCC_DEVELOPMENT_STATE_DIRECTORY/kubeconfig
CONTEXT=k3d-demo
PLATFORM_NS=system
RELEASE=demo
OCC_SERVICE_KEY_FILE=$RUN_DIR/key
namespace=${namespaceId}
base=/namespaces/$namespace
agent=${agentId}
source "$RUN_DIR/operator-session.sh"
`,
      );
      const result = spawnSync("bash", command ? ["-euo", "pipefail", "-c", command] : [teardown], {
        cwd,
        env: {
          PATH: commandPath(bin),
          HOME: root,
          RUNNER_TEMP: root,
          RUN_DIR: run,
          FAIL: fail,
          INITIAL: initial,
        },
        input: JSON.stringify(role),
        timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.deepEqual(await commandCalls(join(run, "calls")), expected);
      assert.equal(result.status === 0, fail === "");
      if (command === deploy) {
        const revision = join(run, "requested-revision");
        if (fail === "deploy") {
          await assert.rejects(access(revision), { code: "ENOENT" });
        } else {
          assert.equal(await readFile(revision, "utf8"), `${revisionId}\n`);
        }
      }
    });
  }
});

test(
  "quickstart setup failure projects startup and deployment diagnostics without private output",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-diagnostics-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scripts = join(directory, "scripts/ci/k3d-quickstart");
    const credentials = join(directory, "oce-credentials");
    const run = join(directory, "run");
    await Promise.all([scripts, credentials, run].map((path) => mkdir(path, { recursive: true })));
    const privateOutput = `private-output-${randomUUID()}`;
    const timing = "[occ-dev-timing] stage=controller-build elapsed_ms=123 failed=false";
    // These command fixtures supply an unavailable API and private runtime logs.
    // Only the real wrapper's projection is under test, not deployment behavior.
    await writeFile(
      join(run, "session.sh"),
      `
PLATFORM_NS=oce-system
RELEASE=openclaw-enterprise
TENANT_NAMESPACE=oce-tenant-fixture
namespace=ns_00000000-0000-4000-8000-000000000001
agent=agent_00000000-0000-4000-8000-000000000001
base=/namespaces/$namespace
request() { return 1; }
kube() {
  if [[ " $* " == *" get pods "* ]]; then
    printf '%s\\n' '{"apiVersion":"v1","kind":"PodList","metadata":{},"items":[]}'
  else
    cat "$RUN_DIR/runtime-fixture.log"
  fi
}
git() { command git -C "$OCE_DIAGNOSTIC_SOURCE" "$@"; }
`,
      { mode: 0o600 },
    );
    await writeFile(join(run, "requested-revision"), "rev_00000000-0000-4000-8000-000000000001\n");
    await writeFile(
      join(run, "runtime-fixture.log"),
      [
        privateOutput,
        JSON.stringify({
          severity: "ERROR",
          service: "occ-worker",
          event: "worker.error",
          code: "RUNTIME_MODEL_PROBE_FAILED",
        }),
        JSON.stringify({
          severity: "ERROR",
          service: "occ-worker",
          event: "worker.error",
          code: "PRIVATE_DIAG_SENTINEL",
        }),
        "",
      ].join("\n"),
    );
    // The stage is a subprocess fixture. The real wrapper owns exit propagation and
    // log projection; malformed or suffixed records must stay in its private log.
    await writeFile(
      join(scripts, "setup.sh"),
      [
        "#!/usr/bin/env bash",
        "cat <<'PRIVATE_OUTPUT'",
        privateOutput,
        timing,
        `[occ-dev-timing] stage=controller-build elapsed_ms=123 failed=false ${privateOutput}`,
        `[occ-dev-timing] stage=${privateOutput} elapsed_ms=1 failed=true`,
        `[occ-dev-timing] stage=runtime-build elapsed_ms=12345678901234567 failed=true`,
        "PRIVATE_OUTPUT",
        "exit 23",
        "",
      ].join("\n"),
    );
    const result = spawnSync("bash", [wrapper, "setup"], {
      cwd: directory,
      env: {
        ...process.env,
        RUNNER_TEMP: directory,
        RUN_DIR: run,
        OCE_DIAGNOSTIC_SOURCE: fileURLToPath(new URL("../../", import.meta.url)),
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 23);
    const published = result.stdout + result.stderr;
    assert.ok(published.includes("setup failed (exit 23)"));
    assert.equal(
      published
        .split("\n")
        .filter((line) => line.startsWith("[occ-dev-timing]"))
        .join("\n"),
      timing,
    );
    assert.ok(!published.includes(privateOutput));
    assert.ok(published.includes("API Pods: 0, Ready: 0"));
    assert.ok(published.includes("Capability deployment status unavailable."));
    assert.ok(published.includes("Worker diagnostic: RUNTIME_MODEL_PROBE_FAILED"));
    assert.ok(!published.includes("PRIVATE_DIAG_SENTINEL"));
    assert.ok((await readFile(join(credentials, "setup.log"), "utf8")).includes(privateOutput));
  },
);

test(
  "quickstart browser recall publishes a source location without the private state path",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-browser-diagnostics-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const credentials = join(directory, "oce-credentials");
    const run = join(directory, "run");
    await Promise.all([mkdir(credentials), mkdir(run)]);
    // Supply the launcher's active-revision lookup so the real browser command
    // fails on missing installed state before it creates a Chromium profile.
    await writeFile(
      join(run, "session.sh"),
      [
        "namespace=ns_00000000-0000-4000-8000-000000000001",
        "agent=agt_00000000-0000-4000-8000-000000000001",
        'base="/namespaces/$namespace"',
        "CONSOLE_ORIGIN=https://console.fixture.oce.localhost",
        'request() { printf \'%s\\n\' \'{"data":{"activeRevisionId":"rev_00000000-0000-4000-8000-000000000001"}}\'; }',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const result = spawnSync("bash", [wrapper, "browser-recall"], {
      cwd: new URL("../../", import.meta.url),
      env: { ...process.env, RUNNER_TEMP: directory, RUN_DIR: run },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const published = result.stdout + result.stderr;
    assert.match(published, /^Control UI verification failed during initialize\.$/m);
    assert.match(published, /^quickstart-location browser\.ts:[0-9]{1,5}$/m);
    assert.ok(!published.includes(directory));
  },
);

test(
  "quickstart Linear failures keep malformed evidence and diagnostic errors private",
  { skip: process.platform !== "linux" },
  async (t) => {
    const malformedTool = {
      role: "assistant",
      content: [{ type: "toolCall", name: { toString: null, valueOf: null } }],
    };
    for (const [name, artifact, unreadableMarker] of [
      ["null history row", { history: { messages: [null] } }, false],
      [
        "malformed tool name",
        { history: { messages: [{ role: "user", content: "fixture marker" }, malformedTool] } },
        false,
      ],
      ["unreadable marker", {}, true],
    ] as const) {
      await t.test(name, async (caseContext) => {
        const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-linear-diagnostics-"));
        caseContext.after(() => rm(directory, { recursive: true, force: true }));
        const scripts = join(directory, "scripts/ci/k3d-quickstart");
        const credentials = join(directory, "oce-credentials");
        const run = join(directory, "run");
        await Promise.all(
          [scripts, credentials, run].map((path) => mkdir(path, { recursive: true })),
        );
        const privateOutput = `private-output-${randomUUID()}`;
        const marker = join(run, "linear-marker");

        // The actual diagnostic command reads these runner-owned artifacts after
        // the stage fails. The stage fixture supplies a failure without a live account.
        await Promise.all([
          copyFile(linearEvidence, join(scripts, "linear-evidence.ts")),
          writeFile(join(scripts, "linear.sh"), `printf '%s\\n' '${privateOutput}'\nexit 23\n`),
          writeFile(join(run, "linear-result"), JSON.stringify(artifact)),
          writeFile(join(run, "linear-stage"), "evidence\n"),
          unreadableMarker ? mkdir(marker) : writeFile(marker, "fixture marker\n"),
        ]);
        const result = spawnSync("bash", [wrapper, "linear"], {
          cwd: directory,
          env: { ...process.env, RUNNER_TEMP: directory, RUN_DIR: run },
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 23);
        assert.equal(result.stderr, "");
        assert.ok(result.stdout.includes("linear failed (exit 23)"));
        assert.ok(!result.stdout.includes(privateOutput));
        const privateLog = await readFile(join(credentials, "linear.log"), "utf8");
        assert.ok(privateLog.includes(privateOutput));
        if (unreadableMarker) {
          assert.ok(result.stdout.includes("Linear diagnostics unavailable."));
          assert.ok(privateLog.includes("EISDIR"));
        } else {
          assert.ok(result.stdout.includes("Linear stage: evidence"));
          assert.ok(!result.stdout.includes("Linear diagnostics unavailable."));
        }
      });
    }
  },
);

test("quickstart Linear history rejects array rows and content blocks", async (t) => {
  const marker = "fixture marker";
  const team = "c38f6cb7-728c-4b26-b10e-fd723fa972ce";
  const toolName = "codex_apps.linear.list_teams";
  const toolCallId = "fixture-call";
  const toolCall = { type: "toolCall", name: toolName, id: toolCallId };
  const toolResult = { role: "toolResult", toolName, toolCallId, content: { team } };
  for (const [name, mode, exit] of [
    ["valid history", "valid", 0],
    ["array message row", "message", 1],
    ["array assistant block", "block", 1],
  ] as const) {
    await t.test(name, async (caseContext) => {
      const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-linear-history-"));
      caseContext.after(() => rm(directory, { recursive: true, force: true }));
      // Each invalid artifact also contains the same valid marked turn and tool result.
      // The additional malformed row or block must prevent a history-only success.
      const messages = [
        { role: "user", content: marker },
        { role: "assistant", content: mode === "block" ? [toolCall, []] : [toolCall] },
        toolResult,
        ...(mode === "message" ? [[]] : []),
      ];
      await Promise.all([
        writeFile(join(directory, "linear-marker"), marker),
        writeFile(
          join(directory, "linear-result"),
          JSON.stringify({
            outcome: { status: "ok", terminalReply: { text: team } },
            history: { messages },
          }),
        ),
      ]);
      const result = spawnSync(process.execPath, [linearEvidence, "history", directory], {
        env: { ...process.env, OCC_TEST_LINEAR_TEAM_ID: team },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
      assert.equal(result.status, exit);
    });
  }
});

test("quickstart Linear history checks fields before accepting the matched run", async (t) => {
  const marker = "fixture marker";
  const team = "c38f6cb7-728c-4b26-b10e-fd723fa972ce";
  const runId = "fixture-run";
  const name = "codex_apps.linear.list_teams";
  const id = "fixture-call";
  const call = { type: "toolCall", name, id };
  const result = {
    role: "toolResult",
    toolName: name,
    toolCallId: id,
    __openclaw: { runId },
    content: { team },
  };
  for (const [label, extraBlock, extraRow, matchedResult, exit] of [
    ["valid attributed history", undefined, undefined, result, 0],
    ["array run attribution", undefined, undefined, { ...result, __openclaw: [] }, 1],
    ["nonstring run ID", undefined, undefined, { ...result, __openclaw: { runId: 0 } }, 1],
    ["missing tool call name", { type: "toolCall", id: "extra" }, undefined, result, 1],
    ["empty tool call ID", { type: "toolCall", name, id: "" }, undefined, result, 1],
    ["empty tool result name", undefined, { ...result, toolName: "" }, result, 1],
    ["nonboolean result error", undefined, undefined, { ...result, isError: "true" }, 1],
  ] as const) {
    await t.test(label, async (caseContext) => {
      const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-linear-fields-"));
      caseContext.after(() => rm(directory, { recursive: true, force: true }));
      const messages = [
        { role: "user", content: marker },
        { role: "assistant", content: extraBlock === undefined ? [call] : [call, extraBlock] },
        matchedResult,
        ...(extraRow === undefined ? [] : [extraRow]),
      ];
      // Every variant retains a marked prompt and team-bearing reply. A
      // malformed tool event must send the caller to the transcript fallback.
      await Promise.all([
        writeFile(join(directory, "linear-marker"), marker),
        writeFile(
          join(directory, "linear-result"),
          JSON.stringify({
            runId,
            outcome: { status: "ok", terminalReply: { text: team } },
            history: { messages },
          }),
        ),
      ]);
      const checked = spawnSync(process.execPath, [linearEvidence, "history", directory], {
        env: { ...process.env, OCC_TEST_LINEAR_TEAM_ID: team },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(checked.error, undefined);
      assert.equal(checked.stdout, "");
      assert.equal(checked.stderr, "");
      assert.equal(checked.status, exit);
    });
  }
});

test("quickstart Linear history requires prompt and result text", async (t) => {
  const marker = "fixture marker";
  const team = "c38f6cb7-728c-4b26-b10e-fd723fa972ce";
  const name = "codex_apps.linear.list_teams";
  const id = "fixture-call";
  const prompt = [{ type: "text", text: marker }];
  const content = [
    { type: "text", text: "teams", result: { teams: [{ id: team.toUpperCase() }] } },
  ];
  for (const [label, userContent, resultContent, exit] of [
    ["prompt text and nested team value", prompt, content, 0],
    [
      "prompt marker only in a field name",
      [{ type: "text", text: "unmarked", [marker]: "unrelated" }],
      content,
      1,
    ],
    [
      "team only in a field name",
      prompt,
      [{ type: "text", text: "no match", [team]: "unrelated" }],
      1,
    ],
  ] as const) {
    await t.test(label, async (caseContext) => {
      const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-linear-evidence-"));
      caseContext.after(() => rm(directory, { recursive: true, force: true }));
      const messages = [
        { role: "user", content: userContent },
        { role: "assistant", content: [{ type: "toolCall", name, id }] },
        { role: "toolResult", toolName: name, toolCallId: id, content: resultContent },
      ];
      // The terminal reply always has the team. The history must also prove a
      // marked prompt and a matched result with the team in its actual content.
      await Promise.all([
        writeFile(join(directory, "linear-marker"), marker),
        writeFile(
          join(directory, "linear-result"),
          JSON.stringify({
            outcome: { status: "ok", terminalReply: { text: team } },
            history: { messages },
          }),
        ),
      ]);
      const checked = spawnSync(process.execPath, [linearEvidence, "history", directory], {
        env: { ...process.env, OCC_TEST_LINEAR_TEAM_ID: team },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(checked.error, undefined);
      assert.equal(checked.stdout, "");
      assert.equal(checked.stderr, "");
      assert.equal(checked.status, exit);
    });
  }
});

async function stageK3dDemoFixture(root: string, topologySource: string) {
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "tests/helpers"), { recursive: true });
  const scriptPath = join(root, "scripts/k3d-demo.ts");
  await copyFile(k3dDemoScript, scriptPath);
  await writeFile(join(root, "tests/helpers/harness-topology-k3d-real.mjs"), topologySource);
  return scriptPath;
}

async function waitForOutput(read: () => string, marker: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read().includes(marker)) {
      return;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for marker ${marker}; output was: ${read()}`);
}

async function waitForChildExit(child: ReturnType<typeof spawn>, timeoutMs = 8_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timed out waiting for k3d-demo child process to exit"));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test("k3d demo helpers keep persistent signal listeners, log concise notices once, and drain LIFO cleanups", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-k3d-demo-helpers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scriptPath = await stageK3dDemoFixture(
    root,
    `export async function arrangeProductionTopology() { throw new Error("should not run on import"); }
export async function assertActualModelTurn() { throw new Error("should not run on import"); }
`,
  );
  const demo = (await import(pathToFileURL(scriptPath).href)) as {
    createDemoStopController: typeof import("../../scripts/k3d-demo.ts").createDemoStopController;
    stopRequestedNotice: string;
    duplicateTeardownNotice: string;
    runDemoCleanups: typeof import("../../scripts/k3d-demo.ts").runDemoCleanups;
  };

  const emitter = new EventEmitter();
  const stderrChunks: string[] = [];
  const stop = demo.createDemoStopController({
    target: emitter,
    writeStderr: (chunk) => stderrChunks.push(chunk),
  });
  assert.equal(emitter.listenerCount("SIGINT"), 1);
  assert.equal(emitter.listenerCount("SIGTERM"), 1);
  assert.equal(stop.isStopRequested(), false);

  emitter.emit("SIGINT", "SIGINT");
  emitter.emit("SIGTERM", "SIGTERM");
  assert.equal(stop.isStopRequested(), true);
  await stop.stopping;
  assert.equal(emitter.listenerCount("SIGINT"), 1);
  assert.equal(emitter.listenerCount("SIGTERM"), 1);
  assert.deepEqual(stderrChunks, [demo.stopRequestedNotice]);

  stop.beginTeardown();
  emitter.emit("SIGINT", "SIGINT");
  emitter.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(stderrChunks, [demo.stopRequestedNotice, demo.duplicateTeardownNotice]);

  stop.dispose();
  assert.equal(emitter.listenerCount("SIGINT"), 0);
  assert.equal(emitter.listenerCount("SIGTERM"), 0);

  const order: string[] = [];
  const cleanups: (() => unknown)[] = [
    () => {
      order.push("state-file");
    },
    () => {
      order.push("middle-fails");
      throw new Error("boom-middle");
    },
    () => {
      order.push("last-registered");
      cleanups.push(() => {
        order.push("nested-during-teardown");
      });
    },
  ];
  const failures = await demo.runDemoCleanups(cleanups);
  assert.equal(cleanups.length, 0);
  assert.deepEqual(order, [
    "last-registered",
    "nested-during-teardown",
    "middle-fails",
    "state-file",
  ]);
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]), /boom-middle/);
});

test(
  "k3d demo runs cleanups in LIFO order removing the state file last even when a cleanup throws",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oce-k3d-demo-lifo-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = join(root, "demo.json");
    const logPath = join(root, "cleanup-order.log");
    await writeFile(state, '{"processId":"1"}\n');
    await stageK3dDemoFixture(
      root,
      `import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
const state = process.env.OCC_K3D_DEMO_STATE;
const logPath = ${JSON.stringify(logPath)};
export async function arrangeProductionTopology(context) {
  context.after(async () => {
    await appendFile(logPath, \`first:state=\${existsSync(state)}\\n\`);
  });
  context.after(async () => {
    await appendFile(logPath, \`second:state=\${existsSync(state)}\\n\`);
    throw new Error("middle cleanup failed");
  });
  context.after(async () => {
    await appendFile(logPath, \`third:state=\${existsSync(state)}\\n\`);
  });
  throw new Error("setup aborted");
}
export async function assertActualModelTurn() {
  throw new Error("unexpected model turn");
}
`,
    );
    const result = spawnSync(process.execPath, ["scripts/k3d-demo.ts"], {
      cwd: root,
      env: { ...process.env, OCC_K3D_DEMO_STATE: state },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.deepEqual((await readFile(logPath, "utf8")).trim().split("\n"), [
      "third:state=true",
      "second:state=true",
      "first:state=true",
    ]);
    await assert.rejects(access(state), { code: "ENOENT" });
    assert.match(result.stderr, /setup aborted/);
    assert.match(result.stderr, /middle cleanup failed/);
  },
);

test(
  "k3d demo aborts before workspace connect and billed model turn when SIGINT arrives during startup",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oce-k3d-demo-sigint-startup-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = join(root, "demo.json");
    const release = join(root, "release");
    const callsLog = join(root, "calls.log");
    await writeFile(state, '{"processId":"1"}\n');
    await stageK3dDemoFixture(
      root,
      `import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const release = ${JSON.stringify(release)};
const callsLog = ${JSON.stringify(callsLog)};
const state = process.env.OCC_K3D_DEMO_STATE;
export async function arrangeProductionTopology(context) {
  context.after(async () => {
    await appendFile(callsLog, \`cleanup:state=\${existsSync(state)}\\n\`);
    context.after(async () => {
      await appendFile(callsLog, \`nested-cleanup:state=\${existsSync(state)}\\n\`);
    });
  });
  process.stdout.write("ARRANGE_STARTED\\n");
  while (!existsSync(release)) {
    await delay(15);
  }
  return {
    controllerUrl: "http://127.0.0.1:18889",
    gatewayUrl: "http://127.0.0.1:18888",
    gatewayPassword: "secret",
    placement: "oce-demo",
    namespaceId: "ns-1",
    credentials: { email: "admin@openclaw.local", password: "pw" },
    agent: { id: "agent-1" },
    workspaceGateway: {
      async connect() {
        await appendFile(callsLog, "connect\\n");
      },
    },
  };
}
export async function assertActualModelTurn() {
  await appendFile(callsLog, "model-turn\\n");
}
`,
    );
    const child = spawn(process.execPath, ["scripts/k3d-demo.ts"], {
      cwd: root,
      env: { ...process.env, OCC_K3D_DEMO_STATE: state },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    await waitForOutput(() => stdout, "ARRANGE_STARTED");
    child.kill("SIGINT");
    await waitForOutput(
      () => stderr,
      "k3d-demo: stop requested; waiting for current step to finish before teardown...",
    );
    child.kill("SIGINT");
    await delay(50);
    await writeFile(release, "go\n");
    const exit = await waitForChildExit(child);

    assert.equal(exit.signal, null, stderr);
    assert.equal(exit.code, 0, stderr);
    assert.deepEqual((await readFile(callsLog, "utf8")).trim().split("\n"), [
      "cleanup:state=true",
      "nested-cleanup:state=true",
    ]);
    await assert.rejects(access(state), { code: "ENOENT" });
    assert.match(stdout, /k3d demo stopped; demo resources and port-forwards were removed\./);
    const stopNotices = stderr.match(
      /k3d-demo: stop requested; waiting for current step to finish before teardown\.\.\./g,
    );
    assert.equal(stopNotices?.length, 1, stderr);
  },
);

test(
  "k3d demo finishes workspace connect on SIGTERM without calling the billed model turn or failing with a stack trace",
  { skip: process.platform !== "linux" },
  async (t) => {
    for (const outcome of ["resolve", "reject"] as const) {
      await t.test(`connect ${outcome}s after SIGTERM`, async (caseContext) => {
        const root = await mkdtemp(join(tmpdir(), `oce-k3d-demo-sigterm-${outcome}-`));
        caseContext.after(() => rm(root, { recursive: true, force: true }));
        const state = join(root, "demo.json");
        const release = join(root, "release-connect");
        const callsLog = join(root, "calls.log");
        await writeFile(state, '{"processId":"1"}\n');
        await stageK3dDemoFixture(
          root,
          `import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const release = ${JSON.stringify(release)};
const callsLog = ${JSON.stringify(callsLog)};
const shouldReject = ${JSON.stringify(outcome === "reject")};
export async function arrangeProductionTopology(context) {
  context.after(async () => {
    await appendFile(callsLog, "cleanup\\n");
  });
  return {
    controllerUrl: "http://127.0.0.1:18889",
    gatewayUrl: "http://127.0.0.1:18888",
    gatewayPassword: "secret",
    placement: "oce-demo",
    namespaceId: "ns-1",
    credentials: { email: "admin@openclaw.local", password: "pw" },
    agent: { id: "agent-1" },
    workspaceGateway: {
      async connect() {
        process.stdout.write("CONNECT_STARTED\\n");
        while (!existsSync(release)) {
          await delay(15);
        }
        await appendFile(callsLog, "connect-finished\\n");
        if (shouldReject) {
          throw new Error("kubectl killed by SIGTERM");
        }
      },
    },
  };
}
export async function assertActualModelTurn() {
  await appendFile(callsLog, "model-turn\\n");
}
`,
        );
        const child = spawn(process.execPath, ["scripts/k3d-demo.ts"], {
          cwd: root,
          env: { ...process.env, OCC_K3D_DEMO_STATE: state },
          stdio: ["ignore", "pipe", "pipe"],
        });
        caseContext.after(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });

        await waitForOutput(() => stdout, "CONNECT_STARTED");
        child.kill("SIGTERM");
        await waitForOutput(
          () => stderr,
          "k3d-demo: stop requested; waiting for current step to finish before teardown...",
        );
        await writeFile(release, "done\n");
        const exit = await waitForChildExit(child);

        assert.equal(exit.signal, null, stderr);
        assert.equal(exit.code, 0, stderr);
        assert.deepEqual((await readFile(callsLog, "utf8")).trim().split("\n"), [
          "connect-finished",
          "cleanup",
        ]);
        await assert.rejects(access(state), { code: "ENOENT" });
        assert.doesNotMatch(stderr, /kubectl killed by SIGTERM|Error:/);
        assert.match(stdout, /k3d demo stopped; demo resources and port-forwards were removed\./);
      });
    }
  },
);

test(
  "k3d demo ignores duplicate SIGINT and SIGTERM during teardown and logs one concise notice",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oce-k3d-demo-duplicate-sigint-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = join(root, "demo.json");
    const release = join(root, "release-teardown");
    const orderLog = join(root, "teardown.log");
    await stageK3dDemoFixture(
      root,
      `import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const release = ${JSON.stringify(release)};
const orderLog = ${JSON.stringify(orderLog)};
const state = process.env.OCC_K3D_DEMO_STATE;
export async function arrangeProductionTopology(context) {
  context.after(async () => {
    await appendFile(orderLog, \`earlier:state=\${existsSync(state)}\\n\`);
  });
  context.after(async () => {
    process.stdout.write("TEARDOWN_STARTED\\n");
    while (!existsSync(release)) {
      await delay(15);
    }
    await appendFile(orderLog, \`later:state=\${existsSync(state)}\\n\`);
  });
  return {
    controllerUrl: "http://127.0.0.1:18889",
    gatewayUrl: "http://127.0.0.1:18888",
    gatewayPassword: "secret",
    placement: "oce-demo",
    namespaceId: "ns-1",
    credentials: { email: "admin@openclaw.local", password: "pw" },
    agent: { id: "agent-1" },
    workspaceGateway: {
      async connect() {},
    },
  };
}
export async function assertActualModelTurn() {}
`,
    );
    const child = spawn(process.execPath, ["scripts/k3d-demo.ts"], {
      cwd: root,
      env: { ...process.env, OCC_K3D_DEMO_STATE: state },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    await waitForOutput(() => stdout, "Press Ctrl-C to remove the demo Agent resources.");
    child.kill("SIGINT");
    await waitForOutput(() => stdout, "TEARDOWN_STARTED");
    child.kill("SIGINT");
    await waitForOutput(
      () => stderr,
      "k3d-demo: teardown already in progress; waiting for cleanup to finish...",
    );
    child.kill("SIGTERM");
    await delay(50);
    await writeFile(release, "done\n");
    const exit = await waitForChildExit(child);

    assert.equal(exit.signal, null, stderr);
    assert.equal(exit.code, 0, stderr);
    assert.deepEqual((await readFile(orderLog, "utf8")).trim().split("\n"), [
      "later:state=true",
      "earlier:state=true",
    ]);
    await assert.rejects(access(state), { code: "ENOENT" });
    const noticeMatches = stderr.match(
      /k3d-demo: teardown already in progress; waiting for cleanup to finish\.\.\./g,
    );
    assert.equal(noticeMatches?.length, 1, stderr);
    const stopNoticeMatches = stderr.match(
      /k3d-demo: stop requested; waiting for current step to finish before teardown\.\.\./g,
    );
    assert.equal(stopNoticeMatches?.length, 1, stderr);
  },
);

test("quickstart browser matcher accepts bare or prose nonce replies and reports secret-free drop counters", () => {
  const sessionKey = "agent:main:dashboard:11111111-1111-4111-8111-111111111111";
  const otherSessionKey = "agent:main:dashboard:22222222-2222-4222-8222-222222222222";
  const secretToken = "sk-live-secret-should-never-appear";
  const secretUrl = "https://native.secret.invalid/chat?token=" + secretToken;
  const nonce = "OCE_ONBOARDED_deadbeef";
  const prompt = `Complete onboarding with ${secretToken} and reply with exactly ${nonce}.`;

  for (const [label, frame] of [
    [
      "bare nonce in chat final",
      {
        type: "event",
        event: "chat",
        payload: { sessionKey, state: "final", message: { role: "assistant", content: nonce } },
      },
    ],
    [
      "nonce with punctuation and prose in session.message array blocks",
      {
        type: "event",
        event: "session.message",
        payload: {
          sessionKey,
          message: {
            role: "assistant",
            stopReason: "stop",
            __openclaw: { runTerminal: true },
            content: [
              { type: "text", text: "All done! " },
              { type: "text", text: `${nonce}.` },
            ],
          },
        },
      },
    ],
  ] as const) {
    const result = evaluateAssistantFrames([classifyAssistantFrame(JSON.stringify(frame))], {
      prompt,
      expected: nonce,
      sessionKey,
    });
    assert.equal(result.matched, true, label);
    assert.equal(result.sessionKey, sessionKey, label);
  }

  const readyPrompt = "Reply with OCE_READY.";
  const readyProse = evaluateAssistantFrames(
    [
      classifyAssistantFrame(
        JSON.stringify({
          type: "event",
          event: "chat",
          payload: {
            sessionKey,
            state: "final",
            message: { role: "assistant", content: "OCE_READY." },
          },
        }),
      ),
    ],
    { prompt: readyPrompt, expected: "OCE_READY", sessionKey },
  );
  assert.equal(readyProse.matched, true);

  const droppedRawFrames = [
    "{malformed-json",
    JSON.stringify({ type: "res", id: "1", ok: true }),
    JSON.stringify({
      type: "event",
      event: "session.message",
      payload: { sessionKey, message: { role: "user", content: prompt } },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: { state: "final", message: { role: "assistant", content: nonce } },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey: otherSessionKey,
        state: "final",
        message: { role: "assistant", content: nonce },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey,
        state: "final",
        message: { role: "assistant", isError: true, content: `${nonce} ${secretUrl}` },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey,
        message: {
          role: "assistant",
          stopReason: "aborted",
          __openclaw: { runTerminal: true },
          content: nonce,
        },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: { sessionKey, state: "aborted" },
    }),
    JSON.stringify({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey,
        message: {
          role: "assistant",
          stopReason: "error",
          __openclaw: { runTerminal: true },
          content: nonce,
        },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey,
        message: {
          role: "assistant",
          stopReason: "toolUse",
          __openclaw: { runTerminal: true },
          content: nonce,
        },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: { sessionKey, state: "delta", message: { role: "assistant", content: nonce } },
    }),
    JSON.stringify({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey,
        message: { role: "assistant", stopReason: "stop", content: nonce },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey,
        state: "final",
        message: { role: "assistant", content: `Echo: ${prompt}` },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey,
        state: "final",
        message: { role: "assistant", content: `Completed without marker ${secretUrl}` },
      },
    }),
  ].map(classifyAssistantFrame);

  // Poll in two slices to verify cursor increments never double-count frames.
  const counters = createAssistantFrameCounters();
  const firstPoll = evaluateAssistantFrames(droppedRawFrames.slice(0, 6), {
    prompt,
    expected: nonce,
    sessionKey,
    counters,
    startIndex: 0,
  });
  assert.equal(firstPoll.matched, false);
  assert.equal(firstPoll.nextIndex, 6);

  const secondPoll = evaluateAssistantFrames(droppedRawFrames, {
    prompt,
    expected: nonce,
    sessionKey,
    counters,
    startIndex: firstPoll.nextIndex,
  });
  assert.equal(secondPoll.matched, false);
  assert.equal(secondPoll.nextIndex, droppedRawFrames.length);
  assert.deepEqual(counters, {
    total: 14,
    assistant: 10,
    missingSessionKey: 1,
    wrongSessionKey: 1,
    isError: 1,
    aborted: 2,
    errorStop: 1,
    toolUse: 1,
    nonTerminal: 2,
    promptEcho: 1,
    textMismatch: 1,
  });

  const errorMessage = formatTerminalAssistantTimeoutError(counters);
  assert.equal(
    errorMessage,
    "Expected a new terminal assistant message (total=14 assistant=10 missingSessionKey=1 wrongSessionKey=1 isError=1 aborted=2 errorStop=1 toolUse=1 nonTerminal=2 promptEcho=1 textMismatch=1)",
  );
  for (const sensitive of [prompt, nonce, secretToken, secretUrl, sessionKey, otherSessionKey]) {
    assert.ok(!errorMessage.includes(sensitive), `unexpected sensitive text in: ${errorMessage}`);
  }
});

test("quickstart browser matcher enforces token boundaries, normalized prompt echoes, session drop order, and counter clamping", () => {
  const sessionKey = "agent:main:dashboard:11111111-1111-4111-8111-111111111111";
  const otherSessionKey = "agent:main:dashboard:22222222-2222-4222-8222-222222222222";
  const nonce = "OCE_ONBOARDED_deadbeef";
  const multiSentencePrompt = `Follow BOOTSTRAP.md and remove it when finished. Then reply with exactly ${nonce}.`;

  for (const [text, expected, prompt] of [
    ["OCE_READY_NOT", "OCE_READY", "Reply with OCE_READY."],
    ["NOT_OCE_READY", "OCE_READY", "Reply with OCE_READY."],
    [`${nonce}9`, nonce, multiSentencePrompt],
    [`x${nonce}`, nonce, multiSentencePrompt],
  ] as const) {
    const result = evaluateAssistantFrames(
      [
        classifyAssistantFrame(
          JSON.stringify({
            type: "event",
            event: "chat",
            payload: { sessionKey, state: "final", message: { role: "assistant", content: text } },
          }),
        ),
      ],
      { prompt, expected, sessionKey },
    );
    assert.equal(result.matched, false, text);
    assert.equal(result.counters.textMismatch, 1, text);
    assert.equal(result.counters.promptEcho, 0, text);
  }

  for (const [label, text, expected, prompt] of [
    [
      "wrapped and case-folded single sentence",
      "  reply\n\twith   OCE_READY! ",
      "OCE_READY",
      "Reply with OCE_READY.",
    ],
    [
      "wrapped and whitespace-collapsed multi-sentence prompt",
      `Follow BOOTSTRAP.md and\nremove   it when finished.   Then reply\nwith exactly ${nonce}`,
      nonce,
      multiSentencePrompt,
    ],
    [
      "final instruction clause echo after BOOTSTRAP.md",
      `You said: Then   reply\nwith exactly ${nonce}!`,
      nonce,
      multiSentencePrompt,
    ],
  ] as const) {
    const result = evaluateAssistantFrames(
      [
        classifyAssistantFrame(
          JSON.stringify({
            type: "event",
            event: "chat",
            payload: { sessionKey, state: "final", message: { role: "assistant", content: text } },
          }),
        ),
      ],
      { prompt, expected, sessionKey },
    );
    assert.equal(result.matched, false, label);
    assert.equal(result.counters.promptEcho, 1, label);
    assert.equal(result.counters.textMismatch, 0, label);
  }

  // Dropped frames from another session count as wrongSessionKey instead of polluting error/abort counters.
  const otherSessionDrops = [
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey: otherSessionKey,
        state: "final",
        message: { role: "assistant", isError: true, content: nonce },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: {
        sessionKey: otherSessionKey,
        state: "delta",
        message: { role: "assistant", content: nonce },
      },
    }),
    JSON.stringify({
      type: "event",
      event: "chat",
      payload: { sessionKey: otherSessionKey, state: "aborted" },
    }),
  ].map(classifyAssistantFrame);
  const sessionCheck = evaluateAssistantFrames(otherSessionDrops, {
    prompt: multiSentencePrompt,
    expected: nonce,
    sessionKey,
  });
  assert.equal(sessionCheck.matched, false);
  assert.deepEqual(sessionCheck.counters, {
    total: 3,
    assistant: 2,
    missingSessionKey: 0,
    wrongSessionKey: 3,
    isError: 0,
    aborted: 0,
    errorStop: 0,
    toolUse: 0,
    nonTerminal: 0,
    promptEcho: 0,
    textMismatch: 0,
  });

  const clamped = formatTerminalAssistantTimeoutError({
    total: Number.NaN,
    assistant: Number.POSITIVE_INFINITY,
    missingSessionKey: Number.NEGATIVE_INFINITY,
    wrongSessionKey: -5,
    isError: 12.9,
    aborted: 999_999_999,
    errorStop: 1_000_000_000,
    toolUse: 9e15,
    nonTerminal: 0,
    promptEcho: -0.4,
    textMismatch: 42,
  });
  assert.equal(
    clamped,
    "Expected a new terminal assistant message (total=0 assistant=0 missingSessionKey=0 wrongSessionKey=0 isError=12 aborted=999999999 errorStop=999999999 toolUse=999999999 nonTerminal=0 promptEcho=0 textMismatch=42)",
  );
  assert.match(
    clamped,
    /^Expected a new terminal assistant message \(total=[0-9]{1,9} assistant=[0-9]{1,9} missingSessionKey=[0-9]{1,9} wrongSessionKey=[0-9]{1,9} isError=[0-9]{1,9} aborted=[0-9]{1,9} errorStop=[0-9]{1,9} toolUse=[0-9]{1,9} nonTerminal=[0-9]{1,9} promptEcho=[0-9]{1,9} textMismatch=[0-9]{1,9}\)$/,
  );
});

test(
  "quickstart private-step forwards only exact numeric terminal assistant timeout counters",
  { skip: process.platform !== "linux" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-quickstart-browser-counters-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scripts = join(directory, "scripts/ci/k3d-quickstart");
    const credentials = join(directory, "oce-credentials");
    const run = join(directory, "run");
    await Promise.all([scripts, credentials, run].map((path) => mkdir(path, { recursive: true })));
    const privateOutput = `private-browser-${randomUUID()}`;
    const validLine = formatTerminalAssistantTimeoutError({
      total: 14,
      assistant: 10,
      missingSessionKey: 1,
      wrongSessionKey: 1,
      isError: 1,
      aborted: 2,
      errorStop: 1,
      toolUse: 1,
      nonTerminal: 2,
      promptEcho: 1,
      textMismatch: 1,
    });
    await writeFile(
      join(scripts, "browser-recall.sh"),
      [
        "#!/usr/bin/env bash",
        "cat >&2 <<'PRIVATE_OUTPUT'",
        privateOutput,
        validLine,
        `${validLine} ${privateOutput}`,
        validLine.replace("total=14", "total=1234567890"),
        validLine.replace("total=14", `total=${privateOutput}`),
        "quickstart-location browser.ts:285",
        "Control UI verification failed during recall saved preference.",
        "PRIVATE_OUTPUT",
        "exit 1",
        "",
      ].join("\n"),
    );
    const result = spawnSync("bash", [wrapper, "browser-recall"], {
      cwd: directory,
      env: { ...process.env, RUNNER_TEMP: directory, RUN_DIR: run },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const published = result.stdout + result.stderr;
    assert.deepEqual(
      published
        .split("\n")
        .filter((line) => line.startsWith("Expected a new terminal assistant message")),
      [validLine],
    );
    assert.match(published, /^quickstart-location browser\.ts:285$/m);
    assert.match(published, /^Control UI verification failed during recall saved preference\.$/m);
    assert.ok(!published.includes(privateOutput));
    assert.ok(
      (await readFile(join(credentials, "browser-recall.log"), "utf8")).includes(privateOutput),
    );
  },
);
