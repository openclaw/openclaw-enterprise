import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { dirname, resolve } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { cluster } from "../helpers/strands-stock-workspaces.ts";

function required(name: string) {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected an OCC record.");
  return value as Record<string, unknown>;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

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

// The runner discards ordinary output on success. Keep a separate operator record.
// Calls are serial. Flush each intent before dispatch, even if no reply follows.
function openReceipt(t: test.TestContext, path: string) {
  let fd: number;
  try {
    const parent = dirname(path);
    const dir = statSync(parent);
    assert.ok(resolve(path) === path && realpathSync.native(parent) === parent);
    assert.ok(dir.isDirectory() && dir.uid === process.geteuid!() && (dir.mode & 0o777) === 0o700);
    fd = openSync(path, "wx", 0o600);
    t.after(() => closeSync(fd));
    assert.ok((fstatSync(fd).mode & 0o777) === 0o600);
    const directory = openSync(parent, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    throw new Error("Use a fresh absolute receipt path in a trusted private directory.");
  }

  return (event: Record<string, string | number | undefined>) => {
    try {
      writeFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
      fsyncSync(fd);
    } catch {
      throw new Error("Cannot preserve the workspace receipt. Reconcile before continuing.");
    }
  };
}

type Save = ReturnType<typeof openReceipt>;

// Each denial, owner write and deployment needs its own audit match on a passing run.
function verifyAuditIds(path: string) {
  const ids = new Set<string>();
  try {
    for (const line of readFileSync(path, "utf8").trimEnd().split("\n")) {
      const entry = record(JSON.parse(line));
      if (entry.event === "response") {
        ids.add(id(entry.requestId, "req"));
      }
    }
  } catch {
    throw new Error("Cannot read the workspace receipt. Reconcile before continuing.");
  }
  assert.equal(ids.size, 8 + 4 + 2, "Expected a distinct audit ID for each request.");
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

async function running({ namespace, agent, api, base }: Agent) {
  const active = await api(base);
  assert.ok(
    active.id === agent &&
      active.namespaceId === namespace &&
      active.desiredRuntimeState === "running",
  );
  const principal = active.servicePrincipalId;
  assert.ok(typeof principal === "string" && /^[a-z0-9_-]+$/u.test(principal));
  const revision = id(active.activeRevisionId, "rev");
  const saved = await api(base + "/revisions/" + revision);
  assert.ok(saved.id === revision && saved.agentId === agent && saved.namespaceId === namespace);
  assert.ok(
    saved.sandboxDriverId === "strands-box-sandbox-stock-model-credential-preview-v1" &&
      record(saved.harnessAuth).method === "api_key" &&
      record(saved.harness).id === "codex" &&
      record(saved.harness).mode === "dedicated",
    "Expected a dedicated-key stock Codex revision.",
  );
  const status = await api(base + "/harness-status");
  assert.ok(
    status.status === "observed" &&
      status.revisionId === revision &&
      record(status.harness).state === "running",
  );
  return { revision, principal };
}

async function redeploy(
  { namespace, agent, api, base }: Agent,
  previous: string,
  signal: AbortSignal,
  save: Save,
) {
  const saved = await api(base + "/deploy", "POST", undefined, 202);
  const next = id(saved.id, "rev");
  save({ event: "reported-revision", agent, previous, revision: next });
  assert.ok(next !== previous && saved.agentId === agent && saved.namespaceId === namespace);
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
    const first = issuance(required("OCC_SERVICE_KEY_FILE"), namespace);
    const second = issuance(required("OCC_TEST_STRANDS_PEER_KEY_FILE"), namespace);
    assert.ok(
      first.servicePrincipalId !== second.servicePrincipalId &&
        first.id !== second.id &&
        first.key !== second.key,
      "Use keys for two different Namespace service principals.",
    );
    const path = required("OCC_TEST_STRANDS_WORKSPACE_RECEIPT");
    const save = openReceipt(t, path);
    const callA = client(origin, first.key, t.signal, "A", save);
    const callB = client(origin, second.key, t.signal, "B", save);
    const a = target(namespace, required("OCC_TEST_PROVIDER_AGENT"), "A", callA);
    const b = target(namespace, required("OCC_TEST_STRANDS_PEER_AGENT"), "B", callB);
    assert.notEqual(a.agent, b.agent);
    const tenantUid = required("OCC_TEST_STRANDS_TENANT_UID");
    assert.ok(uuid.test(tenantUid), "Expected a Kubernetes namespace UID.");
    save({ event: "start", namespace, tenantUid, A: a.agent, B: b.agent });
    const { inventory, inspect, probe } = cluster(
      required("OCC_TEST_KUBERNETES_KUBECONFIG"),
      required("OCC_TEST_KUBERNETES_CONTEXT"),
      required("OCC_TEST_PROVIDER_TENANT"),
      tenantUid,
      namespace,
      t.signal,
    );

    async function observe(target: Agent, pods: Awaited<ReturnType<typeof inventory>>) {
      const { revision, principal } = await running(target);
      return { ...inspect(pods, target.agent, revision), principal };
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

    async function verify(replacement?: { target: Side; revision: string }) {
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
          assert.deepEqual(next.storage, old.storage);
          own.current = next;
        } else {
          assert.ok(isDeepStrictEqual(next, old), "Unexpected change to the running Agent.");
        }
      }
      await verifyFiles("check");
    }

    // Check both physical seeds before writing either marker. Seed exactly once.
    await verifyFiles("initial");
    for (const [own, peer] of pairs) {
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
        await own.api(peer.file, "PUT", { content: "unexpected cross-write\n" }, 403);
      }
      await verify();
      for (const [own] of pairs) {
        // New bytes catch acknowledged but dropped writes, including after replacement.
        own.content = randomUUID() + "\n";
        const result = await own.api(own.file, "PUT", { content: own.content });
        assert.ok(result.name === "USER.md" && result.size === Buffer.byteLength(own.content));
        await verify();
      }
    }

    await exercise();
    for (const [own] of pairs) {
      const revision = await redeploy(own, own.current.revision, t.signal, save);
      // Both previous edits and both markers must survive each replacement.
      await verify({ target: own, revision });
    }
    await exercise();
    verifyAuditIds(path);
    save({ event: "verified" });
  },
);
