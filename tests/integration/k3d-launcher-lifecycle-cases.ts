import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { runLauncher } from "./k3d-launcher-fixture.ts";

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

  test("macOS can clean a legacy Podman Machine journal through discovery", async (context) => {
    const output = await runLauncher(context, "podman", ["down"], {
      stateContainerEndpoint: null,
      staleDemo: true,
    });
    assert.match(output, /environment removed/);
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
    await assert.rejects(
      runLauncher(context, "docker", ["test", "--harness", "openclaw"], {
        corruptState: true,
        refuseBeforePrepare: true,
      }),
      /prepared state is unreadable; run \.\/scripts\/k3d down/,
    );
  });
}
