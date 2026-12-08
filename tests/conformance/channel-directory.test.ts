import assert from "node:assert/strict";
import test from "node:test";
import {
  DependencyUnavailableError,
  InMemoryPlatformState,
  OpenClawController,
  ScopeViolationError,
} from "../../packages/occ/src/index.ts";

/**
 * A channel directory lookup on a bare controller. Input that passes the check reaches
 * authorization, which this controller cannot provide.
 */
function directoryLookup() {
  const controller = new OpenClawController(
    { id: "installation-directory", name: "Directory", createdAt: "2026-08-28T00:00:00.000Z" },
    { state: new InMemoryPlatformState() },
  );
  return (input: Partial<Parameters<OpenClawController["lookupChannelDirectory"]>[2]>) =>
    controller.lookupChannelDirectory("caller", "ns_directory", {
      provider: "slack",
      sourceId: "source_directory",
      kind: "users",
      ...input,
    });
}
const lookupRefused = (error: unknown) =>
  error instanceof ScopeViolationError &&
  error.message === "The channel directory lookup input is invalid.";
const lookupAdmitted = (error: unknown) =>
  error instanceof DependencyUnavailableError &&
  error.message === "The selected authorization Driver is unavailable.";

test("channel directory lookup refuses saved IDs with C0 controls or DEL before authorization", async () => {
  const lookup = directoryLookup();
  // The controller uses the shared @openclaw-enterprise/utils check, swept over every code
  // unit in utils.test.ts; these are its boundaries as seen through the lookup input.
  for (const code of [0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f]) {
    const character = String.fromCharCode(code);
    for (const id of [`${character}U2`, `U${character}2`, `U2${character}`]) {
      await assert.rejects(lookup({ ids: ["U0001", id] }), lookupRefused, code.toString(16));
    }
  }
  // C1 controls, line separators, lone surrogates and other Unicode pass the input check.
  for (const id of [
    "U 2",
    "U~2",
    "U\u00802",
    "U\u00852",
    "U\u009f2",
    "U\u00a02",
    "U\u20282",
    "U\u20292",
    "U\ufeff2",
    "U\ud8002",
    "U\u{1f600}2",
  ]) {
    await assert.rejects(lookup({ ids: ["U0001", id] }), lookupAdmitted, JSON.stringify(id));
  }
});

test("channel directory lookup measures the query and saved IDs in characters, as the contract does", async () => {
  const lookup = directoryLookup();
  // Each emoji is one character (code point) but two UTF-16 code units; the contract allows 200.
  const emoji = (count: number) => "\u{1f600}".repeat(count);
  await assert.rejects(lookup({ query: emoji(200) }), lookupAdmitted, "200-character query");
  await assert.rejects(lookup({ query: emoji(201) }), lookupRefused, "201-character query");
  await assert.rejects(lookup({ ids: ["U0001", emoji(200)] }), lookupAdmitted, "200-character ID");
  await assert.rejects(lookup({ ids: ["U0001", emoji(201)] }), lookupRefused, "201-character ID");
});
