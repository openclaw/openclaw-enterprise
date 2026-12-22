import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type {
  AgentRevision,
  CredentialProxyDriver,
  Namespace,
} from "../../packages/contracts/src/index.ts";
import { InstalledDriver, OpenClawController } from "../../packages/occ/src/index.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
  loadInstallationConfiguration,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { installedDriverPackage } from "../helpers/installed-driver-package.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";

test("incomplete credential delivery Driver registration is refused before selection", () => {
  // An installed package can return a malformed capability despite the static contract.
  const incomplete = {
    id: "delivery",
    implementation: "openshell",
    capability: "credential_proxy",
    async deployProxy() {
      return {};
    },
    async configureDeployment() {
      return { credentialProjections: [] };
    },
    async removeDeployment() {},
    async retireSource() {},
  } as unknown as CredentialProxyDriver;
  assert.throws(
    () =>
      new InstalledDriver(
        { id: incomplete.id, implementation: incomplete.implementation, configuration: {} },
        { capabilities: { credential_proxy: incomplete } },
      ),
    /exact selected capability contracts/,
  );
  const controller = new OpenClawController({
    id: "installation",
    name: "installation",
    createdAt: "2026-10-01T00:00:00Z",
  });
  assert.throws(() => controller.registerDriver(incomplete), /exact capability contract/);
  assert.throws(
    () => controller.selectDriver("credential_proxy", incomplete.id),
    /No registered Driver matches/,
  );
});

test("an external raw Sandbox can define its own capabilities field", async (t) => {
  const id = "raw-sandbox-fixture";
  const { directory } = await installedDriverPackage(t, id, "external-sandbox-driver", ["index"]);
  const base = createInstallationDriverConfiguration();
  const path = join(directory, "installation.json");
  const load = async (tokenService: boolean, legacyProxy = false) => {
    await writeFile(
      path,
      JSON.stringify({
        ...base,
        presets: { includeDefaults: false },
        drivers: {
          ...base.drivers,
          sandbox: { id, package: id, configuration: { malformed: { capabilities: {} } } },
          ...(tokenService && { token_service: { id: "occ", configuration: {} } }),
          ...(legacyProxy && { credential_proxy: { id, configuration: {} } }),
        },
      }),
    );
    return loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    });
  };

  for (const tokenService of [false, true]) {
    await t.test(tokenService ? "with TokenService" : "without TokenService", async () => {
      const runtime = await load(tokenService);
      assert.ok(runtime);
      const sandbox = runtime.sandboxDriver;
      assert.ok(sandbox && "capabilities" in sandbox);
      assert.equal(sandbox.id, id);
      assert.equal(sandbox.capability, "sandbox");
      assert.deepEqual(sandbox.capabilities, {});
      assert.equal(runtime.credentialDeliveryRegistration, undefined);
    });
  }
  await assert.rejects(load(true, true), {
    message: /drivers\.credential_proxy\.implementation/,
  });
});

test("an installed delivery-only Driver owns the staged Sandbox without legacy egress", async (t) => {
  const id = "delivery-only-fixture";
  const { directory, entry } = await installedDriverPackage(t, id, "protected-execution-driver", [
    "delivery-only",
  ]);
  const { observations } = (await import(
    join(entry, "delivery-only.mjs")
  )) as typeof import("../fixtures/driver-packages/protected-execution-driver/delivery-only.ts");
  const base = createInstallationDriverConfiguration();
  const path = join(directory, "installation.json");
  const load = async (
    options: {
      tokenService?: boolean;
      selectProxy?: boolean;
      legacyProxy?: boolean;
      contract?: "complete" | "missing-method" | "foreign-identity" | "raw-no-cleanup";
    } = {},
  ) => {
    await writeFile(
      path,
      JSON.stringify({
        ...base,
        presets: { includeDefaults: false },
        drivers: {
          ...base.drivers,
          sandbox: { id, package: id, configuration: { contract: options.contract } },
          ...((options.tokenService ?? true) && {
            token_service: { id: "occ", configuration: {} },
          }),
          ...(options.selectProxy !== false && {
            credential_proxy: options.legacyProxy
              ? { id, configuration: {} }
              : { id, implementation: `${id}@1.0.0` },
          }),
        },
      }),
    );
    return (await loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    }))!;
  };

  const api = await load();
  const owner = api.credentialDeliveryRegistration!;
  t.after(() => owner.close());
  const installation = {
    id: "installation",
    name: "installation",
    createdAt: "2026-10-01T00:00:00Z",
  };
  const controller = new OpenClawController(installation, installationControllerOptions(api));
  installSelectedSandboxDrivers(controller, api);
  const compute = createReadyComputeDriver("namespace-contract-compute");
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  await controller.validateBackendConfiguration();
  assert.equal(controller.selectedDriver("credential_proxy"), owner.require("credential_proxy"));
  // The real controller performs Namespace work through the package registration's owner.
  const namespace: Namespace = {
    id: "staged-namespace",
    name: "staged",
    status: "ready",
    createdAt: installation.createdAt,
  };
  await controller.observeNamespaceLifecycle(namespace, "ready", t.signal, () => {});
  assert.deepEqual(observations.namespaces, [namespace.id]);

  const workerDrivers = await load();
  // A package can retire its copies only through its own registration, in Compute's placement.
  const retire = credentialSourceDeliveryBinding(api)!;
  const placement = { ...namespace, existingNamespace: "staged-tenant" };
  const source = { kind: "credential_source", namespaceId: namespace.id, id: "cs_model" } as const;
  await assert.rejects(
    retire(
      workerDrivers.credentialDeliveryRegistration!.require("credential_proxy"),
      placement,
      source,
      t.signal,
    ),
    /cannot retire this Source/,
  );
  await retire(owner.require("credential_proxy"), placement, source, t.signal);
  assert.deepEqual(observations.retired, [{ namespace: "staged-tenant", sourceId: source.id }]);

  const endpoint = {
    binary: "/app/bin/model-client",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  // A saved credential deployment carries the API's durable owner, not its process-local object.
  const revision = {
    harness: { id: "codex", mode: "dedicated", version: "1", overrides: {}, configuration: {} },
    harnessAuth: { method: "credential_source", sourceId: "cs_model" },
    credentialSources: [
      { sourceId: "cs_model", sourceType: "static", tokenServiceInstanceId: "instance" },
    ],
    credentialDeployment: {
      driver: owner.ref,
      proxyDriverId: id,
      networkAccessPolicy: { allowed: [endpoint] },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: "cs_model" },
          consumer: { kind: "model", providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
          injectionPolicy: {
            allowedRequests: [
              {
                presentation: { header: "authorization" },
                ...endpoint,
                requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
              },
            ],
          },
        },
      ],
    },
  } satisfies Pick<
    AgentRevision,
    "harness" | "harnessAuth" | "credentialSources" | "credentialDeployment"
  >;
  workerDrivers.computeDriver.validateExecutionAdmission!(revision, "stored");
  assert.throws(
    () => workerDrivers.computeDriver.validateExecutionAdmission!(revision, owner),
    /staged credential composition is unavailable/,
  );
  const worker = createControllerWorker({
    mode: "production",
    drivers: workerDrivers,
    pool: {
      async connect() {
        assert.fail("constructing and stopping an unstarted Worker must not open PostgreSQL");
      },
      async query() {
        assert.fail("constructing and stopping an unstarted Worker must not query PostgreSQL");
      },
      async end() {},
    },
    emit: () => {},
  });
  await worker.stop();
  assert.equal(observations.closed, 1, "Worker shutdown closes its selected delivery package");

  await assert.rejects(
    load({ tokenService: false }),
    /drivers\.credential_proxy requires drivers\.sandbox and drivers\.token_service/,
  );
  // A requested legacy capability cannot be silently replaced by delivery.
  await assert.rejects(load({ legacyProxy: true }), /drivers\.credential_proxy\.implementation/);
  await assert.rejects(load({ contract: "missing-method" }), /exact selected capability contracts/);
  await assert.rejects(
    load({ contract: "foreign-identity" }),
    /exact selected capability contracts/,
  );
  assert.equal(observations.closed, 3, "each rejected package result closes");
  // Valid nested capabilities cannot rescue a malformed raw Sandbox. Its close also throws.
  await assert.rejects(load({ contract: "raw-no-cleanup" }), {
    message: "drivers.sandbox factory returned an invalid Driver contract.",
  });
  assert.equal(observations.closed, 4);

  // An installed package may return both views, but only the selected Sandbox is installed.
  const withoutProxy = await load({ selectProxy: false });
  assert.equal(withoutProxy.sandboxDriver?.id, id);
  const sandboxOwner = withoutProxy.sandboxRegistration;
  assert.ok(sandboxOwner);
  t.after(() => sandboxOwner.close());
  assert.equal(withoutProxy.credentialDeliveryRegistration, undefined);
});
