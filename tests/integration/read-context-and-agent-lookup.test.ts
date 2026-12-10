import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  InMemoryPlatformState,
  ScopeViolationError,
  type OpenClawController,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "../../packages/occ/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";

test("findAgentReference resolves live Agents by exact ID and omits deleted Agents", async (t) => {
  let platformState!: InMemoryPlatformState;
  const f = await createConsoleAppFixture(t, {
    recordOperations: true,
    wrapState: (base: InMemoryPlatformState) => {
      platformState = base;
      return base;
    },
  });
  await f.bootstrap();
  const namespace = await f.createNamespace("Exact Lookup NS");
  const agent = await f.createAgent(namespace.id, "Exact Lookup Agent");

  const found = await platformState.read((state) => state.agents.findAgentReference(agent.id));
  assert.deepEqual(found, { id: agent.id, namespaceId: namespace.id });

  const missing = await platformState.read((state) =>
    state.agents.findAgentReference(`agt_${randomUUID()}`),
  );
  assert.equal(missing, undefined);

  // Exact-ID lookup matches listAgentReferences() across multiple Namespaces.
  const ns2 = await f.createNamespace("Exact Lookup NS 2");
  const agent2 = await f.createAgent(ns2.id, "Exact Lookup Agent 2");
  const allRefs = await platformState.read((state) => state.agents.listAgentReferences());
  assert.equal(allRefs.length, 2);
  for (const ref of allRefs) {
    const exact = await platformState.read((state) => state.agents.findAgentReference(ref.id));
    assert.deepEqual(exact, ref);
  }
  assert.deepEqual(
    await platformState.read((state) => state.agents.findAgentReference(agent2.id)),
    { id: agent2.id, namespaceId: ns2.id },
  );

  // Deleting an Agent removes it from findAgentReference, matching listAgentReferences.
  const delAgentRes = await f.request("DELETE", `/namespaces/${ns2.id}/agents/${agent2.id}`);
  assert.equal(delAgentRes.status, 202);
  assert.equal(await platformState.completeAgentDeletion(ns2.id, agent2.id), true);
  assert.equal(
    await platformState.read((state) => state.agents.findAgentReference(agent2.id)),
    undefined,
  );
  assert.equal(
    (await platformState.read((state) => state.agents.listAgentReferences())).some(
      (ref) => ref.id === agent2.id,
    ),
    false,
  );
  assert.deepEqual(await platformState.read((state) => state.agents.findAgentReference(agent.id)), {
    id: agent.id,
    namespaceId: namespace.id,
  });
});

test("withReadContext guards against nested writes, preserves write precedence, and rejects closed contexts", async (t) => {
  const f = await createConsoleAppFixture(t);
  await f.bootstrap();
  const namespace = await f.createNamespace("Read Context NS");
  const controller = f.controller as OpenClawController;

  // 1. Nested write transaction inside an active read context must fail closed.
  await assert.rejects(
    controller.withReadContext(async () => {
      await controller.transact(async () => "should-fail");
    }),
    /A controller transaction cannot start inside an active read context\./,
  );

  // 2. An active outer write transaction takes precedence over nested withReadContext.
  let seenInsideNestedRead = false;
  await controller
    .transact(async (unit: PlatformUnitOfWork) => {
      const draftNsId = `ns_${randomUUID()}`;
      await unit.namespaces.createNamespace({
        id: draftNsId,
        name: "Uncommitted Inside Write",
        status: "ready",
        createdAt: new Date().toISOString(),
      });
      await controller.withReadContext(async () => {
        const readBack = await controller
          .getNamespace(f.principal.id, draftNsId)
          .catch(() => undefined);
        seenInsideNestedRead = readBack?.id === draftNsId;
      });
      throw new Error("ROLLBACK_SENTINEL");
    })
    .catch((error: unknown) => {
      assert.equal((error as Error).message, "ROLLBACK_SENTINEL");
    });
  assert.equal(seenInsideNestedRead, true);

  // 3. An escaped async descendant inheriting a closed read context must fail closed across
  //    read(), withReadContext(), and transact() instead of opening a fresh unit.
  let releaseEscaped!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseEscaped = resolve;
  });
  let escapedRead!: Promise<unknown>;
  let escapedNestedContext!: Promise<unknown>;
  let escapedWrite!: Promise<unknown>;
  await controller.withReadContext(async () => {
    escapedRead = gate.then(() => controller.getNamespace(f.principal.id, namespace.id));
    escapedNestedContext = gate.then(() =>
      controller.withReadContext(() => controller.getNamespace(f.principal.id, namespace.id)),
    );
    escapedWrite = gate.then(() => controller.transact(async () => "must-fail"));
    void escapedRead.catch(() => {});
    void escapedNestedContext.catch(() => {});
    void escapedWrite.catch(() => {});
  });
  releaseEscaped();
  await assert.rejects(escapedRead, ScopeViolationError);
  await assert.rejects(escapedNestedContext, ScopeViolationError);
  await assert.rejects(escapedWrite, ScopeViolationError);
});

test("pure-DB read allowlist and chat admission execute shared read units, preserve 200/403/404, and skip listAgentReferences", async (t) => {
  let listRefCalls = 0;
  let readContextCalls = 0;
  const f = await createConsoleAppFixture(t, {
    wrapState: (base: InMemoryPlatformState) => {
      const origRead = base.read.bind(base);
      base.read = async <T>(work: (state: PlatformReadView) => Promise<T>): Promise<T> =>
        origRead(async (state) => {
          const origList = state.agents.listAgentReferences.bind(state.agents);
          const wrapped: PlatformReadView = {
            ...state,
            agents: {
              ...state.agents,
              listAgentReferences: async () => {
                listRefCalls += 1;
                return origList();
              },
            },
          };
          return work(wrapped);
        });
      return base;
    },
  });
  await f.bootstrap();
  const controller = f.controller as OpenClawController;
  const origWithReadContext = controller.withReadContext.bind(controller);
  controller.withReadContext = async <T>(work: () => Promise<T>): Promise<T> => {
    readContextCalls += 1;
    return origWithReadContext(work);
  };

  const namespace = await f.createNamespace("Read Allowlist NS");
  const agent = await f.createAgent(namespace.id, "Read Allowlist Agent");

  // Allowed pure-DB GETs must execute the shared read-context fast path.
  readContextCalls = 0;
  assert.equal((await f.request("GET", "/namespaces")).status, 200);
  assert.equal((await f.request("GET", `/namespaces/${namespace.id}`)).status, 200);
  assert.equal((await f.request("GET", `/namespaces/${namespace.id}/agents`)).status, 200);
  assert.equal(
    (await f.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).status,
    200,
  );
  assert.equal(
    readContextCalls,
    4,
    "all four pure-DB GET routes must enter controller.withReadContext when request auditing is off",
  );
  assert.equal((await f.request("GET", "/installation/deployment-inventory")).status, 200);

  // Denied GETs & chat (member has namespace read -> 403 on agent GET, 404 hidden on agent chat)
  const hidden = await f.createNamespaceMember("read-allowlist-hidden", namespace.id, [
    ["read", "namespace"],
  ]);
  const hiddenSession = await f.signIn(hidden.credentials);
  readContextCalls = 0;
  assert.equal(
    (
      await f.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        session: hiddenSession,
      })
    ).status,
    403,
  );
  assert.equal(readContextCalls, 1);

  // A user without namespace read gets 403 on GET /namespaces/:id/agents/:id and 404 hidden on chat
  const outsider = await f.createNamespaceMember("read-allowlist-outsider", namespace.id, []);
  const outsiderSession = await f.signIn(outsider.credentials);
  readContextCalls = 0;
  assert.equal(
    (
      await f.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        session: outsiderSession,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request("POST", `/agents/${agent.id}/chat`, {
        session: outsiderSession,
        body: { messages: [{ role: "user", content: "hi" }] },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await f.request("POST", `/agents/${agent.id}/chat`, {
        session: hiddenSession,
        body: { messages: [{ role: "user", content: "hi" }] },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await f.request("POST", `/agents/${agent.id}/chat`, {
        body: { messages: [{ role: "user", content: "hi" }] },
      })
    ).status,
    503,
  );
  assert.equal(
    readContextCalls,
    4,
    "denied GET and chat initialAdmission passes must execute controller.withReadContext",
  );
  assert.equal(
    listRefCalls,
    0,
    "resolveAgentChat must use findAgentReference, not listAgentReferences",
  );
});
