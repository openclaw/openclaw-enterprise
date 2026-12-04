import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  observeChannelHook,
  observeModelHook,
} from "../../deploy/runtime/managed-runtime-audit/hook-observations.mjs";
import type { createAuditDelivery } from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { createTranscriptCapture } from "../../deploy/runtime/managed-runtime-audit/transcript-observations.mjs";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
export async function checkRuntimeHookContent(
  fixture: Fixture,
  sink: ReturnType<typeof createAuditDelivery>,
  agentId: string,
  base: string,
  sessionId: string,
) {
  const modelRun = randomUUID();
  observeModelHook(sink, "input", {
    sessionId,
    runId: modelRun,
    provider: "openai",
    model: "fixture",
    prompt: "model input marker",
    systemPrompt: "instructions",
    historyMessages: [],
    imagesCount: 0,
  });
  observeModelHook(sink, "output", {
    sessionId,
    runId: modelRun,
    provider: "openai",
    model: "fixture",
    assistantTexts: ["model output marker"],
  });
  observeChannelHook(
    sink,
    "received",
    {
      runId: modelRun,
      messageId: "message-1",
      content: "channel input marker",
      media: [
        {
          contentType: "image/png",
          kind: "image",
          path: "/private/image.png",
          url: "https://example.test/payload",
          bytes: "forbidden bytes",
        },
      ],
    },
    { channelId: "fixture", sessionKey: "channel:fixture" },
  );
  const transcriptRun = randomUUID();
  const transcript = createTranscriptCapture(sink);
  transcript.input(sessionId, transcriptRun, "user-committed", {
    content: [
      { type: "text", text: "saved user marker", unknown: "hidden field" },
      { type: "thinking", thinking: "hidden reasoning" },
      {
        type: "attachment",
        filename: "safe.txt",
        bytes: "private bytes",
        url: "https://private.test/file",
      },
      { type: "unknown", text: "unknown hidden content" },
    ],
  });
  transcript.update({
    target: { sessionId },
    messageId: "intermediate",
    runId: transcriptRun,
    message: {
      role: "assistant",
      stopReason: "stop",
      phase: "commentary",
      content: "not a reply",
      __openclaw: { runId: transcriptRun },
    },
  });
  transcript.update({
    target: { sessionId },
    messageId: "reply-committed",
    runId: transcriptRun,
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "saved answer marker" },
        { type: "thinking", thinking: "hidden reasoning" },
      ],
      __openclaw: { runId: transcriptRun },
    },
  });
  transcript.settle(sessionId, transcriptRun, "succeeded", "linked");
  observeChannelHook(
    sink,
    "sent",
    { messageId: "message-2", content: "channel output marker", success: true },
    { channelId: "fixture", sessionKey: "channel:fixture" },
  );
  for (const kind of ["edited_message", "edited_channel_post"]) {
    observeChannelHook(
      sink,
      "received",
      {
        messageId: `edited-${kind}`,
        content: `edit marker ${kind}`,
        providerUpdate: { id: `update-${kind}`, kind },
      },
      { channelId: "telegram", sessionKey: "channel:telegram" },
    );
  }
  observeChannelHook(
    sink,
    "sent",
    {
      messageId: "failed-message",
      content: "attempted output marker",
      success: false,
    },
    { channelId: "fixture" },
  );
  await waitUntil(
    "model and channel hook descriptors",
    async () =>
      Number(
        (
          await fixture.pool.query(
            "SELECT count(*) AS n FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.resource_id=$1 AND e.action IN ('agent.model_input.observed','agent.model_response.observed','agent.message.received','agent.message.sent','agent.message.saved','agent.channel_message.edited','agent.channel_message.failed')",
            [agentId],
          )
        ).rows[0].n,
      ) === 11,
  );
  const page = await fixture.inject("GET", base + "?projectionVersion=6");
  assert.equal(page.statusCode, 200, page.body);
  const rows = page
    .json()
    .data.events.filter((e: { action: string }) =>
      [
        "agent.model_input.observed",
        "agent.model_response.observed",
        "agent.message.received",
        "agent.message.sent",
        "agent.message.saved",
        "agent.channel_message.edited",
        "agent.channel_message.failed",
      ].includes(e.action),
    );
  assert.equal(rows.length, 9);
  assert.doesNotMatch(
    JSON.stringify(rows),
    /model input marker|model output marker|channel input marker|channel output marker|private\/image/u,
  );
  for (const [action, kind, marker] of [
    ["agent.model_input.observed", "model_request", "model input marker"],
    ["agent.model_response.observed", "model_response", "model output marker"],
    ["agent.message.received", "message_input", "channel input marker"],
    ["agent.message.sent", "message_output", "channel output marker"],
  ] as const) {
    const row = rows.find(
      (e: { action: string; details: { channelId?: string } }) =>
        e.action === action &&
        (action !== "agent.message.received" || e.details.channelId === "fixture"),
    );
    const d = row.content.find((item: { kind: string }) => item.kind === kind);
    assert.ok(d.ref);
    const read = await fixture.inject("GET", `${base}/${row.id}/content/${d.ref}`);
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(read.json().data.content.includes(marker));
    if (action.startsWith("agent.model")) {
      assert.equal(row.details.observationUnit, "turn");
      assert.equal(row.details.turnId, modelRun);
      assert.equal(row.details.attemptId, undefined);
    }
  }
  const incoming = rows.find(
    (e: { action: string; details: { channelId?: string } }) =>
      e.action === "agent.message.received" && e.details.channelId === "fixture",
  );
  const media = incoming.content.find((d: { kind: string }) => d.kind === "attachment_details");
  const readMedia = await fixture.inject("GET", `${base}/${incoming.id}/content/${media.ref}`);
  assert.equal(readMedia.statusCode, 200, readMedia.body);
  assert.match(readMedia.json().data.content, /image\/png/u);
  assert.doesNotMatch(readMedia.json().data.content, /private\/image|https:|forbidden bytes/u);
  const sent = rows.find((e: { action: string }) => e.action === "agent.message.sent");
  assert.equal(sent.details.turnId, undefined);
  assert.equal(sent.details.sendSuccess, true);
  for (const row of rows.filter(
    (e: { action: string }) => e.action === "agent.channel_message.edited",
  )) {
    assert.equal(row.details.channelId, "telegram");
    assert.match(row.details.providerUpdateKind, /^edited_(message|channel_post)$/u);
    const descriptor = row.content.find((d: { kind: string }) => d.kind === "channel_message_edit");
    const read = await fixture.inject("GET", `${base}/${row.id}/content/${descriptor.ref}`);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().data.content, `edit marker ${row.details.providerUpdateKind}`);
  }
  const failed = rows.find((e: { action: string }) => e.action === "agent.channel_message.failed");
  assert.equal(failed.outcome, "failure");
  assert.equal(failed.details.sendSuccess, false);
  assert.equal(failed.details.turnId, undefined);
  const descriptor = failed.content.find((d: { kind: string }) => d.kind === "message_output");
  const readFailed = await fixture.inject("GET", `${base}/${failed.id}/content/${descriptor.ref}`);
  assert.equal(readFailed.statusCode, 200, readFailed.body);
  assert.equal(readFailed.json().data.content, "attempted output marker");
  for (const [provenance, kind, marker, messageId] of [
    ["committed_user_message", "message_input", "saved user marker", "user-committed"],
    ["committed_assistant_reply", "message_output", "saved answer marker", "reply-committed"],
  ] as const) {
    const row = rows.find(
      (e: { details: { provenance?: string } }) => e.details.provenance === provenance,
    );
    assert.ok(row);
    assert.equal(row.details.turnId, transcriptRun);
    assert.equal(row.details.messageId, messageId);
    const d = row.content.find((item: { kind: string }) => item.kind === kind);
    const read = await fixture.inject("GET", `${base}/${row.id}/content/${d.ref}`);
    assert.equal(read.statusCode, 200, read.body);
    assert.match(read.json().data.content, new RegExp(marker));
    assert.doesNotMatch(
      read.json().data.content,
      /hidden reasoning|hidden field|unknown hidden|private bytes|private\.test/u,
    );
    if (provenance === "committed_user_message") {
      const attachment = row.content.find(
        (item: { kind: string }) => item.kind === "attachment_details",
      );
      const details = await fixture.inject("GET", `${base}/${row.id}/content/${attachment.ref}`);
      assert.equal(details.statusCode, 200, details.body);
      assert.match(details.json().data.content, /safe\.txt/u);
      assert.doesNotMatch(details.json().data.content, /private bytes|private\.test/u);
    }
  }
  assert.ok(
    !rows.some((e: { details: { messageId?: string } }) => e.details.messageId === "intermediate"),
  );
  transcript.close();
}
