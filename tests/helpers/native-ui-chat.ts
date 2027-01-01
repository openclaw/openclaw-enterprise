import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page, WebSocket } from "playwright";

type CapturedFrame = { readonly payload: string | Buffer };
type SocketFrame = CapturedFrame & { readonly socket: WebSocket };
type Poll = <Result>(description: string, observe: () => Result | undefined) => Promise<Result>;
type StockUi = {
  snapshot(): {
    booted: boolean;
    gatewayPhase: string | null;
    routeReady: boolean;
    sessionKey: string | null;
  };
};

export function textFromFrame(frame?: { readonly payload?: unknown } | null): string {
  const payload = frame?.payload;
  if (typeof payload === "string") {
    return payload;
  }
  if (Buffer.isBuffer(payload)) {
    return payload.toString("utf8");
  }
  return String(payload ?? "");
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function parseFrame(frame: CapturedFrame): unknown {
  return JSON.parse(textFromFrame(frame));
}

function frameRecord(value: unknown) {
  if (value === null) {
    throw new TypeError("expected a non-null Gateway frame");
  }
  return record(value);
}

function terminalAssistantSessionMessage(frameText: string, marker: string, prompt: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frameText);
  } catch {
    return false;
  }
  const frame = record(parsed);
  if (frame?.type !== "event" || frame.event !== "session.message") {
    return false;
  }
  const message = record(record(frame.payload)?.message);
  if (
    message?.role !== "assistant" ||
    ["toolUse", "error", "aborted"].some((reason) => message.stopReason === reason) ||
    message.isError
  ) {
    return false;
  }
  const { content } = message;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: readonly unknown[] = content;
    for (const value of parts) {
      const part = record(value);
      if (part?.type === "text" && typeof part.text === "string") {
        text += part.text;
      }
    }
  }
  return text.includes(marker) && !text.includes(prompt);
}

function findFrame(
  frames: readonly CapturedFrame[],
  matches: (frame: Record<string, unknown>) => boolean,
) {
  // Parse the complete slice so malformed JSON still fails after an earlier match.
  return frames.map(parseFrame).find((value): value is Record<string, unknown> => {
    const frame = frameRecord(value);
    return frame !== undefined && matches(frame);
  });
}

function chatRequest(frames: readonly CapturedFrame[], prompt: string) {
  return findFrame(
    frames,
    (frame) =>
      frame.type === "req" &&
      frame.method === "chat.send" &&
      record(frame.params)?.message === prompt,
  );
}

function responseTo(frames: readonly CapturedFrame[], requestId: unknown) {
  return findFrame(frames, (frame) => frame.type === "res" && frame.id === requestId);
}

export async function submitChatTurnWithAssistantProof<Frame extends CapturedFrame>(
  page: Page,
  marker: string,
  receivedFrames: readonly Frame[],
  waitFor: Poll,
  authenticate?: () => void | Promise<void>,
  existing?: { key: string; message: string },
): Promise<Frame> {
  if (existing) {
    const id = existing.key.match(/^agent:main:dashboard:([0-9a-f-]{36})$/u)?.[1];
    assert.ok(id);
    await page.goto(new URL("/chat/main/" + id.replaceAll("-", ""), page.url()).href);
    await waitForStockUi(page);
    await page
      .getByRole("log")
      .getByText(existing.message, { exact: true })
      .waitFor({ timeout: 60000 });
  } else {
    await page.goto(new URL("/new", page.url()).href);
  }
  // Password authentication is held by the native UI in memory. Authenticate
  // after navigation so a reload cannot discard the connection being tested.
  await authenticate?.();
  await waitForStockUi(page);
  const prompt = `Reply with exactly the token on its own line and no other text: ${marker}`;
  const firstFrame = receivedFrames.length;
  const input = page.locator(".agent-chat__composer-combobox > textarea").first();
  await input.waitFor({ state: "visible", timeout: 60_000 });
  await input.fill(prompt);
  await page
    .getByRole("button", { name: existing ? "Send message" : "Start session", exact: true })
    .click();
  const terminal = await waitFor(
    "stock UI terminal assistant session.message containing the nonce",
    () =>
      receivedFrames
        .slice(firstFrame)
        .find((frame) => terminalAssistantSessionMessage(textFromFrame(frame), marker, prompt)),
  );
  if (existing) {
    assert.equal(record(frameRecord(parseFrame(terminal))?.payload)?.sessionKey, existing.key);
  }
  return terminal;
}

export async function waitForStockUi(page: Page) {
  await page.waitForFunction(
    () =>
      (
        globalThis as typeof globalThis & { openclawControlUi?: StockUi }
      ).openclawControlUi?.snapshot().booted === true,
    undefined,
    { timeout: 120_000 },
  );
  await page.waitForFunction(
    () =>
      globalThis
        .getComputedStyle(globalThis.document.documentElement)
        .getPropertyValue("--openclaw-css-ok")
        .trim() === "1",
    undefined,
    { timeout: 60_000 },
  );
  await page.locator("body").waitFor({ state: "visible", timeout: 60_000 });
}

/** A cached bubble and a new Gateway connection alone do not prove access to this conversation. */
export async function assertStockChatReconnected(
  page: Page,
  terminal: SocketFrame,
  frames: readonly SocketFrame[],
  reconnectStart: number,
  waitFor: Poll,
) {
  const sessionKey = record(frameRecord(parseFrame(terminal))?.payload)?.sessionKey;
  assert.ok(typeof sessionKey === "string" && sessionKey.length > 0, "missing chat session key");
  const subscription = await waitFor("a new socket subscribed to the original chat", () =>
    frames.slice(reconnectStart).find((frame) => {
      if (frame.socket === terminal.socket || frame.socket.isClosed()) {
        return false;
      }
      const response = frameRecord(parseFrame(frame));
      const payload = record(response?.payload);
      return (
        response?.type === "res" &&
        response.ok === true &&
        payload?.subscribed === true &&
        payload.key === sessionKey &&
        (payload.initialHistory === undefined || record(payload.initialHistory)?.ok === true)
      );
    }),
  );
  assert.ok(terminal.socket.isClosed(), "the original chat connection must have closed");
  await page.waitForFunction(
    (key) => {
      const state = (
        globalThis as typeof globalThis & { openclawControlUi?: StockUi }
      ).openclawControlUi?.snapshot();
      return state?.gatewayPhase === "connected" && state.routeReady && state.sessionKey === key;
    },
    sessionKey,
    { timeout: 60_000 },
  );
  assert.ok(!subscription.socket.isClosed(), "the new chat connection must still be open");
}

// The stock UI can add or update a display title after the first reply. Its
// /chat/main route uses the full UUID without hyphens as the stable suffix.
export function chatSessionUrl(href: string): string {
  const url = new URL(href);
  const route = /^\/chat\/main\/(?:([a-z0-9]+(?:-[a-z0-9]+)*)-)?([a-f0-9]{32})$/u.exec(
    url.pathname,
  );
  assert.ok(route && (route[1]?.length ?? 0) <= 48, "expected a stock main chat session URL");
  url.pathname = `/chat/main/${route[2]}`;
  return url.href;
}

export function chatStopAcknowledged(
  sent: readonly CapturedFrame[],
  received: readonly CapturedFrame[],
  sessionKey: string,
  runId: string,
) {
  const abort = findFrame(sent, (frame) => {
    const params = record(frame.params);
    if (
      frame.type !== "req" ||
      params?.userInitiated !== true ||
      typeof frame.id !== "string" ||
      !frame.id
    ) {
      return false;
    }
    if (frame.method === "chat.abort") {
      return params.sessionKey === sessionKey && params.runId === runId;
    }
    return (
      frame.method === "sessions.abort" &&
      params.key === sessionKey &&
      (params.runId === undefined || params.runId === runId)
    );
  });
  if (!abort) {
    return undefined;
  }
  const stopped = responseTo(received, abort.id);
  if (!stopped) {
    return undefined;
  }

  // The stock UI can stop the whole session. Its acknowledgement must identify
  // the admitted run even when the request omitted the run ID.
  const result = record(stopped.payload);
  assert.ok(stopped.ok === true && result?.ok === true, "the Gateway rejected Stop");
  if (abort.method === "sessions.abort") {
    assert.ok(
      result.status === "aborted" && result.abortedRunId === runId,
      "session Stop did not abort the streaming run",
    );
  } else {
    assert.ok(
      result.aborted === true && Array.isArray(result.runIds) && result.runIds.includes(runId),
      "chat Stop did not abort the streaming run",
    );
  }
  return true;
}

/** Exercise live streaming, Stop, and persisted-session recovery through the stock UI. */
export async function assertChatStreamStopAndResume({
  page,
  initialReply,
  initialMarker,
  receivedFrames,
  sentFrames,
  waitFor,
}: {
  page: Page;
  initialReply: SocketFrame;
  initialMarker: string;
  receivedFrames: readonly SocketFrame[];
  sentFrames: readonly SocketFrame[];
  waitFor: Poll;
}) {
  const sessionKey = record(frameRecord(parseFrame(initialReply))?.payload)?.sessionKey;
  assert.ok(typeof sessionKey === "string" && sessionKey.length > 0, "missing initial session key");
  const composer = page.locator(".agent-chat__input textarea").first();
  await composer.waitFor({ state: "visible", timeout: 60_000 });
  const sessionUrl = chatSessionUrl(page.url());
  const onChatSocket = (frames: readonly SocketFrame[], start: number) =>
    frames.slice(start).filter((frame) => frame.socket === initialReply.socket);
  const firstReceived = receivedFrames.length;
  const firstSent = sentFrames.length;
  // This finite reply gives Stop time to act without allowing an unbounded model run.
  const prompt =
    "Write exactly 200 numbered lines. Each line must say: Checking browser chat streaming. Do not use tools or abbreviate the list.";
  await composer.fill(prompt);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const sent = await waitFor("the stock UI's streaming chat request", () =>
    chatRequest(onChatSocket(sentFrames, firstSent), prompt),
  );
  assert.equal(record(sent.params)?.sessionKey, sessionKey);
  const accepted = await waitFor("the streaming chat admission", () =>
    responseTo(onChatSocket(receivedFrames, firstReceived), sent.id),
  );
  assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
  const runId = record(accepted.payload)?.runId;
  assert.ok(
    typeof runId === "string" && runId.length > 0,
    "streaming chat admission did not include a run ID",
  );
  const runEvents = (start = firstReceived) =>
    onChatSocket(receivedFrames, start)
      .map(parseFrame)
      .flatMap((value) => {
        const frame = frameRecord(value);
        const payload = record(frame?.payload);
        return frame?.type === "event" &&
          frame.event === "chat" &&
          payload?.sessionKey === sessionKey &&
          payload.runId === runId
          ? [payload]
          : [];
      });
  const deltas = await waitFor("two incremental model text frames before Stop", () => {
    const values = runEvents().filter(
      (payload) =>
        payload.state === "delta" &&
        typeof payload.deltaText === "string" &&
        payload.deltaText.length > 0,
    );
    return values.length >= 2 ? values : undefined;
  });
  assert.equal(
    runEvents().some((payload) => payload.state === "final"),
    false,
    "the bounded model reply must still be active when Stop is pressed",
  );
  const stopSent = sentFrames.length;
  const stopReceived = receivedFrames.length;
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await waitFor("the stock UI's Stop acknowledgement for the streaming run", () =>
    chatStopAcknowledged(
      onChatSocket(sentFrames, stopSent),
      onChatSocket(receivedFrames, stopReceived),
      sessionKey,
      runId,
    ),
  );
  await waitFor("the same model run's aborted event", () =>
    runEvents(stopReceived).find((payload) => payload.state === "aborted"),
  );
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });

  // Reload closes the established socket. The same signed-in OIDC session must
  // establish a fresh restricted connection and load history from the real Gateway.
  const reconnectStart = receivedFrames.length;
  await page.reload();
  await waitForStockUi(page);
  assert.ok(
    chatSessionUrl(page.url()) === sessionUrl,
    "reload must keep the same chat session URL",
  );
  const reconnected = await waitFor("a fresh chat-only hello after reload", () =>
    receivedFrames
      .slice(reconnectStart)
      .find(
        (frame) =>
          frame.socket !== initialReply.socket &&
          record(frameRecord(parseFrame(frame))?.payload)?.type === "hello-ok",
      ),
  );
  const hello = record(frameRecord(parseFrame(reconnected))?.payload);
  assert.deepEqual(record(hello?.auth)?.scopes, ["operator.sessions.write"]);
  // The stock transcript virtualizes older replies and reloads at the newest
  // message. Reveal the beginning through the focused scroll surface before
  // asserting that the earlier assistant reply survived the reconnect.
  const transcript = page.getByRole("log");
  await transcript.locator(".chat-bubble").first().waitFor({ timeout: 60_000 });
  await transcript.press("ControlOrMeta+Home");
  await transcript
    .locator(".chat-bubble")
    .getByText(initialMarker, { exact: true })
    .waitFor({ timeout: 60_000 });
  const resumeMarker = `resumed-${randomUUID()}`;
  const resumePrompt = `Reply with exactly the token on its own line and no other text: ${resumeMarker}`;
  const resumeReceived = receivedFrames.length;
  const resumeSent = sentFrames.length;
  await composer.fill(resumePrompt);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const resumedRequest = await waitFor("a follow-up in the persisted conversation", () =>
    chatRequest(sentFrames.slice(resumeSent), resumePrompt),
  );
  assert.equal(record(resumedRequest.params)?.sessionKey, sessionKey);
  const resumedReply = await waitFor("a real assistant reply after reconnecting", () =>
    receivedFrames
      .slice(resumeReceived)
      .find((frame) =>
        terminalAssistantSessionMessage(textFromFrame(frame), resumeMarker, resumePrompt),
      ),
  );
  assert.equal(record(frameRecord(parseFrame(resumedReply))?.payload)?.sessionKey, sessionKey);
  return { deltaCount: deltas.length, stopped: true, resumed: true };
}
