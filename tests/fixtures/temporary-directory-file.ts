import assert from "node:assert/strict";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fileTemporaryDirectory } from "../helpers/temporary-directory.ts";

// A test file run by tests/conformance/temporary-directory.test.ts. It records every
// directory it creates so the parent can check that none is left once the file ends.
function recordPath(): string {
  const path = process.env.TEMPORARY_DIRECTORY_RECORD;
  assert.ok(path, "Select a fixture record file");
  return path;
}

const recordFile = recordPath();

function created(prefix: string) {
  const directory = fileTemporaryDirectory(prefix);
  writeFileSync(join(directory, "output.txt"), "rendered output\n");
  appendFileSync(recordFile, `${directory}\n`);
  return directory;
}

const moduleDirectory = created("module-scope-");
let firstTestDirectory: string | undefined;

test("a test creates a directory", () => {
  firstTestDirectory = created("first-test-");
});

test("directories outlive the test that created them", () => {
  assert.ok(existsSync(join(moduleDirectory, "output.txt")));
  assert.ok(firstTestDirectory, "The earlier test must have created a directory");
  assert.ok(existsSync(join(firstTestDirectory, "output.txt")));
});

test("a failing test still has its directory removed", () => {
  created("failing-test-");
  throw new Error("expected failure");
});
