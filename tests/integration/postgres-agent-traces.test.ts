import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:https";
import test from "node:test";
import type { Static } from "typebox";

import { createTempoTraceReader } from "../../apps/controller/src/backends/agent-traces/tempo.ts";
import type {
  AgentTraceListResponse,
  AgentTraceResponse,
} from "../../packages/contracts/src/index.ts";
import { startAgentTraceTempo } from "../helpers/agent-trace-tempo.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

const authSecret = "agent-trace-postgres-auth-test-secret";
const endpoint = process.env.OCC_TEST_TRACE_TEMPO_QUERY;
const ingest = process.env.OCC_TEST_TRACE_TEMPO_INGEST;
const caFile = process.env.OCC_TEST_TRACE_TEMPO_CA;
const tokenFile = process.env.OCC_TEST_TRACE_TEMPO_TOKEN_FILE;
const manualTempo =
  endpoint && ingest && caFile && tokenFile ? { endpoint, ingest, caFile, tokenFile } : undefined;
const containerTempo = process.env.OCC_TEST_TRACE_TEMPO_CONTAINER === "1";

test("a normal deployed Agent has no trace dependency by default", requiresPostgres, async (t) => {
  const app = await createPostgresAgentApp(t, { label: "trace-off", authSecret });
  const { namespace, agent, revision } = await app.deployAgent("Tracing disabled");
  const path = `/namespaces/` + namespace.id + `/agents/` + agent.id;
  const permissions = await app.inject("GET", path + "/permissions");
  assert.equal(permissions.statusCode, 200);
  assert.equal(permissions.json().data.readTraces, undefined);
  const response = await app.inject("GET", path + "/deployments/" + revision.id + "/traces");
  assert.equal(response.statusCode, 501, response.body);
});

test(
  "unavailable trace query credentials do not block Agent deployment",
  requiresPostgres,
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-trace-query-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const token = join(directory, "token");
    await writeFile(token, "fixture-token");
    const reader = createTempoTraceReader({
      endpoint: "https://127.0.0.1:1",
      tenant: "trace-fixture",
      tokenFile: token,
      caFile: join(directory, "missing.pem"),
    });
    assert.ok(reader);
    const fixture = await createPostgresAgentApp(t, {
      label: "trace-unavailable",
      authSecret,
      appOptions: { agentTraceReader: reader },
    });
    const { namespace, agent, revision } = await fixture.deployAgent("Trace backend unavailable");
    const iam = "/namespaces/" + namespace.id + "/iam";
    // An authorized reader gets a query error. The real API and Agent workflow start
    // even when the configured query service's CA mount is temporarily absent.
    const role = await fixture.inject("POST", iam + "/roles", {
      permissions: [{ action: "read_traces", resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const grant = await fixture.inject("POST", iam + "/access-bindings", {
      subjectKind: "identity",
      subjectId: fixture.principal.id,
      roleId: role.json().data.id,
      resourceKind: "agent",
      resourceId: agent.id,
    });
    assert.equal(grant.statusCode, 201, grant.body);
    const response = await fixture.inject(
      "GET",
      "/namespaces/" +
        namespace.id +
        "/agents/" +
        agent.id +
        "/deployments/" +
        revision.id +
        "/traces",
    );
    assert.equal(response.statusCode, 503, response.body);
  },
);

test(
  "the exact Agent grant reads sampled metadata from Tempo and revocation stops the next read",
  {
    skip:
      requiresPostgres.skip ||
      (manualTempo || containerTempo
        ? false
        : "Select the loopback TLS Tempo fixture documented in docs/testing/ci/observability-demo.md."),
    timeout: 13 * 60_000,
  },
  async (t) => {
    const { endpoint, ingest, caFile, tokenFile } = manualTempo ?? (await startAgentTraceTempo(t));
    for (const url of [endpoint, ingest]) {
      assert.equal(new URL(url).hostname, "127.0.0.1", "Use a disposable loopback Tempo fixture");
    }
    const reader = createTempoTraceReader({
      endpoint,
      tenant: "trace-fixture",
      caFile,
      tokenFile,
    });
    assert.ok(reader);
    const fixture = await createPostgresAgentApp(t, {
      label: "trace-view",
      authSecret,
      appOptions: { agentTraceReader: reader },
    });
    const { namespace, agent, revision } = await fixture.deployAgent("Traced Agent");
    const other = await fixture.deployAgent("Other Agent");
    const namespacePath = "/namespaces/" + namespace.id;
    const agentPath = namespacePath + "/agents/" + agent.id;
    const path = agentPath + "/deployments/" + revision.id + "/traces";
    const iam = namespacePath + "/iam";
    async function create(path: string, body: object) {
      const result = await fixture.inject("POST", path, body);
      assert.equal(result.statusCode, 201, result.statusCode === 201 ? undefined : result.body);
      return result.json().data as Record<string, string>;
    }
    const caller = await create(iam + "/service-principals", {});
    const operator = await create(iam + "/roles", {
      permissions: [
        { action: "read", resourceKind: "agent" },
        { action: "interact", resourceKind: "agent" },
        { action: "read", resourceKind: "agent_revision" },
      ],
    });
    const binding = {
      subjectKind: "identity",
      subjectId: caller.id,
      resourceKind: "agent",
      resourceId: agent.id,
    };
    await create(iam + "/access-bindings", { ...binding, roleId: operator.id });
    const key = await create("/api/auth/service-keys", {
      servicePrincipalId: caller.id,
      namespaceId: namespace.id,
      name: "trace-reader-" + randomUUID().slice(0, 8),
    });
    const read = (url: string) =>
      fixture.app.inject({
        method: "GET",
        url,
        headers: { "x-api-key": key.key! },
      });

    // Use deployed scope IDs from OCC. The OTLP fixture goes straight to Tempo
    // because this test proves OCC reads, not the Collector's Pod attribution.
    const traceId = randomBytes(16).toString("hex");
    const mixedId = randomBytes(16).toString("hex");
    const start = BigInt(Date.now() - 5000) * 1_000_000n;
    const sentinel = "fixture-private-trace-attribute";
    const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    function resource(
      scope: { namespace: { id: string }; agent: { id: string }; revision: { id: string } },
      ids: readonly string[],
      startedAt = start,
    ) {
      return {
        resource: {
          attributes: [
            attribute("service.name", "openclaw-gateway"),
            attribute("openclaw.namespace.id", scope.namespace.id),
            attribute("openclaw.agent.id", scope.agent.id),
            attribute("openclaw.revision.id", scope.revision.id),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "oce.integration" },
            spans: ids.map((id, index) => ({
              traceId: id,
              spanId: randomBytes(8).toString("hex"),
              name: "openclaw.run",
              startTimeUnixNano: (startedAt - BigInt(index) * 1_000_000_000n).toString(),
              endTimeUnixNano: (
                startedAt -
                BigInt(index) * 1_000_000_000n +
                350_000_000n
              ).toString(),
              attributes: [
                attribute("openclaw.outcome", "completed"),
                attribute("private", sentinel),
              ],
            })),
          },
        ],
      };
    }
    async function exportSpans(resourceSpans: ReturnType<typeof resource>[]) {
      const exported = await fetch(new URL("/v1/traces", ingest), {
        method: "POST",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceSpans }),
      });
      assert.equal(exported.status, 200, await exported.text());
    }
    await exportSpans([resource({ namespace, agent, revision }, [traceId])]);
    assert.equal((await read(path)).statusCode, 403);
    assert.equal((await read(path + "/" + traceId)).statusCode, 403);

    const traceRole = await create(iam + "/roles", {
      permissions: [{ action: "read_traces", resourceKind: "agent" }],
    });
    // Namespace-wide bindings are supported as configured policy. Seed that
    // scope here because the exact-resource binding route does not create it.
    await fixture.pool.query(
      "INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id) VALUES ($1, $2, $3, $4)",
      ["binding_" + randomUUID(), namespace.id, caller.id, traceRole.id],
    );
    assert.equal((await read(agentPath + "/permissions")).json().data.readTraces, undefined);
    assert.equal((await read(path)).statusCode, 403);
    assert.equal((await read(path + "/" + traceId)).statusCode, 403);

    const traceGrant = await create(iam + "/access-bindings", { ...binding, roleId: traceRole.id });

    // A direct exact grant unlocks both the permission preview and the trace APIs.
    assert.equal((await read(agentPath + "/permissions")).json().data.readTraces, true);
    await waitUntil(
      "scoped sample is indexed by Tempo",
      async () => {
        const result = await read(path);
        assert.equal(result.statusCode, 200, result.body);
        const data = result.json<Static<typeof AgentTraceListResponse>>().data;
        assert.equal(data.limitReached, false);
        assert.ok(data.traces.every((row) => row.id === traceId));
        return data.traces.some((row) => row.id === traceId);
      },
      { timeoutMs: 25_000, intervalMs: 1100 },
    );

    const timeline = await read(path + "/" + traceId);
    assert.equal(timeline.statusCode, 200, timeline.body);
    assert.equal(timeline.headers["cache-control"], "no-store");
    assert.doesNotMatch(timeline.body, new RegExp(sentinel));
    const trace = timeline.json<Static<typeof AgentTraceResponse>>().data;
    assert.equal(trace.id, traceId);
    assert.equal(trace.durationMs, 350);
    assert.equal(trace.outcome, "completed");
    assert.deepEqual(
      trace.spans.map((span) => span.phase),
      ["turn"],
    );
    // More matches than a single response can hold trigger a limit signal.
    // Narrowing the same window end excludes the older samples.
    const older = Array.from({ length: 11 }, () => randomBytes(16).toString("hex"));
    await exportSpans([resource({ namespace, agent, revision }, older, start - 120_000_000_000n)]);
    const before = Date.now();
    await waitUntil(
      "the real Tempo search reaches its candidate limit",
      async () => {
        const result = await read(path + "?minutes=60&before=" + before);
        assert.equal(result.statusCode, 200, result.body);
        const data = result.json<Static<typeof AgentTraceListResponse>>().data;
        if (!data.limitReached) {
          return false;
        }
        // Tempo can index a candidate before its detail is available. A full
        // candidate batch signals the limit even when OCC cannot return every row.
        const matches = new Set([traceId, ...older]);
        assert.ok(data.traces.length <= 10);
        assert.ok(data.traces.every((row) => matches.has(row.id)));
        assert.equal(new Set(data.traces.map((row) => row.id)).size, data.traces.length);
        return true;
      },
      { timeoutMs: 20_000, intervalMs: 1100 },
    );
    const narrowed = await read(path + "?minutes=1&before=" + before);
    assert.equal(narrowed.statusCode, 200, narrowed.body);
    const narrowedData = narrowed.json<Static<typeof AgentTraceListResponse>>().data;
    assert.equal(narrowedData.limitReached, false);
    assert.deepEqual(
      narrowedData.traces.map((row) => row.id),
      [traceId],
    );

    await exportSpans([
      resource({ namespace, agent, revision }, [mixedId]),
      resource(other, [mixedId]),
    ]);
    // Confirm both scope groups reached Tempo so an absent trace cannot satisfy
    // the denial case. This direct read uses the real backend's TLS endpoint.
    const ca = await readFile(caFile);
    await waitUntil(
      "Tempo has both resource groups of the mixed trace",
      () =>
        new Promise<boolean>((resolve, reject) => {
          const request = get(
            new URL("/api/v2/traces/" + mixedId, endpoint),
            { ca, signal: AbortSignal.timeout(5000) },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.on("error", reject);
              response.on("end", () => {
                if (response.statusCode !== 200) {
                  resolve(false);
                  return;
                }
                try {
                  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    trace?: { resourceSpans?: unknown[] };
                  };
                  resolve(body.trace?.resourceSpans?.length === 2);
                } catch (error) {
                  reject(error);
                }
              });
            },
          );
          request.on("error", reject);
        }),
      { timeoutMs: 20_000, intervalMs: 1000 },
    );
    assert.equal((await read(path + "/" + mixedId)).statusCode, 404);
    assert.equal(
      (await read(agentPath + "/deployments/" + other.revision.id + "/traces")).statusCode,
      404,
    );

    const removed = await fixture.inject("DELETE", iam + "/access-bindings/" + traceGrant.id);
    assert.equal(removed.statusCode, 204);
    // The broader binding still exists after revocation.
    assert.equal((await read(path + "/" + traceId)).statusCode, 403);
    await waitUntil("trace disclosure and denial are attributable", async () => {
      const { rows } = await fixture.pool.query(
        "SELECT DISTINCT kind FROM occ.audit_events WHERE actor_id = $1 AND action = $2",
        [caller.id, "openclaw.agents.traces.read"],
      );
      return (
        rows.some((row) => row.kind === "access") &&
        rows.some((row) => row.kind === "authorization_denial")
      );
    });
  },
);
