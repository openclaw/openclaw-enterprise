import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { publicationAlias } from "./container-release/admission.ts";
import { field, integerPattern, match, shaPattern } from "./container-release/metadata.ts";

// Read only the source selection job of the authenticated first attempt. GitHub
// retains its name even when the CLI destination check fails before qualification.
export function patchSelection(
  jobs: unknown[],
  workflowSha: string,
  source: string | undefined,
  requireSuccess = true,
) {
  const patch = readPatchSelection(jobs, workflowSha, requireSuccess);
  if (patch) {
    assert.equal(patch.source, source, "The original release selected another commit.");
  }
  return patch;
}

export function readPatchSelection(jobs: unknown[], workflowSha: string, requireSuccess = true) {
  const selections = jobs.filter((job) => String(field(job, "name")).startsWith("Patch "));
  const branches = jobs.filter((job) => field(job, "name") === "Create version branch");
  if (!selections.length) {
    assert.ok(
      !branches.some((job) => field(job, "conclusion") === "success"),
      "Missing patch selection.",
    );
    return;
  }
  assert.equal(selections.length, 1);
  assert.equal(branches.length, 1);
  const [selection] = selections;
  const [branch] = branches;
  for (const job of [selection, branch]) {
    assert.equal(field(job, "head_sha"), workflowSha);
    assert.equal(field(job, "status"), "completed");
  }
  const allowed = requireSuccess ? ["success"] : ["success", "failure", "cancelled", "timed_out"];
  assert.ok(
    allowed.includes(String(field(selection, "conclusion"))),
    "Unexpected patch selection outcome.",
  );
  const parts = String(field(selection, "name")).split(" ");
  assert.equal(parts.length, 6);
  const [, base, pinned, mode, alias, producer] = parts;
  match(base, shaPattern);
  match(pinned, shaPattern);
  assert.ok(mode === "images" || mode === "full");
  assert.equal(publicationAlias(alias), alias);
  match(producer, integerPattern);
  if (field(branch, "conclusion") === "success") {
    assert.equal(base, workflowSha, "The approved base must be the original main SHA.");
  } else {
    assert.equal(field(branch, "conclusion"), "skipped");
    execFileSync("git", ["merge-base", "--is-ancestor", base, workflowSha]);
  }
  return { base, source: pinned, imagesOnly: mode === "images", alias, producer };
}
