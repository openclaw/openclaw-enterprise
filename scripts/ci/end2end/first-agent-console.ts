import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { Locator, Page } from "playwright";
import type {
  AgentRevisionListResponse,
  AgentWire,
  ConfigurationWire,
} from "../../../packages/contracts/src/api/resources.ts";
import { observeQaDeployment } from "../../../tests/helpers/qa-agent-deployment.ts";
import { createQaBrowser } from "../../../tests/helpers/qa-browser.mjs";
import { waitFor } from "../../../tests/helpers/qa-wait.ts";
import { optionalRecord, record } from "../records.ts";
import { runFirstAgent, stage, type Agent, type Fixture } from "./first-agent-api.ts";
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

  // A browser deadline can end the request after OCC starts work. Follow the
  // Console's instruction to inspect saved state. Never repeat the deploy POST.
  private async inspectDeployment(agent: Agent, path: string) {
    const previous = record(agent.revision);
    assert.ok(typeof previous.id === "string");
    await this.page.getByText(/^Outcome unknown\. The result could not be confirmed\./).waitFor();
    const next = await waitFor(
      "one new version after the interrupted request",
      async () => {
        const versions: AgentRevisionListResponse["data"] = await this.fixture.api("GET", path);
        const [latest, prior] = versions;
        assert.ok(latest);
        if (latest.id === previous.id) {
          return undefined;
        }
        assert.ok(prior && prior.id === previous.id && prior.revision === previous.revision);
        assert.equal(latest.revision, prior.revision + 1);
        return latest;
      },
      45_000,
    );
    await this.openDraft(agent);
    await this.page.getByLabel("Viewing version", { exact: true }).selectOption(next.id);
    const saved = record(await this.fixture.api("GET", path + "/" + next.id));
    assert.ok(saved.id === next.id && saved.revision === next.revision);
    stage("inspect the new version in the Console after an interrupted request");
    return saved;
  }

  async deploy(agent: Agent) {
    await this.openDraft(agent);
    const page = this.page;
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByLabel("Development mode", { exact: true }).check();
    const base = `/namespaces/${agent.namespaceId}`;
    const path = `${base}/agents/${agent.id}`;
    const draft: AgentWire = await this.fixture.api("GET", path);
    assert.equal(draft.configurationId, agent.configurationId);
    const configuration: ConfigurationWire = await this.fixture.api(
      "GET",
      base + "/configurations/" + draft.configurationId,
    );
    stage("select Deploy new version");
    const [request] = await Promise.all([
      page.waitForRequest(
        (req) =>
          req.url() === this.fixture.consoleUrl + path + "/deploy" && req.method() === "POST",
      ),
      page.getByRole("button", { name: "Deploy new version", exact: true }).click(),
    ]);
    const started = performance.now();
    agent.stopped = false;
    stage("submitted the Console deployment request");
    const submitted = await request.response();
    let revision: Record<string, unknown> | undefined;
    if (submitted) {
      stage("Console deployment HTTP " + submitted.status());
      assert.equal(submitted.status(), 202);
      // A transport failure can also arrive after the 202 headers. A complete
      // but invalid response must fail the check, just like an HTTP refusal.
      const body = await submitted.body().catch(() => undefined);
      if (body) {
        revision = record(record(JSON.parse(body.toString("utf8"))).data);
      }
    }
    if (!revision) {
      assert.ok(request.failure());
      stage(
        "Console deployment response lost after " + Math.round(performance.now() - started) + " ms",
      );
      revision = await this.inspectDeployment(agent, path + "/revisions");
    }
    const id = revision.id;
    assert.ok(typeof id === "string" && id && revision.configurationId === agent.configurationId);
    assert.ok(
      revision.development === true &&
        revision.agentId === agent.id &&
        revision.namespaceId === agent.namespaceId,
    );
    // OCC adds a workspace and Gateway defaults to the rendered settings.
    // Compare the saved generation and the fields this journey changes.
    assert.equal(revision.configurationGeneration, configuration.generation);
    assert.ok(
      isDeepStrictEqual(
        record(revision.configuration).channels,
        record(configuration.values).channels,
      ),
    );
    assert.ok(
      isDeepStrictEqual(optionalRecord(revision.plugins)?.plugins ?? {}, draft.plugins ?? {}),
    );
    const grants = draft.repositoryAccess?.repositories.map(({ repository, access }) => ({
      repository,
      access,
    }));
    assert.ok(
      isDeepStrictEqual(optionalRecord(revision.repositoryCredentials)?.grants ?? [], grants ?? []),
    );
    await page.waitForURL((url) => url.searchParams.get("revision") === id);
    await page.waitForFunction((expected) => {
      const selected = document.querySelector<HTMLOptionElement>(
        "#revision-selector option:checked",
      );
      return selected?.value === expected && !selected.disabled;
    }, id);
    stage("opened the deployed version in the Console");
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
