import type { RuntimeAuditObservation } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

interface OtlpAnyValue {
  readonly string_value?: string | undefined;
  readonly int_value?: string | undefined;
}

interface OtlpAttribute {
  readonly key: string;
  readonly value?: OtlpAnyValue | undefined;
}

interface OtlpLogRecord {
  readonly attributes: readonly OtlpAttribute[];
  readonly body?: OtlpAnyValue | undefined;
  readonly event_name: string;
}

interface OtlpScopeLogs {
  readonly scope?: { readonly name: string } | undefined;
  readonly log_records: readonly OtlpLogRecord[];
}

interface OtlpResourceLogs {
  readonly resource?: { readonly attributes: readonly OtlpAttribute[] } | undefined;
  readonly scope_logs: readonly OtlpScopeLogs[];
}

interface MutableAnyValue {
  string_value?: string | undefined;
  int_value?: string | undefined;
}

interface MutableAttribute {
  key: string;
  value?: MutableAnyValue | undefined;
}

interface MutableResource {
  readonly attributes: MutableAttribute[];
}

interface MutableScope {
  name: string;
}

interface MutableLogRecord {
  body?: MutableAnyValue | undefined;
  readonly attributes: MutableAttribute[];
  event_name: string;
}

interface MutableScopeLogs {
  scope?: MutableScope | undefined;
  readonly log_records: MutableLogRecord[];
}

interface MutableResourceLogs {
  resource?: MutableResource | undefined;
  readonly scope_logs: MutableScopeLogs[];
}

type NetworkDecision = Extract<RuntimeAuditObservation, { policy: "network_policy" }>;

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MIN_OCCURRED_AT_MS = Date.UTC(2020, 0, 1);
const SANDBOX_ID = "openshell.sandbox.id";
const GAP_EVENT = "openshell.ocsf.gap";
const GAP_DROPPED = "openshell.ocsf.gap.dropped";
const GAP_SINCE = "openshell.ocsf.gap.since_unix_ms";
// OpenShell sends up to 100 records plus one loss report.
const MAX_RECORDS = 101;
const MAX_TOTAL_FIELDS = 16_384;
const MAX_RESOURCE_LOGS = 64;
const MAX_SCOPE_LOGS = 64;
const MAX_ATTRIBUTES = 128;
const MAX_STRING_BYTES = 262_144;
const MAX_JSON_BYTES = 262_144;
export const OPENSHELL_AUDIT_BYTES = 2 * 1024 * 1024;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class WireDecodeError extends Error {}

class WireReader {
  readonly bytes: Uint8Array;
  offset = 0;
  fields = 0;
  records = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readTag(end: number): number {
    this.fields += 1;
    if (this.fields > MAX_TOTAL_FIELDS) {
      throw new WireDecodeError();
    }
    let tag = 0;
    let multiplier = 1;
    for (let i = 0; i < 5; i += 1) {
      if (this.offset >= end) {
        throw new WireDecodeError();
      }
      const byte = this.bytes[this.offset++]!;
      if (i === 4 && byte > 0x0f) {
        throw new WireDecodeError();
      }
      tag += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        if (tag >>> 3 === 0) {
          throw new WireDecodeError();
        }
        return tag;
      }
      multiplier *= 128;
    }
    throw new WireDecodeError();
  }

  readLength(end: number): number {
    let length = 0;
    let multiplier = 1;
    for (let i = 0; i < 5; i += 1) {
      if (this.offset >= end) {
        throw new WireDecodeError();
      }
      const byte = this.bytes[this.offset++]!;
      if (i === 4 && byte > 0x07) {
        throw new WireDecodeError();
      }
      length += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        if (length > end - this.offset) {
          throw new WireDecodeError();
        }
        return length;
      }
      multiplier *= 128;
    }
    throw new WireDecodeError();
  }

  readSubmessageEnd(end: number): number {
    const length = this.readLength(end);
    return this.offset + length;
  }

  readString(end: number, maxBytes: number): string {
    const length = this.readLength(end);
    if (length > maxBytes) {
      throw new WireDecodeError();
    }
    const start = this.offset;
    this.offset = start + length;
    return length === 0 ? "" : UTF8.decode(this.bytes.subarray(start, this.offset));
  }

  readInt64(end: number): string {
    let raw = 0n;
    for (let i = 0; i < 10; i += 1) {
      if (this.offset >= end) {
        throw new WireDecodeError();
      }
      const byte = this.bytes[this.offset++]!;
      if (i === 9 && byte > 0x01) {
        throw new WireDecodeError();
      }
      raw |= BigInt(byte & 0x7f) << BigInt(i * 7);
      if ((byte & 0x80) === 0) {
        return BigInt.asIntN(64, raw).toString(10);
      }
    }
    throw new WireDecodeError();
  }

  skip(wireType: number, end: number): void {
    switch (wireType) {
      case 0: {
        for (let i = 0; i < 10; i += 1) {
          if (this.offset >= end) {
            throw new WireDecodeError();
          }
          const byte = this.bytes[this.offset++]!;
          if (i === 9 && byte > 0x01) {
            throw new WireDecodeError();
          }
          if ((byte & 0x80) === 0) {
            return;
          }
        }
        throw new WireDecodeError();
      }
      case 1:
        if (end - this.offset < 8) {
          throw new WireDecodeError();
        }
        this.offset += 8;
        return;
      case 2: {
        const length = this.readLength(end);
        this.offset += length;
        return;
      }
      case 5:
        if (end - this.offset < 4) {
          throw new WireDecodeError();
        }
        this.offset += 4;
        return;
      default:
        // Reject deprecated groups (3, 4) and invalid wire types (6, 7).
        throw new WireDecodeError();
    }
  }
}

function readAnyValue(
  reader: WireReader,
  end: number,
  target: MutableAnyValue,
  maxStringBytes: number,
): void {
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      target.string_value = reader.readString(end, maxStringBytes);
      target.int_value = undefined;
    } else if (field === 3) {
      if (wire !== 0) {
        throw new WireDecodeError();
      }
      target.int_value = reader.readInt64(end);
      target.string_value = undefined;
    } else {
      reader.skip(wire, end);
      // Other OTLP AnyValue oneof variants (bool, double, array, kvlist, bytes) clear earlier values.
      if (field === 2 || field === 4 || field === 5 || field === 6 || field === 7) {
        target.string_value = undefined;
        target.int_value = undefined;
      }
    }
  }
}

function readKeyValue(reader: WireReader, end: number): MutableAttribute {
  const entry: MutableAttribute = { key: "" };
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      entry.key = reader.readString(end, MAX_STRING_BYTES);
    } else if (field === 2) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      entry.value ??= {};
      readAnyValue(reader, subEnd, entry.value, MAX_STRING_BYTES);
    } else {
      reader.skip(wire, end);
    }
  }
  return entry;
}

function readResource(reader: WireReader, end: number, target: MutableResource): void {
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2 || target.attributes.length >= MAX_ATTRIBUTES) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      target.attributes.push(readKeyValue(reader, subEnd));
    } else {
      reader.skip(wire, end);
    }
  }
}

function readScope(reader: WireReader, end: number, target: MutableScope): void {
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      target.name = reader.readString(end, MAX_STRING_BYTES);
    } else {
      reader.skip(wire, end);
    }
  }
}

function readLogRecord(reader: WireReader, end: number): MutableLogRecord {
  const record: MutableLogRecord = { attributes: [], event_name: "" };
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 5) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      record.body ??= {};
      readAnyValue(reader, subEnd, record.body, MAX_JSON_BYTES);
    } else if (field === 6) {
      if (wire !== 2 || record.attributes.length >= MAX_ATTRIBUTES) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      record.attributes.push(readKeyValue(reader, subEnd));
    } else if (field === 12) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      record.event_name = reader.readString(end, MAX_STRING_BYTES);
    } else {
      reader.skip(wire, end);
    }
  }
  return record;
}

function readScopeLogs(reader: WireReader, end: number): MutableScopeLogs {
  const scopeLogs: MutableScopeLogs = { log_records: [] };
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      scopeLogs.scope ??= { name: "" };
      readScope(reader, subEnd, scopeLogs.scope);
    } else if (field === 2) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      reader.records += 1;
      if (reader.records > MAX_RECORDS) {
        throw new OpenShellAuditBatchError("too_many_records", reader.records, undefined);
      }
      scopeLogs.log_records.push(readLogRecord(reader, subEnd));
    } else {
      reader.skip(wire, end);
    }
  }
  return scopeLogs;
}

function readResourceLogs(reader: WireReader, end: number): MutableResourceLogs {
  const resourceLogs: MutableResourceLogs = { scope_logs: [] };
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      resourceLogs.resource ??= { attributes: [] };
      readResource(reader, subEnd, resourceLogs.resource);
    } else if (field === 2) {
      if (wire !== 2 || resourceLogs.scope_logs.length >= MAX_SCOPE_LOGS) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      resourceLogs.scope_logs.push(readScopeLogs(reader, subEnd));
    } else {
      reader.skip(wire, end);
    }
  }
  return resourceLogs;
}

function decodeOtlpLogsRequest(payload: Uint8Array): {
  readonly resource_logs: readonly OtlpResourceLogs[];
  readonly records: number;
} {
  if (!(payload instanceof Uint8Array) || payload.byteLength > OPENSHELL_AUDIT_BYTES) {
    throw new WireDecodeError();
  }
  const reader = new WireReader(payload);
  const resource_logs: MutableResourceLogs[] = [];
  const end = payload.byteLength;
  while (reader.offset < end) {
    const tag = reader.readTag(end);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) {
      if (wire !== 2 || resource_logs.length >= MAX_RESOURCE_LOGS) {
        throw new WireDecodeError();
      }
      const subEnd = reader.readSubmessageEnd(end);
      resource_logs.push(readResourceLogs(reader, subEnd));
    } else {
      reader.skip(wire, end);
    }
  }
  return { resource_logs, records: reader.records };
}

function attribute(attributes: readonly OtlpAttribute[] | undefined, key: string) {
  const values = attributes?.filter((entry) => entry.key === key);
  return values?.length === 1 ? values[0]?.value : undefined;
}

function networkDecision(record: OtlpLogRecord, sandboxId: string): NetworkDecision | undefined {
  // OCSF Network Activity (4001) and HTTP Activity (4002).
  const classUid = attribute(record.attributes, "ocsf.class_uid")?.int_value;
  if (classUid !== "4001" && classUid !== "4002") {
    return undefined;
  }
  const source = record.body?.string_value;
  if (source === undefined || Buffer.byteLength(source) > MAX_JSON_BYTES) {
    throw new Error("The OpenShell network audit record is invalid.");
  }
  const body = asRecord(JSON.parse(source) as unknown);
  if (body === undefined) {
    throw new Error("The OpenShell network audit record is invalid.");
  }
  const metadata = asRecord(body.metadata);
  const product = asRecord(metadata?.product);
  const eventId = metadata?.uid;
  const time = body.time;
  if (
    body.class_uid !== Number(classUid) ||
    metadata?.version !== "1.8.0" ||
    product?.name !== "OpenShell Sandbox Supervisor" ||
    attribute(record.attributes, SANDBOX_ID)?.string_value !== sandboxId ||
    asRecord(asRecord(body.device)?.container)?.uid !== sandboxId ||
    typeof eventId !== "string" ||
    !UUID.test(eventId) ||
    attribute(record.attributes, "ocsf.metadata.uid")?.string_value !== eventId ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    time < MIN_OCCURRED_AT_MS ||
    time > Date.now() + 60_000
  ) {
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
  if (
    dropped === undefined ||
    dropped < 1 ||
    since === undefined ||
    since > 8_640_000_000_000_000
  ) {
    throw new Error("The OpenShell loss report is invalid.");
  }
  return { dropped, since };
}

export function createOpenShellAuditDecoder() {
  return (payload: Buffer): OpenShellAuditBatch => {
    let decoded: ReturnType<typeof decodeOtlpLogsRequest>;
    try {
      decoded = decodeOtlpLogsRequest(payload);
    } catch (error) {
      if (error instanceof OpenShellAuditBatchError) {
        throw error;
      }
      throw new OpenShellAuditBatchError("undecodable", undefined, undefined);
    }
    const { resource_logs: resources, records } = decoded;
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
      for (const scope of entry.scope_logs) {
        if (scope.scope?.name !== "openshell.ocsf") {
          continue;
        }
        for (const record of scope.log_records) {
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
