import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import type { AgentAuditPage, AgentRevision } from "@openclaw-enterprise/contracts";

import { auditContentCipher, runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { createAuditDelivery } from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { createToolAudit } from "../../deploy/runtime/managed-runtime-audit/tools.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { admitAuditRevision } from "./postgres-agent-audit-delivery-case.ts";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";
import { checkRuntimeHookContent } from "./postgres-runtime-hook-content-case.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

/** Synthetic public hook observations through the real runtime HTTPS and PostgreSQL paths. */
export async function checkRuntimeProtectedContent(
  t: TestContext,
  fixture: Fixture,
  migrationUrl: string,
) {
  const {
    namespace,
    agent,
    revision: original,
  } = await fixture.deployAgent("Runtime protected tool");
  // This case deliberately locks admission storage. Only an async revision
  // may continue the call and recover its observations through the spool.
  const revision = await admitAuditRevision(fixture.state, original, "async");
  const policy = await fixture.inject("PUT", "/installation/audit-capture-policy", {
    enabled: true,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
    contentRetentionDays: 1,
    maxItemBytes: 4096,
    capacityBytes: 1048576,
  });
  assert.equal(policy.statusCode, 200, policy.body);
  const listener = await startListener(t, fixture.app);
  const { ca, endpoint, post } = listener;
  const { grant, token } = credential(revision);
  await fixture.state.registerGatewayRuntimeGrant(grant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(token),
  });
  assert.equal(
    await post({}, "invalid", "openclaw", "/internal/runtime-audit/capture-policy"),
    401,
  );
  const directory = await mkdtemp(join(tmpdir(), "oce-runtime-capture-"));
  const sink = createAuditDelivery(
    { url: endpoint, source: "openclaw", revisionId: revision.id },
    ca,
    token,
    directory,
  );
  const lock = new pg.Client({ connectionString: migrationUrl });
  await lock.connect();
  let outageTrigger = false;
  try {
    await waitUntil(
      "the runtime's policy refresh",
      async () => sink.captureStatus()?.enabled === true,
    );
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const sessionId = randomUUID();
    const runId = randomUUID();
    const toolCallId = `call|${randomUUID()}`;
    const attemptId = randomUUID();
    const tracker = createToolAudit(sink, { delivery: "async" });
    const context = { sessionId, runId };
    assert.equal(
      await tracker.beforeToolCall(
        {
          toolName: "read",
          toolCallId,
          params: { path: "/tmp/fixture", password: "credential-must-not-travel" },
        },
        context,
      ),
      undefined,
    );
    tracker.observeNativeTool({
      sessionId,
      runId,
      stream: "exec_audit",
      ts: Date.now(),
      data: { phase: "attempt_started", name: "read", toolCallId, attemptId },
    });
    const credentialUrl = (password: string) =>
      syntheticCredentialUrl({ username: "alice", password, host: "example.test" });
    const publicReport = "https://public.test/report?format=csv";
    const report = new URL(publicReport);
    report.searchParams.set("access_token", "private-oauth");
    tracker.afterToolCall(
      {
        toolName: "read",
        toolCallId,
        runId,
        result: {
          text: 'Cookie: session=private-cookie; other=private-other\npassword="private first private-tail" runtime marker',
          line: JSON.stringify("password='head\\' private-tail'"),
          link: "before " + credentialUrl("private-prefix-token='tail'") + " after",
          "API Key": "private-api",
          report: `see ${report} for details`,
          byUrl: {
            [report.href]: 3,
            [publicReport]: 4,
            "https://example.test/report?sig=private-key": 1,
            public: 2,
            token: "private-value",
          },
          files: [
            { filename: "https://example.test/private-download" },
            { filename: "C:\\private-dir\\notes.txt" },
          ],
          attachment: {
            filename: "safe.txt",
            size: 4,
            file: [65, 66, 67, 68],
            bytes: "attachment-must-not-travel",
            url: "https://example.test/private",
          },
          // The item limit falls inside this password. The header shrinks on
          // the wire, so an exposed prefix would fit in the encrypted record.
          clipped:
            "Cookie: " +
            "x".repeat(2048) +
            "\nvisible " +
            credentialUrl("private-cut-" + "x".repeat(4096)),
        },
      },
      context,
    );
    tracker.observeNativeTool({
      sessionId,
      runId,
      stream: "exec_audit",
      ts: Date.now(),
      data: {
        phase: "attempt_completed",
        name: "read",
        toolCallId,
        attemptId,
        outcome: "succeeded",
      },
    });
    await waitUntil("the runtime metadata spool", async () => {
      const db = new DatabaseSync(join(directory, "observations.sqlite"), { readOnly: true });
      try {
        return Number(db.prepare("SELECT count(*) AS n FROM observations").get()?.n) > 0;
      } finally {
        db.close();
      }
    });
    const disk = new DatabaseSync(join(directory, "observations.sqlite"), { readOnly: true });
    try {
      const rows = JSON.stringify(disk.prepare("SELECT body FROM observations").all());
      assert.ok(
        !rows.includes("runtime marker") &&
          !rows.includes("credential-must-not-travel") &&
          !rows.includes("attachment-must-not-travel"),
      );
    } finally {
      disk.close();
    }
    await lock.query("COMMIT");
    await waitUntil(
      "the request and call-level result sidecars",
      async () =>
        Number(
          (
            await fixture.pool.query(
              "SELECT count(*) AS n FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.resource_id=$1 AND e.details->>'toolCallId'=$2 AND d.kind IN ('tool_arguments','tool_result')",
              [agent.id, toolCallId],
            )
          ).rows[0].n,
        ) === 2,
    );
    const iam = `/namespaces/${namespace.id}/iam`;
    for (const action of ["read_audit", "read_audit_content"]) {
      const role = await fixture.inject("POST", `${iam}/roles`, {
        permissions: [{ action, resourceKind: "agent" }],
      });
      assert.equal(role.statusCode, 201, role.body);
      const binding = await fixture.inject("POST", `${iam}/access-bindings`, {
        subjectKind: "identity",
        subjectId: fixture.principal.id,
        roleId: role.json().data.id,
        resourceKind: "agent",
        resourceId: agent.id,
      });
      assert.equal(binding.statusCode, 201, binding.body);
    }
    const base = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
    const v5 = await fixture.inject("GET", base);
    const v6 = await fixture.inject("GET", base + "?projectionVersion=6");
    assert.equal(v5.statusCode, 200, v5.body);
    assert.equal(v6.statusCode, 200, v6.body);
    const events = v6
      .json()
      .data.events.filter(
        (e: { details?: { toolCallId?: string } }) => e.details?.toolCallId === toolCallId,
      );
    const request = events.find(
      (e: { action: string }) => e.action === "agent.tool_call.requested",
    );
    const completed = events.find(
      (e: { action: string }) => e.action === "agent.tool_attempt.completed",
    );
    const result = events.find(
      (e: { action: string }) => e.action === "agent.tool_call.result_observed",
    );
    assert.ok(request && completed && result);
    assert.ok(
      v5
        .json()
        .data.events.some(
          (e: { id: string; action: string }) =>
            e.id === request.id &&
            e.action === "openclaw.runtime.tool_call.requested" &&
            !("content" in e),
        ),
    );
    const legacy = v5.json().data.events.find((e: { id: string }) => e.id === completed.id);
    assert.ok(legacy);
    for (const record of [legacy, completed]) {
      assert.equal(record.details.toolCallId, toolCallId);
      assert.equal(record.details.turnId, runId);
      assert.equal(record.details.attemptId, attemptId);
    }
    assert.equal(request.content[0].kind, "tool_arguments");
    assert.deepEqual(completed.content, []);
    assert.equal(result.details.attemptId, undefined);
    assert.equal(result.details.provenance, "after_tool_call_hook");
    const output = await fixture.inject(
      "GET",
      `${base}/${result.id}/content/${result.content[0].ref}`,
    );
    assert.equal(output.statusCode, 200, output.body);
    const content = output.json().data.content;
    assert.match(content, /runtime marker/u);
    assert.doesNotMatch(content, /attachment-must-not-travel|https:\/\/example|private-/u);
    assert.equal(result.content[0].status, "truncated");
    const saved = JSON.parse(content);
    assert.match(saved.link, /before \[REDACTED\] after/u);
    assert.match(saved.clipped, /visible/u);
    assert.equal(saved["API Key"], "[REDACTED]");
    assert.equal(saved.report, "see [REDACTED] for details");
    assert.deepEqual(saved.byUrl, { [publicReport]: 4, public: 2, token: "[REDACTED]" });
    assert.deepEqual(saved.attachment, { filename: "safe.txt", size: 4, file: [] });
    await checkRuntimeHookContent(fixture, sink, agent.id, base, sessionId);
    // A lost HTTPS acknowledgement may deliver the same observation to another
    // controller. The protected sidecar must retain its identity and ciphertext.
    const replayCall = randomUUID();
    const event = {
      action: "openclaw.runtime.tool_call.requested",
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      sessionId,
      turnId: runId,
      toolCallId: replayCall,
      toolName: "read",
      observedBy: "gateway_hook",
    };
    const envelope = {
      event,
      policyVersion: sink.captureStatus().version,
      items: [{ kind: "tool_arguments", value: { path: "/tmp/replay" } }],
    };
    const health = fixture.state.auditDelivery.health();
    assert.equal(await post(envelope, token, "openclaw", "/internal/runtime-audit/content"), 202);
    await waitUntil(
      "the original protected write",
      async () =>
        Number(
          (
            await fixture.pool.query(
              "SELECT count(*) AS n FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.details->>'toolCallId'=$1",
              [replayCall],
            )
          ).rows[0].n,
        ) === 1,
    );
    assert.equal(await post(envelope, token, "openclaw", "/internal/runtime-audit/content"), 202);
    await waitUntil(
      "the retry delivery",
      async () => fixture.state.auditDelivery.health().queuedEvents === 0,
    );
    assert.equal(
      Number(
        (
          await fixture.pool.query(
            "SELECT count(*) AS n FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.details->>'toolCallId'=$1",
            [replayCall],
          )
        ).rows[0].n,
      ),
      1,
    );
    assert.equal(fixture.state.auditDelivery.health().lostEvents, health.lostEvents);
    assert.equal(fixture.state.auditDelivery.health().unconfirmedEvents, health.unconfirmedEvents);
    assert.equal(fixture.state.auditDelivery.health().lostContentItems, health.lostContentItems);
    const unknownCall = randomUUID();
    const unknown = {
      event: { ...event, eventId: randomUUID(), toolCallId: unknownCall },
      policyVersion: "unknown",
      items: [{ kind: "tool_arguments", available: false }],
    };
    assert.equal(await post(unknown, token, "openclaw", "/internal/runtime-audit/content"), 202);
    await waitUntil("unavailable policy content to retain its descriptor", async () => {
      const row = (
        await fixture.pool.query(
          "SELECT d.original_status FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.details->>'toolCallId'=$1",
          [unknownCall],
        )
      ).rows[0];
      return row?.original_status === "unavailable";
    });
    assert.equal(
      fixture.state.auditDelivery.health().lostContentItems,
      health.lostContentItems + 1,
    );
    // The metadata spool must recover independently after this exact request's
    // protected write exhausts its bounded retries. The call result remains usable.
    const outageCall = randomUUID();
    const outageAt = new Date().toISOString();
    await lock.query(`CREATE FUNCTION occ.test_runtime_request_outage() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='openclaw.runtime.tool_call.requested' AND NEW.details->>'toolCallId'='${outageCall}'
        THEN RAISE EXCEPTION 'runtime audit fixture unavailable'; END IF; RETURN NEW; END $$`);
    await lock.query(
      "CREATE TRIGGER test_runtime_request_outage BEFORE INSERT ON occ.audit_events FOR EACH ROW EXECUTE FUNCTION occ.test_runtime_request_outage()",
    );
    outageTrigger = true;
    const beforeLoss = fixture.state.auditDelivery.health().lostEvents;
    const outageTracker = createToolAudit(sink, { delivery: "async" });
    assert.equal(
      await outageTracker.beforeToolCall(
        { toolName: "read", toolCallId: outageCall, params: { path: "/tmp/delayed" } },
        context,
      ),
      undefined,
    );
    outageTracker.afterToolCall(
      { toolName: "read", toolCallId: outageCall, result: "outage result marker" },
      context,
    );
    await waitUntil(
      "the exact runtime request write to exhaust",
      () => fixture.state.auditDelivery.health().lostEvents === beforeLoss + 1,
    );
    let affected: string | undefined;
    await waitUntil("the singleton runtime request gap", async () => {
      const result = await fixture.pool.query(
        "SELECT details->>'affectedEventId' AS id FROM occ.audit_events WHERE action='audit.collection_gap.observed' AND occurred_at >= $1::timestamptz AND details->>'lostEventCount'='1' AND details->>'affectedEventId' IS NOT NULL ORDER BY occurred_at DESC LIMIT 1",
        [outageAt],
      );
      affected = result.rows[0]?.id;
      return typeof affected === "string";
    });
    await lock.query("DROP TRIGGER test_runtime_request_outage ON occ.audit_events");
    await lock.query("DROP FUNCTION occ.test_runtime_request_outage()");
    outageTrigger = false;
    await waitUntil(
      "the metadata spool to recover the same request",
      async () => {
        const record = await fixture.pool.query(
          "SELECT id FROM occ.audit_events WHERE action='openclaw.runtime.tool_call.requested' AND details->>'toolCallId'=$1",
          [outageCall],
        );
        return record.rows[0]?.id === affected;
      },
      { timeoutMs: 20_000 },
    );
    const resultRow = await fixture.pool.query(
      "SELECT d.original_status FROM occ.audit_events e JOIN occ.audit_content_descriptors d ON d.event_id=e.id WHERE e.action='agent.tool_call.result_observed' AND e.details->>'toolCallId'=$1 AND d.kind='tool_result'",
      [outageCall],
    );
    assert.deepEqual(resultRow.rows, [{ original_status: "captured" }]);
    // The first 202 may be lost after protected content has committed. A policy
    // change before the same HTTPS envelope is reposted must not fabricate loss.
    for (const item of [
      { kind: "tool_arguments", value: "partial arguments", partial: true },
      { kind: "tool_arguments", available: false },
    ]) {
      const resend = {
        ...envelope,
        event: { ...event, eventId: randomUUID(), toolCallId: randomUUID() },
        items: [item],
      };
      const before = fixture.state.auditDelivery.health().lostContentItems;
      assert.equal(await post(resend, token, "openclaw", "/internal/runtime-audit/content"), 202);
      await waitUntil(
        "the first incomplete disposition",
        () => fixture.state.auditDelivery.health().lostContentItems === before + 1,
      );
      assert.equal(await post(resend, token, "openclaw", "/internal/runtime-audit/content"), 202);
      await waitUntil(
        "the incomplete exact replay",
        () => fixture.state.auditDelivery.health().queuedEvents === 0,
      );
      assert.equal(fixture.state.auditDelivery.health().lostContentItems, before + 1);
    }
    const pressureWriter = new PostgresPlatformState(fixture.pool, {
      auditDelivery: { maxBytes: 1800, retryDelayMs: 5 },
    });
    try {
      const installationId = (await fixture.pool.query("SELECT id FROM occ.installation")).rows[0]
        .id;
      const makeObservation = () => {
        const id = `aud_${randomUUID()}`;
        const item = auditContentCipher("pressure-fixture-secret-32-byte-minimum").protect(
          { installationId, namespaceId: namespace.id, agentId: agent.id, eventId: id },
          "model_request",
          "x".repeat(2048),
          {
            version: sink.captureStatus().version,
            enabled: true,
            contentRetentionDays: 1,
            maxItemBytes: 4096,
            capacityBytes: 1048576,
          },
        );
        assert.ok(item.payload);
        return {
          item,
          observed: {
            id,
            installationId,
            namespaceId: namespace.id,
            source: "openclaw" as const,
            schemaVersion: 2,
            actorId: "unresolved",
            occurredAt: new Date().toISOString(),
            kind: "runtime_activity" as const,
            action: "agent.model_input.observed",
            resource: { kind: "agent" as const, id: agent.id, namespaceId: namespace.id },
            outcome: "success" as const,
            details: {
              agentRevisionId: revision.id,
              turnId: randomUUID(),
              provenance: "llm_input_hook",
              coverage: "partial",
            },
            content: [item.descriptor],
          },
        };
      };
      const settle = (writer: PostgresPlatformState) =>
        waitUntil(
          "protected writer settled",
          () => writer.auditDelivery.health().queuedEvents === 0,
        );
      const captured = makeObservation();
      fixture.state.observeProtectedAudit(captured.observed, [captured.item.payload!]);
      await settle(fixture.state);
      const beforeReplay = pressureWriter.auditDelivery.health();
      pressureWriter.observeProtectedAudit(captured.observed, [captured.item.payload!]);
      await settle(pressureWriter);
      assert.equal(
        pressureWriter.auditDelivery.health().lostContentItems,
        0,
        "pressure on an exact replay cannot downgrade a committed capture",
      );
      assert.equal(pressureWriter.auditDelivery.health().lostEvents, beforeReplay.lostEvents);
      assert.equal(
        pressureWriter.auditDelivery.health().unconfirmedEvents,
        beforeReplay.unconfirmedEvents,
      );
      const preserved = await fixture.pool.query(
        "SELECT original_status,ref FROM occ.audit_content_descriptors WHERE event_id=$1",
        [captured.observed.id],
      );
      assert.ok("ref" in captured.item.descriptor);
      assert.deepEqual(preserved.rows, [
        { original_status: "captured", ref: captured.item.descriptor.ref },
      ]);
      const refused = makeObservation();
      for (let i = 0; i < 2; i++) {
        pressureWriter.observeProtectedAudit(refused.observed, [refused.item.payload!]);
        await settle(pressureWriter);
      }
      assert.equal(pressureWriter.auditDelivery.health().lostContentItems, 1);
      const healthyBefore = fixture.state.auditDelivery.health().lostContentItems;
      fixture.state.observeProtectedAudit(refused.observed, [refused.item.payload!]);
      await settle(fixture.state);
      assert.equal(fixture.state.auditDelivery.health().lostContentItems, healthyBefore);
      const disposition = await fixture.pool.query(
        "SELECT original_status FROM occ.audit_content_descriptors WHERE event_id=$1",
        [refused.observed.id],
      );
      assert.deepEqual(disposition.rows, [{ original_status: "unavailable" }]);
    } finally {
      await pressureWriter.auditDelivery.close(500);
    }
    const runtimeGap = {
      batchId: randomUUID(),
      occurredAt: new Date().toISOString(),
      count: 1,
      eventId: event.eventId,
    };
    const beforeGap = fixture.state.auditDelivery.health().lostContentItems;
    assert.equal(
      await post(runtimeGap, "invalid", "openclaw", "/internal/runtime-audit/content-gap"),
      401,
    );
    assert.equal(
      await post(runtimeGap, token, "openclaw", "/internal/runtime-audit/content-gap"),
      204,
    );
    assert.equal(
      await post(runtimeGap, token, "openclaw", "/internal/runtime-audit/content-gap"),
      204,
    );
    assert.equal(fixture.state.auditDelivery.health().lostContentItems, beforeGap + 1);
    const gapReceipts = await fixture.pool.query(
      "SELECT details->>'lostContentItemCount' AS count, details->>'agentRevisionId' AS revision, details->>'affectedEventId' AS affected FROM occ.audit_events WHERE action='audit.collection_gap.observed' AND details->>'batchId'=$1",
      [runtimeGap.batchId],
    );
    const exactOriginal = await fixture.pool.query(
      "SELECT id FROM occ.audit_events WHERE details->>'toolCallId'=$1 AND action='openclaw.runtime.tool_call.requested'",
      [replayCall],
    );
    assert.deepEqual(gapReceipts.rows, [
      { count: "1", revision: revision.id, affected: exactOriginal.rows[0].id },
    ]);
    const uncertainGap = { ...runtimeGap, batchId: randomUUID(), disposition: "unconfirmed" };
    const beforeUncertain = fixture.state.auditDelivery.health();
    assert.equal(
      await post(uncertainGap, token, "openclaw", "/internal/runtime-audit/content-gap"),
      204,
    );
    assert.equal(
      await post(uncertainGap, token, "openclaw", "/internal/runtime-audit/content-gap"),
      204,
    );
    assert.equal(
      fixture.state.auditDelivery.health().lostContentItems,
      beforeUncertain.lostContentItems,
    );
    assert.equal(
      fixture.state.auditDelivery.health().unconfirmedContentItems,
      beforeUncertain.unconfirmedContentItems + 1,
    );
    const uncertain = await fixture.pool.query(
      "SELECT details->>'unconfirmedContentItemCount' AS count, details->>'countAccuracy' AS accuracy FROM occ.audit_events WHERE details->>'batchId'=$1",
      [uncertainGap.batchId],
    );
    assert.deepEqual(uncertain.rows, [{ count: "1", accuracy: "unknown" }]);
    await checkProtectedCollection(
      fixture,
      revision,
      listener,
      token,
      envelope.policyVersion,
      base,
    );
    const beforeReplay = fixture.state.auditDelivery.health();
    const disabled = await fixture.inject("PUT", "/installation/audit-capture-policy", {
      enabled: false,
      allowNamespaceOverride: false,
      allowAuditDeletion: false,
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal(await post(envelope, token, "openclaw", "/internal/runtime-audit/content"), 202);
    await waitUntil(
      "the exact repost after disabling capture",
      () => fixture.state.auditDelivery.health().queuedEvents === 0,
    );
    const afterReplay = fixture.state.auditDelivery.health();
    assert.equal(afterReplay.lostContentItems, beforeReplay.lostContentItems);
    assert.equal(afterReplay.lostEvents, beforeReplay.lostEvents);
    assert.equal(afterReplay.unconfirmedEvents, beforeReplay.unconfirmedEvents);
    const committed = await fixture.pool.query(
      "SELECT d.original_status FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.details->>'toolCallId'=$1",
      [replayCall],
    );
    assert.deepEqual(committed.rows, [{ original_status: "captured" }]);
  } finally {
    await lock.query("ROLLBACK").catch(() => {});
    if (outageTrigger) {
      await lock.query("DROP TRIGGER IF EXISTS test_runtime_request_outage ON occ.audit_events");
      await lock.query("DROP FUNCTION IF EXISTS occ.test_runtime_request_outage()");
    }
    await lock.end();
    await sink.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function checkProtectedCollection(
  fixture: Fixture,
  revision: AgentRevision,
  { endpoint, post }: Awaited<ReturnType<typeof startListener>>,
  token: string,
  policyVersion: string,
  base: string,
) {
  // A faulty producer must not recover suppressed tool evidence by using
  // the protected endpoint or nesting it in an otherwise eligible model hook.
  const restricted = await admitAuditRevision(fixture.state, revision, "none");
  const sender = credential(restricted);
  await fixture.state.registerGatewayRuntimeGrant(sender.grant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(sender.token),
  });
  const contentPath = "/internal/runtime-audit/content";
  const sessionId = randomUUID();
  const tool = {
    sessionId,
    turnId: randomUUID(),
    toolCallId: randomUUID(),
    toolName: "read",
    occurredAt: new Date().toISOString(),
  };
  for (const [event, kind] of [
    [
      {
        ...tool,
        eventId: randomUUID(),
        action: "openclaw.runtime.tool_call.requested",
        observedBy: "gateway_hook",
      },
      "tool_arguments",
    ],
    [
      {
        ...tool,
        eventId: randomUUID(),
        action: "agent.tool_call.result_observed",
        provenance: "after_tool_call_hook",
        coverage: "partial",
      },
      "tool_result",
    ],
  ] as const) {
    // Exercise the same valid envelope against both credentials. Malformed
    // input cannot satisfy the refusal or silently lose the positive control.
    const body = { policyVersion, event, items: [{ kind, value: "private-tool" }] };
    assert.equal(await post(body, token, "openclaw", contentPath), 202);
    assert.equal(await post(body, sender.token, "openclaw", contentPath), 403);
  }
  const scopedRun = randomUUID();
  const toolBlock = { type: "tool_use", input: { path: "private-arguments" } };
  for (const [phase, kind, value] of [
    [
      "input",
      "model_request",
      {
        prompt: "kept question",
        systemPrompt: "kept instructions",
        historyMessages: [{ role: "tool", content: "private-result" }],
        tools: [toolBlock],
      },
    ],
    [
      "response",
      "model_response",
      { assistantTexts: ["kept answer"], lastAssistant: { content: [toolBlock] } },
    ],
  ] as const) {
    const modelEnvelope = {
      policyVersion,
      event: {
        action: "agent.model_" + phase + ".observed",
        eventId: randomUUID(),
        occurredAt: new Date().toISOString(),
        sessionId,
        turnId: scopedRun,
        provider: "openai",
        model: "fixture",
        observationUnit: "turn",
        coverage: "partial",
        provenance: phase === "input" ? "llm_input_hook" : "llm_output_hook",
      },
      items: [{ kind, value }],
    };
    assert.equal(await post(modelEnvelope, sender.token, "openclaw", contentPath), 202);
  }
  await waitUntil("both eligible model observations to reach the authorized reader", async () => {
    const page = await fixture.inject("GET", base + "?projectionVersion=6");
    assert.equal(page.statusCode, 200, page.body);
    const models = page
      .json<{ data: AgentAuditPage }>()
      .data.events.filter((row) => row.event === "agent_activity")
      .filter(
        (row) =>
          (row.action === "agent.model_input.observed" ||
            row.action === "agent.model_response.observed") &&
          row.details.turnId === scopedRun,
      );
    if (models.length !== 2) {
      return false;
    }
    assert.deepEqual(models.map((row) => row.action).sort(), [
      "agent.model_input.observed",
      "agent.model_response.observed",
    ]);
    for (const row of models) {
      assert.equal(row.details.agentRevisionId, restricted.id);
      const descriptor = row.content?.[0];
      assert.ok(descriptor && "ref" in descriptor && descriptor.ref);
      const read = await fixture.inject("GET", base + "/" + row.id + "/content/" + descriptor.ref);
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(
        JSON.parse(read.json().data.content),
        descriptor.kind === "model_request"
          ? { prompt: "kept question", systemPrompt: "kept instructions" }
          : { assistantTexts: ["kept answer"] },
      );
    }
    return true;
  });
  const unexpected = await fixture.pool.query(
    "SELECT action FROM occ.audit_events WHERE details->>'agentRevisionId'=$1 AND details ? 'toolCallId'",
    [restricted.id],
  );
  assert.deepEqual(unexpected.rows, []);
}
