// Exercise the operator's real Console sign-in and Open Agent UI launch. Keep
// browser credentials and conversation history on this runner.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
// Synchronous reads: a rejected fs/promises read has no caller frame for the location.
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import type { Browser, Page, WebSocket } from "playwright";
import { textFromFrame, waitForStockUi } from "../../../tests/helpers/native-ui-chat.ts";
import { launchTrustingBrowser } from "../../../tests/helpers/trusted-chromium.ts";
import { isRecord } from "../records.ts";

// Playwright runs these calls in the stock UI's page context.
declare const openclawControlUi: {
  navigate(route: "sessions", location: { pathname: string; search: string }): void;
  snapshot(): {
    basePath: string;
    gatewayPhase: string | null;
    routeReady: boolean;
    sessionKey: string | null;
  };
};

type BrowserHistory = {
  agent: string;
  namespace: string;
  sessionKey: string;
  sessionId: string;
  preference: string;
};

export type FrameDropReason =
  "missingSessionKey" | "isError" | "aborted" | "errorStop" | "toolUse" | "nonTerminal";

export type ClassifiedFrame =
  | { kind: "other" }
  | {
      kind: "dropped";
      reason: FrameDropReason;
      assistant: boolean;
      sessionKey?: string | undefined;
    }
  | { kind: "assistant"; sessionKey: string; text: string };

const maxDiagnosticCounter = 999_999_999;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildExpectedTokenPattern(expected: string): RegExp | undefined {
  if (expected.length === 0) {
    return undefined;
  }
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(expected)}(?![A-Za-z0-9_-])`);
}

function normalizeForEchoCheck(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
}

function promptEchoCandidates(prompt: string, expected: string): string[] {
  const normalizedPrompt = normalizeForEchoCheck(prompt);
  if (normalizedPrompt.length === 0) {
    return [];
  }
  const candidates = [normalizedPrompt];
  const segments = prompt
    .trim()
    .replace(/[.!?]+$/, "")
    .split(/(?:[.!?]+(?:\s+|$)|[\r\n]+)/)
    .map((segment) => normalizeForEchoCheck(segment))
    .filter((segment) => segment.length > 0);
  const lastClause = segments.at(-1);
  const normalizedExpected = normalizeForEchoCheck(expected);
  if (
    lastClause !== undefined &&
    lastClause !== normalizedPrompt &&
    normalizedExpected.length > 0 &&
    /\breply with\b/.test(lastClause) &&
    lastClause.includes(normalizedExpected)
  ) {
    candidates.push(lastClause);
  }
  return candidates;
}

function isPromptEcho(text: string, candidates: readonly string[]): boolean {
  if (candidates.length === 0) {
    return false;
  }
  const normalizedText = normalizeForEchoCheck(text);
  return candidates.some((candidate) => normalizedText.includes(candidate));
}

function clampDiagnosticCounter(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(maxDiagnosticCounter, Math.trunc(value));
}

export type AssistantFrameCounters = {
  total: number;
  assistant: number;
  missingSessionKey: number;
  wrongSessionKey: number;
  isError: number;
  aborted: number;
  errorStop: number;
  toolUse: number;
  nonTerminal: number;
  promptEcho: number;
  textMismatch: number;
};

export function createAssistantFrameCounters(): AssistantFrameCounters {
  return {
    total: 0,
    assistant: 0,
    missingSessionKey: 0,
    wrongSessionKey: 0,
    isError: 0,
    aborted: 0,
    errorStop: 0,
    toolUse: 0,
    nonTerminal: 0,
    promptEcho: 0,
    textMismatch: 0,
  };
}

export function classifyAssistantFrame(frameText: string): ClassifiedFrame {
  let event: unknown;
  try {
    event = JSON.parse(frameText);
  } catch {
    return { kind: "other" };
  }
  if (!isRecord(event) || event.type !== "event" || !isRecord(event.payload)) {
    return { kind: "other" };
  }
  const { message, sessionKey } = event.payload;
  const normalizedSessionKey =
    typeof sessionKey === "string" && sessionKey.length > 0 ? sessionKey : undefined;
  if (!isRecord(message)) {
    if (event.event === "chat" && event.payload.state === "aborted") {
      return {
        kind: "dropped",
        reason: "aborted",
        assistant: false,
        sessionKey: normalizedSessionKey,
      };
    }
    if (event.event === "chat" && event.payload.state === "error") {
      return {
        kind: "dropped",
        reason: "errorStop",
        assistant: false,
        sessionKey: normalizedSessionKey,
      };
    }
    return { kind: "other" };
  }
  if (message.role !== "assistant") {
    return { kind: "other" };
  }
  if (normalizedSessionKey === undefined) {
    return { kind: "dropped", reason: "missingSessionKey", assistant: true };
  }
  if (message.isError) {
    return {
      kind: "dropped",
      reason: "isError",
      assistant: true,
      sessionKey: normalizedSessionKey,
    };
  }
  const { content, stopReason } = message;
  if (stopReason === "aborted" || (event.event === "chat" && event.payload.state === "aborted")) {
    return {
      kind: "dropped",
      reason: "aborted",
      assistant: true,
      sessionKey: normalizedSessionKey,
    };
  }
  if (stopReason === "error" || (event.event === "chat" && event.payload.state === "error")) {
    return {
      kind: "dropped",
      reason: "errorStop",
      assistant: true,
      sessionKey: normalizedSessionKey,
    };
  }
  if (stopReason === "toolUse") {
    return {
      kind: "dropped",
      reason: "toolUse",
      assistant: true,
      sessionKey: normalizedSessionKey,
    };
  }
  const terminal =
    (event.event === "chat" && event.payload.state === "final") ||
    (event.event === "session.message" &&
      isRecord(message.__openclaw) &&
      message.__openclaw.runTerminal === true);
  if (!terminal) {
    return {
      kind: "dropped",
      reason: "nonTerminal",
      assistant: true,
      sessionKey: normalizedSessionKey,
    };
  }
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: readonly unknown[] = content;
    for (const part of parts) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        text += part.text;
      }
    }
  }
  return { kind: "assistant", sessionKey: normalizedSessionKey, text };
}

export function evaluateAssistantFrames(
  frames: readonly ClassifiedFrame[],
  options: {
    prompt: string;
    expected: string;
    sessionKey?: string | undefined;
    counters?: AssistantFrameCounters | undefined;
    startIndex?: number | undefined;
  },
):
  | { matched: true; sessionKey: string; nextIndex: number; counters: AssistantFrameCounters }
  | { matched: false; nextIndex: number; counters: AssistantFrameCounters } {
  const counters = options.counters ?? createAssistantFrameCounters();
  const startIndex = options.startIndex ?? 0;
  const echoCandidates = promptEchoCandidates(options.prompt, options.expected);
  const expectedPattern = buildExpectedTokenPattern(options.expected);
  for (let index = startIndex; index < frames.length; index += 1) {
    const frame = frames[index];
    if (!frame) {
      continue;
    }
    counters.total += 1;
    if (frame.kind === "other") {
      continue;
    }
    if (frame.kind === "dropped") {
      if (frame.assistant) {
        counters.assistant += 1;
      }
      if (
        options.sessionKey !== undefined &&
        frame.sessionKey !== undefined &&
        frame.sessionKey !== options.sessionKey
      ) {
        counters.wrongSessionKey += 1;
        continue;
      }
      counters[frame.reason] += 1;
      continue;
    }
    counters.assistant += 1;
    if (options.sessionKey !== undefined && frame.sessionKey !== options.sessionKey) {
      counters.wrongSessionKey += 1;
      continue;
    }
    if (isPromptEcho(frame.text, echoCandidates)) {
      counters.promptEcho += 1;
      continue;
    }
    if (expectedPattern === undefined || !expectedPattern.test(frame.text)) {
      counters.textMismatch += 1;
      continue;
    }
    return { matched: true, sessionKey: frame.sessionKey, nextIndex: index + 1, counters };
  }
  return { matched: false, nextIndex: frames.length, counters };
}

export function formatTerminalAssistantTimeoutError(counters: AssistantFrameCounters): string {
  const summary = [
    `total=${clampDiagnosticCounter(counters.total)}`,
    `assistant=${clampDiagnosticCounter(counters.assistant)}`,
    `missingSessionKey=${clampDiagnosticCounter(counters.missingSessionKey)}`,
    `wrongSessionKey=${clampDiagnosticCounter(counters.wrongSessionKey)}`,
    `isError=${clampDiagnosticCounter(counters.isError)}`,
    `aborted=${clampDiagnosticCounter(counters.aborted)}`,
    `errorStop=${clampDiagnosticCounter(counters.errorStop)}`,
    `toolUse=${clampDiagnosticCounter(counters.toolUse)}`,
    `nonTerminal=${clampDiagnosticCounter(counters.nonTerminal)}`,
    `promptEcho=${clampDiagnosticCounter(counters.promptEcho)}`,
    `textMismatch=${clampDiagnosticCounter(counters.textMismatch)}`,
  ].join(" ");
  return `Expected a new terminal assistant message (${summary})`;
}

let stage = "initialize";
let browser: Browser | undefined;

export async function nativeAgentOrigin(
  owner: Page,
  namespace: string,
  agent: string,
  revision: string,
  nativeAdminDomain: string,
) {
  const access = await owner.evaluate(async (path) => {
    const response = await fetch(path, { mode: "same-origin", redirect: "error" });
    if (!response.ok) {
      throw new Error("Native Agent access failed");
    }
    const envelope: unknown = await response.json();
    if (typeof envelope !== "object" || envelope === null || !("data" in envelope)) {
      throw new Error("Native Agent access response is missing data");
    }
    return envelope.data;
  }, `/namespaces/${namespace}/agents/${agent}/native-admin`);
  assert.ok(isRecord(access));
  assert.equal(access.activeRevisionId, revision);
  assert.equal(access.status, "available");
  assert.ok(typeof access.origin === "string");
  const nativeOrigin = new URL(access.origin);
  assert.equal(nativeOrigin.protocol, "https:");
  assert.ok(nativeOrigin.hostname.endsWith("." + nativeAdminDomain));
  assert.equal(nativeOrigin.port, new URL(owner.url()).port);
  return nativeOrigin;
}

export async function openAgent(
  consolePage: Page,
  origin: string,
  sessionKey?: string,
  observeSocket?: (socket: WebSocket) => void,
) {
  const [page] = await Promise.all([
    consolePage.waitForEvent("popup", { timeout: 60_000 }),
    consolePage.getByRole("link", { name: "Open Agent UI", exact: true }).click(),
  ]);
  await page.waitForURL((url) => url.origin === origin, { timeout: 60_000 });
  const frames: ClassifiedFrame[] = [];
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).origin !== origin.replace("https:", "wss:")) {
      return;
    }
    observeSocket?.(ws);
    ws.on("framereceived", (frame) => {
      frames.push(classifyAssistantFrame(textFromFrame(frame)));
    });
  });
  // A document request for a chat permalink reads public chat publications.
  // Load the signed-in UI first, then open the private chat from its history.
  const response = await page.goto(new URL("/new", origin).href);
  if (!response?.ok()) {
    console.error("Control UI navigation HTTP " + (response?.status() ?? 0));
    throw new Error("Control UI navigation failed");
  }
  await waitForStockUi(page);
  if (sessionKey !== undefined) {
    stage = "search signed-in session history";
    await page.waitForFunction(
      () => {
        const state = openclawControlUi.snapshot();
        return state.gatewayPhase === "connected" && state.routeReady;
      },
      undefined,
      { timeout: 60_000 },
    );
    const key = await page.evaluate((value) => CSS.escape(value), sessionKey);
    await page.evaluate((sessionKey) => {
      const app = openclawControlUi;
      app.navigate("sessions", {
        pathname: app.snapshot().basePath + "/sessions",
        search: "?" + new URLSearchParams({ session: sessionKey, status: "all" }),
      });
    }, sessionKey);
    await page.waitForURL((url) => url.origin === origin && url.pathname === "/sessions", {
      timeout: 60_000,
    });

    // The displayed title can change and selection controls only appear in
    // selection mode. The session list keeps the full key on the parent row.
    stage = "open matching session history row";
    const row = page.getByRole("listitem").locator(`.session-row[data-session-key="${key}"]`);
    await row.locator("a.session-row__main[href]").click({ timeout: 60_000 });

    stage = "verify original session selected";
    await page.waitForFunction(
      (sessionKey) => {
        const state = openclawControlUi.snapshot();
        return (
          state.gatewayPhase === "connected" && state.routeReady && state.sessionKey === sessionKey
        );
      },
      sessionKey,
      { timeout: 90_000 },
    );
    assert.equal(new URL(page.url()).origin, origin);
  }
  async function send(prompt: string, expected: string, newChat = false) {
    const editor = page.locator(".agent-chat__composer-combobox > textarea").first();
    await editor.fill(prompt);
    let nextIndex = frames.length;
    const counters = createAssistantFrameCounters();
    await page
      .getByRole("button", { name: newChat ? "Start session" : "Send message", exact: true })
      .click();
    const deadline = Date.now() + 360_000;
    for (;;) {
      const result = evaluateAssistantFrames(frames, {
        prompt,
        expected,
        sessionKey,
        counters,
        startIndex: nextIndex,
      });
      nextIndex = result.nextIndex;
      if (result.matched) {
        return result.sessionKey;
      }
      if (Date.now() >= deadline) {
        break;
      }
      await delay(500);
    }
    const timeoutMessage = formatTerminalAssistantTimeoutError(counters);
    console.error(timeoutMessage);
    throw new Error(timeoutMessage);
  }
  return { page, send };
}

function selectedAgent() {
  const { agent, revision } = process.env;
  assert.ok(agent && revision);
  return { agent, revision };
}

async function main() {
  stage = "initialize";
  browser = undefined;
  try {
    const phase = process.argv[2];
    assert.ok(phase === "bootstrap" || phase === "onboard" || phase === "final");
    const { RUN_DIR, CONSOLE_ORIGIN, namespace } = process.env;
    assert.ok(RUN_DIR && CONSOLE_ORIGIN && namespace);
    const target = phase === "bootstrap" ? undefined : selectedAgent();
    const stateDir = join(RUN_DIR, "k3d-state");
    const historyFile = join(RUN_DIR, "browser-conversation.json");
    const state: unknown = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    assert.ok(isRecord(state));
    const { browserOrigin, cluster, nativeAdminDomain } = state;
    assert.ok(typeof cluster === "string" && typeof nativeAdminDomain === "string");
    const origin = new URL(CONSOLE_ORIGIN);
    assert.equal(origin.origin, browserOrigin);
    assert.equal(origin.hostname, `console.${cluster}.oce.localhost`);
    assert.equal(origin.protocol, "https:");
    const browserDir = join(RUN_DIR, `browser-${phase}`);
    await mkdir(browserDir, { mode: 0o700 });
    stage = "launch trusted Chromium";
    browser = await launchTrustingBrowser(chromium, browserDir, {
      caFiles: [join(stateDir, "browser-ca.crt")],
      hosts: [
        { host: origin.hostname, address: "127.0.0.1" },
        { host: `*.${nativeAdminDomain}`, address: "127.0.0.1" },
        { host: "*", address: "~NOTFOUND" },
      ],
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    const allowed = new Set([origin.origin]);
    await context.route("**/*", (route) =>
      allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
    );
    stage = "sign in to Console";
    const owner = await context.newPage();
    const loaded = await owner.goto(new URL("/console/", origin).href);
    assert.equal((await loaded?.serverAddr())?.ipAddress, "127.0.0.1");
    await owner.getByLabel("Email", { exact: true }).fill("admin@development.openclaw.invalid");
    assert.equal(new URL(owner.url()).origin, origin.origin);
    await owner
      .getByLabel("Password", { exact: true })
      .fill(readFileSync(join(stateDir, "initial-admin-password"), "utf8").trim());
    const [login] = await Promise.all([
      owner.waitForResponse(
        (res) =>
          res.url() === origin.origin + "/api/auth/sign-in/email" &&
          res.request().method() === "POST",
      ),
      owner.getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    await owner.getByLabel("Password", { exact: true }).waitFor({ state: "hidden" });
    if (!target) {
      stage = "open the empty Agents page";
      const agents = new URL("/console/agents", origin);
      agents.searchParams.set("namespace", namespace);
      await owner.goto(agents.href);
      await owner.getByRole("heading", { name: "No Agents yet", exact: true }).waitFor();
      return;
    }
    const { agent, revision } = target;
    stage = "resolve the running revision";
    const detail = new URL(`/console/agents/${agent}`, origin);
    detail.search = new URLSearchParams({ namespace, revision, tab: "workspace" }).toString();
    await owner.goto(detail.href);
    assert.equal(new URL(owner.url()).origin, origin.origin);
    const nativeOrigin = await nativeAgentOrigin(
      owner,
      namespace,
      agent,
      revision,
      nativeAdminDomain,
    );
    allowed.add(nativeOrigin.origin);

    let history: BrowserHistory;
    if (phase === "onboard") {
      stage = "complete onboarding";
      const ui = await openAgent(owner, nativeOrigin.origin);
      const id = randomUUID().slice(0, 8);
      const name = "Wren-" + id;
      const preference = "saffron-" + randomUUID();
      const marker = "OCE_ONBOARDED_" + id;
      const sessionKey = await ui.send(
        `Complete first-run onboarding in this workspace. Your name is ${name}; my name is Alex, and my preferred project color is ${preference}. Use sensible defaults for the rest. Save your name to IDENTITY.md and my preference to USER.md. Follow BOOTSTRAP.md and remove it when finished. Then reply with exactly ${marker}.`,
        marker,
        true,
      );
      const sessionId = /^agent:main:dashboard:([a-f0-9-]{36})$/.exec(sessionKey)?.[1];
      assert.ok(sessionId);
      await ui.page.waitForURL((url) => url.pathname.startsWith("/chat/main/"));
      history = {
        agent,
        namespace,
        sessionKey,
        sessionId,
        preference,
      };
      stage = "verify Workspace identity and preference";
      await owner.reload();
      for (const [filename, expected] of [
        ["IDENTITY.md", name],
        ["USER.md", preference],
      ] as const) {
        await owner
          .getByText(filename + " loaded.", { exact: true })
          .waitFor({ state: "attached" });
        assert.ok(
          (await owner.getByLabel(filename, { exact: true }).inputValue()).includes(expected),
        );
      }
      stage = "verify ready reply";
      assert.equal(await ui.send("Reply with OCE_READY.", "OCE_READY"), sessionKey);
      await ui.page.close();
    } else {
      const saved: unknown = JSON.parse(readFileSync(historyFile, "utf8"));
      assert.ok(isRecord(saved));
      assert.equal(saved.agent, agent);
      assert.equal(saved.namespace, namespace);
      const { sessionKey, sessionId, preference } = saved;
      assert.ok(
        typeof sessionKey === "string" &&
          typeof sessionId === "string" &&
          typeof preference === "string",
      );
      history = { agent, namespace, sessionKey, sessionId, preference };
    }
    stage = "reopen original conversation from chat history";
    const reopened = await openAgent(owner, nativeOrigin.origin, history.sessionKey);
    stage = "recall saved preference";
    const nonce = "OCE_RECALL_" + randomUUID().slice(0, 8);
    await reopened.send(
      `What is my preferred project color? Reply with exactly ${nonce}, a space, and its saved value.`,
      nonce + " " + history.preference,
    );
    if (phase === "onboard") {
      await writeFile(historyFile, JSON.stringify(history), { mode: 0o600, flag: "wx" });
    }
    await writeFile(
      join(RUN_DIR, `receipt-browser-${phase}.json`),
      JSON.stringify({
        phase,
        agentId: agent,
        namespaceId: namespace,
        revisionId: revision,
        sessionId: history.sessionId,
        terminalAssistant: true,
        preferenceRecalled: true,
        ...(phase === "onboard" ? { workspaceVerified: true } : {}),
      }),
      { mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    // Export only a source line, not a stack frame, URL or assertion operand.
    const frame = error instanceof Error && error.stack?.match(/\bbrowser\.ts:(\d{1,5}):\d+/);
    if (frame) {
      console.error("quickstart-location browser.ts:" + frame[1]);
    }
    // Playwright errors can contain URLs, form values and returned content.
    console.error(`Control UI verification failed during ${stage}.`);
    process.exitCode = 1;
  } finally {
    await browser?.close();
  }
}

if (import.meta.main) {
  await main();
}
