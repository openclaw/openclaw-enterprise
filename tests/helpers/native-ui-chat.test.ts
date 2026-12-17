import assert from "node:assert/strict";
import test from "node:test";

import { chatSessionUrl, chatStopAcknowledged } from "./native-ui-chat.ts";

test("native chat reload accepts a new title only for the same session and location", () => {
  const base = "https://agent.example.test:41495/chat/main/";
  const id = "1234567890abcdef1234567890abcdef";
  const initial = chatSessionUrl(base + id);
  assert.equal(chatSessionUrl(base + "token-only-response-request-" + id), initial);
  assert.equal(chatSessionUrl(base + "renamed-" + id), initial);

  for (const changed of [
    base + id.slice(0, -1) + "0",
    base.replace("agent.", "other.") + id,
    base.replace("41495", "41496") + id,
    base + id + "?view=details",
    base + id + "#latest",
  ]) {
    assert.notEqual(chatSessionUrl(changed), initial);
  }
  for (const invalid of [
    base.replace("/main/", "/other/") + id,
    base + "other/" + id,
    base + "title-" + id.slice(0, 8),
    base + "x".repeat(49) + "-" + id,
    base + id + "/extra",
  ]) {
    assert.throws(() => chatSessionUrl(invalid), assert.AssertionError);
  }
});

test("native Stop must acknowledge the streaming run in the selected session", () => {
  const sessionKey = "agent:main:chat";
  const runId = "streaming";
  const request = (method: string, params: object) => ({
    payload: JSON.stringify({ type: "req", id: "stop", method, params }),
  });
  const response = (payload: object, id = "stop") => ({
    payload: JSON.stringify({ type: "res", id, ok: true, payload }),
  });
  const params = { key: sessionKey, userInitiated: true };
  const stopped = { ok: true, status: "aborted", abortedRunId: runId };
  const sessionStop = request("sessions.abort", params);
  const ack = response(stopped);

  // Session Stop omits the run ID. Only its own response can identify the run it stopped.
  assert.equal(chatStopAcknowledged([sessionStop], [ack], sessionKey, runId), true);
  assert.equal(
    chatStopAcknowledged([sessionStop], [response(stopped, "other")], sessionKey, runId),
    undefined,
  );
  for (const unrelated of [
    request("sessions.abort", { ...params, key: "other" }),
    request("sessions.abort", { ...params, runId: "other" }),
    request("sessions.abort", { key: sessionKey }),
    request("chat.abort", { sessionKey, userInitiated: true }),
    request("sessions.reset", params),
  ]) {
    assert.equal(chatStopAcknowledged([unrelated], [ack], sessionKey, runId), undefined);
  }
  for (const invalid of [
    { ...stopped, ok: false },
    { ...stopped, abortedRunId: "other" },
    { ...stopped, status: "no-active-run" },
    { ok: true },
  ]) {
    assert.throws(
      () => chatStopAcknowledged([sessionStop], [response(invalid)], sessionKey, runId),
      assert.AssertionError,
    );
  }

  const exact = request("chat.abort", { sessionKey, runId, userInitiated: true });
  const aborted = { ok: true, aborted: true, runIds: [runId] };
  assert.equal(chatStopAcknowledged([exact], [response(aborted)], sessionKey, runId), true);
  assert.throws(
    () =>
      chatStopAcknowledged(
        [exact],
        [response({ ...aborted, runIds: ["other"] })],
        sessionKey,
        runId,
      ),
    assert.AssertionError,
  );
});
