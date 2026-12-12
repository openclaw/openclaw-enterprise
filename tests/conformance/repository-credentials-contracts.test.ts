import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createResourceScope } from "../fixtures/repository-credentials/resources.ts";
import { temporaryDirectory } from "../fixtures/repository-credentials/process.ts";
import { validateDraftProjection } from "../../apps/controller/src/drivers/repo/github/access/prepared-draft-pull.ts";

function jsonObject(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test("partial fixture cleanup retains the startup failure and releases files", async () => {
  const resources = createResourceScope();
  const directory = await temporaryDirectory(resources);
  const startupFailure = new Error("startup failed");
  const cleanupFailure = new Error("cleanup failed");
  resources.after(() => {
    throw cleanupFailure;
  });
  const closed: unknown = resources.close(startupFailure);
  assert.ok(closed instanceof Promise);
  assert.equal(resources.close(), closed);
  await assert.rejects(closed, (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [startupFailure, cleanupFailure]);
    assert.equal(error.cause, startupFailure);
    return true;
  });
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("a cleanup deadline is a failure and does not prevent remaining resource release", async () => {
  // Every cleanup races the same deadline, so it must leave the directory removal room on a
  // loaded runner; 20 ms let the removal time out too.
  const resources = createResourceScope({ cleanupTimeoutMs: 500 });
  const directory = await temporaryDirectory(resources);
  const pendingCleanup = Promise.withResolvers<void>();
  resources.after(() => pendingCleanup.promise);
  const closed: unknown = resources.close();
  assert.ok(closed instanceof Promise);
  await assert.rejects(closed, (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.match(String(jsonObject(error.errors[0]).message), /cleanup timed out/);
    return true;
  });
  await assert.rejects(access(directory), { code: "ENOENT" });
  pendingCleanup.resolve();
  await pendingCleanup.promise;
  // Late completion cannot replace the recorded cleanup deadline with success.
  assert.equal(resources.close(), closed);
  await assert.rejects(resources.close(), /credential fixture cleanup failed/);
});

test("a prepared draft keeps GitHub's spelling of the repository and still reads stored rows", async (t) => {
  // The registry lowercases the repository; GitHub answers with its own spelling, and its
  // names ignore case (finding 2236). The same check re-reads stored receipts, which hold
  // the lowercase URL (the broker test replays both spellings from PostgreSQL).
  const target = {
    apiOrigin: "https://api.github.com",
    repository: "acme/kit",
    repositoryId: "42",
    head: "review/task",
    base: "main",
  };
  const side = (ref: string) => ({ repositoryId: "42", ref, sha: "a".repeat(40) });
  const projection = (url: string, number = 8): Parameters<typeof validateDraftProjection>[0] => ({
    id: "9001",
    number,
    url,
    state: "open",
    draft: true,
    head: side("review/task"),
    base: side("main"),
  });
  for (const url of [
    "https://github.com/acme/kit/pull/8",
    "https://github.com/Acme/Kit/pull/8",
    "https://github.com/ACME/KIT/pull/8",
  ]) {
    await t.test(`admits ${url}`, () => {
      assert.deepEqual(validateDraftProjection(projection(url), target), projection(url));
    });
  }
  for (const [name, url, number] of [
    ["another repository", "https://github.com/Acme/Other/pull/8"],
    ["another owner", "https://github.com/Other/Kit/pull/8"],
    ["a longer path", "https://github.com/Acme/Kit/x/pull/8"],
    ["another number", "https://github.com/Acme/Kit/pull/9"],
    ["a trailing slash", "https://github.com/Acme/Kit/pull/8/"],
    ["a query", "https://github.com/Acme/Kit/pull/8?x=1"],
    ["number zero", "https://github.com/Acme/Kit/pull/0", 0],
    ["a number that disagrees", "https://github.com/Acme/Kit/pull/8", 9],
    ["another host", "https://github.org/Acme/Kit/pull/8"],
    ["plain HTTP", "http://github.com/Acme/Kit/pull/8"],
    ["a non-ASCII letter that folds to ASCII", "https://github.com/acme/\u212Ait/pull/8"],
  ] as const) {
    await t.test(`refuses ${name}`, () => {
      assert.throws(
        () => validateDraftProjection(projection(url, number), target),
        /invalid-draft-pull/,
      );
    });
  }
});
