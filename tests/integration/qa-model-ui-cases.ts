import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { gatewayStartupSourceDelivery } from "../../apps/controller/src/composition/token-service.ts";
import type { AgentRevisionWire } from "../../packages/contracts/src/api/resources.ts";
import { ANY_EXECUTABLE, type AgentRevision } from "../../packages/contracts/src/index.ts";
import { OpenClawController, type PlatformStateStore } from "../../packages/occ/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { gatewayRouting } from "../helpers/kubernetes-routed-options.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";

export function registerQaModelUiCases() {
  for (const sandbox of ["openshell", "none"]) {
    test(`QA model-ui admits both OpenClaw revisions with Sandbox ${sandbox}`, async (t) => {
      const { createQaAgent, redeployQaModel } = await import("../helpers/qa-installation.mjs");
      const key = join(await temporaryDirectory(t, "qa-model-"), "key");
      await writeFile(key, "synthetic-model-key", { mode: 0o600 });
      setEnvironment(t, {
        OCC_TEST_QA_OPENAI_KEY_FILE: key,
        OCC_TEST_QA_OPENAI_MODEL: "gpt-4.1",
        OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE: undefined,
      });

      // Like the launcher, provide no default model egress. The selected Source
      // must authorize the precise OpenShell route on each deployment.
      const dedicated = sandbox === "openshell";
      const openShell = dedicated ? buildSandboxInstallation() : undefined;
      const installation = openShell ?? createInstallationDriverConfiguration();
      if (openShell) {
        const { drivers } = openShell;
        drivers.sandbox.configuration.policy.networkPolicies = [
          {
            name: "source-control",
            endpoints: [{ host: "github.com", ports: [443] }],
            binaries: [{ path: "/usr/bin/git" }],
          },
        ];
        Object.assign(drivers, {
          credential_proxy: { id: drivers.sandbox.id, implementation: "openshell" },
        });
      }
      const compute = installation.drivers.compute.configuration;
      Reflect.deleteProperty(compute.network, "gatewayClients");
      Object.assign(compute, { gatewayRouting });
      const runtime = await loadInstallationFile(t, {
        ...installation,
        presets: { includeDefaults: true },
        drivers: { ...installation.drivers, token_service: { id: "occ", configuration: {} } },
      });
      assert.ok(runtime);
      // Exercise HTTP save, Source authorization and admission. Simulate
      // cluster transport provisioning and worker activation and drain.
      const transport = async () => ({ transportConfigured: true });
      runtime.computeDriver.getAgentRuntimeCredentialStatus = transport;
      runtime.computeDriver.provisionAgentRuntimeCredentials = transport;
      const secretDriver = createTestSecretDriver();
      let state: PlatformStateStore | undefined;
      const app = await createConsoleAppFixture(t, {
        ...installationControllerOptions(runtime),
        publicOrigin: true,
        defaultPresets: runtime.defaultPresets,
        bundledPresetVersions: runtime.bundledPresetVersions,
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(runtime),
        credentialSourceDelivery: credentialSourceDeliveryBinding(runtime),
        stateOwnedIAM: true,
        secretDriver,
        wrapState(store: PlatformStateStore) {
          state = store;
          return store;
        },
      });
      await app.bootstrap();
      const { controller } = app;
      assert.ok(controller instanceof OpenClawController && state);
      await installDeviceTokenService(controller, state, secretDriver, "occ");
      // Let the Console fixture ready its Namespace without a cluster, then
      // select the loaded Drivers before the matrix saves anything.
      const namespace = await app.createNamespace("Model UI", { ready: true });
      controller.registerDriver(runtime.computeDriver);
      controller.selectDriver("compute", runtime.computeDriver.id);
      installSelectedSandboxDrivers(controller, runtime);
      const revisions: AgentRevisionWire[] = [];
      const fixture = {
        sandbox,
        namespace,
        cluster: "qa",
        suffix: "model",
        consoleUrl: app.origin,
        installation: controller.installation,
        configuration: { drivers: { plugin: [{ id: "occ-plugin" }] } },
        presets: await controller.listPresets(app.principal.id, namespace.id),
        agents: [],
        async api(method: string, path: string, body?: object) {
          const result = await app.request(method, path, { body });
          assert.ok(result.status < 300, `${method} ${path}: ${JSON.stringify(result.body)}`);
          if (path.endsWith("/stop")) {
            const first = revisions[0];
            assert.ok(first);
            const cleared = await controller.transact((unit) =>
              unit.agents.compareAndClearActiveRevision(namespace.id, first.agentId, first.id),
            );
            assert.ok(cleared);
          }
          return result.data;
        },
        kubectl: async () => JSON.stringify({ items: [] }),
        async deployAndWait(agent: { id: string }) {
          const revision = await app.deployAgent(namespace.id, agent.id);
          await app.activateRevision(
            namespace.id,
            agent.id,
            revision.id,
            dedicated ? undefined : revisions.at(-1)?.id,
          );
          Object.assign(agent, { revision, stopped: false });
          revisions.push(revision);
        },
      };
      const options = { modelUi: true, owner: { closed: false } };
      const agent = await createQaAgent(fixture, "OpenClaw", undefined, "-model-ui", options);
      // A live staged Source forces the caller to drain the first revision.
      // Embedded must still exercise the configured provider without stopping.
      await redeployQaModel(fixture, agent);
      assert.equal(revisions.length, 2);
      const second = revisions[1];
      assert.ok(second);
      if (dedicated) {
        const model = { id: "gpt-4.1", input: ["text"] };
        assert.partialDeepStrictEqual(second.configuration, {
          models: { providers: { openai: { models: [model] } } },
        });
      } else {
        assert.partialDeepStrictEqual(second.configuration, {
          agents: { defaults: { model: "configured/gpt-4.1" } },
          models: { providers: { configured: { apiKey: { id: "OCE_MODEL_API_KEY" } } } },
        });
      }
      if (!dedicated) {
        return;
      }
      for (const revision of revisions) {
        const saved: Readonly<AgentRevision> | undefined = await state.read((view) =>
          view.revisions.findRevision(namespace.id, revision.agentId, revision.id),
        );
        assert.ok(saved);
        assert.equal(saved.harness.mode, "dedicated");
        assert.deepEqual(saved.sandboxPolicy?.additions ?? [], []);
        assert.deepEqual(saved.credentialDeployment?.networkAccessPolicy.allowed, [
          {
            binary: ANY_EXECUTABLE,
            host: "api.openai.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ]);
      }
    });
  }
}
