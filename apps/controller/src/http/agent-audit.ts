import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  auditContentCipher,
  type AuditContentSecret,
  type AuditEventFactory,
} from "@openclaw-enterprise/audit";
import {
  AGENT_AUDIT_PROJECTION_VERSION,
  type AgentAuditMessageLink,
  type AgentAuditPage,
  type AgentAuditQuery,
  type AgentRevision,
  type ResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  AgentAuditDisclosureUnavailableError,
  type DeployAgentAuthorization,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AuthenticatedSession, ControllerAuth } from "../auth/index.ts";
import { readAgentAuditMessage } from "../gateway/audit-message-client.ts";
import { failure } from "./errors.ts";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const CURSOR_LIFETIME_MS = 15 * 60 * 1000;
const DEFAULT_PAGE_LIMIT = 50;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

interface AgentAuditRead {
  readonly controller: OpenClawController;
  readonly auth: ControllerAuth;
  readonly session: AuthenticatedSession;
  readonly factory: AuditEventFactory;
  readonly actorId: string;
  readonly admissionDecisionId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

function disclosure(
  input: AgentAuditRead,
  { request: authorization, decision }: DeployAgentAuthorization,
  action: string,
  details: Record<string, string | number>,
) {
  const { factory, controller, namespaceId, agentId, actorId, request, admissionDecisionId } =
    input;
  const resource: ResourceRef = { kind: "agent", id: agentId, namespaceId };
  return factory.create({
    kind: "access",
    installationId: controller.installation.id,
    namespaceId,
    resource,
    actor: { principalId: actorId, kind: "principal" },
    action,
    requestId: request.id,
    admissionDecisionId,
    iamDriverId: decision.driverId,
    authorization,
    details,
  });
}

function reportFailure(input: AgentAuditRead, error: unknown): never {
  if (error instanceof AgentAuditDisclosureUnavailableError) {
    input.request.log.warn({
      event: "agent_audit.disclosure_unavailable",
      requestId: input.request.id,
    });
  }
  throw error;
}

export async function getAgentAuditEventContent(
  input: AgentAuditRead,
  auditEventId: string,
  ref: string,
  secret: AuditContentSecret,
) {
  const { controller, auth, session, actorId, namespaceId, agentId, request, reply } = input;
  reply.header("cache-control", "no-store");
  const read = auth.withSessionAuthority(session, () =>
    controller.readAgentAuditContent(
      actorId,
      namespaceId,
      agentId,
      auditEventId,
      ref,
      (unit) => auth.holdSession(unit, session, request),
      (payload) => {
        try {
          return {
            descriptor: payload.descriptor,
            mediaType: payload.mediaType,
            content: auditContentCipher(secret).open(
              {
                installationId: controller.installation.id,
                namespaceId,
                agentId,
                eventId: auditEventId,
              },
              payload,
            ),
          };
        } catch {
          throw failure(
            503,
            "DEPENDENCY_UNAVAILABLE",
            "The protected audit content key is unavailable.",
          );
        }
      },
      (decision) => disclosure(input, decision, "audit.content.read", { auditEventId, ref }),
    ),
  );
  const data = await read.catch((error: unknown) => reportFailure(input, error));
  reply.send({ data, meta: { requestId: request.id } });
}

export async function getAgentAuditEventMessage(
  input: AgentAuditRead,
  auditEventId: string,
  gatewayApiKey: (() => Promise<string>) | undefined,
) {
  const { controller, auth, session, actorId, namespaceId, agentId, request, reply } = input;
  reply.header("cache-control", "no-store");
  const record = (decision: DeployAgentAuthorization) =>
    disclosure(input, decision, "openclaw.audit.agent.message.read", { auditEventId });
  const select = (expected?: { event: AgentAuditMessageLink; revision: AgentRevision }) =>
    auth.withSessionAuthority(session, () =>
      controller.selectAgentAuditMessage(
        actorId,
        namespaceId,
        agentId,
        auditEventId,
        (unit) => auth.holdSession(unit, session, request),
        expected && { expected, record },
      ),
    );

  // Only the selected event can identify the session and message.
  const { revision, event } = await select();
  const { sessionId, turnId } = event.details;
  const toolLink =
    event.action === "openclaw.runtime.tool_content.linked" ? event.details : undefined;
  const messageId =
    "transcriptMessageId" in event.details
      ? event.details.transcriptMessageId
      : event.details.messageId;
  const message = await readAgentAuditMessage({
    computeDriver: controller.selectedDriver("compute"),
    revision,
    gatewayApiKey,
    sessionId,
    turnId,
    messageId,
    toolLink,
    signal: request.signal,
  });
  if (message === undefined) {
    const error = failure(404, "NOT_FOUND", "The linked message is unavailable.");
    error.reason = "message_unavailable";
    throw error;
  }

  // Reauthorize the exact selection after Gateway I/O, before recording disclosure.
  await select({ event, revision }).catch((error: unknown) => reportFailure(input, error));
  reply.send({ data: { event, message }, meta: { requestId: request.id } });
}

interface AuditCursor {
  readonly start: string;
  readonly end: string;
  readonly limit: number;
  readonly expiresAt: number;
  readonly after: { readonly occurredAt: string; readonly id: string };
}

export function createAgentAuditReader(secret: string) {
  const key = createHmac("sha256", secret).update("occ-agent-audit-cursor-v1").digest();

  function readCursor(token: string, scope: Buffer, limit?: number): AuditCursor {
    try {
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token || bytes.length <= NONCE_LENGTH + TAG_LENGTH) {
        throw new Error();
      }
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, NONCE_LENGTH));
      decipher.setAAD(scope);
      decipher.setAuthTag(bytes.subarray(NONCE_LENGTH, NONCE_LENGTH + TAG_LENGTH));
      const value = JSON.parse(
        Buffer.concat([
          decipher.update(bytes.subarray(NONCE_LENGTH + TAG_LENGTH)),
          decipher.final(),
        ]).toString("utf8"),
      ) as AuditCursor;
      if (
        !Number.isSafeInteger(value.expiresAt) ||
        Date.now() >= value.expiresAt ||
        (limit !== undefined && limit !== value.limit)
      ) {
        throw new Error();
      }
      return value;
    } catch {
      throw failure(400, "INVALID_REQUEST", "The Agent audit cursor is invalid or expired.");
    }
  }

  function writeCursor(value: AuditCursor, scope: Buffer): string {
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(scope);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
  }

  return async (input: AgentAuditRead): Promise<void> => {
    const { controller, auth, session, actorId, namespaceId, agentId, request, reply } = input;
    const query = request.query as AgentAuditQuery;
    const projectionVersion: 5 | 6 =
      query.projectionVersion === "6" ? 6 : AGENT_AUDIT_PROJECTION_VERSION;
    const scope = Buffer.from(
      JSON.stringify([
        projectionVersion,
        controller.installation.id,
        namespaceId,
        agentId,
        actorId,
        session.id,
      ]),
    );
    const pageLimit = query.limit === undefined ? undefined : Number(query.limit);
    const selectWindow = () => {
      if (query.cursor !== undefined) {
        if (query.end !== undefined) {
          throw failure(400, "INVALID_REQUEST", "Do not use end with an Agent audit cursor.");
        }
        return readCursor(query.cursor, scope, pageLimit);
      }
      const now = Date.now();
      const selectedEnd = query.end === undefined ? now : Date.parse(query.end);
      if (
        !Number.isFinite(selectedEnd) ||
        selectedEnd > now ||
        (query.end !== undefined && new Date(selectedEnd).toISOString() !== query.end)
      ) {
        throw failure(
          400,
          "INVALID_REQUEST",
          "The Agent audit end must be a valid UTC time at or before the current time.",
        );
      }
      if (selectedEnd - WINDOW_MS < Date.UTC(1970, 0, 1)) {
        throw failure(
          400,
          "INVALID_REQUEST",
          "The Agent audit period is outside the supported UTC range.",
        );
      }
      return {
        start: new Date(selectedEnd - WINDOW_MS).toISOString(),
        end: new Date(selectedEnd).toISOString(),
        limit: pageLimit ?? DEFAULT_PAGE_LIMIT,
        expiresAt: now + CURSOR_LIFETIME_MS,
      };
    };
    const selection = { ...selectWindow(), projectionVersion };
    const { start, end, limit } = selection;
    const page = await auth
      .withSessionAuthority(session, () =>
        controller.listAgentAuditEvents(
          actorId,
          namespaceId,
          agentId,
          selection,
          (unit) => auth.holdSession(unit, session, request),
          (count, decision) =>
            disclosure(input, decision, "openclaw.audit.agent.read", {
              windowStart: start,
              windowEnd: end,
              returnedCount: count,
              projectionVersion,
            }),
        ),
      )
      .catch((error: unknown) => reportFailure(input, error));
    const last = page.events.at(-1);
    const data: AgentAuditPage = {
      projectionVersion,
      ...(projectionVersion === 6 && page.historyCoverage
        ? { historyCoverage: page.historyCoverage }
        : {}),
      window: { start, end },
      events: page.events,
      nextCursor:
        page.hasNextPage && last !== undefined
          ? writeCursor(
              {
                start,
                end,
                limit,
                expiresAt: selection.expiresAt,
                after: { occurredAt: last.occurredAt, id: last.id },
              },
              scope,
            )
          : null,
    };
    reply.header("cache-control", "no-store");
    reply.send({ data, meta: { requestId: request.id } });
  };
}
