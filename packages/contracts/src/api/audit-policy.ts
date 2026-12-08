import { Type } from "typebox";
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

const deliveryMonitoringResponse = Type.Object(
  {
    data: Type.Object(
      {
        scope: Type.Literal("controller_process"),
        writer: Type.Object(
          {
            state: Type.Enum(["healthy", "delayed", "gap"]),
            queuedEvents: Type.Integer({ minimum: 0 }),
            queuedBytes: Type.Integer({ minimum: 0 }),
            oldestQueuedAt: Type.Union([Timestamp, Type.Null()]),
            oldestQueuedAgeSeconds: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
            deliveredEvents: Type.Integer({ minimum: 0 }),
            observedSince: Timestamp,
            eventsPerSecond: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
            failedDeliveries: Type.Integer({ minimum: 0 }),
            lostEvents: Type.Integer({ minimum: 0 }),
            unconfirmedEvents: Type.Integer({ minimum: 0 }),
            lostContentItems: Type.Integer({ minimum: 0 }),
            unconfirmedContentItems: Type.Integer({ minimum: 0 }),
            firstFailureAt: Type.Optional(Timestamp),
            lastFailureAt: Type.Optional(Timestamp),
            reasonCode: Type.Optional(Type.String({ maxLength: 64 })),
            lastFailureReasonCode: Type.Optional(Type.String({ maxLength: 64 })),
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

const deliveryData = deliveryMonitoringResponse.properties.data;
const legacyDeliveryResponse = Type.Object(
  {
    data: Type.Object(
      {
        scope: deliveryData.properties.scope,
        writer: Type.Omit(
          deliveryData.properties.writer,
          [
            "oldestQueuedAt",
            "oldestQueuedAgeSeconds",
            "deliveredEvents",
            "observedSince",
            "eventsPerSecond",
            "lastFailureReasonCode",
          ],
          closed,
        ),
      },
      closed,
    ),
    meta: Meta,
  },
  closed,
);
export const InstallationAuditDeliveryHealthResponse = Type.Union([
  legacyDeliveryResponse,
  deliveryMonitoringResponse,
]);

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

const byteCount = Type.Union([
  Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  Type.Null(),
]);
const storageMonitoringResponse = Type.Object(
  {
    data: Type.Object(
      {
        scope: Type.Literal("installation_database"),
        databaseBytes: byteCount,
        installationEventsPerSecond: Type.Null(),
        archive: Type.Object(
          {
            state: Type.Enum([
              "disabled",
              "available",
              "missing",
              "read_only",
              "full",
              "unavailable",
            ]),
            locationId: Type.Union([Type.String(), Type.Null()]),
            availableBytes: byteCount,
            totalBytes: byteCount,
            usedBytes: byteCount,
            capacityScope: Type.Literal("filesystem"),
            estimatedDaysLeft: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
            sampleWindowSeconds: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
            estimateScope: Type.Literal("controller_process"),
            progress: Type.Union([
              Type.Object(
                {
                  scope: Type.Enum(["installation", "archive_worker_process"]),
                  pendingEvents: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
                  oldestPendingAt: Type.Union([Timestamp, Type.Null()]),
                  completedEvents: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
                  lastFailureAt: Type.Union([Timestamp, Type.Null()]),
                  reasonCode: Type.Union([
                    Type.String({ pattern: "^AUDIT_[A-Z0-9_]{1,58}$" }),
                    Type.Null(),
                  ]),
                },
                closed,
              ),
              Type.Null(),
            ]),
          },
          closed,
        ),
        metadata: Type.Object(
          {
            auditEventsRelationBytes: byteCount,
            descriptorsRelationBytes: byteCount,
            totalRelationBytes: byteCount,
            maxBytes: byteCount,
            maxBytesSource: Type.Enum(["default", "configured", "unknown"]),
            writerThresholdPercent: Type.Object(
              {
                openShell: Type.Literal(75),
                gatewayRuntime: Type.Literal(90),
                descriptors: Type.Literal(90),
                allEvents: Type.Literal(100),
              },
              closed,
            ),
          },
          closed,
        ),
        protectedContent: Type.Object(
          {
            usedBytes: byteCount,
            policyCapacityBytes: byteCount,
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

const storageData = storageMonitoringResponse.properties.data;
const legacyStorageData = Type.Omit(
  storageData,
  ["databaseBytes", "installationEventsPerSecond", "archive"],
  closed,
);
const legacyStorageResponse = Type.Object(
  {
    data: Type.Object(
      {
        ...legacyStorageData.properties,
        archive: Type.Omit(
          storageData.properties.archive,
          [
            "usedBytes",
            "capacityScope",
            "estimatedDaysLeft",
            "sampleWindowSeconds",
            "estimateScope",
            "progress",
          ],
          closed,
        ),
      },
      closed,
    ),
    meta: Meta,
  },
  closed,
);
export const InstallationAuditStorageStatusResponse = Type.Union([
  legacyStorageResponse,
  storageMonitoringResponse,
]);
