import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, type TestContext } from "node:test";
import type {
  PlatformDriver,
  PlatformScope,
  PlatformSnapshot,
  PlatformUninstall,
} from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { admitPlatformDrivers } from "../../packages/occ/src/platform-drivers.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  authenticatedHeaders,
  createTestAuthPrincipal,
  signInToControllerApp,
} from "../helpers/auth-session.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

const fixtures = createWorkerRevisionFixtures(import.meta.url);
after(fixtures.cleanup);
type Fixture = Awaited<ReturnType<typeof fixtures.setup>>;

fixtures.revisionTest(
  "PostgreSQL API and worker retain Platform uninstall barriers, cleanup progress, and retries across restart",
  async (f: Fixture, t: TestContext) => {
    const second = await fixtures.setup(t, { database: f.database });
    const cleaned: string[] = [];
    const namespaces: string[] = [];
    let cleanupUnavailable = true;
    let namespaceUnavailable = true;
    const snapshot = (scope: PlatformScope): PlatformSnapshot => ({
      ...scope,
      id: "tickets",
      implementation: "uninstall-fixture",
      settings: {},
      runtime: {
        secrets: [],
        ephemeral: [],
        mounts: [],
        environment: [],
        egress: [],
        companion: {
          image: `registry.example.org/tickets@sha256:${"a".repeat(64)}`,
          command: ["tickets"],
        },
        condition: { path: "/ready", maxAgeSeconds: 8 },
      },
    });
    // This contract participant injects dependency outages. PostgreSQL, IAM, HTTP,
    // the queue and the worker are real; this case does not claim Kubernetes or ticket proof.
    const driver: PlatformDriver = {
      id: "tickets",
      implementation: "uninstall-fixture",
      capability: "platform",
      namespaceLifecycleHooks: {
        async ensureNamespace({ namespace }) {
          return { namespaceId: namespace.id, namespaceReady: true };
        },
      },
      async admit(scope) {
        return snapshot(scope);
      },
      async authorize() {
        return "allowed";
      },
      async prepare() {},
      async cleanup(scope) {
        if (cleanupUnavailable) {
          throw new Error("Disposable dependency unavailable");
        }
        cleaned.push(scope.revisionId);
      },
      async uninstallNamespace({ namespace }) {
        assert.equal(cleanupUnavailable, false);
        if (namespaceUnavailable) {
          throw new Error("Disposable Namespace dependency unavailable");
        }
        namespaces.push(namespace.id);
        return { namespaceId: namespace.id, namespaceDeleted: true };
      },
    };
    const owner = await f.agent("first", { executionMode: "dedicated" });
    const draftId = `agt_${randomUUID()}`;
    const draftOnly = await f.state.transact((unit) =>
      unit.agents.createAgent({
        ...owner,
        id: draftId,
        name: `draft-${randomUUID()}`,
        servicePrincipalId: `service-agent-${draftId}`,
        platformDrivers: [driver.id],
      }),
    );
    const otherOwner = await second.agent("second", { executionMode: "dedicated" });
    const unrelatedOwner = await f.agent("unrelated");
    const unrelated = await f.revision(unrelatedOwner, 1);
    const first = await f.revision(owner, 1, { platform: (scope) => [snapshot(scope)] });
    const candidate = await f.revision(owner, 2, { platform: (scope) => [snapshot(scope)] });
    // A controller upgrade no longer approves this old Harness for startup. Its
    // immutable Driver resources still need cleanup while the new revision serves.
    const other = await second.revision(otherOwner, 1, {
      harness: { ...second.productionHarness, version: "0.9.0", mode: "dedicated" },
      platform: (scope) => [snapshot(scope)],
    });
    const replacement = await second.revision(otherOwner, 2);
    await second.state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(
        otherOwner.namespaceId,
        otherOwner.id,
        undefined,
        replacement.id,
      ),
    );
    const emptyNamespace = {
      id: `ns_${randomUUID()}`,
      name: `empty-${randomUUID()}`,
      status: "ready" as const,
      createdAt: new Date().toISOString(),
    };
    await f.state.transact((unit) => unit.namespaces.createNamespace(emptyNamespace));
    await f.state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(owner.namespaceId, owner.id, undefined, first.id),
    );
    const auth = await createTestAuthPrincipal({ installationId: f.installation.id });
    const policy = await f.state.loadNativeIAMState();
    const administrator = policy.roles.find((role) =>
      role.permissions.some(
        (permission) =>
          permission.action === "administer" && permission.resourceKind === "installation",
      ),
    );
    assert.ok(administrator);
    const seed = auth.auth.principalSeed(auth.account, { roleId: administrator.id, scope: "all" });
    await f.state.appendNativeIAMPrincipal(seed);
    const iam = new NativeIAMDriver(f.state, { id: "native-iam", implementation: "native" });
    const prepared: string[] = [];
    const compute = {
      ...f.compute,
      admitPlatform() {},
      async prepareRevision(...args: Parameters<typeof f.compute.prepareRevision>) {
        prepared.push(args[0].id);
        return f.compute.prepareRevision(...args);
      },
    };
    function controller() {
      const result = new OpenClawController(f.installation, {
        state: f.state,
        platformDrivers: [driver],
        recordOperations: true,
      });
      result.registerDriver(iam);
      result.selectDriver("iam", iam.id);
      result.registerDriver(compute);
      result.selectDriver("compute", compute.id);
      return result;
    }
    const app = createFastifyApp({
      controller: controller(),
      iamDriver: iam,
      computeDriver: compute,
      resolveHarness: resolveApprovedHarness,
      auditSink: f.state.auditSink,
      auth: auth.auth,
      development: {
        enabled: true,
        installationId: f.installation.id,
        browserOrigin: "https://console.oce.localhost",
      },
    });
    t.after(() => app.close());
    const session = await signInToControllerApp(app, {
      email: auth.email,
      password: auth.password,
    });
    const request = async (method: "GET" | "POST", path: string, expected: number) => {
      const response = await app.inject({
        method,
        url: path,
        remoteAddress: "127.0.0.1",
        headers: authenticatedHeaders(session, { host: "console.oce.localhost" }),
      });
      const body = response.json<{ data: PlatformUninstall }>();
      assert.equal(response.statusCode, expected, JSON.stringify(body));
      return body.data;
    };
    // A real admission transaction acquired the shared barrier before uninstall.
    // The API must wait for its revision to commit, then include that revision.
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const racedId = `rev_${randomUUID()}`;
    const racing = f.state.transact(
      async (unit) => {
        const platform = await admitPlatformDrivers(
          { ...owner, platformDrivers: [driver.id] },
          racedId,
          [driver],
          compute,
          unit,
          () => f.secretDriver,
        );
        admitted.resolve();
        await release.promise;
        await unit.revisions.createRevision({ ...candidate, id: racedId, revision: 3, platform });
      },
      { readCommitted: true },
    );
    await admitted.promise;
    let uninstallReturned = false;
    const uninstall = request("POST", "/platform-drivers/tickets/uninstall", 202).then((result) => {
      uninstallReturned = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(uninstallReturned, false);
    release.resolve();
    await racing;
    const started = await uninstall;
    assert.deepEqual(
      new Set(started.dependentAgents.map((agent) => agent.agentId)),
      new Set([owner.id, otherOwner.id, draftOnly.id]),
    );
    assert.deepEqual(
      new Set(started.remainingRevisions.map((scope) => scope.revisionId)),
      new Set([first.id, candidate.id, other.id, racedId]),
    );
    assert.deepEqual(
      new Set(started.remainingNamespaces),
      new Set([owner.namespaceId, otherOwner.namespaceId, emptyNamespace.id]),
    );
    await assert.rejects(
      f.state.transact((unit) =>
        admitPlatformDrivers(
          { ...owner, platformDrivers: [driver.id] },
          `rev_${randomUUID()}`,
          [driver],
          compute,
          unit,
          () => f.secretDriver,
        ),
      ),
      /uninstalling or uninstalled/,
    );
    const events: Readonly<Record<string, unknown>>[] = [];
    const start = () =>
      f.start(compute, {
        emit: (event) => events.push(event),
        transformDrivers: (drivers) => ({ ...drivers, platformDrivers: [driver] }),
      });
    await start();
    const status = () => request("GET", "/platform-drivers/tickets", 200);
    let observed: unknown;
    await waitUntil(
      () =>
        `failed revision cleanup remains visible: ${JSON.stringify({ observed, events: events.slice(-8) })}`,
      async () => {
        observed = await status();
        return (observed as PlatformUninstall).failure === "PLATFORM_REVISION_CLEANUP_PENDING";
      },
    );
    assert.equal(
      namespaces.length,
      0,
      "Namespace dependencies must outlive every revision cleanup",
    );
    await f.stop();
    cleanupUnavailable = false;
    await start();
    // Graceful shutdown can interrupt a claimed pass. The restarted worker must
    // wait for its real 30-second database lease; it must not steal a live claim.
    await waitUntil(
      "Namespace hook failure is durable after revision cleanup",
      async () => (await status()).state === "failed",
      { timeoutMs: 45000, intervalMs: 100 },
    );
    assert.equal(
      (await status()).remainingRevisions.length,
      0,
      JSON.stringify({
        status: await status(),
        work: (
          await f.observerPool.query(
            "SELECT idempotency_key, state, reason_code FROM occ.controller_work WHERE idempotency_key LIKE '%platform-uninstall%'",
          )
        ).rows,
      }),
    );
    assert.deepEqual(new Set(cleaned), new Set([first.id, candidate.id, other.id, racedId]));
    // Concurrent normal Namespace deletion must not discard the scope needed by
    // a Driver with external Namespace dependencies. Retry uses the saved tombstone.
    await controller().deleteNamespace(seed.principal.id, emptyNamespace.id);
    await waitUntil("empty Namespace deletion settles", async () =>
      Boolean(
        (
          await f.state.read((view) =>
            view.namespaces.findNamespaceRecord(emptyNamespace.id, { includeDeleted: true }),
          )
        )?.deletedAt,
      ),
    );
    await f.stop();
    namespaceUnavailable = false;
    await request("POST", "/platform-drivers/tickets/uninstall", 202);
    await start();
    await waitUntil(
      "retried uninstall completes",
      async () => (await status()).state === "uninstalled",
    );
    await f.stop();
    const complete = await request("POST", "/platform-drivers/tickets/uninstall", 200);
    assert.equal(complete.attempt, 2);
    assert.equal(complete.remainingNamespaces.length, 0);
    assert.deepEqual(
      new Set(namespaces),
      new Set([owner.namespaceId, otherOwner.namespaceId, emptyNamespace.id]),
    );
    assert.equal((await f.currentAgent(unrelatedOwner))?.activeRevisionId, unrelated.id);
    const current = await second.currentAgent(otherOwner);
    assert.equal(current?.activeRevisionId, replacement.id);
    assert.equal(current?.desiredRuntimeState, "running");
    assert.equal(prepared.includes(other.id), false, "cleanup cannot restart the retired Harness");
    const deniedAccount = await auth.auth.createAccount({
      email: "denied@example.test",
      password: "denied-test-password-123",
      name: "No Installation grant",
    });
    await f.state.appendNativeIAMPrincipal(
      auth.auth.principalSeed(deniedAccount, { grant: "none" }),
    );
    const deniedSession = await signInToControllerApp(app, {
      email: "denied@example.test",
      password: "denied-test-password-123",
    });
    const denied = await app.inject({
      method: "POST",
      url: "/platform-drivers/tickets/uninstall",
      remoteAddress: "127.0.0.1",
      headers: authenticatedHeaders(deniedSession, { host: "console.oce.localhost" }),
    });
    assert.equal(denied.statusCode, 403);
    // Fresh composition with the same static Driver list must retain the tombstone.
    assert.equal(
      (await controller().getPlatformDriver(seed.principal.id, driver.id)).state,
      "uninstalled",
    );
    await start();
    await f.stop();
    const records = await f.state.transact((unit) => unit.audit.list());
    assert.ok(
      records.some(
        (event) =>
          event.action === "openclaw.platform_drivers.uninstall" &&
          event.actorId === seed.principal.id,
      ),
    );
    assert.ok(
      records.some(
        (event) =>
          event.action === "openclaw.platform_drivers.uninstall.progress" &&
          event.outcome === "failure",
      ),
    );
    assert.ok(
      records.some(
        (event) => event.kind === "authorization_denial" && event.actorId !== seed.principal.id,
      ),
    );
    assert.ok(
      records.some(
        (event) =>
          event.action === "openclaw.platform_drivers.uninstall.progress" &&
          event.details?.state === "uninstalled",
      ),
    );
  },
);
