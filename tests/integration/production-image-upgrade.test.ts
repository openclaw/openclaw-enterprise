import assert from "node:assert/strict";
import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { offlineGatewayImages } from "../fixtures/gateway-platform-manifest.ts";
import { immutableImageAccepted, imageReferenceCases } from "../fixtures/image-reference-cases.ts";
import { writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { withoutShellStartup } from "../helpers/environment.ts";
import { rangeWideningLocale } from "../helpers/utf8-locale.ts";

const executeFile = promisify(execFile);
const execute = (
  command: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding = {},
) =>
  executeFile(command, args, {
    ...options,
    env: withoutShellStartup(options.env ?? process.env),
  });
function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
}

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

function processFailure(value: unknown) {
  assertRecord(value);
  assert.ok(typeof value.code === "number");
  assert.ok(typeof value.stdout === "string");
  assert.ok(typeof value.stderr === "string");
  return { code: value.code, stdout: value.stdout, stderr: value.stderr };
}

const repository = fileURLToPath(new URL("../..", import.meta.url));
const sourceRevision = (
  await execute("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: repository,
  })
).stdout.trim();
const upgradeScript = fileURLToPath(
  new URL("../../scripts/upgrade-production-images", import.meta.url),
);

test("quickstart reports the failed revision's model probe without printing provider text", async (t) => {
  const directory = await temporaryDirectory(t, "occ-quickstart-probe-");
  const snippet = join(repository, "docs/snippets/openshell-quickstart/operator-session.sh");
  for (const [kind, detail, expected] of [
    ["PROBE_STATUS", "model_not_found-attempt2", "model_not_found"],
    ["PROBE_STATUS", "rate_limit", "rate_limit"],
    ["PROBE_STATUS", "format", "request protocol"],
    ["PROBE_STATUS", "error-event-attempt2", "error-event"],
    ["PROBE_STATUS", undefined, "no specific cause"],
    ["PROBE_STATUS", "private-response", "no specific cause"],
    ["PROCESS_EXIT", "private-response", "PROCESS_EXIT"],
    ["private-response", "rate_limit", "no specific cause"],
    [undefined, undefined, "no specific cause"],
  ] as const) {
    const response = JSON.stringify({
      data: {
        status: "failed",
        error: {
          code: "RUNTIME_MODEL_PROBE_FAILED",
          message: "private-response",
          data: kind ? { runtimeFailure: { cause: { kind, detail } } } : undefined,
        },
      },
    });
    // Exercise the operator's command. Only the cluster and HTTP boundaries are local fixtures.
    const failure = await execute("bash", [
      "-euc",
      `
        source "$1"
        RUN_DIR=$2 base=/namespaces/example agent=example
        deployment_preflight() { :; }
        deployment_network() { :; }
        request() {
          case "$1 $2" in
            "POST $base/agents/$agent/deploy") echo '{"data":{"id":"rev_test"}}' ;;
            "GET $base/agents/$agent/deployments/rev_test") printf '%s' "$response" ;;
            *) exit 2 ;;
          esac
        }
        response=$3
        deploy_and_wait
      `,
      "quickstart",
      snippet,
      directory,
      response,
    ]).then(() => assert.fail("failed deployment reported success"), processFailure);
    assert.equal(failure.code, 1);
    assert.equal(failure.stdout, "");
    assert.ok(failure.stderr.includes("Deployment rev_test: failed"));
    assert.ok(failure.stderr.includes("RUNTIME_MODEL_PROBE_FAILED"));
    assert.ok(failure.stderr.includes(expected), failure.stderr);
    assert.doesNotMatch(failure.stderr, /private-response/);
    assert.equal(
      await readFile(join(directory, "failed-deployment.json"), "utf8"),
      response + "\n",
    );
  }
});

test("quickstart Installation updates preserve the bound Secret and stop on unsafe outcomes", async (t) => {
  const toolPath = process.env.PATH ?? "";
  let kubectl: string;
  try {
    kubectl = (
      await execute("bash", ["--noprofile", "--norc", "-c", "command -v kubectl"])
    ).stdout.trim();
  } catch {
    t.skip("kubectl is required for real local Secret merge-patch semantics");
    return;
  }
  const snippet = join(repository, "docs/snippets/openshell-quickstart/operator-session.sh");
  const document = "drivers:\n  repository: reviewed-change\n";
  for (const failure of [
    "",
    "unannotated",
    "pod-handoff",
    "pod-gone",
    "helm-pending",
    "helm-failed",
    "helm-changed",
    "helm-started",
    "binding",
    "mounted-binding",
    "identity",
    "patch",
    "helm",
  ]) {
    await t.test(failure || "preserves identity and unrelated data", async (t) => {
      const directory = await temporaryDirectory(t, "occ-quickstart-installation-");
      const bin = join(directory, "bin");
      await mkdir(bin);
      const secret = {
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          name: "selected-installation",
          namespace: "system",
          uid: "selected-secret-uid",
          resourceVersion: "7",
          labels: { retained: "yes" },
          annotations: {
            ...(["unannotated", "pod-handoff"].includes(failure)
              ? {}
              : {
                  "openclaw.dev/installation-id":
                    failure === "identity" ? "ins_other" : "ins_selected",
                }),
            retained: "yes",
          },
        },
        data: { "custom.yaml": Buffer.from("old").toString("base64"), retained: "a2VlcA==" },
      };
      const apiPod = {
        spec: {
          volumes: [
            {
              name: "installation-startup",
              secret: {
                secretName: failure === "mounted-binding" ? "other-secret" : secret.metadata.name,
                items: [{ key: "custom.yaml", path: "installation.yaml" }],
              },
            },
          ],
          containers: [
            {
              name: "api",
              env: [
                { name: "OCC_CONFIG_PATH", value: "/etc/openclaw/installation/installation.yaml" },
              ],
              volumeMounts: [
                { name: "installation-startup", mountPath: "/etc/openclaw/installation" },
              ],
            },
          ],
        },
      };
      const liveValues = {
        installation: { secretName: secret.metadata.name, key: "custom.yaml" },
        repositoryCredentials: { registryConfigMapName: "old-registry" },
      };
      const values = structuredClone(liveValues);
      values.repositoryCredentials.registryConfigMapName = "reviewed-registry";
      if (failure === "binding") {
        values.installation.secretName = "different-secret";
      }
      for (const [name, content] of Object.entries({
        "secret.json": JSON.stringify(secret),
        "api-pod.json": JSON.stringify(apiPod),
        "live-values.json": JSON.stringify(liveValues),
        "values.json": JSON.stringify(values),
        "installation.yaml": document,
        "key.json": JSON.stringify({ data: { key: "fixture-key" } }),
        "request.mts": "// Transport is substituted; the real shell constructs its request.\n",
      })) {
        await writeFile(join(directory, name), content, { mode: 0o600 });
      }
      const log = join(directory, "commands");
      // Substitute remote command responses, but apply the generated patch with actual
      // kubectl --local. This proves the helper/merge contract, not API-server concurrency.
      await writeCommand(
        bin,
        "kubectl",
        `
case "$*" in
  *"get pods"*)
    pod=api
    if [[ $FAILURE == pod-handoff && -f "$RUN_DIR/pod-selected" ]]; then pod=replacement; fi
    touch "$RUN_DIR/pod-selected"
    printf '{"items":[{"metadata":{"name":"%s"},"status":{"podIP":"127.0.0.1","containerStatuses":[{"name":"api","ready":true}]}}]}\\n' "$pod" ;;
  *"exec -i"*)
    cat > "$RUN_DIR/api-request.json"
    if [[ $FAILURE == pod-gone ]]; then exit 9; fi
    if [[ "$*" == *"exec -i replacement"* ]]; then
      printf '%s\\n' '{"data":{"id":"ins_replacement"}}'
    else printf '%s\\n' '{"data":{"id":"ins_selected"}}'; fi ;;
  *"get pod "*) cat "$RUN_DIR/api-pod.json" ;;
  *"get secret"*) cat "$RUN_DIR/secret.json" ;;
  *"patch secret"*)
    while (($#)); do
      if [[ $1 == --patch-file ]]; then patch=$2; break; fi
      shift
    done
    cp "$patch" "$RUN_DIR/submitted-patch.json"
    if [[ $FAILURE == patch ]]; then exit 9; fi
    PATH="$ORIGINAL_TOOL_PATH" "$REAL_KUBECTL" patch --local -f "$RUN_DIR/secret.json" --type merge --patch-file "$patch" -o json > "$RUN_DIR/merged.json" || exit
    cp "$RUN_DIR/merged.json" "$RUN_DIR/secret.json"
    cat "$RUN_DIR/secret.json" ;;
  *"create secret generic"*)
    # Keep the old implementation runnable: its actual client-side create loses identity.
    while [[ $1 != generic ]]; do shift; done
    PATH="$ORIGINAL_TOOL_PATH" "$REAL_KUBECTL" create secret generic "$2" --from-file="installation.yaml=$INSTALLATION_FILE" --dry-run=client -o json > "$RUN_DIR/secret.json" ;;
  *"rollout status"*) ;;
  *) exit 91 ;;
esac
`,
        { interpreter: "bash", log },
      );
      await writeCommand(
        bin,
        "helm",
        `
case "$*" in
  *" status "*)
    version=3
    status=deployed
    if [[ $FAILURE == helm-pending ]]; then status=pending-upgrade; fi
    if [[ $FAILURE == helm-failed ]]; then status=failed; fi
    if [[ -f "$RUN_DIR/status-read" ]]; then
      if [[ $FAILURE == helm-changed ]]; then version=4; fi
      if [[ $FAILURE == helm-started ]]; then status=pending-upgrade; fi
    fi
    touch "$RUN_DIR/status-read"
    printf '{"version":%s,"info":{"status":"%s"}}\\n' "$version" "$status" ;;
  *"get values"*) cat "$RUN_DIR/live-values.json" ;;
  *"upgrade"*)
    while (($#)); do
      if [[ $1 == -f ]]; then cp "$2" "$RUN_DIR/applied-values.json"; break; fi
      shift
    done
    if [[ $FAILURE == helm ]]; then exit 9; fi ;;
  *) exit 92 ;;
esac
`,
        { interpreter: "bash", log },
      );
      const result = await execute(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-c",
          'set -euo pipefail; source "$SNIPPET"; upgrade_installation',
        ],
        {
          cwd: repository,
          env: {
            ...process.env,
            PATH: toolPath ? `${bin}:${toolPath}` : bin,
            // A command proxy must resolve its target without reentering this fixture.
            ORIGINAL_TOOL_PATH: toolPath,
            REAL_KUBECTL: kubectl,
            SNIPPET: snippet,
            RUN_DIR: directory,
            KUBECONFIG: join(directory, "unused-kubeconfig"),
            CONTEXT: "selected",
            PLATFORM_NS: "system",
            RELEASE: "oce",
            OCE_CHART: "unused-local-chart",
            OCC_SERVICE_KEY_FILE: join(directory, "key.json"),
            INSTALLATION_FILE: join(directory, "installation.yaml"),
            VALUES_FILE: join(directory, "values.json"),
            FAILURE: failure,
          },
        },
      ).then((result) => ({ ...result, code: 0 }), processFailure);
      const success = !failure || ["unannotated", "pod-handoff"].includes(failure);
      assert.equal(result.code, success ? 0 : 1, result.stderr);
      const commands = await readFile(log, "utf8");
      if (failure === "pod-handoff") {
        assert.match(commands, /exec -i api/);
        assert.doesNotMatch(commands, /exec -i replacement/);
      }
      const after = parseJson(await readFile(join(directory, "secret.json"), "utf8"));
      assertRecord(after);
      assertRecord(after.data);
      assert.deepEqual(
        after.metadata,
        success
          ? {
              ...secret.metadata,
              annotations: {
                ...secret.metadata.annotations,
                "openclaw.dev/installation-id": "ins_selected",
              },
            }
          : secret.metadata,
        "the same Secret and all metadata survive",
      );
      assert.equal(after.data.retained, secret.data.retained);
      const changed = success || failure === "helm";
      assert.equal(
        after.data["custom.yaml"],
        changed ? Buffer.from(document).toString("base64") : secret.data["custom.yaml"],
      );
      if (
        [
          "binding",
          "mounted-binding",
          "identity",
          "pod-gone",
          "helm-pending",
          "helm-failed",
          "helm-changed",
          "helm-started",
        ].includes(failure)
      ) {
        assert.doesNotMatch(commands, /patch secret| upgrade /);
      } else {
        const patch = parseJson(await readFile(join(directory, "submitted-patch.json"), "utf8"));
        assertRecord(patch);
        assertRecord(patch.data);
        assert.deepEqual(patch.metadata, {
          uid: secret.metadata.uid,
          resourceVersion: "7",
          annotations: { "openclaw.dev/installation-id": "ins_selected" },
        });
        assert.deepEqual(Object.keys(patch.data), ["custom.yaml"]);
      }
      if (!success) {
        assert.deepEqual(parseJson(await readFile(join(directory, "values.json"), "utf8")), values);
        assert.doesNotMatch(commands, /rollout status/);
        if (failure === "patch") {
          assert.doesNotMatch(commands, / upgrade /);
        }
      } else {
        const applied = parseJson(await readFile(join(directory, "applied-values.json"), "utf8"));
        assert.deepEqual(applied, {
          ...values,
          controlPlane: {
            installationChecksum: createHash("sha256").update(document).digest("hex"),
          },
        });
        assert.deepEqual(
          parseJson(await readFile(join(directory, "values.json"), "utf8")),
          applied,
        );
        assert.match(commands, /rollout status deployment\/openclaw-enterprise-worker/);
      }
    });
  }
});

test("production image upgrades preserve controller/runtime ownership and wait for ready Pods", async (t) => {
  const directory = await temporaryDirectory(t, "occ-production-upgrade-");
  const baselineControllerImage = `registry.example.invalid/controller@sha256:${"f".repeat(64)}`;
  const controllerImage = `registry.example.invalid/controller@sha256:${"a".repeat(64)}`;
  const runtimeImage = `registry.example.invalid/runtime@sha256:${"b".repeat(64)}`;
  const deployResponse = '{"id":"rev_candidate"}';

  const bin = join(directory, "bin");
  await mkdir(bin);
  // Evaluate the candidate's Sandbox settings before the generic fixture replies for .id.
  const dispatchJson = `if [[ "$*" == '-cn --slurpfile before '* ||
    "$*" == '-e .drivers.sandbox '* || "$*" == '-e .sandboxNetworkPolicyDefaults '* ||
    "$*" == '-e .profiled == true' || "$*" == '-r .retainHarness' || "\${!#}" == */before-helm-submission.json || "\${!#}" == */*-guard.json ]]; then
  PATH="$ORIGINAL_TOOL_PATH" exec jq "$@"
fi
if [[ "\${!#}" == */before-helm-status.json || "\${!#}" == */after-helm-status.json || "$*" == *'repositoryWorkerRestart'* || "$*" == *'def identifier:'* || "$*" == '-e .spec.replicas == 1 '* || "$*" == '-e .spec.replicas == 0 '* || "$*" == *'.revisionId'* || "$*" == *'.harness.overrides'* || "$*" == *'revisionId: .activeRevisionId'* || "$*" == *'.evidenceDirectory.path'* || "$*" == *'.dispatchJournal'* || "$*" == *'.agentId, .state'* || "$*" == *'.baselineRevisionId'* || "$*" == *'.preconditions.uid'* || "$*" == *'propagationPolicy'* || "$*" == '-er .metadata.name' || "$*" == '-er .metadata.uid' || "$*" == *'.metadata.ownerReferences'* || "$*" == *'.status.initContainerStatuses'* || "\${!#}" == */preflight-cleanup-dependency.json || "$1" == '-cs' || "$1" == '-ser' || "$1" == '-cser' || "$1" == '-Rse' ]]; then
  PATH="$ORIGINAL_TOOL_PATH" exec jq "$@"
fi
`;

  // The fixture commands below answer at once, and the readiness polls end on their
  // counters, not on time, so the helper's 2 s poll interval only adds wall time.
  await writeCommand(bin, "sleep", "exit 0\n", { interpreter: "bash" });
  await writeCommand(
    bin,
    "stat",
    `if [[ "$1" == "-f" ]]; then
  printf 'GNU filesystem report\\n'
  exit 1
fi
printf '600\\n'
`,
    { interpreter: "bash" },
  );

  await writeCommand(
    bin,
    "helm",
    `if [[ "$1" == status ]]; then
  printf '%s\\n' '{"name":"oce","namespace":"openclaw-system","info":{"status":"deployed"},"version":1}'
elif [[ "$*" == *'get values'* ]]; then
  cat "$LIVE_VALUES_FILE"
elif [[ "$1" == "template" ]]; then
  exit 47
fi
`,
    { interpreter: "bash" },
  );

  await writeCommand(
    bin,
    "jq",
    `${dispatchJson}case "$*" in
  *'.info.status'*) printf 'deployed\\n' ;;
  *'.data['*) printf 'cHJvdGVjdGVkCg==\\n' ;;
  *'openclaw.dev/installation-id'*) printf '%s\\n' "$CLUSTER_INSTALLATION_ID" ;;
  '-eS '*) PATH="$ORIGINAL_TOOL_PATH" exec jq "$@" ;;
  '-S '*) cat ;;
  *'.installationId == '*) exit 0 ;;
  *'.spec.template.spec as $pod'*) exit 0 ;;
  *'.deploymentInProgress'*|*'.activeRevisionId == null'*|*'.status != "ready"'*) exit 1 ;;
  *'namespaceId: $namespace.id'*) exit 0 ;;
  *'.id'*) printf 'ins_upgrade_test\\n' ;;
esac
`,
    { interpreter: "bash" },
  );

  await writeCommand(
    bin,
    "yq",
    `if [[ "$*" == *OCE_UPGRADE_ATTEMPT* ]]; then
  PATH="$ORIGINAL_TOOL_PATH" exec yq -o=json "$@"
elif [[ "$1" == -r || ( "$1" == -p=yaml && "\${!#}" == - ) ]]; then
  PATH="$ORIGINAL_TOOL_PATH" exec yq "$@"
fi
case "$*" in
  *'-o=json '*)
    for path in "$@"; do :; done
    cat "$path"
    ;;
  *'.installation.secretName'*) printf 'occ-installation-startup\\n' ;;
  *'.installation.key'*) printf 'installation.yaml\\n' ;;
  *'.images.controller'*) printf '%s\\n' "$CURRENT_CONTROLLER_IMAGE" ;;
  *'.images.gateway'*) printf '%s\\n' 'registry.example.invalid/runtime@sha256:${"d".repeat(64)}' ;;
  *'.images.agent'*) printf '%s\\n' 'registry.example.invalid/runtime@sha256:${"d".repeat(64)}' ;;
esac
`,
    { interpreter: "bash" },
  );

  await writeCommand(
    bin,
    "python3",
    `# Bash 3 gives command -p its own PATH. Keep the fixture tools visible to Python subprocesses.
real_python=$(PATH="$ORIGINAL_TOOL_PATH" command -v python3)
# Run the actual receipt writer with its PATCH response and directory descriptors.
if (($# == 4)) && [[ "$1" == - && "$2" == */worker-stop-confirmed.json &&
    "$3" == "\${2%/*}/current-worker-deployment.json" && "$4" =~ ^[0-9a-f]{64}$ ]]; then
  "$real_python" "$@"
  exit $?
fi
if [[ ( "$1" == scripts/upgrade-evidence.py && "$2" == agent-chat-policy ) ||
      "$1" == scripts/upgrade-deployment-identity.py ||
      "$1" == scripts/upgrade-dispatch-state.py || "$1" == scripts/upgrade-helm-state.py ||
      "$1" == scripts/upgrade-preflight-state.py || "$1" == scripts/upgrade-gateway-routing.py ||
      ( "$1" == -I && "$2" == -S && "$3" == - && "$4" =~ ^[0-9]+$ ) ||
      ( "$1" == - && "$4" == */oce-upgrade-preflight-* ) ||
      ( "$1" == - && ( "$2" == deploy/helm/openclaw-enterprise ||
        "$2" == "$UPGRADE_TEST_KUBECONFIG" || "$2" == */parameters.json ) ) ||
      ( "$#" == 6 && "$1" == - && "$3" == "$UPGRADE_TEST_KUBECONFIG" ) ]]; then
  "$real_python" "$@"
elif (($# == 3)); then
  printf '%s\\n' '${"e".repeat(64)}'
elif [[ "$1" == "-c" && "$2" != *b64decode* ]]; then
  "$real_python" "$@"
else
  cat >/dev/null
  cat "$LIVE_INSTALLATION_FILE"
fi
`,
    { interpreter: "bash" },
  );
  await writeCommand(bin, "kubectl", "exit 0\n", { interpreter: "bash" });

  const occ = await writeCommand(
    bin,
    "occ",
    `if [[ "$*" == *'deployment-inventory'* ]]; then
  printf '%s\\n' '{"installationId":"ins_upgrade_test","namespaces":[{"id":"ns_test","status":"ready","agents":[]}]}'
else
  printf '%s\\n' '{"id":"ins_upgrade_test"}'
fi
`,
    { interpreter: "bash" },
  );

  const protectedFiles = {
    kubeconfig: join(directory, "kubeconfig"),
    "service-key": join(directory, "service-key"),
    values: join(directory, "values"),
    installation: join(directory, "installation"),
  };
  for (const path of [protectedFiles.kubeconfig, protectedFiles["service-key"]]) {
    await writeFile(path, "protected\n", { mode: 0o600 });
  }

  const baselineRuntimeImage = `registry.example.invalid/runtime@sha256:${"d".repeat(64)}`;
  const liveValues = join(directory, "live-values.json");
  const liveInstallation = join(directory, "live-installation.json");
  const values = {
    database: { host: "current.example.invalid" },
    images: { controller: baselineControllerImage },
    installation: { key: "installation.yaml", secretName: "occ-installation-startup" },
  };
  const valuesDocument = JSON.stringify(values);
  const installationDocument = JSON.stringify({
    drivers: {
      compute: {
        configuration: {
          images: { agent: baselineRuntimeImage, gateway: baselineRuntimeImage },
        },
      },
    },
  });
  await writeFile(liveValues, valuesDocument, { mode: 0o600 });
  await writeFile(liveInstallation, installationDocument, { mode: 0o600 });
  await writeFile(protectedFiles.values, valuesDocument, { mode: 0o600 });
  await writeFile(protectedFiles.installation, installationDocument, { mode: 0o600 });

  const upgradeArguments = (evidenceDirectory: string, images = ["controller", "runtime"]) => [
    "--kubeconfig",
    protectedFiles.kubeconfig,
    "--context",
    "k3d-upgrade-test",
    "--namespace",
    "openclaw-system",
    "--release",
    "oce",
    "--values",
    protectedFiles.values,
    "--installation",
    protectedFiles.installation,
    ...(images.includes("controller") ? ["--controller-image", controllerImage] : []),
    ...(images.includes("runtime") ? ["--runtime-image", runtimeImage] : []),
    "--source-revision",
    sourceRevision,
    "--evidence-dir",
    evidenceDirectory,
    "--occ",
    occ,
  ];
  const environment = {
    ...process.env,
    AGENT_DEPLOY_RESPONSE: deployResponse,
    KUBERC: "off",
    CLUSTER_INSTALLATION_ID: "ins_upgrade_test",
    CURRENT_CONTROLLER_IMAGE: baselineControllerImage,
    ORIGINAL_TOOL_PATH: process.env.PATH,
    UPGRADE_TEST_KUBECONFIG: protectedFiles.kubeconfig,
    LIVE_INSTALLATION_FILE: liveInstallation,
    LIVE_VALUES_FILE: liveValues,
    OCC_SERVICE_KEY_FILE: protectedFiles["service-key"],
    OCC_URL: "https://occ.example.invalid",
    // The helper runs node for its startup preflight; CI installs node outside /usr/bin.
    PATH: `${bin}:${dirname(process.execPath)}:/bin:/usr/bin`,
  };

  async function assertCompletedRunCannotResume(
    evidence: string,
    images: string[],
    options: ExecFileOptionsWithStringEncoding,
  ) {
    const commands = await readFile(commandLog, "utf8");
    const files = await readdir(evidence, { recursive: true });
    const parameters = await readFile(join(evidence, "parameters.json"));
    // The maintenance window can close after success. Repeating the command must
    // not contact the cluster or run Doctor against serving Agents again.
    await assert.rejects(
      execute(upgradeScript, [...upgradeArguments(evidence, images), "--resume"], options),
      /completion marker.*cannot be resumed/u,
    );
    assert.equal(await readFile(commandLog, "utf8"), commands);
    assert.deepEqual(await readdir(evidence, { recursive: true }), files);
    assert.deepEqual(await readFile(join(evidence, "parameters.json")), parameters);
    assert.equal((await stat(join(evidence, "completed"))).mode & 0o777, 0o600);
  }

  await assert.rejects(
    execute(upgradeScript, upgradeArguments(join(directory, "http-evidence")), {
      cwd: repository,
      env: { ...environment, OCC_URL: "http://occ.example.invalid" },
    }),
    /OCC_URL must use HTTPS/,
  );

  // Refuse stale recovery input before rendering or mutating the release.
  await writeFile(
    protectedFiles.values,
    JSON.stringify({ ...values, database: { host: "stale.example.invalid" } }),
    { mode: 0o600 },
  );
  await assert.rejects(
    execute(upgradeScript, upgradeArguments(join(directory, "stale-evidence")), {
      cwd: repository,
      env: environment,
    }),
    /the protected Helm values differ from the live release\..*before-values\.yaml to before-live-values\.yaml in the evidence directory/u,
  );
  await writeFile(protectedFiles.values, valuesDocument, { mode: 0o600 });

  // The authenticated OCC endpoint and selected kube context must identify the
  // same Installation before either control plane can be changed.
  await assert.rejects(
    execute(upgradeScript, upgradeArguments(join(directory, "wrong-cluster-evidence")), {
      cwd: repository,
      env: { ...environment, CLUSTER_INSTALLATION_ID: "ins_other_cluster" },
    }),
    /OCC Installation ins_upgrade_test does not match Kubernetes Installation ins_other_cluster/,
  );

  // GNU stat can emit filesystem details before rejecting the BSD format flag.
  // That output must not corrupt the fallback mode or reject an owner-only file.
  await assert.rejects(
    execute(upgradeScript, upgradeArguments(join(directory, "evidence")), {
      cwd: repository,
      env: environment,
    }),
    (error: unknown) => {
      const failure = processFailure(error);
      assert.equal(failure.code, 47, failure.stderr);
      assert.match(failure.stderr, /Upgrade: Preparing the upgrade\./u);
      assert.match(failure.stderr, /Upgrade: Checking the candidate release and startup\./u);
      assert.doesNotMatch(failure.stderr, /must not grant group or other permissions/);
      assert.doesNotMatch(failure.stderr, /contains no running Agents/);
      return true;
    },
  );

  // Direct invocations must reject a changed digest before recording evidence.
  const pinned = {
    drivers: {
      compute: { id: "compute-kubernetes", configuration: { images: offlineGatewayImages() } },
    },
  };
  await writeFile(protectedFiles.installation, JSON.stringify(pinned));
  const stale = join(directory, "stale-gateway-manifest");
  await assert.rejects(
    execute(upgradeScript, upgradeArguments(stale, ["runtime"]), {
      cwd: repository,
      env: environment,
    }),
    /stale Gateway manifest.*gatewayManifestBase64/u,
  );
  await assert.rejects(stat(stale), { code: "ENOENT" });

  // Direct callers bypass the profile. Refuse even an empty fleet and a rehearsal
  // before reserving evidence or dispatch state, regardless of the selected digest.
  const stockInstallation = JSON.stringify({
    drivers: {
      sandbox: {
        id: "strands-box-sandbox",
        configuration: { kubernetes: { stockLauncher: { namespace: "oce-0123456789abcde" } } },
      },
      compute: {
        configuration: { images: { gateway: runtimeImage, agent: baselineRuntimeImage } },
      },
    },
  });
  await writeFile(protectedFiles.installation, stockInstallation);
  await writeFile(liveInstallation, stockInstallation);
  for (const [name, flags] of [
    ["apply", []],
    ["preflight", ["--preflight-only"]],
  ] as const) {
    const evidence = join(directory, "stock-" + name);
    await assert.rejects(
      execute(upgradeScript, [...upgradeArguments(evidence, ["runtime"]), ...flags], {
        cwd: repository,
        env: environment,
      }),
      /separate Gateway and Agent images.*production-installation-changes.md/u,
    );
    for (const path of [evidence, evidence + ".dispatch-state"]) {
      await assert.rejects(stat(path), { code: "ENOENT" });
    }
  }
  // The initial input can change before the protected copy is made. Simulate the
  // operator replacing it with the actual split baseline just before that copy.
  await writeFile(protectedFiles.installation, installationDocument);
  const copy = await writeCommand(
    bin,
    "cp",
    `if [ "$1" = "$BASELINE" ]; then
  command -p cp "$LIVE_INSTALLATION_FILE" "$BASELINE" || exit 1
fi
command -p cp "$@"
`,
  );
  const swapped = join(directory, "stock-replaced");
  try {
    await assert.rejects(
      execute(upgradeScript, upgradeArguments(swapped, ["runtime"]), {
        cwd: repository,
        env: { ...environment, BASELINE: protectedFiles.installation },
      }),
      /separate Gateway and Agent images/u,
    );
    assert.equal(
      await readFile(join(swapped, "before-live-installation.yaml"), "utf8"),
      stockInstallation,
    );
    await assert.rejects(stat(join(swapped, "candidate-installation.yaml")), { code: "ENOENT" });
  } finally {
    await rm(copy);
  }
  // Controller-only still reaches the fixture's Helm template failure.
  await assert.rejects(
    execute(upgradeScript, upgradeArguments(join(directory, "stock-controller"), ["controller"]), {
      cwd: repository,
      env: environment,
    }),
    { code: 47 },
  );
  await writeFile(protectedFiles.installation, installationDocument);
  await writeFile(liveInstallation, installationDocument);

  // The baseline yq branch cats JSON streams; jq's object validation is real.
  // Explicit null is the JSON output real yq emits for a trailing empty document.
  // Preserve ordered mapping documents, but refuse non-mappings anywhere.
  const installationDocuments = `${installationDocument}\n${JSON.stringify({ name: "second" })}\n`;
  try {
    await writeFile(liveInstallation, installationDocuments, { mode: 0o600 });
    await writeFile(protectedFiles.installation, installationDocuments, { mode: 0o600 });
    await assert.rejects(
      execute(upgradeScript, upgradeArguments(join(directory, "mapping-documents-evidence")), {
        cwd: repository,
        env: environment,
      }),
      (error: unknown) => {
        const failure = processFailure(error);
        assert.equal(failure.code, 47, failure.stderr);
        return true;
      },
    );

    // A later document cannot supply routing for the first document's Compute
    // selection. Refuse the conversion before Helm can submit the candidate.
    const extraRouting = JSON.stringify({
      drivers: { compute: { configuration: { gatewayRouting: { gatewayName: "other" } } } },
    });
    const ambiguous = `${installationDocument}\n${extraRouting}\n`;
    await writeFile(liveInstallation, ambiguous);
    await writeFile(protectedFiles.installation, ambiguous);
    await assert.rejects(
      execute(upgradeScript, upgradeArguments(join(directory, "ambiguous-routing-evidence")), {
        cwd: repository,
        env: environment,
      }),
      /Gateway conversion requires one mapping/,
    );
    await writeFile(liveInstallation, installationDocuments);

    // Two valid maps in a different order remain a genuine baseline difference.
    await writeFile(
      protectedFiles.installation,
      `${JSON.stringify({ name: "second" })}\n${installationDocument}\n`,
      { mode: 0o600 },
    );
    await assert.rejects(
      execute(upgradeScript, upgradeArguments(join(directory, "different-mappings-evidence")), {
        cwd: repository,
        env: environment,
      }),
      (error: unknown) => {
        const failure = processFailure(error);
        assert.equal(failure.code, 1);
        assert.match(
          failure.stderr,
          /the protected Installation YAML differs from the live Secret\..*before-installation\.yaml to before-live-installation\.yaml in the evidence directory/u,
        );
        return true;
      },
    );

    for (const [name, documents] of [
      ["scalar", `42\n${installationDocuments}`],
      ["trailing-null", `${installationDocuments}null\n`],
    ] satisfies [string, string][]) {
      await writeFile(protectedFiles.installation, documents, { mode: 0o600 });
      await assert.rejects(
        execute(upgradeScript, upgradeArguments(join(directory, `${name}-document-evidence`)), {
          cwd: repository,
          env: environment,
        }),
        (error: unknown) => {
          const failure = processFailure(error);
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, /Cannot compare upgrade YAML:.*only YAML mappings/);
          assert.doesNotMatch(failure.stderr, /differs from the live Secret|jq:|Error:/);
          return true;
        },
      );
    }
  } finally {
    await writeFile(liveInstallation, installationDocument, { mode: 0o600 });
    await writeFile(protectedFiles.installation, installationDocument, { mode: 0o600 });
  }

  const readinessCounter = join(directory, "readiness-counter");
  const runtimeCountCounter = join(directory, "runtime-count-counter");
  const commandLog = join(directory, "commands.log");
  // Each simulated cluster keeps writer state across kubectl and Helm calls.
  const writerState = `
read_writer() {
  component=$1
  writer_file="$COMMAND_LOG.writer-$component"
  generation=1
  replicas=1
  if [[ -f "$writer_file" ]]; then
    read -r generation replicas <"$writer_file"
  fi
}
show_writer() {
  read_writer "$1"
  PATH="$ORIGINAL_TOOL_PATH" jq -n --arg component "$component" --argjson generation "$generation" --argjson replicas "$replicas" '
    {
      apiVersion: "apps/v1", kind: "Deployment",
      metadata: {
        namespace: "openclaw-system", name: ("openclaw-enterprise-" + $component),
        uid: ("fixture-" + $component), generation: $generation, resourceVersion: ($generation | tostring),
        labels: {"app.kubernetes.io/instance": "oce", "app.kubernetes.io/component": $component}
      },
      spec: {replicas: $replicas},
      status: {observedGeneration: $generation, replicas: $replicas, updatedReplicas: $replicas, availableReplicas: $replicas}
    }'
}
write_writer() {
  printf '%s %s\\n' "$((generation + 1))" "$1" >"$writer_file"
}
`;
  // Render the chart inputs preflight uses: controller entrypoints and images,
  // Installation mounts, and the initializer's migration identity.
  // Accepted upgrades retain their submitted values and advance the revision;
  // server dry-runs must leave both unchanged.
  await writeCommand(
    bin,
    "helm",
    `${writerState}printf 'helm %s\\n' "$*" >>"$COMMAND_LOG"
revision_file="$LIVE_VALUES_FILE.revision"
revision=1
[[ ! -f "$revision_file" ]] || revision=$(cat "$revision_file")
if [[ "$1" == status ]]; then
  state=deployed
  if [[ -n "\${CURRENT_HELM_EVIDENCE:-}" && -f "$CURRENT_HELM_EVIDENCE/prepared" ]]; then
    state="$CURRENT_HELM_STATE"
  fi
  version=$revision
  resources=
  # Helm v4 embeds the live resource list in info.resources. Vary it on each
  # read so the drift guard sees the quiesce writes it makes itself.
  if [[ "\${HELM_LIVE_RESOURCES:-}" == 1 ]]; then
    count_file="$LIVE_VALUES_FILE.helm-status-count"
    count=0
    [[ ! -f "$count_file" ]] || count=$(cat "$count_file")
    count=$((count + 1))
    printf '%s\\n' "$count" >"$count_file"
    resources=',"resources":{"v1/Deployment":[{"kind":"Deployment","name":"api","replicas":'"$count"'}]}'
  fi
  # Return a different stable revision on the third read (the pre-submission
  # guard) to prove a refused drift check precedes the Installation Secret switch.
  if [[ "\${HELM_SUBMISSION_DRIFT:-}" == 1 ]]; then
    drift_file="$LIVE_VALUES_FILE.helm-submission-count"
    drift=0
    [[ ! -f "$drift_file" ]] || drift=$(cat "$drift_file")
    drift=$((drift + 1))
    printf '%s\\n' "$drift" >"$drift_file"
    ((drift < 3)) || version=$((revision + 1))
  fi
  printf '{"name":"oce","namespace":"openclaw-system","info":{"status":"%s"%s},"version":%s}\\n' "$state" "$resources" "$version"
elif [[ "$*" == *'get values'* ]]; then
  cat "$LIVE_VALUES_FILE"
elif [[ "$1" == upgrade && "$*" != *--dry-run=* ]]; then
  if [[ "\${HELM_UPGRADE_FAILURE:-}" == 1 ]]; then
    printf 'native Helm failure output\\n'
    exit 9
  fi
  while (($#)); do
    if [[ "$1" == --values ]]; then cp "$2" "$LIVE_VALUES_FILE"; break; fi
    shift
  done
  for component in api worker; do
    read_writer "$component"
    write_writer 1 || exit
  done
  printf '%s\\n' "$((revision + 1))" >"$revision_file"
  printf 'native Helm output\\n'
elif [[ "$1" == template ]]; then
  printf -- '---\\n%s\\n' '{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"openclaw-enterprise-api"},"spec":{"template":{"spec":{"volumes":[{"name":"installation-startup","secret":{"secretName":"occ-installation-startup","items":[{"key":"installation.yaml","path":"installation.yaml"}]}}],"containers":[{"name":"api","args":["apps/controller/src/server.mjs"],"image":"'"$OBSERVED_CONTROLLER_IMAGE"'","volumeMounts":[{"name":"installation-startup","mountPath":"/etc/openclaw/installation"}]}]}}}}' '{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"openclaw-enterprise-worker"},"spec":{"template":{"spec":{"volumes":[{"name":"installation-startup","secret":{"secretName":"occ-installation-startup","items":[{"key":"installation.yaml","path":"installation.yaml"}]}}],"containers":[{"name":"worker","args":["apps/controller/src/worker.mjs"],"image":"'"$OBSERVED_CONTROLLER_IMAGE"'","volumeMounts":[{"name":"installation-startup","mountPath":"/etc/openclaw/installation"}]}]}}}}'
  printf -- '---\\n%s\\n' '{"apiVersion":"batch/v1","kind":"Job","metadata":{"name":"oce-initialization","labels":{"app.kubernetes.io/instance":"oce","app.kubernetes.io/component":"initialization"}},"spec":{"template":{"metadata":{"labels":{"app.kubernetes.io/instance":"oce","app.kubernetes.io/component":"initialization"}},"spec":{"serviceAccountName":"openclaw-enterprise-initialization","initContainers":[{"name":"migration","args":["scripts/migrate-production.ts"],"image":"'"$OBSERVED_CONTROLLER_IMAGE"'"}]}}}}'
fi
`,
    { interpreter: "bash" },
  );
  await writeCommand(
    bin,
    "jq",
    `${dispatchJson}if [[ "$*" == *'resourceAttributes'* ]]; then
  PATH="$ORIGINAL_TOOL_PATH" exec jq "$@"
fi
case "\${!#}" in
  */current-helm-status.json|*/before-workloads.json|*/observed-api-deployment.json|*/observed-worker-deployment.json|*/current-api-deployment.json|*/current-worker-deployment.json|*/quiescence-api-deployment.json|*/quiescence-worker-deployment.json|*/quiescence-pods.json|*/worker-stop-confirmed.json)
    PATH="$ORIGINAL_TOOL_PATH" exec jq "$@" ;;
esac
if [[ "$*" == '-S '* || "$*" == '-eS '* ]]; then
  cat
  exit 0
fi
case "$*" in
  *'.info.status'*) node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).info.status' "\${!#}" ;;
  *'.data['*) printf 'cHJvdGVjdGVkCg==\\n' ;;
  *'openclaw.dev/installation-id'*) printf '%s\\n' "$CLUSTER_INSTALLATION_ID" ;;
  *'.installationId == '*) exit 0 ;;
  *'.spec.template.spec as $pod'*) exit 0 ;;
  *'.deploymentInProgress'*|*'.activeRevisionId == null'*|*'.status != "ready"'*) exit 1 ;;
  *'.configurationId | select'*) printf 'cfg_test\\n' ;;
  *'configurationId: $configurationId'*) printf '%s\\n' '{"namespaceId":"ns_test","agentId":"agt_test","name":"Test","configurationId":"cfg_test","values":{}}' ;;
  *'namespaceId: $namespace.id'*) printf '%s\\n' '{"namespaceId":"ns_test","agentId":"agt_test","executionMode":"dedicated","baselineRevisionId":"rev_test"}' ;;
  *'gatewayNamespace: $gatewayNamespace'*) printf '%s\\n' '{"namespaceId":"ns_test","agentId":"agt_test","deploymentId":"rev_candidate","gatewayNamespace":"tenant-test","gatewayName":"gateway-test","gatewayRestarts":0,"gatewayUid":"gateway-test-uid","revisionPods":[{"role":"gateway","namespace":"tenant-test","name":"gateway-test","uid":"gateway-test-uid","restarts":0}]}' ;;
  *'{namespaceId: $namespaceId'*) printf '%s\\n' '{"namespaceId":"ns_test","agentId":"agt_test","executionMode":"dedicated","deploymentId":"rev_candidate"}' ;;
  *'role: $role'*) printf '%s\\n' '[{"role":"gateway","namespace":"tenant-test","name":"gateway-test","uid":"gateway-test-uid","restarts":0}]' ;;
  *'.revisionPods'*) printf '%s\\n' '{"role":"gateway","namespace":"tenant-test","name":"gateway-test","uid":"gateway-test-uid","restarts":0}' ;;
  *'{namespace: .metadata.namespace, name: .metadata.name,'*) printf '%s\\n' '{"namespace":"tenant-test","name":"gateway-test","restarts":0,"uid":"gateway-test-uid"}' ;;
  *' .uid') cat >/dev/null; printf '"gateway-test-uid"\\n' ;;
  *'was replaced by a new Pod'*) exit 0 ;;
  *'.restarts'*|*'.gatewayRestarts'*) cat >/dev/null; printf '0\\n' ;;
  *'.lastState.terminated.reason'*) cat >/dev/null; printf '0\\tnone\\n' ;;
  *'spec.containers'*'length'*)
    attempts=0
    [[ ! -f "$RUNTIME_COUNT_COUNTER" ]] || attempts=$(cat "$RUNTIME_COUNT_COUNTER")
    attempts=$((attempts + 1))
    printf '%s\\n' "$attempts" >"$RUNTIME_COUNT_COUNTER"
    if ((attempts == 1)); then printf '1\\n'; else printf '2\\n'; fi
    ;;
  *'all(.items[].spec.containers'*) exit 0 ;;
  *'.status.phase == "Running"'*)
    attempts=0
    [[ ! -f "$READINESS_COUNTER" ]] || attempts=$(cat "$READINESS_COUNTER")
    attempts=$((attempts + 1))
    printf '%s\\n' "$attempts" >"$READINESS_COUNTER"
    ((attempts >= 2))
    ;;
  *'.activeRevisionId'*) cat >/dev/null; printf 'rev_candidate\\n' ;;
  *'.executionMode'*) cat >/dev/null; printf 'dedicated\\n' ;;
  *'.deploymentId'*) printf 'rev_candidate\\n' ;;
  *'.role'*) cat >/dev/null; printf 'gateway\\n' ;;
  *'.gatewayNamespace'*) cat >/dev/null; printf 'tenant-test\\n' ;;
  *'.gatewayName'*) cat >/dev/null; printf 'gateway-test\\n' ;;
  *'.namespaceId'*) cat >/dev/null; printf 'ns_test\\n' ;;
  *'.namespace'*) cat >/dev/null; printf 'tenant-test\\n' ;;
  *'.name'*) cat >/dev/null; printf 'gateway-test\\n' ;;
  *'.agentId'*) cat >/dev/null; printf 'agt_test\\n' ;;
  *'.status'*) printf 'succeeded\\n' ;;
  *'.id'*'installation.json'*) printf 'ins_upgrade_test\\n' ;;
  *'.id'*) printf 'rev_candidate\\n' ;;
esac
`,
    { interpreter: "bash" },
  );
  // Keep preflight identities across command invocations. This is API protocol
  // coverage; the fixture does not run a Kubernetes Job controller.
  await writeCommand(
    bin,
    "preflight-kubectl",
    `const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = process.argv[1] + ".json";
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
const value = (flag) => args[args.indexOf(flag) + 1];
const child = (job) => job && ({
  apiVersion: "v1", kind: "Pod",
  metadata: {
    ...job.spec.template.metadata, namespace: job.metadata.namespace,
    labels: { ...job.spec.template.metadata.labels, "batch.kubernetes.io/controller-uid": job.metadata.uid },
    name: job.metadata.name + "-child", uid: job.metadata.uid + "-child",
    ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", controller: true,
      name: job.metadata.name, uid: job.metadata.uid }],
  },
  spec: job.spec.template.spec, status: { phase: "Succeeded" },
});
let result;
if (args.includes("create")) {
  const file = value("--filename");
  const object = JSON.parse(fs.readFileSync(file === "-" ? 0 : file, "utf8"));
  object.metadata.uid = "fixture-" + object.metadata.name;
  if (object.kind === "Job") {
    object.status = { conditions: [{ type: "Complete", status: "True" }] };
  }
  state[object.metadata.name] = object;
  result = object.metadata.uid;
} else if (args.includes("delete")) {
  const name = args.find((arg) => arg.startsWith("--raw=")).split("/").at(-1);
  const options = JSON.parse(fs.readFileSync(0, "utf8"));
  if (state[name]?.metadata.uid !== options.preconditions?.uid) {
    throw new Error("preflight DELETE UID mismatch");
  }
  delete state[name];
} else if (args.includes("logs")) {
  result = value("--container") === "migration"
    ? JSON.stringify({ event: "migration.checked", history: "completed" }) + "\\n"
    : "agent-drafts-accepted\\ninstallation-startup-ready\\n";
} else if (args.includes("pods")) {
  const uid = args.includes("--selector")
    ? value("--selector").slice("batch.kubernetes.io/controller-uid=".length) : undefined;
  result = { items: Object.values(state).filter((object) =>
    object.kind === "Job" && (uid === undefined || object.metadata.uid === uid)).map(child) };
} else {
  const resource = args.find((arg) => /^(job[.]batch|pod|secret|networkpolicy[.]networking[.]k8s[.]io)\\//.test(arg));
  const [kind, name] = resource.split("/");
  result = kind === "pod" ? child(state[name.slice(0, -6)]) : state[name];
}
fs.writeFileSync(statePath, JSON.stringify(state));
if (result !== undefined) {
  process.stdout.write(typeof result === "string" ? result : JSON.stringify(result));
}
`,
    { interpreter: process.execPath },
  );
  await writeCommand(
    bin,
    "kubectl",
    `${writerState}printf 'kubectl %s\\n' "$*" >>"$COMMAND_LOG"
case "$*" in
  patch|'patch '*|*' patch'|*' patch '*|'get deployment/'*|*' get deployment/'*)
    # Check the argument boundaries before reading or updating writer state.
    if [[ "$1" == --kubeconfig ]]; then
      [[ -n "$2" && "$3" == --context && -n "$4" ]] || exit 91
      shift 4
    fi
    if [[ "$1" == --request-timeout=* ]]; then
      [[ "$1" =~ ^--request-timeout=[0-9]+s$ ]] || exit 91
      shift
    fi
    [[ "$1" == --namespace && "$2" == openclaw-system ]] || exit 91
    shift 2
    case "$2" in
      deployment/openclaw-enterprise-api) component=api ;;
      deployment/openclaw-enterprise-worker) component=worker ;;
      *) exit 91 ;;
    esac
    if [[ "$1" == get ]]; then
      [[ "$3" == --output && "$4" == json && ( $# == 4 || ( $# == 5 && "$5" == --show-managed-fields ) ) ]] || exit 91
      show_writer "$component"
      exit
    fi
    [[ "$1" == patch && "$3" == --type && "$4" == json && "$5" == --patch-file && -f "$6" && "$6" != -* && "$7" == --field-manager=* ]] || exit 91
    preview=0
    if [[ "$8" == --dry-run=server ]]; then
      [[ $# == 10 && "$9" == --output && "\${10}" == 'jsonpath={.spec.replicas}' ]] || exit 91
      preview=1
    elif [[ "$component" == worker ]]; then
      [[ $# == 9 && "$8" == --output && "$9" == 'jsonpath={.metadata.uid}{"\\t"}{.metadata.generation}{"\\t"}{.spec.replicas}' ]] || exit 91
    else
      [[ $# == 7 ]] || exit 91
    fi
    read_writer "$component"
    PATH="$ORIGINAL_TOOL_PATH" jq -es --arg uid "fixture-$component" --arg version "$generation" \\
      --argjson replicas "$replicas" '. == [[
        {op: "test", path: "/metadata/uid", value: $uid},
        {op: "test", path: "/metadata/resourceVersion", value: $version},
        {op: "test", path: "/spec/replicas", value: $replicas},
        {op: "replace", path: "/spec/replicas", value: 0}
      ]]' "$6" >/dev/null || exit 91
    if ((preview)); then
      printf '0'
      exit
    fi
    write_writer 0 || exit
    if [[ "$component" == worker ]]; then
      printf 'fixture-worker\\t%s\\t0\\n' "$((generation + 1))"
    else
      printf 'native patch output\\n'
    fi
    ;;
  *' rollout status deployment/'*) printf 'native rollout output\\n' ;;
  *'exec gateway-test --container gateway -- env NODE_OPTIONS=--max-old-space-size=384 node /app/openclaw.mjs doctor --lint --json --severity-min error'*)
    if [[ "$DOCTOR_FAILURE" == "1" ]]; then
      printf 'doctor found an error\\n' >&2
      exit 53
    fi
    printf '%s\\n' '{"status":"ok"}'
    ;;
  *' create --raw /apis/authorization.k8s.io/v1/selfsubjectaccessreviews --filename -')
    PATH="$ORIGINAL_TOOL_PATH" exec jq '.status = {allowed: ((.spec.resourceAttributes == {
      namespace: "openclaw-system", verb: "patch", group: "apps", version: "v1",
      resource: "deployments", name: "openclaw-enterprise-worker"
    }) or (.spec.resourceAttributes == {
      namespace: "openclaw-system", verb: "update", group: "", version: "v1",
      resource: "secrets", name: "occ-installation-startup"
    }))}' ;;
  *' create --filename'*|*' get job.batch/'*|*'batch.kubernetes.io/controller-uid='*|*' get pods -o json'*|*' get secret/oce-upgrade-preflight-'*|*' get networkpolicy.networking.k8s.io/oce-upgrade-preflight-'*|*' get pod/oce-upgrade-preflight-'*|*' logs pod/oce-upgrade-preflight-'*|*'delete --raw='*)
    exec "$(dirname "$0")/preflight-kubectl" "$@" ;;

  *'jsonpath='*) printf '%s\\n' "$OBSERVED_CONTROLLER_IMAGE" ;;
  *'get deployments,statefulsets,pods,persistentvolumeclaims '*)
    { show_writer api; show_writer worker; } | PATH="$ORIGINAL_TOOL_PATH" jq -s '{items: .}' ;;
  *'get pods'*) printf '%s\\n' '{"items":[]}' ;;
  *' get pod/'*) printf '%s\\n' '{"status":{"phase":"Succeeded"}}' ;;
  *' logs pod/'*) printf 'agent-drafts-accepted\\ninstallation-startup-ready\\n' ;;
esac
`,
    { interpreter: "bash" },
  );
  await writeCommand(
    bin,
    "occ",
    `printf 'occ %s\\n' "$*" >>"$COMMAND_LOG"
case "$*" in
  *'deployment-inventory'*) printf '%s\\n' '{"installationId":"ins_upgrade_test","namespaces":[{"id":"ns_test","status":"ready","agents":[{"id":"agt_test","status":"active","desiredRuntimeState":"running","executionMode":"dedicated","activeRevisionId":"rev_test","deploymentInProgress":false,"repositoryWorkerRestart":"reverification-supported"}]}]}' ;;
  *'agent revision '*) printf '%s\\n' '{"id":"rev_test","namespaceId":"ns_test","agentId":"agt_test","harness":{"overrides":{},"configuration":{}}}' ;;
  *'agent deploy '*) printf '%s\\n' "$AGENT_DEPLOY_RESPONSE" ;;
  *'deployment-status'*) printf '%s\\n' '{"namespaceId":"ns_test","agentId":"agt_test","deploymentId":"rev_candidate","status":"succeeded"}' ;;
  *'agent get'*) printf '%s\\n' '{"activeRevisionId":"rev_candidate","configurationId":"cfg_test"}' ;;
  *'configuration get'*) printf '%s\\n' '{"id":"cfg_test","values":{}}' ;;
  *) printf '%s\\n' '{"id":"ins_upgrade_test","name":"Production"}' ;;
esac
`,
    { interpreter: "bash" },
  );

  // Preparation sees a deployed baseline; the common live reread sees a state
  // that must stop the attempt before another sensitive read or mutation.
  for (const [state, refusal] of [
    [
      "pending-upgrade",
      /Helm reports pending-upgrade; reconcile the interrupted client before recovery/u,
    ],
    ["failed", /the Helm release changed before this upgrade started/u],
  ] satisfies [string, RegExp][]) {
    await t.test(`current Helm status ${state} refuses before further reads`, async () => {
      const evidence = join(directory, `status-${state}`);
      await assert.rejects(
        execute(upgradeScript, upgradeArguments(evidence, ["controller"]), {
          cwd: repository,
          env: {
            ...environment,
            COMMAND_LOG: commandLog,
            CURRENT_HELM_EVIDENCE: evidence,
            CURRENT_HELM_STATE: state,
            OBSERVED_CONTROLLER_IMAGE: controllerImage,
          },
        }),
        refusal,
      );
      const status = parseJson(await readFile(join(evidence, "current-helm-status.json"), "utf8"));
      assertRecord(status);
      assertRecord(status.info);
      assert.equal(status.info.status, state);
      const commands = await readFile(commandLog, "utf8");
      const statusReads = commands.split("\n").filter((line) => line.startsWith("helm status "));
      assert.equal(statusReads.length, 2, "one preparation read and one live reread");
      assert.ok(statusReads.every((line) => line.endsWith(" --output json")));
      assert.match(
        await readFile(join(evidence, "before-helm-status.txt"), "utf8"),
        /NAME: oce\nNAMESPACE: openclaw-system\nSTATUS: deployed\nREVISION: 1\n$/u,
      );
      assert.match(
        commands,
        /helm status [^\n]* --output json\n$/u,
        "no values, Secret, or mutating command may follow the refused current status",
      );
      await rm(commandLog);
    });
  }

  // Helm may produce useful stdout before failing; verbose output must expose
  // that saved evidence without changing the native status or failure receipt.
  const helmFailureEvidence = join(directory, "helm-failure-evidence");
  // The failed attempt leaves its writers stopped. Later cases use separate state.
  const helmFailureLog = join(directory, "helm-failure-commands.log");
  await assert.rejects(
    execute(
      upgradeScript,
      [...upgradeArguments(helmFailureEvidence, ["controller"]), "--verbose"],
      {
        cwd: repository,
        env: {
          ...environment,
          COMMAND_LOG: helmFailureLog,
          HELM_UPGRADE_FAILURE: "1",
          OBSERVED_CONTROLLER_IMAGE: controllerImage,
        },
      },
    ),
    (error: unknown) => {
      const failure = processFailure(error);
      assert.equal(failure.code, 9, failure.stderr);
      assert.match(
        failure.stdout,
        /native patch output\nfixture-worker\t2\t0\nnative Helm failure output\n$/u,
      );
      return true;
    },
  );
  // The confirmed stop must survive a failed Helm submission with the attempt and writer binding.
  assert.deepEqual(
    parseJson(await readFile(join(helmFailureEvidence, "worker-stop-confirmed.json"), "utf8")),
    {
      attempt: createHash("sha256")
        .update(await readFile(join(helmFailureEvidence, "parameters.json")))
        .digest("hex"),
      uid: "fixture-worker",
      generation: 2,
    },
  );
  const [helmAttempt] = await readdir(join(helmFailureEvidence, "helm-attempts"));
  assert.ok(helmAttempt !== undefined);
  assert.equal(
    await readFile(
      join(helmFailureEvidence, "helm-attempts", helmAttempt, "helm-upgrade.txt"),
      "utf8",
    ),
    "native Helm failure output\n",
  );
  assert.equal(
    await readFile(join(helmFailureEvidence, "native-command-failures.tsv"), "utf8"),
    "helm-upgrade\trelease\t9\n",
  );
  await writeFile(protectedFiles.values, valuesDocument, { mode: 0o600 });
  await rm(helmFailureLog);

  // A controller release changes only the Helm-owned image. It must not replace
  // the Installation Secret or create Agent revisions; it checks active snapshots.
  const controllerEvidence = join(directory, "controller-evidence");
  const controllerOptions = {
    cwd: repository,
    env: {
      ...environment,
      COMMAND_LOG: commandLog,
      OBSERVED_CONTROLLER_IMAGE: controllerImage,
      TZ: "UTC+11",
    },
  };
  // The output uses whole seconds and UTC even when the caller uses a different time zone.
  const startedAt = Math.floor(Date.now() / 1_000) * 1_000;
  const controllerOnly = await execute(
    upgradeScript,
    upgradeArguments(controllerEvidence, ["controller"]),
    controllerOptions,
  );
  assert.match(controllerOnly.stdout, /no Agent deployments were requested/u);
  assert.doesNotMatch(controllerOnly.stdout, /native (patch|rollout|Helm) output/u);
  const finishedAt = Date.now();
  const timestampSuffix = / \[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\]$/u;
  const phases = controllerOnly.stderr
    .split("\n")
    .filter((line) => line.startsWith("Upgrade: "))
    .map((line) => {
      const timestamp = line.match(timestampSuffix)?.[1];
      assert.ok(timestamp, `expected a UTC timestamp on ${line}`);
      const emittedAt = Date.parse(timestamp);
      assert.ok(emittedAt >= startedAt && emittedAt <= finishedAt, line);
      return line.replace(timestampSuffix, "");
    });
  assert.deepEqual(phases, [
    "Upgrade: Preparing the upgrade.",
    "Upgrade: Checking the candidate release and startup.",
    "Upgrade: Reconciling prepared upgrade state.",
    "Upgrade: Checking and stopping OCC writers.",
    "Upgrade: Applying reviewed settings and the Helm release.",
    "Upgrade: Waiting for OCC recovery.",
    "Upgrade: Verifying upgrade completion.",
  ]);
  assert.equal(
    await readFile(join(controllerEvidence, "quiescence-api.txt"), "utf8"),
    "native patch output\n",
  );
  assert.equal(
    await readFile(join(controllerEvidence, "rollout-api.txt"), "utf8"),
    "native rollout output\n",
  );
  const controllerCommands = await readFile(commandLog, "utf8");
  assert.doesNotMatch(controllerCommands, /agent deploy|apply --filename/u);
  const commands = controllerCommands.trimEnd().split("\n");
  const submission = commands.findIndex(
    (line) => line.startsWith("helm upgrade ") && !line.includes("--dry-run"),
  );
  assert.ok(submission >= 0);
  const finalStatusReads = commands
    .slice(submission + 1)
    .filter((line) => line.startsWith("helm status "));
  assert.equal(finalStatusReads.length, 1);
  assert.match(finalStatusReads[0] ?? "", / --output json$/u);
  assert.equal(
    await readFile(join(controllerEvidence, "after-helm-status.txt"), "utf8"),
    "Summary from after-helm-status.json\nNAME: oce\nNAMESPACE: openclaw-system\nSTATUS: deployed\nREVISION: 2\n",
  );
  assert.equal(await readFile(protectedFiles.installation, "utf8"), installationDocument);
  await assertCompletedRunCannotResume(controllerEvidence, ["controller"], controllerOptions);
  await rm(commandLog);

  // Kubernetes readiness does not cover OpenClaw's own state and configuration
  // diagnostics. A replacement gateway with a Doctor error must fail the release.
  await assert.rejects(
    execute(
      upgradeScript,
      upgradeArguments(join(directory, "doctor-failure-evidence"), ["runtime"]),
      {
        cwd: repository,
        env: {
          ...environment,
          COMMAND_LOG: commandLog,
          DOCTOR_FAILURE: "1",
          OBSERVED_CONTROLLER_IMAGE: baselineControllerImage,
          READINESS_COUNTER: readinessCounter,
          RUNTIME_COUNT_COUNTER: runtimeCountCounter,
        },
      },
    ),
    /OpenClaw Doctor failed for at least one replacement gateway/u,
  );
  await assert.rejects(readFile(join(directory, "doctor-failure-evidence", "completed")), {
    code: "ENOENT",
  });
  await writeFile(protectedFiles.values, valuesDocument, { mode: 0o600 });
  await writeFile(protectedFiles.installation, installationDocument, { mode: 0o600 });
  await writeFile(liveValues, valuesDocument, { mode: 0o600 });
  await rm(commandLog, { force: true });
  await rm(readinessCounter, { force: true });
  await rm(runtimeCountCounter, { force: true });

  const lastDispatchEntry = (journal: Buffer): unknown => {
    const line = journal.toString().trimEnd().split("\n").at(-1);
    assert.ok(line !== undefined);
    return parseJson(line);
  };
  for (const [name, response] of [
    ["malformed", '{"id":'],
    ["multiple", `${deployResponse}\n{"id":"rev_other"}`],
  ]) {
    await t.test(`${name} deploy response leaves the dispatch pending`, async () => {
      const evidence = join(directory, `${name}-response-evidence`);
      const log = join(directory, `${name}-commands.log`);
      const args = upgradeArguments(evidence, ["runtime"]);
      const options = {
        cwd: repository,
        env: {
          ...environment,
          AGENT_DEPLOY_RESPONSE: response,
          COMMAND_LOG: log,
          OBSERVED_CONTROLLER_IMAGE: baselineControllerImage,
          READINESS_COUNTER: join(directory, `${name}-readiness-counter`),
          RUNTIME_COUNT_COUNTER: join(directory, `${name}-runtime-count-counter`),
        },
      };
      await assert.rejects(execute(upgradeScript, args, options), /deployment outcome is unknown/u);
      const journalPath = evidence + ".dispatch-state";
      const journal = await readFile(journalPath);
      assert.deepEqual(lastDispatchEntry(journal), ["send", "ns_test", "agt_test"]);
      const calls = await readFile(log, "utf8");
      assert.equal(
        calls.match(/^occ .* agent deploy agt_test --retain-harness-overrides rev_test$/gmu)
          ?.length,
        1,
      );

      // An untrusted response cannot authorize another deployment on resume.
      await assert.rejects(
        execute(upgradeScript, [...args, "--resume"], options),
        /unknown deployment outcome/u,
      );
      assert.deepEqual(await readFile(journalPath), journal);
      assert.equal(await readFile(log, "utf8"), calls);
    });
  }

  // Durable deployment completion can precede Kubernetes readiness. The
  // command must observe a ready revision before reporting fleet success.
  const readyEvidence = join(directory, "ready-evidence");
  const runtimeOptions = {
    cwd: repository,
    env: {
      ...environment,
      COMMAND_LOG: commandLog,
      OBSERVED_CONTROLLER_IMAGE: baselineControllerImage,
      READINESS_COUNTER: readinessCounter,
      RUNTIME_COUNT_COUNTER: runtimeCountCounter,
    },
  };
  const completed = await execute(
    upgradeScript,
    [...upgradeArguments(readyEvidence, ["runtime"]), "--verbose"],
    runtimeOptions,
  );
  assert.match(
    completed.stdout,
    /runtime image; controller image remained unchanged and 1 running Agents selected new revisions/u,
  );
  assert.match(completed.stdout, /native patch output/u);
  assert.match(completed.stdout, /native rollout output/u);
  assert.match(completed.stdout, /native Helm output/u);
  assert.match(completed.stderr, /Upgrade: Reconciling and deploying Agent revisions\./u);
  assert.deepEqual(
    completed.stderr
      .split("\n")
      .filter((line) => /^Upgrade: (Waiting for Agent|Starting OpenClaw Doctor)/u.test(line))
      .map((line) => line.replace(timestampSuffix, "")),
    [
      "Upgrade: Waiting for Agent revisions and Pods to become ready.",
      "Upgrade: Starting OpenClaw Doctor checks for Agent 1 of 1.",
    ],
  );
  assert.deepEqual(lastDispatchEntry(await readFile(readyEvidence + ".dispatch-state")), [
    "accept",
    "ns_test",
    "agt_test",
    "rev_candidate",
  ]);
  // This stand-in kubectl serves no cgroup files, so Doctor runs without the free-memory gate.
  assert.match(completed.stderr, /running OpenClaw Doctor without checking its free memory/u);
  assert.equal((await readFile(readinessCounter, "utf8")).trim(), "2");
  assert.equal((await readFile(runtimeCountCounter, "utf8")).trim(), "3");
  assert.match(
    await readFile(commandLog, "utf8"),
    /exec gateway-test --container gateway -- env NODE_OPTIONS=--max-old-space-size=384 node \/app\/openclaw\.mjs doctor --lint --json --severity-min error/u,
  );
  const journal = await readFile(readyEvidence + ".dispatch-state");
  await assertCompletedRunCannotResume(readyEvidence, ["runtime"], runtimeOptions);
  assert.deepEqual(await readFile(readyEvidence + ".dispatch-state"), journal);

  async function resetLiveUpgradeInputs() {
    await writeFile(protectedFiles.values, valuesDocument, { mode: 0o600 });
    await writeFile(protectedFiles.installation, installationDocument, { mode: 0o600 });
    await writeFile(liveValues, valuesDocument, { mode: 0o600 });
    await writeFile(liveInstallation, installationDocument, { mode: 0o600 });
    await rm(commandLog, { force: true });
    await rm(`${liveValues}.helm-status-count`, { force: true });
    await rm(`${liveValues}.helm-submission-count`, { force: true });
  }

  // Helm v4 includes live info.resources in `helm status`. Quiescing API and
  // worker to zero replicas changes only that field, so the drift guard must
  // ignore it instead of refusing its own writes.
  await t.test("Helm drift guard ignores live resources changed by quiescence", async () => {
    await resetLiveUpgradeInputs();
    const evidence = join(directory, "resource-drift-evidence");
    await execute(upgradeScript, upgradeArguments(evidence, ["controller"]), {
      cwd: repository,
      env: {
        ...environment,
        COMMAND_LOG: commandLog,
        HELM_LIVE_RESOURCES: "1",
        OBSERVED_CONTROLLER_IMAGE: controllerImage,
      },
    });
    const current = parseJson(await readFile(join(evidence, "current-helm-status.json"), "utf8"));
    const submitted = parseJson(
      await readFile(join(evidence, "before-helm-submission.json"), "utf8"),
    );
    assertRecord(current);
    assertRecord(current.info);
    assertRecord(submitted);
    assertRecord(submitted.info);
    assert.notDeepEqual(
      current.info.resources,
      submitted.info.resources,
      "the fixture must change live resources between the snapshot and the guard",
    );
    assert.ok(
      (await readFile(commandLog, "utf8"))
        .split("\n")
        .some((line) => line.startsWith("helm upgrade ") && !line.includes("--dry-run")),
      "an ignored resource-only difference must reach the Helm submission",
    );
  });

  // A real release-field difference must stop before any candidate write. The
  // Installation Secret switch is the first cluster mutation after quiescence.
  await t.test("a refused Helm drift check leaves the Installation Secret unswitched", async () => {
    await resetLiveUpgradeInputs();
    const candidateInstallation = join(directory, "candidate-installation-plugin-array.json");
    await writeFile(
      candidateInstallation,
      JSON.stringify({
        drivers: {
          compute: {
            configuration: {
              images: { agent: baselineRuntimeImage, gateway: baselineRuntimeImage },
            },
          },
          plugin: [{ id: "codex-plugin", configuration: { catalogSource: "hosted" } }],
        },
      }),
      { mode: 0o600 },
    );
    const evidence = join(directory, "secret-order-evidence");
    await assert.rejects(
      execute(
        upgradeScript,
        [
          ...upgradeArguments(evidence, ["controller"]),
          "--candidate-installation",
          candidateInstallation,
        ],
        {
          cwd: repository,
          env: {
            ...environment,
            COMMAND_LOG: commandLog,
            HELM_SUBMISSION_DRIFT: "1",
            OBSERVED_CONTROLLER_IMAGE: controllerImage,
          },
        },
      ),
      /the Helm release changed before submission; API and worker remain stopped; this attempt made no candidate writes/u,
    );
    const commands = await readFile(commandLog, "utf8");
    assert.doesNotMatch(commands, / replace --filename -/u);
    assert.ok(
      !commands
        .split("\n")
        .some((line) => line.startsWith("helm upgrade ") && !line.includes("--dry-run")),
      "a refused drift check must not submit the Helm release",
    );
    assert.equal(await readFile(protectedFiles.installation, "utf8"), installationDocument);
    assert.equal(await readFile(protectedFiles.values, "utf8"), valuesDocument);
    await assert.rejects(readFile(join(evidence, "installation-secret-apply.txt")), {
      code: "ENOENT",
    });
  });
});

// Argument validation precedes file and cluster access. Keep the kubeconfig
// absent so an accepted argument reaches a distinct, observable refusal.
function validationArguments(directory: string, revision = sourceRevision) {
  return [
    "--kubeconfig",
    join(directory, "kubeconfig"),
    "--context",
    "fixture",
    "--namespace",
    "openclaw-system",
    "--release",
    "oce",
    "--values",
    join(directory, "values"),
    "--installation",
    join(directory, "installation"),
    "--source-revision",
    revision,
    "--evidence-dir",
    join(directory, "evidence"),
  ];
}

// Exercise the real entrypoint and Git checkout; cluster tools only record an
// unexpected call. Missing private inputs make the next local boundary explicit.
test("production image upgrades bind the source revision before private inputs", async (t) => {
  const differentRevision = (sourceRevision[0] === "a" ? "b" : "a") + sourceRevision.slice(1);
  for (const [scenario, revision, expected] of [
    ["matching", sourceRevision, /kubeconfig must be a readable regular file/u],
    ["mismatched", differentRevision, /checkout commit does not match --source-revision/u],
    ["unavailable", sourceRevision, /could not verify the checkout commit/u],
    ["nested", sourceRevision, /could not verify the checkout commit/u],
    ["inherited-git-dir", sourceRevision, /could not verify the checkout commit/u],
    ["inherited-common-dir", sourceRevision, /kubeconfig must be a readable regular file/u],
    ["standalone", null, /--controller-image must be an approved immutable/u],
    ["linked", null, /--controller-image must be an approved immutable/u],
    ["external-core-worktree", null, /could not verify the checkout commit/u],
    ["external-git-work-tree", null, /could not verify the checkout commit/u],
  ] satisfies [string, string | null, RegExp][]) {
    await t.test(scenario, async (t) => {
      const directory = await temporaryDirectory(t, "occ-upgrade-source-");
      const bin = join(directory, "bin");
      const log = join(directory, "cluster-calls");
      await mkdir(bin);
      for (const command of ["kubectl", "helm"]) {
        await writeCommand(bin, command, "exit 97\n", { log });
      }
      const env: NodeJS.ProcessEnv = { PATH: `${bin}:${dirname(process.execPath)}:/bin:/usr/bin` };
      let cwd = repository;
      if (scenario === "unavailable" || scenario === "inherited-git-dir") {
        cwd = directory;
      } else if (scenario === "nested") {
        cwd = join(repository, "tests");
      }
      // Ambient Git metadata must neither supply a missing checkout nor redirect
      // the current checkout's common directory away from its own gitfile.
      if (scenario === "inherited-git-dir") {
        env.GIT_DIR = join(repository, ".git");
      } else if (scenario === "inherited-common-dir") {
        env.GIT_COMMON_DIR = join(directory, "missing-common-dir");
      }
      let selectedRevision = revision;
      if (selectedRevision === null) {
        // Real Git metadata can name the right commit but a different worktree.
        // Keep repositories and identities local to this disposable fixture.
        const standalone = join(directory, "standalone");
        const external = join(directory, "external");
        const gitEnvironment = {
          ...env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        };
        await execute("git", ["init", standalone], { env: gitEnvironment });
        const git = (args: string[]) =>
          execute("git", args, { cwd: standalone, env: gitEnvironment });
        const chart = join(standalone, "deploy/helm/openclaw-enterprise");
        await mkdir(chart, { recursive: true });
        await writeFile(
          join(chart, "Chart.yaml"),
          "apiVersion: v2\nname: fixture\nversion: 0.1.0\n",
        );
        await git(["add", "deploy/helm/openclaw-enterprise/Chart.yaml"]);
        await git([
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Fixture",
        ]);
        selectedRevision = (await git(["rev-parse", "HEAD"])).stdout.trim();
        cwd = standalone;
        if (scenario === "linked") {
          await git(["worktree", "add", "--detach", external, "HEAD"]);
          cwd = external;
        } else if (scenario === "external-core-worktree") {
          await mkdir(external);
          await git(["config", "core.worktree", external]);
        } else if (scenario === "external-git-work-tree") {
          await mkdir(external);
          env.GIT_WORK_TREE = external;
        }
      }
      // Prove both guards are reachable, then clear their setup call receipts.
      for (const command of ["kubectl", "helm"]) {
        await assert.rejects(execute(command, [], { env }), { code: 97 });
      }
      await rm(log);
      await assert.rejects(
        execute(
          upgradeScript,
          [
            ...validationArguments(directory, selectedRevision),
            "--controller-image",
            // A bad image gives synthetic checkouts a boundary before helper/input access.
            revision === null
              ? "invalid"
              : `registry.example.invalid/controller@sha256:${"a".repeat(64)}`,
          ],
          { cwd, env },
        ),
        (error: unknown) => {
          const failure = processFailure(error);
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, expected);
          return true;
        },
      );
      await assert.rejects(readFile(log), { code: "ENOENT" });
      await assert.rejects(readFile(join(directory, "evidence")), {
        code: "ENOENT",
      });
    });
  }
});

test("production image upgrades refuse uppercase repository paths and bad digests before touching the cluster", async (t) => {
  const directory = await temporaryDirectory(t, "occ-production-upgrade-digest-");
  const required = validationArguments(directory);
  // Kubernetes rejects uppercase digest hex as InvalidImageName, so each image
  // flag must refuse it instead of failing later in a rollout. A digest is
  // exactly 64 hex characters.
  for (const [flag, repositoryName, digest] of [
    ["--controller-image", "controller", "A".repeat(64)],
    ["--broker-image", "repository-credentials", "A".repeat(64)],
    ["--runtime-image", "runtime", "A".repeat(64)],
    ["--controller-image", "controller", "a".repeat(63)],
    ["--controller-image", "controller", "a".repeat(65)],
  ] satisfies [string, string, string][]) {
    await assert.rejects(
      execute(
        upgradeScript,
        [...required, flag, `registry.example.invalid/${repositoryName}@sha256:${digest}`],
        { cwd: repository },
      ),
      (error: unknown) => {
        const failure = processFailure(error);
        assert.match(
          failure.stderr,
          new RegExp(`${flag} must be an approved immutable SHA-256 image reference`, "u"),
        );
        return true;
      },
    );
  }
  // Kubernetes also rejects an uppercase repository path; only the registry host and the tag
  // may use uppercase, as in the chart and profile preflight.
  for (const [flag, image] of [
    ["--controller-image", "registry.example.invalid/Controller"],
    ["--broker-image", "registry.example.invalid:5000/team/Repository-credentials:release_1"],
    ["--runtime-image", "Runtime"],
  ] satisfies [string, string][]) {
    await assert.rejects(
      execute(upgradeScript, [...required, flag, `${image}@sha256:${"a".repeat(64)}`], {
        cwd: repository,
      }),
      (error: unknown) => {
        const failure = processFailure(error);
        assert.match(
          failure.stderr,
          new RegExp(`${flag} repository path must be lowercase`, "u"),
          image,
        );
        return true;
      },
    );
  }
});

// Each image flag takes exactly the references Kubernetes can pull with a lowercase SHA-256
// digest, as profile preflight, the chart and Compute do. Image flags are checked before any
// file access, so an accepted reference gets as far as the missing kubeconfig.
test("production image upgrades give image references Kubernetes' verdict", async (t) => {
  const directory = await temporaryDirectory(t, "occ-production-upgrade-references-");
  const kubeconfig = join(directory, "kubeconfig");
  const required = validationArguments(directory);
  const flags = ["--controller-image", "--broker-image", "--runtime-image"];
  for (const [index, [label, reference, problem]] of imageReferenceCases.entries()) {
    // Rotate the flag so every flag sees every kind of reference across the table.
    const flag = flags[index % flags.length];
    assert.ok(flag !== undefined);
    assert.ok(typeof reference === "string");
    await assert.rejects(
      execute(upgradeScript, [...required, flag, reference], { cwd: repository }),
      (error: unknown) => {
        const failure = processFailure(error);
        if (immutableImageAccepted(reference, problem)) {
          assert.doesNotMatch(failure.stderr, new RegExp(flag, "u"), `${flag} ${label}`);
          assert.match(failure.stderr, new RegExp(kubeconfig, "u"), `${flag} ${label}`);
        } else {
          assert.match(
            failure.stderr,
            new RegExp(
              problem === "uppercase-repository" && /@sha256:[a-f0-9]{64}$/u.test(reference)
                ? `${flag} repository path must be lowercase`
                : `${flag} must be an approved immutable SHA-256 image reference`,
              "u",
            ),
            `${flag} ${label}`,
          );
        }
        return true;
      },
    );
  }
});

test("production image upgrades refuse non-ASCII inputs under a UTF-8 locale", async (t) => {
  const directory = await temporaryDirectory(t, "occ-production-upgrade-locale-");
  const locale = await rangeWideningLocale();
  if (!locale) {
    t.skip("en_US.UTF-8 is not installed; other locales do not widen bash ranges");
    return;
  }
  const options = { cwd: repository, env: { ...process.env, LANG: locale, LC_ALL: locale } };
  const argumentsFor = ({
    revision,
    timeout = "60",
    controllerImage = `registry.example.invalid/controller@sha256:${"a".repeat(64)}`,
  }: {
    revision?: string;
    timeout?: string;
    controllerImage?: string;
  }) => [
    ...validationArguments(directory, revision),
    "--timeout-seconds",
    timeout,
    "--controller-image",
    controllerImage,
  ];
  for (const [overrides, message] of [
    [{ revision: "é".repeat(40) }, /--source-revision must be a full lowercase Git commit SHA/u],
    [{ timeout: "٣" }, /--timeout-seconds must be positive/u],
    [
      { controllerImage: `registry.example.invalid/contrôleur@sha256:${"a".repeat(64)}` },
      /--controller-image must be an approved immutable SHA-256 image reference/u,
    ],
    [
      { controllerImage: `registry.example.invalid/controller@sha256:${"é".repeat(64)}` },
      /--controller-image must be an approved immutable SHA-256 image reference/u,
    ],
  ] satisfies [Parameters<typeof argumentsFor>[0], RegExp][]) {
    await assert.rejects(
      execute(upgradeScript, argumentsFor(overrides), options),
      (error: unknown) => {
        const failure = processFailure(error);
        assert.match(failure.stderr, message);
        return true;
      },
    );
  }
});

test("manual baseline comparison preserves mapping semantics and contains parser failures", async (t) => {
  const directory = await temporaryDirectory(t, "occ-baseline-compare-");
  const bin = join(directory, "bin");
  await mkdir(bin);
  const protectedFile = join(directory, "protected.yaml");
  const observedFile = join(directory, "observed.yaml");
  const compareScript = join(repository, "scripts/compare-upgrade-baseline");

  // Feed JSON-compatible YAML to real jq and simulate a parser that fails after
  // writing a valid document. The wrapper also checks its environment.
  await writeCommand(
    bin,
    "yq",
    `
[[ "\${protected-} \${observed-}" != *synthetic-private* ]] || exit 48
jq . "\${@: -1}" || exit $?
if [[ "\${PARTIAL_FAILURE:-}" == yes ]]; then
  echo 'synthetic-private parser excerpt' >&2
  exit 47
fi
`,
    { interpreter: "bash" },
  );
  // The fixture strips inherited shell options. Exercise allexport and nocasematch explicitly.
  const bashOptions = ["--noprofile", "--norc", "-a", "-O", "nocasematch"];
  for (const [left, right, status, partial] of [
    ['{"value":"synthetic-private","n":1}', '{"n":1,"value":"synthetic-private"}', 0],
    ['{"value":"synthetic-private-A"}', '{"value":"synthetic-private-a"}', 1],
    ['{"n":1}', '{"n":2}', 1],
    ["{}", "{}", 0],
    ['{"n":true}', '{"n":"true"}', 1],
    ['{"n":[1,2]}', '{"n":[2,1]}', 1],
    ["", "{}", 2],
    ["{} {}", "", 2],
    ["[]", "[]", 2],
    ['{"value":"synthetic-private"', "{}", 2],
    ["{}", '{"value":"synthetic-private"', 2],
    ["{}", "{}", 2, "yes"],
  ] satisfies [string, string, number, string?][]) {
    await writeFile(protectedFile, left);
    await writeFile(observedFile, right);
    const result = await execute(
      "bash",
      [...bashOptions, compareScript, protectedFile, observedFile],
      {
        cwd: repository,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          protected: "",
          observed: "",
          PARTIAL_FAILURE: partial ?? "",
        },
      },
    ).then((result) => ({ ...result, code: 0 }), processFailure);
    assert.equal(result.code, status);
    assert.equal(result.stdout, status === 0 ? "Configurations match.\n" : "");
    if (status === 1) {
      assert.match(result.stderr, /^Configurations differ:/u);
    }
    assert.doesNotMatch(result.stderr, /synthetic-private/);
  }
});

test("upgrade fixture subprocesses ignore ambient shell startup hooks", async (t) => {
  const directory = await temporaryDirectory(t, "occ-upgrade-shell-environment-");
  const marker = join(directory, "startup-ran");
  const hook = join(directory, "startup.sh");
  await writeFile(hook, 'printf "hook\\n" >> "$STARTUP_MARKER"\nexport KUBECONFIG=overridden\n');
  const command = await writeCommand(
    directory,
    "fixture-command",
    `
[[ -z "\${ENV+x}" ]] || { echo 'ENV reached the fixture' >&2; exit 48; }
if shopt -q extglob; then
  echo 'extglob reached the fixture' >&2
  exit 49
fi
printf '%s\\n' "$KUBECONFIG"
`,
    {
      interpreter: "bash",
    },
  );
  const launcher = await writeCommand(directory, "launcher", '"$FIXTURE_COMMAND"', {
    interpreter: "bash",
  });
  // Both the launcher and nested fake command are real Bash processes. Startup
  // hooks must not run before their bodies or override the fixture's selected input.
  const env = {
    PATH: "/usr/bin:/bin",
    BASH_ENV: hook,
    ENV: hook,
    SHELLOPTS: "xtrace",
    BASHOPTS: "extglob",
    STARTUP_MARKER: marker,
    FIXTURE_COMMAND: command,
    KUBECONFIG: "selected-fixture-config",
  };
  const result = await execute(launcher, [], { env });
  assert.equal(result.stdout, "selected-fixture-config\n");
  assert.equal(result.stderr, "");
  await assert.rejects(stat(marker), { code: "ENOENT" });
  assert.equal(env.BASH_ENV, hook, "child isolation must not mutate the caller's environment");
});
