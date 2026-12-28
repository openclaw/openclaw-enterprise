import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

// The stock capture emits explicit config assets outside state and a covered
// config declaration for the leaf inside state. Only the real draft crosses OCC.
export async function verifyArchivedIncludes({
  root,
  home,
  marker,
  sourceConfig,
  stock,
  preview,
  review,
  observe,
}) {
  const config = join(home, "include-preview.json");
  const parts = await mkdtemp(join(home, "includes-"));
  const state = dirname(sourceConfig);
  assert.ok(state.startsWith(home + "/"), "standalone state must belong to the fixture");
  const leaf = join(state, "captured-preferences.json");
  const first = join(parts, "first.json");
  const second = join(parts, "second.json");
  const json = (file, value) => writeFile(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  const command = (...args) => stock(config, ...args);
  const capture = async (name) => {
    const file = join(root, name + ".tar.gz");
    await command("backup", "create", "--verify", "--output", file);
    return file;
  };
  await json(leaf, {
    agents: { defaults: { thinkingDefault: "low" } },
    env: { vars: { IMPORT_MARKER: marker } },
  });
  await json(first, {
    $include: relative(parts, leaf),
    agents: { defaults: { verboseDefault: "on" } },
  });
  const later = { agents: { defaults: { verboseDefault: "off", thinkingDefault: "high" } } };
  await json(second, later);
  await json(config, {
    $include: [relative(home, first), relative(home, second)],
    agents: { defaults: { verboseDefault: "full" } },
    gateway: { mode: "local" },
  });
  await command("config", "validate");
  for (const [key, expected] of [
    ["verboseDefault", "full"],
    ["thinkingDefault", "high"],
  ]) {
    assert.ok(
      JSON.parse((await command("config", "get", "agents.defaults." + key, "--json")).stdout) ===
        expected,
      "stock include precedence differs",
    );
  }
  const archived = await capture("nested-includes");
  const before = await observe(archived);
  assert.ok(before.stderr === "", "unexpected preview diagnostics");
  assert.ok(
    ![marker, "IMPORT_MARKER", "second.json", '"full"', '"high"'].some((value) =>
      before.stdout.includes(value),
    ),
  );
  const report = JSON.parse(before.stdout);
  assert.equal(report.draftValidated, true);
  assert.equal(report.imported, false);
  assert.ok(report.settings.some((s) => s.path === "env" && s.disposition === "omitted"));

  // This external primary and its fragments are valid for settings, not a
  // default workspace layout. The CLI must not relax ownership for these bytes.
  await assert.rejects(review(archived), (error) => {
    assert.ok(
      error.stdout === "" && /workspace review requires one default main Agent/u.test(error.stderr),
    );
    assert.ok(!error.stderr.includes(marker) && !error.stderr.includes("include-preview.json"));
    return true;
  });

  // Stock OpenClaw accepts JSON5 and backs up the original bytes, not a
  // JSON reserialization. Preview deliberately refuses this verified input.
  await writeFile(second, "// JSON5 fragment\n" + JSON.stringify(later));
  const unsupported = await capture("json5-include");
  await rm(leaf);
  await rm(parts, { recursive: true });
  await writeFile(config, "{}");
  const after = await observe(archived);
  assert.ok(after.stderr === "", "unexpected replay diagnostics");
  assert.ok(
    isDeepStrictEqual(JSON.parse(after.stdout), report),
    "the archived report changed after source removal",
  );
  await assert.rejects(preview(unsupported), (error) => {
    assert.ok(error.stdout === "", "unexpected refusal output");
    assert.ok(
      /strict JSON in every archived configuration file/u.test(error.stderr),
      "missing JSON-only refusal",
    );
    assert.ok(!error.stderr.includes(marker) && !error.stderr.includes("second.json"));
    return true;
  });
}
