import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { chromium, type Browser } from "playwright";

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
    await symlink(join(repositoryRoot, "scripts/docs-site"), join(directory, "scripts/docs-site"));
    const guide = join(directory, "docs/guide.md");
    await writeFile(join(directory, "docs/README.md"), "# Home\n");
    await writeFile(guide, "# Guide\n\n## Notes\n");
    preview.child = spawnDocsPreview(directory, "--watch");
    const origin = await waitForDocsPreview(preview.child);
    await waitUntil(
      "first docs build",
      async () => (await fetch(origin, { method: "HEAD" })).ok,
      { timeoutMs: 30_000, intervalMs: 100 },
    );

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
    await Promise.all([
      ...tabs.map(({ page }) => page.waitForEvent("load", { timeout: 30_000 })),
      writeFile(guide, "# Updated guide\n\n## Notes\n"),
    ]);
    for (const { page, url } of tabs) {
      assert.equal(page.url(), url);
    }
  },
);
