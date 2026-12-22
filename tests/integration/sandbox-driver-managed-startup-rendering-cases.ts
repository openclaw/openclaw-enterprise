import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { RUNTIME_WRAPPER_COMMAND } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import {
  GrpcOpenShellGatewayClient,
  type OpenShellGatewayClient,
  type OpenShellSandboxCreateRequest,
  type OpenShellProviderResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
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
  test("a new managed Sandbox without its sizing is not a retained Sandbox with earlier defaults", async () => {
    // Issue 8997: a retained Sandbox keeps a value that OCE supplied at its creation. A Sandbox
    // that this deployment creates has no earlier value, and a missing limit is never one.
    const client = workspaceGatewayClient();
    const configuration = sandboxInstallation().drivers.sandbox.configuration;
    configuration.gateway = {};
    configuration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    // The Installation sets no sizing, so OCE supplies the only quantities.
    assert.equal("agentResources" in configuration.kubernetes, false);
    const driver = new ManagedOpenShellSandbox(configuration, {
      id: "openshell-sandbox",
      backend: backendFor(client),
    });
    let request: ManagedSandboxRequest | undefined;
    let phase: ManagedSandboxPhase = "SANDBOX_PHASE_PROVISIONING";
    let started = false;
    client.createSandbox = async (value) => {
      assertManagedSandboxRequest(value);
      request = value;
      return storedSandbox(value, { phase });
    };
    // This gateway stores the Sandbox without the resource requests and limits.
    client.getSandbox = async () => {
      if (request === undefined) {
        return undefined;
      }
      const result = storedSandbox(structuredClone(request), { phase, resourceVersion: "7" });
      assert.ok(isRecord(result.spec.template));
      Reflect.deleteProperty(result.spec.template, "resources");
      return result;
    };
    client.startSandbox = async () => {
      started = true;
      return assert.fail("A Sandbox without its limits must not start");
    };
    const { context, revision: fixtureRevision, requirements } = runtimeSandboxFixture(driver);
    const revision = completeWorkspaceRevision(fixtureRevision, requirements);
    requirements.environment = requirements.environment.filter(
      ({ name }) => name !== "OPENCLAW_NODE_CA_PEM",
    );
    requirements.workspaceMounts = [];
    await driver.ensureNamespace(context);
    const provision = () => driver.provisionHarness({ ...context, revision, requirements });
    await assert.rejects(provision(), /Stop the previous managed workload/);
    // A retry finds a Sandbox that exists. It still cannot keep a setting that the Sandbox lacks.
    phase = "SANDBOX_PHASE_STOPPED";
    await assert.rejects(provision(), {
      code: "SANDBOX_WORKLOAD_IMMUTABLE",
      message: /Differing settings: template\.resources\.limits\.ephemeral-storage, /,
    });
    assert.equal(started, false);
  });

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
    // Exercise attachment ordering with a file Provider and no credentials.
    const sourceA = "workspace-files-a";
    const configuration = {
      ...base,
      providers: [sourceA],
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
    // Issue 8997: Compute asks for the same comparison while the previous revision still
    // serves from this Sandbox. A refusal must change nothing, so the Worker can keep the
    // predecessor running. The gateway state must be the same after all the checks.
    phase = "SANDBOX_PHASE_READY";
    const { stopSandbox, updatePolicy, getSandbox: readRetained, getPolicyStatus } = client;
    assert.ok(getPolicyStatus);
    client.stopSandbox = client.updatePolicy = async () => assert.fail("The check must only read");
    const gatewayState = () =>
      structuredClone({ calls: client.calls, providers: [...client.providers], request });
    const stateBefore = gatewayState();
    const changedDriver = (change: (options: typeof configuration) => void) => {
      const changed = structuredClone(configuration);
      change(changed);
      return new ManagedOpenShellSandbox(changed, {
        id: "openshell-sandbox",
        backend: backendFor(client),
      });
    };
    // Unchanged Driver options accept the Sandbox that the same options created.
    await driver.verifyRetainedHarness({ ...context, revision: successor });
    for (const changed of [
      resizedDriver,
      changedDriver((options) => Object.assign(options, { logLevel: "debug" })),
      changedDriver((options) => Object.assign(options.kubernetes, { userNamespaces: true })),
    ]) {
      await assert.rejects(changed.verifyRetainedHarness({ ...context, revision: successor }), {
        code: "SANDBOX_WORKLOAD_IMMUTABLE",
      });
    }
    // The refusal names the setting and never its value.
    await assert.rejects(resizedDriver.verifyRetainedHarness({ ...context, revision: successor }), {
      message: /Differing settings: template\.resources\.requests\.cpu\.$/,
    });
    // The revision that owns the Sandbox has no predecessor in it. Preparation decides alone.
    await resizedDriver.verifyRetainedHarness({ ...context, revision });
    const reownedDriver = changedDriver((options) => {
      options.policy.process.runAsUser = "1001";
    });
    for (const check of [
      () => reownedDriver.verifyRetainedHarness({ ...context, revision: successor }),
      // The creation policy agrees and only the current policy differs.
      () => {
        client.getPolicyStatus = async (selector, signal) => {
          const status = await getPolicyStatus.call(client, selector, signal);
          return { ...status, policy: { ...status.policy, process: { run_as_user: "1001" } } };
        };
        return driver.verifyRetainedHarness({ ...context, revision: successor });
      },
    ]) {
      await assert.rejects(check(), {
        code: "SANDBOX_POLICY_IMMUTABLE",
        message:
          /Differing settings: (policy\.process\.run_as_group, )?policy\.process\.run_as_user\.$/,
      });
    }
    client.getPolicyStatus = getPolicyStatus;
    // Issue 8997: the Sandbox keeps a value that it has when the Installation does not set that
    // value now: a log level that OCE supplied, and a user namespace setting that the
    // Installation removed.
    const check = (selected: ManagedOpenShellSandbox) =>
      selected.verifyRetainedHarness({ ...context, revision: successor });
    const keptSpec = currentRequest().spec;
    currentRequest().spec = structuredClone(keptSpec);
    currentRequest().spec.log_level = "debug";
    currentRequest().spec.template.user_namespaces = true;
    await check(
      changedDriver((options) => Reflect.deleteProperty(options.kubernetes, "userNamespaces")),
    );
    // A different value that the Installation sets is still a refusal.
    await assert.rejects(check(driver), {
      message: /Differing settings: template\.user_namespaces\.$/,
    });
    // A setting that the Sandbox does not have is not a value to keep. The message names the
    // settings and stays in the length that the Worker logs.
    Reflect.deleteProperty(currentRequest().spec, "log_level");
    currentRequest().spec.template.user_namespaces = keptSpec.template.user_namespaces;
    await assert.rejects(check(driver), { message: /Differing settings: log_level\.$/ });
    Reflect.deleteProperty(currentRequest().spec.template, "resources");
    await assert.rejects(check(driver), (error: Error) => {
      assert.match(error.message, /settings: log_level, template\.resources\.\S+, .*\d more\.$/);
      assert.ok(error.message.length <= 256, error.message);
      return true;
    });
    currentRequest().spec = keptSpec;
    // The same rule protects the static policy. A policy without Landlock or without its
    // filesystem section, or without a path that the Harness needs, is not an earlier default.
    const withPolicy = async (
      change: (policy: Record<string, unknown>) => void,
      expected: RegExp,
      stored = true,
    ) => {
      const original = currentRequest().spec.policy;
      const policy = structuredClone(original);
      change(policy);
      if (stored) {
        currentRequest().spec.policy = policy;
      }
      client.getPolicyStatus = async (selector, signal) => ({
        ...(await getPolicyStatus.call(client, selector, signal)),
        policy,
      });
      await assert.rejects(check(driver), { code: "SANDBOX_POLICY_IMMUTABLE", message: expected });
      currentRequest().spec.policy = original;
      client.getPolicyStatus = getPolicyStatus;
    };
    const paths = (policy: Record<string, unknown>): string[] => {
      assert.ok(isRecord(policy.filesystem) && Array.isArray(policy.filesystem.read_only));
      return policy.filesystem.read_only;
    };
    await withPolicy(
      (policy) => Reflect.deleteProperty(policy, "landlock"),
      /settings: policy\.landlock\.compatibility\.$/,
    );
    await withPolicy(
      (policy) => Object.assign(policy, { landlock: { compatibility: "best_effort" } }),
      /settings: policy\.landlock\.compatibility\.$/,
    );
    await withPolicy(
      (policy) => Reflect.deleteProperty(policy, "filesystem"),
      /settings: policy\.filesystem\./,
    );
    // The Driver adds its bootstrap path last. The retained list must hold it.
    await withPolicy((policy) => paths(policy).pop(), /settings: policy\.filesystem\.read_only\.$/);
    // The stored policy agrees with the request. The current policy lost a default path.
    await withPolicy(
      (policy) => paths(policy).splice(paths(policy).indexOf("/opt"), 1),
      /settings: policy\.filesystem\.read_only\.$/,
      false,
    );
    // The check refuses the old caller-config layout as preparation does.
    currentRequest().spec.template = {
      ...previousTemplate,
      driver_config: { fields: { kubernetes: { structValue: { fields: containers } } } },
    };
    await assert.rejects(driver.verifyRetainedHarness({ ...context, revision: successor }), {
      code: "SANDBOX_RECREATION_REQUIRED",
    });
    currentRequest().spec.template = originalTemplate;
    // An Agent without a Sandbox has nothing to compare. The gateway also answers NOT_FOUND
    // for a Sandbox in a Workspace that it hides from the controller, so the missing Sandbox
    // counts only while the owned Workspace is visible.
    const { getWorkspace } = client;
    client.getSandbox = async () => undefined;
    await resizedDriver.verifyRetainedHarness({ ...context, revision: successor });
    // With a Workspace that the gateway reports missing, the check must fail. The Worker then
    // stops nothing, and the predecessor keeps serving. The later stop could not confirm the
    // absence either.
    client.getWorkspace = async () => undefined;
    await assert.rejects(
      resizedDriver.verifyRetainedHarness({ ...context, revision: successor }),
      /Cannot confirm managed Sandbox absence/,
    );
    // An identity that lost its Workspace role gets a refusal of the Workspace read. That
    // failure must reach the Worker too.
    const refused = new Error("OpenShell GetWorkspace refused: PERMISSION_DENIED");
    client.getWorkspace = async () => {
      throw refused;
    };
    await assert.rejects(
      resizedDriver.verifyRetainedHarness({ ...context, revision: successor }),
      (error) => error === refused,
    );
    client.getWorkspace = getWorkspace;
    // A Sandbox that only a later read finds is compared like any retained Sandbox: the
    // refusal below needs its sizing.
    let sandboxReads = 0;
    client.getSandbox = async (selector, signal) => {
      sandboxReads += 1;
      return sandboxReads === 1 ? undefined : readRetained.call(client, selector, signal);
    };
    await assert.rejects(resizedDriver.verifyRetainedHarness({ ...context, revision: successor }), {
      code: "SANDBOX_WORKLOAD_IMMUTABLE",
    });
    client.getSandbox = readRetained;
    // The checks added only reads of the Workspace, for the missing Sandbox cases.
    const stateAfter = gatewayState();
    assert.deepEqual(
      stateAfter.calls.slice(stateBefore.calls.length).filter(([call]) => call !== "getWorkspace"),
      [],
    );
    assert.deepEqual({ ...stateAfter, calls: stateBefore.calls }, stateBefore);
    // After the stop, preparation refuses a changed static policy with the same code.
    phase = "SANDBOX_PHASE_STOPPED";
    await assert.rejects(reownedDriver.provisionHarness({ ...context, revision, requirements }), {
      code: "SANDBOX_POLICY_IMMUTABLE",
    });
    Object.assign(client, { stopSandbox, updatePolicy });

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
        const sourceB = "workspace-files-b";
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
        const replacement = new ManagedOpenShellSandbox(
          { ...configuration, providers: [sourceB] },
          { id: driver.id, backend: backendFor(client) },
        );
        const provision = (id: string, selected: ManagedOpenShellSandbox) =>
          selected.provisionHarness({
            ...context,
            revision: { ...revision, id },
            requirements: {
              ...requirements,
              labels: { ...requirements.labels, "openclaw.dev/revision": id },
            },
          });
        phase = "SANDBOX_PHASE_STOPPED";
        const prior = "rev_00000000-0000-4000-8000-000000000005";
        await provision(prior, driver);
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], prior);
        phase = "SANDBOX_PHASE_STOPPED";
        loseResponse = "detach";
        const next = "rev_00000000-0000-4000-8000-000000000006";
        await assert.rejects(provision(next, replacement), /lost mutation response/);
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        assert.equal(currentRequest().spec.providers.includes(sourceA), false);
        loseResponse = "attach";
        await assert.rejects(provision(next, replacement), /lost mutation response/);
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        // A retry with already-correct attachments must still check current policy;
        // membership alone cannot authorize starting the desired workload.
        client.getPolicyStatus = async () => policyStatus({ network_policies: {} });
        await assert.rejects(provision(next, replacement), /static policy or middleware bindings/);
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
        client.getPolicyStatus = async () => policyStatus(structuredClone(policy));
        await provision(next, replacement);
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

        // Issue 8997: an earlier release created this Sandbox with other built-in defaults: a
        // smaller scratch limit and no read access to /opt. The Installation sets neither
        // value, so the Sandbox keeps both and the next version still deploys.
        const quantities = (kind: string): Record<string, unknown> => {
          const { resources } = currentRequest().spec.template;
          assert.ok(isRecord(resources) && isRecord(resources.fields));
          const entry = resources.fields[kind];
          assert.ok(isRecord(entry) && isRecord(entry.structValue));
          assert.ok(isRecord(entry.structValue.fields));
          return entry.structValue.fields;
        };
        const readOnlyPaths = (value: Readonly<Record<string, unknown>>): unknown[] => {
          assert.ok(isRecord(value.filesystem) && Array.isArray(value.filesystem.read_only));
          return value.filesystem.read_only;
        };
        phase = "SANDBOX_PHASE_STOPPED";
        quantities("limits")["ephemeral-storage"] = { stringValue: "512Mi" };
        for (const stored of [currentRequest().spec.policy, policy]) {
          assert.equal(readOnlyPaths(stored).includes("/opt"), true);
          readOnlyPaths(stored).splice(readOnlyPaths(stored).indexOf("/opt"), 1);
        }
        const kept = "rev_00000000-0000-4000-8000-000000000008";
        await replacement.verifyRetainedHarness({
          ...context,
          revision: { ...revision, id: kept },
        });
        // OCE sets the scratch sizing in place of an Installation value. So an Installation
        // value equal to the present default is not a setting of the Installation, and the
        // Sandbox keeps its earlier limit there too.
        const sameAsDefault = structuredClone({ ...configuration, providers: [sourceB] });
        Object.assign(sameAsDefault.kubernetes.agentResources.limits, {
          "ephemeral-storage": "1Gi",
        });
        await new ManagedOpenShellSandbox(sameAsDefault, {
          id: driver.id,
          backend: backendFor(client),
        }).verifyRetainedHarness({ ...context, revision: { ...revision, id: kept } });
        await provision(kept, replacement);
        assert.equal(phase, "SANDBOX_PHASE_READY");
        assert.equal((await readSandbox())?.labels["openclaw.dev/revision"], kept);
        assert.deepEqual(quantities("limits")["ephemeral-storage"], { stringValue: "512Mi" });
        assert.equal(readOnlyPaths(currentRequest().spec.policy).includes("/opt"), false);
        assert.equal(readOnlyPaths(policy).includes("/opt"), false);
        // A value that the Installation sets is still refused, and the refusal names it.
        phase = "SANDBOX_PHASE_STOPPED";
        quantities("requests").memory = { stringValue: "768Mi" };
        await assert.rejects(provision("rev_00000000-0000-4000-8000-000000000009", replacement), {
          code: "SANDBOX_WORKLOAD_IMMUTABLE",
          message: /Differing settings: template\.resources\.requests\.memory\.$/,
        });
        quantities("requests").memory = { stringValue: "1Gi" };

        // A policy changed through the live API is not reflected in spec.policy.
        // Attachment reconciliation must refuse it before detaching a file Provider.
        phase = "SANDBOX_PHASE_STOPPED";
        client.getPolicyStatus = async () => policyStatus({ network_policies: {} });
        await assert.rejects(
          provision("rev_00000000-0000-4000-8000-000000000007", driver),
          /static policy or middleware bindings/,
        );
        assert.equal(mutations.length, 2);
        client.getPolicyStatus = async () => policyStatus(structuredClone(policy));
        client.detachSandboxProvider = async () => ({});
        await assert.rejects(
          provision("rev_00000000-0000-4000-8000-000000000007", driver),
          /attachment readback differs/,
        );
        assert.equal(phase, "SANDBOX_PHASE_STOPPED");
      },
    );
  });
}
