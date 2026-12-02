import { fileURLToPath } from "node:url";

import { loadSync, type MessageTypeDefinition } from "@grpc/proto-loader";
import type { RuntimeAuditObservation } from "@openclaw-enterprise/contracts";

interface OtlpAttribute {
  readonly key?: string;
  readonly value?: { readonly string_value?: string; readonly int_value?: string };
}

interface OtlpLogRecord {
  readonly attributes?: readonly OtlpAttribute[];
  readonly body?: { readonly string_value?: string };
  readonly event_name?: string;
}

interface OtlpLogsRequest {
  readonly resource_logs?: readonly {
    readonly resource?: { readonly attributes?: readonly OtlpAttribute[] };
    readonly scope_logs?: readonly {
      readonly scope?: { readonly name?: string };
      readonly log_records?: readonly OtlpLogRecord[];
    }[];
  }[];
}

type NetworkDecision = Extract<RuntimeAuditObservation, { policy: "network_policy" }>;

const OTLP_TYPE = "opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest";
const OTLP_PROTO = fileURLToPath(new URL("./proto/otlp-audit-logs.proto", import.meta.url));
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SANDBOX_ID = "openshell.sandbox.id";
const GAP_EVENT = "openshell.ocsf.gap";
const GAP_DROPPED = "openshell.ocsf.gap.dropped";
const GAP_SINCE = "openshell.ocsf.gap.since_unix_ms";
// OpenShell sends up to 100 records plus one loss report.
const MAX_RECORDS = 101;
export const OPENSHELL_AUDIT_BYTES = 2 * 1024 * 1024;

function attribute(attributes: readonly OtlpAttribute[] | undefined, key: string) {
  const values = attributes?.filter((entry) => entry.key === key);
  return values?.length === 1 ? values[0]?.value : undefined;
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function networkDecision(record: OtlpLogRecord, sandboxId: string): NetworkDecision | undefined {
  // OCSF Network Activity (4001) and HTTP Activity (4002).
  const classUid = attribute(record.attributes, "ocsf.class_uid")?.int_value;
  if (classUid !== "4001" && classUid !== "4002") {
    return undefined;
  }
  const source = record.body?.string_value;
  if (source === undefined) {
    throw new Error("The OpenShell network audit record is invalid.");
  }
  const body = object(JSON.parse(source) as unknown);
  if (body === undefined) {
    throw new Error("The OpenShell network audit record is invalid.");
  }
  // Every denied action is a deny, whatever the disposition: OpenShell reports a refused
  // unsupported scheme as Denied with disposition Rejected (25). An allow needs disposition Allowed.
  let decision: NetworkDecision["decision"];
  if (body.action_id === 2) {
    decision = "deny";
  } else if (body.action_id === 1 && body.disposition_id === 1) {
    decision = "allow";
  } else {
    return undefined;
  }
  const metadata = object(body.metadata);
  const product = object(metadata?.product);
  const eventId = metadata?.uid;
  const time = body.time;
  if (
    body.class_uid !== Number(classUid) ||
    metadata?.version !== "1.8.0" ||
    product?.name !== "OpenShell Sandbox Supervisor" ||
    attribute(record.attributes, SANDBOX_ID)?.string_value !== sandboxId ||
    object(object(body.device)?.container)?.uid !== sandboxId ||
    typeof eventId !== "string" ||
    !UUID.test(eventId) ||
    attribute(record.attributes, "ocsf.metadata.uid")?.string_value !== eventId ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    time < 0 ||
    time > Date.now() + 60_000
  ) {
    throw new Error("The OpenShell network audit record is invalid.");
  }
  return {
    action: "openclaw.runtime.policy.decided",
    policy: "network_policy",
    eventId,
    occurredAt: new Date(time).toISOString(),
    decision,
    sandboxId,
  };
}

export interface OpenShellAuditBatch {
  // The reporting supervisor's Sandbox, when the batch carries a decision or a loss report.
  readonly sandboxId: string | undefined;
  readonly records: number;
  readonly observations: readonly NetworkDecision[];
  // Records the supervisor dropped before export, from its loss reports in this batch.
  readonly dropped: number;
  readonly droppedSince: number | undefined;
}

export type OpenShellAuditRejection =
  "undecodable" | "too_many_records" | "mixed_supervisors" | "invalid_record";

/** A refused batch. It carries counts and the Sandbox ID only, never record contents. */
export class OpenShellAuditBatchError extends Error {
  readonly reason: OpenShellAuditRejection;
  readonly records: number | undefined;
  readonly sandboxId: string | undefined;

  constructor(
    reason: OpenShellAuditRejection,
    records: number | undefined,
    sandboxId: string | undefined,
  ) {
    super("The OpenShell audit batch is invalid.");
    this.name = "OpenShellAuditBatchError";
    this.reason = reason;
    this.records = records;
    this.sandboxId = sandboxId;
  }
}

function count(value: OtlpAttribute["value"]) {
  const digits = value?.int_value;
  if (digits === undefined || !/^\d{1,19}$/.test(digits)) {
    return undefined;
  }
  return Math.min(Number(digits), Number.MAX_SAFE_INTEGER);
}

// OpenShell adds one loss report to the next batch after it drops records: queue full,
// oversized record, or a batch that failed all its retries.
function lossReport(record: OtlpLogRecord) {
  const dropped = count(attribute(record.attributes, GAP_DROPPED));
  const since = count(attribute(record.attributes, GAP_SINCE));
  // The latest time a JavaScript Date can hold.
  if (dropped === undefined || since === undefined || since > 8_640_000_000_000_000) {
    throw new Error("The OpenShell loss report is invalid.");
  }
  return { dropped, since };
}

export function createOpenShellAuditDecoder() {
  const definition = loadSync(OTLP_PROTO, { keepCase: true, longs: String })[OTLP_TYPE];
  if (definition === undefined || !("deserialize" in definition)) {
    throw new Error("The OpenShell OTLP logs decoder is unavailable.");
  }
  const decode = (definition as MessageTypeDefinition<object, OtlpLogsRequest>).deserialize;
  return (payload: Buffer): OpenShellAuditBatch => {
    let request: OtlpLogsRequest;
    try {
      request = decode(payload);
    } catch {
      throw new OpenShellAuditBatchError("undecodable", undefined, undefined);
    }
    const resources = request.resource_logs ?? [];
    const records = resources
      .flatMap((entry) => entry.scope_logs ?? [])
      .reduce((total, scope) => total + (scope.log_records?.length ?? 0), 0);
    if (records > MAX_RECORDS) {
      throw new OpenShellAuditBatchError("too_many_records", records, undefined);
    }
    const observations: NetworkDecision[] = [];
    let reporter: string | undefined;
    let dropped = 0;
    let droppedSince: number | undefined;
    for (const entry of resources) {
      const attributes = entry.resource?.attributes;
      const service = attribute(attributes, "service.name")?.string_value;
      const sandboxId = attribute(attributes, SANDBOX_ID)?.string_value;
      if (service !== "openshell-supervisor" || sandboxId === undefined || !UUID.test(sandboxId)) {
        continue;
      }
      for (const scope of entry.scope_logs ?? []) {
        if (scope.scope?.name !== "openshell.ocsf") {
          continue;
        }
        for (const record of scope.log_records ?? []) {
          let event: NetworkDecision | ReturnType<typeof lossReport> | undefined;
          try {
            event =
              record.event_name === GAP_EVENT
                ? lossReport(record)
                : networkDecision(record, sandboxId);
          } catch {
            throw new OpenShellAuditBatchError("invalid_record", records, reporter ?? sandboxId);
          }
          if (event === undefined) {
            continue;
          }
          if (reporter !== undefined && reporter !== sandboxId) {
            throw new OpenShellAuditBatchError("mixed_supervisors", records, reporter);
          }
          reporter = sandboxId;
          if ("decision" in event) {
            observations.push(event);
          } else {
            dropped = Math.min(dropped + event.dropped, Number.MAX_SAFE_INTEGER);
            droppedSince = Math.min(droppedSince ?? event.since, event.since);
          }
        }
      }
    }
    return { sandboxId: reporter, records, observations, dropped, droppedSince };
  };
}
