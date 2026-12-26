import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AuthenticatedSession, ControllerAuth } from "../auth/index.ts";
import { createSealedCursorCodec, sealedCursorScope } from "./sealed-cursor.ts";

interface Position {
  deletedAt: string;
  agentId: string;
}

interface Cursor {
  position: Position;
  limit: number;
  expiresAt: number;
}

const lifetimeMs = 15 * 60 * 1000;

export function createDeletedAgentReader(secret: string) {
  const cursorCodec = createSealedCursorCodec<Cursor>({
    secret,
    purpose: "occ-deleted-agent-cursor-v1",
    invalidMessage: "The deleted Agent cursor is invalid or expired.",
    validate: (value) =>
      Number.isInteger(value.limit) &&
      value.limit >= 1 &&
      value.limit <= 100 &&
      typeof value.position?.agentId === "string" &&
      typeof value.position?.deletedAt === "string" &&
      /^agt_[0-9a-f-]{36}$/.test(value.position.agentId) &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.position.deletedAt),
  });

  return async (input: {
    controller: OpenClawController;
    auth: ControllerAuth;
    session: AuthenticatedSession;
    actorId: string;
    namespaceId: string;
    request: FastifyRequest;
    reply: FastifyReply;
  }): Promise<void> => {
    const { controller, auth, session, actorId, namespaceId, request, reply } = input;
    const query = request.query as { limit?: string; cursor?: string };
    const requestedLimit = query.limit === undefined ? undefined : Number(query.limit);
    const scope = sealedCursorScope(controller.installation.id, namespaceId, actorId, session.id);
    const cursor =
      query.cursor === undefined
        ? undefined
        : cursorCodec.open(
            query.cursor,
            scope,
            (value) => requestedLimit === undefined || requestedLimit === value.limit,
          );
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    const page = await auth.withSessionAuthority(session, () =>
      controller.listDeletedAgents(actorId, namespaceId, limit, cursor?.position, (unit) =>
        auth.holdSession(unit, session, request),
      ),
    );
    reply.header("cache-control", "no-store");
    reply.send({
      data: {
        agents: page.agents,
        nextCursor: page.next
          ? cursorCodec.seal(
              {
                position: page.next,
                limit,
                expiresAt: cursor?.expiresAt ?? Date.now() + lifetimeMs,
              },
              scope,
            )
          : null,
      },
      meta: { requestId: request.id },
    });
  };
}
