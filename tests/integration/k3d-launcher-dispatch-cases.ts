import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, runLauncher } from "./k3d-launcher-fixture.ts";

export function registerLauncherDispatchCases() {
  for (const engine of ["podman", "docker"] as const) {
    test(`${engine} k3d launcher selects the dedicated Codex routing integration`, async (context) => {
      await runLauncher(context, engine, ["test"]);
    });
  }

  test("k3d test selects the dedicated native OpenClaw integration", async (context) => {
    await runLauncher(context, "podman", ["test", "--harness", "openclaw"]);
  });

  test("k3d pulls every pinned Node build base before offline image preparation", async (context) => {
    const runtimeRecipe = await readFile(join(repositoryRoot, "deploy/runtime/Dockerfile"), "utf8");
    const expected = Array.from(
      runtimeRecipe.matchAll(/^ARG NODE(?:_RUNTIME)?_BASE_IMAGE=(.+)$/gmu),
      ([, image]) => image,
    );
    const pulled = await runLauncher(context, "docker", ["test"], { missingBaseImages: true });
    assert.deepEqual(pulled, expected);
  });

  test("k3d rejects an unsupported Harness option", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["demo", "--harness", "other"]),
      /--harness must be codex or openclaw/,
    );
  });

  test("Linux Podman uses its native API socket", async (context) => {
    await runLauncher(context, "podman", ["test"], { platform: "Linux" });
  });

  test("macOS passes the selected Podman socket to k3d when Podman Machine is stopped", async (context) => {
    await runLauncher(context, "podman", ["test"], { podmanHost: "forwarded" });
  });

  test("macOS pins an alias for both clients and rejects an older journal after it is repointed", async (context) => {
    await runLauncher(context, "podman", ["test"], { podmanHost: "alias" });
    await assert.rejects(
      runLauncher(context, "podman", ["info"], { podmanHost: "alias" }),
      /prepared state belongs to the .*active\.sock container endpoint/,
    );
  });

  test("macOS refuses a missing Podman socket even when Podman Machine is available", async (context) => {
    await assert.rejects(
      runLauncher(context, "podman", ["info"], { podmanHost: "missing" }),
      /CONTAINER_HOST must select an existing local Podman socket/,
    );
  });

  test("Linux Podman clears an inherited named connection", async (context) => {
    // A named Podman connection overrides CONTAINER_HOST, so an inherited
    // selector would route the CLI and the preflight probe to another service
    // while k3d uses the pinned socket.
    await runLauncher(context, "podman", ["test"], {
      platform: "Linux",
      inheritedConnection: "remote-machine",
    });
  });
}
