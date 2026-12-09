import { Type, type Static } from "typebox";
import {
  InstallationAuditCapturePolicySchema,
  NamespaceAuditCapturePolicySchema,
} from "../audit-content.ts";
import { Meta, Timestamp } from "./common.ts";

const version = Type.String({ minLength: 1, maxLength: 100 });
const closed = { additionalProperties: false };
const stamp = {
  version,
  updatedBy: Type.Optional(Type.String({ maxLength: 100 })),
  updatedAt: Type.Optional(Timestamp),
};
export const InstallationAuditPolicyRecord = Type.Object(
  { ...stamp, policy: InstallationAuditCapturePolicySchema },
  closed,
);
export const NamespaceAuditPolicyRecord = Type.Object(
  { ...stamp, policy: NamespaceAuditCapturePolicySchema },
  closed,
);
const effective = Type.Union([
  Type.Object({ version, enabled: Type.Literal(false) }, closed),
  Type.Object(
    {
      version,
      enabled: Type.Literal(true),
      contentRetentionDays: Type.Integer({ minimum: 1 }),
      maxItemBytes: Type.Integer({ minimum: 1 }),
      capacityBytes: Type.Integer({ minimum: 1 }),
    },
    closed,
  ),
]);
export const NamespaceAuditPolicyView = Type.Object(
  {
    installationVersion: version,
    override: Type.Union([NamespaceAuditPolicyRecord, Type.Null()]),
    effective,
  },
  closed,
);
export const InstallationAuditPolicyResponse = Type.Object(
  { data: InstallationAuditPolicyRecord, meta: Meta },
  closed,
);
export const NamespaceAuditPolicyResponse = Type.Object(
  { data: NamespaceAuditPolicyView, meta: Meta },
  closed,
);

const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const nullableCount = Type.Union([count, Type.Null()]);
const nullableRate = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
const nullableTimestamp = Type.Union([Timestamp, Type.Null()]);
const cleanupBatchHealth = Type.Object(
  {
    lastSuccessAt: nullableTimestamp,
    lastFailureAt: nullableTimestamp,
    consecutiveFailures: count,
    removedRows: nullableCount,
    moreWork: Type.Union([Type.Boolean(), Type.Null()]),
  },
  closed,
);

export const InstallationAuditDeliveryHealthResponse = Type.Object(
  {
    data: Type.Object(
      {
        scope: Type.Literal("controller_process"),
        writer: Type.Object(
          {
            state: Type.Enum(["healthy", "delayed", "gap"]),
            queuedEvents: Type.Integer({ minimum: 0 }),
            queuedBytes: Type.Integer({ minimum: 0 }),
            oldestQueuedAgeMs: nullableCount,
            deliveredEvents: count,
            deliveryEventsPerSecond: nullableRate,
            failedDeliveries: Type.Integer({ minimum: 0 }),
            lostEvents: Type.Integer({ minimum: 0 }),
            unconfirmedEvents: Type.Integer({ minimum: 0 }),
            lostContentItems: Type.Integer({ minimum: 0 }),
            unconfirmedContentItems: Type.Integer({ minimum: 0 }),
            firstFailureAt: Type.Optional(Timestamp),
            lastFailureAt: Type.Optional(Timestamp),
            reasonCode: Type.Optional(Type.String({ maxLength: 64 })),
          },
          closed,
        ),
        cleanup: Type.Object({ expiry: cleanupBatchHealth, purge: cleanupBatchHealth }, closed),
      },
      closed,
    ),
    meta: Meta,
  },
  closed,
);

export const UpdateAuditMetadataRetentionSchema = Type.Object(
  {
    retentionDays: Type.Union([Type.Integer({ minimum: 1, maximum: 3652424 }), Type.Null()]),
    expectedVersion: Type.Union([version, Type.Null()]),
    confirmHistoryExpiry: Type.Optional(Type.Boolean()),
  },
  closed,
);
export type UpdateAuditMetadataRetention = Static<typeof UpdateAuditMetadataRetentionSchema>;

export const InstallationAuditRetentionPolicyResponse = Type.Object(
  {
    data: Type.Object(
      {
        metadata: Type.Object(
          {
            retentionDays: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
            version: Type.Union([version, Type.Null()]),
            updatedBy: Type.Optional(Type.String({ maxLength: 100 })),
            updatedAt: Type.Optional(Timestamp),
          },
          closed,
        ),
        protectedContent: Type.Object(
          {
            newContentRetentionDays: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
            capturePolicyVersion: version,
          },
          closed,
        ),
      },
      closed,
    ),
    meta: Meta,
  },
  closed,
);

const writerThreshold = Type.Object(
  {
    state: Type.Enum(["available", "approaching", "reached", "unknown"]),
    remainingBytes: nullableCount,
    estimatedSecondsToThreshold: nullableCount,
  },
  closed,
);

export const InstallationAuditStorageStatusResponse = Type.Object(
  {
    data: Type.Object(
      {
        scope: Type.Literal("installation_database"),
        measuredAt: Timestamp,
        metadata: Type.Object(
          {
            auditEventsRelationBytes: nullableCount,
            descriptorsRelationBytes: nullableCount,
            totalRelationBytes: nullableCount,
            maxBytes: nullableCount,
            maxBytesSource: Type.Enum(["default", "configured", "unknown"]),
            estimatedLiveEvents: nullableCount,
            estimatedDeadEvents: nullableCount,
            estimatedGrowthBytesPerSecond: nullableRate,
            writerThresholdPercent: Type.Object(
              {
                openShell: Type.Literal(75),
                gatewayRuntime: Type.Literal(90),
                descriptors: Type.Literal(90),
                allEvents: Type.Literal(100),
              },
              closed,
            ),
            writerThresholdStatus: Type.Object(
              {
                openShell: writerThreshold,
                gatewayRuntime: writerThreshold,
                descriptors: writerThreshold,
                allEvents: writerThreshold,
              },
              closed,
            ),
          },
          closed,
        ),
        protectedContent: Type.Object(
          {
            usedBytes: nullableCount,
            policyCapacityBytes: nullableCount,
            remainingBytes: nullableCount,
            capacityState: Type.Enum(["configured", "disabled"]),
            capturePolicyVersion: version,
          },
          closed,
        ),
      },
      closed,
    ),
    meta: Meta,
  },
  closed,
);
