import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";

import type { PreviewState } from "../../scripts/docs-site/preview-build.ts";

import {
  createDocsFixture,
  repositoryRoot,
  spawnDocsPreview,
  waitForDocsPreview,
} from "../helpers/docs-site.ts";
import { stopProcess } from "../helpers/stop-process.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/wait-for.ts";

test("preview serves static docs on loopback and confines reads to site output", async (t) => {
  const fixture = await temporaryDirectory(t, "enterprise-docs-server-");
  await mkdir(join(fixture, "dist/docs/guide"), { recursive: true });
  await writeFile(join(fixture, "dist/docs/index.html"), "<h1>Home</h1>");
  await writeFile(join(fixture, "dist/docs/guide/index.html"), "<h1>Guide</h1>");
  await writeFile(join(fixture, "private.txt"), "not site content");
  await symlink(join(fixture, "private.txt"), join(fixture, "dist/docs/outside.txt"));
  // An absent working directory causes a spawn error. An invalid port starts
  // the executable but exits without ever opening a listener.
  await assert.rejects(waitForDocsPreview(spawnDocsPreview(join(fixture, "missing"))), {
    code: "ENOENT",
  });
  const invalidPort = spawnDocsPreview(fixture, "--port", "invalid");
  try {
    await assert.rejects(waitForDocsPreview(invalidPort), /Docs preview exited before ready: 1/);
  } finally {
    if (invalidPort.pid !== undefined) {
      await stopProcess(invalidPort);
    }
  }
  const child = spawnDocsPreview(fixture);
  t.after(async () => {
    if (child.pid !== undefined) {
      await stopProcess(child);
    }
  });
  const origin = await waitForDocsPreview(child);
  const home = await fetch(origin);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(await home.text(), "<h1>Home</h1>");
  const redirect = await fetch(`${origin}/guide?test=1`, { redirect: "manual" });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "/guide/?test=1");
  assert.equal((await fetch(`${origin}/guide/`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${origin}/guide/`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${origin}/__docs_preview/client.mjs`)).status, 404);
  assert.equal((await fetch(`${origin}/__docs_preview/state`)).status, 404);
  for (const path of ["/missing", "/outside.txt", "/%2e%2e%2f%2e%2e%2fprivate.txt"]) {
    assert.equal((await fetch(`${origin}${path}`)).status, 404, path);
  }
  // A loopback bind must not become a content endpoint for an unrelated hostname.
  const status = await new Promise<number | undefined>(
    (resolve, reject: (reason: unknown) => void) => {
      request(origin, { headers: { Host: "unrelated.example" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on("error", reject)
        .end();
    },
  );
  assert.equal(status, 403);
});

test(
  "watch preview publishes rebuilds and retains the last successful site on failure",
  { timeout: 120_000 },
  async (t) => {
    const preview: { child?: ReturnType<typeof spawnDocsPreview> } = {};
    const { directory } = await createDocsFixture(t, "enterprise-docs-watch-", {
      logo: true,
      async beforeRemove() {
        if (preview.child?.pid !== undefined) {
          await stopProcess(preview.child);
        }
      },
    });
    await mkdir(join(directory, "scripts"));
    // The fixture owns its sources and output, but invokes the actual renderer and Pagefind.
    await symlink(join(repositoryRoot, "scripts/docs-site"), join(directory, "scripts/docs-site"));
    const page = join(directory, "docs/README.md");
    const broken = "---\npublished: invalid\n---\n# Broken preview\n";
    await writeFile(page, broken);
    const child = spawnDocsPreview(directory, "--watch");
    preview.child = child;
    const origin = await waitForDocsPreview(child);

    async function readState(): Promise<PreviewState> {
      const response = await fetch(`${origin}/__docs_preview/state`, {
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const state: unknown = await response.json();
      assert.ok(state !== null && typeof state === "object", "Expected a preview state");
      assert.ok("revision" in state && typeof state.revision === "string");
      assert.ok("error" in state && typeof state.error === "string");
      return { revision: state.revision, error: state.error };
    }
    function nextState(predicate: (state: PreviewState) => boolean) {
      return waitFor<PreviewState>(
        "docs preview state",
        async () => {
          const state = await readState();
          return predicate(state) ? state : undefined;
        },
        { timeoutMs: 30_000, intervalMs: 100 },
      );
    }
    async function checkLegacyRequest(expectedStatus: number) {
      const response = await fetch(`${origin}/__docs_preview/events`, {
        headers: { Accept: "text/event-stream" },
        signal: AbortSignal.timeout(5_000),
      });
      // Headers alone do not prove that the connection is available for reuse.
      await response.text();
      assert.equal(response.status, expectedStatus);
    }

    // An old tab can reconnect before the restarted watcher publishes any pages.
    const startup = await nextState((state) => Boolean(state.error));
    assert.equal(startup.revision, "");
    await checkLegacyRequest(503);

    await writeFile(page, "# First preview\n");
    const first = await nextState((state) => state.revision !== "" && state.error === "");
    await checkLegacyRequest(404);
    const initial = await (await fetch(origin)).text();
    assert.match(initial, /First preview/);
    assert.match(initial, /__docs_preview\/client\.mjs/);
    // The injected watch client keeps its existing HTTP URL and JavaScript response.
    const clientUrl = `${origin}/__docs_preview/client.mjs`;
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(clientUrl, { method });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const source = await response.text();
      if (method === "HEAD") {
        assert.equal(source, "");
      } else {
        assert.ok(source.length > 0);
        const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
          input: source,
          encoding: "utf8",
        });
        assert.equal(syntax.status, 0, syntax.stderr);
      }
    }
    const search = await fetch(`${origin}/pagefind/pagefind.js`);
    assert.equal(search.status, 200);
    assert.ok((await search.text()).length > 0);

    await writeFile(page, "# Second preview\n");
    const second = await nextState((state) => state.revision !== first.revision && !state.error);
    assert.match(await (await fetch(origin)).text(), /Second preview/);
    assert.equal((await fetch(`${origin}/pagefind/pagefind.js`)).status, 200);

    // A failed build must not publish partial output or discard the last good generation.
    await writeFile(page, broken);
    const failed = await nextState((state) => Boolean(state.error));
    assert.equal(failed.revision, second.revision);
    assert.match(await (await fetch(origin)).text(), /Second preview/);
    assert.equal((await fetch(`${origin}/pagefind/pagefind.js`)).status, 200);

    // A tab that opens now must learn about the failure without waiting for another edit.
    assert.deepEqual(await readState(), failed);

    await writeFile(page, "# Recovered preview\n");
    await nextState((state) => state.revision !== second.revision && !state.error);
    assert.match(await (await fetch(origin)).text(), /Recovered preview/);

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    child.kill("SIGTERM");
    let shutdownTimer: NodeJS.Timeout | undefined;
    const exit = await Promise.race([
      exited,
      new Promise<never>((_, reject: (reason: unknown) => void) => {
        shutdownTimer = setTimeout(() => reject(new Error("Preview did not stop")), 10_000);
        shutdownTimer.unref();
      }),
    ]).finally(() => clearTimeout(shutdownTimer));
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(
      (await readdir(join(directory, "dist"))).filter((name) => name.startsWith(".docs-preview-")),
      [],
    );
  },
);
