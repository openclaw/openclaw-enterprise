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

test("Hosted discovery cannot authorize credential routes for unapproved plugins", () => {
  const driver = new CodexPluginDriver();
  // A live catalog can include an unknown ID or an app without a supported hosted release.
  for (const id of [thirdPluginId, "codex-plugin:sentry@openai-curated-remote"]) {
    assert.throws(
      () => driver.hostedAccountRequests({ [id]: { enabled: true } }),
      /no approved hosted account routes/,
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
