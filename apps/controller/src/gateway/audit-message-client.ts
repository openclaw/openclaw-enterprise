import { GatewayClientRequestError } from "@openclaw/gateway-client";
import {
  normalizeRuntimeToolName,
  permittedRuntimeToolText,
  runtimeToolArgumentSummary,
  runtimeAuditReference,
} from "@openclaw-enterprise/audit";
import {
  AGENT_AUDIT_MESSAGE_BYTES,
  type AgentRevision,
  type AgentAuditMessageLink,
  type ComputeDriver,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import { auditMessageRoute, AUDIT_MESSAGE_SCOPE } from "./audit-message-route.ts";
import { privateGatewayUrl, withPrivateGatewayClient } from "./private-client.ts";

type ToolLink = Extract<
  AgentAuditMessageLink,
  { action: "openclaw.runtime.tool_content.linked" }
>["details"];

interface MessageIdentity {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly toolLink?: ToolLink | undefined;
}

interface AuditMessageRead extends MessageIdentity {
  readonly computeDriver: ComputeDriver | undefined;
  readonly revision: AgentRevision;
  readonly gatewayApiKey: (() => Promise<string>) | undefined;
  readonly signal?: AbortSignal;
}

const MAX_ACTIVE_READS = 4;
const MESSAGE_READ_TIMEOUT_MS = 5_000;
let activeReads = 0;

function unavailable(): Error {
  return new DependencyUnavailableError("The Agent chat message lookup is unavailable.");
}

function readText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of content) {
    const block = asRecord(part);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function projectToolContent(message: Record<string, unknown>, link: ToolLink) {
  const matchesName = (name: unknown) =>
    normalizeRuntimeToolName(link.runtimeSource, name) === link.toolName;
  if (link.contentKind === "arguments") {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      return undefined;
    }
    const matches = message.content
      .map(asRecord)
      .filter((block) => block?.type === "toolCall" && block.id === link.toolCallId);
    const block = matches[0];
    if (matches.length !== 1 || !block || !matchesName(block.name)) {
      return undefined;
    }
    const args = asRecord(block.arguments);
    const projected = args && runtimeToolArgumentSummary(link.toolName, args);
    return projected ? { role: "assistant" as const, arguments: projected } : undefined;
  }
  const reviews = asRecord(message.details)?.approvalReviews;
  if (
    message.role !== "toolResult" ||
    message.toolCallId !== link.toolCallId ||
    !matchesName(message.toolName) ||
    !Array.isArray(reviews)
  ) {
    return undefined;
  }
  const matches = reviews.map(asRecord).filter((review) => review?.id === link.approvalId);
  const match = matches.length === 1 ? matches[0] : undefined;
  if (!match || match.status !== link.reviewStatus) {
    return undefined;
  }
  const reason = permittedRuntimeToolText(match.rationale);
  return reason ? { role: "toolResult" as const, classifierReason: reason } : undefined;
}

function projectMessage(result: unknown, { turnId, messageId, toolLink }: MessageIdentity) {
  const response = asRecord(result);
  if (response?.ok === false) {
    return undefined;
  }
  const message = asRecord(response?.message);
  const metadata = asRecord(message?.__openclaw);
  if (response?.ok !== true || !message || metadata?.id !== messageId) {
    throw unavailable();
  }
  if (toolLink) {
    // A tool link must match the original, committed run. User idempotency
    // keys and a different occurrence of the same tool cannot supply this link.
    // chat.message.get sets __openclaw.truncated when maxChars caps sibling text,
    // thinking, tool output, or diff fields; toolCall.arguments and
    // details.approvalReviews are never truncated by maxChars.
    if (metadata.runId !== turnId) {
      return undefined;
    }
    return projectToolContent(message, toolLink);
  }
  let runId = metadata.runId;
  const key = message.idempotencyKey;
  if (runId === undefined && typeof key === "string" && key.endsWith(":user")) {
    runId = key.slice(0, -":user".length);
  }
  const belongsToTurn = typeof runId === "string" && runtimeAuditReference(runId) === turnId;
  if (message.role !== "user" || !belongsToTurn || metadata.truncated === true) {
    return undefined;
  }
  const text = readText(message.content);
  if (text === undefined || Buffer.byteLength(text) > AGENT_AUDIT_MESSAGE_BYTES) {
    return undefined;
  }
  return { role: "user" as const, text };
}

/** Resolve IDs from an authorized audit row against the serving revision's chat history. */
export async function readAgentAuditMessage(input: AuditMessageRead) {
  const { computeDriver, revision, gatewayApiKey, sessionId, turnId, messageId, toolLink } = input;
  if (
    (toolLink !== undefined &&
      (toolLink.sessionId !== sessionId ||
        toolLink.turnId !== turnId ||
        toolLink.transcriptMessageId !== messageId)) ||
    runtimeAuditReference(sessionId) !== sessionId ||
    runtimeAuditReference(messageId) !== messageId
  ) {
    return undefined;
  }
  if (
    activeReads >= MAX_ACTIVE_READS ||
    !gatewayApiKey ||
    !computeDriver?.getGatewayEndpoint ||
    computeDriver.id !== revision.compute.id ||
    computeDriver.implementation !== revision.compute.implementation
  ) {
    throw unavailable();
  }
  activeReads++;
  try {
    const url = privateGatewayUrl(computeDriver.getGatewayEndpoint(revision) ?? "");
    url.pathname = auditMessageRoute(revision);
    const deadline = AbortSignal.timeout(MESSAGE_READ_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const apiKey = await gatewayApiKey();
    if (!isNonEmptyString(apiKey)) {
      throw unavailable();
    }
    return await withPrivateGatewayClient(url.href, apiKey, signal, async (client, { auth }) => {
      if (
        auth?.role !== "operator" ||
        !Array.isArray(auth.scopes) ||
        auth.scopes.length !== 1 ||
        auth.scopes[0] !== AUDIT_MESSAGE_SCOPE
      ) {
        throw unavailable();
      }
      const session = asRecord(await client.request("sessions.resolve", { sessionId }, { signal }));
      if (session?.ok === false) {
        return undefined;
      }
      if (session?.ok !== true || !isNonEmptyString(session.key)) {
        throw unavailable();
      }
      const message = await client.request(
        "chat.message.get",
        // Passing the physical session ID guards against a later reset of the same session key.
        { sessionKey: session.key, sessionId, messageId, maxChars: AGENT_AUDIT_MESSAGE_BYTES + 1 },
        { signal },
      );
      return projectMessage(message, input);
    });
  } catch (error) {
    // sessions.resolve uses INVALID_REQUEST for a deleted or inaccessible session.
    if (
      error instanceof GatewayClientRequestError &&
      ["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND"].includes(error.gatewayCode || error.code)
    ) {
      return undefined;
    }
    // Never include Gateway errors, session keys or message text in controller diagnostics.
    throw unavailable();
  } finally {
    activeReads--;
  }
}
