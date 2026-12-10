import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  AgentPluginCatalogResponse,
  AgentPluginDetailsResponse,
  InstallationResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { accessToken, createDiscoveryConsole, remoteId } from "./plugin-discovery-api-fixture.ts";

export async function usesEachHarnessCatalog(t: TestContext) {
  const fixture = await createDiscoveryConsole(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Mixed plugin catalogs", { ready: true });
  const source = await fixture.createStaticSource(namespace.id, "Discovery Source", accessToken);
  const path = `/namespaces/${namespace.id}/agents/plugins`;
  fixture.controller.installPluginDrivers([new OCCPluginDriver(), new CodexPluginDriver()]);
  const installation = await fixture.request("GET", "/installation");
  const capabilities = fixture.fixtureResponse(
    installation,
    200,
    InstallationResponse,
    "installation",
  ).data.capabilities;
  assert.ok(capabilities?.pluginCatalogs);
  assert.deepEqual(
    Object.fromEntries(
      capabilities.pluginCatalogs.map(({ harnessId, pluginPolicies, pluginDiscovery }) => {
        const driver = pluginPolicies.driver;
        assert.ok(typeof driver === "object" && driver !== null && "id" in driver);
        return [
          harnessId + "/" + pluginDiscovery?.catalog,
          [driver.id, pluginDiscovery?.credential],
        ];
      }),
    ),
    {
      "openclaw/combined": ["occ-plugin", "none"],
      "codex/default": ["codex-plugin", "required"],
      "codex/namespace": ["occ-plugin", "none"],
    },
  );
  // The same caller can read the local catalog without disclosing its model credential.
  const harnessId = "openclaw";
  const page = await fixture.request("POST", path, { body: { harnessId, q: "Google Workspace" } });
  const catalog = fixture.fixtureResponse(
    page,
    200,
    AgentPluginCatalogResponse,
    "Harness catalog",
  ).data;
  const entry = catalog.plugins.find((item) => item.name === "Google Workspace");
  assert.ok(entry, JSON.stringify(catalog));
  const details = await fixture.request("POST", `${path}/details`, {
    body: { harnessId, pluginId: entry.id },
  });
  assert.equal(
    fixture.fixtureResponse(details, 200, AgentPluginDetailsResponse, "details").data.id,
    entry.id,
  );

  for (const [suffix, body] of [
    ["", {}],
    ["/details", { pluginId: remoteId }],
  ] as const) {
    const missing = await fixture.request("POST", `${path}${suffix}`, {
      body: { harnessId: "codex", ...body },
    });
    assertApiError(missing, 400, "PLUGIN_DISCOVERY_CREDENTIALS_REJECTED");
  }
  for (const body of [
    { q: "Linear" },
    { harnessId: "unknown", q: "Linear" },
    { sourceId: source.id },
    { harnessId: "openclaw", sourceId: source.id },
  ]) {
    const rejected = await fixture.request("POST", path, { body });
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  }
}
