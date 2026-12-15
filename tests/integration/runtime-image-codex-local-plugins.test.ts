import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { FixtureSetup } from "../fixtures/codex-local-plugins/launch.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const names = ["selected", "excluded"];
const marketplace = '[marketplaces.oce-fixture]\nsource_type = "local"\nsource = "/fixture"\n';
const options = {
  skip: process.env.OCC_TEST_RUNTIME_IMAGE === undefined ? "Set OCC_TEST_RUNTIME_IMAGE." : false,
  timeout: 120_000,
};

async function packages(t: TestContext) {
  const root = await temporaryDirectory(t, "oce-native-packages-");
  await chmod(root, 0o755);
  await mkdir(`${root}/.agents/plugins`, { recursive: true });
  await writeFile(
    `${root}/.agents/plugins/marketplace.json`,
    JSON.stringify({
      name: "oce-fixture",
      plugins: names.map((name) => ({ name, source: `./plugins/${name}` })),
    }),
  );
  for (const name of names) {
    await mkdir(`${root}/plugins/${name}/.codex-plugin`, { recursive: true });
    await mkdir(`${root}/plugins/${name}/skills/greeting`, { recursive: true });
    await writeFile(
      `${root}/plugins/${name}/.codex-plugin/plugin.json`,
      JSON.stringify({
        name,
        version: "1.0.0",
        skills: "./skills",
      }),
    );
    await writeFile(
      `${root}/plugins/${name}/skills/greeting/SKILL.md`,
      `---\nname: greeting\ndescription: Harmless ${name} greeting.\n---\nSay hello. Do not use tools.\n`,
    );
  }
  for (const file of ["launch.ts", "client.ts", "session.ts", "probe.ts"]) {
    await copyFile(
      new URL("../fixtures/codex-local-plugins/" + file, import.meta.url),
      root + "/" + file,
    );
    await chmod(root + "/" + file, 0o644);
  }
  return root;
}

async function dockerCase(t: TestContext) {
  const { runDocker } = await import("../helpers/runtime-image-docker.ts");
  const { image } = await import("../helpers/runtime-image-startup.ts");
  const root = await packages(t);
  const container = `oce-native-boundary-${randomUUID()}`;
  t.after(() => runDocker(["rm", "-f", container]));
  const args = [
    "run",
    "--name",
    container,
    "--pull=never",
    "--init",
    "--network",
    "none",
    "--read-only",
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--tmpfs",
    "/tmp:size=256m,mode=1777",
    "--mount",
    `type=bind,src=${root},dst=/fixture,readonly`,
    "--entrypoint",
    "node",
  ];
  const provision = async (setup: FixtureSetup) => {
    await writeFile(root + "/setup.json", JSON.stringify(setup), { mode: 0o644 });
  };
  return { runDocker, image: image!, container, args, provision };
}

test("stock Codex empty selection exposes no locally known fixture skills", options, async (t) => {
  const { pluginRuntimeConfigMapData } =
    await import("../../apps/controller/src/drivers/compute/plugin-runtime.ts");
  const { runDocker, image, container, args, provision } = await dockerCase(t);
  const bearer = randomBytes(32).toString("hex");
  const files = pluginRuntimeConfigMapData({
    kind: "codex",
    selections: {},
    approvalPolicy: "on-request",
  });
  // Register only discovery locations; keep OCE's off-by-default configuration intact.
  const config = files["config.toml"]! + "\n" + marketplace;
  await provision({
    configuration: config,
    tokenDigest: createHash("sha256").update(bearer).digest("hex"),
  });
  await runDocker([...args, "-d", image, "/fixture/launch.ts"]);
  const result = await runDocker(
    [
      "exec",
      "-i",
      "-e",
      "HOME=/tmp/home",
      "-e",
      "CODEX_HOME=/tmp/home/.codex",
      container,
      "node",
      "/fixture/probe.ts",
    ],
    { redact: [bearer], timeout: 40_000 },
    bearer,
  );
  assert.match(result.stdout, /NATIVE_EMPTY_PASSED/);
});

test(
  "stock Codex preparation loads only the selected read-only local package",
  options,
  async (t) => {
    const { pluginRuntimeConfigMapData } =
      await import("../../apps/controller/src/drivers/compute/plugin-runtime.ts");
    const { runDocker, image, args, provision } = await dockerCase(t);
    const baseline = pluginRuntimeConfigMapData({
      kind: "codex",
      selections: {},
      approvalPolicy: "on-request",
    })["config.toml"]!;
    // A separate stock-native preparation session: trust is selected before it starts.
    const config =
      baseline.replace("plugins = false", "plugins = true") +
      "\n" +
      marketplace +
      '\n[plugins."selected@oce-fixture"]\nenabled = true\n[plugins."excluded@oce-fixture"]\nenabled = false\n';
    await provision({ configuration: config });
    const result = await runDocker(
      [...args, "-i", image, "/fixture/launch.ts"],
      { timeout: 40_000 },
      "",
    );
    assert.match(result.stdout, /NATIVE_STOCK_PASSED/);
  },
);
