import {
  type GatewayClient,
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "@openclaw/gateway-client";
import type {
  CreateAgentAutomationBody,
  UpdateAgentAutomationBody,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import { match } from "ts-pattern";
import type { Static } from "typebox";

import { privateGatewayUrl, withPrivateGatewayClient } from "./private-client.ts";

type Page = { offset: number; limit: number };
type Create = { kind: "create"; body: Static<typeof CreateAgentAutomationBody> };
type List = { kind: "list"; page: Page };
type Get = { kind: "get"; id: string };
type Update = { kind: "update"; id: string; body: Static<typeof UpdateAgentAutomationBody> };
type Delete = { kind: "delete"; id: string; expectedConfigRevision: string };
type Runs = { kind: "runs"; id: string; page: Page };

export type AutomationCommand = Create | List | Get | Update | Delete | Runs;

type AutomationFailure = "changed" | "missing" | "invalid" | "unknownOutcome" | "unavailable";
type AutomationResult =
  { data: Record<string, unknown>; mutation: boolean } | { failure: AutomationFailure };

const REQUEST_TIMEOUT_MS = 15_000;

function cronRequest(command: AutomationCommand, agentId: string) {
  return match(command)
    .with({ kind: "create" }, ({ body }) => ({
      method: "cron.add",
      mutation: true,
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
      mutation: false,
      params: { includeDisabled: true, includeDeliveryPreviews: false, ...page },
    }))
    .with({ kind: "get" }, ({ id }) => ({
      method: "cron.get",
      mutation: false,
      params: { id },
    }))
    .with({ kind: "update" }, ({ id, body }) => ({
      method: "cron.update",
      mutation: true,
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
      mutation: true,
      params: { id, expectedConfigRevision },
    }))
    .with({ kind: "runs" }, ({ id, page }) => ({
      method: "cron.runs",
      mutation: false,
      params: { id, ...page },
    }))
    .exhaustive();
}

async function sendCronRequest(
  client: GatewayClient,
  { method, params, mutation }: ReturnType<typeof cronRequest>,
  signal: AbortSignal,
): Promise<AutomationResult> {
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
      method === "cron.add" &&
      (typeof data.id !== "string" ||
        !data.id ||
        typeof data.configRevision !== "string" ||
        !data.configRevision)
    ) {
      return { failure: "unknownOutcome" };
    }
    if (method === "cron.remove" && data.removed !== true) {
      return { failure: "unknownOutcome" };
    }
    return { data, mutation };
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
        return sendCronRequest(client, request, signal);
      },
    );
  } catch {
    return { failure: "unavailable" };
  }
}
