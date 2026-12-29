import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { chromium, type Browser, type Request } from "playwright";

import { watchBrowserContext } from "../helpers/browser-failure-diagnostics.ts";
import {
  createDocsFixture,
  repositoryRoot,
  spawnDocsPreview,
  waitForDocsPreview,
} from "../helpers/docs-site.ts";
import { stopProcess } from "../helpers/stop-process.ts";
import { waitUntil } from "../helpers/wait-for.ts";

test(
  "watch preview keeps navigation, search and reloads working past six tabs",
  { timeout: 120_000 },
  async (t) => {
    const preview: {
      child?: ReturnType<typeof spawnDocsPreview>;
      browser?: Browser;
      diagnostics?: Awaited<ReturnType<typeof watchBrowserContext>>;
    } = {};
    const { directory } = await createDocsFixture(t, "enterprise-docs-tabs-", {
      pages: ["README", "guide"],
      logo: true,
      async beforeRemove() {
        try {
          await preview.diagnostics?.capture();
          await preview.browser?.close();
        } finally {
          if (preview.child?.pid !== undefined) {
            await stopProcess(preview.child, { graceMs: 5_000 });
          }
        }
      },
    });
    await mkdir(join(directory, "scripts"));
    await symlink(
      join(repositoryRoot, "scripts/docs-site"),
      join(directory, "scripts/docs-site"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const guide = join(directory, "docs/guide.md");
    await writeFile(join(directory, "docs/README.md"), "# Home\n");
    await writeFile(guide, "# Guide\n\n## Notes\n\nOriginal notes\n");
    preview.child = spawnDocsPreview(directory, "--watch");
    const origin = await waitForDocsPreview(preview.child);
    await waitUntil("first docs build", async () => (await fetch(origin, { method: "HEAD" })).ok, {
      timeoutMs: 30_000,
      intervalMs: 100,
    });

    const executablePath = process.env.OCC_TEST_BROWSER_EXECUTABLE;
    preview.browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath, chromiumSandbox: true } : {}),
    });
    const context = await preview.browser.newContext();
    preview.diagnostics = await watchBrowserContext(t, context);

    // All seven navigations and the search read must share Chromium's HTTP/1.1 pool.
    // A separate Node request can succeed even when every browser slot is occupied.
    const first = await context.newPage();
    assert.equal((await first.goto(origin))?.status(), 200);
    const tabs = [];
    for (let i = 1; i <= 6; i++) {
      const page = await context.newPage();
      const url = `${origin}/guide/?tab=${i}#notes`;
      assert.equal((await page.goto(url, { timeout: 10_000 }))?.status(), 200);
      tabs.push({ page, url });
    }
    const search = await first.evaluate(async () => {
      const response = await fetch("/pagefind/pagefind.js", {
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok && (await response.arrayBuffer()).byteLength > 0;
    });
    assert.ok(search);

    // Closing the first tab must not stop updates in the others.
    await first.close();

    // Cancel one document request, leaving the old page responsible for the next edit.
    const [interrupted, ...others] = tabs;
    const [control] = others;
    assert.ok(interrupted && control);
    const original = await interrupted.page.evaluateHandle(() => document);
    const isMainDocument = (request: Request) =>
      request.isNavigationRequest() && request.frame() === interrupted.page.mainFrame();
    let attempts = 0;
    interrupted.page.on("request", (request) => {
      if (isMainDocument(request)) {
        attempts++;
      }
    });
    await interrupted.page.route(
      (url) => url.pathname === "/guide/",
      (route) => route.abort("aborted"),
      { times: 1 },
    );
    const [failed] = await Promise.all([
      interrupted.page.waitForEvent("requestfailed", {
        predicate: isMainDocument,
        timeout: 30_000,
      }),
      writeFile(guide, "# Guide\n\n## Notes\n\nFirst edit\n"),
      ...others.map(({ page }) =>
        page.getByText("First edit", { exact: true }).waitFor({ timeout: 30_000 }),
      ),
    ]);
    assert.equal(failed.failure()?.errorText, "net::ERR_ABORTED");

    const revision = await control.page
      .locator("script[data-docs-preview]")
      .getAttribute("data-docs-preview");
    assert.ok(revision);
    const stateUrl = `${origin}/__docs_preview/state`;
    const poll = await interrupted.page.waitForResponse(stateUrl, { timeout: 10_000 });
    assert.equal(poll.status(), 200);
    assert.deepEqual(await poll.json(), { revision, error: "" });
    // The client schedules the next poll only after it handles this response.
    await interrupted.page.waitForRequest(stateUrl, { timeout: 10_000 });
    assert.equal(attempts, 1);
    assert.ok(await interrupted.page.evaluate((doc) => doc === document, original));
    assert.ok(await interrupted.page.getByText("Original notes", { exact: true }).isVisible());
    await original.dispose();

    await writeFile(guide, "# Guide\n\n## Notes\n\nSecond edit\n");
    for (const { page, url } of tabs) {
      await page.getByText("Second edit", { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal(page.url(), url);
    }
    assert.equal(attempts, 2);
  },
);
