import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticatedSession, ControllerAuth } from "../auth/index.ts";
import { failure } from "./errors.ts";

interface Position {
  deletedAt: string;
  agentId: string;
}
interface Cursor {
  position: Position;
  limit: number;
  expiresAt: number;
}
const nonceBytes = 12;
const tagBytes = 16;
const lifetimeMs = 15 * 60 * 1000;

export function createDeletedAgentReader(secret: string) {
  const key = createHmac("sha256", secret).update("occ-deleted-agent-cursor-v1").digest();
  function seal(value: Cursor, scope: Buffer) {
    const nonce = randomBytes(nonceBytes);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(scope);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }
  function open(token: string, scope: Buffer, limit: number | undefined): Cursor {
    try {
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token || bytes.length <= nonceBytes + tagBytes) {
        throw new Error();
      }
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, nonceBytes));
      decipher.setAAD(scope);
      decipher.setAuthTag(bytes.subarray(nonceBytes, nonceBytes + tagBytes));
      const value = JSON.parse(
        Buffer.concat([
          decipher.update(bytes.subarray(nonceBytes + tagBytes)),
          decipher.final(),
        ]).toString("utf8"),
      ) as Cursor;
      if (
        !Number.isSafeInteger(value.expiresAt) ||
        Date.now() >= value.expiresAt ||
        !Number.isInteger(value.limit) ||
        value.limit < 1 ||
        value.limit > 100 ||
        (limit !== undefined && limit !== value.limit) ||
        typeof value.position?.agentId !== "string" ||
        typeof value.position?.deletedAt !== "string" ||
        !/^agt_[0-9a-f-]{36}$/.test(value.position.agentId) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.position.deletedAt)
      ) {
        throw new Error();
      }
      return value;
    } catch {
      throw failure(400, "INVALID_REQUEST", "The deleted Agent cursor is invalid or expired.");
    }
  }
  return async (input: {
    controller: OpenClawController;
    auth: ControllerAuth;
    session: AuthenticatedSession;
    actorId: string;
    namespaceId: string;
    request: FastifyRequest;
    reply: FastifyReply;
  }) => {
    const { controller, auth, session, actorId, namespaceId, request, reply } = input;
    const query = request.query as { limit?: string; cursor?: string };
    const requestedLimit = query.limit === undefined ? undefined : Number(query.limit);
    const scope = Buffer.from(
      JSON.stringify([controller.installation.id, namespaceId, actorId, session.id]),
    );
    const cursor =
      query.cursor === undefined ? undefined : open(query.cursor, scope, requestedLimit);
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    const page = await auth.withSessionAuthority(session, () =>
      controller.listDeletedAgents(actorId, namespaceId, limit, cursor?.position, (unit) =>
        auth.holdSession(unit, session, request),
      ),
    );
    reply.header("cache-control", "no-store");
    return reply.send({
      data: {
        agents: page.agents,
        nextCursor: page.next
          ? seal(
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
