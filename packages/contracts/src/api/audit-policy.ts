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
