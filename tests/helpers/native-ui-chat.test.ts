import assert from "node:assert/strict";
import test from "node:test";

import { chatSessionUrl } from "./native-ui-chat.ts";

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
