import assert from "node:assert/strict";
import type {
  CreateAgentBody,
  CreateConfigurationBody,
} from "../../packages/contracts/src/api/common.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { verifyGatewayVersionNotice } from "./gateway-import-version-notice.ts";

const execute = promisify(execFile);
interface VersionProof {
  readonly occ: string;
  readonly root: string;
  readonly relativeTmpdir?: string;
  readonly archive: string;
  readonly namespaceId: string;
  readonly url: string;
  readonly keyPath: string;
  readonly verifierPath: string;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly inventory: () => Promise<unknown>;
  readonly assertCleanup: () => Promise<void>;
}

interface VersionRefusalProof extends VersionProof {
  readonly kubectl: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly tenantNamespace: string;
  readonly platformNamespace: string;
}

// Creates only an ordinary draft in the test Namespace. Do not deploy it, call
// a model, change a grant, or select an Agent from an inventory listing.
export async function verifyGatewayVersionStopProgress(
  options: VersionRefusalProof,
): Promise<void> {
  assert.equal(new URL(options.url).hostname, "127.0.0.1");
  const key = JSON.parse(await readFile(options.keyPath, "utf8")).data.key;
  const base = options.url + "/namespaces/" + options.namespaceId;
  const api = (method: string, path: string, body?: object) =>
    fetch(base + path, {
      method,
      redirect: "error",
      headers: {
        "x-api-key": key,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
  const create = async (path: string, body: object, prefix: RegExp) => {
    const response = await api("POST", path, body);
    assert.equal(response.status, 201, "create owned lifecycle fixture");
    const id = (await response.json()).data?.id;
    assert.ok(typeof id === "string" && prefix.test(id), "owned fixture id");
    return id;
  };
  const configurationId = await create(
    "/configurations",
    { kind: "agent", values: {} } satisfies CreateConfigurationBody,
    /^cfg_[a-zA-Z0-9_-]+$/u,
  );
  try {
    const name = "version-stop-" + randomUUID();
    const id = await create(
      "/agents",
      { name, executionMode: "dedicated", configurationId } satisfies CreateAgentBody,
      /^agt_[a-zA-Z0-9_-]+$/u,
    );
    try {
      await verifyVersionQueue(options, {
        id,
        stop: async () => {
          const reply = await api("POST", "/agents/" + id + "/stop");
          assert.equal(reply.status, 202);
          const data = (await reply.json()).data;
          assert.ok(
            data?.id === id && data.desiredRuntimeState === "stopped",
            "ordinary Stop admission",
          );
        },
      });
    } finally {
      assert.equal((await api("DELETE", "/agents/" + id)).status, 202);
      const until = Date.now() + 90000;
      for (;;) {
        const reply = await api("GET", "/agents/" + id);
        if (reply.status === 404) {
          break;
        }
        assert.ok(reply.status === 200 && Date.now() < until, "owned Agent cleanup");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  } finally {
    assert.equal((await api("DELETE", "/configurations/" + configurationId)).status, 204);
  }
}

/** Mutate only the caller's owned disposable installation, restoring it after each refusal. */
export async function verifyGatewayVersionRefusals(options: VersionRefusalProof): Promise<void> {
  return verifyVersionQueue(options);
}

async function versionProofHandles(options: VersionRefusalProof) {
  assert.equal(new URL(options.url).hostname, "127.0.0.1");
  const kube = (...args: string[]) =>
    execute("kubectl", [...options.kubectl, ...args], {
      env: options.environment,
      timeout: 130_000,
      maxBuffer: 1024 * 1024,
    });
  const decode = (value: string) => {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error("Version proof received invalid JSON");
    }
  };
  const object = async (...args: string[]) => decode((await kube(...args, "-o", "json")).stdout);
  const tenant = await object("get", "namespace", options.tenantNamespace);
  assert.equal(tenant.metadata.labels["openclaw.dev/namespace"], options.namespaceId);
  const selector =
    "app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/instance=openclaw-enterprise,app.kubernetes.io/component=worker";
  const workers = await object(
    "-n",
    options.platformNamespace,
    "get",
    "deployments",
    "-l",
    selector,
  );
  assert.equal(workers.items.length, 1);
  const worker = workers.items[0];
  assert.ok(
    worker.metadata.name === "openclaw-enterprise-worker" &&
      worker.metadata.namespace === options.platformNamespace &&
      worker.metadata.labels["app.kubernetes.io/instance"] === "openclaw-enterprise" &&
      worker.metadata.labels["app.kubernetes.io/managed-by"] === "Helm" &&
      worker.metadata.annotations["meta.helm.sh/release-name"] === "openclaw-enterprise" &&
      worker.metadata.annotations["meta.helm.sh/release-namespace"] === options.platformNamespace &&
      worker.spec.template.spec.serviceAccountName === "openclaw-enterprise-worker" &&
      worker.spec.replicas === 1,
    "version proof worker ownership",
  );
  const workerArgs = ["-n", options.platformNamespace, "deployment/" + worker.metadata.name];
  const scale = (from: number, to: number) =>
    kube(
      "patch",
      ...workerArgs,
      "--type=json",
      "-p",
      JSON.stringify([
        { op: "test", path: "/metadata/uid", value: worker.metadata.uid },
        { op: "test", path: "/spec/replicas", value: from },
        { op: "replace", path: "/spec/replicas", value: to },
      ]),
    );
  const key = JSON.parse(await readFile(options.keyPath, "utf8")).data.key;
  assert.equal(typeof key, "string");
  const path = options.url + "/namespaces/" + options.namespaceId + "/agents/import-version-checks";
  const request = async (requestId: string) => {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({ requestId, backupVersion: options.sourceVersion }),
      signal: AbortSignal.timeout(15_000),
    });
    return {
      status: response.status,
      body: decode(await response.text()) as {
        data?: { checkId?: string; status?: string; failure?: string };
        error?: { code?: string; message?: string };
      },
    };
  };
  const cli = (requestId: string) =>
    execute(
      options.occ,
      [
        "--namespace",
        options.namespaceId,
        "--url",
        options.url,
        "--timeout-seconds",
        "240",
        "-o",
        "json",
        "agent",
        "import",
        "--check-target-version",
        "--archive",
        options.archive,
        "--version-request-id",
        requestId,
      ],
      {
        ...(options.relativeTmpdir && { cwd: options.root }),
        env: {
          PATH: options.verifierPath,
          OCC_SERVICE_KEY_FILE: options.keyPath,
          ...(options.relativeTmpdir && { TMPDIR: options.relativeTmpdir }),
        },
        maxBuffer: 1024 * 1024,
        timeout: 260_000,
      },
    );
  const read = async (checkId: string) => {
    const response = await fetch(path + "/" + checkId, {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    return { status: response.status, data: decode(await response.text()).data };
  };
  return { kube, decode, object, selector, worker, workerArgs, scale, request, read, cli };
}

/** Real stock workflow: two different requests, never a successful inspection. */
export async function verifyUncommissionedGatewayVersion(
  options: VersionRefusalProof,
): Promise<void> {
  const { kube, workerArgs, request, read, cli } = await versionProofHandles(options);
  const before = await options.inventory();
  await options.assertCleanup();
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const requestId = "req_" + randomUUID();
    const refused = await cli(requestId).then(
      () => false,
      (error: unknown) => {
        const result = error as { code?: number; stdout?: string; stderr?: string };
        return (
          result.code !== undefined &&
          result.code !== 0 &&
          result.stdout === "" &&
          typeof result.stderr === "string" &&
          result.stderr.includes("independently verified admission commissioning") &&
          result.stderr.includes("No archive was uploaded or imported")
        );
      },
    );
    assert.ok(refused, "CLI must give the commissioning remedy without claiming a comparison");
    const replay = await request(requestId);
    const terminal = replay.body.data;
    assert.ok(
      replay.status === 202 &&
        terminal?.status === "failed" &&
        terminal.failure === "commissioning" &&
        typeof terminal.checkId === "string" &&
        /^ivc_[a-f0-9]{64}$/u.test(terminal.checkId) &&
        Object.keys(terminal).sort().join(",") === "backupVersion,checkId,expiresAt,failure,status",
      "bounded commissioning refusal",
    );
    const status = await read(terminal.checkId);
    assert.ok(
      status.status === 200 && isDeepStrictEqual(status.data, terminal),
      "authorized commissioning GET and replay agree",
    );
    if (i === 0) {
      await verifyGatewayVersionNotice(options, requestId, terminal.checkId);
    }
    ids.push(terminal.checkId);
  }
  assert.equal(new Set(ids).size, 2, "refusal releases the active slot");
  // Only a boolean leaves the owned worker. Empty inventory alone is not proof
  // that a Job was never dispatched and then cleaned up.
  const program = `const {createRequire}=await import("node:module");
const {resolve}=await import("node:path");
const pg=createRequire(resolve("apps/controller/package.json"))("pg");
const db=new pg.Client({connectionString:process.env.OCC_DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:2000});
try {await db.connect();const [ns,...checks]=process.argv.slice(1);
const result=await db.query("SELECT count(*)=2 AND bool_and(w.state='failed_permanent' AND w.reason_code='GATEWAY_VERSION_COMMISSIONING_REQUIRED' AND NOT w.gateway_version_started AND w.gateway_creation_resolved AND w.gateway_creation_receipt IS NULL AND w.gateway_package_version IS NULL AND p.work_id IS NULL AND c.work_id IS NULL) AS refused FROM occ.controller_work w LEFT JOIN occ.gateway_version_placements p ON p.work_id=w.idempotency_key LEFT JOIN occ.gateway_version_continuations c ON c.work_id=w.idempotency_key WHERE w.namespace_id=$1 AND w.work_kind='gateway_version' AND w.idempotency_key=ANY($2::text[])",[ns,checks]);
if(result.rows[0]?.refused===true) process.stdout.write("not-dispatched"); else process.exitCode=2;
} catch {process.exitCode=1;} finally {await db.end().catch(()=>{process.exitCode=1;});}`;
  const observed = await kube(
    "exec",
    ...workerArgs,
    "-c",
    "worker",
    "--",
    "node",
    "--input-type=module",
    "-e",
    program,
    options.namespaceId,
    ...ids,
  );
  assert.ok(observed.stdout === "not-dispatched", "stock commissioning non-creation");
  await options.assertCleanup();
  assert.deepEqual(await options.inventory(), before);
}

async function verifyVersionQueue(
  options: VersionRefusalProof,
  lifecycle?: { id: string; stop(): Promise<void> },
): Promise<void> {
  assert.equal(options.sourceVersion, options.targetVersion);
  const { kube, decode, object, selector, worker, workerArgs, scale, request, cli } =
    await versionProofHandles(options);
  const before = await options.inventory();
  await options.assertCleanup();
  const firstId = "req_" + randomUUID();
  let firstCheckId: string | undefined;
  try {
    // Both requests must reach admission before a real worker can complete either.
    await scale(worker.spec.replicas, 0);
    await kube(
      "wait",
      "--for=delete",
      "pod",
      "-n",
      options.platformNamespace,
      "-l",
      selector,
      "--timeout=90s",
    );
    const first = await request(firstId);
    assert.equal(first.status, 202);
    assert.equal(first.body.data?.status, "pending");
    firstCheckId = first.body.data?.checkId;
    assert.ok(
      typeof firstCheckId === "string" && /^ivc_[0-9a-f]{64}$/u.test(firstCheckId),
      "version proof first identity",
    );
    const competing = await request("req_" + randomUUID());
    assert.equal(competing.status, 409);
    assert.ok(
      isDeepStrictEqual(competing.body.error, {
        code: "RESOURCE_CONFLICT",
        message:
          "A Gateway version check is already active in this Namespace. Wait for it to finish and retry.",
      }),
      "version proof active-check remedy",
    );
    assert.equal(JSON.stringify(competing.body).includes(first.body.data!.checkId!), false);
    assert.equal(JSON.stringify(competing.body).includes(firstId), false);
    await lifecycle?.stop();
  } finally {
    const current = await object("get", ...workerArgs);
    assert.equal(current.metadata.uid, worker.metadata.uid);
    if (current.spec.replicas === 0) {
      await scale(0, worker.spec.replicas);
    } else {
      assert.equal(current.spec.replicas, worker.spec.replicas);
    }
    await kube("rollout", "status", ...workerArgs, "--timeout=120s");
  }
  const report = decode((await cli(firstId)).stdout);
  assert.ok(
    report.versionMatch === true &&
      report.targetRuntimeVersion === options.targetVersion &&
      report.checkId === firstCheckId &&
      report.requestId === firstId,
    "version proof original request completion",
  );
  await options.assertCleanup();

  if (lifecycle) {
    // Both operations were admitted before restoring the same one-replica worker.
    // Require durable completion, not a Stop response or an assumed slow image.
    // The stock dev profile disables optional claim audit. Non-revision defer
    // still stages its explicit reconcile receipt after COMMIT. Its timestamp
    // is the durable work update time, not when the background writer delivers it.
    const program = `const {createRequire}=await import("node:module");
const {resolve}=await import("node:path");
const {setTimeout:wait}=await import("node:timers/promises");
const pg=createRequire(resolve("apps/controller/package.json"))("pg");
const client=new pg.Client({connectionString:process.env.OCC_DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:2000,query_timeout:3000});
try { await client.connect();
 const sql="SELECT EXISTS (SELECT FROM occ.controller_work v JOIN occ.controller_work s ON s.namespace_id=v.namespace_id JOIN occ.audit_events a ON a.namespace_id=v.namespace_id WHERE v.namespace_id=$1 AND v.idempotency_key=$2 AND v.work_kind='gateway_version' AND v.state='succeeded' AND s.agent_id=$3 AND s.work_kind='lifecycle' AND s.agent_target='stopped' AND s.state='succeeded' AND a.kind='mutation' AND a.action='reconcile' AND a.outcome='success' AND a.details->>'workId'=v.idempotency_key AND a.details->>'reasonCode'='GATEWAY_VERSION_OBSERVATION_DEFERRED' AND a.occurred_at<=s.completed_at AND s.completed_at<v.completed_at) AS proved";
 const until=Date.now()+15000;
 for (;;) {
   const result=await client.query(sql,process.argv.slice(1));
   if(result.rows[0]?.proved===true) {process.stdout.write("progress"); break;}
   if(Date.now()>=until) {process.exitCode=2; break;}
   await wait(200);
 }
} catch {process.exitCode=1;} finally {await client.end().catch(()=>{process.exitCode=1;});}`;
    const observed = await kube(
      "exec",
      ...workerArgs,
      "-c",
      "worker",
      "--",
      "node",
      "--input-type=module",
      "-e",
      program,
      options.namespaceId,
      firstCheckId!,
      lifecycle.id,
    );
    assert.ok(
      observed.stdout === "progress",
      "unrelated Stop must complete after deferral and before version settlement",
    );
    return;
  }

  // A nonempty policy must be refused even when its only selected peer is absent.
  const policyName = "version-proof-" + randomUUID();
  const peerLabel = "openclaw.dev/version-proof-peer";
  const peers = await object(
    "-n",
    options.tenantNamespace,
    "get",
    "pods",
    "-l",
    peerLabel + "=" + policyName,
  );
  assert.ok(peers.items.length === 0, "version proof peer must be absent");
  const policyFile = join(options.root, policyName + ".json");
  const deleteFile = join(options.root, policyName + "-delete.json");
  let policyUid: string | undefined;
  try {
    await writeFile(
      policyFile,
      JSON.stringify({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: {
          name: policyName,
          namespace: options.tenantNamespace,
          labels: { "openclaw.dev/version-proof": policyName },
        },
        spec: {
          podSelector: { matchLabels: { "openclaw.dev/network-profile": "version-inspection" } },
          policyTypes: ["Egress"],
          egress: [
            {
              to: [{ podSelector: { matchLabels: { [peerLabel]: policyName } } }],
              ports: [{ protocol: "TCP", port: 9 }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const created = await object("create", "-f", policyFile);
    policyUid = created.metadata?.uid;
    assert.ok(
      typeof policyUid === "string" && policyUid.length > 0,
      "version proof policy receipt",
    );
    const refusedId = "req_" + randomUUID();
    await assert.rejects(cli(refusedId), (error: unknown) => {
      const result = error as { stdout?: string; stderr?: string };
      assert.ok(result.stdout === "", "version proof refusal has no stdout");
      assert.ok(
        typeof result.stderr === "string" &&
          /deny-all ingress and egress policies/u.test(result.stderr),
        "version proof isolation remedy",
      );
      assert.ok(
        !result.stderr.includes("platform-manifest") && !result.stderr.includes(options.archive),
        "version proof private refusal output",
      );
      return true;
    });
    const replay = await request(refusedId);
    const checkId = replay.body.data?.checkId;
    assert.ok(
      replay.status === 202 &&
        replay.body.data?.status === "failed" &&
        replay.body.data?.failure === "isolation" &&
        typeof checkId === "string" &&
        /^ivc_[0-9a-f]{64}$/u.test(checkId),
      "version proof saved isolation refusal",
    );
    // Read only fixed booleans through the owned worker's existing application role.
    // An empty Kubernetes inventory alone would not prove that CREATE never started.
    const readbackProgram = `let client;
try {
  // The production image installs pg for the controller, not the workspace root.
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  const pg = createRequire(resolve("apps/controller/package.json"))("pg");
  client = new pg.Client({ connectionString: process.env.OCC_DATABASE_URL });
  await client.connect();
  const result = await client.query(
    "SELECT (NOT gateway_version_started AND gateway_creation_resolved AND gateway_creation_receipt IS NULL AND state='failed_permanent') AS absent FROM occ.controller_work WHERE work_kind='gateway_version' AND idempotency_key=$1 AND namespace_id=$2",
    process.argv.slice(1),
  );
  if (result.rowCount === 1 && result.rows[0].absent === true) {
    process.stdout.write("not-dispatched");
  } else {
    process.exitCode = 2;
  }
} catch {
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => { process.exitCode = 1; });
}
`;
    const readback = await kube(
      "exec",
      ...workerArgs,
      "-c",
      "worker",
      "--",
      "node",
      "--input-type=module",
      "-e",
      readbackProgram,
      checkId,
      options.namespaceId,
    );
    assert.ok(readback.stdout === "not-dispatched", "version proof durable non-creation");
    await options.assertCleanup();
  } finally {
    try {
      const existing = (
        await kube(
          "-n",
          options.tenantNamespace,
          "get",
          "networkpolicy",
          policyName,
          "--ignore-not-found",
          "-o",
          "json",
        )
      ).stdout;
      if (existing.trim()) {
        const saved = decode(existing);
        assert.ok(
          policyUid !== undefined &&
            saved.metadata.uid === policyUid &&
            saved.metadata.labels["openclaw.dev/version-proof"] === policyName,
          "version proof policy owner changed",
        );
        await writeFile(
          deleteFile,
          JSON.stringify({
            apiVersion: "v1",
            kind: "DeleteOptions",
            preconditions: { uid: policyUid },
          }),
          { mode: 0o600 },
        );
        await kube(
          "delete",
          "--raw=/apis/networking.k8s.io/v1/namespaces/" +
            options.tenantNamespace +
            "/networkpolicies/" +
            policyName,
          "-f",
          deleteFile,
        );
        await kube(
          "-n",
          options.tenantNamespace,
          "wait",
          "--for=delete",
          "networkpolicy/" + policyName,
          "--timeout=30s",
        );
      }
    } finally {
      await Promise.all([rm(policyFile, { force: true }), rm(deleteFile, { force: true })]);
    }
  }
  assert.deepEqual(await options.inventory(), before);
}

/** Exercise the shipping CLI and routes, never an emulated comparison or worker. */
export async function verifyGatewayTargetVersion(options: VersionProof): Promise<void> {
  const {
    occ,
    root,
    archive,
    namespaceId,
    url,
    keyPath,
    verifierPath,
    sourceVersion,
    targetVersion,
    inventory,
    assertCleanup,
  } = options;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const env = {
    PATH: verifierPath,
    OCC_SERVICE_KEY_FILE: keyPath,
    ...(options.relativeTmpdir && { TMPDIR: options.relativeTmpdir }),
  };
  const flags = [
    "--namespace",
    namespaceId,
    "--url",
    url,
    "--timeout-seconds",
    "240",
    "-o",
    "json",
  ];
  const run = (...args: string[]) =>
    execute(occ, [...flags, ...args], {
      ...(options.relativeTmpdir && { cwd: root }),
      env,
      maxBuffer: 1024 * 1024,
      timeout: 260_000,
    });
  const json = async (...args: string[]) => JSON.parse((await run(...args)).stdout);
  const before = await inventory();
  const requestId = "req_" + randomUUID();
  const command = [
    "agent",
    "import",
    "--check-target-version",
    "--archive",
    archive,
    "--version-request-id",
    requestId,
  ];
  if (sourceVersion === targetVersion) {
    const report = await json(...command);
    assert.equal(report.backupRuntimeVersion, sourceVersion);
    assert.equal(report.targetRuntimeVersion, targetVersion);
    assert.equal(report.versionMatch, true);
    assert.equal(report.archiveVerified, true);
    assert.equal(report.imported, false);
    assert.equal(report.requestId, requestId);
    assert.match(report.checkId, /^ivc_[0-9a-f]{64}$/u);
    // A fresh CLI process with the same request must retrieve, not rerun, the check.
    assert.deepEqual(await json(...command), report);
  } else {
    await assert.rejects(run(...command), (error: unknown) => {
      const result = error as { stdout: string; stderr: string };
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          "backup " + sourceVersion + " requires a matching runtime; target is " + targetVersion,
        ),
      );
      assert.match(result.stderr, /Select a matching image or upgrade a separate source copy/u);
      assert.equal(result.stderr.includes(archive), false);
      return true;
    });
  }
  await assertCleanup();
  assert.deepEqual(await inventory(), before);

  const key = JSON.parse(await readFile(keyPath, "utf8"));
  // The fixture owns the key; it remains in memory and is never printed.
  const token = key.data?.key;
  assert.equal(typeof token, "string");
  const api = async (path: string, method: string, body?: unknown, credential = token) => {
    const reply = await fetch(url + "/" + path, {
      method,
      headers: { "content-type": "application/json", "x-api-key": credential },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: reply.status, body: (await reply.json()) as { data?: { checkId?: string } } };
  };
  const path = "namespaces/" + namespaceId + "/agents/import-version-checks";
  const replay = await api(path, "POST", { requestId, backupVersion: sourceVersion });
  assert.equal(replay.status, 202);
  const checkId = replay.body.data?.checkId;
  assert.equal(typeof checkId, "string");
  const changed = await api(path, "POST", {
    requestId,
    backupVersion: sourceVersion === targetVersion ? "2026.1.1" : targetVersion,
  });
  assert.equal(changed.status, 409);
  const extra = await api(path, "POST", {
    requestId: "req_" + randomUUID(),
    backupVersion: sourceVersion,
    archive: "not-an-upload",
  });
  assert.equal(extra.status, 400);
  const principal = await json("iam", "service-principal", "create");
  const deniedFile = join(root, "version-denied-" + randomUUID() + ".json");
  try {
    const issued = await json(
      "service-key",
      "create",
      "--service-principal",
      principal.id,
      "--name",
      "version-denied",
      "--out",
      deniedFile,
    );
    try {
      const denied = JSON.parse(await readFile(deniedFile, "utf8")).data.key;
      assert.equal(
        (
          await api(
            path,
            "POST",
            { requestId: "req_" + randomUUID(), backupVersion: sourceVersion },
            denied,
          )
        ).status,
        403,
      );
      assert.equal((await api(path + "/" + checkId, "GET", undefined, denied)).status, 403);
    } finally {
      await json("service-key", "revoke", issued.id);
    }
    const revoked = JSON.parse(await readFile(deniedFile, "utf8")).data.key;
    assert.equal((await api(path + "/" + checkId, "GET", undefined, revoked)).status, 401);
  } finally {
    await rm(deniedFile, { force: true });
  }
  await assertCleanup();
  assert.deepEqual(await inventory(), before);
}
