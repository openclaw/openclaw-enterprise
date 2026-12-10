import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { asRecord } from "../../packages/utils/src/index.ts";
import type { createKubernetesClient } from "./kubernetes-real.ts";

type Operation = "connect" | "node.list" | "chat.send" | "agent.wait" | "chat.history";

interface TurnOptions {
  name: "default" | "later";
  workspaceNodeId: string;
  waitFor: ReturnType<typeof createKubernetesClient>["waitFor"];
  createClient(callbacks: {
    onHelloOk(): void;
    onConnectError(error: { code?: string; details?: { httpStatus?: number } }): void;
  }): {
    start(): void;
    request(
      method: Exclude<Operation, "connect">,
      params: Record<string, unknown>,
    ): Promise<unknown>;
    stopAndWait(): Promise<void>;
  };
  gatewayLogs(): AsyncIterable<string | undefined>;
}

// Only this helper supplies these messages. Gateway errors, outcomes and logs can
// contain credentials, model output and identifiers even in otherwise ordinary prose.
class TurnFailure extends Error {}

function failureReason(error: unknown) {
  try {
    if (error instanceof TurnFailure) {
      return error.message;
    }
    const failure = asRecord(error);
    const detail = typeof error === "string" ? error : failure?.message;
    const message = typeof detail === "string" ? detail.toLowerCase() : "";
    const upgrade = /^gateway rejected websocket upgrade \(http ([45][0-9]{2})\)/u.exec(message);
    if (upgrade) {
      return `WebSocket upgrade rejected (HTTP ${upgrade[1]})`;
    }
    const status = asRecord(failure?.details)?.httpStatus;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
      return `HTTP ${status}`;
    }
    const code = failure?.gatewayCode ?? failure?.code;
    if (
      typeof code === "string" &&
      ["UNAVAILABLE", "INVALID_REQUEST", "ECONNREFUSED", "ETIMEDOUT"].includes(code)
    ) {
      return code;
    }
    const term = message.match(
      /timed out|timeout|rate limit|forbidden|denied|connection refused/u,
    )?.[0];
    if (term) {
      return `message mentions ${term}`;
    }
  } catch {
    // Even inspecting an unfamiliar error can throw. Never forward that exception.
  }
  return "unclassified error";
}

async function gatewayHints(read: TurnOptions["gatewayLogs"]) {
  // Keep only fixed search terms, independent of the number and size of matching Pod logs.
  const hints = new Set<string>();
  try {
    for await (const logs of read()) {
      if (logs === undefined) {
        hints.add("unavailable");
        continue;
      }
      const matches = logs
        .toLowerCase()
        .split("\n")
        .map((line) =>
          line.match(/\bunauthorized\b|forbidden|denied|admission|origin|proxy|error|failed/gu),
        )
        .filter((terms) => terms !== null);
      for (const terms of matches.slice(-16)) {
        for (const term of terms) {
          hints.add(term === "unauthorized" ? "access refusal" : term);
        }
      }
    }
  } catch {
    hints.add("unavailable");
  }
  return hints.size ? `Gateway log hints (${[...hints].join(", ")})` : "";
}

export async function runNamespaceGatewayTurn({
  name,
  workspaceNodeId,
  waitFor,
  createClient,
  gatewayLogs,
}: TurnOptions) {
  let operation: Operation = "connect";
  let stop: (() => Promise<void>) | undefined;
  let timeout: NodeJS.Timeout | undefined;
  const failures: string[] = [];
  try {
    // Resolve both outcomes so a synchronous start failure cannot leave a rejected
    // handshake promise exposing a raw client error during diagnostics or shutdown.
    const hello = Promise.withResolvers<{ error: unknown } | undefined>();
    const client = createClient({
      onHelloOk: () => hello.resolve(undefined),
      onConnectError(error) {
        // The real client retries startup admission. Authentication refusals fail immediately.
        if (error.code !== "UNAVAILABLE" || error.details?.httpStatus !== 503) {
          hello.resolve({ error });
        }
      },
    });
    stop = () => client.stopAndWait();
    timeout = setTimeout(
      () => hello.resolve({ error: new TurnFailure("connection timed out") }),
      120_000,
    );
    client.start();
    const refusal = await hello.promise;
    if (refusal) {
      throw refusal.error;
    }

    // Pod readiness can precede enrollment of this revision's exact paired node.
    operation = "node.list";
    await waitFor(
      "the revision's native workspace node connection",
      async () => {
        const nodes = asRecord(await client.request("node.list", {}))?.nodes;
        assert.ok(Array.isArray(nodes));
        return nodes.some(
          (node: { nodeId: string; paired: boolean; connected: boolean }) =>
            node.nodeId === workspaceNodeId && node.paired && node.connected,
        )
          ? true
          : undefined;
      },
      120_000,
    );

    operation = "chat.send";
    const nonce = `namespace-proof-${randomUUID()}`;
    const sessionKey = `agent:main:${nonce}`;
    const turn = {
      sessionKey,
      idempotencyKey: randomUUID(),
      message: `Reply with exactly this nonce and no other text: ${nonce}`,
    };
    // Retry only explicit startup refusal, with the same turn identity.
    const runId = await waitFor("Gateway chat admission", async () => {
      let sent: unknown;
      try {
        sent = await client.request("chat.send", turn);
      } catch (error) {
        const failure = asRecord(error);
        if (
          failure?.gatewayCode === "UNAVAILABLE" &&
          failure.retryable === true &&
          asRecord(failure.details)?.reason === "startup-sidecars"
        ) {
          return undefined;
        }
        throw error;
      }
      // The poller retries false and undefined. Only the startup refusal above may retry.
      const id = asRecord(sent)?.runId;
      if (typeof id !== "string" || !id.trim()) {
        throw new TurnFailure("missing run ID");
      }
      return id;
    });

    operation = "agent.wait";
    await waitFor(
      "real Agent model turn completion",
      async () => {
        const outcome = asRecord(
          await client.request("agent.wait", {
            runId,
            timeoutMs: 3_000,
          }),
        );
        if (
          (outcome?.status === "pending" || outcome?.status === "timeout") &&
          outcome.endedAt === undefined
        ) {
          return undefined;
        }
        if (outcome?.status === "timeout") {
          throw new TurnFailure("run timed out");
        }
        if (outcome?.status !== "ok") {
          throw new TurnFailure(`run did not succeed, ${failureReason(outcome?.error)}`);
        }
        return true;
      },
      600_000,
    );

    operation = "chat.history";
    const messages = asRecord(
      await client.request("chat.history", { sessionKey, limit: 20 }),
    )?.messages;
    assert.ok(Array.isArray(messages));
    if (
      !messages.some(
        (message: { role: string; content: string | { type: string; text?: string }[] }) =>
          message.role === "assistant" &&
          (typeof message.content === "string"
            ? message.content
            : message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
          ).includes(nonce),
      )
    ) {
      throw new TurnFailure("assistant reply missing the expected nonce");
    }
  } catch (error) {
    failures.push(`${operation} failed (${failureReason(error)})`, await gatewayHints(gatewayLogs));
  } finally {
    clearTimeout(timeout);
    try {
      await stop?.();
    } catch (error) {
      failures.push(`stopAndWait failed (${failureReason(error)})`);
    }
  }
  if (failures.length) {
    throw new Error(`${name} Namespace model turn: ${failures.filter(Boolean).join(". ")}`);
  }
}
