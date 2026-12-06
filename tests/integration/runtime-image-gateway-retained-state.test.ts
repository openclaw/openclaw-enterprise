// The embedded Gateway restarted on its retained state: after an operator
// confirms recovery from an unclean stop, and after Docker Compute stops or
// replaces it. The other unclean-stop recoveries are in
// runtime-image-gateway-unclean-restart.test.ts, which CI runs in another lane.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import {
  admitLoggingConfiguration,
  type AgentRevision,
  type ComputeRevisionContext,
  type Namespace,
  type WorkspaceSetup,
} from "../../packages/contracts/src/index.ts";
import {
  createHarnessConfiguration,
  withStubbedProviderEndpoint,
} from "../helpers/harness-configuration.ts";
import { runDocker } from "../helpers/runtime-image-docker.ts";
import { uncleanStopRestartTest } from "../helpers/runtime-image-gateway-restart.ts";
import { image, imageTestOptions, runtimeImageModel } from "../helpers/runtime-image-startup.ts";

uncleanStopRestartTest(
  "operator",
  "runtime image embedded Gateway serves its first turn after operator-confirmed recovery from an unclean stop",
);

// Board finding 2674: Docker Compute force-removed (SIGKILL) a Gateway it had not
// observed, for example after a controller restart. With retained state (initial
// workspace files), the killed Gateway's OpenClaw state lock stayed on the volume;
// the replacement, in a new PID namespace, cannot prove that owner stopped, so it
// refused the state and exited before readiness. A Gateway stopped with SIGTERM
// releases the lock. A Gateway the Driver observed is handed off instead
// (runtime-image-gateway-restart.ts).
test(
  "runtime image Docker Compute replaces a Gateway on retained state after a controller restart and on redeploy",
  { ...imageTestOptions, timeout: 600_000 },
  async (t) => {
    // The real Docker Compute Driver on the local engine with the image under test.
    // No model turn runs; the provider endpoint is a stub, so the synthetic key
    // the Driver requires never leaves the host.
    const previousKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "synthetic-docker-replacement-key";
    t.after(() => {
      if (previousKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousKey;
      }
    });
    assert.ok(image, "the Docker Compute replacement test requires the candidate image");
    const driver = new DockerComputeDriver({ images: { gateway: image, agent: image } });
    const createdAt = new Date().toISOString();
    const namespace: Namespace = {
      id: `ns-replacement-${randomUUID()}`,
      name: "Gateway replacement proof",
      status: "ready",
      createdAt,
    };
    const agentId = `agent-replacement-${randomUUID()}`;
    // Docker Compute's preview accepts a revision without a Harness auth binding.
    // The AgentRevision contract requires one for admitted Agent revisions.
    const revisionAt = (number: number): AgentRevision => {
      const revision: Omit<AgentRevision, "harnessAuth"> = {
        id: `rev-replacement-${number}-${randomUUID()}`,
        namespaceId: namespace.id,
        agentId,
        revision: number,
        backendId: null,
        configurationId: `cfg-replacement-${randomUUID()}`,
        configurationKind: "agent",
        gatewayManagedMode: false,
        configurationGeneration: 1,
        configuration: admitLoggingConfiguration(
          withStubbedProviderEndpoint(createHarnessConfiguration("openclaw", runtimeImageModel)),
          "info",
        ),
        harness: {
          id: "openclaw",
          version: "2026.9.1",
          mode: "embedded",
          overrides: {},
          configuration: {},
        },
        compute: { id: driver.id, implementation: driver.implementation },
        executionAdmission: { version: 2, mode: "unprotected" },
        servicePrincipalId: `sp-replacement-${randomUUID()}`,
        createdAt,
      };
      return revision as AgentRevision;
    };
    const context: ComputeRevisionContext = {
      harnessAuth: { method: "runtime" },
    };
    // Initial workspace files give the Agent its retained state and workspace
    // volumes, so each Gateway below opens the state its predecessor left.
    const setup: WorkspaceSetup = {
      id: `setup-${randomUUID()}`,
      namespaceId: namespace.id,
      agentId,
      completed: false,
      files: {
        "AGENTS.md": "# Replacement proof\n",
        "SOUL.md": "",
        "IDENTITY.md": "",
        "USER.md": "",
      },
    };
    const completed = { id: setup.id, namespaceId: namespace.id, agentId, completed: true };
    t.after(async () => {
      const result = await driver.deleteNamespace(namespace);
      assert.equal(result.namespaceDeleted, true, "owned containers, volumes and network removed");
    });
    await driver.preflight();
    assert.equal((await driver.ensureNamespace(namespace)).namespaceReady, true);
    const first = revisionAt(1);
    assert.equal(
      (await driver.prepareRevision(first, { ...context, workspaceSetup: setup })).ready,
      true,
    );

    // A restarted controller has a new Driver that never observed the running
    // Gateway. It stops the Agent, then deploys the next revision on the same state.
    const restarted = new DockerComputeDriver({ images: { gateway: image, agent: image } });
    await restarted.preflight();
    await restarted.stopRevision(first);
    const second = revisionAt(2);
    assert.equal(
      (await restarted.prepareRevision(second, { ...context, workspaceSetup: completed })).ready,
      true,
      "the Gateway started after Stop must take over the released state",
    );

    // Redeploy with no Stop, again from a restarted controller: a fresh Driver
    // never observed the running Gateway, so it stops and removes it (SIGTERM),
    // not the observed SIGKILL handoff that `restarted` would take.
    const redeployed = new DockerComputeDriver({ images: { gateway: image, agent: image } });
    await redeployed.preflight();
    const third = revisionAt(3);
    assert.equal(
      (await redeployed.prepareRevision(third, { ...context, workspaceSetup: completed })).ready,
      true,
      "the Gateway that replaces a running one must take over its state",
    );
    await redeployed.stopRevision(third);
  },
);

test("runtime image loads its packaged Gateway audit plugin", imageTestOptions, async () => {
  assert.ok(image);
  // Load the declared entry point with the image's Node and OpenClaw SDK as the Gateway user.
  await runDocker([
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--user=1000:1000",
    "--tmpfs=/etc/openclaw-runtime-audit:uid=1000,gid=1000,mode=0700",
    "--workdir=/app/oce-plugins/oce-runtime-audit",
    "--entrypoint=node",
    image,
    "--input-type=module",
    "--eval",
    `
      import assert from "node:assert/strict";
      import manifest from "./package.json" with { type: "json" };
      const { default: plugin } = await import(manifest.openclaw.extensions[0]);
      assert.equal(plugin.id, "oce-runtime-audit");
      assert.equal(typeof plugin.register, "function");

      // With audit enabled but no recorder, only the opt-in modes may dispatch.
      const { writeFileSync } = await import("node:fs");
      const { default: mcp } = await import("/usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy/index.mjs");
      const config = { plugins: { entries: { [plugin.id]: { enabled: true } } } };
      for (const toolDelivery of ["async", "none", "require_ack"]) {
        writeFileSync("/etc/openclaw-runtime-audit/tool-delivery.json",
          JSON.stringify({ toolDelivery, source: "openclaw", revisionId: "rev_image" }));
        let policy;
        mcp.register({ config, registerNodeInvokePolicy(value) { policy = value; } });
        let invocations = 0;
        const result = await policy.handle({
          nodeId: "node",
          params: { server: "srv", tool: "read" },
          pluginConfig: { nodeId: "node", servers: { srv: { read: "allow" } } },
          async invokeNode() { invocations++; return { ok: true }; },
        });
        const strict = toolDelivery === "require_ack";
        assert.equal(result.ok, !strict, toolDelivery);
        if (strict) assert.equal(result.code, "AUDIT_UNAVAILABLE");
        assert.equal(invocations, strict ? 0 : 1, toolDelivery);
      }
    `,
  ]);
});

// The previous image used the same version-1 queue without a retry capacity guard.
// Bootstrap its on-disk format directly so the first opener really is the packaged CLI.
test(
  "runtime image audit retry keeps a full retained queue within its limits",
  imageTestOptions,
  async () => {
    assert.ok(image);
    await runDocker([
      "run",
      "--rm",
      "--network",
      "none",
      "--tmpfs",
      "/etc/openclaw-runtime-audit:uid=1000,gid=1000,mode=0700",
      "--tmpfs",
      "/home/node/.openclaw:uid=1000,gid=1000,mode=0700",
      "--entrypoint",
      "node",
      image,
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { spawnSync } from "node:child_process";
      import { createHash } from "node:crypto";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";

      const url = "https://127.0.0.1:1/internal/runtime-audit";
      const source = "openclaw";
      writeFileSync("/etc/openclaw-runtime-audit/destination.json",
        JSON.stringify({ url, source, revisionId: "current" }));
      const directory = "/home/node/.openclaw/state/pending-runtime-audit";
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(directory + "/observations.sqlite");
      db.exec("PRAGMA user_version=1; CREATE TABLE observations (" +
        "scope TEXT NOT NULL, revision_id TEXT NOT NULL, source TEXT NOT NULL, " +
        "endpoint TEXT NOT NULL, body TEXT NOT NULL, verifier TEXT NOT NULL, signature TEXT NOT NULL, " +
        "held_status INTEGER) STRICT; CREATE INDEX by_scope ON observations(scope, held_status); " +
        "CREATE TABLE dropped_held (id INTEGER PRIMARY KEY CHECK (id = 1), count INTEGER NOT NULL) STRICT");
      const insert = db.prepare("INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      function add(revision, id, held = null) {
        const scope = createHash("sha256").update(JSON.stringify([source, url, revision])).digest("hex");
        insert.run(scope, revision, source, url, JSON.stringify({ eventId: id }), "v".repeat(43), "s".repeat(86), held);
      }
      db.exec("BEGIN");
      add("previous", "target", 400);
      for (let i = 0; i < 256; ++i) add("previous", "old-" + i);
      db.exec("COMMIT");
      const read = db.prepare("SELECT * FROM observations WHERE json_extract(body, '$.eventId') = 'target'");
      const original = read.get();
      const cli = (...args) => spawnSync(process.execPath,
        ["/app/oce-plugins/oce-runtime-audit/sink.mjs", ...args], { encoding: "utf8" });
      function mustStayHeld() {
        const result = cli("retry", "target");
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /still held/);
        assert.deepEqual(read.get(), original);
      }
      const schema = db.prepare("PRAGMA schema_version");
      const before = schema.get();
      const status = cli("status");
      assert.equal(status.status, 0, status.stderr);
      assert.deepEqual(schema.get(), before);
      mustStayHeld();
      // The original scope now has a slot, but the Agent is full.
      db.exec("BEGIN; DELETE FROM observations WHERE json_extract(body, '$.eventId')='old-0'");
      for (let i = 0; i < 256; ++i) add("current", "new-" + i);
      add("other", "last");
      db.exec("COMMIT");
      mustStayHeld();
      db.exec("DELETE FROM observations WHERE json_extract(body, '$.eventId')='last'");
      const result = cli("retry", "target");
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual({ ...read.get() }, { ...original, held_status: null });
      db.close();
    `,
    ]);
  },
);
