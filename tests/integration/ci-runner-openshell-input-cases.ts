import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { open, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stripUnusedOpenShellModelInputs } from "../../scripts/ci/openshell-model-inputs.ts";
import { isRecord } from "../../scripts/ci/records.ts";
import type openShellLane from "../../scripts/ci/test-suites/openshell.json";
import { loadTestSuites } from "../../scripts/ci/test-suites.ts";
import {
  createRunnerFixture as fixture,
  laneArgs,
  runRunnerSync,
  writeRunnerManifest,
} from "../helpers/ci-runner-fixture.ts";
import { recordUpgradeFailure } from "../helpers/populated-openshell-controller-upgrade.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const browserFile = "tests/integration/dev-up-openshell-k3d-real.test.mjs";
const invalidModelError = /OCC_TEST_OPENAI_MODEL must contain a nonempty model ID/u;

type OpenShellLane = typeof openShellLane;

type FocusedSelection = {
  lane?: string;
  file?: string;
  env?: NodeJS.ProcessEnv;
} & (
  | { outcome: "accepted" | "unsupported-harness"; missing?: never }
  | {
      outcome: "missing-input";
      missing:
        | "OPENAI_API_KEY"
        | "CODEX_ACCESS_TOKEN"
        | "OCC_TEST_OPENAI_MODEL"
        | "OCC_TEST_KUBERNETES_CONTEXT";
    }
);

function jsonObject(value: unknown) {
  assert.ok(isRecord(value), "expected a JSON object");
  return value;
}

function jsonObjects(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value) && value.every(isRecord), "expected an array of JSON objects");
  return value;
}

async function readSummary(path: string) {
  const summary = jsonObject(JSON.parse(await readFile(path, "utf8")));
  return { ...summary, files: jsonObjects(summary.files), issues: jsonObjects(summary.issues) };
}

function readSelectedOpenShellLane(name: string, view = "default") {
  const suite = jsonObject(
    loadTestSuites(join(repositoryRoot, "scripts/ci/test-suites.json"), view),
  );
  const lane = jsonObject(jsonObject(suite.lanes)[name]);
  const { requiredEnv } = lane;
  assert.ok(isStrings(requiredEnv));
  return {
    ...lane,
    requiredEnv,
    files: jsonObjects(lane.files).map((entry) => {
      const { path, expectedTests, requiredEnv } = entry;
      assert.ok(typeof path === "string");
      assert.ok(isStrings(expectedTests));
      assert.ok(requiredEnv === undefined || isStrings(requiredEnv));
      return { ...entry, path, expectedTests, requiredEnv };
    }),
  };
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

async function readOpenShellLane(): Promise<OpenShellLane> {
  return JSON.parse(
    await readFile(join(repositoryRoot, "scripts/ci/test-suites/openshell.json"), "utf8"),
  );
}

async function copyBrowserFixture(root: string) {
  await writeFile(join(root, browserFile), await readFile(join(repositoryRoot, browserFile)));
  for (const path of ["scripts/ci/failure-redaction.ts", "scripts/ci/agent-sandbox.ts"]) {
    await symlink(join(repositoryRoot, path), join(root, path));
  }
  for (const path of ["apps", "node_modules", "tests/helpers"]) {
    await symlink(join(repositoryRoot, path), join(root, path), "dir");
  }
  await symlink(join(repositoryRoot, "package.json"), join(root, "package.json"));
}

export function registerOpenShellAdmissionCases() {
  const apiKeyWorkflows = ["upstream", "withdrawal", "gateway-tool-policy"];

  for (const workflow of apiKeyWorkflows) {
    test(`OpenShell ${workflow} discovery is opt-in and enabled cases require an API key`, () => {
      // The isolated probes import the same workflow. Share compiled modules, never process state.
      using cache = mkdtempDisposableSync(join(tmpdir(), "oce-admission-"));
      const baseEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_COMPILE_CACHE: cache.path,
      };
      const path = `tests/integration/openshell-${workflow}-real.test.ts`;
      const file = join(repositoryRoot, path);
      const registration = readSelectedOpenShellLane("openshell").files.find(
        (entry) => entry.path === path,
      );
      assert.ok(registration?.expectedTests.length);
      const discovery = spawnSync(process.execPath, ["--test", file], {
        env: baseEnv,
        encoding: "utf8",
      });
      assert.equal(discovery.status, 0, discovery.stdout + discovery.stderr);
      assert.match(
        discovery.stdout,
        new RegExp(`skipped ${registration.expectedTests.length}\\b`, "u"),
      );
      for (const name of registration.expectedTests) {
        assert.ok(discovery.stdout.includes(name), name);
      }
      for (const enabled of ["", "1"]) {
        // Partial configuration also imports the real shared parser. It must not
        // echo a malformed private endpoint before prerequisite diagnostics run.
        const result = spawnSync(process.execPath, ["--test", file], {
          encoding: "utf8",
          env: {
            ...baseEnv,
            OCC_TEST_OPENSHELL_K3D_REAL: enabled,
            OCC_TEST_OPENSHELL_MODEL_BASE_URL: "malformed-private-endpoint",
          },
        });
        assert.equal(result.status, 1);
        assert.match(
          result.stdout + result.stderr,
          /The OpenShell model endpoint must be a valid absolute URL/u,
        );
        assert.doesNotMatch(result.stdout + result.stderr, /malformed-private-endpoint/u);
      }
      // A native provider file belongs to the guided installer. Reject it before
      // defaulting a foreign provider's key to the public API endpoint.
      for (const endpoint of ["", "https://custom-model.example.test/v1"]) {
        const result = spawnSync(process.execPath, ["--test", file], {
          encoding: "utf8",
          env: {
            ...baseEnv,
            OCC_TEST_OPENSHELL_K3D_REAL: "1",
            OPENAI_API_KEY: "synthetic-custom-provider-key",
            OCC_TEST_OPENSHELL_MODEL_BASE_URL: endpoint,
            OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE: "synthetic-provider-file",
          },
        });
        assert.equal(result.status, 1);
        assert.match(
          result.stdout + result.stderr,
          /The API-key workflow does not accept native provider overrides/u,
        );
        assert.doesNotMatch(result.stdout + result.stderr, /synthetic-provider-file/u);
      }
      for (const endpoint of ["", "   "]) {
        for (const credential of ["OPENAI_API_KEY", "CODEX_ACCESS_TOKEN"]) {
          // Real wrapper import stops at existing prerequisites before any Helm,
          // Kubernetes or model operation. A blank override must not select a PAT.
          const result = spawnSync(process.execPath, ["--test", file], {
            encoding: "utf8",
            env: {
              ...baseEnv,
              OCC_TEST_OPENSHELL_K3D_REAL: "1",
              OCC_TEST_OPENSHELL_HARNESS: "codex",
              // Omission uses the direct fixture's default model.
              OCC_TEST_OPENAI_MODEL: endpoint ? "openai/fixture-model" : undefined,
              OCC_TEST_OPENSHELL_MODEL_BASE_URL: endpoint,
              [credential]: "synthetic-model-credential",
            },
          });
          assert.equal(result.status, 1);
          assert.match(
            result.stdout + result.stderr,
            credential === "OPENAI_API_KEY"
              ? /OCC_TEST_OPENSHELL_HELM must point/u
              : /The selected Harness requires OPENAI_API_KEY/u,
          );
        }
      }
    });
  }

  test("OpenShell model normalization rejects blank IDs and preserves healthy names", async () => {
    const { assertOpenShellModelId, normalizeOpenShellModelId } =
      await import("../../scripts/ci/openshell-model-inputs.ts");
    for (const value of ["", "  ", "codex/", "openai/", "codex/  ", "openai/  "]) {
      assert.throws(
        () => assertOpenShellModelId(normalizeOpenShellModelId(value)),
        invalidModelError,
      );
    }
    for (const [input, expected] of [
      ["fixture-model", "fixture-model"],
      ["codex/fixture-model", "fixture-model"],
      ["openai/fixture-model", "fixture-model"],
      ["other/fixture-model", "other/fixture-model"],
      ["openai/codex/fixture-model", "codex/fixture-model"],
    ] as const) {
      const model = normalizeOpenShellModelId(input);
      assert.doesNotThrow(() => assertOpenShellModelId(model));
      assert.equal(model, expected);
    }
  });

  test("OpenShell preparation refuses a blank provider model before lane and file setup", async (t) => {
    const root = await fixture(t);
    const state = join(root, "state/openshell.json");
    const githubEnv = join(root, "state/openshell.env");
    for (const [selection, model] of [
      ["--selected-file", "codex/"],
      ["--file", "openai/  "],
    ] as const) {
      const result = spawnSync(
        process.execPath,
        [
          join(repositoryRoot, "scripts/ci/prepare.ts"),
          "--lane",
          "openshell",
          "--state",
          state,
          "--github-env",
          githubEnv,
          selection,
          "tests/integration/openshell-withdrawal-real.test.ts",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: root,
            HOME: root,
            TMPDIR: root,
            OPENAI_API_KEY: "synthetic-model-key",
            OCC_TEST_OPENAI_MODEL: model,
            // A regressed check still stops at image admission before any setup.
            OCC_TEST_KUBERNETES_GATEWAY_IMAGE: "fixture-image",
          },
        },
      );
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, invalidModelError);
      await assert.rejects(stat(state), { code: "ENOENT" });
      await assert.rejects(stat(githubEnv), { code: "ENOENT" });
    }
  });

  test("populated OpenShell upgrade failures identify the phase and preserve Helm evidence", async () => {
    const file = join(repositoryRoot, "tests/integration/openshell-populated-upgrade.test.ts");
    const lane = readSelectedOpenShellLane("openshell-populated-upgrade");
    // Reject setup before any cluster or model operation.
    async function failSetup(evidence: string) {
      const result = spawnSync(process.execPath, ["--test", file], {
        encoding: "utf8",
        env: {
          ...Object.fromEntries(lane.requiredEnv.map((name) => [name, "unused"])),
          PATH: evidence,
          TMPDIR: evidence,
          OCC_TEST_OPENSHELL_POPULATED_UPGRADE: "1",
          OCC_TEST_UPGRADE_EVIDENCE: evidence,
          OCC_TEST_QA_CONTAINER_ENGINE: "invalid",
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: "1",
        },
      });
      assert.equal(result.status, 1);
      assert.match(result.stdout + result.stderr, /invalid QA container engine/u);
      await using receipt = await open(join(evidence, "upgrade-failure.json"), "r");
      assert.equal((await receipt.stat()).mode & 0o777, 0o600);
      return JSON.parse(await receipt.readFile("utf8"));
    }

    using setup = mkdtempDisposableSync(join(tmpdir(), "oce-upgrade-setup-"));
    assert.deepEqual(await failSetup(setup.path), { phase: "install", observed: [] });

    // Only known milestone names can leave the private directory. The fallback must keep this detail.
    using native = mkdtempDisposableSync(join(tmpdir(), "oce-upgrade-private-"));
    await writeFile(join(native.path, "helm-started"), "private contents");
    await writeFile(join(native.path, "unlisted"), "private contents");
    using evidence = mkdtempDisposableSync(join(tmpdir(), "oce-upgrade-helm-"));
    await recordUpgradeFailure(evidence.path, "apply", native.path);
    assert.deepEqual(await failSetup(evidence.path), {
      phase: "apply",
      observed: ["helm-started"],
    });
  });

  test("direct OpenShell withdrawal refuses a blank provider model before fixture setup", async (t) => {
    const root = await fixture(t);
    const file = join(repositoryRoot, "tests/integration/openshell-withdrawal-real.test.ts");
    const result = spawnSync(process.execPath, ["--test", file], {
      encoding: "utf8",
      env: {
        PATH: root,
        HOME: root,
        TMPDIR: root,
        OPENAI_API_KEY: "synthetic-model-key",
        OCC_TEST_OPENSHELL_K3D_REAL: "1",
        OCC_TEST_OPENAI_MODEL: "openai/",
      },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, invalidModelError);
  });

  for (const selection of [
    { name: "declared", error: /must be an immutable image@sha256 reference/u },
    {
      name: "inherited Codex",
      harness: "codex",
      error: /must be an immutable image@sha256 reference/u,
    },
    {
      name: "custom destination",
      endpoint: "https://custom-model.example.test/v1",
      error: /Custom OpenShell model endpoints require a focused upstream workflow file/u,
    },
  ]) {
    for (const focused of [false, true]) {
      test(`the Namespace runner selects file model inputs before setup (${selection.name}, focused: ${focused})`, async (t) => {
        const root = await fixture(t);
        const lane = readSelectedOpenShellLane("openshell");
        const file = lane.files.find(({ path }) =>
          path.endsWith("/namespace-driver-openshell-k3d-real.test.ts"),
        );
        assert.ok(file?.requiredEnv);
        const statePath = join(root, "state/namespace.json");
        const resultsPath = join(root, "results/namespace.json");
        await writeRunnerManifest(root, { lanes: { openshell: { ...lane, files: [file] } } });
        await writeFile(
          join(root, "scripts/ci/prepare.ts"),
          `export { prepareFile } from ${JSON.stringify(pathToFileURL(join(repositoryRoot, "scripts/ci/prepare.ts")).href)};`,
        );
        // Preserve real metadata and preparation. Only the unstarted model child is
        // inert; a regression still stops at the immutable-image gate before setup.
        await writeFile(join(root, file.path), 'throw new Error("unexpected-model-child");');
        const env = Object.fromEntries(
          [...lane.requiredEnv, ...file.requiredEnv].map((name) => [
            name,
            "synthetic-prerequisite",
          ]),
        );
        const result = runRunnerSync(
          [
            ...laneArgs(root, "openshell", statePath, resultsPath),
            ...(focused ? ["--file", file.path] : []),
          ],
          {
            ...env,
            OPENAI_API_KEY: "synthetic-custom-provider-key",
            CODEX_ACCESS_TOKEN: "",
            OCC_TEST_OPENSHELL_MODEL_BASE_URL: selection.endpoint ?? "",
            OCC_TEST_OPENSHELL_HARNESS: selection.harness ?? "",
            OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE: "",
            OCC_CI_SUITE_VIEW: "default",
          },
        );
        assert.equal(result.status, 1);
        const summary = await readSummary(resultsPath);
        assert.ok(summary.issues.some(({ code }) => code === "prepare-failed"));
        const fileResult = summary.files[0];
        assert.equal(fileResult?.nodeExitCode, null);
        assert.deepEqual(fileResult?.tests, []);
        const diagnostics = await readFile(`${statePath}.diagnostics.json`, "utf8");
        assert.match(diagnostics, selection.error);
        assert.doesNotMatch(
          diagnostics + result.stdout + result.stderr,
          /unexpected-model-child|synthetic-custom-provider-key/u,
        );
        await assert.rejects(stat(statePath), { code: "ENOENT" });
      });
    }
  }

  test("native First Agent refuses custom providers before Local Setup", async (t) => {
    const root = await fixture(t);
    const file = join(
      repositoryRoot,
      "tests/integration/local-first-agent-openshell-real.test.mjs",
    );
    const providerFile = {
      OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE: join(root, "provider.json"),
    };
    const endpointRefusal = /The first-Agent installer requires the public OpenAI endpoint/u;
    const presetRefusal =
      /The native First Agent proof requires the approved TokenService OpenAI preset/u;
    const cases = [
      {
        variables: {},
        expected: /OCC_DEVELOPMENT_STATE_DIRECTORY must select valid Kubernetes Local Setup state/u,
      },
      {
        variables: { OCC_TEST_OPENSHELL_MODEL_BASE_URL: "https://custom-model.example.test/v1" },
        expected: endpointRefusal,
      },
      {
        variables: { OCC_TEST_OPENSHELL_MODEL_BASE_URL: "malformed-private-endpoint" },
        expected: endpointRefusal,
      },
      { variables: providerFile, expected: presetRefusal },
      {
        variables: { ...providerFile, CODEX_ACCESS_TOKEN: "synthetic-codex-credential" },
        expected: presetRefusal,
      },
    ];
    for (const { variables, expected } of cases) {
      const result = spawnSync(
        process.execPath,
        [
          "--test",
          "--test-name-pattern=^a local Kubernetes installer can deploy and reuse an Agent",
          file,
        ],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            OCC_TEST_LOCAL_FIRST_AGENT_REAL: "1",
            OPENAI_API_KEY: "synthetic-model-credential",
            // Stop after credential admission, before provisioning a stack.
            OCC_DEVELOPMENT_STATE_DIRECTORY: join(root, "absent-state"),
            ...variables,
          },
        },
      );
      assert.equal(result.status, 1);
      assert.match(result.stdout + result.stderr, expected);
      assert.doesNotMatch(result.stdout + result.stderr, /malformed-private-endpoint/u);
    }
  });

  test("the public browser installer rejects custom providers before setup", async (t) => {
    const root = await fixture(t);
    for (const [marker, value] of [
      ["OCC_TEST_OPENSHELL_MODEL_BASE_URL", "https://custom-model.example.test/v1"],
      ["OCC_TEST_OPENSHELL_MODEL_BASE_URL", "malformed-private-endpoint"],
      ["OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE", join(root, "provider.json")],
    ] as const) {
      const result = spawnSync(process.execPath, ["--test", join(repositoryRoot, browserFile)], {
        encoding: "utf8",
        env: {
          // Even a regressed check cannot find container tools in this fixture.
          PATH: root,
          HOME: root,
          TMPDIR: root,
          OCC_TEST_DEV_UP_OPENSHELL_REAL: "1",
          OPENAI_API_KEY: "synthetic-custom-provider-key",
          [marker]: value,
        },
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stdout + result.stderr,
        marker.endsWith("BASE_URL")
          ? /The browser Agent requires the public OpenAI endpoint/u
          : /The browser Agent does not accept native provider overrides/u,
      );
      assert.doesNotMatch(result.stdout + result.stderr, /malformed-private-endpoint/u);
    }
  });

  for (const workflow of apiKeyWorkflows) {
    test(`the ${workflow} runner preserves the selected provider URL with its API key`, async (t) => {
      const root = await fixture(t);
      const lane = readSelectedOpenShellLane("openshell");
      const file = lane.files.find(({ path }) =>
        path.endsWith(`/openshell-${workflow}-real.test.ts`),
      );
      assert.ok(file?.requiredEnv);
      const resultsPath = join(root, "results/provider.json");
      const endpoint = "https://model-provider.example.test/v1";
      // Keep canonical input metadata; only replace the model test body. The actual
      // runner must deliver the selected endpoint and key together to its child.
      await writeRunnerManifest(root, { lanes: { openshell: lane } });
      await writeFile(
        join(root, file.path),
        `import assert from "node:assert/strict"; import test from "node:test";
    for (const name of ${JSON.stringify(file.expectedTests)}) {
      test(name, () => {
        assert.equal(process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL, ${JSON.stringify(endpoint)});
        assert.equal(process.env.OPENAI_API_KEY, "synthetic-provider-key");
      });
    }`,
      );
      const env = Object.fromEntries(
        [...lane.requiredEnv, ...file.requiredEnv].map((name) => [name, "synthetic-prerequisite"]),
      );
      const result = runRunnerSync(
        [...laneArgs(root, "openshell", "state/provider.json", resultsPath), "--file", file.path],
        {
          ...env,
          OPENAI_API_KEY: "synthetic-provider-key",
          CODEX_ACCESS_TOKEN: "",
          OCC_TEST_OPENSHELL_MODEL_BASE_URL: endpoint,
          OCC_CI_SUITE_VIEW: "default",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const receipt = await readSummary(resultsPath);
      assert.partialDeepStrictEqual(receipt, {
        status: "passed",
        counts: { passed: file.expectedTests.length, failed: 0, skipped: 0 },
      });
    });
  }

  for (const view of ["default", "full-integration"]) {
    for (const selection of ["compose prepared", "compose default", "kubernetes"]) {
      test(`the ${view} guided installer runner scopes prepared controller inputs (${selection})`, async (t) => {
        const root = await fixture(t);
        const laneName = view === "default" ? "openshell" : "openshell-installers";
        const lane = readSelectedOpenShellLane(laneName, view);
        const path =
          selection === "kubernetes"
            ? "tests/integration/local-first-agent-openshell-k3d-real.test.mjs"
            : "tests/integration/local-first-agent-openshell-real.test.mjs";
        const file = lane.files.find((entry) => entry.path === path);
        assert.ok(file);
        const controller = "registry.example.test/controller@sha256:" + "1".repeat(64);
        const runtime = "registry.example.test/runtime@sha256:" + "2".repeat(64);
        const expectedController = selection === "compose prepared" ? controller : undefined;
        const resultsPath = join(root, "results/prepared-input.json");
        // Preserve canonical lane/file metadata and the real runner. The child
        // only observes its environment, so no image pull or installation occurs.
        await writeRunnerManifest(root, { lanes: { [laneName]: lane } });
        await writeFile(
          join(root, path),
          [
            'import assert from "node:assert/strict"; import test from "node:test";',
            ...file.expectedTests.map(
              (name) => `test(${JSON.stringify(name)}, () => {
          assert.equal(process.env.OCC_TEST_LOCAL_FIRST_AGENT_CONTROLLER_IMAGE, ${JSON.stringify(expectedController)});
          assert.equal(process.env.OCC_KUBERNETES_RUNTIME_IMAGE, ${JSON.stringify(runtime)});
          assert.equal(process.env.OCC_TEST_UNLISTED_IMAGE, undefined);
        });`,
            ),
          ].join("\n"),
        );
        const env = Object.fromEntries(
          [...lane.requiredEnv, ...(file.requiredEnv ?? [])].map((name) => [
            name,
            "synthetic-prerequisite",
          ]),
        );
        const result = runRunnerSync(
          [...laneArgs(root, laneName, "state/prepared-input.json", resultsPath), "--file", path],
          {
            ...env,
            OCC_CI_SUITE_VIEW: "default",
            OCC_CI_IMAGE_CACHE: "",
            OCC_TEST_LOCAL_FIRST_AGENT_CONTROLLER_IMAGE:
              selection === "compose default" ? undefined : controller,
            OCC_KUBERNETES_RUNTIME_IMAGE: runtime,
            OCC_TEST_UNLISTED_IMAGE: "unlisted-image-selection",
          },
        );
        assert.equal(result.status, 0, result.stderr);
        const receipt = await readSummary(resultsPath);
        assert.partialDeepStrictEqual(receipt, {
          status: "passed",
          counts: { passed: file.expectedTests.length, failed: 0, skipped: 0 },
        });
      });
    }
  }
}

export function registerOpenShellSelectionCases() {
  test("OpenShell browser runner retains the destination for refusal before Local Setup", async (t) => {
    const lane = await readOpenShellLane();
    const file = lane.files.find(({ path }) => path === browserFile);
    assert.ok(file);
    const installer = file.expectedTests[0];
    assert.ok(installer);
    // The import case must be independently selectable. A nested test never
    // reaches the missing-CLI guard when selected without its parent.
    const gateway = "Gateway import checks full and config-only backups without creating resources";
    // Empty exports are present in a real child environment, unlike deleted keys.
    const modelEnv = {
      OPENAI_API_KEY: "",
      OPENAI_API_KEY_FILE: "",
      CODEX_ACCESS_TOKEN: "",
      CODEX_ACCESS_TOKEN_FILE: "",
      OCC_TEST_OPENAI_MODEL: "",
    };
    for (const selection of [gateway, installer, undefined]) {
      const env = { ...modelEnv, OCC_TEST_DEV_UP_OPENSHELL_REAL: "1" };
      stripUnusedOpenShellModelInputs(env, "openshell", browserFile, selection);
      assert.deepEqual(
        env,
        selection === gateway
          ? { OCC_TEST_DEV_UP_OPENSHELL_REAL: "1" }
          : { ...modelEnv, OCC_TEST_DEV_UP_OPENSHELL_REAL: "1" },
      );
    }
    for (const [name, endpoint, testName] of [
      ["custom", "https://provider.example.invalid/v1", installer],
      ["public", "https://api.openai.com/v1", installer],
      ["unset", undefined, installer],
      ["gateway", undefined, gateway],
      ["backup-only", undefined, gateway],
    ] as const) {
      await t.test(name, async (t) => {
        const root = await fixture(t);
        // Use the real test and its imports. An absent CLI stops accepted selections
        // before setup; no fixture replaces the destination guard or runner filtering.
        await copyBrowserFixture(root);
        await writeRunnerManifest(root, {
          lanes: {
            [name === "backup-only" ? "openshell" : "browser"]: {
              env: lane.env,
              requiredEnv: lane.requiredEnv,
              optionalEnv: lane.optionalEnv,
              files: [file],
            },
          },
        });
        const result = runRunnerSync(
          [
            ...laneArgs(
              root,
              name === "backup-only" ? "openshell" : "browser",
              "state/browser.jsonl",
              "results/browser.json",
            ),
            "--file",
            file.path,
            "--test-name",
            testName,
          ],
          {
            ...(name === "backup-only"
              ? modelEnv
              : {
                  CODEX_ACCESS_TOKEN: "synthetic-browser-pat",
                  OPENAI_API_KEY: "synthetic-browser-api-key",
                  OCC_TEST_OPENAI_MODEL: "synthetic-browser-model",
                }),
            OCC_TEST_OPENSHELL_MODEL_BASE_URL: endpoint,
            OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE: "",
          },
        );
        assert.notEqual(result.status, 0, "The fixture must stop before cluster setup");
        const summary = await readSummary(join(root, "results/browser.json"));
        const fileResult = summary.files[0];
        const failure = jsonObjects(fileResult?.tests).find(({ status }) => status === "failed");
        assert.ok(failure, JSON.stringify(summary));
        assert.equal(failure.name, testName);
        const message = jsonObject(failure.error).message;
        assert.ok(typeof message === "string");
        if (name === "custom") {
          assert.match(message, /The browser Agent requires the public OpenAI endpoint/);
          assert.doesNotMatch(message, /ENOENT/);
        } else {
          assert.match(message, /ENOENT.*bin\/occ/);
          assert.doesNotMatch(message, /requires the public OpenAI endpoint/);
        }
      });
    }
  });

  test("OpenShell selected files retain API-key selection and require the selected credential", async (t) => {
    const root = await fixture(t);
    const lane = await readOpenShellLane();
    const scratch = "tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts";
    const gatewayPolicy = "tests/integration/openshell-gateway-tool-policy-real.test.ts";
    const sibling = "tests/integration/local-first-agent-openshell-real.test.mjs";
    const scratchFile = lane.files.find(({ path }) => path === scratch);
    assert.ok(scratchFile?.requiredEnv);
    const inputs = {
      ...Object.fromEntries(scratchFile.requiredEnv.map((name) => [name, "fixture-input"])),
      OPENAI_API_KEY: "synthetic-model-key",
      CODEX_ACCESS_TOKEN: "",
      OCC_TEST_OPENAI_MODEL: "fixture-model",
      OCC_TEST_OPENSHELL_HARNESS: "codex",
      OCC_TEST_OPENSHELL_MODEL_BASE_URL: "https://api.openai.com/v1",
    };
    // Use the shipped manifest and real runner, replacing only the expensive model/cluster
    // test body with an input consumer. This proves transport and admission, not inference.
    await writeFile(
      join(root, scratch),
      `import assert from "node:assert/strict";
import test from "node:test";
test("receives selected model inputs", () => {
  assert.equal(process.env.OCC_TEST_OPENAI_MODEL, "fixture-model");
  assert.equal(process.env.OCC_TEST_OPENSHELL_HARNESS, "codex");
  if (process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL) {
    assert.equal(process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL, "https://api.openai.com/v1");
    assert.equal(process.env.OPENAI_API_KEY, "synthetic-model-key");
  } else {
    assert.equal(process.env.CODEX_ACCESS_TOKEN, "synthetic-model-token");
  }
});
`,
    );
    await writeFile(
      join(root, gatewayPolicy),
      `import assert from "node:assert/strict";
import test from "node:test";
test("receives selected model inputs", () => {
  assert.equal(process.env.OCC_TEST_OPENSHELL_HARNESS, "openclaw");
  assert.equal(process.env.OPENAI_API_KEY, "synthetic-model-key");
});
`,
    );
    await writeFile(join(root, sibling), 'throw new Error("unselected sibling ran");\n');
    const selections: FocusedSelection[] = [
      { lane: "openshell", outcome: "accepted" },
      { lane: "openshell-policy", outcome: "accepted" },
      {
        file: gatewayPolicy,
        outcome: "accepted",
        env: { OCC_TEST_OPENSHELL_HARNESS: "openclaw", OCC_TEST_OPENSHELL_MODEL_BASE_URL: "" },
      },
      { env: { OCC_TEST_OPENSHELL_HARNESS: "openclaw" }, outcome: "unsupported-harness" },
      {
        env: { OCC_TEST_OPENSHELL_MODEL_BASE_URL: "", CODEX_ACCESS_TOKEN: "synthetic-model-token" },
        outcome: "accepted",
      },
      { env: { OPENAI_API_KEY: "" }, outcome: "missing-input", missing: "OPENAI_API_KEY" },
      {
        env: { OCC_TEST_OPENSHELL_MODEL_BASE_URL: "" },
        outcome: "missing-input",
        missing: "CODEX_ACCESS_TOKEN",
      },
      {
        env: { OCC_TEST_OPENAI_MODEL: "" },
        outcome: "missing-input",
        missing: "OCC_TEST_OPENAI_MODEL",
      },
      {
        env: { OCC_TEST_KUBERNETES_CONTEXT: "" },
        outcome: "missing-input",
        missing: "OCC_TEST_KUBERNETES_CONTEXT",
      },
      {
        file: sibling,
        env: { OPENAI_API_KEY: "" },
        outcome: "missing-input",
        missing: "OPENAI_API_KEY",
      },
      { lane: "other", outcome: "missing-input", missing: "CODEX_ACCESS_TOKEN" },
    ];
    for (const [index, value] of selections.entries()) {
      const name = value.lane ?? "openshell";
      await writeRunnerManifest(root, {
        lanes: {
          [name]: {
            ...lane,
            files: lane.files
              .filter(({ path }) => [scratch, sibling, gatewayPolicy].includes(path))
              .map((file) => ({
                ...file,
                expectedTests: ["receives selected model inputs"],
              })),
          },
        },
      });
      const resultsPath = join(root, `results/selection-${index}.json`);
      const result = runRunnerSync(
        [
          ...laneArgs(root, name, `state/selection-${index}.json`, resultsPath),
          "--file",
          value.file ?? scratch,
        ],
        { ...inputs, ...value.env },
      );
      const summary = await readSummary(resultsPath);
      if (value.outcome === "unsupported-harness") {
        assert.equal(result.status, 1, JSON.stringify(summary));
        assert.deepEqual(
          summary.issues.map(({ code, file }) => ({ code, file })),
          [{ code: "invalid-file-selection", file: value.file ?? scratch }],
        );
        const message = summary.issues[0]?.message;
        assert.ok(typeof message === "string");
        assert.equal(
          message,
          `${value.file ?? scratch} requires OCC_TEST_OPENSHELL_HARNESS=codex. Unset the selector or select codex.`,
        );
        assert.deepEqual(summary.files, []);
        continue;
      }
      const missingInput = value.outcome === "missing-input";
      assert.equal(result.status, missingInput ? 1 : 0, result.stderr);
      assert.deepEqual(
        summary.issues.map(({ code, env }) => ({ code, env })),
        missingInput ? [{ code: "missing-env", env: value.missing }] : [],
      );
      assert.partialDeepStrictEqual(summary, { counts: { passed: missingInput ? 0 : 1 } });
    }
  });

  test("full OpenShell lanes ignore inherited focused model selectors and retain explicit harness settings", async (t) => {
    const root = await fixture(t);
    const lane = await readOpenShellLane();
    const path = "tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts";
    const file = lane.files.find((entry) => entry.path === path);
    assert.ok(file?.requiredEnv);
    const resultsPath = join(root, "results/full.json");
    // These are the same exports left by a focused API-key run. A later full run
    // must retain its PAT policy coverage, even if the manifest contains one file.
    const env = {
      ...Object.fromEntries(
        [...lane.requiredEnv, ...file.requiredEnv].map((name) => [name, "fixture-input"]),
      ),
      OCC_TEST_OPENSHELL_HARNESS: "openclaw",
      OCC_TEST_OPENSHELL_MODEL_BASE_URL: "https://api.openai.com/v1",
    };
    for (const explicit of [false, true]) {
      await writeFile(
        join(root, path),
        `import assert from "node:assert/strict";
import test from "node:test";
test("full lane model inputs", () => {
  assert.equal(process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL, undefined);
  assert.equal(process.env.OCC_TEST_OPENSHELL_HARNESS, ${explicit ? '"codex"' : "undefined"});
  assert.equal(process.env.CODEX_ACCESS_TOKEN, "fixture-input");
});
`,
      );
      await writeRunnerManifest(root, {
        lanes: {
          openshell: {
            ...lane,
            env: { ...lane.env, ...(explicit ? { OCC_TEST_OPENSHELL_HARNESS: "codex" } : {}) },
            files: [{ ...file, expectedTests: ["full lane model inputs"] }],
          },
        },
      });
      const result = runRunnerSync(
        laneArgs(root, "openshell", "state/full.json", resultsPath),
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      const summary = await readSummary(resultsPath);
      assert.partialDeepStrictEqual(summary, { scope: "full", counts: { passed: 1 } });
      assert.deepEqual(summary.issues, []);
    }
  });
}
