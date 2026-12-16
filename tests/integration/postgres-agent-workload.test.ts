import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, readFile } from "node:fs/promises";
import { Agent, get } from "node:https";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import pg from "pg";

import { createWorkloadListener } from "../../apps/controller/src/admission/workload-listener.ts";
import { openShellWorkloadIdentity } from "../../apps/controller/src/drivers/sandbox/openshell/workload-identity.ts";
import {
  supervisorName,
  workloadNames,
  workloadPair,
  type Pair,
} from "../../apps/controller/src/drivers/sandbox/openshell/workload-pods.ts";
import { PostgresPlatformState, postgresAgentWorkloads } from "../../packages/occ/src/index.ts";
import { availablePort } from "../helpers/available-port.ts";
import { certificateAuthority, signedLeaf } from "../helpers/certificates.ts";
import { startKubernetesSdkApi } from "../helpers/kubernetes-sdk-api.ts";
import { openShellSandbox } from "../helpers/openshell-sandbox.mjs";
import {
  createPostgresAgentApp,
  ensurePostgresAgentBootstrap,
} from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";

const profile = {
  host: "occ.test",
  port: 443,
  trustDomain: "agents.test",
  gatewayId: "openshell",
  supervisorImage: "supervisor",
  workloadImage: "agent",
};

function livePod(pair: Pair, role: "workload" | "supervisor") {
  const { workspace, sandbox } = workloadNames(pair, profile);
  const worker = role === "workload";
  const name = worker ? sandbox : supervisorName(pair.sandboxId);
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      namespace: workspace,
      name,
      resourceVersion: "1",
      uid: worker ? pair.workloadUid : pair.supervisorUid,
      ownerReferences: [
        {
          apiVersion: "agents.x-k8s.io/v1beta1",
          kind: "Sandbox",
          name: sandbox,
          uid: pair.sandboxUid,
          controller: worker,
        },
      ],
      labels: {
        "openshell.ai/boundary-pair": pair.sandboxId,
        "openshell.ai/boundary-role": role,
        ...(worker
          ? { "openclaw.dev/agent": pair.agentId, "openclaw.dev/namespace": pair.namespaceId }
          : {}),
      },
    },
    status: { phase: "Running" },
    spec: {
      serviceAccountName: "openshell-sandbox",
      automountServiceAccountToken: false,
      nodeName: pair.nodeName,
      volumes: worker
        ? []
        : [
            { name: "socket", csi: { driver: "csi.spiffe.io", readOnly: true } },
            {
              name: "token",
              projected: {
                sources: [
                  { serviceAccountToken: { path: "token", audience: "openshell-gateway" } },
                ],
              },
            },
          ],
      containers: [
        {
          name: worker ? "agent" : "supervisor",
          image: worker ? profile.workloadImage : profile.supervisorImage,
          securityContext: {
            runAsNonRoot: true,
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: !worker,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: worker
            ? []
            : [{ name: "socket", mountPath: "/spiffe-workload-api", readOnly: true }],
        },
      ],
    },
  };
}

test(
  "OCC checks the current pods and the Agent's grant on each mTLS read",
  requiresPostgres,
  async (t) => {
    const directory = await temporaryDirectory(t, "occ-workload-");
    const ca = await certificateAuthority(directory, { caName: "test issuer" });
    const root = await readFile(ca.caPath);
    await copyFile(ca.caPath, join(directory, "bundle.pem"));
    await signedLeaf(directory, ca, {
      name: "tls",
      commonName: profile.host,
      subjectAltName: "DNS:occ.test",
    });
    const pods = new Map<string, ReturnType<typeof livePod>>();
    const objects = new Map<string, object>();
    let enrolling: Pair | undefined;
    let unavailable = false;
    const api = await startKubernetesSdkApi(t, {
      name: "occ-workload",
      respond: async ({ method, pathname, searchParams, body }) => {
        assert.equal(searchParams.has("resourceVersion"), false);
        const pod = pods.get(pathname);
        if (enrolling && pod && method === "PATCH") {
          // Issuance can start as soon as this patch lands. Stop must already
          // be able to retire the pending pair, and no stale patch may succeed.
          assert.deepEqual(await registry.assignment(enrolling.spiffeId, "pending"), enrolling);
          assert.equal(pod.metadata.uid, enrolling.supervisorUid);
          assert.deepEqual(body, [
            { op: "test", path: "/metadata/uid", value: pod.metadata.uid },
            { op: "test", path: "/metadata/resourceVersion", value: pod.metadata.resourceVersion },
            {
              op: "add",
              path: "/metadata/labels/openclaw.dev~1workload-uid",
              value: enrolling.workloadUid,
            },
          ]);
          Object.assign(pod.metadata.labels, {
            "openclaw.dev/workload-uid": enrolling.workloadUid,
          });
          return { body: pod };
        }
        assert.equal(method, "GET");
        const object = objects.get(pathname);
        if (object) {
          assert.ok(enrolling, "OCC only needs pod GETs to authorize a read");
          return { body: object };
        }
        if (!pod) {
          return { status: 404, body: {} };
        }
        return unavailable ? { status: 403, body: {} } : { body: pod };
      },
    });
    const { backend, sandboxDriver, driverConfigurations } = openShellSandbox(t);
    const identity = await openShellWorkloadIdentity(
      profile,
      sandboxDriver.id,
      api.authentication,
      backend.client,
    );
    const login = { label: "workload", authSecret: randomUUID() };
    await ensurePostgresAgentBootstrap(t, login);
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    t.after(() => pool.end());
    const installation = await new PostgresPlatformState(pool).loadInstallation();
    assert.ok(installation);
    const port = await availablePort();
    const workloadListener = await createWorkloadListener(
      { ...identity, listener: { port, tlsDirectory: directory } },
      pool,
      installation.id,
      "127.0.0.1",
    );
    const { inject, deployAgent, app, state } = await createPostgresAgentApp(t, {
      ...login,
      sandboxDriver,
      controllerOptions: { driverConfigurations },
      requestAudit: true,
      appOptions: { workloadListener },
    });
    const { agent, namespace, revision } = await deployAgent("workload");
    await state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, undefined, revision.id),
    );
    const scope = {
      agentId: agent.id,
      namespaceId: namespace.id,
      revisionId: revision.id,
      principalId: agent.servicePrincipalId,
    };
    const { workspace, tenant, sandbox, target } = workloadNames(scope, profile);
    const registry = postgresAgentWorkloads(pool, sandboxDriver.id);
    const base = `/namespaces/${namespace.id}`;
    const path = `${base}/agents/${agent.id}`;
    const sandboxId = randomUUID();
    const labels = {
      "openclaw.dev/namespace": namespace.id,
      "openclaw.dev/agent": agent.id,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/service-principal": scope.principalId,
    };
    const deployment = {
      immutable: true,
      metadata: {
        namespace: tenant,
        name: target,
        uid: randomUUID(),
        labels: { ...labels, "app.kubernetes.io/managed-by": "openclaw-enterprise" },
        annotations: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k + "-id", v])),
      },
      data: { sandboxId },
    };
    const group = "/apis/agents.x-k8s.io/v1beta1";
    objects.set("/api/v1", {
      resources: [{ kind: "ConfigMap", name: "configmaps", namespaced: true }],
    });
    objects.set(group, { resources: [{ kind: "Sandbox", name: "sandboxes", namespaced: true }] });
    objects.set(`/api/v1/namespaces/${tenant}/configmaps/${target}`, deployment);

    function replace(nodeName: string, generation: string) {
      const workloadUid = randomUUID();
      const supervisorUid = randomUUID();
      const runtime = {
        metadata: {
          namespace: workspace,
          name: sandbox,
          uid: randomUUID(),
          resourceVersion: "2",
          labels: {
            "openshell.ai/sandbox-id": sandboxId,
            "openshell.ai/sandbox-name": sandbox,
            "openshell.ai/sandbox-workspace": tenant,
            "openshell.ai/gateway-id": profile.gatewayId,
          },
          annotations: {
            "openshell.ai/sandbox-runtime-workload-uid": workloadUid,
            "openshell.ai/sandbox-runtime-supervisor-uid": supervisorUid,
            "openshell.ai/sandbox-runtime-generation": generation,
            "openshell.ai/sandbox-runtime-control-generation": "stale",
          },
        },
      };
      const current = () => workloadPair(scope, profile, deployment, runtime, nodeName);
      assert.equal(current(), undefined);
      runtime.metadata.annotations["openshell.ai/sandbox-runtime-control-generation"] = generation;
      objects.set(`${group}/namespaces/${workspace}/sandboxes/${sandbox}`, runtime);
      const pair = current();
      assert.ok(pair);
      assert.equal(
        pair.spiffeId,
        `spiffe://agents.test/ns/${workspace}/agent-pod/${workloadUid}/via/${supervisorUid}`,
      );
      pods.clear();
      for (const role of ["workload", "supervisor"] as const) {
        const pod = livePod(pair, role);
        pods.set(`/api/v1/namespaces/${workspace}/pods/${pod.metadata.name}`, pod);
      }
      return pair;
    }

    async function enroll(pair: Pair) {
      enrolling = pair;
      const stop = new AbortController();
      const worker = identity.reconcile(pool, stop.signal, () => {});
      try {
        await waitFor("the supervisor's enrollment label", () =>
          [...pods.values()].find(
            (p) => Reflect.get(p.metadata.labels, "openclaw.dev/workload-uid") === pair.workloadUid,
          ),
        );
      } finally {
        stop.abort();
        await worker;
        enrolling = undefined;
      }
    }

    async function connect(san: string, issuer = ca) {
      const { key, cert } = await signedLeaf(directory, issuer, {
        name: "client",
        commonName: "client",
        subjectAltName: san,
        usage: "serverAuth,clientAuth",
      });
      const client = new Agent({
        ca: root,
        key,
        cert,
        keepAlive: true,
        maxSockets: 1,
        maxCachedSessions: 0,
      });
      t.after(() => client.destroy());
      let connection: unknown;
      return async (status: number, url = path, headers: Record<string, string> = {}) => {
        const request = get({
          host: "127.0.0.1",
          port,
          servername: profile.host,
          headers: { host: profile.host, ...headers },
          path: url,
          agent: client,
        });
        const [response] = await once(request, "response");
        const data = await json(response);
        assert.equal(response.statusCode, status, JSON.stringify(data));
        assert.ok(request.socket);
        if (connection) {
          assert.equal(request.reusedSocket, true);
          assert.equal(request.socket, connection);
        }
        connection = request.socket;
        return {
          ...(data as { data: unknown; meta: { requestId: string } }),
          socket: request.socket,
          connection: response.headers.connection,
        };
      };
    }

    // Only the installed Codex test has a supervisor that can report readiness.
    const first = replace("node-1", "a".repeat(64));
    const read = await connect(`URI:${first.spiffeId}`);
    await enroll(first);
    const pending = await read(401);
    const deadline = () => new Date(Date.now() + 15_000);
    assert.equal(await registry.activate(first.spiffeId, new Date(0)), false);
    assert.equal(await registry.activate(first.spiffeId, deadline()), true);
    await read(403);
    const role = await inject("POST", base + "/iam/roles", {
      name: "Agent reader",
      permissions: [{ action: "read", resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const sibling = await inject("POST", base + "/agents", {
      name: "Other Agent",
      configurationId: agent.configurationId,
      executionMode: "dedicated",
      harnessAuth: { method: "runtime" },
    });
    assert.equal(sibling.statusCode, 201, sibling.body);
    // Deliberately grant more than the private listener is allowed to serve.
    for (const resourceId of [agent.id, sibling.json().data.id]) {
      const binding = await inject("POST", base + "/iam/access-bindings", {
        subjectKind: "identity",
        subjectId: scope.principalId,
        roleId: role.json().data.id,
        resourceKind: "agent",
        resourceId,
      });
      assert.equal(binding.statusCode, 201, binding.body);
    }
    const result = await read(200);
    assert.deepEqual(result.data, (await inject("GET", path)).json().data);
    await read(403, `${base}/agents/${sibling.json().data.id}`);
    for (const header of [
      "authorization",
      "cookie",
      "x-api-key",
      "x-forwarded-client-cert",
      "client-cert",
    ]) {
      await read(401, path, { [header]: "conflict" });
    }
    const ambiguous = await connect(`URI:${first.spiffeId},URI:spiffe://other.test/workload`);
    await ambiguous(401);
    const renewed = await connect(`URI:${first.spiffeId}`);
    await renewed(200);
    assert.equal(
      (await app.inject({ method: "GET", url: path, headers: { "client-cert": first.spiffeId } }))
        .statusCode,
      401,
    );

    // Kubernetes can record a deletion long before the worker or the TCP peer sees it.
    for (const [key, pod] of [...pods]) {
      Object.assign(pod.metadata, { deletionTimestamp: new Date().toISOString() });
      await read(401);
      Reflect.deleteProperty(pod.metadata, "deletionTimestamp");
      pods.delete(key);
      await read(401);
      pods.set(key, pod);
    }
    unavailable = true;
    await read(503);
    unavailable = false;
    await read(200);
    const successor = replace("node-2", randomUUID());
    await read(401);
    await enroll(successor);
    assert.equal(await registry.activate(successor.spiffeId, deadline()), true);
    const fresh = await connect(`URI:${successor.spiffeId}`);
    await fresh(200);
    await read(401);
    const secondIssuer = await certificateAuthority(await temporaryDirectory(t, "occ-root-"), {
      caName: "next issuer",
    });
    // Withdrawal must also affect a connection authenticated by the previous issuer.
    await copyFile(secondIssuer.caPath, join(directory, "bundle.pem"));
    await waitFor("OCC to withdraw the old root", () => fresh(401), {
      retryErrors: true,
      intervalMs: 500,
    });
    const rotated = await connect(`URI:${successor.spiffeId}`, secondIssuer);
    await rotated(200);
    const stop = await inject("POST", path + "/stop");
    assert.equal(stop.statusCode, 202, stop.body);
    const states = await pool.query(
      "SELECT state FROM occ.agent_workload_assignments WHERE agent_id = $1",
      [agent.id],
    );
    assert.deepEqual(states.rows, [{ state: "retired" }, { state: "retired" }]);
    assert.equal(await registry.activate(successor.spiffeId, deadline()), false);
    await rotated(401);
    const audit = async (requestId: string) =>
      (
        await pool.query(
          `
    SELECT actor_id, details->'actorWorkload' AS workload FROM occ.audit_events
    WHERE action='openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId'=$1`,
          [requestId],
        )
      ).rows[0];
    assert.deepEqual(await audit(pending.meta.requestId), {
      actor_id: "unresolved",
      workload: null,
    });
    assert.deepEqual(await audit(result.meta.requestId), {
      actor_id: scope.principalId,
      workload: {
        agentId: agent.id,
        revisionId: revision.id,
        spiffeId: first.spiffeId,
        workloadUid: first.workloadUid,
        supervisorUid: first.supervisorUid,
      },
    });

    // Hold admission in PostgreSQL until shutdown has closed the idle socket.
    // The in-flight response must finish without another two minutes of keep-alive.
    const idle = (await fresh(401)).socket;
    const held = await pool.connect();
    const draining = rotated(401);
    let closing;
    try {
      await waitUntil("OCC to queue the workload read", () => pool.waitingCount === 1);
      const idleClosed = once(idle, "close", { signal: AbortSignal.timeout(5_000) });
      closing = app.close();
      await idleClosed;
    } finally {
      held.release();
    }
    const drained = await draining;
    assert.equal(drained.connection, "close");
    await closing;
  },
);
