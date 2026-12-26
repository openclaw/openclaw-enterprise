import {
  type GatewayClient,
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "@openclaw/gateway-client";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import { match } from "ts-pattern";

import { type AutomationCommand, isAutomationMutation } from "./contracts.ts";
import { privateGatewayUrl, withPrivateGatewayClient } from "./private-client.ts";

type AutomationFailure = "changed" | "missing" | "invalid" | "unknownOutcome" | "unavailable";
type AutomationResult = { data: Record<string, unknown> } | { failure: AutomationFailure };

const REQUEST_TIMEOUT_MS = 15_000;

function cronRequest(command: AutomationCommand, agentId: string) {
  return match(command)
    .with({ kind: "create" }, ({ body }) => ({
      method: "cron.add",
      params: {
        agentId,
        name: body.name,
        enabled: body.enabled,
        schedule: body.schedule,
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: body.prompt },
        delivery: { mode: "none" },
      },
    }))
    .with({ kind: "list" }, ({ page }) => ({
      method: "cron.list",
      params: { includeDisabled: true, includeDeliveryPreviews: false, ...page },
    }))
    .with({ kind: "get" }, ({ id }) => ({
      method: "cron.get",
      params: { id },
    }))
    .with({ kind: "update" }, ({ id, body }) => ({
      method: "cron.update",
      params: {
        id,
        patch: {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.schedule === undefined ? {} : { schedule: body.schedule }),
          ...(body.prompt === undefined
            ? {}
            : { payload: { kind: "agentTurn", message: body.prompt } }),
        },
        expectedConfigRevision: body.expectedConfigRevision,
      },
    }))
    .with({ kind: "delete" }, ({ id, expectedConfigRevision }) => ({
      method: "cron.remove",
      params: { id, expectedConfigRevision },
    }))
    .with({ kind: "runs" }, ({ id, page }) => ({
      method: "cron.runs",
      params: { id, ...page },
    }))
    .exhaustive();
}

async function sendCronRequest(
  client: GatewayClient,
  command: AutomationCommand,
  { method, params }: ReturnType<typeof cronRequest>,
  signal: AbortSignal,
): Promise<AutomationResult> {
  const mutation = isAutomationMutation(command);
  let sent = false;
  try {
    const data = asRecord(
      await client.request(method, params, {
        signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
        onSent: () => {
          sent = true;
        },
      }),
    );
    if (!data) {
      return { failure: mutation ? "unknownOutcome" : "unavailable" };
    }
    if (
      command.kind === "create" &&
      (typeof data.id !== "string" ||
        !data.id ||
        typeof data.configRevision !== "string" ||
        !data.configRevision)
    ) {
      return { failure: "unknownOutcome" };
    }
    if (
      command.kind === "update" &&
      (data.id !== command.id || !isNonEmptyString(data.configRevision))
    ) {
      return { failure: "unknownOutcome" };
    }
    if (command.kind === "delete" && data.removed !== true) {
      return { failure: "unknownOutcome" };
    }
    return { data };
  } catch (error) {
    if (error instanceof GatewayClientRequestError) {
      const code = asRecord(error.details)?.code;
      if (code === "CRON_JOB_CHANGED") {
        return { failure: "changed" };
      }
      if (code === "CRON_JOB_NOT_FOUND") {
        return { failure: "missing" };
      }
      if ((error.gatewayCode || error.code) === "INVALID_REQUEST") {
        return { failure: "invalid" };
      }
    }
    // A sent mutation may have committed even if its reply never arrived.
    if (
      mutation &&
      (sent || (error instanceof GatewayClientRequestTimeoutError && error.requestSent))
    ) {
      return { failure: "unknownOutcome" };
    }
    return { failure: "unavailable" };
  }
}

export async function requestAgentAutomation(
  endpoint: string,
  apiKey: string,
  command: AutomationCommand,
): Promise<AutomationResult> {
  try {
    const url = privateGatewayUrl(endpoint);
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return await withPrivateGatewayClient<AutomationResult>(
      url.href,
      apiKey,
      signal,
      async (client, hello) => {
        const defaults = hello.snapshot.sessionDefaults;
        if (
          hello.auth?.role !== "operator" ||
          !hello.auth.scopes.includes("operator.admin") ||
          defaults?.ownership !== "sole" ||
          defaults.selectionRequired !== false ||
          typeof defaults.defaultAgentId !== "string" ||
          !defaults.defaultAgentId
        ) {
          return { failure: "unavailable" };
        }
        const request = cronRequest(command, defaults.defaultAgentId);
        if (!hello.features.methods.includes(request.method)) {
          return { failure: "unavailable" };
        }
        return sendCronRequest(client, command, request, signal);
      },
    );
  } catch {
    return { failure: "unavailable" };
  }
}
