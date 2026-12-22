import type { AgentTraceListResponse, AgentTraceResponse } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import { readFile } from "node:fs/promises";
import type { Static } from "typebox";
import { Agent, request } from "undici";

export interface TempoTraceSettings {
  readonly endpoint: string;
  readonly tenant: string;
  readonly tokenFile: string;
  readonly caFile?: string;
}

export interface TraceScope {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
}

type TraceList = Static<typeof AgentTraceListResponse>["data"];
type Trace = Static<typeof AgentTraceResponse>["data"];
type TraceSpan = Trace["spans"][number];
type JsonRecord = Record<string, unknown>;

export interface AgentTraceReader {
  list(
    scope: TraceScope,
    minutes: number,
    before: number | undefined,
    signal: AbortSignal,
  ): Promise<TraceList>;
  get(scope: TraceScope, id: string, signal: AbortSignal): Promise<Trace | undefined>;
  close(): Promise<void>;
}

const maxResponseBytes = 2 * 1024 * 1024;
const maxTraceSpans = 250;
const listLimit = 10;
const queryTimeoutMs = 5000;
const nanosPerMillisecond = 1_000_000n;
const scopeFields = {
  namespaceId: "openclaw.namespace.id",
  agentId: "openclaw.agent.id",
  revisionId: "openclaw.revision.id",
} as const;
const phases = new Map<string, TraceSpan["phase"]>([
  ["openclaw.run", "turn"],
  ["openclaw.harness.run", "harness"],
  ["openclaw.model.call", "model"],
  ["openclaw.tool.execution", "tool"],
  ["openclaw.message.processed", "message"],
]);

function records(value: unknown): readonly JsonRecord[] {
  if (!Array.isArray(value) || value.some((item) => asRecord(item) === undefined)) {
    throw new Error("Unexpected trace backend response");
  }
  return value as JsonRecord[];
}

function attributes(value: unknown): Map<string, unknown> {
  const properties = new Map<string, unknown>();
  for (const item of records(value ?? [])) {
    if (typeof item.key !== "string" || properties.has(item.key)) {
      throw new Error("Unexpected trace attributes");
    }
    properties.set(item.key, asRecord(item.value)?.stringValue);
  }
  return properties;
}

function hexId(value: unknown, bytes: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  if (value.length === bytes * 2 && /^[a-fA-F0-9]+$/.test(value)) {
    return /^0+$/.test(value) ? undefined : value.toLowerCase();
  }
  // Tempo responses may use either OTLP hex IDs or protobuf JSON byte strings.
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const decoded = Buffer.from(value, "base64");
    if (
      decoded.length === bytes &&
      decoded.some((byte) => byte !== 0) &&
      decoded.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "")
    ) {
      return decoded.toString("hex");
    }
  }
  return undefined;
}

function epochNanos(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^[0-9]{1,19}$/.test(value)) {
    return undefined;
  }
  return BigInt(value);
}

function outcome(span: JsonRecord): TraceSpan["outcome"] {
  const status = asRecord(span.status)?.code;
  const observed = attributes(span.attributes).get("openclaw.outcome");
  if (
    status === 2 ||
    status === "STATUS_CODE_ERROR" ||
    observed === "failed" ||
    observed === "error"
  ) {
    return "failed";
  }
  return observed === "completed" ||
    observed === "success" ||
    status === 1 ||
    status === "STATUS_CODE_OK"
    ? "completed"
    : "unknown";
}

type ObservedSpan = Pick<TraceSpan, "id" | "parentId" | "phase" | "outcome"> & {
  readonly start: bigint;
  readonly end: bigint;
};

function projectTrace(body: unknown, id: string, scope: TraceScope): Trace | undefined {
  const batches = records(asRecord(body)?.batches ?? asRecord(body)?.resourceSpans);
  const spans: ObservedSpan[] = [];
  const seenIds = new Set<string>();
  for (const batch of batches) {
    const resource = attributes(asRecord(batch.resource)?.attributes);
    // A trace lookup can return multiple resource groups. Every group must belong
    // to the selected revision, including groups with phases we would omit.
    if (
      Object.entries(scopeFields).some(
        ([key, field]) => resource.get(field) !== scope[key as keyof TraceScope],
      )
    ) {
      return undefined;
    }
    for (const group of records(batch.scopeSpans)) {
      for (const span of records(group.spans)) {
        const spanId = hexId(span.spanId, 8);
        if (spanId === undefined || hexId(span.traceId, 16) !== id || seenIds.has(spanId)) {
          return undefined;
        }
        seenIds.add(spanId);
        if (seenIds.size > maxTraceSpans) {
          return undefined;
        }
        const phase = typeof span.name === "string" ? phases.get(span.name) : undefined;
        const start = epochNanos(span.startTimeUnixNano);
        const end = epochNanos(span.endTimeUnixNano);
        if (phase === undefined || start === undefined || end === undefined || end < start) {
          continue;
        }
        const parentId = hexId(span.parentSpanId, 8);
        spans.push({
          id: spanId,
          ...(parentId === undefined ? {} : { parentId }),
          phase,
          start,
          end,
          outcome: outcome(span),
        });
      }
    }
  }
  spans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const first = spans[0];
  if (first === undefined) {
    return undefined;
  }
  const lastEnd = spans.reduce((end, span) => (span.end > end ? span.end : end), first.end);
  const turn = spans.find((span) => span.phase === "turn");
  const disclosed = new Set(spans.map((span) => span.id));
  return {
    id,
    startedAt: Number(first.start / nanosPerMillisecond),
    durationMs: Number(lastEnd - first.start) / Number(nanosPerMillisecond),
    outcome: turn?.outcome ?? "unknown",
    spans: spans.map((span) => ({
      id: span.id,
      ...(span.parentId !== undefined && disclosed.has(span.parentId)
        ? { parentId: span.parentId }
        : {}),
      phase: span.phase,
      offsetMs: Number(span.start - first.start) / Number(nanosPerMillisecond),
      durationMs: Number(span.end - span.start) / Number(nanosPerMillisecond),
      outcome: span.outcome,
    })),
  };
}

async function readResponse(body: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maxResponseBytes) {
      throw new Error("Trace backend response exceeded the byte limit");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export function createTempoTraceReader(
  settings: TempoTraceSettings | undefined,
): AgentTraceReader | undefined {
  if (settings === undefined) {
    return undefined;
  }
  const { endpoint, tenant, tokenFile, caFile } = settings;
  let connection: Promise<Agent> | undefined;
  async function openConnection() {
    const ca = caFile === undefined ? undefined : await readFile(caFile);
    return new Agent({ connections: 6, ...(ca === undefined ? {} : { connect: { ca } }) });
  }
  const base = new URL(endpoint.endsWith("/") ? endpoint : endpoint + "/");

  async function query(path: string, token: string, signal: AbortSignal): Promise<unknown> {
    connection ??= openConnection().catch((error: unknown) => {
      connection = undefined;
      throw error;
    });
    const response = await request(new URL(path, base), {
      dispatcher: await connection,
      signal,
      headers: {
        accept: "application/json",
        authorization: "Bearer " + token,
        "x-scope-orgid": tenant,
      },
    });
    if (response.statusCode === 200) {
      return readResponse(response.body);
    }
    response.body.destroy();
    if (response.statusCode !== 404 || !path.startsWith("api/v2/traces/")) {
      throw new Error("Trace backend request failed");
    }
    return undefined;
  }

  async function token(): Promise<string> {
    const value = (await readFile(tokenFile, "utf8")).trim();
    if (value.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/.test(value)) {
      throw new Error("Invalid trace backend credential");
    }
    return value;
  }

  async function load(
    scope: TraceScope,
    id: string,
    credential: string,
    signal: AbortSignal,
  ): Promise<Trace | undefined> {
    const body = asRecord(await query("api/v2/traces/" + id, credential, signal));
    if (
      body === undefined ||
      (body.status !== undefined && body.status !== "COMPLETE" && body.status !== 0)
    ) {
      return undefined;
    }
    return projectTrace(body.trace, id, scope);
  }

  return {
    async list(scope, minutes, before, signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(queryTimeoutMs)]);
      const credential = await token();
      const end = Math.floor(Math.min(before ?? Date.now(), Date.now()) / 1000);
      const start = Math.max(0, end - minutes * 60);
      const conditions = Object.entries(scopeFields).map(
        ([key, field]) =>
          "resource." + field + " = " + JSON.stringify(scope[key as keyof TraceScope]),
      );
      const params = new URLSearchParams({
        q: "{ " + conditions.join(" && ") + " }",
        start: String(start),
        end: String(end),
        limit: String(listLimit),
      });
      const body = asRecord(await query("api/search?" + params, credential, deadline));
      const candidates = records(body?.traces ?? []).slice(0, listLimit);
      const ids = new Set(
        candidates.flatMap(({ traceID }) => {
          const id = hexId(traceID, 16);
          return id === undefined ? [] : [id];
        }),
      );
      // Search returns candidate IDs. Derive public summaries from the same
      // scope-checked payload used for the detail, never from Tempo's aggregates.
      const traces = await Promise.all([...ids].map((id) => load(scope, id, credential, deadline)));
      return {
        limitReached: candidates.length === listLimit,
        traces: traces
          .flatMap((trace) =>
            trace === undefined
              ? []
              : [
                  {
                    id: trace.id,
                    startedAt: trace.startedAt,
                    durationMs: trace.durationMs,
                    outcome: trace.outcome,
                  },
                ],
          )
          .sort((a, b) => b.startedAt - a.startedAt),
      };
    },
    async get(scope, id, signal) {
      if (!/^[a-f0-9]{32}$/.test(id)) {
        return undefined;
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(queryTimeoutMs)]);
      return load(scope, id, await token(), deadline);
    },
    async close() {
      const current = await connection?.catch(() => undefined);
      await current?.close();
    },
  };
}
