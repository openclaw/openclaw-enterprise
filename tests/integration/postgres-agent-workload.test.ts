import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
  X509Certificate,
} from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { Agent, request } from "node:https";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import pg from "pg";

import { createWorkloadListener } from "../../apps/controller/src/admission/workload-listener.ts";
import { agentWorkloadSettings } from "../../apps/controller/src/composition/agent-workload.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type {
  AgentWorkloadEvidence,
  AgentWorkloadIdentity,
} from "../../packages/contracts/src/index.ts";
import { PostgresPlatformState, postgresAgentWorkloads } from "../../packages/occ/src/index.ts";
import { availablePort } from "../helpers/available-port.ts";
import { certificateAuthority, signedLeaf } from "../helpers/certificates.ts";
import {
  createPostgresAgentApp,
  ensurePostgresAgentBootstrap,
} from "../helpers/postgres-agent-app.mjs";
import { createBackendWorkerDrivers } from "../helpers/postgres-backend-runtime.mjs";
import { databaseUrl, requiresPostgres, testPool } from "../helpers/postgres-database.mjs";
import {
  createProviderSandboxDriver,
  createRuntimeLogComputeDriver,
} from "../helpers/runtime-logs.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";

const host = "occ.test";
const origin = `https://${host}`;
const trustDomain = "agents.test";
const spiffe = (name: string) => `spiffe://${trustDomain}/${name}`;
const brokerSpiffeId = spiffe("broker");
const providerSpiffeId = spiffe("provider");
const now = () => Math.floor(Date.now() / 1000);
const pair = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
type Headers = Record<string, string>;

function signedJwt(
  key: KeyObject,
  header: Record<string, string>,
  claims: Record<string, unknown>,
) {
  const input = [{ alg: "ES256", ...header }, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return input + "." + signature.toString("base64url");
}

async function fixture(t: TestContext, owner: "compute" | "sandbox") {
  const login = { label: "workload", authSecret: randomUUID() };
  await ensurePostgresAgentBootstrap(t, login);
  const pool = testPool(t, {
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 1000,
  });
  const state = new PostgresPlatformState(pool);
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const installationId = installation.id;
  const registry = postgresAgentWorkloads(pool, installationId);
  const directory = await temporaryDirectory(t, "occ-workload-");
  const ca = await certificateAuthority(directory, { caName: "test issuer" });
  const root = await readFile(ca.caPath);
  await signedLeaf(directory, ca, { name: "tls", commonName: host, subjectAltName: "DNS:" + host });
  const keys = pair();
  const jwtKey = { ...keys.publicKey.export({ format: "jwk" }), kid: "issuer", use: "jwt-svid" };
  const bundle = (includeRoot: boolean) =>
    writeFile(
      join(directory, "bundle.json"),
      JSON.stringify({
        keys: [
          jwtKey,
          ...(includeRoot
            ? [{ use: "x509-svid", x5c: [new X509Certificate(root).raw.toString("base64")] }]
            : []),
        ],
      }),
    );
  await bundle(true);
  const signer = pair().privateKey;
  await writeFile(join(directory, "access.key"), signer.export({ format: "pem", type: "pkcs8" }));

  function proof(evidence: AgentWorkloadEvidence, changes: Record<string, unknown> = {}) {
    const claims = {
      sub: evidence.workloadSpiffeId,
      aud: [origin + "/oauth/token?assignment_id=" + evidence.assignmentId],
      exp: now() + 180,
      ...changes,
    };
    return signedJwt(keys.privateKey, { kid: "issuer" }, claims);
  }

  function resign(token: string, changes: Record<string, unknown>) {
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    return signedJwt(signer, { typ: "at+jwt" }, { ...claims, ...changes });
  }

  const executions = new Map<string, AgentWorkloadEvidence>();
  const workloadIdentity: AgentWorkloadIdentity = {
    async verifyExecution({ revision, installationId }) {
      assert.equal(installationId, installation.id);
      return executions.get(revision.id);
    },
  };
  const sandboxDriver =
    owner === "sandbox"
      ? { ...createProviderSandboxDriver({ id: "workload-sandbox" }).driver, workloadIdentity }
      : undefined;
  const compute = {
    ...createRuntimeLogComputeDriver({ id: "workload-pg-compute" }),
    ...(owner === "compute" && { workloadIdentity }),
  };
  const drivers = createBackendWorkerDrivers(compute, []);
  if (sandboxDriver) {
    drivers.installation.drivers.sandbox = {
      id: sandboxDriver.id,
      implementation: sandboxDriver.implementation,
    };
  }
  const profile = { origin, trustDomain, trustedBrokers: [brokerSpiffeId] };
  const worker = createControllerWorker({
    pool: new pg.Pool({ connectionString: databaseUrl }),
    drivers: {
      ...drivers,
      sandboxDriver,
      agentWorkload: agentWorkloadSettings(
        JSON.stringify(profile),
        "worker",
        compute,
        sandboxDriver,
      ),
    },
    mode: "development",
    pollIntervalMs: 30,
    emit() {},
  });
  t.after(() => worker.stop());

  async function replica(requireBinding = true, trustedBrokers = profile.trustedBrokers) {
    const port = await availablePort();
    const settings = agentWorkloadSettings(
      JSON.stringify({
        ...profile,
        requireBinding,
        trustedBrokers,
        listenPort: port,
        tlsDirectory: directory,
      }),
      "api",
      compute,
      sandboxDriver,
    );
    const workloadListener = await createWorkloadListener(
      settings,
      pool,
      state,
      installationId,
      "127.0.0.1",
    );
    const app = await createPostgresAgentApp(t, {
      ...login,
      sandboxDriver,
      controllerOptions: { recordOperations: true },
      requestAudit: true,
      appOptions: { workloadListener },
    });
    return { ...app, port };
  }
  const api = await replica();
  await worker.start();

  async function deploy(
    name: string,
    delegates: Pick<AgentWorkloadEvidence, "proxySpiffeId" | "brokerSpiffeId"> = {},
  ) {
    const { agent, namespace, revision } = await api.deployAgent(name);
    const evidence = {
      instanceId: randomUUID(),
      assignmentId: randomUUID(),
      workloadSpiffeId: spiffe(agent.id),
      providerSpiffeId,
      ...delegates,
    };
    const base = `/namespaces/${namespace.id}`;
    const path = base + "/agents/" + agent.id;
    const role = await api.inject("POST", base + "/iam/roles", {
      name: "Agent reader",
      permissions: [{ action: "read", resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201);
    async function grant() {
      const response = await api.inject("POST", base + "/iam/access-bindings", {
        subjectKind: "identity",
        subjectId: agent.servicePrincipalId,
        roleId: role.json().data.id,
        resourceKind: "agent",
        resourceId: agent.id,
      });
      assert.equal(response.statusCode, 201);
      return base + "/iam/access-bindings/" + response.json().data.id;
    }
    return { agent, namespace, revision, evidence, path, grant };
  }

  async function enroll(revisionId: string, evidence: AgentWorkloadEvidence) {
    executions.set(revisionId, evidence);
    return waitFor(
      "worker to enroll the admitted Agent revision",
      () => registry.active(evidence.assignmentId),
      15000,
    );
  }

  async function client(id?: string, issuer = ca) {
    const leaf = id
      ? await signedLeaf(directory, issuer, {
          name: randomUUID(),
          commonName: "peer",
          subjectAltName: "URI:" + id,
          usage: "serverAuth,clientAuth",
        })
      : undefined;
    const agent = new Agent({
      ca: root,
      cert: leaf?.cert,
      key: leaf?.key,
      keepAlive: true,
      maxSockets: 1,
      maxCachedSessions: 0,
    });
    t.after(() => agent.destroy());
    const forwarded: Headers = leaf
      ? { "client-cert": ":" + new X509Certificate(leaf.cert).raw.toString("base64") + ":" }
      : {};
    async function send(
      port: number,
      path: string,
      status: number,
      headers: Headers,
      body?: string,
    ) {
      const req = request({
        agent,
        host: "127.0.0.1",
        servername: host,
        port,
        path,
        method: body === undefined ? "GET" : "POST",
        headers: { host, ...headers },
      });
      req.end(body);
      const [response] = await once(req, "response");
      const data = await text(response);
      assert.equal(response.statusCode, status, `${req.method} ${path} expected ${status}`);
      return {
        result: data ? JSON.parse(data) : undefined,
        socket: req.socket,
        reused: req.reusedSocket,
      };
    }
    return {
      forwarded,
      async exchange(token: string, status = 200, headers: Headers = {}, port = api.port) {
        const form = new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          subject_token: token,
        });
        const { result } = await send(
          port,
          "/oauth/token",
          status,
          { "content-type": "application/x-www-form-urlencoded", ...headers },
          form.toString(),
        );
        if (status === 200) {
          assert.equal(result.token_type, "Bearer");
          assert.ok(result.expires_in > 0 && result.expires_in <= 180);
        }
        return result.access_token as string;
      },
      read(path: string, token: string, status = 200, port = api.port, headers: Headers = {}) {
        return send(port, path, status, { authorization: "Bearer " + token, ...headers });
      },
      async loseRetirementReply(id: string) {
        // Pause reads after sending the request, then break the connection after
        // commit. The provider cannot see the 204 and still owns the old route.
        const req = request({
          agent,
          host: "127.0.0.1",
          servername: host,
          port: api.port,
          method: "POST",
          path: `/workload-assignments/${id}/retire`,
          headers: { host },
        });
        let received = false;
        req.once("response", () => {
          received = true;
        });
        req.once("finish", () => req.socket!.pause());
        const disconnected = once(req, "error");
        req.end();
        try {
          await waitUntil("retirement to commit", async () => !(await registry.active(id)));
          assert.equal(received, false);
        } finally {
          req.destroy(new Error("Lost confirmation"));
          await disconnected;
        }
      },
      retire(id: string, status = 204, port = api.port) {
        return send(port, `/workload-assignments/${id}/retire`, status, {}, "");
      },
    };
  }
  return {
    api,
    replica,
    deploy,
    enroll,
    executions,
    registry,
    client,
    pool,
    proof,
    bundle,
    resign,
  };
}

test(
  "OCC checks current Agent grants and Restrictions for direct and certificate-bound access tokens",
  requiresPostgres,
  async (t) => {
    const { api, replica, deploy, enroll, executions, client, proof, pool, bundle, resign } =
      await fixture(t, "compute");
    const bearer = await replica(false);
    const a = await deploy("Direct");
    const anonymous = await client();
    const caller = await client(a.evidence.workloadSpiffeId);
    const jwt = proof(a.evidence);
    await caller.exchange(jwt, 400);
    await enroll(a.revision.id, a.evidence);
    const token = await caller.exchange(jwt);
    const denied = await caller.read(a.path, token, 403);
    const grant = await a.grant();
    const allowed = await caller.read(a.path, token);
    // Exhaust only the listener's pool. An existing connection cannot reuse a
    // positive assignment lookup when the authoritative database is unavailable.
    const occupied = await Promise.all([pool.connect(), pool.connect()]);
    try {
      await caller.read(a.path, token, 503);
    } finally {
      for (const connection of occupied) {
        connection.release();
      }
    }
    assert.equal(allowed.result.data.activeRevisionId, a.revision.id);
    for (const { result } of [allowed, denied]) {
      const audit = await waitFor(
        "attributed API audit",
        async () =>
          (
            await pool.query(
              `SELECT actor_id,resource_id,details FROM occ.audit_events
        WHERE action='openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId'=$1`,
              [result.meta.requestId],
            )
          ).rows[0],
      );
      assert.equal(audit.actor_id, a.agent.servicePrincipalId);
      assert.equal(audit.resource_id, a.agent.id);
      assert.equal(audit.details.operationId, "getAgent");
      assert.equal(audit.details.statusCode, result === allowed.result ? 200 : 403);
      assert.deepEqual(audit.details.actorWorkload, {
        agentId: a.agent.id,
        revisionId: a.revision.id,
        assignmentId: a.evidence.assignmentId,
        spiffeId: a.evidence.workloadSpiffeId,
        callerSpiffeId: a.evidence.workloadSpiffeId,
      });
      assert.ok(!JSON.stringify(audit).includes(token));
    }
    assert.equal((await api.inject("DELETE", grant)).statusCode, 204);
    await caller.read(a.path, token, 403);
    await a.grant();

    // Only exchange depends on current provider evidence.
    executions.delete(a.revision.id);
    await caller.exchange(jwt, 400);
    await caller.read(a.path, token);
    executions.set(a.revision.id, a.evidence);
    await caller.read(a.path + "/logs", token, 404);
    await caller.read(a.path, jwt, 401);
    await caller.read(a.path, token + "junk", 401);
    // A valid OCC signature cannot repair a wrong audience, Installation, principal or expiry.
    for (const change of [
      { aud: "https://elsewhere.test" },
      { installation_id: "ins_" + randomUUID() },
      { sub: "sp_" + randomUUID() },
      { exp: now() - 1 },
    ]) {
      await caller.read(a.path, resign(token, change), 401);
    }
    await caller.read(a.path, token, 401, api.port, { cookie: "session=other" });
    assert.equal(
      (
        await api.app.inject({
          method: "GET",
          url: a.path,
          headers: { authorization: "Bearer " + token },
        })
      ).statusCode,
      401,
    );
    for (const bad of [
      jwt + "junk",
      proof(a.evidence, { exp: 0 }),
      proof(a.evidence, {
        aud: [origin + "/oauth/token?assignment_id=" + a.evidence.assignmentId, "other"],
      }),
      proof(a.evidence, { sub: spiffe("other") }),
      proof(a.evidence, {
        aud: "https://other.test/oauth/token?assignment_id=" + a.evidence.assignmentId,
      }),
    ]) {
      await caller.exchange(bad, 400);
    }
    await assert.rejects(anonymous.read(a.path, token, 200, api.port, caller.forwarded), {
      code: "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
    });
    await anonymous.exchange(jwt, 400, caller.forwarded, bearer.port);
    const unbound = await anonymous.exchange(jwt, 200, {}, bearer.port);
    await anonymous.read(a.path, unbound, 200, bearer.port);
    const otherCA = await certificateAuthority(await temporaryDirectory(t, "occ-untrusted-"), {
      caName: "untrusted issuer",
    });
    const untrusted = await client(a.evidence.workloadSpiffeId, otherCA);
    await assert.rejects(untrusted.read(a.path, unbound, 200, bearer.port), { code: "ECONNRESET" });
    await caller.read(a.path, unbound, 401);
    await anonymous.read(a.path, token, 401, bearer.port);

    const rotated = await client(a.evidence.workloadSpiffeId);
    await rotated.read(a.path, token, 401, api.port, caller.forwarded);
    const renewed = await rotated.exchange(jwt);
    const warm = await rotated.read(a.path, renewed);
    const restriction = "restriction-" + randomUUID();
    await pool.query(
      `INSERT INTO occ.iam_restrictions (id, namespace_id,action, resource_kind,resource_id,effect)
    VALUES ($1,$2,'read','agent',$3,'deny')`,
      [restriction, a.namespace.id, a.agent.id],
    );
    await caller.read(a.path, token, 403);
    await bundle(false);
    const cold = await waitFor(
      "OCC to withdraw the client CA",
      () => rotated.read(a.path, renewed, 401),
      { retryErrors: true, intervalMs: 500 },
    );
    assert.ok(cold.socket === warm.socket);
    assert.equal((await api.inject("POST", a.path + "/stop")).statusCode, 202);
    await anonymous.read(a.path, unbound, 401, bearer.port);
  },
);

test(
  "OCC retires one Agent on a shared connection and preserves both grants across proxy handoff",
  requiresPostgres,
  async (t) => {
    const { api, replica, deploy, enroll, registry, client, proof, pool } = await fixture(
      t,
      "sandbox",
    );
    const other = await replica(true, []);
    const unbound = await replica(false);
    const proxySpiffeId = spiffe("proxy-1");
    const a = await deploy("A", { proxySpiffeId, brokerSpiffeId });
    const b = await deploy("B", { proxySpiffeId });
    await Promise.all([enroll(a.revision.id, a.evidence), enroll(b.revision.id, b.evidence)]);
    await a.grant();
    await b.grant();
    const proxy = await client(proxySpiffeId);
    const broker = await client(brokerSpiffeId);
    const provider = await client(providerSpiffeId);
    const successor = await client(spiffe("proxy-2"));
    const first = a.evidence.assignmentId;
    const jwt = proof(a.evidence);
    await proxy.exchange(jwt, 400);
    await provider.exchange(jwt, 400, proxy.forwarded);
    await broker.exchange(jwt, 400, successor.forwarded);
    await broker.exchange(jwt, 400, proxy.forwarded, other.port);
    // Disabling token binding does not waive proxy or broker authentication at exchange.
    const anonymous = await client();
    await anonymous.exchange(jwt, 400, {}, unbound.port);
    const plain = await broker.exchange(jwt, 200, {}, unbound.port);
    await anonymous.read(a.path, plain, 200, unbound.port);
    await proxy.read(a.path, plain, 401);
    // A signed proof for B cannot request A's assignment, even on the same proxy.
    await broker.exchange(proof({ ...b.evidence, assignmentId: first }), 400, proxy.forwarded);
    const aToken = await broker.exchange(jwt, 200, proxy.forwarded);
    const bToken = await proxy.exchange(proof(b.evidence));
    await broker.read(a.path, aToken, 401, api.port, proxy.forwarded);
    await proxy.read(b.path, aToken, 403);
    await proxy.read(a.path, bToken, 403);
    const before = await proxy.read(a.path, aToken);
    assert.ok((await proxy.read(b.path, bToken)).socket === before.socket);
    await proxy.read(a.path, aToken, 200, other.port);
    await proxy.retire(first, 403);
    await provider.loseRetirementReply(first);
    const rejected = await proxy.read(a.path, aToken, 401);
    await anonymous.read(a.path, plain, 401, unbound.port);
    assert.ok(rejected.reused);
    assert.ok(rejected.socket === before.socket);
    assert.ok((await proxy.read(b.path, bToken)).socket === before.socket);
    assert.ok(JSON.parse(Buffer.from(aToken.split(".")[1]!, "base64url").toString()).exp > now());
    await proxy.read(a.path, aToken, 401, other.port);
    await broker.exchange(jwt, 400, proxy.forwarded);
    const next = { ...a.evidence, assignmentId: randomUUID(), proxySpiffeId: spiffe("proxy-2") };
    const fresh = proof(next);
    await broker.exchange(fresh, 400, successor.forwarded);
    await provider.retire(first, 204, other.port);
    await enroll(a.revision.id, next);
    await provider.retire(first);
    await broker.exchange(jwt, 400, successor.forwarded);
    await broker.exchange(fresh, 400, proxy.forwarded);
    const newToken = await broker.exchange(fresh, 200, successor.forwarded);
    await proxy.read(a.path, newToken, 401, api.port, successor.forwarded);
    assert.equal(
      (await successor.read(a.path, newToken)).result.data.activeRevisionId,
      a.revision.id,
    );
    assert.equal(
      (await registry.active(next.assignmentId))?.principalId,
      a.agent.servicePrincipalId,
    );
    await assert.rejects(
      pool.query("UPDATE occ.agent_workload_assignments SET retired=false WHERE id=$1", [first]),
      /retired/,
    );
    await proxy.read(b.path, bToken);
  },
);
