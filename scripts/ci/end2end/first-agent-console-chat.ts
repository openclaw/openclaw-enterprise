import assert from "node:assert/strict";
import type { WebSocket } from "playwright";

import { deriveNativeAdminHost } from "../../../apps/controller/src/gateway/native-admin-host.ts";
import { textFromFrame } from "../../../tests/helpers/native-ui-chat.ts";
import { nativeAgentOrigin, openAgent } from "../k3d-quickstart/browser.ts";
import { optionalRecord } from "../records.ts";
import type { Agent } from "./first-agent-api.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";

function readFrame(frame: { payload: string | Buffer }) {
  try {
    return optionalRecord(JSON.parse(textFromFrame(frame)));
  } catch {
    return undefined;
  }
}

export async function sendConsoleChat(
  ui: FirstAgentConsole,
  agent: Agent,
  message: string,
  expected: string,
  reopen?: string,
): Promise<{ sessionKey: string; runId: string }> {
  await ui.openAgent(agent);
  assert.equal(new URL(ui.page.url()).origin, ui.fixture.consoleUrl);
  const domain = `agents.${ui.fixture.cluster}.oce.localhost`;
  const origin = await nativeAgentOrigin(
    ui.page,
    agent.namespaceId,
    agent.id,
    agent.revision.id,
    domain,
  );
  assert.equal(origin.hostname, deriveNativeAdminHost(ui.fixture.installation.id, agent, domain));

  // Start session can submit the message in sessions.create. An empty creation
  // followed by chat.send is also one turn. Pair the reply on the same socket.
  let submissions = 0;
  const accepted: { sessionKey: string; runId: string }[] = [];
  function observe(socket: WebSocket) {
    socket.on("framesent", (frame) => {
      const request = readFrame(frame);
      const params = optionalRecord(request?.params);
      if (
        request?.type !== "req" ||
        typeof request.id !== "string" ||
        (request.method !== "sessions.create" && request.method !== "chat.send") ||
        params?.message !== message
      ) {
        return;
      }
      submissions += 1;
      socket.on("framereceived", (response) => {
        const reply = readFrame(response);
        if (reply?.type !== "res" || reply.id !== request.id || reply.ok !== true) {
          return;
        }
        const payload = optionalRecord(reply.payload);
        const sessionKey = request.method === "sessions.create" ? payload?.key : params.sessionKey;
        const runId = payload?.runId;
        if (typeof sessionKey === "string" && sessionKey && typeof runId === "string" && runId) {
          accepted.push({ sessionKey, runId });
        }
      });
    });
  }

  const chat = await openAgent(ui.page, origin.origin, reopen, observe);
  try {
    assert.equal(new URL(chat.page.url()).origin, origin.origin);
    const key = await chat.send(message, expected, reopen === undefined);
    // The Gateway reply must reach the visible assistant bubble in this chat.
    await chat.page
      .getByRole("log")
      .locator(".chat-group.assistant .chat-bubble")
      .getByText(expected, { exact: true })
      .waitFor({ state: "visible", timeout: 60_000 });
    assert.equal(submissions, 1, "Submit exactly one message.");
    const [turn] = accepted;
    assert.ok(accepted.length === 1 && turn?.sessionKey === key, "Missing chat admission.");
    return turn;
  } finally {
    await chat.page.close();
  }
}
