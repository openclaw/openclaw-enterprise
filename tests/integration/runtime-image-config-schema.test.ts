// The committed Agent configuration schema is the one this runtime image prints. The controller
// serves deploy/runtime/openclaw-config-schema.json as the schema of the pinned runtime, and
// nothing else rebuilds it: a new OpenClaw pin or a carried patch that changes a setting needs a
// regenerated file. This case runs with the runtime image CI builds from the checkout, so the
// author does not build the image to learn that, or to get the new file.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  renderRuntimeConfigSchema,
  runtimeConfigSchemaFile,
} from "../../scripts/generate-runtime-config-schema.ts";
import { image, imageTestOptions } from "../helpers/runtime-image-startup.ts";

// The file has one line for each top-level setting and each hint path, so the lines that differ
// name what changed.
function changedEntries(committed: string, generated: string): string[] {
  const before = new Set(committed.split("\n"));
  const after = new Set(generated.split("\n"));
  const names = new Set<string>();
  for (const line of [...before, ...after]) {
    if (!(before.has(line) && after.has(line))) {
      names.add(/^\s*"((?:[^"\\]|\\.)*)"/.exec(line)?.[1] ?? line.trim().slice(0, 40));
    }
  }
  return [...names];
}

test(
  "runtime image prints the committed Agent configuration schema",
  imageTestOptions,
  async () => {
    assert.ok(image);
    const generated = await renderRuntimeConfigSchema(image);
    const committed = await readFile(runtimeConfigSchemaFile, "utf8");
    if (generated === committed) {
      return;
    }
    const changed = changedEntries(committed, generated);
    const named = `${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` and ${changed.length - 10} more` : ""}`;
    // The Image Runtime Startup lane keeps the regenerated file as its config-schema artifact.
    const directory = process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, "config-schema");
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "openclaw-config-schema.json"), generated);
    }
    // Only the Image Runtime Startup lane uploads that file; the release smoke runs this case
    // too, so the message gives both ways to get it.
    assert.fail(
      `deploy/runtime/openclaw-config-schema.json is not what the runtime image prints. Changed: ${named}. Commit the regenerated file: the config-schema artifact of this run when it has one, or the output of \`pnpm config-schema:generate --image <reference>\`.`,
    );
  },
);
