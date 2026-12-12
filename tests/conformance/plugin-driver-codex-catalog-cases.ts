import assert from "node:assert/strict";
import test from "node:test";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  codexCatalogEntries,
  codexRuntimeReadParams,
} from "../../apps/controller/src/drivers/plugin/runtime-translator.ts";
import {
  calendarPluginId,
  codexCatalogFixture,
  codexSelection,
  linearPluginId,
  thirdPluginId,
  thirdRemotePluginId,
} from "./plugin-driver-fixtures.ts";

test("Codex authorizes only exact, unambiguous hosted plugin routes from the account catalog", async () => {
  const driver = new CodexPluginDriver();
  const selection = codexSelection(thirdPluginId);
  const entry = { id: thirdPluginId, name: "Third", remoteId: thirdRemotePluginId, tools: null };
  const other = { ...entry, id: linearPluginId, remoteId: "another-plugin" };
  const routes = await driver.hostedAccountRequests(selection, async ({ cursor }) =>
    cursor === "next"
      ? { plugins: [entry], nextCursor: null }
      : { plugins: [other], nextCursor: "next" },
  );
  assert.deepEqual(
    routes.filter(({ path }) => path.endsWith("/install")).map(({ path }) => path),
    ["/backend-api/ps/plugins/opaque-third-123/install"],
  );
  for (const plugins of [
    [other],
    [entry, { ...entry, remoteId: "another-match" }],
    [{ ...entry, available: false }],
    [{ ...entry, remoteId: "another-plugin/install" }],
  ]) {
    await assert.rejects(
      driver.hostedAccountRequests(selection, async () => ({ plugins, nextCursor: null })),
      /does not offer/,
    );
  }
});

test("Codex curated catalog discovery projects arbitrary marketplace entries", () => {
  const catalog = codexCatalogEntries(codexCatalogFixture());
  assert.deepEqual(
    catalog.map((entry) => entry.id),
    [linearPluginId, calendarPluginId, thirdPluginId],
  );
  assert.deepEqual(catalog[2], {
    id: thirdPluginId,
    name: "Third Plugin",
    tools: null,
  });
  assert.deepEqual(codexRuntimeReadParams(codexSelection(thirdPluginId), codexCatalogFixture()), [
    { remoteMarketplaceName: "openai-curated-remote", pluginName: thirdRemotePluginId },
  ]);
});
