import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import { RUNTIME_WRAPPER_COMMAND } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import type { OpenShellSandboxDriverOptions } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import {
  GrpcOpenShellGatewayClient,
  type OpenShellGatewayClient,
  type OpenShellSandboxCreateRequest,
  type OpenShellProviderResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { HarnessWorkloadRequirements } from "../../packages/contracts/src/index.ts";
import { grpc, loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { backendFor } from "./sandbox-driver-openshell-fixture.ts";
import { buildSandboxInstallation as sandboxInstallation } from "./sandbox-driver-startup-installation-fixture.ts";
import { harnessService, runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { completeWorkspaceRevision } from "./sandbox-driver-revision-fixture.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

export type ManagedSandboxPhase =
  "SANDBOX_PHASE_PROVISIONING" | "SANDBOX_PHASE_STOPPED" | "SANDBOX_PHASE_READY";
export type ManagedPolicy = Record<string, unknown> & { network_policies: Record<string, unknown> };
export type ManagedWorkloadSpec = Record<string, unknown> & {
  command: string[];
  template: Record<string, unknown>;
  environment: Record<string, string>;
  providers: string[];
  policy: ManagedPolicy;
};
export type ManagedSandboxRequest = OpenShellSandboxCreateRequest & { spec: ManagedWorkloadSpec };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertManagedPolicy(value: unknown): asserts value is ManagedPolicy {
  assert.ok(isRecord(value) && isRecord(value.network_policies));
}

/** Validate the workload emitted at the real Sandbox Gateway request boundary. */
export function assertManagedSandboxRequest(
  request: OpenShellSandboxCreateRequest,
): asserts request is ManagedSandboxRequest {
  const { command, template, environment, providers, policy } = request.spec;
  assert.ok(isRecord(template));
  assert.ok(Array.isArray(command) && command.every((part: unknown) => typeof part === "string"));
  assert.ok(
    isRecord(environment) && Object.values(environment).every((value) => typeof value === "string"),
  );
  assert.ok(
    Array.isArray(providers) &&
      providers.every((provider: unknown) => typeof provider === "string"),
  );
  assertManagedPolicy(policy);
}

type UpdateProviderRequest = {
  workspace_scope: { workspace: string };
  provider: {
    metadata: { name: string; resource_version: string };
    config: Record<string, string>;
  };
};
type UpdateProviderResponse = {
  provider: {
    metadata: { name: string; labels: Readonly<Record<string, string>>; resource_version: string };
    type: string;
    config: Readonly<Record<string, string>>;
  };
};
type ProviderMutation = "detach" | "attach";

export function registerManagedStartupRenderingCases(): void {
  test("managed Harness rendering submits no PVC and keeps the bootstrap outside persistent state", async (t) => {
    const client = workspaceGatewayClient();
    const providerByName = (name: string): OpenShellProviderResponse => {
      const provider = client.providers.get(name);
      assert.ok(provider, `Provider ${name} must exist`);
      return provider;
    };
    // Exercise the production client's config validation and protobuf encoding on
    // replacement; the in-memory provider fixture alone accepts empty patch values.
    const definition = await loader.load(
      join(import.meta.dirname, "../fixtures/openshell-v0.1.5-wire.proto"),
      { keepCase: true, longs: String, defaults: false },
    );
    const server = new grpc.Server();
    t.after(() => server.forceShutdown());
    const updateProviderConfig = client.updateProviderConfig.bind(client);
    let configUpdateMode: "apply" | "reject" | "ignore" | "lose-response" = "apply";
    server.addService(openShellService(grpc.loadPackageDefinition(definition)), {
      async UpdateProvider(
        call: Grpc.ServerUnaryCall<UpdateProviderRequest, UpdateProviderResponse>,
        callback: Grpc.sendUnaryData<UpdateProviderResponse>,
      ) {
        try {
          const request = call.request.provider;
          if (configUpdateMode === "reject") {
            callback(
              Object.assign(new Error("Provider update rejected"), {
                code: grpc.status.FAILED_PRECONDITION,
              }),
            );
            return;
          }
          const provider =
            configUpdateMode === "ignore"
              ? client.providers.get(request.metadata.name)
              : await updateProviderConfig(
                  call.request.workspace_scope.workspace,
                  request.metadata.name,
                  request.config,
                  request.metadata.resource_version,
                  new AbortController().signal,
                );
          assert.ok(provider);
          if (configUpdateMode === "lose-response") {
            callback(
              Object.assign(new Error("Provider update response lost"), {
                code: grpc.status.UNAVAILABLE,
              }),
            );
            return;
          }
          callback(null, {
            provider: {
              metadata: {
                name: provider.name,
                labels: provider.labels,
                resource_version: provider.resourceVersion,
              },
              type: provider.type,
              config: provider.config,
            },
          });
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => {
        if (error) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
    const wireClient = new GrpcOpenShellGatewayClient({ endpoint: `127.0.0.1:${port}` });
    t.after(() => wireClient.close());
    client.updateProviderConfig = wireClient.updateProviderConfig.bind(wireClient);
    const base = sandboxInstallation().drivers.sandbox.configuration;
    const configuration = {
      ...base,
      kubernetes: {
        ...base.kubernetes,
        agentResources: {
          requests: { cpu: "1", memory: "1Gi" },
          limits: { cpu: "2", memory: "2Gi" },
        },
      },
    };

    configuration.gateway = {};
    configuration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    const driver = new ManagedOpenShellSandbox(configuration, {
      id: "openshell-sandbox",
      backend: backendFor(client),
    });
    let request: ManagedSandboxRequest | undefined;
    const currentRequest = (): ManagedSandboxRequest => {
      assert.ok(request, "The Gateway must have received a Sandbox workload");
      return request;
    };
    let phase: ManagedSandboxPhase = "SANDBOX_PHASE_PROVISIONING";
    client.createSandbox = async (value) => {
      assertManagedSandboxRequest(value);
      request = value;
      return storedSandbox(value, { phase: "SANDBOX_PHASE_PROVISIONING" });
    };
    const structDefinition = await loader.load(
      join(import.meta.dirname, "../fixtures/openshell-v0.1.5-wire.proto"),
      { oneofs: true },
    );
    const struct = structDefinition["google.protobuf.Struct"];
    assert.ok(struct && "serialize" in struct && "deserialize" in struct);
    const { serialize, deserialize } = struct;
    assert.ok(typeof serialize === "function" && typeof deserialize === "function");
    client.getSandbox = async () => {
      if (request === undefined) {
        return undefined;
      }
      const result = storedSandbox(structuredClone(request), { phase, resourceVersion: "7" });
      const template = result.spec.template;
      assert.ok(isRecord(template));
      if (template.resources !== undefined) {
        assert.ok(isRecord(template.resources));
        template.resources = deserialize(serialize(template.resources));
      }
      return result;
    };
    client.getService = async () =>
      harnessService(currentRequest().name, "", "http://codex.example.test:8080/");
    const { context, revision: fixtureRevision, requirements } = runtimeSandboxFixture(driver);
    const readSandbox = () =>
      client.getSandbox(
        { workspace: currentRequest().workspace, name: currentRequest().name },
        context.signal,
      );
    const revision = completeWorkspaceRevision(fixtureRevision, requirements);
    requirements.environment = requirements.environment.filter(
      ({ name }) => name !== "OPENCLAW_NODE_CA_PEM",
    );
    requirements.workspaceMounts = [];
    // Matching a directory path does not make an unrelated variable a storage binding.
    requirements.environment.push({ name: "UNRELATED_PATH", value: "/home/node/.openclaw-node" });
    await driver.ensureNamespace(context);
    await driver.provisionHarness({ ...context, revision, requirements });
    // This is outgoing workload-contract proof, with transport responses supplied
    // by the fixture. Cluster storage and provider lifecycle remain a live proof.
    const template = currentRequest().spec.template;
    assert.equal(template.driver_config, undefined);
    // Keep independent quantity expectations at the outgoing request boundary.
    assert.deepEqual(template.resources, {
      fields: {
        requests: {
          structValue: {
            fields: {
              cpu: { stringValue: "1" },
              memory: { stringValue: "1Gi" },
              "ephemeral-storage": { stringValue: "256Mi" },
            },
          },
        },
        limits: {
          structValue: {
            fields: {
              cpu: { stringValue: "2" },
              memory: { stringValue: "2Gi" },
              "ephemeral-storage": { stringValue: "1Gi" },
            },
          },
        },
      },
    });
    assert.equal(JSON.stringify(currentRequest().spec).includes("persistent_volume_claim"), false);
    assert.equal(JSON.stringify(currentRequest().spec).includes("harness-workspace-codex"), false);
    assert.equal(
      currentRequest().spec.environment.OPENCLAW_WORKSPACE_DIR,
      "/sandbox/oce/workspace",
    );
    assert.equal(
      currentRequest().spec.environment.OPENCLAW_NODE_STATE_DIR,
      "/sandbox/oce/workspace-node-codex/state",
    );
    assert.equal(
      currentRequest().spec.environment.UNRELATED_PATH,
      "/opt/oce/managed/private/home/.openclaw-node",
    );
    const bootstrapCommand = currentRequest().spec.command[RUNTIME_WRAPPER_COMMAND.length];
    assert.ok(bootstrapCommand);
    assert.match(
      bootstrapCommand,
      /require\("\/opt\/oce\/runtime\/openshell-bootstrap.cjs"\)\.prepareManaged/,
    );
    const successor = { ...revision, id: "rev_00000000-0000-4000-8000-000000000004" };
    assert.equal(
      driver.harnessResource({ namespace: context.namespace, revision }).resourceName,
      driver.harnessResource({ namespace: context.namespace, revision: successor }).resourceName,
    );
    // Sizing is immutable even while stopped. Missing or changed readback must
    // refuse replacement before update or start can run.
    phase = "SANDBOX_PHASE_STOPPED";
    client.updateSandbox = client.startSandbox = async () => assert.fail("Sizing changed");
    for (const resources of [undefined, { fields: {} }]) {
      const getSandbox = client.getSandbox;
      client.getSandbox = async (selector, signal) => {
        const result = await getSandbox(selector, signal);
        assert.ok(result);
        const template = result.spec?.template;
        assert.ok(isRecord(template));
        template.resources = resources;
        return result;
      };
      await assert.rejects(
        driver.provisionHarness({ ...context, revision, requirements }),
        /cannot change resources/,
      );
      client.getSandbox = getSandbox;
    }
    // A predecessor created before template sizing retains its caller config.
    // Neither resuming it nor deploying a successor can convert its storage in place.
    const originalTemplate = currentRequest().spec.template;
    const { resources: previousSizing, ...previousTemplate } = originalTemplate;
    const config = { resources: { structValue: previousSizing } };
    const agentConfig = { agent: { structValue: { fields: config } } };
    const containers = { containers: { structValue: { fields: agentConfig } } };
    currentRequest().spec.template = {
      ...previousTemplate,
      driver_config: { fields: { kubernetes: { structValue: { fields: containers } } } },
    };
    for (const target of [revision, successor]) {
      await assert.rejects(
        driver.provisionHarness({ ...context, revision: target, requirements }),
        {
          code: "SANDBOX_RECREATION_REQUIRED",
        },
      );
    }
    currentRequest().spec.template = originalTemplate;
    const resized = structuredClone(configuration);
    resized.kubernetes.agentResources.requests.cpu = "1500m";
    const resizedDriver = new ManagedOpenShellSandbox(resized, {
      id: "openshell-sandbox",
      backend: backendFor(client),
    });
    await assert.rejects(resizedDriver.provisionHarness({ ...context, revision, requirements }), {
      code: "SANDBOX_WORKLOAD_IMMUTABLE",
    });

    // A server with the older image-only update contract can acknowledge an update
    // while retaining command/environment/metadata. Readback must prevent StartSandbox.
    phase = "SANDBOX_PHASE_STOPPED";
    const runtimeProvider = [...client.providers.values()].find(
      (provider) => provider.config.oce_revision_id === revision.id,
    );
    // A previous runtime version may have stored fields the successor no longer
    // uses. Both populated and empty obsolete fields must disappear on replacement.
    assert.ok(runtimeProvider);
    client.providers.set(runtimeProvider.name, {
      ...runtimeProvider,
      config: {
        ...runtimeProvider.config,
        obsolete_runtime_setting: "previous-value",
        obsolete_empty_setting: "",
      },
    });
    let attemptedUpdate:
      (OpenShellSandboxCreateRequest & { readonly expectedResourceVersion: string }) | undefined;
    client.updateSandbox = async (update) => {
      attemptedUpdate = update;
      return storedSandbox(currentRequest(), { phase, resourceVersion: "8" });
    };
    client.startSandbox = async () => {
      assert.fail("An incomplete workload update must never start");
    };
    const replace = () =>
      driver.provisionHarness({
        ...context,
        revision: successor,
        requirements: {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": successor.id },
        },
      });
    // A refused patch (for example, profile validation or a version conflict)
    // and an acknowledged but uncommitted patch must both prevent workload update.
    configUpdateMode = "reject";
    await assert.rejects(replace(), { code: grpc.status.FAILED_PRECONDITION });
    configUpdateMode = "ignore";
    await assert.rejects(replace(), /without exact AgentRevision ownership and content/);
    assert.equal(attemptedUpdate, undefined);
    assert.equal(providerByName(runtimeProvider.name).config.oce_revision_id, revision.id);
    assert.equal(
      providerByName(runtimeProvider.name).config.obsolete_runtime_setting,
      "previous-value",
    );
    // A committed deletion with a lost response is recovered by reading the
    // stored successor config on retry, without sending another deletion patch.
    configUpdateMode = "lose-response";
    await assert.rejects(replace(), /OpenShell UpdateProvider failed with gRPC status 14/);
    assert.equal(attemptedUpdate, undefined);
    assert.equal(phase, "SANDBOX_PHASE_STOPPED");
    configUpdateMode = "apply";
    await assert.rejects(replace(), /did not store the exact requested workload update/);
    const currentUpdate = (): OpenShellSandboxCreateRequest & {
      readonly expectedResourceVersion: string;
    } => {
      assert.ok(attemptedUpdate);
      return attemptedUpdate;
    };
    assert.equal(currentUpdate().expectedResourceVersion, "7");
    assert.equal(currentUpdate().annotations["openclaw.dev/revision-id"], successor.id);
    const configUpdate = client.calls.find((call) => call[0] === "updateProviderConfig");
    assert.ok(configUpdate && configUpdate[0] === "updateProviderConfig");
    assert.deepEqual(configUpdate[2], {
      oce_revision_id: successor.id,
      obsolete_runtime_setting: "",
      obsolete_empty_setting: "",
    });
    assert.equal(
      Object.hasOwn(providerByName(configUpdate[1]).config, "obsolete_runtime_setting"),
      false,
    );
    assert.equal(
      Object.hasOwn(providerByName(configUpdate[1]).config, "obsolete_empty_setting"),
      false,
    );
    assert.equal(providerByName(configUpdate[1]).config.node_ca_pem, "");
    // Storing the successor metadata is insufficient if sizing disappears on
    // readback. The stopped workload must not reach StartSandbox.
    const beforeUpdate = structuredClone(currentRequest());
    for (const resources of [undefined, { fields: {} }]) {
      client.updateSandbox = async (value) => {
        assertManagedSandboxRequest(value);
        request = structuredClone(value);
        request.spec.template.resources = resources;
        return storedSandbox(request, { phase, resourceVersion: "8" });
      };
      await assert.rejects(replace(), /did not store the exact requested workload update/);
      assert.equal(phase, "SANDBOX_PHASE_STOPPED");
      request = structuredClone(beforeUpdate);
    }
    // Retrying with a server that stores the complete update must finish the
    // replacement, without resending the already committed Provider patch.
    client.updateSandbox = async (value) => {
      assertManagedSandboxRequest(value);
      request = value;
      return storedSandbox(value, { phase });
    };
    client.startSandbox = async () => {
      phase = "SANDBOX_PHASE_READY";
      return storedSandbox(currentRequest(), { phase });
    };
    await replace();
    assert.equal(phase, "SANDBOX_PHASE_READY");
    assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], successor.id);
    assert.equal(currentRequest().annotations["openclaw.dev/revision-id"], successor.id);
    assert.equal(
      client.calls.filter(([operation]) => operation === "updateProviderConfig").length,
      1,
    );
    await t.test(
      "Provider replacement resumes after lost detach and attach responses",
      async () => {
        let version = 8;
        const mutations: [ProviderMutation, string][] = [];
        let policy = structuredClone(currentRequest().spec.policy);
        const attachment = requirements.credentialAttachments[0];
        assert.ok(attachment);
        const sourceA = attachment.ref;
        const sourceB = openShellProviderName("source-b");
        client.getSandbox = async () =>
          storedSandbox(currentRequest(), {
            id: "retained-sandbox-id",
            phase,
            resourceVersion: String(version),
          });
        const policyStatus = (value: Readonly<Record<string, unknown>>) => ({
          policy: value,
          version: 1,
          activeVersion: 1,
          state: "POLICY_STATUS_LOADED",
        });
        client.getPolicyStatus = async () => policyStatus(structuredClone(policy));
        client.updatePolicy = async (value) => {
          assert.equal(phase, "SANDBOX_PHASE_STOPPED");
          assert.equal(value.expectedResourceVersion, String(version));
          assertManagedPolicy(value.policy);
          policy = structuredClone(value.policy);
          version += 1;
        };
        let loseResponse: ProviderMutation | undefined;
        const mutate = async (
          operation: ProviderMutation,
          ...[_workspace, name, provider, _signal, conditional]: Parameters<
            OpenShellGatewayClient["attachSandboxProvider"]
          >
        ): Promise<void> => {
          assert.equal(name, currentRequest().name);
          assert.equal(phase, "SANDBOX_PHASE_STOPPED");
          assert.equal(conditional.expectedResourceVersion, String(version));
          mutations.push([operation, provider]);
          currentRequest().spec.providers =
            operation === "detach"
              ? currentRequest().spec.providers.filter((value) => value !== provider)
              : [...currentRequest().spec.providers, provider];
          version += 1;
          if (loseResponse === operation) {
            loseResponse = undefined;
            throw new Error("lost mutation response");
          }
        };
        client.detachSandboxProvider = async (workspace, name, provider, signal, conditional) => {
          assert.ok(conditional);
          await mutate("detach", workspace, name, provider, signal, conditional);
          return {};
        };
        client.attachSandboxProvider = async (...args) => mutate("attach", ...args);
        // UpdateSandbox cannot reorder or replace Providers. Preserve the gateway's
        // actual attachment list so full-spec readback cannot hide a missed mutation.
        client.updateSandbox = async (value) => {
          assert.equal(value.expectedResourceVersion, String(version));
          assertManagedSandboxRequest(value);
          request = {
            ...value,
            spec: {
              ...value.spec,
              providers: currentRequest().spec.providers,
              policy: currentRequest().spec.policy,
            },
          };
          version += 1;
          return storedSandbox(currentRequest(), { phase, resourceVersion: String(version) });
        };
        const nextAttachment = { sourceId: "source-b", ref: sourceB };
        const provision = (
          id: string,
          credentialAttachment: HarnessWorkloadRequirements["credentialAttachments"][number],
        ) => {
          const effectiveRequirements = {
            ...requirements,
            labels: { ...requirements.labels, "openclaw.dev/revision": id },
            credentialAttachments: [credentialAttachment],
          };
          return driver.provisionHarness({
            ...context,
            revision: { ...completeWorkspaceRevision(fixtureRevision, effectiveRequirements), id },
            requirements: effectiveRequirements,
          });
        };
        phase = "SANDBOX_PHASE_STOPPED";
        const prior = "rev_00000000-0000-4000-8000-000000000005";
        await provision(prior, attachment);
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], prior);
        phase = "SANDBOX_PHASE_STOPPED";
        loseResponse = "detach";
        const next = "rev_00000000-0000-4000-8000-000000000006";
        await assert.rejects(provision(next, nextAttachment), /lost mutation response/);
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        assert.equal(currentRequest().spec.providers.includes(sourceA), false);
        loseResponse = "attach";
        await assert.rejects(provision(next, nextAttachment), /lost mutation response/);
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        // A retry with already-correct attachments must still check current policy;
        // membership alone cannot authorize starting the desired workload.
        client.getPolicyStatus = async () => policyStatus({ network_policies: {} });
        await assert.rejects(
          provision(next, nextAttachment),
          /static policy or middleware bindings/,
        );
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        client.getPolicyStatus = async () => policyStatus(structuredClone(policy));
        await provision(next, nextAttachment);
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], next);
        assert.deepEqual(mutations, [
          ["detach", sourceA],
          ["attach", sourceB],
        ]);
        assert.equal(currentRequest().spec.providers.includes(sourceB), true);
        assert.equal(
          client.calls.some(([operation]) => operation === "deleteProvider"),
          false,
        );

        // A policy changed through the live API is not reflected in spec.policy.
        // Attachment reconciliation must refuse it before removing a credential.
        phase = "SANDBOX_PHASE_STOPPED";
        client.getPolicyStatus = async () => policyStatus({ network_policies: {} });
        await assert.rejects(
          provision("rev_00000000-0000-4000-8000-000000000007", attachment),
          /static policy or middleware bindings/,
        );
        assert.equal(mutations.length, 2);
        client.getPolicyStatus = async () => policyStatus(structuredClone(policy));
        client.detachSandboxProvider = async () => ({});
        await assert.rejects(
          provision("rev_00000000-0000-4000-8000-000000000007", attachment),
          /attachment readback differs/,
        );
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
      },
    );
    await t.test(
      "default cgroup grant applies to new managed Sandboxes while grandfathering prior 9-path retained Sandboxes",
      async () => {
        assert.equal("filesystem" in configuration.policy, false);
        const priorDefaultReadOnly = [
          "/bin",
          "/usr",
          "/lib",
          "/proc",
          "/dev/urandom",
          "/etc",
          "/var/log",
          "/app",
          "/opt/devtools",
          "/opt/oce/runtime/openshell-bootstrap.cjs",
        ];
        const expectedDefaultReadOnly = [
          "/bin",
          "/usr",
          "/lib",
          "/proc",
          "/dev/urandom",
          "/etc",
          "/var/log",
          "/app",
          "/opt/devtools",
          "/sys/fs/cgroup",
          "/opt/oce/runtime/openshell-bootstrap.cjs",
        ];
        const currentFilesystem = currentRequest().spec.policy.filesystem;
        assert.ok(
          isRecord(currentFilesystem) &&
            Array.isArray(currentFilesystem.read_only) &&
            Array.isArray(currentFilesystem.read_write),
        );
        assert.deepEqual(currentFilesystem.read_only, expectedDefaultReadOnly);
        assert.equal(currentFilesystem.read_write.includes("/sys/fs/cgroup"), false);

        // Simulate a retained Sandbox created under the pre-upgrade 9-path default.
        let version = 12;
        const retainedPolicy = structuredClone(currentRequest().spec.policy);
        const retainedFilesystem = retainedPolicy.filesystem;
        assert.ok(isRecord(retainedFilesystem));
        retainedFilesystem.read_only = [...priorDefaultReadOnly];
        currentRequest().spec.policy = structuredClone(retainedPolicy);
        phase = "SANDBOX_PHASE_STOPPED";
        client.getSandbox = async () =>
          storedSandbox(currentRequest(), {
            id: "retained-sandbox-id",
            phase,
            resourceVersion: String(version),
          });
        let livePolicy = structuredClone(retainedPolicy);
        client.getPolicyStatus = async () => ({
          policy: structuredClone(livePolicy),
          version: 1,
          activeVersion: 1,
          state: "POLICY_STATUS_LOADED",
        });
        client.updatePolicy = async (value) => {
          assert.equal(phase, "SANDBOX_PHASE_STOPPED");
          assert.equal(value.expectedResourceVersion, String(version));
          assertManagedPolicy(value.policy);
          livePolicy = structuredClone(value.policy);
          version += 1;
        };
        client.detachSandboxProvider = async (_workspace, _name, provider) => {
          currentRequest().spec.providers = currentRequest().spec.providers.filter(
            (value) => value !== provider,
          );
          version += 1;
          return {};
        };
        client.attachSandboxProvider = async (_workspace, _name, provider) => {
          currentRequest().spec.providers = [...currentRequest().spec.providers, provider];
          version += 1;
        };
        client.updateSandbox = async (value) => {
          assert.equal(value.expectedResourceVersion, String(version));
          assertManagedSandboxRequest(value);
          request = {
            ...value,
            spec: {
              ...value.spec,
              providers: currentRequest().spec.providers,
              policy: currentRequest().spec.policy,
            },
          };
          version += 1;
          return storedSandbox(currentRequest(), { phase, resourceVersion: String(version) });
        };
        client.startSandbox = async () => {
          phase = "SANDBOX_PHASE_READY";
          return storedSandbox(currentRequest(), { phase, resourceVersion: String(version) });
        };
        const priorDefaultSuccessor = "rev_00000000-0000-4000-8000-000000000008";
        const nextRequirements = {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": priorDefaultSuccessor },
        };
        const successorRevision = {
          ...completeWorkspaceRevision(fixtureRevision, nextRequirements),
          id: priorDefaultSuccessor,
        };
        await driver.provisionHarness({
          ...context,
          revision: successorRevision,
          requirements: nextRequirements,
        });
        assert.equal(phase, "SANDBOX_PHASE_READY");
        const updatedSandbox = await readSandbox();
        assert.equal(updatedSandbox?.labels["openclaw.dev/revision"], priorDefaultSuccessor);
        const liveFilesystem = livePolicy.filesystem;
        assert.ok(isRecord(liveFilesystem));
        assert.deepEqual(liveFilesystem.read_only, priorDefaultReadOnly);
        // Verify POLICY_BASELINE annotation matches the grandfathered 9-path policy for live
        // observation and dynamic network policy application.
        const observation = await driver.observeNetworkPolicy(
          { ...context, revision: successorRevision },
          driver.admitNetworkPolicy([], 1),
        );
        assert.equal(observation.state, "applied");
        assert.equal(observation.matches, true);
        const dynamicGrantSnapshot = driver.admitNetworkPolicy(
          [
            {
              id: "grant-1",
              binary: "/usr/bin/curl",
              host: "api.example.test",
              ports: [{ from: 443, to: 443 }],
            },
          ],
          2,
        );
        client.updatePolicy = async (value) => {
          assertManagedPolicy(value.policy);
          livePolicy = structuredClone(value.policy);
          version += 1;
        };
        await driver.applyNetworkPolicy(
          { ...context, revision: successorRevision },
          {
            snapshot: dynamicGrantSnapshot,
            expectedProviderVersion: String(version),
            operationId: "op-grandfathered-grant",
          },
        );
        const appliedObservation = await driver.observeNetworkPolicy(
          { ...context, revision: successorRevision },
          dynamicGrantSnapshot,
        );
        assert.equal(appliedObservation.state, "applied");
        assert.equal(appliedObservation.matches, true);

        // Authorized base network_policies changes still reconcile while stopped on a
        // grandfathered 9-path retained Sandbox without mutating its static policy.
        phase = "SANDBOX_PHASE_STOPPED";
        const networkUpdatedConfig: OpenShellSandboxDriverOptions = {
          ...structuredClone(configuration),
          policy: {
            ...structuredClone(configuration.policy),
            networkPolicies: [
              ...(configuration.policy.networkPolicies ?? []),
              {
                name: "telemetry-egress",
                endpoints: [{ host: "telemetry.example.test", ports: [443] }],
                binaries: [{ path: "/app/bin/model-client" }],
              },
            ],
          },
        };
        const networkUpdatedDriver = new ManagedOpenShellSandbox(networkUpdatedConfig, {
          id: "openshell-sandbox",
          backend: backendFor(client),
        });
        const networkUpdatedSuccessor = "rev_00000000-0000-4000-8000-000000000009";
        const networkUpdatedRequirements = {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": networkUpdatedSuccessor },
        };
        const networkUpdatedRevision = {
          ...completeWorkspaceRevision(fixtureRevision, networkUpdatedRequirements),
          id: networkUpdatedSuccessor,
        };
        await networkUpdatedDriver.provisionHarness({
          ...context,
          revision: networkUpdatedRevision,
          requirements: networkUpdatedRequirements,
        });
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal(
          (await readSandbox())?.labels["openclaw.dev/revision"],
          networkUpdatedSuccessor,
        );
        assert.equal(
          providerByName(runtimeProvider.name).config.oce_revision_id,
          networkUpdatedSuccessor,
        );
        const reconciledFilesystem = livePolicy.filesystem;
        assert.ok(isRecord(reconciledFilesystem));
        assert.deepEqual(reconciledFilesystem.read_only, priorDefaultReadOnly);
        assert.ok(isRecord(livePolicy.network_policies));
        assert.ok(Object.hasOwn(livePolicy.network_policies, "telemetry-egress"));
        const networkUpdatedObservation = await networkUpdatedDriver.observeNetworkPolicy(
          { ...context, revision: networkUpdatedRevision },
          networkUpdatedDriver.admitNetworkPolicy([], 1),
        );
        assert.equal(networkUpdatedObservation.state, "applied");
        assert.equal(networkUpdatedObservation.matches, true);

        // Track Provider, policy, workload, and start writes on refusal cases to confirm
        // SANDBOX_WORKLOAD_IMMUTABLE rejects before mutating the retained runtime Provider.
        type RefusalWrite =
          | "provider-create"
          | "provider-credentials"
          | "provider-config"
          | "policy"
          | "workload"
          | "start";
        const refusalWrites: RefusalWrite[] = [];
        const baseCreateProvider = client.createProvider.bind(client);
        const baseUpdateProviderCredentials = client.updateProviderCredentials.bind(client);
        const baseUpdateProviderConfig = client.updateProviderConfig.bind(client);
        const baseUpdatePolicy = client.updatePolicy;
        const baseUpdateSandbox = client.updateSandbox;
        const baseStartSandbox = client.startSandbox;
        client.createProvider = async (...args) => {
          refusalWrites.push("provider-create");
          return baseCreateProvider(...args);
        };
        client.updateProviderCredentials = async (...args) => {
          refusalWrites.push("provider-credentials");
          return baseUpdateProviderCredentials(...args);
        };
        client.updateProviderConfig = async (...args) => {
          refusalWrites.push("provider-config");
          return baseUpdateProviderConfig(...args);
        };
        client.updatePolicy = async (...args) => {
          refusalWrites.push("policy");
          return baseUpdatePolicy!(...args);
        };
        client.updateSandbox = async (...args) => {
          refusalWrites.push("workload");
          return baseUpdateSandbox!(...args);
        };
        client.startSandbox = async (...args) => {
          refusalWrites.push("start");
          return baseStartSandbox!(...args);
        };

        // Any other static policy difference (read_only, read_write, process, landlock) fails
        // permanently with SANDBOX_WORKLOAD_IMMUTABLE before mutating the runtime Provider or
        // issuing policy, workload, or start writes.
        phase = "SANDBOX_PHASE_STOPPED";
        const immutableSuccessor = "rev_00000000-0000-4000-8000-000000000010";
        const immutableRequirements = {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": immutableSuccessor },
        };
        const retainedProviderBefore = structuredClone(providerByName(runtimeProvider.name));
        assert.notEqual(retainedProviderBefore.config.oce_revision_id, immutableSuccessor);
        const staticDriftMutations: readonly ((policy: Record<string, unknown>) => void)[] = [
          (policy) => {
            const fs = policy.filesystem;
            assert.ok(isRecord(fs) && Array.isArray(fs.read_only));
            fs.read_only = fs.read_only.filter((value) => value !== "/opt/devtools");
          },
          (policy) => {
            const fs = policy.filesystem;
            assert.ok(isRecord(fs) && Array.isArray(fs.read_write));
            fs.read_write = [...fs.read_write, "/var/tmp"];
          },
          (policy) => {
            const proc = policy.process;
            assert.ok(isRecord(proc));
            proc.run_as_user = "9999";
          },
          (policy) => {
            const landlock = policy.landlock;
            assert.ok(isRecord(landlock));
            landlock.compatibility = "best_effort";
          },
        ];
        for (const mutate of staticDriftMutations) {
          const driftedPolicy = structuredClone(retainedPolicy);
          mutate(driftedPolicy);
          currentRequest().spec.policy = structuredClone(driftedPolicy);
          livePolicy = structuredClone(driftedPolicy);
          await assert.rejects(
            () =>
              driver.provisionHarness({
                ...context,
                revision: {
                  ...completeWorkspaceRevision(fixtureRevision, immutableRequirements),
                  id: immutableSuccessor,
                },
                requirements: immutableRequirements,
              }),
            { code: "SANDBOX_WORKLOAD_IMMUTABLE" },
          );
          assert.deepEqual(refusalWrites, []);
          assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);
        }

        // Explicit policy.filesystem never grandfathers a 9-path retained Sandbox when /sys/fs/cgroup is requested.
        currentRequest().spec.policy = structuredClone(retainedPolicy);
        livePolicy = structuredClone(retainedPolicy);
        const explicitConfig: OpenShellSandboxDriverOptions = {
          ...structuredClone(configuration),
          policy: {
            ...structuredClone(configuration.policy),
            filesystem: {
              readOnly: [
                "/bin",
                "/usr",
                "/lib",
                "/proc",
                "/dev/urandom",
                "/etc",
                "/var/log",
                "/app",
                "/opt/devtools",
                "/sys/fs/cgroup",
              ],
              readWrite: ["/tmp", "/dev/null"],
            },
          },
        };
        const explicitExistingDriver = new ManagedOpenShellSandbox(explicitConfig, {
          id: "openshell-sandbox",
          backend: backendFor(client),
        });
        await assert.rejects(
          () =>
            explicitExistingDriver.provisionHarness({
              ...context,
              revision: {
                ...completeWorkspaceRevision(fixtureRevision, immutableRequirements),
                id: immutableSuccessor,
              },
              requirements: immutableRequirements,
            }),
          { code: "SANDBOX_WORKLOAD_IMMUTABLE" },
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);

        // Missing runtime Provider still refuses static-policy mismatch before createProvider.
        client.providers.delete(runtimeProvider.name);
        await assert.rejects(
          () =>
            explicitExistingDriver.provisionHarness({
              ...context,
              revision: {
                ...completeWorkspaceRevision(fixtureRevision, immutableRequirements),
                id: immutableSuccessor,
              },
              requirements: immutableRequirements,
            }),
          { code: "SANDBOX_WORKLOAD_IMMUTABLE" },
        );
        assert.deepEqual(refusalWrites, []);
        assert.equal(client.providers.has(runtimeProvider.name), false);
        client.providers.set(runtimeProvider.name, structuredClone(retainedProviderBefore));

        // Same-revision setup renewal refuses static-policy mismatch before updateProviderConfig.
        const setupConfigKey = Object.keys(retainedProviderBefore.config).find((key) =>
          key.includes("setup"),
        );
        assert.ok(setupConfigKey);
        const setupPayload = JSON.parse(retainedProviderBefore.config[setupConfigKey]!) as Record<
          string,
          unknown
        >;
        const expiredProvider = {
          ...structuredClone(retainedProviderBefore),
          config: {
            ...retainedProviderBefore.config,
            [setupConfigKey]: JSON.stringify({ ...setupPayload, expiresAtMs: Date.now() - 60_000 }),
          },
        };
        client.providers.set(runtimeProvider.name, structuredClone(expiredProvider));
        await assert.rejects(
          () =>
            explicitExistingDriver.provisionHarness({
              ...context,
              revision: networkUpdatedRevision,
              requirements: networkUpdatedRequirements,
            }),
          { code: "SANDBOX_WORKLOAD_IMMUTABLE" },
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), expiredProvider);
        client.providers.set(runtimeProvider.name, structuredClone(retainedProviderBefore));

        // Same-revision resume with unchanged setup skips Provider writes and still refuses
        // permanently in reconcileHarness.
        await assert.rejects(
          () =>
            explicitExistingDriver.provisionHarness({
              ...context,
              revision: networkUpdatedRevision,
              requirements: networkUpdatedRequirements,
            }),
          { code: "SANDBOX_WORKLOAD_IMMUTABLE" },
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);

        // Stored 9-path policy with divergent live static policy fails permanently with
        // SANDBOX_WORKLOAD_IMMUTABLE before any runtime Provider, policy, workload, or start write.
        const divergentLive = structuredClone(retainedPolicy);
        const divergentLiveFs = divergentLive.filesystem;
        assert.ok(isRecord(divergentLiveFs) && Array.isArray(divergentLiveFs.read_only));
        divergentLiveFs.read_only = [...divergentLiveFs.read_only, "/var/extra"];
        currentRequest().spec.policy = structuredClone(retainedPolicy);
        livePolicy = structuredClone(divergentLive);
        const liveDriftSuccessor = "rev_00000000-0000-4000-8000-000000000011";
        const liveDriftRequirements = {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": liveDriftSuccessor },
        };
        await assert.rejects(
          () =>
            driver.provisionHarness({
              ...context,
              revision: {
                ...completeWorkspaceRevision(fixtureRevision, liveDriftRequirements),
                id: liveDriftSuccessor,
              },
              requirements: liveDriftRequirements,
            }),
          {
            code: "SANDBOX_WORKLOAD_IMMUTABLE",
            message: /Managed replacement cannot change static policy or middleware bindings/,
          },
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);

        // Same-revision resume with live-only static policy drift also refuses before any write.
        await assert.rejects(
          () =>
            driver.provisionHarness({
              ...context,
              revision: networkUpdatedRevision,
              requirements: networkUpdatedRequirements,
            }),
          {
            code: "SANDBOX_WORKLOAD_IMMUTABLE",
            message: /Managed replacement cannot change static policy or middleware bindings/,
          },
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);

        // Changed non-static fixed policy (network_middlewares) refuses before any Provider write.
        const middlewareDiverged = {
          ...structuredClone(retainedPolicy),
          network_middlewares: { extra: { enabled: true } },
        };
        currentRequest().spec.policy = structuredClone(middlewareDiverged);
        livePolicy = structuredClone(middlewareDiverged);
        await assert.rejects(
          () =>
            driver.provisionHarness({
              ...context,
              revision: {
                ...completeWorkspaceRevision(fixtureRevision, liveDriftRequirements),
                id: liveDriftSuccessor,
              },
              requirements: liveDriftRequirements,
            }),
          /Managed replacement cannot change static policy or middleware bindings/,
        );
        assert.deepEqual(refusalWrites, []);
        assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);

        // Missing live policy observation (getPolicyStatus absent) also refuses before any Provider write.
        currentRequest().spec.policy = structuredClone(retainedPolicy);
        livePolicy = structuredClone(retainedPolicy);
        const savedGetPolicyStatus = client.getPolicyStatus;
        delete client.getPolicyStatus;
        try {
          await assert.rejects(
            () =>
              driver.provisionHarness({
                ...context,
                revision: {
                  ...completeWorkspaceRevision(fixtureRevision, liveDriftRequirements),
                  id: liveDriftSuccessor,
                },
                requirements: liveDriftRequirements,
              }),
            /Managed replacement requires current Sandbox policy observation/,
          );
          assert.deepEqual(refusalWrites, []);
          assert.deepEqual(providerByName(runtimeProvider.name), retainedProviderBefore);
        } finally {
          if (savedGetPolicyStatus !== undefined) {
            client.getPolicyStatus = savedGetPolicyStatus;
          }
        }

        // Restoring the creation policy in explicit policy.filesystem resumes cleanly.
        currentRequest().spec.policy = structuredClone(retainedPolicy);
        livePolicy = structuredClone(retainedPolicy);
        const restoredSuccessor = "rev_00000000-0000-4000-8000-000000000012";
        const restoredRequirements = {
          ...requirements,
          labels: { ...requirements.labels, "openclaw.dev/revision": restoredSuccessor },
        };
        const restoredExplicitConfig: OpenShellSandboxDriverOptions = {
          ...structuredClone(configuration),
          policy: {
            ...structuredClone(configuration.policy),
            filesystem: {
              readOnly: [
                "/bin",
                "/usr",
                "/lib",
                "/proc",
                "/dev/urandom",
                "/etc",
                "/var/log",
                "/app",
                "/opt/devtools",
              ],
              readWrite: ["/tmp", "/dev/null"],
            },
          },
        };
        const restoredExplicitDriver = new ManagedOpenShellSandbox(restoredExplicitConfig, {
          id: "openshell-sandbox",
          backend: backendFor(client),
        });
        await restoredExplicitDriver.provisionHarness({
          ...context,
          revision: {
            ...completeWorkspaceRevision(fixtureRevision, restoredRequirements),
            id: restoredSuccessor,
          },
          requirements: restoredRequirements,
        });
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], restoredSuccessor);
        assert.equal(
          providerByName(runtimeProvider.name).config.oce_revision_id,
          restoredSuccessor,
        );
      },
    );
  });
}
