import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { runLauncher } from "./k3d-launcher-fixture.ts";

const execute = promisify(execFile);

export function registerLauncherStateCases() {
  test("k3d get prints one selected demo or cluster value without preparing resources", async (context) => {
    assert.equal(
      await runLauncher(context, "docker", ["get", "kubeconfig"]),
      "/private/demo/kubeconfig\n",
    );
    assert.equal(
      await runLauncher(context, "docker", ["get", "occ-console"]),
      "http://127.0.0.1:18889/console/agents?namespace=demo\n",
    );
    assert.equal(
      await runLauncher(context, "docker", ["get", "openclaw-control-ui"]),
      "http://127.0.0.1:18888/\n",
    );
  });

  test("k3d get reports an unavailable field without printing incomplete demo state", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["get", "agent-id"], {
        demoContents: '{"agentId":"agt_demo","gatewayPassword":"synthetic-marker"',
      }),
      { code: 1, stdout: "", stderr: "k3d: demo field 'agent-id' is unavailable\n" },
    );
  });

  test("k3d copy sends sensitive values only to the clipboard", async (context) => {
    const password = await runLauncher(context, "docker", ["copy", "occ-password"]);
    assert.equal(password.stdout, "Copied occ-password to the clipboard.\n");
    assert.equal(password.clipboard, "development-password");
    assert.doesNotMatch(password.stdout, /development-password/);

    const gatewayPassword = await runLauncher(context, "docker", ["copy", "openclaw-password"]);
    assert.equal(gatewayPassword.stdout, "Copied openclaw-password to the clipboard.\n");
    assert.equal(gatewayPassword.clipboard, "gateway-development-password");
    assert.doesNotMatch(gatewayPassword.stdout, /gateway-development-password/);
  });

  for (const [reason, demoContents] of [
    ["stale", JSON.stringify({ processId: "999999999", consolePassword: "stale" })],
    ["starting", JSON.stringify({ processId: String(process.pid) })],
    ["malformed", '{"gatewayPassword":"synthetic-marker"'],
  ] as const) {
    test(`k3d copy leaves the clipboard untouched for a ${reason} demo`, async (context) => {
      await assert.rejects(
        runLauncher(context, "docker", ["copy", "occ-password"], { demoContents }),
        {
          code: 1,
          stdout: "",
          stderr:
            "k3d: demo password is unavailable; start ./scripts/k3d and wait for it to report readiness\nk3d: demo field 'occ-password' could not be copied\n",
        },
      );
    });
  }

  test("k3d copy propagates a clipboard failure after reading the password", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["copy", "occ-password"], { clipboardFails: true }),
      { code: 1, stdout: "", stderr: "k3d: demo field 'occ-password' could not be copied\n" },
    );
  });

  test("k3d copy reads an explicitly selected password exactly", async (context) => {
    const value = "development-☃\0password\n\n";
    const demoContents = JSON.stringify({ processId: String(process.pid), consolePassword: value });
    const byHarness = await runLauncher(
      context,
      "docker",
      ["copy", "occ-password", "--harness", "codex"],
      {
        demoContents,
        ambiguousDemo: true,
      },
    );
    assert.equal(byHarness.clipboard, value);
    const byDirectory = await runLauncher(context, "docker", ["copy", "occ-password"], {
      demoContents,
      stateDirOverride: await temporaryDirectory(context, "oce-k3d-copy-"),
    });
    assert.equal(byDirectory.clipboard, value);
  });

  test("k3d copy enforces PID liveness even with --harness or OCC_K3D_STATE_DIR", async (context) => {
    const staleDemo = JSON.stringify({ processId: "999999999", consolePassword: "stale-secret" });
    const expected = {
      code: 1,
      stdout: "",
      stderr:
        "k3d: demo password is unavailable; start ./scripts/k3d and wait for it to report readiness\nk3d: demo field 'occ-password' could not be copied\n",
    };
    await assert.rejects(
      runLauncher(context, "docker", ["copy", "occ-password", "--harness", "codex"], {
        demoContents: staleDemo,
        ambiguousDemo: true,
      }),
      expected,
    );
    await assert.rejects(
      runLauncher(context, "docker", ["copy", "occ-password"], {
        demoContents: staleDemo,
        stateDirOverride: await temporaryDirectory(context, "oce-k3d-copy-stale-"),
      }),
      expected,
    );
  });

  test("k3d password copy discovers an active native OpenClaw demo without a Harness flag", async (context) => {
    const gatewayPassword = await runLauncher(context, "docker", ["copy", "openclaw-password"], {
      preparedHarness: "openclaw",
    });
    assert.equal(gatewayPassword.stdout, "Copied openclaw-password to the clipboard.\n");
    assert.equal(gatewayPassword.clipboard, "gateway-development-password");

    const consolePassword = await runLauncher(context, "docker", ["copy", "occ-password"], {
      preparedHarness: "openclaw",
    });
    assert.equal(consolePassword.stdout, "Copied occ-password to the clipboard.\n");
    assert.equal(consolePassword.clipboard, "development-password");
  });

  test("k3d copy requires a Harness flag when multiple demos are active", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["copy", "occ-password"], { ambiguousDemo: true }),
      {
        code: 1,
        stdout: "",
        stderr:
          "k3d: multiple active k3d demos have passwords; pass --harness codex or --harness openclaw\nk3d: demo field 'occ-password' could not be copied\n",
      },
    );
  });

  test("k3d copy supports a Linux Wayland clipboard", async (context) => {
    const password = await runLauncher(context, "docker", ["copy", "occ-password"], {
      platform: "Linux",
      clipboardCommand: "wl-copy",
    });
    assert.equal(password.stdout, "Copied occ-password to the clipboard.\n");
    assert.equal(password.clipboard, "development-password");
  });

  test("k3d get rejects sensitive fields", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["get", "occ-password"]),
      /unknown field 'occ-password'/,
    );
  });

  test("k3d info reports local state and non-secret connection values", async (context) => {
    const output = await runLauncher(context, "docker", ["info"]);
    assert.match(output, /^k3d$/m);
    assert.match(output, /Engine:\s+Docker/);
    assert.match(output, /Prepared state:\s+ready/);
    assert.match(output, /Demo:\s+ready/);
    assert.match(output, /^OpenClaw$/m);
    assert.match(output, /^OpenClaw Control Plane \(OCC\)$/m);
    assert.match(output, /^Kubernetes$/m);
    assert.match(output, /^Outside Kubernetes$/m);
    assert.match(output, /Control UI:\s+http:\/\/127\.0\.0\.1:18888\//);
    assert.match(output, /Console:\s+http:\/\/127\.0\.0\.1:18889\//);
    assert.match(output, /Username:\s+admin@openclaw\.local/);
    assert.match(output, /Namespace:\s+demo-namespace/);
    assert.match(output, /Kubeconfig:\s+\/private\/demo\/kubeconfig/);
    assert.match(output, /Demo coordinator, worker, and port-forwards:\s+running \(PID \d+\)/);
    assert.match(output, /PostgreSQL container:\s+openclaw_ci_pg_test-postgres-1 \(Up 1 minute/);
    assert.match(output, /k3d containers:\s+k3d-openclaw-k8s-test-server-0 \(Up 1 minute\)/);
    assert.match(output, /\.\/scripts\/k3d copy openclaw-password/);
    assert.match(output, /\.\/scripts\/k3d copy occ-password/);
    assert.doesNotMatch(output, /development-password|gateway-development-password/);
  });

  test("k3d info reports stale demo state instead of ready for a dead PID or corrupt demo JSON", async (context) => {
    const deadDemoOutput = await runLauncher(context, "docker", ["info"], {
      demoContents: JSON.stringify({
        consolePassword: "stale-console-password",
        consoleUrl: "http://127.0.0.1:18889/console",
        controlUiUrl: "http://127.0.0.1:18888/",
        gatewayPassword: "stale-gateway-password",
        agentId: "agt_stale",
        namespace: "stale-namespace",
        namespaceId: "ns_stale",
        consoleUsername: "admin@openclaw.local",
        processId: "999999999",
      }),
    });
    assert.doesNotMatch(deadDemoOutput, /Demo:\s+ready/);
    assert.match(deadDemoOutput, /Demo:\s+stale \(stopped\)/);
    assert.match(deadDemoOutput, /Control UI:\s+not available/);
    assert.match(deadDemoOutput, /Console:\s+not available/);
    assert.match(deadDemoOutput, /stale PID 999999999/);
    assert.doesNotMatch(deadDemoOutput, /stale-console-password|stale-gateway-password/);

    const corruptDemoOutput = await runLauncher(context, "docker", ["info"], {
      demoContents: '{"controlUiUrl":"http://127.0.0.1:18888/","gatewayPassword":"secret-marker"',
    });
    assert.doesNotMatch(corruptDemoOutput, /Demo:\s+ready/);
    assert.match(corruptDemoOutput, /Demo:\s+stale \(stopped\)/);
    assert.match(corruptDemoOutput, /status unavailable; restart the demo/);
    assert.doesNotMatch(corruptDemoOutput, /secret-marker/);
  });

  test("k3d info reports incomplete cleanly for missing or corrupt prepared state without stack traces", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-info-incomplete-");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeCommand(
      bin,
      "docker",
      `if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
if [ "$1" = ps ]; then exit 0; fi
exit 1
`,
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);

    for (const [label, files] of [
      ["env without state.json", { env: "OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/k\n" }],
      [
        "corrupt state.json with ready marker",
        {
          "state.json": '{"version": 1, "resources": [',
          env: "OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/k\nOCC_TEST_KUBERNETES_CONTEXT=k3d-x\n",
          ready: "",
        },
      ],
      [
        "null state.json with ready marker",
        {
          "state.json": "null\n",
          env: "OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/k\nOCC_TEST_KUBERNETES_CONTEXT=k3d-x\n",
          ready: "",
        },
      ],
      [
        "invalid env assignment with ready marker",
        {
          "state.json": '{"version": 1, "resources": []}\n',
          env: "NOT A VALID ASSIGNMENT\n",
          ready: "",
        },
      ],
    ] as const) {
      await context.test(label, async () => {
        const stateDir = await temporaryDirectory(context, "oce-k3d-info-state-");
        for (const [name, content] of Object.entries(files)) {
          await writeFile(join(stateDir, name), content);
        }
        const { stdout, stderr } = await execute("scripts/k3d", ["info"], {
          env: {
            ...process.env,
            DOCKER_HOST: "",
            OCC_K3D_CONTAINER_ENGINE: "docker",
            OCC_K3D_PODMAN_SOCKET: "",
            OCC_K3D_STATE_DIR: stateDir,
            PATH: `${bin}:/usr/bin:/bin`,
          },
        });
        assert.equal(stderr, "");
        assert.match(stdout, /Prepared state:\s+incomplete/);
        assert.match(stdout, /Kubeconfig:\s+not available/);
        assert.match(stdout, /Context:\s+not available/);
        assert.doesNotMatch(stdout + stderr, /SyntaxError|TypeError|at Object\.|node:internal/);
      });
    }

    await context.test(
      "refuses a valid journal recorded for another container endpoint",
      async () => {
        const stateDir = await temporaryDirectory(context, "oce-k3d-info-foreign-");
        await writeFile(
          join(stateDir, "state.json"),
          JSON.stringify({
            version: 1,
            lane: "dedicated-codex",
            repositoryRoot: process.cwd(),
            containerEndpoint: "podman:unix:///run/user/1000/podman/podman.sock",
            prefix: "openclaw-ci-foreign",
            resources: [
              {
                kind: "compose-postgres",
                name: "openclaw_ci_pg_foreign",
                owner: "openclaw-ci-foreign",
                status: "ready",
              },
              {
                kind: "k3d-cluster",
                name: "openclaw-k8s-foreign",
                owner: "openclaw-ci-foreign",
                status: "ready",
              },
            ],
          }),
        );
        await writeFile(
          join(stateDir, "env"),
          "OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/foreign-kubeconfig\nOCC_TEST_KUBERNETES_CONTEXT=k3d-openclaw-k8s-foreign\n",
        );
        await writeFile(join(stateDir, "ready"), "");
        await assert.rejects(
          execute("scripts/k3d", ["info"], {
            env: {
              ...process.env,
              DOCKER_HOST: "",
              OCC_K3D_CONTAINER_ENGINE: "docker",
              OCC_K3D_PODMAN_SOCKET: "",
              OCC_K3D_STATE_DIR: stateDir,
              PATH: `${bin}:/usr/bin:/bin`,
            },
          }),
          {
            code: 1,
            stderr:
              /prepared state belongs to the podman:unix:\/\/\/run\/user\/1000\/podman\/podman\.sock container endpoint/,
          },
        );
      },
    );
  });
}
