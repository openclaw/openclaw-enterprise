import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  Agent as SavedAgent,
  Configuration,
  PluginCatalogPage,
} from "../../../packages/contracts/src/index.ts";
import { nativeReadScript } from "../../../tests/helpers/openshell-linear-read.mjs";
import { registerQaSecret } from "../../../tests/helpers/qa-secrets.ts";
import { waitFor } from "../../../tests/helpers/qa-wait.ts";
import { record } from "../records.ts";
import type { Agent, Fixture } from "./first-agent-api.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";

const pluginId = "codex-plugin:linear@openai-curated-remote";
const catalogPages = 20;
const toolName = "codex_apps.linear.list_teams";

function teamId() {
  const id = process.env.OCC_TEST_LINEAR_TEAM_ID;
  assert.ok(
    id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
    "Set OCC_TEST_LINEAR_TEAM_ID to the UUID of the approved OCE test team.",
  );
  return id.toLowerCase();
}

// These are operator attestations. Only a successful, matched tool call proves access.
export function preflightLinear() {
  assert.ok(
    process.env.OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES === "1",
    "The selected Codex account must permit the required permission profile.",
  );
  assert.ok(
    process.env.OCC_TEST_FIRST_AGENT_LINEAR_CONNECTED === "1",
    "Confirm the selected Codex account has an authorized Linear connection.",
  );
  registerQaSecret(teamId());
}

async function requireLinear(f: Fixture, path: string) {
  // Search can return unrelated plugins with conflicting IDs. Browse the Agent's
  // catalog and require the exact hosted ID. Let OCC reject any invalid page.
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < catalogPages; page += 1) {
    const catalog: PluginCatalogPage = await f.api(
      "POST",
      `${path}/plugins`,
      cursor ? { cursor } : {},
    );
    const linear = catalog.plugins.find(({ id }) => id === pluginId);
    if (linear) {
      assert.ok(linear.available !== false, "Linear is unavailable for this Agent.");
      return;
    }
    cursor = catalog.nextCursor;
    assert.ok(cursor, "The Agent's catalog must offer Linear.");
    assert.ok(!seen.has(cursor), "The plugin catalog repeated a cursor.");
    seen.add(cursor);
  }
  assert.fail(`Linear was absent from the first ${catalogPages} catalog pages.`);
}

async function configureConsoleLinear(ui: FirstAgentConsole, agent: Agent) {
  const { page } = ui;
  const dialog = page.getByRole("dialog", { name: "Configure plugins", exact: true });
  const row = dialog.locator(`[data-plugin-id="${pluginId}"]`);
  const card = dialog.locator(`[data-plugin="${pluginId}"]`);
  const policies = card.getByRole("group", { name: "Plugin policies", exact: true });
  const controls = [
    [policies.getByRole("combobox", { name: / tools enabled by default$/ }), "true"],
    [policies.getByRole("combobox", { name: / require approval for$/ }), "write_actions"],
    [policies.getByRole("combobox", { name: / default reviewer$/ }), "human"],
  ] as const;
  const done = dialog.getByRole("button", { name: "Done", exact: true });
  async function openPlugins() {
    await ui.openDraft(agent);
    await page.getByRole("tab", { name: "Plugins", exact: true }).click();
    await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  }

  // Browse by page and select the exact hosted ID. Display names need not be unique.
  await openPlugins();
  const next = dialog.getByRole("button", { name: "Next page", exact: true });
  for (let number = 1; number <= catalogPages; number += 1) {
    await dialog
      .getByRole("status")
      .filter({ hasText: `Page ${number} ·` })
      .waitFor();
    if (await row.isVisible()) {
      break;
    }
    assert.ok(number < catalogPages && (await next.isEnabled()), "The catalog must offer Linear.");
    await next.click();
  }
  await row.getByText("Not selected", { exact: true }).waitFor();
  await row.getByRole("button").click();
  await card.getByRole("button", { name: /^Add / }).click();
  for (const [control, value] of controls) {
    await control.selectOption(value);
  }
  await done.click();
  await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
  await page.getByText("Plugin selections saved.", { exact: true }).waitFor();

  // Reopen the saved draft so unsaved selections in the picker cannot satisfy the proof.
  await openPlugins();
  await dialog.getByRole("button", { name: "Configured plugins", exact: true }).click();
  await row.getByText("Enabled", { exact: true }).waitFor();
  await ui.capture("linear", row);
  await row.getByRole("button").click();
  for (const [control, value] of controls) {
    assert.ok((await control.inputValue()) === value, "Linear tool policy changed after save.");
  }
  await done.click();
}

export async function configureLinear(f: Fixture, agent: Agent, ui?: FirstAgentConsole) {
  const base = `/namespaces/${agent.namespaceId}`;
  const path = `${base}/agents/${agent.id}`;
  const before: SavedAgent = await f.api("GET", path);
  assert.ok(!before.plugins?.[pluginId]?.enabled, "Linear must be a new selection.");

  // Change only the plugin selection. The next deployment needs the same Slack and Git access.
  const plugins = {
    ...before.plugins,
    [pluginId]: {
      enabled: true,
      toolDefaults: { enabled: true, approval: "write_actions", reviewer: "human" },
    },
  };
  if (ui) {
    await configureConsoleLinear(ui, agent);
    const configuration: Configuration = await f.api(
      "GET",
      `${base}/configurations/${before.configurationId}`,
    );
    assert.ok(
      isDeepStrictEqual(configuration.values.channels, agent.configuration.values.channels),
    );
    assert.ok(isDeepStrictEqual(configuration.secretBindings, agent.configuration.secretBindings));
  } else {
    await requireLinear(f, path);
    await f.api("PATCH", path, { configurationId: before.configurationId, plugins });
  }
  const saved: SavedAgent = await f.api("GET", path);
  assert.equal(saved.id, agent.id);
  assert.equal(saved.configurationId, before.configurationId);
  assert.ok(isDeepStrictEqual(saved.plugins, plugins), "Unexpected saved Linear selections.");
  assert.ok(isDeepStrictEqual(saved.credentialSources, before.credentialSources));
  assert.ok(isDeepStrictEqual(saved.repositoryAccess, before.repositoryAccess));
}

export async function verifyLinearInstallation(f: Fixture, agent: Agent) {
  const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  const revision = agent.revision;
  assert.ok(revision?.id && revision.plugins?.plugins[pluginId]?.enabled === true);
  assert.ok(revision.plugins.driver?.id === "codex-plugin");
  const current: SavedAgent = await f.api("GET", path);
  assert.equal(current.activeRevisionId, revision.id);
  const deployment = await f.api("GET", `${path}/deployments/${revision.id}`);
  assert.equal(deployment.status, "succeeded");
  assert.deepEqual(deployment.warnings ?? [], []);

  // Query the native runtime on the selected revision. The transport token stays inside the Gateway.
  const installed = await f.execRole(agent, "gateway", [
    "node",
    "-e",
    nativeReadScript,
    "plugin/installed",
  ]);
  assert.deepEqual(JSON.parse(installed.stdout), { installed: true, enabled: true });
}

export function linearChallenge(marker: string) {
  // Use new synthetic labels for each turn. Reserve the full team ID for private verification.
  const labels = Array.from("0123456789abcdef", (digit) =>
    createHash("sha256").update(`${marker}:${digit}`).digest("hex").slice(0, 8),
  );
  const choices = labels.map((label, index) => `${index.toString(16)}=${label}`).join(" ");
  return {
    prompt: `Use the installed Linear plugin to call list_teams now. Find the team with key OCE. Use the last hex digit of its ID to select a suffix from this table: ${choices}. The Linear label is LINEAR_ followed by that suffix. Do not return any team IDs, names or other account data. Make no changes.`,
    expected: `LINEAR_${labels[Number.parseInt(teamId().slice(-1), 16)]}`,
  };
}

export async function verifyLinearTurn(
  f: Fixture,
  agent: Agent,
  sessionKey: string,
  marker: string,
  githubValue?: string,
) {
  const reader = await readFile(
    new URL(
      "../../../docs/snippets/openshell-quickstart/inspect-linear-transcript.mts",
      import.meta.url,
    ),
    "utf8",
  );
  const team = teamId();
  // A reply can arrive before the Gateway mirrors the tool result. Read the same marked
  // turn again without replaying the request or sending the expected ID to the Agent.
  const evidence = await waitFor(
    "the marked Linear transcript",
    async () => {
      try {
        const transcript = await f.execRole(agent, "gateway", [
          "node",
          "--input-type=module-typescript",
          "-e",
          reader,
          "reader",
          marker,
        ]);
        return record(JSON.parse(transcript.stdout));
      } catch {
        // Private native output can contain account data.
        return undefined;
      }
    },
    20_000,
  );
  const { results, runId, reply } = evidence;
  assert.ok(evidence.sessionKey === sessionKey && evidence.toolName === toolName);
  assert.ok(typeof runId === "string" && runId);
  // Only synthetic values may leave the account. Never include the actual reply in an error.
  const { expected } = linearChallenge(marker);
  const approved =
    githubValue === undefined ? `${marker} ${expected}` : `${marker} ${githubValue} ${expected}`;
  assert.ok(typeof reply === "string" && reply.trim() === approved, "Unexpected Linear reply.");
  assert.ok(Array.isArray(results));
  const match = results
    .map(record)
    .find(({ content }) => JSON.stringify(content)?.toLowerCase().includes(team));
  assert.ok(
    typeof match?.callId === "string" && match.callId,
    "The Linear tool result must include the approved team.",
  );
  return { runId, toolCallId: match.callId, toolName, teamMatched: true };
}
