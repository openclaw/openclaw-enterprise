import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { createConsoleAppFixture } from "../../helpers/console-app.mjs";
import { createReadyComputeDriver } from "../../helpers/development.ts";
import { createHarnessConfiguration } from "../../helpers/harness-configuration.ts";
import { grantRole } from "../../helpers/iam-grants.ts";
import { issueServiceKeyForNativeAgent } from "../../integration/native-admin-access-fixture.ts";

import { startCronReplyRelay } from "./cron-reply-relay.ts";

const endpoint = process.env.OCC_WORKSPACE_PROOF_ENDPOINT;
const keyPath = process.env.OCC_WORKSPACE_PROOF_KEY_PATH;
assert.ok(endpoint && keyPath, "Native Gateway endpoint and private key path are required.");
const apiKey = await readFile(keyPath, "utf8");
const cleanups: Array<() => unknown | Promise<unknown>> = [];
const scope = { after: (cleanup: () => unknown | Promise<unknown>) => cleanups.push(cleanup) };
let route = endpoint;
let endpointRequests = 0;
let keyRequests = 0;
const compute = createReadyComputeDriver("native-cron-api-probe", {
  implementation: "native-cron-api-probe",
  validateHarnessAuth() {},
  getGatewayEndpoint() {
    endpointRequests++;
    return route;
  },
});
function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

const publicOrigin = "https://console.oce.example.test";
try {
  const f = await createConsoleAppFixture(scope, {
    computeDriver: compute,
    agentGatewayManagedMode: false,
    publicOrigin,
    authBaseURL: publicOrigin,
    development: { enabled: false },
    nativeAdminGatewayApiKey: async () => {
      keyRequests++;
      return apiKey;
    },
  });
  await f.bootstrap("Native cron API");
  const namespace = await f.createNamespace("Cron API", { ready: true });
  const values = createHarnessConfiguration("openclaw", "gpt-4.1");
  const agent = await f.createAgent(namespace.id, "Cron Agent", values);
  const revision = await f.deployAgent(namespace.id, agent.id);
  await f.activateRevision(namespace.id, agent.id, revision.id, undefined);
  const sibling = await f.createAgent(namespace.id, "Cron sibling", values);
  const administrator = await f.createAccountWithPolicy("cron-administrator", (principal) => {
    grantRole(f.policy, principal.id, {
      id: "cron-admin-exact",
      namespaceId: namespace.id,
      permissions: { agent: ["administer"] },
      resource: { kind: "agent", id: agent.id },
    });
  });
  const operator = await f.createAccountWithPolicy("cron-operator", (principal) => {
    grantRole(f.policy, principal.id, {
      id: "cron-operate-exact",
      namespaceId: namespace.id,
      permissions: { agent: ["operate"] },
      resource: { kind: "agent", id: agent.id },
    });
  });
  const adminSession = await f.signIn(administrator.credentials);
  const operatorSession = await f.signIn(operator.credentials);
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/automations`;
  const siblingBase = `/namespaces/${namespace.id}/agents/${sibling.id}/automations`;
  const input = {
    name: "Disabled native cron API proof",
    enabled: false,
    schedule: { kind: "every", everyMs: 86_400_000 },
    prompt: "This disabled job must not run.",
  };
  const beforeDenials = { endpointRequests, keyRequests };
  // Neither an administer-only caller nor an operator on another Agent can open the private route.
  assert.equal((await f.request("POST", base, { session: adminSession, body: input })).status, 403);
  assert.equal((await f.request("GET", siblingBase, { session: operatorSession })).status, 403);
  const service = await issueServiceKeyForNativeAgent({ fixture: f, namespace, agent });
  const keyHeaders = { "x-api-key": service.key };
  const machine = (method: string, path: string, body?: unknown) =>
    f.request(method, path, { session: null, headers: keyHeaders, body });
  assert.equal((await f.request("GET", base, { session: null })).status, 401);
  assert.equal((await machine("GET", base)).status, 403);
  // The operator's cookie cannot supply the service's missing operate permission.
  assert.equal(
    (await f.request("POST", base, { session: operatorSession, headers: keyHeaders, body: input }))
      .status,
    403,
  );
  assert.ok(
    f.auditSink.events.some(
      (event) =>
        event.kind === "authorization_denial" &&
        event.actorId === service.principalId &&
        event.details?.actorServiceKeyId === service.keyId &&
        event.authorization?.action === "operate" &&
        event.authorization.resource.id === agent.id,
    ),
  );
  service.role.permissions.push({ action: "operate", resourceKind: "agent" });
  assert.equal((await machine("GET", siblingBase)).status, 403);
  const other = await f.createNamespace("Other cron Namespace", { ready: true });
  assert.equal((await machine("GET", base.replace(namespace.id, other.id))).status, 403);
  const csrf = await f.rawRequest("POST", base, {
    headers: { cookie: operatorSession.cookie, origin: "https://untrusted.example.test" },
    body: input,
  });
  assert.equal(csrf.response.status, 403);
  assert.deepEqual(
    { endpointRequests, keyRequests },
    beforeDenials,
    "Denied requests must not select a private endpoint or load its key.",
  );
  assert.ok(
    f.auditSink.events.some(
      (event) =>
        event.kind === "authorization_denial" &&
        event.outcome === "denied" &&
        event.actorId === administrator.principal.id,
    ),
    "The administer-only refusal must have attributable audit evidence.",
  );

  const call = (method: string, path: string, body?: unknown) =>
    f.request(method, path, { session: operatorSession, ...(body === undefined ? {} : { body }) });
  // A syntactically valid API body can still be rejected by native cron.
  const invalid = await call("POST", base, {
    ...input,
    schedule: { kind: "cron", expr: "nonsense" },
  });
  assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  assert.equal(record(invalid.body.error).code, "INVALID_REQUEST");
  const created = await call("POST", base, input);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const job = created.data as {
    id: string;
    configRevision: string;
    enabled: boolean;
    name: string;
  };
  assert.ok(job.id && job.configRevision);
  assert.equal(job.enabled, false);
  const path = `${base}/${encodeURIComponent(job.id)}`;
  const listed = await call("GET", base);
  assert.equal(listed.status, 200);
  assert.ok(
    (listed.data as { jobs: Array<{ id: string }> }).jobs.some((item) => item.id === job.id),
  );
  const stored = record((await call("GET", path)).data);
  assert.equal(stored.id, job.id);
  assert.equal(stored.sessionTarget, "isolated");
  assert.equal(record(stored.delivery).mode, "none");
  assert.equal(record(stored.payload).message, input.prompt);
  const prompt = "Keep this edited job disabled.";
  const updated = await call("PATCH", path, {
    expectedConfigRevision: job.configRevision,
    name: "Renamed disabled native cron API proof",
    prompt,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const updatedJob = record(updated.data);
  assert.equal(updatedJob.name, "Renamed disabled native cron API proof");
  assert.equal(record(updatedJob.payload).message, prompt);
  assert.equal(updatedJob.enabled, false);
  assert.equal(record(updatedJob.delivery).mode, "none");
  assert.equal(
    (
      await call("PATCH", path, {
        expectedConfigRevision: job.configRevision,
        name: "Stale rename",
      })
    ).status,
    409,
    "A stale revision cannot change a job.",
  );
  // DELETE carries its revision in the query. A stale one must leave the job intact.
  const stale = await call(
    "DELETE",
    `${path}?expectedConfigRevision=${encodeURIComponent(job.configRevision)}`,
  );
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(record(stale.body.error).code, "RESOURCE_CONFLICT");
  const runs = await call("GET", `${path}/runs`);
  assert.equal(runs.status, 200);
  assert.deepEqual((runs.data as { entries: unknown[] }).entries, []);
  const removed = await call(
    "DELETE",
    `${path}?expectedConfigRevision=${encodeURIComponent(String(updatedJob.configRevision))}`,
  );
  assert.equal(removed.status, 204);
  const missing = await call("GET", path);
  assert.equal(missing.status, 404);
  assert.equal(record(missing.body.error).code, "NOT_FOUND");
  for (const action of ["create", "update", "delete"]) {
    const successes = f.auditSink.events.filter(
      (event) =>
        event.action === `openclaw.agents.automations.${action}` &&
        event.outcome === "success" &&
        event.actorId === operator.principal.id,
    );
    assert.equal(successes.length, 1, `Expected one attributable ${action} success audit.`);
  }

  // A key operates on the same native job store as the human operator.
  const added = await machine("POST", base, { ...input, name: "Paused service job" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const serviceJob = record(added.data);
  assert.ok(typeof serviceJob.id === "string" && serviceJob.id);
  const servicePath = `${base}/${encodeURIComponent(serviceJob.id)}`;
  const page = await machine("GET", `${base}?offset=0&limit=10`);
  assert.equal(page.status, 200);
  assert.ok(
    (page.data as { jobs: Array<{ id: string }> }).jobs.some((item) => item.id === serviceJob.id),
  );
  const current = record((await machine("GET", servicePath)).data);
  assert.equal(current.id, serviceJob.id);
  const edited = await machine("PATCH", servicePath, {
    expectedConfigRevision: current.configRevision,
    name: "Renamed service job",
  });
  assert.equal(edited.status, 200);
  assert.equal(record((await call("GET", servicePath)).data).name, "Renamed service job");
  const history = await machine("GET", `${servicePath}/runs`);
  assert.equal(history.status, 200);
  assert.deepEqual(record(history.data).entries, []);
  const serviceRevision = record(edited.data).configRevision;
  assert.ok(typeof serviceRevision === "string" && serviceRevision);
  assert.equal(
    (
      await machine(
        "DELETE",
        `${servicePath}?expectedConfigRevision=${encodeURIComponent(serviceRevision)}`,
      )
    ).status,
    204,
  );
  assert.equal((await call("GET", servicePath)).status, 404);
  for (const action of ["create", "update", "delete"]) {
    const mutations = f.auditSink.events.filter(
      (event) =>
        event.action === `openclaw.agents.automations.${action}` &&
        event.outcome === "success" &&
        event.actorId === service.principalId,
    );
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0]?.details?.actorServiceKeyId, service.keyId);
    assert.deepEqual(mutations[0]?.resource, {
      kind: "agent",
      id: agent.id,
      namespaceId: namespace.id,
    });
  }
  assert.equal(JSON.stringify(f.auditSink.events).includes(service.key), false);
  assert.equal((await f.request("DELETE", `/api/auth/service-keys/${service.keyId}`)).status, 200);
  const afterRevoke = { endpointRequests, keyRequests };
  assert.equal((await machine("GET", base)).status, 401);
  assert.equal(
    (await f.request("GET", base, { session: operatorSession, headers: keyHeaders })).status,
    401,
  );
  assert.deepEqual({ endpointRequests, keyRequests }, afterRevoke);

  // Damage only the reply to a real write. Read the stored job through the direct route.
  let changeReply: (job: Record<string, unknown>) => Record<string, unknown> | undefined = () =>
    undefined;
  const relay = await startCronReplyRelay(scope, endpoint, dirname(keyPath), (job) =>
    changeReply(job),
  );
  const uncertain = async (method: "POST" | "PATCH", target: string, body: unknown) => {
    const before = f.auditSink.events.length;
    const sent = relay.mutations.length;
    route = relay.endpoint;
    const result = await call(method, target, body);
    route = endpoint;
    assert.equal(result.status, 503, JSON.stringify(result.body));
    assert.equal(record(result.body.error).code, "UNKNOWN_OUTCOME");
    assert.equal(relay.mutations.length - sent, 1, "OCC must not replay an uncertain write.");
    const action = method === "POST" ? "create" : "update";
    const audits = f.auditSink.events
      .slice(before)
      .filter(
        (event) =>
          event.action === `openclaw.agents.automations.${action}` &&
          event.actorId === operator.principal.id,
      );
    assert.deepEqual(
      audits.map(({ outcome, reasonCode }) => [outcome, reasonCode]),
      [["failure", "UNKNOWN_OUTCOME"]],
    );
  };
  const name = "Disabled job with an unanswered create";
  await uncertain("POST", base, { ...input, name });
  const jobs = record((await call("GET", base)).data).jobs;
  assert.ok(Array.isArray(jobs));
  const matches = jobs.map(record).filter((item) => item.name === name);
  assert.equal(matches.length, 1);
  const saved = matches[0]!;
  assert.ok(typeof saved.id === "string" && saved.id);
  const savedPath = `${base}/${encodeURIComponent(saved.id)}`;

  // Even an edit that succeeded cannot be confirmed from a different job or a missing revision.
  for (const [index, alter] of [
    () => ({}),
    (job: Record<string, unknown>) => ({ ...job, id: "another-job" }),
    (job: Record<string, unknown>) => ({ ...job, configRevision: "" }),
  ].entries()) {
    changeReply = alter;
    const current = record((await call("GET", savedPath)).data);
    const renamed = `Disabled edit ${index}`;
    await uncertain("PATCH", savedPath, {
      name: renamed,
      expectedConfigRevision: current.configRevision,
    });
    assert.equal(record((await call("GET", savedPath)).data).name, renamed);
  }
} finally {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
}
