import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import type { TestContext } from "node:test";
import type { FixtureOwner } from "./resources.ts";
import type { RepositoryRevisionState } from "@openclaw-enterprise/contracts";
import {
  InMemoryPlatformState,
  type RepositorySessionPhase,
} from "../../../packages/occ/src/index.ts";
import { startRepositoryReceiptServer } from "../../../apps/controller/src/backends/repository-credentials/receipt-server.ts";
import type {
  ServiceConfig,
  SessionStatus,
} from "../../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import {
  seedSessionRevision,
  sessionAttempt,
} from "../../conformance/repository-sessions.contract.ts";

// Package and container tests run a detached broker. Acknowledge its private
// receipt messages here. The state-backed tests below exercise durable ownership.
export async function startReceiptRecorder(resources: FixtureOwner, directory: string) {
  const events: { admissionId: string; kind: string; status?: SessionStatus }[] = [];
  const server = createServer(async (incoming, response) => {
    const event = JSON.parse((await buffer(incoming)).toString());
    if (incoming.url !== "/v1/receipt" || !["reserve", "bind", "dispose"].includes(event.kind)) {
      response.writeHead(400).end();
      return;
    }
    events.push(event);
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ kind: event.kind === "reserve" ? "reserved" : "acknowledged" }));
  });
  resources.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(join(directory, "receipt.sock")), "listening");
  return events;
}

interface ReceiptFixture {
  readonly namespaceId?: string | undefined;
  readonly backendId: string;
  readonly config: {
    readonly gateway: Pick<ServiceConfig["gateway"], "controlSocket">;
  };
}

// This uses the actual in-memory State adapter; PostgreSQL behavior is covered
// separately by the restricted-role broker receipt integration suite.
export async function startReceiptState(
  t: Pick<TestContext, "after">,
  fixture: ReceiptFixture,
  bindings: RepositoryRevisionState["bindings"],
  deadlineWallMs: RepositoryRevisionState["deadlineWallMs"],
) {
  const state = new InMemoryPlatformState();
  const driver = { id: "repository-credentials", implementation: "github" };
  const { revision } = await seedSessionRevision(
    state,
    { driver, deadlineWallMs, bindings },
    { namespaceId: fixture.namespaceId },
  );
  const listener = await startRepositoryReceiptServer({
    state,
    controlSocket: fixture.config.gateway.controlSocket,
    driverId: driver.id,
    implementation: driver.implementation,
    backendId: fixture.backendId,
  });
  t.after(() => listener.close());
  return {
    state,
    revision,
    prepare(admissionId: string, repositoryRef: string, durationSeconds: number) {
      return state.transact((unit) =>
        unit.repositorySessions.createAttempt(
          sessionAttempt(revision, {
            admissionId,
            repositoryRef,
            durationSeconds,
            brokerProtocol: 3,
          }),
        ),
      );
    },
    advance(
      admissionId: string,
      expectedPhase: RepositorySessionPhase,
      phase: RepositorySessionPhase,
      sessionId?: string,
    ) {
      return state.transact((unit) =>
        unit.repositorySessions.advanceAttempt({
          admissionId,
          expectedPhase,
          phase,
          ...(sessionId === undefined ? {} : { sessionId }),
          updatedAt: revision.createdAt,
        }),
      );
    },
  };
}
