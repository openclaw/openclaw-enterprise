import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";

import type { Preset } from "../../packages/contracts/src/index.ts";
import {
  PresetResponse,
  type ConfigurationWire,
} from "../../packages/contracts/src/api/resources.ts";
import { createConsoleAppFixture as createBaseConsoleAppFixture } from "../helpers/console-app.mjs";
import type { nativeValues } from "./console-agents-browser-helpers.ts";

export type ConsoleFixture = Awaited<ReturnType<typeof createBaseConsoleAppFixture>>;
export type FixtureResponse<Data> = Omit<Awaited<ReturnType<ConsoleFixture["request"]>>, "data"> & {
  data: Data;
};
export type ModelConfiguration = ConfigurationWire & { values: ReturnType<typeof nativeValues> };

export async function createPreset(fixture: ConsoleFixture, namespaceId: string, body: unknown) {
  const response = await fixture.request("POST", `/namespaces/${namespaceId}/presets`, { body });
  return fixture.fixtureResponse(response, 201, PresetResponse, "create Preset").data;
}

export async function readPreset(fixture: ConsoleFixture, namespaceId: string, presetId: string) {
  const response = await fixture.request("GET", `/namespaces/${namespaceId}/presets/${presetId}`);
  return fixture.fixtureResponse(response, 200, PresetResponse, "read Preset").data;
}

// The Preset list returns summaries; the template comes from the exact Preset (finding 1323).
export async function presetTemplate(
  fixture: ConsoleFixture,
  namespaceId: string,
  presetId: string,
) {
  const preset = await readPreset(fixture, namespaceId, presetId);
  return preset.template;
}

export const defaultCodexPreset: Pick<Preset, "name" | "template"> = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);

// Default Presets also select the filesystem Configuration Driver (native value validation).
export const createConsoleAppFixture = (
  t: TestContext,
  options: {
    defaultPresets?: (typeof defaultCodexPreset)[];
    filesystemConfiguration?: boolean;
    modelProvider?: import("../../apps/controller/src/drivers/compute/model-provider.ts").ModelProviderConfiguration;
  } = {},
) =>
  createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    dedicatedModelDelivery: () => "direct" as const,
    ...options,
  });

export async function presetNamespace(t: TestContext, label: string) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace(label, { ready: true });
  return { fixture, namespace };
}
