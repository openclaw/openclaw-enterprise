import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { openShellWorkspaceProtocol } from "../helpers/openshell-workspace-protocol.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { promisify } from "node:util";
import {
  OpenClawController,
  PostgresWorkQueue,
  ResourceStateConflictError,
} from "../../packages/occ/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import {
  verifyChannelPolicyHandoff,
  verifyDeploymentAuthorityAfterWait,
} from "./postgres-state-repository-network-policy-case.ts";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { localMigratorDatabaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { callerDenied, GRANT_EXCEEDS_CEILING } from "../helpers/refusal-text.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { registerSandboxPolicyWorkerRecovery } from "./postgres-agent-sandbox-policy-worker-recovery-cases.ts";

// These app instances share one durable TokenService owner, so they must share its custody store.
const channelSourceSecretDriver = createTestSecretDriver({ id: "sandbox-policy-pg-secret" });

async function createPolicyApp(
  t,
  recordOperations = false,
  { laxDriver = false, poolOptions = {}, ceiling, channelSources = false } = {},
) {
  const grant = {
    id: "python-demo",
    binary: "/usr/bin/python3.11",
    host: "example.org",
    ports: [{ from: 443, to: 443 }],
  };
  const providerRefusalGrant = {
    ...grant,
    id: "wide-ports",
    host: "ports.example.org",
    ports: [{ from: 1, to: 2048 }],
  };
  // The real Driver validates and freezes policy; this case proves HTTP/IAM/PostgreSQL admission,
  // while the OpenShell runtime lane proves enforcement and loaded-version application.
  const sandboxConfiguration = {
    gateway: {},
    kubernetes: {
      serviceAccount: { mode: "gatewayConfigured" },
      sandboxDataMount: {
        subPath: "workspace",
        mountPath: "/sandbox/oce/workspace",
        readOnly: false,
      },
    },
    policy: {
      process: { runAsUser: "1000", runAsGroup: "1000" },
      networkPolicies: [
        {
          name: "python-default",
          binaries: [{ path: grant.binary }],
          endpoints: [{ host: "example.com", ports: [443], tls: "skip" }],
        },
      ],
    },
  };
  const sandboxDriver = new ManagedOpenShellSandbox(sandboxConfiguration, {
    id: "policy-openshell",
    implementation: "openshell",
    backend: {
      id: "openshell",
      drivers: { sandbox: "policy-openshell" },
      client: new OpenShellGateway(
        { serviceName: "openshell-gateway" },
        { gatewayClient: completeOpenShellGatewayClient(openShellWorkspaceProtocol()) },
      ),
    },
  });
  let definition = OpenShellSandboxDriver;
  if (laxDriver) {
    // A package Driver may declare a looser contribution and skip its own recheck. OCC still
    // owns the stored grant shape and the ceiling, so its shared rules must hold regardless.
    sandboxDriver.admitNetworkPolicy = (additions, version, defaults) => ({
      driverId: sandboxDriver.id,
      implementation: sandboxDriver.implementation,
      version,
      defaults: defaults ?? {},
      additions,
    });
    definition = {
      configurationSchema: OpenShellSandboxDriver.configurationSchema,
      validateConfiguration: (input) => OpenShellSandboxDriver.validateConfiguration(input),
      configurationContributions: [
        {
          scope: "agent",
          key: "sandbox-network-policy",
          configurationSchema: { type: "object", properties: { additions: { type: "array" } } },
          validateConfiguration: () => [],
        },
      ],
    };
  }
  const fixture = await createPostgresAgentApp(t, {
    poolOptions,
    label: "sandbox-policy",
    authSecret: "sandbox-policy-postgres-session-secret-32-characters",
    sandboxDriver,
    ...(channelSources ? { secretDriver: channelSourceSecretDriver } : {}),
    controllerOptions: {
      sandboxNetworkPolicyCeiling: ceiling ?? [grant, providerRefusalGrant],
      recordOperations,
      // Controlled admission qualification; the cases below prove PostgreSQL/IAM ordering.
      ...(channelSources
        ? {
            gatewayStartupSourceDelivery: (compute, owner) =>
              compute.id === "sandbox-policy-pg-compute" && owner instanceof OCCTokenServiceDriver,
          }
        : {}),
      driverConfigurations: [
        {
          capability: "sandbox",
          driverId: sandboxDriver.id,
          implementation: sandboxDriver.implementation,
          definition,
        },
      ],
    },
  });
  // Set the saved Installation owner through its real HTTP contract. Constructor seeds
  // are one-time initialization inputs and cannot reset an existing database.
  const saved = await fixture.inject("GET", "/installation/sandbox-network-policy-ceiling");
  assert.equal(saved.statusCode, 200, saved.body);
  const savedCeiling = await fixture.inject("PUT", "/installation/sandbox-network-policy-ceiling", {
    expectedVersion: saved.json().data.version,
    rules: ceiling ?? [grant, providerRefusalGrant],
  });
  assert.equal(savedCeiling.statusCode, 200, savedCeiling.body);
  return { ...fixture, grant, providerRefusalGrant, sandboxDriver, sandboxConfiguration };
}

test(
  "policy admission cannot acquire grants from a Driver snapshot",
  requiresPostgres,
  async (t) => {
    const fixture = await createPolicyApp(t);
    const { controller, state, pool, inject, deployAgent, grant, sandboxDriver } = fixture;
    const second = { ...grant, id: "second", host: "second.example.org" };
    const cases = [
      { name: "empty", ceiling: [], input: [], allowed: true },
      { name: "within ceiling", ceiling: [grant], input: [grant], allowed: true },
      {
        name: "wildcard within ceiling",
        ceiling: [{ ...grant, host: "build-*.example.org" }],
        input: [{ ...grant, host: "build-prod*.example.org" }],
        allowed: true,
      },
      {
        name: "wildcard exact legacy grant",
        ceiling: [{ ...grant, host: "build-*.example.org" }],
        input: [{ ...grant, host: "build-prod.example.org" }],
        allowed: true,
      },
      {
        name: "Driver drops the wildcard ceiling's public address restriction",
        ceiling: [{ ...grant, host: "*.example.org" }],
        input: [{ ...grant, host: "build.example.org" }],
        fault: "dropped scope",
      },
      {
        name: "wildcard cross label",
        ceiling: [{ ...grant, host: "build-*.example.org" }],
        input: [{ ...grant, host: "build-prod.extra.example.org" }],
        code: "OUTSIDE_CEILING",
      },
      {
        name: "wildcard broader than ceiling",
        ceiling: [{ ...grant, host: "build-*.example.org" }],
        input: [{ ...grant, host: "*.example.org" }],
        code: "OUTSIDE_CEILING",
      },
      { name: "explicit over ceiling", ceiling: [], input: [grant], code: "OUTSIDE_CEILING" },
      { name: "Driver adds over ceiling", ceiling: [], input: [], replacement: [grant] },
      { name: "Driver adds within ceiling", ceiling: [grant], input: [], replacement: [grant] },
      { name: "Driver removes grants", ceiling: [grant], input: [grant], replacement: [] },
      {
        name: "Driver reorders grants",
        ceiling: [grant, second],
        input: [grant, second],
        replacement: [second, grant],
      },
      ...[
        "driverId",
        "implementation",
        "version",
        "null defaults",
        "array defaults",
        "missing defaults",
        "mutate input",
      ].map((fault) => ({ name: `Driver ${fault}`, ceiling: [grant], input: [grant], fault })),
      {
        name: "Driver later mutation",
        ceiling: [grant],
        input: [grant],
        fault: "later mutation",
        allowed: true,
      },
      {
        name: "Driver accessor snapshot",
        ceiling: [grant],
        input: [grant],
        fault: "accessor",
        allowed: true,
      },
    ];
    for (const scenario of cases) {
      await t.test(scenario.name, async () => {
        // Deploy with the authentic Driver before introducing the faulty admission response.
        const { namespace, agent } = await deployAgent(`Integrity ${scenario.name}`);
        const currentCeiling = await controller.getInstallationSandboxNetworkPolicyCeiling(
          fixture.principal.id,
        );
        await controller.updateInstallationSandboxNetworkPolicyCeiling(
          fixture.principal.id,
          currentCeiling.version,
          scenario.ceiling,
        );
        const restarted = new OpenClawController(controller.installation, {
          namespaceLifecycleBindings: [
            sandboxNamespaceLifecycleBinding(controller.selectedDriver("compute"), sandboxDriver),
          ],
          state,
          recordOperations: true,
          driverConfigurations: [
            {
              capability: "sandbox",
              driverId: sandboxDriver.id,
              implementation: sandboxDriver.implementation,
              definition: OpenShellSandboxDriver,
            },
          ],
        });
        for (const capability of ["iam", "configuration", "compute", "secret"]) {
          const driver = controller.selectedDriver(capability);
          restarted.registerDriver(driver);
          restarted.selectDriver(capability, driver.id);
        }
        restarted.registerDriver(sandboxDriver);
        restarted.selectDriver("sandbox", sandboxDriver.id);
        const app = fixture.createApp(restarted);
        const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
        const enabled = await inject("PATCH", `${path}/editing`, { enabled: true }, app);
        assert.equal(enabled.statusCode, 200, enabled.body);
        const policy = () =>
          state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
        const revisions = () =>
          state.read((view) => view.revisions.listRevisions(namespace.id, agent.id));
        const jobs = async () =>
          (
            await pool.query(
              "SELECT * FROM occ.controller_work WHERE namespace_id=$1 ORDER BY idempotency_key",
              [namespace.id],
            )
          ).rows;
        const before = await policy();
        const beforeRevisions = await revisions();
        const beforeJobs = await jobs();
        const admit = sandboxDriver.admitNetworkPolicy;
        let admissions = 0;
        let snapshotReads = 0;
        sandboxDriver.admitNetworkPolicy = function (...args) {
          admissions++;
          if (scenario.fault === "mutate input") {
            args[0][0].host = "unapproved.example.org";
          }
          const snapshot = structuredClone(admit.apply(this, args));
          if (scenario.fault === "dropped scope") {
            delete snapshot.publicOnlyAdditions;
          }
          if (scenario.fault === "driverId") {
            snapshot.driverId = "wrong-driver";
          }
          if (scenario.fault === "implementation") {
            snapshot.implementation = "wrong-implementation";
          }
          if (scenario.fault === "version") {
            snapshot.version++;
          }
          if (scenario.fault === "null defaults") {
            snapshot.defaults = null;
          }
          if (scenario.fault === "array defaults") {
            snapshot.defaults = [];
          }
          if (scenario.fault === "missing defaults") {
            delete snapshot.defaults;
          }
          if (scenario.fault === "later mutation") {
            queueMicrotask(() => {
              snapshot.additions[0].host = "unapproved.example.org";
              snapshot.additions[0].ports[0].to = 444;
            });
          }
          if (scenario.fault === "accessor") {
            let reads = 0;
            Object.defineProperty(snapshot, "additions", {
              enumerable: true,
              get() {
                snapshotReads++;
                return ++reads === 1 ? scenario.input : [second];
              },
            });
          }
          // Keep authentic admission, then perturb only the selected snapshot field.
          return scenario.replacement === undefined
            ? snapshot
            : { ...snapshot, additions: scenario.replacement };
        };
        try {
          if (scenario.name === "within ceiling") {
            let getterReads = 0;
            const raw = {
              ...grant,
              get host() {
                getterReads++;
                return grant.host;
              },
            };
            // HTTP serialization would consume the getter before OCC can reject it.
            await assert.rejects(
              restarted.updateAgentSandboxPolicy(
                fixture.principal.id,
                namespace.id,
                agent.id,
                "networking",
                before.version,
                [raw],
              ),
              (error) => {
                assert.ok(error instanceof ResourceStateConflictError);
                assert.ok(error.details?.some(({ code }) => code === "INVALID_TYPE"));
                return true;
              },
            );
            assert.equal(getterReads, 0);
            assert.equal(admissions, 0);
            assert.deepEqual(await policy(), before);
            assert.deepEqual(await revisions(), beforeRevisions);
            assert.deepEqual(await jobs(), beforeJobs);
          }
          const body = { expectedVersion: before.version, additions: scenario.input };
          const preview = await inject("POST", `${path}/validate`, body, app);
          assert.deepEqual(await policy(), before, "preview must never write policy");
          // Exercise save as well before asserting either refusal: old source persisted
          // Driver-added grants even where protected preview had already refused them.
          const save = await inject("PUT", path, body, app);
          if (scenario.allowed) {
            assert.equal(preview.statusCode, 200, preview.body);
            assert.equal(preview.json().data.success, true, preview.body);
            assert.deepEqual(preview.json().data.data.additions, scenario.input);
            assert.equal(save.statusCode, 200, save.body);
            assert.deepEqual((await policy()).additions, scenario.input);
            assert.equal((await policy()).version, before.version + 1);
          } else {
            assert.deepEqual(await policy(), before, "refusal must not persist any policy change");
            assert.equal(save.statusCode, 409, save.body);
            assert.equal(preview.statusCode, 200, preview.body);
            assert.equal(preview.json().data.success, false, preview.body);
            assert.ok(
              preview
                .json()
                .data.error.details.some(({ code }) => code === (scenario.code ?? "INVALID_VALUE")),
            );
            if (scenario.code === "OUTSIDE_CEILING") {
              assert.equal(admissions, 0, "OCC must refuse the caller before Driver admission");
            } else if (scenario.replacement !== undefined || scenario.fault !== undefined) {
              assert.equal(
                admissions,
                2,
                "both preview and save must inspect the faulty Driver result",
              );
            }
          }
          if (scenario.fault === "accessor") {
            assert.equal(snapshotReads, 2);
          }
          if (scenario.fault !== undefined) {
            assert.equal(admissions, 2);
          }
          assert.deepEqual(await revisions(), beforeRevisions);
          assert.deepEqual(await jobs(), beforeJobs);
        } finally {
          sandboxDriver.admitNetworkPolicy = admit;
        }
      });
    }
  },
);

test(
  "deployment cannot acquire grants from an empty Driver request",
  requiresPostgres,
  async (t) => {
    await t.test(
      "deployment refuses repository policy returned by base Sandbox admission",
      verifyDeploymentRepositoryRefusal,
    );
    const fixture = await createPolicyApp(t);
    const { controller, state, pool, inject, deployAgent, grant, sandboxDriver } = fixture;
    for (const scenario of [
      { name: "saved empty", allowed: true },
      { name: "simulated missing-row read", absent: true, allowed: true },
      { name: "Driver adds to saved empty", injectGrant: true },
      { name: "Driver adds under simulated missing-row read", absent: true, injectGrant: true },
      { name: "Driver returns wrong version", wrongVersion: true },
      { name: "Driver throws private error", producerError: "error" },
      { name: "Driver throws null", producerError: "null" },
      {
        name: "registered external Sandbox without policy support",
        noAdmission: true,
        allowed: true,
      },
    ]) {
      await t.test(scenario.name, async () => {
        const { namespace, agent } = await deployAgent(`Deployment integrity ${scenario.name}`);
        let missingRowReads = 0;
        // Agent creation persists a policy row; occ_app intentionally cannot DELETE it.
        // Simulate only this exact Agent's legacy missing-row observation. All revision,
        // operation and other state calls still use the real PostgreSQL transaction.
        const withMissingRowRead = (view) =>
          Object.create(view, {
            sandboxPolicies: {
              value: Object.create(view.sandboxPolicies, {
                find: {
                  value: async (namespaceId, agentId) => {
                    const actual = await view.sandboxPolicies.find(namespaceId, agentId);
                    if (namespaceId === namespace.id && agentId === agent.id) {
                      assert.ok(actual, "the real PostgreSQL policy row must remain present");
                      assert.deepEqual(actual.additions, []);
                      missingRowReads++;
                      return undefined;
                    }
                    return actual;
                  },
                },
              }),
            },
          });
        const observedState = scenario.absent
          ? {
              read: (work) => state.read((view) => work(withMissingRowRead(view))),
              transact: (work) => state.transact((unit) => work(withMissingRowRead(unit))),
            }
          : state;
        const currentCeiling = await controller.getInstallationSandboxNetworkPolicyCeiling(
          fixture.principal.id,
        );
        await controller.updateInstallationSandboxNetworkPolicyCeiling(
          fixture.principal.id,
          currentCeiling.version,
          [],
        );
        const restarted = new OpenClawController(controller.installation, {
          namespaceLifecycleBindings: [
            sandboxNamespaceLifecycleBinding(controller.selectedDriver("compute"), sandboxDriver),
          ],
          state: observedState,
          recordOperations: true,
          driverConfigurations: [
            {
              capability: "sandbox",
              driverId: sandboxDriver.id,
              implementation: sandboxDriver.implementation,
              definition: OpenShellSandboxDriver,
            },
          ],
        });
        const admit = sandboxDriver.admitNetworkPolicy;
        let admissions = 0;
        let expectedDefaults;
        // Keep the authentic selected Driver's identity/capability contract. Only alter
        // returned additions for faulty-admission cases, before the HTTP request.
        sandboxDriver.admitNetworkPolicy = function (...args) {
          admissions++;
          assert.deepEqual(args[0], []);
          assert.equal(args[1], 1, "empty policy and simulated missing-row fallback use version 1");
          if (scenario.producerError === "error") {
            throw new Error("PRIVATE_PRODUCER_DETAIL");
          }
          if (scenario.producerError === "null") {
            throw null;
          }
          const snapshot = admit.apply(this, args);
          expectedDefaults = snapshot.defaults;
          if (scenario.wrongVersion) {
            return { ...snapshot, version: snapshot.version + 1 };
          }
          return scenario.injectGrant ? { ...snapshot, additions: [grant] } : snapshot;
        };
        try {
          for (const capability of ["iam", "configuration", "compute", "secret"]) {
            const driver = controller.selectedDriver(capability);
            restarted.registerDriver(driver);
            restarted.selectDriver(capability, driver.id);
          }
          if (scenario.noAdmission) {
            // Use an external Sandbox with neither optional policy member.
            const external =
              await import("../fixtures/driver-packages/external-sandbox-driver/index.ts");
            const driver = external.createDriver({
              id: "deployment-no-policy",
              implementation: "deployment-no-policy-fixture",
              configuration: {},
            });
            assert.ok(driver);
            assert.equal(driver.networkPolicy, undefined);
            assert.equal(driver.admitNetworkPolicy, undefined);
            restarted.registerDriver(driver);
            restarted.selectDriver("sandbox", driver.id);
            assert.equal(restarted.selectedDriver("sandbox"), driver);
          } else {
            restarted.registerDriver(sandboxDriver);
            restarted.selectDriver("sandbox", sandboxDriver.id);
            assert.equal(restarted.selectedDriver("sandbox"), sandboxDriver);
          }
          const app = fixture.createApp(restarted);
          const policy = () =>
            state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
          const revisions = () =>
            state.read((view) => view.revisions.listRevisions(namespace.id, agent.id));
          const jobs = async () =>
            (
              await pool.query(
                "SELECT * FROM occ.controller_work WHERE namespace_id=$1 ORDER BY idempotency_key",
                [namespace.id],
              )
            ).rows;
          const beforePolicy = await policy();
          assert.ok(
            beforePolicy,
            "actual PostgreSQL row exists, including simulated missing-row cases",
          );
          assert.deepEqual(beforePolicy.additions, []);
          const beforeRevisions = await revisions();
          const beforeJobs = await jobs();
          const response = await inject(
            "POST",
            `/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
            undefined,
            app,
          );
          assert.equal(response.body.includes("PRIVATE_PRODUCER_DETAIL"), false);
          const afterRevisions = await revisions();
          const afterJobs = await jobs();
          assert.deepEqual(
            await policy(),
            beforePolicy,
            "deployment must not rewrite the saved policy",
          );
          if (scenario.allowed) {
            assert.equal(response.statusCode, 202, response.body);
            const added = afterRevisions.filter(
              ({ id }) => !beforeRevisions.some((row) => row.id === id),
            );
            assert.equal(added.length, 1, "the HTTP request must persist a real revision");
            assert.equal(added[0].id, response.json().data.id);
            assert.equal(added[0].credentialDeployment, undefined);
            if (scenario.noAdmission) {
              assert.equal(added[0].sandboxDriverId, "deployment-no-policy");
              assert.equal(added[0].sandboxPolicy, undefined);
            } else {
              assert.deepEqual(added[0].sandboxPolicy.additions, []);
              assert.deepEqual(added[0].sandboxPolicy.defaults, expectedDefaults);
            }
            assert.ok(
              afterJobs.length > beforeJobs.length,
              "successful deployment must queue reconciliation",
            );
          } else {
            assert.deepEqual(
              afterRevisions,
              beforeRevisions,
              "refusal must not write any revision",
            );
            assert.deepEqual(afterJobs, beforeJobs, "refusal must not queue work");
            assertSandboxSnapshotRefused(response, grant.host);
          }
          assert.equal(admissions, scenario.noAdmission ? 0 : 1);
          assert.equal(missingRowReads > 0, scenario.absent === true);
        } finally {
          sandboxDriver.admitNetworkPolicy = admit;
        }
      });
    }
  },
);

test(
  "Agent policy HTTP admission persists bounded grants without changing an admitted revision",
  requiresPostgres,
  async (t) => {
    const { pool, state, inject, deployAgent, grant, providerRefusalGrant } =
      await createPolicyApp(t);
    const { namespace, agent, revision } = await deployAgent("Sandbox policy");
    const base = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
    const read = await inject("GET", base);
    assert.equal(read.statusCode, 200, read.body);
    const original = read.json().data.policy;
    // A facet is mandatory; unsupported facets cannot read or mutate the network policy.
    assert.equal((await inject("GET", base.replace("/networking", ""))).statusCode, 404);
    for (const facet of ["filesystem", "process"]) {
      const unsupported = base.replace("/networking", `/${facet}`);
      assert.equal((await inject("GET", unsupported)).statusCode, 409);
      assert.equal(
        (await inject("PUT", unsupported, { expectedVersion: 1, additions: [grant] })).statusCode,
        409,
      );
    }

    assert.equal(read.json().data.editingEnabled, false);
    assert.deepEqual(original.additions, []);
    assert.deepEqual(revision.sandboxPolicy.additions, []);
    assert.deepEqual(read.json().data.defaults, revision.sandboxPolicy.defaults);

    // The general Agent endpoint cannot bypass the separately administered editing flag.
    const bypass = await inject("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
      sandboxPolicyEditing: true,
    });
    assert.equal(bypass.statusCode, 400, bypass.body);

    const disabled = await inject("PUT", base, { expectedVersion: 1, additions: [grant] });
    assert.equal(disabled.statusCode, 409, disabled.body);
    const enabled = await inject("PATCH", `${base}/editing`, { enabled: true });
    assert.equal(enabled.statusCode, 200, enabled.body);
    // Discovery returns owner URLs and schema only, with exact-resource authorization.
    const discoveryPath = `/namespaces/${namespace.id}/agents/${agent.id}/driver-configurations`;
    const discovery = await inject("GET", discoveryPath);
    assert.equal(discovery.statusCode, 200, discovery.body);
    const descriptor = discovery.json().data.configurations[0];
    assert.equal(descriptor.driverId, "policy-openshell");
    assert.equal(descriptor.key, "sandbox-network-policy");
    assert.equal(descriptor.actions.validate.href, `${base}/validate`);
    assert.equal(descriptor.actions.save.available, true);
    assert.deepEqual((await inject("GET", base)).json().data.configuration, descriptor);
    const installationDiscovery = await inject("GET", "/installation/driver-configurations");
    assert.equal(installationDiscovery.statusCode, 200, installationDiscovery.body);
    assert.equal(installationDiscovery.json().data.configurations[0].key, "startup");
    assert.deepEqual(installationDiscovery.json().data.configurations[0].actions, {});
    assert.equal(
      Object.hasOwn(installationDiscovery.json().data.configurations[0], "configuration"),
      false,
    );
    const beforePreview = await pool.query(
      "SELECT count(*) AS count FROM occ.controller_work WHERE namespace_id=$1",
      [namespace.id],
    );
    const invalid = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [{ ...grant, ports: [{ from: 70000, to: "bad" }], host: "bad..host" }],
    });
    assert.equal(invalid.statusCode, 200, invalid.body);
    assert.equal(invalid.json().data.success, false);
    assert.ok(
      invalid.json().data.error.details.some(({ path }) => path === "/additions/0/ports/0/from"),
    );
    assert.ok(
      invalid.json().data.error.details.some(({ path }) => path === "/additions/0/ports/0/to"),
    );
    const invalidEnvelope = await inject("POST", `${base}/validate`, {
      expectedVersion: "wrong",
      additions: [],
    });
    assert.equal(invalidEnvelope.statusCode, 400, invalidEnvelope.body);
    const providerRefusal = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [providerRefusalGrant],
    });
    assert.equal(providerRefusal.statusCode, 200, providerRefusal.body);
    assert.equal(providerRefusal.json().data.success, false);
    assert.equal(providerRefusal.json().data.error.details[0].path, "/additions");
    const preview = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [grant],
    });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(preview.json().data, {
      success: true,
      data: { additions: [grant], restrictions: [] },
    });
    // An omitted selector applies to every process, even under a single-executable ceiling.
    const { binary: _binary, ...omitted } = grant;
    const broadPreview = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [omitted],
    });
    assert.equal(broadPreview.json().data.error.details[0].code, "OUTSIDE_CEILING");
    for (const invalid of [
      { ...grant, binary: null },
      { ...omitted, subject: "agent" },
      { ...grant, subject: "agent" },
    ]) {
      const result = await inject("POST", `${base}/validate`, {
        expectedVersion: 1,
        additions: [invalid],
      });
      assert.equal(result.json().data.success, false, result.body);
    }
    const range = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [{ ...grant, ports: [{ from: 444, to: 443 }] }],
    });
    assert.equal(range.json().data.error.details[0].code, "INVALID_RANGE");
    assert.equal((await inject("GET", base)).json().data.policy.version, 1);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT count(*) AS count FROM occ.controller_work WHERE namespace_id=$1",
          [namespace.id],
        )
      ).rows,
      beforePreview.rows,
    );

    const broad = await inject("PUT", base, {
      expectedVersion: 1,
      additions: [{ ...grant, host: "*.example.org" }],
    });
    assert.equal(broad.statusCode, 409, broad.body);
    const wrongBinary = await inject("PUT", base, {
      expectedVersion: 1,
      additions: [{ ...grant, binary: "/usr/bin/python3" }],
    });
    assert.equal(wrongBinary.statusCode, 409, wrongBinary.body);
    const wrongPort = await inject("PUT", base, {
      expectedVersion: 1,
      additions: [{ ...grant, ports: [{ from: 443, to: 444 }] }],
    });
    assert.equal(wrongPort.statusCode, 409, wrongPort.body);

    const changed = await inject("PUT", base, { expectedVersion: 1, additions: [grant] });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(changed.json().data.version, 2);
    assert.deepEqual(changed.json().data.additions, [grant]);
    const stale = await inject("PUT", base, { expectedVersion: 1, additions: [] });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(
      (await inject("POST", `${base}/validate`, { expectedVersion: 1, additions: [grant] }))
        .statusCode,
      409,
    );
    assert.deepEqual(
      (await state.read((view) => view.revisions.findRevision(namespace.id, agent.id, revision.id)))
        .sandboxPolicy.additions,
      [],
      "saving a policy must preserve immutable deployment evidence",
    );

    // Disabling edits preserves approved grants; explicit redeployment consumes the desired policy.
    const off = await inject("PATCH", `${base}/editing`, { enabled: false });
    assert.equal(off.statusCode, 200, off.body);
    assert.deepEqual((await inject("GET", base)).json().data.policy.additions, [grant]);
    assert.equal(
      (await inject("PUT", base, { expectedVersion: 2, additions: [] })).statusCode,
      409,
    );
    const deployed = await inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`);
    assert.equal(deployed.statusCode, 202, deployed.body);
    const saved = await state.read((view) =>
      view.revisions.findRevision(namespace.id, agent.id, deployed.json().data.id),
    );
    assert.deepEqual(saved.sandboxPolicy.additions, [grant]);
    assert.equal(saved.sandboxPolicy.version, 2);
    assert.deepEqual(saved.sandboxPolicy.defaults, revision.sandboxPolicy.defaults);

    // Database ownership and document constraints protect persistence even outside HTTP admission.
    await assert.rejects(
      pool.query(
        "UPDATE occ.sandbox_policies SET document = jsonb_set(document,'{agentId}',to_jsonb($2::text)) WHERE id = $1",
        [original.id, `agt_${randomUUID()}`],
      ),
      { code: "23514" },
    );
    await assert.rejects(
      pool.query(
        "UPDATE occ.sandbox_policies SET document = jsonb_set(document,'{additions}', $2::jsonb) WHERE id = $1",
        [original.id, JSON.stringify([{ ...grant, ports: [{ from: 444, to: 443 }] }])],
      ),
      { code: "23514" },
    );
    await inject("PATCH", `${base}/editing`, { enabled: true });
    // Agent update authority cannot substitute for the independent policy-resource check.
    const restriction = `restriction-${randomUUID()}`;
    await pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'update','sandbox_policy',$3,'deny')",
      [restriction, namespace.id, original.id],
    );
    assert.equal(
      (await inject("POST", `${base}/validate`, { expectedVersion: 2, additions: [grant] }))
        .statusCode,
      403,
    );
    const withoutEdit = (await inject("GET", discoveryPath)).json().data.configurations[0];
    assert.equal(withoutEdit.actions.save.available, false);
    // Owner read denial filters discovery without weakening the policy read endpoint.
    const readRestriction = `restriction-${randomUUID()}`;
    await pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'read','sandbox_policy',$3,'deny')",
      [readRestriction, namespace.id, original.id],
    );
    assert.deepEqual((await inject("GET", discoveryPath)).json().data.configurations, []);
    assert.equal((await inject("GET", base)).statusCode, 403);
    const refused = await inject("PUT", base, { expectedVersion: 2, additions: [grant] });
    assert.equal(refused.statusCode, 403, refused.body);
    const denial = await waitFor("policy denial records", async () => {
      const result = await pool.query(
        "SELECT actor_id FROM occ.audit_events WHERE kind = 'authorization_denial' AND details#>>'{__occAuditMetadata,authorization,resource,id}' = $1",
        [original.id],
      );
      return result.rowCount > 0 ? result : undefined;
    });
    assert.ok(denial.rowCount > 0, "the exact-resource authorization denial must be attributable");

    const other = await deployAgent("Independent policy authority");
    const otherBase = `/namespaces/${other.namespace.id}/agents/${other.agent.id}/sandbox-policy/networking`;
    const crossNamespace = await inject(
      "GET",
      `/namespaces/${namespace.id}/agents/${other.agent.id}/sandbox-policy/networking`,
    );
    assert.equal(crossNamespace.statusCode, 404, crossNamespace.body);
    assert.equal(
      (await inject("PATCH", `${otherBase}/editing`, { enabled: true })).statusCode,
      200,
    );
    // Policy-resource update permission alone cannot replace exact-Agent manage_policy.
    await pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'manage_policy','agent',$3,'deny')",
      [`restriction-${randomUUID()}`, other.namespace.id, other.agent.id],
    );
    const agentRefused = await inject("PUT", otherBase, { expectedVersion: 1, additions: [grant] });
    assert.equal(agentRefused.statusCode, 403, agentRefused.body);
    assert.deepEqual((await inject("GET", otherBase)).json().data.policy.additions, []);
  },
);

test(
  "live apply saves edits and enqueues their exact snapshot atomically",
  requiresPostgres,
  async (t) => {
    await t.test("live apply refuses repository policy returned by base Sandbox admission", (t) =>
      verifyLiveRepositoryRefusal(t, false),
    );
    await t.test(
      "live apply refuses unsolicited repository policy when replacing a saved grant",
      (t) => verifyLiveRepositoryRefusal(t, true),
    );
    const { app, state, pool, inject, deployAgent, grant, providerRefusalGrant } =
      await createPolicyApp(t, true);
    const directory = await temporaryDirectory(t, "oce-policy-cli-");
    const cli = join(directory, "occ");
    const execute = promisify(execFile);
    await execute("go", ["build", "-trimpath", "-o", cli, "./cmd/occ"]);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const replacement = { ...providerRefusalGrant, id: "ports-demo", ports: grant.ports };
    for (const { name, additions, incompatibleDefaults } of [
      { name: "replace saved grants", additions: [replacement] },
      { name: "clear saved grants", additions: [] },
      {
        name: "roll back edits refused by frozen defaults",
        additions: [],
        incompatibleDefaults: true,
      },
    ]) {
      await t.test(name, async (t) => {
        const {
          namespace,
          agent,
          revision: previous,
        } = await deployAgent("Atomic policy application");
        await state.transact(async (unit) => {
          await unit.namespaces.lockNamespace(namespace.id);
          const selected = await unit.agents.compareAndSetActiveRevision(
            namespace.id,
            agent.id,
            undefined,
            previous.id,
          );
          assert.equal(selected?.activeRevisionId, previous.id);
        });
        const revision = await state.transact(async (unit) => {
          await unit.namespaces.lockNamespace(namespace.id);
          const target = await unit.revisions.createRevision({
            ...previous,
            id: `rev_${randomUUID()}`,
            revision: previous.revision + 1,
            // The rollback case models a persisted rule name the current Driver reserves.
            sandboxPolicy: incompatibleDefaults
              ? {
                  ...previous.sandboxPolicy,
                  defaults: {
                    "oce-agent-legacy": {
                      ...previous.sandboxPolicy.defaults["python-default"],
                      name: "oce-agent-legacy",
                    },
                  },
                }
              : previous.sandboxPolicy,
          });
          const selected = await unit.agents.compareAndSetActiveRevision(
            namespace.id,
            agent.id,
            previous.id,
            target.id,
          );
          assert.equal(selected?.activeRevisionId, target.id);
          return target;
        });
        const namespacePath = `/namespaces/${namespace.id}`;
        const path = `${namespacePath}/agents/${agent.id}/sandbox-policy/networking`;
        const enabled = await inject("PATCH", `${path}/editing`, { enabled: true });
        assert.equal(enabled.statusCode, 200, enabled.body);
        const seeded = await inject("PUT", path, { expectedVersion: 1, additions: [grant] });
        assert.equal(seeded.statusCode, 200, seeded.body);
        const readPolicy = () =>
          state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
        const before = await readPolicy();
        assert.deepEqual(before.additions, [grant]);
        const work = async () =>
          (
            await pool.query(
              `SELECT idempotency_key, work_kind, namespace_id, agent_id, revision_id,
                      namespace_target, agent_target, actor_id, state, attempt_count,
                      encode(sha256(convert_to(to_jsonb(work)::text, 'UTF8')), 'hex') AS row_digest
               FROM occ.controller_work AS work WHERE namespace_id=$1
               ORDER BY idempotency_key`,
              [namespace.id],
            )
          ).rows;
        const audits = async () => {
          await waitUntil(
            "policy audit snapshot",
            () => state.auditDelivery.health().queuedEvents === 0,
          );
          return pool.query(
            "SELECT id FROM occ.audit_events WHERE kind='mutation' AND outcome='success' AND resource_id=$1 ORDER BY id",
            [before.id],
          );
        };
        if (incompatibleDefaults) {
          const workBefore = await work();
          const auditBefore = (await audits()).rows;
          const body = { expectedVersion: before.version, additions };
          const refused = await inject("POST", `${path}/apply`, {
            ...body,
            revisionId: revision.id,
          });
          assert.equal(refused.statusCode, 409, refused.body);
          assert.equal(
            refused.json().error.message,
            "The Sandbox Driver cannot enforce the complete requested policy.",
          );
          assert.deepEqual(await readPolicy(), before);
          assert.deepEqual(await work(), workBefore);
          assert.deepEqual((await audits()).rows, auditBefore);
          // The same edit commits through ordinary save, which admits against current defaults.
          const saved = await inject("PUT", path, body);
          assert.equal(saved.statusCode, 200, saved.body);
          assert.equal(saved.json().data.version, before.version + 1);
          assert.deepEqual(saved.json().data.additions, additions);
          return;
        }
        const iamPath = `${namespacePath}/iam`;
        const caller = await inject("POST", `${iamPath}/service-principals`, {});
        assert.equal(caller.statusCode, 201, caller.body);
        const callerId = caller.json().data.id;
        const role = await inject("POST", `${iamPath}/roles`, {
          permissions: [
            { action: "manage_policy", resourceKind: "agent" },
            { action: "read", resourceKind: "sandbox_policy" },
            { action: "update", resourceKind: "sandbox_policy" },
          ],
        });
        assert.equal(role.statusCode, 201, role.body);
        for (const [resourceKind, resourceId] of [
          ["agent", agent.id],
          ["sandbox_policy", before.id],
        ]) {
          const binding = await inject("POST", `${iamPath}/access-bindings`, {
            subjectKind: "identity",
            subjectId: callerId,
            roleId: role.json().data.id,
            resourceKind,
            resourceId,
          });
          assert.equal(binding.statusCode, 201, binding.body);
        }
        const issued = await inject("POST", "/api/auth/service-keys", {
          servicePrincipalId: callerId,
          namespaceId: namespace.id,
          name: "policy-cli",
          expiresIn: 86_400,
        });
        assert.equal(issued.statusCode, 201, "issue the Namespace service key");
        const keyId = issued.json().data.id;
        t.after(async () => {
          const revoked = await inject("DELETE", `/api/auth/service-keys/${keyId}`);
          assert.equal(revoked.statusCode, 200, "revoke the Namespace service key");
        });
        const keyFile = join(directory, `${namespace.id}-key.json`);
        const policyFile = join(directory, `${namespace.id}-policy.json`);
        await writeFile(keyFile, issued.body, { mode: 0o600 });
        const applyFromFile = async (target) => {
          await writeFile(policyFile, JSON.stringify({ ...target, additions }), { mode: 0o600 });
          return execute(cli, [
            "--url",
            origin,
            "--namespace",
            namespace.id,
            "--service-key-file",
            keyFile,
            "--output",
            "json",
            "agent",
            "policy",
            "apply",
            agent.id,
            "--file",
            policyFile,
          ]);
        };
        const workBefore = await work();
        const auditBefore = (await audits()).rows;
        for (const target of [
          { expectedVersion: before.version, revisionId: previous.id },
          { expectedVersion: before.version - 1, revisionId: revision.id },
        ]) {
          await assert.rejects(applyFromFile(target), {
            code: 1,
            stderr: /HTTP 409.*The Agent, revision, editing setting, or policy changed/,
          });
          assert.deepEqual(await readPolicy(), before);
          assert.deepEqual(await work(), workBefore);
          assert.deepEqual((await audits()).rows, auditBefore);
        }
        const { stdout } = await applyFromFile({
          expectedVersion: before.version,
          revisionId: revision.id,
        });
        const returned = JSON.parse(stdout);
        const version = before.version + 1;
        assert.equal(returned.version, version);
        assert.deepEqual(returned.additions, additions);
        assert.equal(returned.application.state, "pending");
        assert.equal(returned.application.revisionId, revision.id);
        assert.equal(returned.application.policyVersion, version);
        assert.equal(returned.application.requestedBy, callerId);
        const stored = await readPolicy();
        const { snapshot, ...application } = stored.application;
        assert.deepEqual(application, returned.application);
        assert.equal(stored.version, version);
        assert.deepEqual(stored.additions, additions);
        assert.deepEqual(snapshot, {
          ...revision.sandboxPolicy,
          version,
          additions,
        });
        const key = `agent:${agent.id}:reconcile:sandbox_policy:${application.id}`;
        const queued = await work();
        assert.deepEqual(
          queued.filter((row) => row.idempotency_key !== key),
          workBefore,
        );
        const added = queued.filter((row) => row.idempotency_key === key);
        assert.equal(added.length, 1);
        assert.partialDeepStrictEqual(added[0], {
          idempotency_key: key,
          work_kind: "lifecycle",
          namespace_id: namespace.id,
          agent_id: agent.id,
          revision_id: null,
          namespace_target: null,
          agent_target: "sandbox_policy",
          actor_id: callerId,
          state: "queued",
          attempt_count: 0,
        });
      });
    }
  },
);

function assertSandboxSnapshotRefused(response, canary, message) {
  assert.equal(response.statusCode, 409, message);
  assert.equal(
    response.json().error.message,
    "The Sandbox Driver cannot enforce the complete requested policy.",
  );
  assert.deepEqual(response.json().error.details, [
    {
      path: "",
      code: "INVALID_VALUE",
      message: "The selected Driver could not validate the configuration.",
    },
  ]);
  assert.ok(!response.body.includes(canary), "diagnostics must not echo Driver grants");
}

// Observe the optional Compute admission without making an absent hook callable.
function observeComputeAdmission(t, computeDriver) {
  if (computeDriver.admitRevision !== undefined) {
    const admission = t.mock.method(computeDriver, "admitRevision");
    return () => admission.mock.callCount();
  }
  // The passive fixture has no implementation. Count the optional lookup on a healthy deploy.
  const original = Object.getOwnPropertyDescriptor(computeDriver, "admitRevision");
  let lookups = 0;
  Object.defineProperty(computeDriver, "admitRevision", {
    configurable: true,
    get() {
      lookups++;
      return undefined;
    },
  });
  t.after(() => {
    if (original) {
      Object.defineProperty(computeDriver, "admitRevision", original);
    } else {
      delete computeDriver.admitRevision;
    }
  });
  return () => lookups;
}

// The Driver must return the injected field. A thrown error can produce the same public refusal.
async function observeRepositoryRefusal(t, fixture, agent, expectedAdmission) {
  const { computeDriver, pool, sandboxDriver, state } = fixture;
  const scope = [agent.namespaceId, agent.id];
  const admissionChecks = observeComputeAdmission(t, computeDriver);
  const prepare = t.mock.method(computeDriver, "prepareRevision");
  const observe = async () => {
    // Setup can still have successful audit events in flight when the request returns.
    await waitUntil("policy audit snapshot", () => state.auditDelivery.health().queuedEvents === 0);
    return {
      ...(await state.read(async (view) => ({
        agent: await view.agents.findAgent(...scope),
        policy: await view.sandboxPolicies.find(...scope),
        revisions: await view.revisions.listRevisions(...scope),
      }))),
      queued: (
        await pool.query(
          `SELECT ARRAY(SELECT encode(sha256(convert_to(to_jsonb(w)::text, 'UTF8')), 'hex')
                        FROM occ.controller_work w WHERE namespace_id=$1 ORDER BY idempotency_key) AS jobs,
                  ARRAY(SELECT idempotency_key FROM occ.controller_work
                        WHERE namespace_id=$1 AND state='queued' ORDER BY idempotency_key) AS queued_keys,
                  ARRAY(SELECT encode(sha256(convert_to(to_jsonb(p)::text, 'UTF8')), 'hex')
                        FROM occ.agent_provisioning_work p WHERE namespace_id=$1 ORDER BY work_id) AS provisioning,
                  ARRAY(SELECT encode(sha256(convert_to(to_jsonb(a)::text, 'UTF8')), 'hex')
                        FROM occ.audit_events a WHERE namespace_id=$1 AND outcome='success' ORDER BY id) AS successes`,
          [agent.namespaceId],
        )
      ).rows[0],
      admissionChecks: admissionChecks(),
      compute: [prepare.mock.callCount(), computeDriver.calls.length],
    };
  };
  const before = await observe();
  assert.ok(before.policy && !Object.hasOwn(before.policy, "repositoryNetworkPolicy"));
  const grant = { repository: "fixture/unsolicited-repository", access: "write" };
  const policy = admitRepositoryNetworkPolicy([grant], [grant]);
  assert.ok(policy);
  const admit = sandboxDriver.admitNetworkPolicy;
  const admission = t.mock.fn(admit);
  // A replacement first validates against current defaults. Fault only the active revision.
  const sandboxAdmission = t.mock.method(sandboxDriver, "admitNetworkPolicy", function (...args) {
    const target = expectedAdmission && args[2] === undefined ? admit : admission;
    return target.apply(this, args);
  });
  async function refuse(request, repositoryNetworkPolicy, enumerable = true) {
    const calls = admission.mock.callCount();
    const allCalls = sandboxAdmission.mock.callCount();
    admission.mock.mockImplementationOnce(function (...args) {
      return Object.defineProperty({ ...admit.apply(this, args) }, "repositoryNetworkPolicy", {
        value: repositoryNetworkPolicy,
        enumerable,
      });
    });
    const response = await request();
    assert.equal(admission.mock.callCount(), calls + 1);
    const call = admission.mock.calls.at(-1);
    const field = Object.getOwnPropertyDescriptor(call.result, "repositoryNetworkPolicy");
    assert.ok(field);
    assert.equal(field.enumerable, enumerable);
    assert.deepEqual(field.value, repositoryNetworkPolicy);
    if (expectedAdmission) {
      assert.equal(sandboxAdmission.mock.callCount(), allCalls + 2);
      assert.ok(sandboxAdmission.mock.calls[allCalls].result);
      assert.deepEqual(call.arguments.slice(0, 3), expectedAdmission);
    }
    assertSandboxSnapshotRefused(
      response,
      grant.repository,
      enumerable ? undefined : "non-enumerable repository policy must be refused before copying",
    );
    assert.deepEqual(await observe(), before);
  }
  return { before, policy, refuse, observe };
}

async function verifyDeploymentRepositoryRefusal(t) {
  const fixture = await createPolicyApp(t, true);
  const { deployAgent, inject } = fixture;
  const { namespace, agent: starter } = await deployAgent("Repository policy fixture");
  // First deployment: incompatible revision history cannot explain a refusal.
  const agents = `/namespaces/${namespace.id}/agents`;
  const created = await inject("POST", agents, {
    name: "First deploy",
    executionMode: "dedicated",
    configurationId: starter.configurationId,
    harnessAuth: { method: "runtime" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agent = created.json().data;
  const { before, policy, refuse, observe } = await observeRepositoryRefusal(t, fixture, agent);
  assert.deepEqual(before.revisions, []);
  const deploy = () => inject("POST", `${agents}/${agent.id}/deploy`);
  await t.test("unsolicited repository grant", () => refuse(deploy, policy));
  await t.test("own repository policy field set to undefined", async () => {
    // Copying drops a non-enumerable field. Check it before the ordinary undefined case.
    for (const enumerable of [false, true]) {
      await refuse(deploy, undefined, enumerable);
    }
  });
  await t.test("ordinary deployment", async () => {
    const response = await deploy();
    assert.equal(response.statusCode, 202, response.body);
    const { revisions, admissionChecks } = await observe();
    assert.equal(admissionChecks, before.admissionChecks + 1);
    const deployed = revisions.find(({ id }) => id === response.json().data.id);
    assert.equal(Object.hasOwn(deployed.sandboxPolicy, "repositoryNetworkPolicy"), false);
  });
}

async function verifyLiveRepositoryRefusal(t, replace) {
  const fixture = await createPolicyApp(t, true);
  const { deployAgent, inject, state, grant, providerRefusalGrant } = fixture;
  const { namespace, agent, revision } = await deployAgent("Live application repository policy");
  assert.equal(revision.executionAdmission.mode, "unprotected");
  // Live apply targets the active revision. Make the ordinary fixture revision active first.
  await state.transact(async (unit) => {
    await unit.namespaces.lockNamespace(namespace.id);
    const active = await unit.agents.compareAndSetActiveRevision(
      namespace.id,
      agent.id,
      undefined,
      revision.id,
    );
    assert.equal(active?.activeRevisionId, revision.id);
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
  const enabled = await inject("PATCH", `${path}/editing`, { enabled: true });
  assert.equal(enabled.statusCode, 200, enabled.body);
  const additions = [{ ...providerRefusalGrant, id: "ports-demo", ports: grant.ports }];
  let expectedAdmission;
  if (replace) {
    const seeded = await inject("PUT", path, { expectedVersion: 1, additions: [grant] });
    assert.equal(seeded.statusCode, 200, seeded.body);
    expectedAdmission = [
      additions,
      seeded.json().data.version + 1,
      revision.sandboxPolicy.defaults,
    ];
  }
  const observer = await observeRepositoryRefusal(t, fixture, agent, expectedAdmission);
  const { before, policy, refuse, observe } = observer;
  if (replace) {
    assert.deepEqual(before.policy.additions, [grant]);
  }
  const version = before.policy.version + 1;
  const body = { expectedVersion: before.policy.version, revisionId: revision.id };
  const request = replace ? { ...body, additions } : body;
  const apply = () => inject("POST", `${path}/apply`, request);
  await refuse(apply, policy);
  const accepted = await apply();
  assert.equal(accepted.statusCode, 202, accepted.body);
  const after = await observe();
  const { application } = after.policy;
  assert.equal(application.id, accepted.json().data.application.id);
  assert.equal(application.state, "pending");
  assert.equal(Object.hasOwn(application.snapshot, "repositoryNetworkPolicy"), false);
  if (replace) {
    assert.equal(after.policy.version, version);
    assert.deepEqual(after.policy.additions, additions);
    assert.equal(application.revisionId, revision.id);
    assert.equal(application.policyVersion, version);
    assert.deepEqual(application.snapshot, { ...revision.sandboxPolicy, version, additions });
    const key = `agent:${agent.id}:reconcile:sandbox_policy:${application.id}`;
    assert.equal(after.queued.jobs.length, before.queued.jobs.length + 1);
    assert.deepEqual(
      after.queued.queued_keys.toSorted(),
      [...before.queued.queued_keys, key].sort(),
    );
  }
}

registerSandboxPolicyWorkerRecovery(createPolicyApp);

test(
  "a looser Driver contribution cannot widen the shared grant rules or the ceiling",
  requiresPostgres,
  async (t) => {
    const { inject, deployAgent, grant } = await createPolicyApp(t, false, { laxDriver: true });
    const { namespace, agent } = await deployAgent("Lax policy Driver");
    const base = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
    assert.equal((await inject("PATCH", `${base}/editing`, { enabled: true })).statusCode, 200);
    // The shared rules refuse an empty port list before ceiling coverage is considered.
    const empty = await inject("POST", `${base}/validate`, {
      expectedVersion: 1,
      additions: [{ ...grant, host: "outside.example.net", ports: [] }],
    });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(empty.json().data.error.details, [
      {
        path: "/additions/0/ports",
        code: "INVALID_VALUE",
        message: "Configuration does not satisfy minItems.",
      },
    ]);
    // A reversed range on a delegated executable and host is refused, not stored.
    const reversed = await inject("PUT", base, {
      expectedVersion: 1,
      additions: [{ ...grant, ports: [{ from: 65535, to: 1 }] }],
    });
    assert.equal(reversed.statusCode, 409, reversed.body);
    assert.deepEqual(reversed.json().error.details, [
      {
        path: "/additions/0/ports/0/to",
        code: "INVALID_RANGE",
        message: "The end port must be at least the start port.",
      },
    ]);
    const saved = (await inject("GET", base)).json().data.policy;
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.additions, []);
  },
);

test(
  "restarted controller rechecks a reduced ceiling before saving, applying, or deploying",
  requiresPostgres,
  async (t) => {
    const omitted = {
      id: "catalog",
      host: "catalog.example.org",
      ports: [{ from: 8080, to: 8084 }],
    };
    const grant = { ...omitted, binary: "/**" };
    const fixture = await createPolicyApp(t, false, {
      ceiling: [
        { ...grant, host: "*.example.org" },
        { ...grant, id: "private", ports: [{ from: 8081, to: 8082 }] },
      ],
    });
    const { state, controller, pool, inject, deployAgent, sandboxDriver } = fixture;
    const { namespace, agent, revision } = await deployAgent("Ceiling restart");
    // The fixture activates a real admitted revision; this test proves HTTP admission, not provider effects.
    await state.transact(async (unit) => {
      await unit.namespaces.lockNamespace(namespace.id);
      await unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, undefined, revision.id);
    });
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
    assert.equal((await inject("PATCH", `${path}/editing`, { enabled: true })).statusCode, 200);
    // Only the wire input may omit the selector. Both forms must freeze the same scope.
    for (const addition of [omitted, grant]) {
      const preview = await inject("POST", `${path}/validate`, {
        expectedVersion: 1,
        additions: [addition],
      });
      assert.deepEqual(preview.json().data.data.additions, [grant]);
    }
    const saved = await inject("PUT", path, { expectedVersion: 1, additions: [omitted] });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().data.additions, [grant]);
    const previous = (await inject("GET", path)).json().data.policy;
    assert.deepEqual(previous.additions, [grant]);
    // Exact spelling cannot turn wildcard authority into private access. The exact
    // ceiling allows private DNS only on the middle two ports of the saved range.
    const version = await inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`);
    assert.equal(version.statusCode, 202, version.body);
    const admitted = await state.read((view) =>
      view.revisions.findRevision(namespace.id, agent.id, version.json().data.id),
    );
    assert.deepEqual(admitted.sandboxPolicy.additions, [grant]);
    assert.deepEqual(admitted.sandboxPolicy.publicOnlyAdditions, [
      {
        id: grant.id,
        ports: [
          { from: 8080, to: 8080 },
          { from: 8083, to: 8084 },
        ],
      },
    ]);
    const jobs = await pool.query(
      "SELECT count(*) AS count FROM occ.controller_work WHERE namespace_id=$1",
      [namespace.id],
    );
    // The administrator tightens the saved Installation ceiling through its owner route.
    // The restarted controller and worker must read this value instead of a startup seed.
    const ceiling = await inject("GET", "/installation/sandbox-network-policy-ceiling");
    assert.equal(
      (
        await inject("PUT", "/installation/sandbox-network-policy-ceiling", {
          expectedVersion: ceiling.json().data.version,
          rules: [],
        })
      ).statusCode,
      200,
    );
    const restarted = new OpenClawController(controller.installation, {
      namespaceLifecycleBindings: [
        sandboxNamespaceLifecycleBinding(controller.selectedDriver("compute"), sandboxDriver),
      ],
      state,
      recordOperations: false,
      driverConfigurations: [
        {
          capability: "sandbox",
          driverId: sandboxDriver.id,
          implementation: sandboxDriver.implementation,
          definition: OpenShellSandboxDriver,
        },
      ],
    });
    for (const capability of ["iam", "configuration", "compute", "secret", "sandbox"]) {
      const driver = controller.selectedDriver(capability);
      restarted.registerDriver(driver);
      restarted.selectDriver(capability, driver.id);
    }
    const app = fixture.createApp(restarted);
    const revisions = await state.read((view) =>
      view.revisions.listRevisions(namespace.id, agent.id),
    );
    for (const [method, url, body] of [
      ["PUT", path, { expectedVersion: 2, additions: [grant] }],
      ["POST", `${path}/apply`, { expectedVersion: 2, revisionId: revision.id }],
      ["POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`, undefined],
    ]) {
      const refused = await inject(method, url, body, app);
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(
        refused.json().error.message,
        "The requested network policy exceeds the Installation delegation ceiling.",
      );
      assert.deepEqual(refused.json().error.details, [
        {
          path: "/additions/0",
          code: "OUTSIDE_CEILING",
          message: GRANT_EXCEEDS_CEILING,
        },
      ]);
    }
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisions(namespace.id, agent.id)),
      revisions,
    );
    assert.deepEqual((await inject("GET", path, undefined, app)).json().data.policy, previous);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT count(*) AS count FROM occ.controller_work WHERE namespace_id=$1",
          [namespace.id],
        )
      ).rows,
      jobs.rows,
    );
    // Finding 2151: a deployer without SandboxPolicy read gets the read refusal. The ceiling's
    // named 409 would tell them that saved additions exist.
    await pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'read','sandbox_policy',$3,'deny')",
      [`restriction-${randomUUID()}`, namespace.id, previous.id],
    );
    const unreadable = await inject(
      "POST",
      `/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
      undefined,
      app,
    );
    assert.equal(unreadable.statusCode, 403, unreadable.body);
    assert.equal(Object.hasOwn(unreadable.json().error, "details"), false, unreadable.body);
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisions(namespace.id, agent.id)),
      revisions,
    );
    // Finding 2874: live application with update but not read gets the read refusal, not the
    // ceiling's 409 naming the saved additions, and requests nothing.
    const unreadableApply = await inject(
      "POST",
      `${path}/apply`,
      { expectedVersion: 2, revisionId: revision.id },
      app,
    );
    assert.equal(unreadableApply.statusCode, 403, unreadableApply.body);
    assert.equal(Object.hasOwn(unreadableApply.json().error, "details"), false);
    // The refusal names the grant the API contract and the CLI list for apply.
    assert.equal(
      unreadableApply.json().error.message,
      callerDenied("SandboxPolicy read", `SandboxPolicy ${previous.id}`),
    );
    const unreadableEdits = await inject(
      "POST",
      `${path}/apply`,
      { expectedVersion: 2, revisionId: revision.id, additions: [] },
      app,
    );
    assert.equal(unreadableEdits.statusCode, 403, unreadableEdits.body);
    assert.equal(unreadableEdits.json().error.message, unreadableApply.json().error.message);
    assert.equal(Object.hasOwn(unreadableEdits.json().error, "details"), false);
    assert.equal(Object.hasOwn(unreadableEdits.json(), "data"), false);
    assert.deepEqual(
      await state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id)),
      previous,
    );
    // Update alone still saves. Apply returns the saved policy, so read is required even when
    // the saved version has no additions to admit.
    const emptied = await inject("PUT", path, { expectedVersion: 2, additions: [] }, app);
    assert.equal(emptied.statusCode, 200, emptied.body);
    const emptyApply = await inject(
      "POST",
      `${path}/apply`,
      { expectedVersion: 3, revisionId: revision.id },
      app,
    );
    assert.equal(emptyApply.statusCode, 403, emptyApply.body);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT document->'application' AS application FROM occ.sandbox_policies WHERE id=$1",
          [previous.id],
        )
      ).rows,
      [{ application: null }],
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT count(*) AS count FROM occ.controller_work WHERE namespace_id=$1",
          [namespace.id],
        )
      ).rows,
      jobs.rows,
    );
  },
);

// These scenarios use the real worker queue and controller admission. They stop before
// provider effects; the registered OpenShell QA workflow proves loaded policy and traffic.
test(
  "worker rechecks saved ceiling after admission and fails closed on lost state",
  requiresPostgres,
  async (t) => {
    const fixture = await createPolicyApp(t, true, {
      poolOptions: { options: "-c default_transaction_isolation=repeatable\\ read" },
    });
    const { pool, state, inject, deployAgent, grant, sandboxDriver } = fixture;
    assert.equal(
      (await pool.query("SHOW default_transaction_isolation")).rows[0]
        .default_transaction_isolation,
      "repeatable read",
    );
    const migrator = new pg.Pool({
      connectionString: localMigratorDatabaseUrl(fixture.databaseUrl),
      max: 1,
    });
    t.after(() => migrator.end());
    const saveCeiling = async (rules) => {
      const current = await inject("GET", "/installation/sandbox-network-policy-ceiling");
      const saved = await inject("PUT", "/installation/sandbox-network-policy-ceiling", {
        expectedVersion: current.json().data.version,
        rules,
      });
      assert.equal(saved.statusCode, 200, saved.body);
    };
    await t.test("admission ordered after a ceiling update uses its committed rules", async () => {
      const { namespace, agent } = await deployAgent("Concurrent ceiling admission");
      const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
      assert.equal((await inject("PATCH", `${path}/editing`, { enabled: true })).statusCode, 200);
      assert.equal(
        (
          await inject("POST", `${path}/validate`, { expectedVersion: 1, additions: [grant] })
        ).json().data.success,
        true,
      );
      const independent = await deployAgent("Stop independent of policy admission");
      const locked = Promise.withResolvers();
      const replace = Promise.withResolvers();
      const update = fixture.controller.transact(
        async (unit) => {
          await unit.installations.holdSandboxNetworkPolicyCeiling("exclusive");
          locked.resolve();
          await replace.promise;
          const previous = await unit.installations.getSandboxNetworkPolicyCeiling();
          await fixture.controller.updateInstallationSandboxNetworkPolicyCeiling(
            fixture.principal.id,
            previous.version,
            [],
          );
        },
        { readCommitted: true },
      );
      await locked.promise;
      let admission;
      let stop;
      let stopped;
      try {
        admission = inject("PUT", path, { expectedVersion: 1, additions: [grant] });
        // Observe PostgreSQL waiting on the shared admission lock, before any Namespace/Agent lock.
        await waitFor("Agent admission waits for the ceiling owner transaction", async () => {
          const waiting = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock_shared%' LIMIT 1",
          );
          return waiting.rowCount === 1 ? true : undefined;
        });
        // Stopping a different Namespace does not admit policy. It must complete while
        // the Installation write and policy-dependent save are still waiting.
        stop = inject(
          "POST",
          `/namespaces/${independent.namespace.id}/agents/${independent.agent.id}/stop`,
        ).then((response) => {
          stopped = response;
          return response;
        });
        const independentResult = await waitFor(
          "stop completes without the ceiling queue",
          async () => {
            if (stopped !== undefined) {
              return stopped;
            }
            const waiting = await pool.query(
              "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock_shared%'",
            );
            return waiting.rows[0].count >= 2 ? "blocked" : undefined;
          },
        );
        assert.notEqual(
          independentResult,
          "blocked",
          "unrelated stop must not acquire the ceiling lock",
        );
        assert.equal(independentResult.statusCode, 202, independentResult.body);
      } finally {
        replace.resolve();
        await update;
        await stop;
      }
      const response = await admission;
      assert.equal(response.statusCode, 409, response.body);
      assert.ok(response.json().error.details.some(({ code }) => code === "OUTSIDE_CEILING"));
      const saved = (await inject("GET", path)).json().data.policy;
      assert.equal(saved.version, 1);
      assert.deepEqual(
        saved.additions,
        [],
        "a successful earlier preview cannot authorize this save",
      );
    });
    await t.test(
      "direct deployment waits for the ceiling owner before locking the Namespace",
      async () => {
        await saveCeiling([grant]);
        const { namespace, agent } = await deployAgent("Deployment ceiling lock order");
        const locked = Promise.withResolvers();
        const release = Promise.withResolvers();
        const owner = fixture.controller.transact(
          async (unit) => {
            await unit.installations.holdSandboxNetworkPolicyCeiling("exclusive");
            locked.resolve();
            await release.promise;
          },
          { readCommitted: true },
        );
        let deployment;
        try {
          await Promise.race([locked.promise, owner]);
          let response;
          deployment = inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`).then(
            (result) => {
              response = result;
              return result;
            },
          );
          // Keep the saved rules valid throughout. The shared lock must still serialize
          // deployment admission against the owner transaction.
          const admission = await waitFor("deployment waits for the ceiling owner", async () => {
            if (response !== undefined) {
              return "completed";
            }
            const waiting = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock_shared%' LIMIT 1",
            );
            return waiting.rowCount === 1 ? "waiting" : undefined;
          });
          assert.equal(
            admission,
            "waiting",
            "deployment completed while the ceiling owner held the lock",
          );
          // A Namespace-only transaction can still acquire the same Namespace while deployment waits.
          const unlocked = await pool.query(
            "SELECT id FROM occ.namespaces WHERE id = $1 FOR UPDATE NOWAIT",
            [namespace.id],
          );
          assert.equal(unlocked.rows[0]?.id, namespace.id);
        } finally {
          release.resolve();
          await owner;
          await deployment;
        }
        const response = await deployment;
        assert.equal(response.statusCode, 202, response.body);
      },
    );
    for (const scenario of [
      "tightened",
      "private approval removed",
      "deployment loses private approval",
      "missing after worker start",
    ]) {
      await t.test(scenario, async () => {
        const deploy = scenario === "deployment loses private approval";
        const exact = { ...grant, host: "api.example.org" };
        // The queued deployment has both kinds of authority. The Worker must
        // preserve the public-only port and still detect lost permission on 443.
        const addition = deploy ? { ...exact, ports: [{ from: 443, to: 444 }] } : exact;
        const wildcard = { ...addition, id: "public", host: "*.example.org" };
        await saveCeiling(deploy ? [exact, wildcard] : [exact]);
        const { namespace, agent, revision } = await deployAgent(`Worker ceiling ${scenario}`);
        await state.transact(async (unit) => {
          await unit.namespaces.lockNamespace(namespace.id);
          await unit.agents.compareAndSetActiveRevision(
            namespace.id,
            agent.id,
            undefined,
            revision.id,
          );
        });
        const queue = new PostgresWorkQueue(pool);
        // Finish prior lifecycle work. The Worker must claim the new request below.
        for (let claim = await queue.claim(); claim !== undefined; claim = await queue.claim()) {
          await queue.complete(claim);
        }
        const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
        assert.equal((await inject("PATCH", `${path}/editing`, { enabled: true })).statusCode, 200);
        assert.equal(
          (await inject("PUT", path, { expectedVersion: 1, additions: [addition] })).statusCode,
          200,
        );
        const accepted = deploy
          ? await inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`)
          : await inject("POST", `${path}/apply`, {
              expectedVersion: 2,
              revisionId: revision.id,
            });
        assert.equal(accepted.statusCode, 202, accepted.body);
        const admitted = accepted.json().data;
        if (deploy) {
          const candidate = await state.read((view) =>
            view.revisions.findRevision(namespace.id, agent.id, admitted.id),
          );
          assert.deepEqual(candidate.sandboxPolicy.publicOnlyAdditions, [
            { id: addition.id, ports: [{ from: 444, to: 444 }] },
          ]);
        }
        const missing = scenario === "missing after worker start";
        const expected = missing
          ? "SANDBOX_POLICY_CEILING_UNAVAILABLE"
          : "SANDBOX_POLICY_CEILING_CHANGED";
        let blocker;
        let ownerUpdate;
        const replace = Promise.withResolvers();
        let removed;
        let worker;
        try {
          if (!missing) {
            const locked = Promise.withResolvers();
            ownerUpdate = fixture.controller.transact(
              async (unit) => {
                await unit.installations.holdSandboxNetworkPolicyCeiling("exclusive");
                locked.resolve();
                await replace.promise;
                const previous = await unit.installations.getSandboxNetworkPolicyCeiling();
                await fixture.controller.updateInstallationSandboxNetworkPolicyCeiling(
                  fixture.principal.id,
                  previous.version,
                  // The wildcard still covers the name, but the queued grant could
                  // use private addresses. The Worker cannot replay that approval.
                  scenario === "tightened" ? [] : [wildcard],
                );
              },
              { readCommitted: true },
            );
            await locked.promise;
          } else {
            // Keep the worker alive but hold admission until persisted state is removed.
            blocker = await pool.connect();
            await blocker.query("BEGIN");
            await blocker.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('occ.installation.sandbox-network-policy-ceiling', 0))",
            );
          }
          const computeDriver = fixture.computeDriver;
          worker = createControllerWorker({
            pool: new pg.Pool({
              connectionString: fixture.databaseUrl,
              options: "-c default_transaction_isolation=repeatable\\ read",
            }),
            drivers: {
              installation: {
                drivers: {
                  iam: { id: "native-iam" },
                  compute: { id: computeDriver.id },
                  sandbox: {
                    id: sandboxDriver.id,
                    implementation: sandboxDriver.implementation,
                    definition: OpenShellSandboxDriver,
                  },
                },
              },
              computeDriver,
              sandboxDriver,
              namespaceLifecycleBindings: [
                sandboxNamespaceLifecycleBinding(computeDriver, sandboxDriver),
              ],
              createIAMDriver: (workerState) =>
                new NativeIAMDriver(workerState, { id: "native-iam" }),
            },
            pollIntervalMs: 10,
            emit() {},
          });
          await worker.start();
          await waitFor("worker heartbeat precedes its blocked ceiling recheck", async () => {
            const waiting = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock_shared%' LIMIT 1",
            );
            return waiting.rowCount === 1 ? true : undefined;
          });
          if (ownerUpdate !== undefined) {
            replace.resolve();
            await ownerUpdate;
          }

          if (blocker !== undefined) {
            removed = (
              await migrator.query(
                "DELETE FROM occ.installation_network_policy_ceiling WHERE installation_id = $1 RETURNING *",
                [fixture.controller.installation.id],
              )
            ).rows[0];
            await blocker.query("COMMIT");
            blocker.release();
            blocker = undefined;
          }
          // The new owner cannot use wildcard coverage to approve the private-capable
          // application or revision. Refuse it before the first provider retry.
          const key = deploy
            ? `agent_revision:${admitted.id}:reconcile`
            : `agent:${agent.id}:reconcile:sandbox_policy:${admitted.application.id}`;
          const refused = await waitFor("ceiling recheck rejects the queued work", async () => {
            const result = await pool.query(
              "SELECT state, attempt_count, reason_code FROM occ.controller_work WHERE idempotency_key=$1",
              [key],
            );
            return result.rows[0]?.state === "failed_permanent" ? result.rows[0] : undefined;
          });
          assert.equal(refused.attempt_count, 1);
          assert.equal(refused.reason_code, expected);
          const saved = await state.read((view) =>
            view.sandboxPolicies.find(namespace.id, agent.id),
          );
          assert.deepEqual(saved.additions, [addition]);
          if (!deploy) {
            assert.equal(saved.application.state, "failed");
            assert.equal(saved.application.reason, expected);
          }

          const current = await state.read((view) => view.agents.findAgent(namespace.id, agent.id));
          assert.equal(
            current.activeRevisionId,
            revision.id,
            "ceiling changes preserve the running revision",
          );
          assert.deepEqual(
            (
              await state.read((view) =>
                view.revisions.findRevision(namespace.id, agent.id, revision.id),
              )
            ).sandboxPolicy,
            revision.sandboxPolicy,
          );
        } finally {
          replace.resolve();
          await ownerUpdate;
          if (blocker !== undefined) {
            await blocker.query("ROLLBACK");
            blocker.release();
          }
          await worker?.stop();
          if (removed !== undefined) {
            await migrator.query(
              "INSERT INTO occ.installation_network_policy_ceiling (installation_id, version, rules, updated_at, updated_by) VALUES ($1,$2,$3,$4,$5)",
              [
                removed.installation_id,
                removed.version,
                JSON.stringify(removed.rules),
                removed.updated_at,
                removed.updated_by,
              ],
            );
          }
        }
      });
    }
  },
);

test(
  "PostgreSQL policy writes persist 16,384 additions and atomically reject excess or invalid grants",
  requiresPostgres,
  async (t) => {
    const additions = Array.from({ length: 16_384 }, (_, index) => ({
      id: `capacity-${index}`,
      binary: "/usr/bin/python3.11",
      host: "example.org",
      ports: [{ from: 443, to: 443 }],
    }));
    const { inject, pool, deployAgent, state } = await createPolicyApp(t, false, {
      ceiling: additions,
    });
    const { namespace, agent } = await deployAgent("PostgreSQL policy capacity");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
    const enabled = await inject("PATCH", `${path}/editing`, { enabled: true });
    assert.equal(enabled.statusCode, 200, enabled.body);
    // The expanded OpenShell address rules reach the provider's byte limit before
    // PostgreSQL reaches the platform limit. The HTTP refusal must leave no edits.
    const oversized = await inject("PUT", path, {
      expectedVersion: 1,
      additions: additions.slice(0, 256),
    });
    assert.equal(oversized.statusCode, 409, oversized.body);
    assert.match(oversized.json().error.details[0].message, /OpenShell cannot encode.*bytes/);
    const previous = await state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
    assert.equal(previous.version, 1);
    assert.deepEqual(previous.additions, []);

    // Exercise the independent storage limit without claiming provider admission.
    const version = previous.version + 1;
    const saved = await state.transact((unit) =>
      unit.sandboxPolicies.save({ ...previous, version, additions }, previous.version),
    );
    assert.equal(saved.version, version);
    const read = await inject("GET", path);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json().data.policy.additions, additions);
    const rows = async () =>
      (
        await pool.query(
          "SELECT * FROM occ.sandbox_policies WHERE namespace_id=$1 AND agent_id=$2",
          [namespace.id, agent.id],
        )
      ).rows;
    const before = await rows();
    assert.equal(before.length, 1);
    const excess = [...additions, { ...additions[0], id: "capacity-excess" }];
    const refused = await inject("PUT", path, { expectedVersion: version, additions: excess });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.deepEqual(await rows(), before);
    // Direct application-role SQL must retain both the finite bound and all per-grant checks.
    for (const invalid of [
      excess,
      [...additions.slice(0, -1), { ...additions.at(-1), ports: [{ from: 444, to: 443 }] }],
      [...additions.slice(0, -1), additions[0]],
    ]) {
      await assert.rejects(
        pool.query(
          "UPDATE occ.sandbox_policies SET version=version+1, document=jsonb_set(jsonb_set(document,'{version}',to_jsonb(version+1)),'{additions}',$3::jsonb) WHERE namespace_id=$1 AND agent_id=$2",
          [namespace.id, agent.id, JSON.stringify(invalid)],
        ),
        { code: "23514", constraint: "sandbox_policies_document_valid" },
      );
      assert.deepEqual(await rows(), before, "rejected SQL must preserve every saved column");
    }
  },
);

test(
  "Agent network policy update permits write without read but rejects repository grants",
  requiresPostgres,
  async (t) => {
    const { pool, inject, deployAgent, grant } = await createPolicyApp(t);
    const { namespace, agent } = await deployAgent("Network policy writer");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
    const enabled = await inject("PATCH", path + "/editing", { enabled: true });
    assert.equal(enabled.statusCode, 200, enabled.body);
    const policy = (await inject("GET", path)).json().data.policy;
    await pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'read','sandbox_policy',$3,'deny')",
      [`restriction-${randomUUID()}`, namespace.id, policy.id],
    );
    assert.equal((await inject("GET", path)).statusCode, 403);
    const update = { expectedVersion: policy.version, additions: [grant] };
    const refused = await inject("PUT", path, { ...update, repositoryNetworkPolicy: [] });
    assert.equal(refused.statusCode, 400, refused.body);
    const saved = await inject("PUT", path, update);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().data, {
      ...policy,
      version: policy.version + 1,
      additions: [grant],
    });
  },
);

test(
  "Channel credential handoff respects a concurrent Source permission revocation",
  requiresPostgres,
  async (t) => {
    await verifyChannelPolicyHandoff(t, await createPolicyApp(t, false, { channelSources: true }));
  },
);

for (const boundary of /** @type {const} */ (["channel", "admission"])) {
  test(
    `deployment ${boundary} observes IAM revocation after the writer lock`,
    requiresPostgres,
    async (t) => {
      const fixture = await createPolicyApp(t, true, {
        poolOptions: { options: "-c default_transaction_isolation=repeatable\\ read" },
        channelSources: true,
      });
      await verifyDeploymentAuthorityAfterWait(fixture, boundary);
    },
  );
}
