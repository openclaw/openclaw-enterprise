import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import { createAuditDelivery } from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import {
  createToolAudit,
  registerCodexGuardianSubscription,
  type GuardianEvent,
} from "../../deploy/runtime/managed-runtime-audit/tools.ts";
import { privateBootstrapDirectory } from "./bootstrap-installation.mjs";

export type AuditPageEvent = AgentAuditPage["events"][number];

/** Follow `nextCursor` across pages so negative assertions never miss events past page 1. */
export async function readAllAuditEvents(
  readPage: (cursor?: string) => Promise<AgentAuditPage>,
  maxPages = 20,
): Promise<AuditPageEvent[]> {
  const events: AuditPageEvent[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await readPage(cursor);
    events.push(...page.events);
    if (!page.nextCursor || page.nextCursor === cursor) {
      break;
    }
    cursor = page.nextCursor;
  }
  return events;
}

export interface RuntimeAuditHarnessOptions {
  readonly endpoint: string;
  readonly ca: Buffer;
  readonly source: "openclaw" | "codex";
  readonly revisionId: string;
  readonly token: string;
  readonly directory?: string;
  readonly readMessageId?: (sessionId: string, runId: string) => string | undefined;
  readonly isManagedMcpTool?: (toolName: string) => boolean;
  readonly admissionBudgetMs?: number;
  readonly sessionFor?: (runId: string) => string | undefined;
  readonly workerRunsTools?: boolean;
}

type AuditSink = ReturnType<typeof createAuditDelivery>;
type ToolAudit = ReturnType<typeof createToolAudit>;

/**
 * Shared test harness for the packaged runtime-audit sink, tool tracker, and Codex Guardian
 * subscription. Guarantees every `sink.close()` is awaited across restarts and test teardown.
 */
export async function createRuntimeAuditHarness(
  t: TestContext,
  options: RuntimeAuditHarnessOptions,
) {
  const directory =
    options.directory ?? (await privateBootstrapDirectory(t, `tool-audit-${options.source}-`));

  const openSink = (): AuditSink =>
    createAuditDelivery(
      { url: options.endpoint, source: options.source, revisionId: options.revisionId },
      options.ca,
      options.token,
      directory,
    );

  const openTools = (targetSink: AuditSink): ToolAudit =>
    createToolAudit(
      targetSink,
      options.readMessageId,
      options.isManagedMcpTool,
      options.admissionBudgetMs,
      options.sessionFor,
      options.workerRunsTools,
    );

  let currentSink: AuditSink | undefined = openSink();
  let currentTools: ToolAudit = openTools(currentSink);
  let receiveGuardian: (event: GuardianEvent) => void = () => {
    throw new Error("Expected Codex Guardian subscription before delivering an event.");
  };
  registerCodexGuardianSubscription(
    {
      agent: {
        events: {
          registerAgentEventSubscription(subscription: { handle: typeof receiveGuardian }) {
            receiveGuardian = subscription.handle;
          },
        },
      },
    },
    () => currentTools,
  );

  const close = async () => {
    const active = currentSink;
    currentSink = undefined;
    await active?.close();
  };

  t.after(close);

  const restart = async () => {
    await close();
    currentSink = openSink();
    currentTools = openTools(currentSink);
  };

  return {
    directory,
    get sink(): AuditSink {
      if (!currentSink) {
        throw new Error("Runtime audit harness sink is closed.");
      }
      return currentSink;
    },
    get tools(): ToolAudit {
      return currentTools;
    },
    receiveGuardian(event: GuardianEvent) {
      return receiveGuardian(event);
    },
    createTools() {
      if (!currentSink) {
        throw new Error("Runtime audit harness sink is closed.");
      }
      return openTools(currentSink);
    },
    restart,
    close,
  };
}
