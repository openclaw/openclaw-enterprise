import type {
  CreateAgentAutomationBody,
  OccApiRoute,
  UpdateAgentAutomationBody,
} from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { FastifyReply, FastifyRequest } from "fastify";
import { match } from "ts-pattern";
import type { Static } from "typebox";

import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import { requestAgentAutomation } from "../gateway/automations-client.ts";
import { type AutomationCommand, isAutomationMutation } from "../gateway/contracts.ts";
import { dependencyUnavailable, failure } from "./errors.ts";

function page(request: FastifyRequest) {
  const query = request.query as Record<string, string | undefined>;
  return { offset: Number(query.offset ?? 0), limit: Number(query.limit ?? 100) };
}

function automationId(request: FastifyRequest) {
  return (request.params as { automationId: string }).automationId;
}

const commands = {
  createAgentAutomation: (request) => ({
    kind: "create",
    body: request.body as Static<typeof CreateAgentAutomationBody>,
  }),
  listAgentAutomations: (request) => ({ kind: "list", page: page(request) }),
  getAgentAutomation: (request) => ({ kind: "get", id: automationId(request) }),
  updateAgentAutomation: (request) => ({
    kind: "update",
    id: automationId(request),
    body: request.body as Static<typeof UpdateAgentAutomationBody>,
  }),
  deleteAgentAutomation: (request) => ({
    kind: "delete",
    id: automationId(request),
    expectedConfigRevision: (request.query as { expectedConfigRevision: string })
      .expectedConfigRevision,
  }),
  listAgentAutomationRuns: (request) => ({
    kind: "runs",
    id: automationId(request),
    page: page(request),
  }),
} satisfies Record<string, (request: FastifyRequest) => AutomationCommand>;

export function isAgentAutomationOperation(id: string): id is keyof typeof commands {
  return Object.hasOwn(commands, id);
}

type AuditMutation = (reason?: string) => Promise<void>;

async function reportUnknownOutcome(auditMutation: AuditMutation): Promise<never> {
  await auditMutation("UNKNOWN_OUTCOME").catch(() => undefined);
  throw failure(
    503,
    "UNKNOWN_OUTCOME",
    "The native cron mutation may have completed. Read its current state before retrying.",
  );
}

export async function relayAgentAutomation(input: {
  controller: OpenClawController;
  admitted: AdmittedCaller | undefined;
  actorId: string;
  operation: OccApiRoute;
  request: FastifyRequest;
  reply: FastifyReply;
  gatewayApiKey: (() => Promise<string>) | undefined;
  auditMutation: AuditMutation;
}): Promise<void> {
  const { controller, request, reply, operation, admitted } = input;
  const p = request.params as Record<string, string>;
  if (admitted?.method === "api_key" && isNonEmptyString(admitted.serviceKeyId)) {
    // Native jobs run with the Gateway's authority, independent of the calling service.
    await controller.getAdministerableAgent(input.actorId, p.namespaceId!, p.agentId!);
  } else if (admitted?.method !== "session") {
    throw dependencyUnavailable();
  }
  const selection = await controller.getOperableActiveAgentRevision(
    input.actorId,
    p.namespaceId!,
    p.agentId!,
  );
  if (selection.agent.desiredRuntimeState !== "running" || input.gatewayApiKey === undefined) {
    throw dependencyUnavailable();
  }
  const compute = controller.selectedDriver("compute");
  if (
    compute.id !== selection.revision.compute.id ||
    compute.implementation !== selection.revision.compute.implementation
  ) {
    throw dependencyUnavailable();
  }
  const endpoint = compute.getGatewayEndpoint?.(selection.revision);
  if (endpoint === undefined) {
    throw dependencyUnavailable();
  }
  const key = await input.gatewayApiKey();
  if (!key) {
    throw dependencyUnavailable();
  }
  const id = operation.operationId;
  if (!isAgentAutomationOperation(id)) {
    throw dependencyUnavailable();
  }
  const command = commands[id](request);
  const result = await requestAgentAutomation(endpoint, key, command);
  if ("failure" in result) {
    if (result.failure === "unknownOutcome") {
      return reportUnknownOutcome(input.auditMutation);
    }
    throw match(result.failure)
      .with("changed", () => failure(409, "RESOURCE_CONFLICT", "The native cron job changed."))
      .with("missing", () => failure(404, "NOT_FOUND", "The native cron job was not found."))
      .with("invalid", () => failure(400, "INVALID_REQUEST", "OpenClaw rejected the cron request."))
      .with("unavailable", () => dependencyUnavailable())
      .exhaustive();
  }
  if (isAutomationMutation(command)) {
    try {
      await input.auditMutation();
    } catch {
      return reportUnknownOutcome(input.auditMutation);
    }
  }
  if (command.kind === "delete") {
    reply.status(204).send();
    return;
  }
  reply
    .status(command.kind === "create" ? 201 : 200)
    .send({ data: result.data, meta: { requestId: request.id } });
}
