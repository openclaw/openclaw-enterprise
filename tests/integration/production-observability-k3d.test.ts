import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Check } from "typebox/value";
import { betterAuthIssuer } from "../../apps/controller/src/auth/configuration.ts";
import { AuditId } from "../../packages/contracts/src/index.ts";
import { decodeOtlpLogs } from "../helpers/production-observability-collector.ts";
import {
  installObservabilityControlPlane,
  observabilitySelection,
  waitForObservabilityNamespaces,
} from "../helpers/production-observability-k3d.ts";
import {
  verifyInstalledWorkerRestarts,
  workerObserverCollectorBinary,
} from "../helpers/worker-termination-installed.ts";

let collectorDirectory: string | undefined;
let collectorBinary: Promise<string> | undefined;

async function extractCollectorBinary() {
  collectorDirectory ??= await mkdtemp(join(tmpdir(), "occ-worker-collector-"));
  // An unsuccessful extraction can leave a partial file. A retry gets a fresh path.
  const attempt = await mkdtemp(join(collectorDirectory, "attempt-"));
  return workerObserverCollectorBinary(attempt);
}

function getCollectorBinary() {
  collectorBinary ??= extractCollectorBinary().catch((error: unknown) => {
    collectorBinary = undefined;
    throw error;
  });
  return collectorBinary;
}

// Each test’s Namespaces must be gone before the file passes.
after(async () => {
  const cleanup = [waitForObservabilityNamespaces()];
  if (collectorDirectory !== undefined) {
    cleanup.push(rm(collectorDirectory, { recursive: true, force: true }));
  }
  const results = await Promise.allSettled(cleanup);
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "observability fixture cleanup failed");
  }
});

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(isObject(value));
  return value;
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function string(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

type LogAttributes = ReturnType<typeof decodeOtlpLogs>[number]["attributes"];

const attributes = (entries: LogAttributes) =>
  Object.fromEntries(entries.map(({ key, stringValue }) => [key, stringValue]));

test(
  "Helm defaults expose private OCC metrics and operational logs through real collection",
  observabilitySelection,
  async (t) => {
    const f = await installObservabilityControlPlane(t, { monitoring: "metrics-and-logs" });
    const assertScrapes = async (checks: [string, string, string, number][]) => {
      const results = await Promise.allSettled(
        checks.map(async ([pod, namespace, url, status]) => {
          assert.equal((await f.scrape(pod, namespace, url)).status, status);
        }),
      );
      // Finish every bounded probe before a failure triggers namespace cleanup.
      for (const result of results) {
        if (result.status === "rejected") {
          const reason: unknown = result.reason;
          throw reason;
        }
      }
    };
    const unauthenticated = await f.request("GET", "/installation", undefined, false);
    try {
      assert.equal(unauthenticated.status, 401);
    } catch (error) {
      throw Object.assign(object(error), {
        openclawCiDiagnostic: {
          kind: "observability-installation-status",
          status: unauthenticated.status,
        },
      });
    }
    assert.ok(object(await f.api("GET", "/installation")).id);
    assert.equal(array(await f.kubernetes.resources("daemonsets", f.system)).length, 0);
    const listeners: string[] = [];
    for (const component of ["api", "worker"]) {
      const pod = object(await f.currentPod(component));
      const metadata = object(pod.metadata);
      const status = object(pod.status);
      const container = object(array(object(pod.spec).containers)[0]);
      const metricsEnabled = array(container.env).find(
        (entry) => object(entry).name === "OCC_METRICS_ENABLED",
      );
      assert.equal(metricsEnabled === undefined ? undefined : object(metricsEnabled).value, "true");
      const url = `http://${string(status.podIP)}:9464/metrics`;
      listeners.push(url);
      // Establish a live listener before testing default-deny Pod networking.
      const local = await f.node(
        string(metadata.name),
        f.system,
        `console.log(await (await fetch(${JSON.stringify(url)})).text())`,
      );
      assert.match(local, /occ_process_start_time_seconds\{[^\n]+\} [0-9.]+/);
      // worker.started is logged once at boot; a slow install can push it out of a short tail.
      const logs = await f.kubectl("-n", f.system, "logs", string(metadata.name));
      assert.match(logs, component === "api" ? /http.completed/ : /worker.started/);
    }
    await assertScrapes(listeners.map((url) => ["scraper", f.monitoring, url, 0]));
    await f.upgrade({ metrics: { ...f.selectors } });
    const request = await f.request("GET", "/installation");
    assert.ok(request.requestId);
    for (const url of listeners) {
      const metrics = await f.scrape("scraper", f.monitoring, url);
      assert.equal(metrics.status, 200);
      assert.match(string(metrics.text), /occ_process_start_time_seconds\{[^\n]+\} [0-9.]+/);
      if (url === listeners[0]) {
        assert.match(
          string(metrics.text),
          /occ_http_requests_total\{[^\n]*route="\/installation"[^\n]*\} [1-9][0-9]*/,
        );
      }
    }
    await assertScrapes(
      listeners.flatMap((url) => [
        ["wrong-pod", f.monitoring, url, 0],
        ["wrong-namespace", f.foreign, url, 0],
      ]),
    );
    await assertScrapes(listeners.map((url) => ["scraper", f.monitoring, url, 200]));
    f.record("Default metrics listeners and paired scraper NetworkPolicies verified with raw HTTP");

    const readLogs = await f.installLogReceiver();
    const fresh = await f.request("GET", "/installation");
    assert.ok(fresh.requestId);
    // Inspect actual OTLP exports from the shipped chart Collector. Neither a
    // query backend nor a synthetic log emission stands in for OCC here.
    let found = { api: false, worker: false };
    const exporting = f.waitFor("attributed API and worker OTLP records", async () => {
      const payloads = await readLogs();
      const records = payloads.flatMap((payload) =>
        decodeOtlpLogs(payload).flatMap((resource) => {
          // The Collector tails all namespaces. A concurrent release cannot
          // prove that this installation exported its API and worker logs.
          const source = attributes(resource.attributes);
          if (source["k8s.namespace.name"] !== f.system) {
            return [];
          }
          return resource.records.map((record) => ({
            service: source["service.name"],
            attributes: attributes(record.attributes),
            body: record.body,
          }));
        }),
      );
      const api = records.find(
        (record) =>
          record.service === "occ-api" &&
          record.attributes["request.id"] === fresh.requestId &&
          record.body === "http.completed",
      );
      // Collection may start after worker startup; any real attributed worker
      // operational event establishes the source without requiring a replay.
      const worker = records.find(
        (record) =>
          record.service === "occ-worker" &&
          record.body?.startsWith("worker.") &&
          record.body === record.attributes["event.name"],
      );
      found = { api: Boolean(api), worker: Boolean(worker) };
      return api && worker ? { payloads, api, worker } : false;
    });
    const exported = await exporting.catch((error: unknown) => {
      // CI results keep only allowlisted fields; name the source that never arrived.
      object(error).openclawCiDiagnostic = { kind: "observability-log-export", ...found };
      throw error;
    });
    for (const value of f.secrets) {
      assert.ok(
        !JSON.stringify(exported.payloads).includes(value),
        "OTLP export contains a credential",
      );
    }
    for (const pod of await f.pods("collector")) {
      const metrics = await f.scrape(
        "scraper",
        f.monitoring,
        `http://${string(object(object(pod).status).podIP)}:8888/metrics`,
      );
      assert.equal(metrics.status, 200);
      assert.match(string(metrics.text), /otelcol_exporter_sent_log_records/);
    }
    f.record("Shipped Collector exported real attributed OCC logs to a minimal OTLP receiver");
    await verifyInstalledWorkerRestarts(f, readLogs, "container", getCollectorBinary);
  },
);

type AuditStage =
  "fresh-install" | "rotation" | "disabled" | "resumed" | "denied" | "post-upgrade" | "granted";

test(
  "Helm-installed Agent audit export enforces direct grants, rotates tokens and resumes after opt-out",
  observabilitySelection,
  async (t) => {
    const f = await installObservabilityControlPlane(t, { monitoring: "audit-export" });
    const receiver = f.auditReceiver;
    assert.ok(receiver);

    // Same live API listener, different ingress peers: don't accept a cluster
    // that ignores NetworkPolicy, or a dead listener as evidence of isolation.
    const apiPod = object(await f.currentPod("api"));
    const url = `http://${string(object(apiPod.status).podIP)}:8080/installation`;
    assert.equal((await f.scrape("operator", f.system, url)).status, 401);
    assert.equal((await f.scrape(receiver.name, f.monitoring, url)).status, 0);
    assert.equal((await f.scrape("operator", f.system, url)).status, 401);

    const { agent, namespace } = await f.createAgent();
    const installation = object(await f.api("GET", "/installation"));
    const ns = string(namespace.id);
    const root = `/namespaces/${ns}`;
    // A sibling uses the same synthetic inputs and approval, but initially
    // lacks the human Principal's direct read_audit binding on that Agent.
    const peer = object(
      await f.api(
        "POST",
        `${root}/agents`,
        {
          name: "Audit sibling",
          configurationId: agent.configurationId,
          executionMode: agent.executionMode,
          harnessAuth: agent.harnessAuth,
          credentialSources: agent.credentialSources,
        },
        201,
      ),
    );
    const allowed = string(agent.id);
    const denied = string(peer.id);
    assert.notEqual(allowed, denied);
    assert.equal(agent.gatewayManagedMode, true);
    assert.equal(peer.gatewayManagedMode, true);

    // Run operator SQL only in this release's disposable database. Bind psql
    // variables as literals on stdin; never read connection URLs or payloads.
    const sql = async (query: string, params: Record<string, string> = {}) =>
      (
        await f.run(
          "kubectl",
          f.kubernetes.kubectlArguments([
            "-n",
            f.system,
            "exec",
            "-i",
            "postgres",
            "--",
            "psql",
            "-XqAt",
            "-U",
            "occ_migrator",
            "-d",
            `openclaw_k8s_observability_${f.suffix}`,
            "-v",
            "ON_ERROR_STOP=1",
            ...Object.entries(params).flatMap(([key, value]) => ["-v", `${key}=${value}`]),
          ]),
          { input: query + ";\n", timeout: 15_000 },
        )
      ).trim();
    const installationId = string(installation.id);
    // Password-only bootstrap records the human administrator as the audit actor.
    // Guarded sign-in enrollment is optional; like the Worker, reject a disabled account.
    const principal = await sql(
      `SELECT p.id FROM occ.audit_events e
       JOIN occ.iam_identities p ON p.id=e.actor_id AND p.kind='principal' AND p.issuer=:'issuer'
       JOIN occ."user" u ON u.id=p.subject
       LEFT JOIN occ.human_authentication_accounts h
         ON h.principal_id=p.id AND h.installation_id=e.resource_id
       WHERE e.kind='bootstrap' AND e.action='administer' AND e.outcome='success'
         AND e.resource_kind='installation' AND e.resource_id=:'installation'
         AND h.disabled IS NOT TRUE`,
      { installation: installationId, issuer: betterAuthIssuer(installationId) },
    );
    assert.ok(principal && !principal.includes("\n"), "Expected one enabled bootstrap Principal");
    const role = object(
      await f.api(
        "POST",
        `${root}/iam/roles`,
        {
          permissions: [{ action: "read_audit", resourceKind: "agent" }],
        },
        201,
      ),
    );
    const grant = (resourceId: string) =>
      f.api(
        "POST",
        `${root}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: principal,
          roleId: role.id,
          resourceKind: "agent",
          resourceId,
        },
        201,
      );
    await grant(allowed);
    await sql(
      `INSERT INTO occ.audit_otlp_approvals
        (installation_id,namespace_id,agent_id,principal_id,destination_id) VALUES
        (:'installation', :'ns', :'allowed', :'principal', :'destination'),
        (:'installation', :'ns', :'denied', :'principal', :'destination')`,
      {
        installation: installationId,
        ns,
        allowed,
        denied,
        principal,
        destination: receiver.destination,
      },
    );

    // Match the success mutation, not the adjacent generic request record or
    // an earlier edit on the same Agent. Only the event ID leaves PostgreSQL.
    const patch = async (agentId: string, gatewayManagedMode: boolean) => {
      const { status, requestId, body } = await f.request("PATCH", `${root}/agents/${agentId}`, {
        gatewayManagedMode,
      });
      assert.equal(status, 200);
      assert.ok(requestId);
      assert.equal(object(object(body).data).gatewayManagedMode, gatewayManagedMode);
      const id = await f.waitFor(
        "committed Agent edit",
        async () =>
          (await sql(
            `SELECT id FROM occ.audit_events WHERE kind='mutation' AND outcome='success'
           AND action='openclaw.agents.update' AND namespace_id=:'ns'
           AND resource_kind='agent' AND resource_id=:'agentId'
           AND details->'__occAuditMetadata'->>'requestId'=:'requestId'`,
            { ns, agentId, requestId },
          )) || false,
      );
      assert.ok(Check(AuditId, id), "Expected exactly one Agent mutation");
      return { id, status, eventHash: hash("sha256", id) };
    };
    type Edit = Awaited<ReturnType<typeof patch>>;
    const pending = (edit: Edit) =>
      sql(
        `SELECT CASE WHEN lease_id IS NULL AND attempts=0 AND NOT sending THEN 'queued' ELSE 'claimed' END
       FROM occ.audit_otlp_outbox WHERE event_id=:'event'`,
        { event: edit.id },
      );
    const receipts = async (edit: Edit) =>
      (await receiver.receipts()).filter((item) => item.eventHash === edit.eventHash);

    // Helm --wait can return while the old replica is still terminating. Count
    // all Pods, including terminating ones, before attributing a new mutation.
    const worker = (priorUid?: string) =>
      f.waitFor("one ready Worker after the previous Pod exits", async () => {
        const pods = await f.pods("worker");
        if (pods.length !== 1) {
          return false;
        }
        const pod = object(pods[0]);
        const meta = object(pod.metadata);
        const uid = string(meta.uid);
        const current = array(object(pod.status).containerStatuses ?? [])
          .map(object)
          .find((c) => c.name === "worker");
        if (uid === priorUid || meta.deletionTimestamp || !current?.ready) {
          return false;
        }
        const identity = hash(
          "sha256",
          JSON.stringify([uid, string(current.containerID), current.restartCount]),
        );
        return { uid, identity, name: string(meta.name) };
      });
    let active = await worker();
    const record = async (
      stage: AuditStage,
      edit: Edit,
      generation: number | null,
      queued = false,
    ) => {
      const matches = await receipts(edit);
      assert.equal(await pending(edit), queued ? "queued" : "");
      if (generation === null) {
        assert.equal(matches.length, 0, "Withheld mutation reached the receiver");
      } else {
        assert.ok(
          matches.length && matches.every((item) => item.generation === generation),
          "Unexpected token generation",
        );
      }
      assert.equal((await worker()).identity, active.identity, "Worker changed during the check");
      f.record(
        `openclaw-ci-measurement ${JSON.stringify({
          kind: "production-audit-export",
          stage,
          status: edit.status,
          eventHash: edit.eventHash,
          workerHash: active.identity,
          receipts: matches.length,
          generation: matches[0]?.generation ?? null,
          queued,
        })}`,
      );
    };
    const delivered = async (stage: AuditStage, edit: Edit, generation: number) => {
      await f.waitFor(
        `${stage} receipt and outbox settlement`,
        async () => (await receipts(edit)).length > 0 && !(await pending(edit)),
      );
      await record(stage, edit, generation);
    };

    await delivered("fresh-install", await patch(allowed, false), 1);
    // A projection update replaces the file. Wait for kubelet without reading
    // the credential. The receiver must authenticate the next edit with token 2.
    const inode = () =>
      f.node(
        active.name,
        f.system,
        'import { statSync } from "node:fs"; console.log(statSync(process.env.OCC_AUDIT_OTLP_TOKEN_FILE).ino)',
      );
    const original = await inode();
    await receiver.rotate();
    await f.waitFor("rotated token projection", async () => (await inode()) !== original);
    await delivered("rotation", await patch(allowed, true), 2);

    // Keep audit, IAM, approvals and receiver live. Both new ledger events must
    // stay unclaimed over multiple poll cycles until this release opts back in.
    await f.upgrade({ controlPlaneAudit: { enabled: true, otlpExport: { enabled: false } } });
    active = await worker(active.uid);
    const held = await patch(allowed, false);
    const withheld = await patch(denied, false);
    const start = performance.now();
    await f.waitFor(
      "disabled Worker leaves both edits queued",
      async () => {
        for (const edit of [held, withheld]) {
          assert.equal(await pending(edit), "queued");
          assert.equal((await receipts(edit)).length, 0);
        }
        return performance.now() - start >= 4_000;
      },
      30_000,
    );
    await record("disabled", held, null, true);

    await f.upgrade({ controlPlaneAudit: receiver.values });
    active = await worker(active.uid);
    await delivered("resumed", held, 2);
    // Prove consumption of the sibling's exact queued row, then bracket the
    // absence with fresh receipts, including a newly permitted sibling edit.
    await f.waitFor("denied reference settled", async () => !(await pending(withheld)));
    await delivered("post-upgrade", await patch(allowed, true), 2);
    await grant(denied);
    await delivered("granted", await patch(denied, true), 2);
    await record("denied", withheld, null);
  },
);

test(
  "worker observer retains two real restartable-init worker exits",
  observabilitySelection,
  async (t) => {
    const f = await installObservabilityControlPlane(t, {
      nativeRepository: true,
      monitoring: "logs",
    });
    const readLogs = await f.installLogReceiver();
    await verifyInstalledWorkerRestarts(f, readLogs, "restartable-init", getCollectorBinary);
    assert.ok(object(await f.api("GET", "/installation")).id);
  },
);
