import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import { observeQaDeployment } from "../../../tests/helpers/qa-agent-deployment.ts";
import { createQaBrowser } from "../../../tests/helpers/qa-browser.mjs";
import { record } from "../records.ts";
import { runFirstAgent, type Agent, type Fixture } from "./first-agent-api.ts";
import { captureConsoleAgent, createConsoleAgent } from "./first-agent-console-create.ts";
import { sendConsoleChat } from "./first-agent-console-chat.ts";

type SavedView = "agent" | "slack" | "github" | "linear";

export class FirstAgentConsole {
  readonly page: Page;
  readonly fixture: Fixture;
  readonly proof: SavedView[] = [];

  constructor(page: Page, fixture: Fixture) {
    this.page = page;
    this.fixture = fixture;
  }

  async openAgent(agent: { id: string }, draft = false) {
    const url = new URL("/console/agents/" + encodeURIComponent(agent.id), this.fixture.consoleUrl);
    url.searchParams.set("namespace", this.fixture.namespace.id);
    if (draft) {
      url.searchParams.set("revision", "draft");
    }
    const response = await this.page.goto(url.href);
    assert.ok(response?.ok());
    await this.page.getByRole("tab", { name: "Configuration", exact: true }).waitFor();
    if (draft) {
      await this.page
        .locator('#revision-selector option[value="draft"]:checked')
        .waitFor({ state: "attached" });
    }
  }

  async openDraft(agent: Agent) {
    await this.openAgent(agent, true);
  }

  // Keep only the names of verified views. The DOM and network responses can
  // contain account IDs, private repository names and credential references.
  async capture(view: SavedView, locator: Locator) {
    await locator.waitFor({ state: "visible" });
    assert.equal(locator.page(), this.page);
    const url = new URL(this.page.url());
    assert.equal(url.origin, this.fixture.consoleUrl);
    assert.equal(url.searchParams.get("namespace"), this.fixture.namespace.id);
    this.proof.push(view);
  }

  async create(
    name: string,
    model: string,
    sourceId: string,
    config: { values: Record<string, unknown> },
  ) {
    return createConsoleAgent(this, this.fixture, name, model, sourceId, config);
  }

  async verifyCreated(agent: Agent) {
    await captureConsoleAgent(this, agent);
  }

  async deploy(agent: Agent) {
    await this.openDraft(agent);
    const page = this.page;
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByLabel("Development mode", { exact: true }).check();
    const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}/deploy`;
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (res) => res.url() === this.fixture.consoleUrl + path && res.request().method() === "POST",
        { timeout: 90_000 },
      ),
      page.getByRole("button", { name: "Deploy new version", exact: true }).click(),
    ]);
    assert.equal(submitted.status(), 202);
    agent.stopped = false;
    const revision = record(record(await submitted.json()).data);
    const id = revision.id;
    assert.ok(typeof id === "string" && id && revision.configurationId === agent.configurationId);
    await page.waitForURL((url) => url.searchParams.get("revision") === id);
    return observeQaDeployment(this.fixture, agent, { ...revision, id });
  }

  async chat(agent: Agent, message: string, expected: string, reopen?: string) {
    return sendConsoleChat(this, agent, message, expected, reopen);
  }
}

async function openConsole(f: Fixture) {
  const { page } = await createQaBrowser(f, { themed: false });
  page.setDefaultTimeout(60_000);
  const agents = new URL("/console/agents", f.consoleUrl);
  agents.searchParams.set("namespace", f.namespace.id);
  const response = await page.goto(agents.href);
  assert.ok(response?.ok());
  await page.getByRole("heading", { name: "No Agents yet", exact: true }).waitFor();
  return new FirstAgentConsole(page, f);
}

if (import.meta.main) {
  await runFirstAgent(openConsole);
}
