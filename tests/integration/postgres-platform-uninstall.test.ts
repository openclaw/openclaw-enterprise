import assert from "node:assert/strict";
import { mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import type { PlatformDriver } from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { AuditAppendUnavailableError, OpenClawController } from "../../packages/occ/src/index.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createTestAuthPrincipal, signInToControllerApp } from "../helpers/auth-session.ts";
import { injectJson } from "../helpers/inject-json.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitUntil } from "../helpers/wait-for.ts";

const fixtures = createWorkerRevisionFixtures(import.meta.url);
after(fixtures.cleanup);
type Fixture = Awaited<ReturnType<typeof fixtures.setup>>;

// The worker creates real directories as Namespace dependencies. A nonempty
// directory makes one cleanup fail without replacing IAM, HTTP, or persistence.
function directoryDriver(root: string, id: string): PlatformDriver {
  const path = (namespaceId: string) => join(root, id, namespaceId);
  return {
    id,
    implementation: "directory",
    capability: "platform",
    namespaceLifecycleHooks: {
      async ensureNamespace({ namespace }) {
        await mkdir(path(namespace.id), { recursive: true });
        return { namespaceId: namespace.id, namespaceReady: true };
      },
    },
    async uninstallNamespace({ namespace }) {
      try {
        await rmdir(path(namespace.id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    },
    async admit() {
      throw new Error("No Agent uses this Driver during uninstall.");
    },
    async authorize() {
      return "withdrawn";
    },
    async prepare() {
      assert.fail("Unexpected revision preparation");
    },
    async cleanup() {
      assert.fail("Unexpected revision cleanup");
    },
  };
}

fixtures.revisionTest(
  "Installation administrators clean Platform Driver Namespaces and retry partial failures",
  async (f: Fixture, t: TestContext) => {
    const root = await temporaryDirectory(t, "platform-cleanup-");
    const drivers = [directoryDriver(root, "target"), directoryDriver(root, "other")];
    const installationId = f.installation.id;
    const auth = await createTestAuthPrincipal({ installationId });
    const policy = await f.state.loadNativeIAMState();
    const admin = policy.roles.find((role) =>
      role.permissions.some(
        (grant) => grant.action === "administer" && grant.resourceKind === "installation",
      ),
    );
    assert.ok(admin);
    const seed = auth.auth.principalSeed(auth.account, { roleId: admin.id, scope: "all" });
    await f.state.appendNativeIAMPrincipal(seed);
    const iam = new NativeIAMDriver(f.state, { id: "native-iam", implementation: "native" });
    function startApi(platformDrivers: PlatformDriver[]) {
      const controller = new OpenClawController(f.installation, {
        state: f.state,
        platformDrivers,
        recordOperations: true,
      });
      controller.registerDriver(iam);
      controller.selectDriver("iam", iam.id);
      controller.registerDriver(f.compute);
      controller.selectDriver("compute", f.compute.id);
      const app = createFastifyApp({
        controller,
        iamDriver: iam,
        computeDriver: f.compute,
        resolveHarness: resolveApprovedHarness,
        auditSink: f.state.auditSink,
        auth: auth.auth,
        development: {
          enabled: true,
          installationId,
          browserOrigin: "https://console.oce.localhost",
        },
      });
      t.after(() => app.close());
      return app;
    }
    let app = startApi(drivers);
    const session = await signInToControllerApp(app, auth);
    const host = "console.oce.localhost";
    await f.start(f.compute, {
      transformDrivers: (selected) => ({ ...selected, platformDrivers: drivers }),
    });
    const ids: string[] = [];
    for (const name of ["first", "second"]) {
      const created = await injectJson(app, "POST", "/namespaces", {
        session,
        host,
        body: { name },
      });
      assert.equal(created.statusCode, 201, created.body);
      const { data } = created.json<{ data: { id: string } }>();
      ids.push(data.id);
      await waitUntil(
        "worker Namespace setup",
        async () =>
          (await f.state.read((view) => view.namespaces.findNamespace(data.id)))?.status ===
          "ready",
      );
    }
    await f.stop();
    const uninstall = (caller = session) =>
      injectJson(app, "POST", "/platform-drivers/target/uninstall", { session: caller, host });
    const credentials = { email: "denied@example.test", password: "denied-test-password-123" };
    const account = await auth.auth.createAccount({
      ...credentials,
      name: "No Installation grant",
    });
    const denied = auth.auth.principalSeed(account, { grant: "none" });
    await f.state.appendNativeIAMPrincipal(denied);
    assert.equal((await uninstall(await signInToControllerApp(app, credentials))).statusCode, 403);
    assert.deepEqual(new Set(await readdir(join(root, "target"))), new Set(ids));

    // A failed intent audit must leave external dependencies untouched.
    const outage = t.mock.method(f.state.auditSink, "append", async () => {
      throw new AuditAppendUnavailableError();
    });
    try {
      assert.equal((await uninstall()).statusCode, 503);
      assert.deepEqual(new Set(await readdir(join(root, "target"))), new Set(ids));
    } finally {
      outage.mock.restore();
    }

    const blocked = ids[0]!;
    const blocker = join(root, "target", blocked, "in-use");
    await writeFile(blocker, "");
    const partial = await uninstall();
    assert.equal(partial.statusCode, 503, partial.body);
    assert.deepEqual(partial.json().error.remainingResources, [
      { kind: "namespace", count: 1, ids: [blocked] },
    ]);
    assert.ok(!partial.body.includes(root));
    assert.deepEqual(await readdir(join(root, "target")), [blocked]);

    // A fresh API can repeat every hook, including the one that already succeeded.
    await unlink(blocker);
    app = startApi(drivers);
    assert.equal((await uninstall()).statusCode, 204);
    assert.equal((await uninstall()).statusCode, 204);
    assert.deepEqual(await readdir(join(root, "target")), []);
    assert.deepEqual(new Set(await readdir(join(root, "other"))), new Set(ids));
    app = startApi(drivers.filter((driver) => driver.id !== "target"));
    assert.equal((await uninstall()).statusCode, 404);

    const events = (await f.state.transact((unit) => unit.audit.list())).filter(
      (event) => event.action === "openclaw.platform_drivers.uninstall",
    );
    assert.ok(
      events.some(
        (event) => event.kind === "authorization_denial" && event.actorId === denied.principal.id,
      ),
    );
    const mutations = events.filter(
      (event) => event.kind === "mutation" && event.details?.driverId === "target",
    );
    assert.ok(
      mutations.every(
        (event) => event.actorId === seed.principal.id && event.resource.id === installationId,
      ),
    );
    assert.deepEqual(
      mutations.map((event) => event.outcome),
      ["failure", "success", "success"],
    );
    assert.deepEqual(mutations[0]?.details?.failedNamespaceIds, [blocked]);
    assert.ok(!JSON.stringify(events).includes(root));
  },
);
