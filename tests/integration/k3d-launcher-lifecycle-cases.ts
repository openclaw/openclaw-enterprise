import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { commandCalls, writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { preparedState, repositoryRoot, runLauncher } from "./k3d-launcher-fixture.ts";

export function registerLauncherLifecycleCases() {
  test("macOS refuses another Podman endpoint before reporting or removing its state", async (context) => {
    const foreign = "unix:///fixture/other-podman.sock";
    await assert.rejects(
      runLauncher(context, "podman", ["info"], {
        podmanHost: "forwarded",
        stateContainerEndpoint: foreign,
      }),
      /prepared state belongs to the .* container endpoint/,
    );
    for (const stateContainerEndpoint of [foreign, null]) {
      for (const action of ["down", "reset"] as const) {
        const dir = await temporaryDirectory(context, "oce-k3d-forwarded-state-");
        await assert.rejects(
          runLauncher(context, "podman", [action], {
            podmanHost: "forwarded",
            stateDirOverride: dir,
            stateContainerEndpoint,
            staleDemo: true,
          }),
          stateContainerEndpoint === null
            ? /prepared state does not record the container endpoint/
            : /prepared state belongs to the .* container endpoint/,
        );
        assert.equal(
          JSON.parse(await readFile(join(dir, "demo.json"), "utf8")).processId,
          "999999999",
        );
        assert.equal(
          JSON.parse(await readFile(join(dir, "state.json"), "utf8")).containerEndpoint,
          stateContainerEndpoint ?? undefined,
        );
        await readFile(join(dir, "ready"));
        await readFile(join(dir, "env"));
      }
    }
  });

  test("macOS checks the selected demo endpoint before starting the clipboard", async (context) => {
    // Main discovers the password in one read. Check the journal beside the selected
    // demo, even when discovery selects the second Harness or the caller names a directory.
    const selected = await runLauncher(context, "podman", ["copy", "occ-password"], {
      podmanHost: "forwarded",
      preparedHarness: "openclaw",
    });
    assert.equal(selected.clipboard, "development-password");
    for (const stateDirOverride of [
      undefined,
      await temporaryDirectory(context, "oce-k3d-copy-"),
    ]) {
      await assert.rejects(
        runLauncher(context, "podman", ["copy", "occ-password"], {
          podmanHost: "forwarded",
          preparedHarness: "openclaw",
          ...(stateDirOverride === undefined ? {} : { stateDirOverride }),
          stateContainerEndpoint: "unix:///fixture/other-podman.sock",
        }),
        /prepared state belongs to the .* container endpoint/,
      );
    }
    await assert.rejects(
      runLauncher(context, "podman", ["copy", "occ-password", "--harness", "openclaw"], {
        podmanHost: "forwarded",
        preparedHarness: "openclaw",
        stateContainerEndpoint: "unix:///fixture/other-podman.sock",
      }),
      /prepared state belongs to the .* container endpoint/,
    );
    // Only the second Harness has a password. Its demo has no adjacent journal.
    await assert.rejects(
      runLauncher(context, "podman", ["copy", "occ-password"], {
        podmanHost: "forwarded",
        demoContents: "{}",
        ambiguousDemo: true,
      }),
      /local state has no ownership journal/,
    );
  });

  test("k3d info withholds demo and container details when the journal has no endpoint", async (context) => {
    // A live demo and a ready marker cannot establish which engine owns the journal.
    const root = await temporaryDirectory(context, "oce-k3d-info-");
    const podmanLog = join(root, "podman.log");
    const output = await runLauncher(context, "podman", ["info"], {
      stateContainerEndpoint: null,
      podmanLog,
    });
    assert.match(output, /Prepared state:\s+incomplete/);
    assert.match(output, /Demo:\s+not available/);
    assert.match(output, /Kubeconfig:\s+not available/);
    assert.match(output, /^\x20{2}PostgreSQL container: +not prepared$/m);
    assert.match(output, /^\x20{2}k3d containers: +not prepared$/m);
    assert.doesNotMatch(
      output,
      /admin@openclaw\.local|openclaw_ci_pg_test_postgres_1|k3d-openclaw-k8s-test-server-0/,
    );
    const calls = await commandCalls(podmanLog);
    assert.ok(calls.some((call) => call.startsWith("machine inspect ")));
    assert.deepEqual(
      calls.filter((call) => /^ps(?: |$)/.test(call)),
      [],
    );

    // A matching journal must reach the same ps recorder and show the actual Podman names.
    const ready = await runLauncher(context, "podman", ["info"], { podmanLog });
    assert.match(
      ready,
      /PostgreSQL container: +openclaw_ci_pg_test_postgres_1 \(Up 1 minute \(healthy\)\)/,
    );
    assert.match(ready, /k3d containers: +k3d-openclaw-k8s-test-server-0 \(Up 1 minute\)/);
    assert.equal(
      (await commandCalls(podmanLog)).filter((call) => /^ps(?: |$)/.test(call)).length,
      2,
    );
  });

  test("k3d distinguishes unusable journal entries from missing legacy journals", async (context) => {
    for (const journalEntry of ["directory", "dangling"] as const) {
      await context.test(`${journalEntry} withholds demo details`, async (t) => {
        const output = await runLauncher(t, "docker", ["info"], { journalEntry });
        assert.match(output, /Prepared state:\s+incomplete/);
        assert.match(output, /Demo:\s+not available/);
        assert.doesNotMatch(output, /admin@openclaw\.local|agt_demo/);
      });
      await context.test(`${journalEntry} blocks clipboard startup`, async (t) => {
        await assert.rejects(
          runLauncher(t, "podman", ["copy", "occ-password"], { journalEntry }),
          /prepared state is unreadable/,
        );
      });
      await context.test(
        `${journalEntry} blocks bare down even without a demo marker`,
        async (t) => {
          await assert.rejects(
            runLauncher(t, "docker", ["down"], { journalEntry }),
            /prepared state is unreadable/,
          );
        },
      );
      await context.test(
        `${journalEntry} preserves the stale marker during direct down`,
        async (t) => {
          await assert.rejects(
            runLauncher(t, "docker", ["down", "--harness", "codex"], {
              journalEntry,
              staleDemo: true,
            }),
            /prepared state is unreadable/,
          );
        },
      );
    }
    const output = await runLauncher(context, "docker", ["info"], { journalEntry: "missing" });
    assert.match(output, /admin@openclaw\.local/);
    const copied = await runLauncher(context, "podman", ["copy", "occ-password"], {
      journalEntry: "missing",
    });
    assert.equal(copied.clipboard, "development-password");
    const down = await runLauncher(context, "docker", ["down"], {
      journalEntry: "missing",
      staleDemo: true,
    });
    assert.match(down, /environment is already down/);
  });

  test("macOS can clean a legacy Podman Machine journal through discovery", async (context) => {
    const output = await runLauncher(context, "podman", ["down"], {
      stateContainerEndpoint: null,
      staleDemo: true,
    });
    assert.match(output, /environment removed/);
    // The parent endpoint constraint cannot grant an explicitly selected socket
    // permission to clean the same endpoint-less state in a recursive child.
    await assert.rejects(
      runLauncher(context, "podman", ["down"], {
        podmanHost: "forwarded",
        stateContainerEndpoint: null,
        staleDemo: true,
      }),
      /prepared state does not record the container endpoint/,
    );
  });

  test("k3d demo runs all teardown even when the state path cannot be removed", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-demo-teardown-");
    const state = join(root, "demo.json");
    // Run the unchanged demo entry point with a topology that registers cleanup before setup fails.
    await mkdir(join(root, "scripts"));
    await copyFile(join(repositoryRoot, "scripts/k3d-demo.ts"), join(root, "scripts/k3d-demo.ts"));
    await mkdir(join(root, "tests/helpers"), { recursive: true });
    await writeFile(
      join(root, "tests/helpers/harness-topology-k3d-real.mjs"),
      `import { writeFile } from "node:fs/promises";
export async function arrangeProductionTopology(context) {
  context.after(() => { throw new Error("first cleanup failed"); });
  context.after(() => writeFile("last-cleanup", "ran"));
  throw new Error("demo setup failed");
}
export function assertActualModelTurn() { throw new Error("unexpected model turn"); }
`,
    );
    // A directory at the state path makes the real non-recursive rm fail. Its contents must survive.
    await mkdir(state);
    await writeFile(join(state, "keep"), "untouched");

    const result = spawnSync(process.execPath, ["scripts/k3d-demo.ts"], {
      cwd: root,
      env: { OCC_K3D_DEMO_STATE: state },
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.equal(result.status, 1, result.stderr);
    assert.equal(await readFile(join(root, "last-cleanup"), "utf8"), "ran");
    assert.equal(await readFile(join(state, "keep"), "utf8"), "untouched");
    assert.match(result.stderr, /demo setup failed/);
    assert.match(result.stderr, /ERR_FS_EISDIR/);
    assert.match(result.stderr, /first cleanup failed/);
    assert.doesNotMatch(result.stdout, /demo resources and port-forwards were removed/);
  });

  test("k3d reset does not require a model credential", async (context) => {
    const output = await runLauncher(context, "docker", ["reset"], { apiKey: "" });
    assert.match(output, /test state reset; cluster and images preserved/);
  });

  test("k3d reset stops before the database reset when namespace enumeration fails", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["reset"], { apiKey: "", namespaceListFailure: true }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error);
        assert.equal(error.code, 37);
        assert.ok("stderr" in error && typeof error.stderr === "string");
        assert.match(error.stderr, /namespace inventory unavailable/);
        return true;
      },
    );
  });

  test("k3d reset removes a stale demo marker", async (context) => {
    const output = await runLauncher(context, "docker", ["reset"], {
      apiKey: "",
      staleDemo: true,
    });
    assert.match(output, /test state reset; cluster and images preserved/);
  });

  test("k3d reset deletes owned auxiliary test namespaces and leaves system namespaces intact", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-reset-ns-");
    const bin = join(root, "bin");
    const state = join(root, "state");
    const deletedLog = join(root, "deleted-namespaces.log");
    await mkdir(bin);
    await mkdir(state);
    await writeFile(join(state, "state.json"), `${JSON.stringify(preparedState())}\n`);
    await writeFile(
      join(state, "env"),
      "OCC_TEST_KUBERNETES_KUBECONFIG=/private/demo/kubeconfig\nOCC_TEST_KUBERNETES_CONTEXT=k3d-demo\n",
    );
    await writeFile(join(state, "ready"), "");

    const inventory = [
      "default",
      "kube-system",
      "envoy-gateway-system",
      "cert-manager",
      "agent-sandbox-system",
      "oce-unrelated",
      "oce-installation-secrets-abc123def456789",
      "oce-gateways-0123456789abcdef01234567",
      "oce-token-echo-abcdef12",
      "oce-untrusted-tls-fedcba98",
      "oce-ns-1",
      "oce-production-1",
      "oce-openshell-1",
      "openclaw-ci-seccomp-1",
    ];
    await writeCommand(
      bin,
      "docker",
      'if [ "$1" = info ]; then exit 0; fi\nif [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi\nexit 1\n',
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(
      bin,
      "kubectl",
      [
        'case "$*" in',
        '  *"get namespaces"*)',
        `    printf '%s\\n' ${inventory.map((ns) => JSON.stringify(ns)).join(" ")}`,
        "    exit 0 ;;",
        '  *"delete namespace "*)',
        '    while [ "$#" -gt 0 ]; do',
        '      if [ "$1" = "delete" ] && [ "$2" = "namespace" ]; then',
        `        printf '%s\\n' "$3" >> ${JSON.stringify(deletedLog)}`,
        "        exit 0",
        "      fi",
        "      shift",
        "    done",
        "    exit 1 ;;",
        "esac",
        "exit 91",
        "",
      ].join("\n"),
    );
    await writeCommand(
      bin,
      "node",
      `if [ "$1" = -e ]; then exec '${process.execPath}' "$@"; fi
if [ "$1" = scripts/ci/reset-k3d-model.ts ]; then exit 0; fi
exit 92
`,
    );

    const result = spawnSync("scripts/k3d", ["reset"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        DOCKER_HOST: "",
        OCC_K3D_CONTAINER_ENGINE: "docker",
        OCC_K3D_PODMAN_SOCKET: "",
        OCC_K3D_STATE_DIR: state,
        OPENAI_API_KEY: "",
        PATH: `${bin}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const deleted = (await readFile(deletedLog, "utf8")).trim().split("\n");
    assert.deepEqual(deleted, [
      "oce-installation-secrets-abc123def456789",
      "oce-gateways-0123456789abcdef01234567",
      "oce-token-echo-abcdef12",
      "oce-untrusted-tls-fedcba98",
      "oce-ns-1",
      "oce-production-1",
      "oce-openshell-1",
      "openclaw-ci-seccomp-1",
    ]);
  });

  test("k3d down removes a stale demo marker", async (context) => {
    await runLauncher(context, "docker", ["down"], { staleDemo: true });
  });

  test("k3d down discovers native OpenClaw state without a Harness flag", async (context) => {
    const output = await runLauncher(context, "docker", ["down"], {
      preparedHarness: "openclaw",
    });
    assert.match(output, /environment removed/);
  });

  test("k3d serializes demo, test, reset, and down against an active lifecycle owner", async (context) => {
    for (const args of [[], ["test"], ["reset"], ["down"]]) {
      await assert.rejects(
        runLauncher(context, "docker", args, { activeLock: true }),
        /a k3d demo command is already running/,
      );
    }
  });

  test("k3d rejects another checkout's prepared state before reset or reuse", async (context) => {
    for (const action of ["reset", "test"]) {
      await assert.rejects(
        runLauncher(context, "docker", [action], { foreignState: true }),
        /prepared state belongs to another repository checkout/,
      );
    }
  });

  test("k3d rejects a prepared native image built from a checkout", async (context) => {
    // The saved checkout commit must trigger recovery even after reset removes the env file.
    for (const afterReset of [false, true]) {
      await assert.rejects(
        runLauncher(context, "docker", ["test", "--harness", "openclaw"], {
          checkoutBuiltState: true,
          afterReset,
        }),
        {
          code: 1,
          stderr: /predates the pinned runtime; run '\.\/scripts\/k3d down --harness openclaw'/,
        },
        afterReset ? "after reset" : "when ready",
      );
    }
  });

  test("k3d validates prepared state metadata before reset", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["reset"], { stateVersion: 2 }),
      /unsupported prepared state version: 2/,
    );
    await assert.rejects(
      runLauncher(context, "docker", ["reset"], { resourceOwner: "openclaw-ci-foreign" }),
      /resource owned by another prefix/,
    );
  });

  test("k3d refuses to reuse or clean up another container endpoint's state", async (context) => {
    // The system and user Podman sockets share one state directory name, so a
    // journal created against one socket must refuse the other's selection
    // instead of reusing a cluster or handing cleanup the wrong service.
    const foreignEndpoint = "unix:///run/podman/podman.sock";
    for (const action of ["test", "down"] as const) {
      await assert.rejects(
        runLauncher(context, "podman", [action, "--harness", "openclaw"], {
          platform: "Linux",
          stateContainerEndpoint: foreignEndpoint,
        }),
        {
          code: 1,
          stderr: new RegExp(
            `prepared state belongs to the ${foreignEndpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} container endpoint`,
          ),
        },
        action,
      );
    }
  });

  test("k3d refuses a foreign container endpoint behind a custom state directory", async (context) => {
    // OCC_K3D_STATE_DIR removes the engine-specific directory name, so the
    // journal's recorded endpoint is the only remaining identity check.
    const stateDirectory = await temporaryDirectory(context, "oce-k3d-custom-state-");
    await assert.rejects(
      runLauncher(context, "docker", ["test"], {
        stateDirOverride: stateDirectory,
        stateContainerEndpoint: "unix:///run/podman/podman.sock",
      }),
      /prepared state belongs to the unix:\/\/\/run\/podman\/podman\.sock container endpoint/,
    );
  });

  test("k3d refuses a foreign endpoint before reset-resume preparation", async (context) => {
    // Reset preserves state.json but removes env and ready; the resume
    // branch must not recreate the database before the endpoint refusal.
    await assert.rejects(
      runLauncher(context, "docker", ["test", "--harness", "openclaw"], {
        afterReset: true,
        stateContainerEndpoint: "unix:///run/podman/podman.sock",
        refuseBeforePrepare: true,
      }),
      /prepared state belongs to the unix:\/\/\/run\/podman\/podman\.sock container endpoint/,
    );
  });

  test("k3d refuses an unreadable journal before preparation", async (context) => {
    for (const corruptState of ["truncated", "non-object", "invalid-utf8"] as const) {
      await assert.rejects(
        runLauncher(context, "docker", ["test", "--harness", "openclaw"], {
          corruptState,
          refuseBeforePrepare: true,
        }),
        /prepared state is unreadable; run \.\/scripts\/k3d down on its creating engine after restoring the journal/,
      );
    }
  });
}
