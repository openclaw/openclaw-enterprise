import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  cluster,
  openReceipt,
  uuid,
  workspaceChecks,
} from "../helpers/strands-stock-workspaces.ts";

function required(name: string) {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected an OCC record.");
  return value as Record<string, unknown>;
}

function id(value: unknown, prefix: string) {
  assert.ok(
    typeof value === "string" &&
      value.startsWith(prefix + "_") &&
      uuid.test(value.slice(prefix.length + 1)),
    `Missing ${prefix} identity.`,
  );
  return value;
}

function issuance(path: string, namespace: string) {
  try {
    const data = record(JSON.parse(readFileSync(path, "utf8")).data);
    const { key, id, servicePrincipalId } = data;
    assert.ok(
      data.namespaceId === namespace &&
        typeof id === "string" &&
        id &&
        typeof servicePrincipalId === "string" &&
        servicePrincipalId,
    );
    assert.ok(typeof key === "string" && /^occ_[A-Za-z0-9_-]+$/u.test(key));
    return { key, id, servicePrincipalId };
  } catch {
    throw new Error("Expected the original Namespace service-key response.");
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

type Save = ReturnType<typeof openReceipt>["save"];

// Each denial, owner write, deployment and managed Stop needs its own audit match.
function verifyAuditIds(receipt: string, managed: boolean) {
  const ids = new Set<string>();
  try {
    for (const line of receipt.trimEnd().split("\n")) {
      const entry = record(JSON.parse(line));
      if (entry.event === "response") {
        ids.add(id(entry.requestId, "req"));
      }
    }
  } catch {
    throw new Error("Cannot read the workspace receipt. Reconcile before continuing.");
  }
  const expected = 8 + 4 + 2 + (managed ? 2 : 0);
  assert.equal(ids.size, expected, "Expected a distinct audit ID for each request.");
}

// Use a fresh direct connection. Never follow redirects or retry a mutation.
// Keep request IDs for comparison with the operator's audit. Discard raw replies on error.
function client(origin: URL, key: string, signal: AbortSignal, label: "A" | "B", save: Save) {
  return async (
    path: string,
    method = "GET",
    body?: { content: string },
    expected = 200,
  ): Promise<Record<string, unknown>> => {
    signal.throwIfAborted();
    const operation = `${label} ${method} ${path}`;
    const trace = method !== "GET" || expected === 403;
    const target = { caller: label, method, path };
    if (trace) {
      save({ event: "intent", ...target, sha256: body && digest(body.content) });
    }
    let envelope: Record<string, unknown>;
    let status: number | undefined;
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        request(
          origin,
          {
            path,
            method,
            agent: false,
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            headers: {
              "x-api-key": key,
              ...(body && { "content-type": "application/json" }),
            },
          },
          resolve,
        )
          .on("error", reject)
          .end(body && JSON.stringify(body));
      });
      status = response.statusCode;
      if (trace) {
        save({ event: "status", ...target, status });
      }
      envelope = record(JSON.parse(await text(response)));
    } catch {
      throw new Error(
        `Cannot confirm the OCC response and receipt for ${operation}. Reconcile before continuing.`,
      );
    }
    const requestId = id(record(envelope.meta).requestId, "req");
    if (trace || status !== expected) {
      save({ event: "response", ...target, status, requestId });
    }
    assert.equal(status, expected, operation);
    if (expected === 403) {
      assert.ok(record(envelope.error).code === "FORBIDDEN", operation);
      return {};
    }
    return record(envelope.data);
  };
}

function target(namespace: string, name: string, label: string, api: ReturnType<typeof client>) {
  const agent = id(name, "agt");
  const base = `/namespaces/${namespace}/agents/${agent}`;
  return {
    namespace,
    agent,
    base,
    api,
    file: base + "/workspace/files/USER.md",
    directory: "box-" + randomUUID(),
    marker: randomUUID() + "\n",
    content: `Disposable workspace ${label}\n`,
  };
}

type Agent = ReturnType<typeof target>;
type Checks = ReturnType<typeof workspaceChecks>;

async function running({ namespace, agent, api, base }: Agent, checks: Checks) {
  const active = await api(base);
  assert.ok(
    active.id === agent &&
      active.namespaceId === namespace &&
      active.desiredRuntimeState === "running",
  );
  // Deploy reads the saved settings, which can differ from the running revision.
  checks.verifyManagedAuth(active.harnessAuth);
  const principal = active.servicePrincipalId;
  assert.ok(typeof principal === "string" && /^[a-z0-9_-]+$/u.test(principal));
  const revision = id(active.activeRevisionId, "rev");
  const saved = await api(base + "/revisions/" + revision);
  assert.ok(saved.id === revision && saved.agentId === agent && saved.namespaceId === namespace);
  checks.verifyRevision(saved);
  const auth = record(saved.harnessAuth);
  assert.ok(
    auth.method === "credential_source" &&
      record(saved.harness).id === "codex" &&
      record(saved.harness).mode === "dedicated",
    "Expected a dedicated Codex revision with a model Source.",
  );
  const status = await api(base + "/harness-status");
  assert.ok(
    status.status === "observed" &&
      status.revisionId === revision &&
      record(status.harness).state === "running",
  );
  return { revision, principal, sourceId: id(auth.sourceId, "cs") };
}

async function redeploy(
  { namespace, agent, api, base }: Agent,
  previous: string,
  checks: Checks,
  signal: AbortSignal,
  save: Save,
) {
  const saved = await api(base + "/deploy", "POST", undefined, 202);
  const next = id(saved.id, "rev");
  save({ event: "reported-revision", agent, previous, revision: next });
  assert.ok(next !== previous && saved.agentId === agent && saved.namespaceId === namespace);
  checks.verifyRevision(saved);
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    const result = await api(base + "/deployments/" + next);
    assert.ok(
      result.deploymentId === next && result.agentId === agent && result.namespaceId === namespace,
    );
    if (result.status === "succeeded") {
      return next;
    }
    assert.ok(
      result.status === "queued" || result.status === "running",
      "Redeployment did not succeed.",
    );
    await delay(2000, undefined, { signal });
  }
  assert.fail("Reconcile the submitted deployment before taking further action.");
}

test(
  "two stock Box Agents keep separate workspaces across redeployments",
  {
    skip: process.env.OCC_TEST_STRANDS_STOCK_WORKSPACES !== "1",
    timeout: 2_400_000,
  },
  async (t) => {
    const origin = URL.parse(required("OCC_URL"));
    assert.ok(
      origin &&
        origin.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(origin.hostname) &&
        origin.href === origin.origin + "/",
      "Use a numeric loopback OCC origin.",
    );
    const namespace = id(required("OCC_NAMESPACE"), "ns");
    const tenantUid = required("OCC_TEST_STRANDS_TENANT_UID");
    assert.ok(uuid.test(tenantUid), "Expected a Kubernetes namespace UID.");
    const checks = workspaceChecks(
      {
        namespaceId: namespace,
        namespaceName: required("OCC_TEST_PROVIDER_TENANT"),
        namespaceUid: tenantUid,
      },
      process.env.OCC_TEST_STRANDS_STOCK_SOURCE_ID,
      process.env.OCC_TEST_STRANDS_STOCK_GATEWAY,
    );
    const first = issuance(required("OCC_SERVICE_KEY_FILE"), namespace);
    const second = issuance(required("OCC_TEST_STRANDS_PEER_KEY_FILE"), namespace);
    assert.ok(
      first.servicePrincipalId !== second.servicePrincipalId &&
        first.id !== second.id &&
        first.key !== second.key,
      "Use keys for two different Namespace service principals.",
    );
    const path = required("OCC_TEST_STRANDS_WORKSPACE_RECEIPT");
    const { save, read } = openReceipt(t, path);
    const callA = client(origin, first.key, t.signal, "A", save);
    const callB = client(origin, second.key, t.signal, "B", save);
    const a = target(namespace, required("OCC_TEST_PROVIDER_AGENT"), "A", callA);
    const b = target(namespace, required("OCC_TEST_STRANDS_PEER_AGENT"), "B", callB);
    assert.notEqual(a.agent, b.agent);
    save({
      event: "start",
      namespace,
      tenantUid,
      sourceId: checks.sourceId,
      A: a.agent,
      B: b.agent,
    });
    const { inventory, inspect, probe } = cluster(
      required("OCC_TEST_KUBERNETES_KUBECONFIG"),
      required("OCC_TEST_KUBERNETES_CONTEXT"),
      checks,
      t.signal,
    );

    async function observe(target: Agent, pods: Awaited<ReturnType<typeof inventory>>) {
      const { revision, principal, sourceId } = await running(target, checks);
      return { ...inspect(pods, target.agent, revision), principal, sourceId };
    }
    const initial = await inventory();
    const left = { ...a, current: await observe(a, initial) };
    const right = { ...b, current: await observe(b, initial) };
    const pairs = [
      [left, right],
      [right, left],
    ] as const;
    assert.ok(
      left.current.principal !== right.current.principal,
      "Expected distinct Agent principals.",
    );
    if (checks.sourceId === undefined) {
      assert.notEqual(left.current.sourceId, right.current.sourceId, "Use distinct model Sources.");
    }
    binding(left.agent, left.current);
    binding(right.agent, right.current);
    assert.notEqual(left.current.uid, right.current.uid);
    assert.notEqual(left.current.storage.claim, right.current.storage.claim);
    assert.notEqual(left.current.storage.volume, right.current.storage.volume);

    type Side = typeof left;

    function binding(agent: string, current: Side["current"]) {
      const { revision, uid, receipt, storage } = current;
      const { claim, volume } = storage;
      assert.ok(
        [uid, receipt, claim, volume].every((value) => uuid.test(value)),
        "Expected Kubernetes UIDs.",
      );
      save({ event: "binding", agent, revision, podUid: uid, listenerUid: receipt, claim, volume });
    }

    function files(own: Side, peer: Agent, phase: "initial" | "seed" | "check") {
      probe(own.current.pod, {
        phase,
        own: own.directory,
        peer: peer.directory,
        marker: own.marker,
        content: own.content,
      });
    }

    async function verifyFiles(phase: "initial" | "check") {
      for (const [own, peer] of pairs) {
        const result = await own.api(own.file);
        assert.ok(
          result.name === "USER.md" && result.content === own.content,
          `Wrong workspace bytes for ${own.agent}.`,
        );
        files(own, peer, phase);
      }
    }

    async function verifyBindings(replacement?: { target: Side; revision: string }) {
      const pods = await inventory(replacement?.target.current.uid);
      for (const [own] of pairs) {
        const next = await observe(own, pods);
        const old = own.current;
        if (own === replacement?.target) {
          binding(own.agent, next);
          assert.equal(next.revision, replacement.revision);
          assert.notEqual(next.uid, old.uid);
          assert.notEqual(next.receipt, old.receipt);
          assert.ok(next.principal === old.principal, "Agent principal changed.");
          assert.equal(next.sourceId, old.sourceId);
          assert.deepEqual(next.storage, old.storage);
          own.current = next;
        } else {
          assert.ok(isDeepStrictEqual(next, old), "Unexpected change to the running Agent.");
        }
      }
    }

    async function verify(replacement?: { target: Side; revision: string }) {
      await verifyBindings(replacement);
      await verifyFiles("check");
    }

    async function beforeWrite() {
      if (checks.sourceId !== undefined) {
        await verifyBindings();
      }
    }

    async function stopManaged(own: Side, peer: Side) {
      await verifyBindings();
      const { revision, uid } = own.current;
      const stopPath = `${own.base}/stop?expectedActiveRevisionId=${revision}`;
      let state = await own.api(stopPath, "POST", undefined, 202);
      // OCC accepts the intent before the Worker clears the active revision.
      assert.ok(state.activeRevisionId === revision, "Stop did not confirm the selected revision.");
      const deadline = Date.now() + 120_000;
      while (!checks.stopSettled(own.agent, own.current, state)) {
        await delay(2000, undefined, { signal: t.signal });
        state = await own.api(own.base);
        assert.ok(Date.now() < deadline, "Reconcile Stop before taking further action.");
      }
      const pods = await inventory(uid);
      const observed = await observe(peer, pods);
      assert.ok(isDeepStrictEqual(observed, peer.current), "Peer changed on Stop.");
      // Deploy reads the saved Agent. Check it again after waiting for the old Pod.
      assert.ok(checks.stopSettled(own.agent, own.current, await own.api(own.base)));
      save({
        event: "stop-verified",
        agent: own.agent,
        revision,
        podUid: uid,
        peerPodUid: peer.current.uid,
      });
    }

    // Check both physical seeds before writing either marker. Seed exactly once.
    await verifyFiles("initial");
    for (const [own, peer] of pairs) {
      await beforeWrite();
      const target = { agent: own.agent, podUid: own.current.uid, path: own.directory + "/marker" };
      save({ event: "seed-intent", ...target, sha256: digest(own.marker) });
      files(own, peer, "seed");
      save({ event: "seed-verified", ...target });
    }
    await verify();

    async function exercise() {
      // The targets exist and each owner can read the exact file. A missing file or
      // an invalid body must not count as a cross-Agent authorization refusal.
      for (const [own, peer] of pairs) {
        await own.api(peer.file, "GET", undefined, 403);
      }
      for (const [own, peer] of pairs) {
        await beforeWrite();
        await own.api(peer.file, "PUT", { content: "unexpected cross-write\n" }, 403);
      }
      await verify();
      for (const [own] of pairs) {
        // New bytes catch acknowledged but dropped writes, including after replacement.
        await beforeWrite();
        own.content = randomUUID() + "\n";
        const result = await own.api(own.file, "PUT", { content: own.content });
        assert.ok(result.name === "USER.md" && result.size === Buffer.byteLength(own.content));
        await verify();
      }
    }

    await exercise();
    for (const [own, peer] of pairs) {
      if (checks.sourceId !== undefined) {
        await stopManaged(own, peer);
      }
      const revision = await redeploy(own, own.current.revision, checks, t.signal, save);
      // Both previous edits and both markers must survive each replacement.
      await verify({ target: own, revision });
    }
    await exercise();
    verifyAuditIds(read(), checks.sourceId !== undefined);
    save({ event: "verified" });
  },
);
