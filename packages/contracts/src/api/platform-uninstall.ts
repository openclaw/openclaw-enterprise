import { Type } from "typebox";
import { Meta, NamespaceId, AgentId, RevisionId } from "./common.ts";

export const PlatformDriverParams = Type.Object(
  { driverId: Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" }) },
  { additionalProperties: false },
);
const Identity = { driverId: Type.String(), implementation: Type.String() };
export const PlatformDriverResponse = Type.Object(
  {
    data: Type.Union([
      Type.Object(
        { ...Identity, state: Type.Literal("installed") },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          ...Identity,
          state: Type.Union([
            Type.Literal("uninstalling"),
            Type.Literal("failed"),
            Type.Literal("uninstalled"),
          ]),
          requestedBy: Type.String(),
          requestedAt: Type.String(),
          updatedAt: Type.String(),
          attempt: Type.Integer({ minimum: 1 }),
          dependentAgents: Type.Array(
            Type.Object(
              { namespaceId: NamespaceId, agentId: AgentId },
              { additionalProperties: false },
            ),
          ),
          remainingRevisions: Type.Array(
            Type.Object(
              { namespaceId: NamespaceId, agentId: AgentId, revisionId: RevisionId },
              { additionalProperties: false },
            ),
          ),
          remainingNamespaces: Type.Array(NamespaceId),
          failure: Type.Optional(Type.String({ maxLength: 256 })),
        },
        { additionalProperties: false },
      ),
    ]),
    meta: Meta,
  },
  { additionalProperties: false },
);
