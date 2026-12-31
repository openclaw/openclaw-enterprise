import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { asRecord } from "../../packages/utils/src/objects.ts";
import {
  protectedText,
  protectedModelApiKey,
  registerQaSecret,
  redactQaError,
} from "../helpers/qa-secrets.ts";
import { qaGroupFromValues } from "../helpers/qa-scim-group-values.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  registerQaCommandFailureCases,
  registerQaImageBuildEvidenceCases,
  runQaCredentialMaterializationCase,
  runQaMultilineRedactionCase,
  runQaEncodedRedactionCase,
  runQaPrivateFileCase,
} from "./qa-command-evidence-cases.ts";
import { registerQaCodexPolicyThreadCase } from "./qa-codex-policy-thread-case.ts";
import {
  registerQaNativeToolEvidenceCase,
  failedClosed,
  judgedDeny,
  runQaApprovalReviewEvidenceCase,
  runQaFailedReviewedReadCase,
  runQaModelFailureEvidenceCase,
} from "./qa-native-tool-evidence-case.ts";
import {
  registerQaAgentLifecycleDiagnosticsCases,
  runQaWaitDiagnosticCase,
} from "./qa-agent-lifecycle-diagnostics-cases.ts";
import { registerQaHttpChatCleanupCases } from "./qa-http-chat-cleanup-cases.ts";
import { registerQaHttpChatRoutingCases } from "./qa-http-chat-routing-cases.ts";
import { registerQaHttpChatStreamCases } from "./qa-http-chat-stream-cases.ts";

test("QA Agent reads the selected Preset in its Namespace", async (t) => {
  const { createQaAgent, loadQaPresets } = await import("../helpers/qa-installation.mjs");
  function fixture(namespaceId: string, presetNamespaceId = namespaceId) {
    const calls: { method: string; path: string }[] = [];
    const stopped = new Error("stop after Preset lookup");
    return {
      calls,
      stopped,
      installation: {
        retained: false,
        controlPlane: namespaceId === "ns-default" ? "kubernetes" : "compose",
        sandbox: "none",
        defaultNamespace: { id: "ns-default" },
        namespace: { id: namespaceId },
        presets: [{ id: "pre-codex", namespaceId: presetNamespaceId, name: "Standard Codex" }],
        async api(method: string, path: string) {
          calls.push({ method, path });
          // Both Namespaces offer the same names. Only their IDs distinguish the Presets.
          for (const id of ["ns-default", "ns-compose"]) {
            if (method === "GET" && path === `/namespaces/${id}/presets`) {
              return ["Standard Codex", "Standard OpenClaw", "default-codex"].map(
                (name, index) => ({
                  id: `pre-${id}-${index}`,
                  namespaceId: id,
                  name,
                }),
              );
            }
          }
          throw stopped;
        },
      },
    };
  }

  for (const namespaceId of ["ns-default", "ns-compose"]) {
    await t.test(`fetches the selected Preset in ${namespaceId}`, async () => {
      const { calls, stopped, installation } = fixture(namespaceId);
      await loadQaPresets(installation);
      // Stop after the detail lookup, before credential reads or Agent creation.
      await assert.rejects(createQaAgent(installation, "Codex"), (error) => error === stopped);
      assert.deepEqual(calls, [
        { method: "GET", path: `/namespaces/${namespaceId}/presets` },
        { method: "GET", path: `/namespaces/${namespaceId}/presets/pre-${namespaceId}-0` },
      ]);
    });
  }

  await t.test("refuses a Preset summary from another Namespace", async () => {
    const { calls, installation } = fixture("ns-compose", "ns-other");
    await assert.rejects(
      createQaAgent(installation, "Codex"),
      /Preset must belong to the QA Namespace/,
    );
    assert.deepEqual(calls, []);
  });

  await t.test("reports a missing Standard Preset before making a request", async () => {
    const { calls, installation } = fixture("ns-compose");
    installation.presets = [];
    await assert.rejects(
      createQaAgent(installation, "Codex"),
      /Standard Codex Preset must be available/,
    );
    assert.deepEqual(calls, []);
  });
});

test("QA credentials require a private regular file and reject symlink substitution", async (t) => {
  const directory = await temporaryDirectory(t, "qa-credential-");
  const credential = join(directory, "credential");
  await writeFile(credential, " test-only-credential\n", { mode: 0o600 });
  assert.equal(await protectedText(credential, "test credential"), "test-only-credential");
  // Compose preserves the administrator's password exactly, including surrounding whitespace.
  assert.equal(
    await protectedText(credential, "bootstrap password", { trim: false }),
    " test-only-credential\n",
  );

  await runQaPrivateFileCase(directory, credential, { chmod, symlink });
});

test("API-key QA injection stays in the consumer and its errors are redacted", async () => {
  const secret = "synthetic-environment-model-credential";
  const env = { OCC_TEST_QA_MODEL_API_KEY: secret };
  assert.equal(await protectedModelApiKey(env), secret);
  const failure = redactQaError(new Error("provider rejected " + secret));
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "provider rejected [REDACTED]");
  await assert.rejects(
    protectedModelApiKey({ OCC_TEST_QA_MODEL_API_KEY: "  " }),
    /must not be empty/,
  );
  const helper = new URL("../helpers/qa-installation.mjs", import.meta.url).href;
  const result = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { launcherEnvironment } from ${JSON.stringify(helper)};
    const env = launcherEnvironment();
    console.log(JSON.stringify({
      modelKey: Object.hasOwn(env, "OCC_TEST_QA_MODEL_API_KEY"),
      subnet: env.OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR,
    }));
  `,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        OCC_TEST_QA_MODEL_API_KEY: secret,
        OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR: "10.253.4.0/24",
      },
    },
  );
  assert.deepEqual(JSON.parse(result), { modelKey: false, subnet: "10.253.4.0/24" });
});

test(
  "parallel QA stages publish complete outcomes, failures and timings",
  { timeout: 30_000 },
  async (t) => {
    const directory = await temporaryDirectory(t, "qa-report-");
    const evidenceDirectory = join(directory, "qa-matrix-evidence");
    await mkdir(evidenceDirectory);
    const output = join(evidenceDirectory, "matrix.json");
    const summary = join(directory, "summary.md");
    const script = fileURLToPath(new URL("../../scripts/ci/qa-matrix-summary.ts", import.meta.url));
    const secret = "synthetic-stage-secret-value";
    const selection = [
      {
        cell: "compose/Codex",
        scenarios: Array.from({ length: 20 }, (_, i) => `scenario-${i}`),
        unselected: [],
      },
    ];
    const reportModule = new URL("../helpers/qa-report.mjs", import.meta.url).href;
    const secretsModule = new URL("../helpers/qa-secrets.ts", import.meta.url).href;
    // Exercise the real reporter under node:test, including failed subtests.
    // A shared writeFile without a serialized snapshot can lose concurrent rows
    // or leave a trailing fragment of the previous JSON document.
    const source = `
    import test from 'node:test';
    import { createQaReport } from ${JSON.stringify(reportModule)};
    import { registerQaSecret } from ${JSON.stringify(secretsModule)};
    const secret = ${JSON.stringify(secret)};
    registerQaSecret(secret);
    const report = createQaReport(${JSON.stringify(output)}, {
      scope: 'full', concurrency: 4, selection: ${JSON.stringify(selection)},
    });
    test('parallel report', { concurrency: 4 }, async (t) => {
      await Promise.all(Array.from({length: 20}, (_, i) =>
        report.stage(t, 'compose/Codex', 'stage-' + i, async () => {
          if (i === 2) throw new Error('blocked by unavailable test prerequisite');
          if (i === 7) throw new Error('expected assertion failure for ' + secret);
          // A DOMException's message is getter-only; redaction must keep it.
          if (i === 11) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          if (i === 13) throw undefined;
        }, 'scenario-' + i)
      ));
      await report.save();
    });
  `;
    // Capture the child's own node:test output instead of forwarding its events.
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    });
    let diagnostic = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        diagnostic += chunk;
      });
    }
    const [exitCode] = await once(child, "close");
    assert.equal(exitCode, 1, diagnostic);
    assert.match(diagnostic, /expected assertion failure for \[REDACTED\]/);
    assert.ok(!diagnostic.includes(secret));
    const snapshot = await readFile(output, "utf8");
    assert.ok(!snapshot.includes(secret));
    const report = asRecord(JSON.parse(snapshot));
    assert.ok(report, "expected a QA report object");
    assert.equal(report.scope, "full");
    assert.equal(report.concurrency, 4);
    assert.deepEqual(report.selection, selection);
    assert.ok(Array.isArray(report.outcomes), "expected QA outcomes");
    const outcomes = report.outcomes.map((value: unknown) => {
      const row = asRecord(value);
      assert.ok(row, "expected a QA outcome object");
      return row;
    });
    assert.equal(outcomes.length, 20);
    assert.equal(new Set(outcomes.map((row) => row.scenario)).size, 20);
    for (let i = 0; i < 20; i += 1) {
      const row = outcomes.find((value) => value.stage === `stage-${i}`);
      assert.ok(row, `expected outcome for stage-${i}`);
      assert.equal(row.cell, "compose/Codex");
      assert.equal(row.scenario, `scenario-${i}`);
      let expectedOutcome = "passed";
      if (i === 2) {
        expectedOutcome = "blocked";
      } else if (i === 7 || i === 11 || i === 13) {
        expectedOutcome = "failed";
      }
      assert.equal(row.outcome, expectedOutcome);
      assert.ok(typeof row.startedAt === "string");
      assert.ok(Number.isFinite(Date.parse(row.startedAt)));
      assert.ok(typeof row.durationMs === "number");
      assert.ok(Number.isInteger(row.durationMs) && row.durationMs >= 0);
    }
    const blocked = outcomes.find((row) => row.stage === "stage-2");
    assert.ok(blocked && typeof blocked.reason === "string");
    assert.match(blocked.reason, /blocked by/);
    assert.equal(
      outcomes.find((row) => row.stage === "stage-7")?.reason,
      "expected assertion failure for [REDACTED]",
    );
    assert.equal(
      outcomes.find((row) => row.stage === "stage-11")?.reason,
      "The operation was aborted due to timeout",
    );
    assert.equal(outcomes.find((row) => row.stage === "stage-13")?.reason, "undefined");
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(evidenceDirectory), ["matrix.json"]);

    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary },
      timeout: 5_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const markdown = await readFile(summary, "utf8");
    assert.match(markdown, /Scope: full/);
    const expectedRows = outcomes.map(
      ({ cell, scenario, stage, outcome }) => `| ${cell} | ${scenario} | ${stage} | ${outcome} |`,
    );
    assert.deepEqual(
      markdown
        .split("\n")
        .filter((line) => /^\| compose\/Codex \| scenario-\d+ \| stage-\d+ \|/u.test(line)),
      expectedRows,
    );
  },
);

test("OpenShift QA refuses an inherited model credential override", async () => {
  const { selectQaMatrix, validateQaInputs } = await import("../helpers/qa-selection.mjs");
  const env = {
    OCC_TEST_QA_SCENARIOS: "openshift-restricted-v2",
    OCC_TEST_QA_INSTALLATION: "openshift",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_OPENSHIFT_DISPOSABLE: "1",
    OCC_TEST_QA_OPENSHIFT_ORIGIN: "https://controller.example.test",
    OCC_TEST_QA_OPENSHIFT_INSTALLATION: "ins_test",
    OCC_TEST_QA_OPENSHIFT_NAMESPACE: "qa-control",
    OCC_TEST_QA_OPENSHIFT_SERVICE_KEY_FILE: "service-key",
    OCC_TEST_KUBERNETES_KUBECONFIG: "kubeconfig",
    OCC_TEST_KUBERNETES_CONTEXT: "qa-openshift",
    OCC_TEST_QA_OPENAI_KEY_FILE: "model-key",
    OCC_TEST_QA_CODEX_MODEL: "test-model",
  };
  const selection = selectQaMatrix(env);
  validateQaInputs(selection, env);
  // A key inherited from another run must not replace the selected file.
  assert.throws(
    () => validateQaInputs(selection, { ...env, OCC_TEST_QA_MODEL_API_KEY: "synthetic-key" }),
    /Unset OCC_TEST_QA_MODEL_API_KEY/,
  );
});

test("QA selection keeps prerequisite credentials and reports omitted coverage", async () => {
  const { selectQaMatrix, validateQaInputs } = await import("../helpers/qa-selection.mjs");
  const selected = selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "model-ui,console-secrets" });
  assert.equal(selected.scope, "partial:selected");
  assert.deepEqual(
    selected.cells.map(({ cell, scenarios }) => ({ cell, scenarios })),
    [
      { cell: "compose/OpenClaw", scenarios: ["model-ui", "console-secrets"] },
      { cell: "compose/Codex", scenarios: ["console-secrets"] },
      { cell: "kubernetes/OpenClaw", scenarios: ["model-ui", "console-secrets"] },
      { cell: "kubernetes/Codex", scenarios: ["console-secrets"] },
    ],
  );
  assert.deepEqual(selected.cells[1]?.unselected, [
    "http-chat",
    "codex-search-config",
    "agent-audit",
    "git-write",
    "git-push-denied",
    "slack",
  ]);
  assert.deepEqual(selected.cells[0]?.notApplicable, [
    "codex-search-config",
    "agent-audit",
    "git-write",
    "git-push-denied",
    "slack",
    "teams",
    "gateway-startup-credentials",
    "vault-gateway-startup-credentials",
  ]);
  assert.throws(() => validateQaInputs(selected, {}), /OPENAI_KEY_FILE is required/);
  assert.throws(
    () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "model-ui,typo" }),
    /invalid QA scenario/,
  );
  assert.throws(() => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "" }), /invalid QA scenario/);
  assert.throws(
    () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "model-ui", OCC_TEST_QA_PRESET: "Codex" }),
    /not applicable/,
  );
  for (const scenarios of [
    "gateway-startup-credentials,vault-gateway-startup-credentials",
    "vault-gateway-startup-credentials,gateway-startup-credentials",
  ]) {
    assert.throws(
      () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: scenarios }),
      /separate installations/,
    );
  }
  const gateway = selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "gateway-startup-credentials" });
  assert.deepEqual(
    gateway.cells.filter(({ scenarios }) => scenarios.length > 0).map(({ cell }) => cell),
    ["kubernetes/Codex"],
  );
  assert.deepEqual(gateway.requiredEnv, ["OCC_TEST_QA_CODEX_TOKEN_FILE"]);
  assert.throws(
    () =>
      selectQaMatrix({
        OCC_TEST_QA_SCENARIOS: "gateway-startup-credentials",
        OCC_TEST_QA_INSTALLATION: "compose",
      }),
    /not applicable/,
  );
  const openclaw = selectQaMatrix({ OCC_TEST_QA_PRESET: "OpenClaw" });
  assert.deepEqual(openclaw.cells[0]?.scenarios, ["http-chat", "model-ui", "console-secrets"]);
  assert.equal(openclaw.repository, false);
  assert.ok(!openclaw.requiredEnv.some((name) => /REPOSITORY|GITHUB_OBSERVER/.test(name)));
  assert.throws(
    () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "git-write", OCC_TEST_QA_PRESET: "OpenClaw" }),
    /not applicable/,
  );
  const git = selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "git-write,git-push-denied" });
  assert.deepEqual(
    git.cells.map(({ cell, scenarios }) => ({ cell, scenarios })),
    [
      { cell: "compose/OpenClaw", scenarios: [] },
      { cell: "compose/Codex", scenarios: ["git-write", "git-push-denied"] },
      { cell: "kubernetes/OpenClaw", scenarios: [] },
      { cell: "kubernetes/Codex", scenarios: ["git-write", "git-push-denied"] },
    ],
  );
  assert.ok(git.repository);
  assert.ok(!git.requiredEnv.includes("OCC_TEST_QA_OPENAI_KEY_FILE"));
  assert.ok(!openclaw.requiredEnv.some((name) => /CODEX|SLACK|CALENDAR/.test(name)));
  const secrets = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "console-secrets",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_INSTALLATION: "compose",
  });
  assert.equal(secrets.browser, true);
  assert.deepEqual(secrets.requiredEnv, ["OCC_TEST_QA_CODEX_TOKEN_FILE"]);
  const audit = selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "agent-audit" });
  assert.deepEqual(
    audit.cells.filter(({ scenarios }) => scenarios.length > 0).map(({ cell }) => cell),
    ["compose/Codex"],
  );
  assert.deepEqual(audit.requiredEnv, ["OCC_TEST_QA_CODEX_TOKEN_FILE"]);
  assert.throws(
    () =>
      selectQaMatrix({
        OCC_TEST_QA_SCENARIOS: "agent-audit",
        OCC_TEST_QA_INSTALLATION: "kubernetes",
      }),
    /not applicable/,
  );
  const scratchInput = {
    OCC_TEST_QA_SCENARIOS: "scratch-volume",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
  };
  const scratch = selectQaMatrix(scratchInput);
  assert.equal(scratch.scratchVolume, true);
  assert.ok(scratch.cells.every((cell) => cell.scenarios.length === 0));
  assert.equal(scratch.repository, false);
  assert.equal(scratch.browser, false);
  assert.deepEqual(scratch.requiredEnv, [
    "OCC_TEST_QA_OPENAI_KEY_FILE",
    "OCC_TEST_QA_OPENAI_MODEL",
    "OCC_TEST_QA_SANDBOX_ENV",
  ]);
  assert.throws(
    () => selectQaMatrix({ ...scratchInput, OCC_TEST_QA_INSTALLATION: "compose" }),
    /requires Kubernetes/,
  );
  assert.throws(
    () => selectQaMatrix({ ...scratchInput, OCC_TEST_QA_PRESET: "OpenClaw" }),
    /not applicable/,
  );
  assert.throws(() => validateQaInputs(scratch, {}), /OPENAI_KEY_FILE is required/);

  // Excluding Git for a missing Codex permission profile must keep independent QA work.
  const withoutProfile = selectQaMatrix({
    ...scratchInput,
    OCC_TEST_QA_SCENARIOS: "git-write,scratch-volume",
    OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES: "0",
  });
  assert.ok(withoutProfile.scratchVolume);
  assert.equal(withoutProfile.repository, false);
  assert.equal(withoutProfile.exclusions.length, 1);

  // SCIM issues a directory credential. Ordinary runs must never select it.
  const staging = { OCC_TEST_QA_INSTALLATION: "staging", OCC_TEST_QA_SCENARIOS: "scim-staging" };
  const scim = selectQaMatrix(staging);
  assert.equal(scim.scimStaging, true);
  assert.ok(!selectQaMatrix({}).scenarios.includes("scim-staging"));
  assert.throws(
    () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "scim-staging" }),
    /explicit staging target/,
  );
  assert.throws(
    () => selectQaMatrix({ ...staging, OCC_TEST_QA_SCENARIOS: "scim-staging,slack" }),
    /invalid QA installation/,
  );
  const target = {
    OCC_TEST_QA_SCIM_DISPOSABLE: "1",
    OCC_TEST_QA_SCIM_INSTALLATION_ID: "ins_test",
    OCC_TEST_QA_SCIM_SOURCE: "test",
    OCC_TEST_QA_SCIM_PROVIDER_ID: "oidc:test",
    OCC_TEST_QA_SCIM_ORIGIN: "https://controller.example.test",
    OCC_TEST_QA_SCIM_ADMIN_EMAIL: "operator@example.test",
    OCC_TEST_QA_SCIM_ADMIN_PASSWORD_FILE: "private",
  };
  validateQaInputs(scim, target);
  for (const key of Object.keys(target)) {
    assert.throws(() => validateQaInputs(scim, { ...target, [key]: "" }), /is required/);
  }
  for (const unsafe of [
    { OCC_TEST_QA_SCIM_DISPOSABLE: "0" },
    { OCC_TEST_QA_SCIM_ORIGIN: "http://controller.example.test" },
    { OCC_TEST_QA_SCIM_ORIGIN: target.OCC_TEST_QA_SCIM_ORIGIN + "/scim/v2" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
  ]) {
    assert.throws(() => validateQaInputs(scim, { ...target, ...unsafe }), /disposable|exact HTTPS/);
  }

  const oidcSelection = {
    OCC_TEST_QA_SCENARIOS: "oidc-agent-chat",
    OCC_TEST_QA_PRESET: "OpenClaw",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
  };
  const oidc = selectQaMatrix(oidcSelection);
  assert.equal(oidc.oidcAgentChat, true);
  assert.ok(oidc.cells.every((cell) => cell.scenarios.length === 0));
  assert.ok(oidc.requiredEnv.includes("OCC_TEST_KEYCLOAK_ISSUER"));
  assert.ok(oidc.requiredEnv.includes("OPENAI_API_KEY"));
  assert.throws(() => validateQaInputs(oidc, {}), /OPENCLAW_ENTERPRISE_CI_STATE is required/);
  assert.throws(
    () => selectQaMatrix({ ...oidcSelection, OCC_TEST_QA_INSTALLATION: "compose" }),
    /requires Kubernetes/,
  );
  assert.throws(
    () => selectQaMatrix({ ...oidcSelection, OCC_TEST_QA_SCENARIOS: "oidc-agent-chat,model-ui" }),
    /exclusive QA selection/,
  );
  const searchConfig = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "codex-search-config",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
  });
  assert.deepEqual(searchConfig.requiredEnv, [
    "OCC_TEST_QA_OPENAI_KEY_FILE",
    "OCC_TEST_QA_CODEX_MODEL_BASE_URL",
  ]);
  assert.equal(searchConfig.browser, false);
  const injectedSearch = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "codex-search-config",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_MODEL_API_KEY: "synthetic-key",
  });
  assert.deepEqual(injectedSearch.requiredEnv, [
    "OCC_TEST_QA_MODEL_API_KEY",
    "OCC_TEST_QA_CODEX_MODEL_BASE_URL",
  ]);
  assert.throws(
    () =>
      selectQaMatrix({
        OCC_TEST_QA_SCENARIOS: "codex-search-config,model-ui",
      }),
    /exclusive QA selection/,
  );
  const namespaceLifecycle = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "namespace-lifecycle",
    OCC_TEST_QA_PRESET: "OpenClaw",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
  });
  assert.ok(namespaceLifecycle.requiredEnv.includes("OCC_TEST_QA_OPENAI_KEY_FILE"));
  assert.ok(namespaceLifecycle.requiredEnv.includes("OCC_TEST_QA_OPENAI_MODEL"));
  assert.throws(
    () =>
      validateQaInputs(namespaceLifecycle, {
        OCC_TEST_QA_SANDBOX_ENV: "/private/sandbox.env",
      }),
    /OPENAI_KEY_FILE is required/,
  );
  const resources = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "openshell-template-resources",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
    OCC_TEST_QA_PRESET: "Codex",
  });
  assert.ok(resources.templateResources);
  assert.ok(resources.cells.every((cell) => cell.scenarios.length === 0));
  assert.throws(() => validateQaInputs(resources, {}), /RESOURCES_INPUT_FILE/);
  // A prepared two-Driver proof must not create unrelated QA installations or
  // quietly fall back to default scenarios when its private fixture is absent.
  const actions = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "sandbox-github-actions",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
    OCC_TEST_QA_PRESET: "Codex",
  });
  assert.ok(actions.sandboxGithubActions);
  assert.ok(actions.cells.every((cell) => cell.scenarios.length === 0));
  assert.throws(() => validateQaInputs(actions, {}), /SANDBOX_ACTIONS_INPUT_FILE/);
  assert.throws(
    () => selectQaMatrix({ OCC_TEST_QA_SCENARIOS: "sandbox-github-actions,http-chat" }),
    /exclusive selection/,
  );
  const network = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "sandbox-network-policy",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
    OCC_TEST_QA_PRESET: "Codex",
  });
  assert.ok(network.cells.every((cell) => cell.scenarios.length === 0));
  assert.throws(() => validateQaInputs(network, {}), /SANDBOX_NETWORK_INPUT_FILE/);
  const prepared = { OCC_TEST_SANDBOX_NETWORK_INPUT_FILE: "/private/network.json" };
  assert.throws(
    () => validateQaInputs(network, { ...prepared, OCC_TEST_QA_SANDBOX_DRIVER: "none" }),
    /openshell or strands-box/,
  );
  for (const driver of ["openshell", "strands-box"]) {
    validateQaInputs(network, { ...prepared, OCC_TEST_QA_SANDBOX_DRIVER: driver });
  }
  const full = selectQaMatrix({});
  assert.equal(full.scope, "full");
  // An equally sized selection still omits default coverage if it substitutes a manual scenario.
  assert.equal(
    selectQaMatrix({
      OCC_TEST_QA_SCENARIOS:
        "model-ui,console-secrets,agent-audit,git-write,slack,namespace-lifecycle",
    }).scope,
    "partial:selected",
  );
  assert.ok(full.repository);
  const isolated = selectQaMatrix({
    OCC_TEST_QA_SCENARIOS: "git-write",
    QA_REPOSITORY_FIXTURE: "isolated",
    OCC_TEST_QA_GITHUB_OBSERVER_BINARY: "gh",
    OCC_TEST_QA_GITHUB_OBSERVER_TOKEN_FILE: "/private/token",
  });
  assert.ok(isolated.requiredEnv.includes("OCC_TEST_QA_GITHUB_OBSERVER_APP_INPUT_DIRECTORY"));
  assert.ok(!isolated.requiredEnv.includes("OCC_TEST_QA_GITHUB_OBSERVER_BINARY"));
  assert.ok(!isolated.requiredEnv.includes("OCC_TEST_QA_GITHUB_OBSERVER_TOKEN_FILE"));
  assert.throws(
    () =>
      validateQaInputs(isolated, {
        OCC_TEST_QA_OPENAI_KEY_FILE: "/private/openai",
        OCC_TEST_QA_CODEX_TOKEN_FILE: "/private/codex",
        OCC_TEST_QA_REPOSITORY_AUTHORIZED: "1",
        OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY: "/private/repository",
      }),
    /GITHUB_OBSERVER_APP_INPUT_DIRECTORY is required/,
  );
  assert.throws(
    () =>
      validateQaInputs(full, Object.fromEntries(full.requiredEnv.map((name) => [name, "fixture"]))),
    /explicit authorization/,
  );
});

test("agent/chat reports a missing model key before starting either Preset", async (t) => {
  const directory = await temporaryDirectory(t, "qa-chat-input-");
  for (const preset of ["Codex", "OpenClaw"]) {
    const result = spawnSync(
      process.execPath,
      ["--test", "tests/integration/qa-matrix-real.test.mjs"],
      {
        cwd: new URL("../../", import.meta.url),
        encoding: "utf8",
        timeout: 15_000,
        // Start the actual matrix without inheriting credentials or cluster settings.
        env: {
          OCC_TEST_QA_MATRIX: "1",
          OCC_TEST_QA_ARTIFACTS: directory,
          OCC_TEST_QA_INSTALLATION: "kubernetes",
          OCC_TEST_QA_PRESET: preset,
          OCC_TEST_QA_SCENARIOS: "http-chat",
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /OCC_TEST_QA_OPENAI_KEY_FILE is required/);
    assert.deepEqual(await readdir(directory), []);
  }
});

test("hosted QA materializes only selected credentials and rejects missing selected inputs", async (t) => {
  await runQaCredentialMaterializationCase(t, rm);
});

registerQaImageBuildEvidenceCases();

registerQaCommandFailureCases();

test("QA waits report the last observation when they time out", async () => {
  await runQaWaitDiagnosticCase();
});

registerQaAgentLifecycleDiagnosticsCases();

registerQaHttpChatCleanupCases();
registerQaHttpChatRoutingCases();
registerQaHttpChatStreamCases();

test("QA log redaction hides each line of a registered multi-line secret", async () => {
  await runQaMultilineRedactionCase();
});

test("QA log redaction hides JSON-escaped, base64 and percent-encoded copies of a registered secret", async () => {
  await runQaEncodedRedactionCase();
});

registerQaNativeToolEvidenceCase();

registerQaCodexPolicyThreadCase();

test("approval review evidence tells a reviewer error from a deny judgement", async () => {
  await runQaApprovalReviewEvidenceCase();
});

test("a failed reviewed read names the review outcome before the evidence", async () => {
  const { createNativePluginAssertions } = await import("../helpers/native-plugin-assertions.ts");
  for (const { reviews, errored, reason } of [
    { reviews: [failedClosed], errored: true, reason: `reviewer-error: ${failedClosed.rationale}` },
    {
      reviews: [judgedDeny],
      errored: false,
      reason: "judged-deny (risk: high, authorization: low)",
    },
  ]) {
    await runQaFailedReviewedReadCase(createNativePluginAssertions, reviews, errored, reason);
  }
});

test("QA model failure evidence preserves the failure and its admitted revision", async () => {
  await runQaModelFailureEvidenceCase(randomUUID, registerQaSecret);
});

test("SCIM staging uses only its generated Group and approved rename", async (t) => {
  const path = join(await temporaryDirectory(t, "scim-staging-"), "groups.json");
  const cli = fileURLToPath(new URL("../helpers/qa-scim-group-values.ts", import.meta.url));
  const generate = () => spawnSync(process.execPath, [cli, path]);
  const first = generate();
  assert.equal(first.status, 0);
  assert.equal(first.stdout.length, 0);
  const readValues = () =>
    protectedText(path, "QA Group values", { exactMode: 0o600, trim: false });
  const values = await readValues();
  const { displayName, externalId } = qaGroupFromValues(values);
  assert.equal(generate().status, 1);
  assert.ok((await readValues()) === values, "second run overwrote the values");

  // Refuse real Group names, mismatched source IDs and IDs exposed in a name.
  const run = displayName.slice("scim-qa-".length);
  for (const invalid of [
    values.replaceAll(displayName, "Editors"),
    values.replace(externalId, run),
    values.replaceAll(run, externalId),
  ]) {
    assert.throws(() => qaGroupFromValues(invalid), /Expected generated SCIM staging Group values/);
  }
});
