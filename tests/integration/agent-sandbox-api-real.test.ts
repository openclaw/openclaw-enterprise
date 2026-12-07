import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { test } from "node:test";
import { loadInstallationConfiguration } from "../../apps/controller/src/composition/installation-config.ts";
import type { KubernetesAuthentication } from "../../apps/controller/src/drivers/kubernetes/authentication.ts";
import type { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  AgentReadResponse,
  AgentRevisionReadResponse,
  ConfigurationResponse,
  NamespaceResponse,
  SecretResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";
import {
  createProvisioningApiFixture,
  createProvisioningContext,
} from "../helpers/kubernetes-provisioning-api.ts";
import { waitFor } from "../helpers/kubernetes-compute-real.mjs";
import {
  runSandboxApiWithCleanup,
  sandboxApiStatus,
} from "../helpers/agent-sandbox-api-cleanup.ts";
import type {
  KubernetesObjectApi,
  KubernetesObject,
  CoreV1Api,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";

const selected = process.env.OCC_TEST_AGENT_SANDBOX_API_REAL === "1";
const diagnosticCodes = new Set([
  "AGENT_GATEWAY_UNAVAILABLE",
  "KUBERNETES_CONFIGURATION_INVALID",
  "KUBERNETES_OWNERSHIP_CONFLICT",
  "KUBERNETES_API_TIMEOUT",
  "KUBERNETES_API_UNAVAILABLE",
  "KUBERNETES_API_REJECTED",
  "KUBERNETES_DEPENDENCY_UNAVAILABLE",
  "KUBERNETES_PREPARATION_FAILED",
]);
const diagnosticSteps = new Set([
  "prepare_revision",
  "workspace_setup",
  "gateway_configuration",
  "gateway_routing",
  "repository_material",
  "gateway_config_map",
  "plugin_runtime",
  "gateway_service_account",
  "gateway_network_policy",
  "harness_workspace_claim",
  "gateway_private_state_claim",
  "harness_auth",
  "gateway_secret_environment",
  "gateway_channel_network_policy",
  "gateway_workspace_node_binding",
  "gateway_runtime_audit",
  "gateway_deployment",
  "gateway_service",
  "gateway_route",
  "sandbox_provision",
]);
const diagnosticClasses = new Set([
  "TransientDependencyError",
  "ConfigurationHarnessError",
  "ConfigurationFailure",
  "OwnershipFailure",
  "KubernetesRequestTimeout",
  "KubernetesApiUnavailableError",
  "KubernetesApiError",
  "DependencyUnavailableError",
  "KubernetesPreparationFailure",
]);
function preparationDiagnostic(
  event: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (event.event !== "worker.compute-prepare-failed") {
    return undefined;
  }
  const allowed = (value: unknown, values: ReadonlySet<string>) =>
    typeof value === "string" && values.has(value) ? value : "OTHER";
  const result: Record<string, unknown> = {
    event: "worker.compute-prepare-failed",
    code: allowed(event.code, diagnosticCodes),
    step: allowed(event.step, diagnosticSteps),
    errorClass: allowed(event.errorClass, diagnosticClasses),
  };
  if (
    typeof event.status === "number" &&
    Number.isInteger(event.status) &&
    event.status >= 100 &&
    event.status <= 599
  ) {
    result.status = event.status;
  }
  if (typeof event.message === "string") {
    const socket =
      /^The Agent Gateway route was unreachable \((EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT)\)\.$/u.exec(
        event.message,
      );
    const upgrade =
      /^The Agent Gateway route answered HTTP (404|502|503|504) to the connection upgrade\.$/u.exec(
        event.message,
      );
    if (socket) {
      result.gatewayCause = socket[1];
    } else if (upgrade) {
      result.gatewayCause = `UPGRADE_${upgrade[1]}`;
    } else if (event.message === "An Agent Gateway request timed out.") {
      result.gatewayCause = "TIMEOUT";
    } else if (
      event.message === "The Agent Gateway closed the connection or reported itself unavailable."
    ) {
      result.gatewayCause = "CLOSED_OR_UNAVAILABLE";
    }
  }
  return result;
}
function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is required`);
  return value;
}

async function waitForNetworkEvidence(path: string, sandboxUid: string, podUid: string) {
  if (!isAbsolute(path) || typeof process.getuid !== "function") {
    throw new Error("Network evidence requires an absolute private temporary file.");
  }
  let parent: string;
  try {
    parent = await realpath(dirname(path));
    const roots = [await realpath(tmpdir()), await realpath("/private/tmp")];
    const directory = await stat(parent);
    if (
      !roots.some((root) => parent.startsWith(`${root}${sep}`)) ||
      !directory.isDirectory() ||
      directory.uid !== process.getuid() ||
      (directory.mode & 0o077) !== 0
    ) {
      throw new Error();
    }
  } catch {
    throw new Error("Network evidence requires an owned private temporary directory.");
  }
  const target = join(parent, path.slice(path.lastIndexOf(sep) + 1));
  await waitFor(
    "independent network evidence",
    async () => {
      let file;
      try {
        file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        if (asRecord(error)?.code === "ENOENT") {
          return undefined;
        }
        file = undefined;
      }
      if (!file) {
        throw new Error("Network evidence could not be opened safely.");
      }
      try {
        const metadata = await file.stat();
        if (
          !metadata.isFile() ||
          metadata.uid !== process.getuid!() ||
          (metadata.mode & 0o077) !== 0 ||
          metadata.size > 4096
        ) {
          throw new Error();
        }
        const evidence: unknown = JSON.parse(await file.readFile("utf8"));
        assert.deepEqual(evidence, {
          sandboxUid,
          podUid,
          controlReachable: true,
          sandboxBlocked: true,
        });
      } catch {
        throw new Error("Network evidence is invalid or does not match the ready workload.");
      } finally {
        await file.close();
      }
      return true;
    },
    25_000,
  );
}

test("network evidence requires the exact private workload record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-network-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "evidence.json");
  const evidence = {
    sandboxUid: "test-sandbox",
    podUid: "test-pod",
    controlReachable: true,
    sandboxBlocked: true,
  };
  await writeFile(path, JSON.stringify(evidence), { mode: 0o600 });
  await waitForNetworkEvidence(path, evidence.sandboxUid, evidence.podUid);
  await writeFile(path, JSON.stringify({ ...evidence, extra: true }));
  await assert.rejects(
    waitForNetworkEvidence(path, evidence.sandboxUid, evidence.podUid),
    /invalid/,
  );
  await writeFile(path, JSON.stringify({ ...evidence, sandboxBlocked: false }));
  await assert.rejects(
    waitForNetworkEvidence(path, evidence.sandboxUid, evidence.podUid),
    /invalid/,
  );
  await assert.rejects(waitForNetworkEvidence("relative.json", "a", "b"), /absolute/);
});

test(
  "OCC provisions, readies and stops a local Agent Sandbox",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_AGENT_SANDBOX_API_REAL=1 for a verified disposable cluster.",
    timeout: 600_000,
  },
  async (t) => {
    const modelKey = required("OCC_TEST_AGENT_SANDBOX_MODEL_KEY");
    if (process.env.OCC_TEST_AGENT_SANDBOX_NETWORK_EVIDENCE_FILE === undefined) {
      t.diagnostic("Lifecycle-only run: independent network evidence is not included.");
    }
    assert.ok(
      /^SYNTHETIC-OCE-EGRESS-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-v1$/u.test(
        modelKey,
      ),
      "The model key must have the synthetic fixture format.",
    );
    const db = new URL(required("OCC_TEST_DATABASE_URL"));
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(db.hostname));
    assert.match(db.pathname, /^\/openclaw_k8s_[a-z0-9_]+$/u);
    const tenantName = required("OCC_TEST_AGENT_SANDBOX_API_NAMESPACE");
    assert.match(tenantName, /^oce-as-test-[a-z0-9-]+$/u);
    const tenantUid = required("OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_UID");
    const owner = required("OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_OWNER");
    const secretNamespace = required("OCC_INSTALLATION_SECRET_NAMESPACE");
    const drivers = await loadInstallationConfiguration({
      mode: "development",
      environment: process.env,
    });
    assert.ok(drivers?.sandboxDriver);
    const sandboxConfig = asRecord(drivers.installation.drivers.sandbox?.configuration);
    const modelFixture = asRecord(sandboxConfig?.fixture);
    assert.equal(modelFixture?.credentialSha256, sha256Hex(modelKey));
    assert.equal(modelFixture?.hostname, "model.as03.test");
    assert.equal(modelFixture?.port, 8443);
    assert.notEqual(modelFixture?.namespace, tenantName);
    const computeConfiguration = asRecord(drivers.installation.drivers.compute.configuration);
    assert.ok(computeConfiguration);
    const modelProvider = asRecord(asRecord(computeConfiguration.runtime)?.modelProvider);
    assert.equal(modelProvider?.protocol, "openai-responses");
    assert.equal(modelProvider?.baseUrl, "https://model.as03.test:8443/v1");
    assert.notEqual(modelProvider?.supportsStandaloneWebSearch, true);
    const auth = computeConfiguration.authentication as KubernetesAuthentication;
    const compute = drivers.computeDriver as unknown as {
      clients(plane: "control"): Promise<{ objects: KubernetesObjectApi; core: CoreV1Api }>;
      resolveNamespace(namespaceId: string, selection?: string): Promise<unknown>;
    };
    await (drivers.computeDriver as KubernetesComputeDriver).preflight();
    await assert.rejects(
      compute.resolveNamespace("ns-outside", "oce-as-test-other"),
      /only its bound external Namespace/,
    );
    const clients = await compute.clients("control");
    const namespace = await clients.core.readNamespace({ name: tenantName });
    assert.equal(namespace.metadata?.uid, tenantUid);
    assert.match(owner, /^[a-f0-9]{32}$/u);
    assert.equal(namespace.metadata?.labels?.["testing.openclaw.dev/disposable-owner"], owner);
    assert.equal(namespace.metadata?.labels?.["openclaw.dev/namespace"], undefined);
    assert.equal(namespace.metadata?.annotations?.["openclaw.dev/namespace-id"], undefined);
    assert.equal(namespace.metadata?.annotations?.["openclaw.dev/namespace-lifecycle"], "external");
    const context = createProvisioningContext(t);
    const seenDiagnostics = new Set<string>();
    const fixture = await createProvisioningApiFixture(
      context,
      drivers.computeDriver as KubernetesComputeDriver,
      auth,
      secretNamespace,
      (event) => {
        const diagnostic = preparationDiagnostic(event);
        if (!diagnostic || seenDiagnostics.size >= 20) {
          return;
        }
        const line = JSON.stringify(diagnostic);
        if (!seenDiagnostics.has(line)) {
          seenDiagnostics.add(line);
          t.diagnostic(line);
        }
      },
      drivers,
    );
    const created = await fixture.requestChecked(NamespaceResponse, 201, "POST", "/namespaces", {
      name: `agent-sandbox-api-${randomUUID()}`,
      existingNamespace: tenantName,
    });
    const namespaceId = created.data.id;
    const base = `/namespaces/${namespaceId}`;
    let agentId: string | undefined;
    let configurationId: string | undefined;
    let provisioningStarted = false;
    let inconsistentConfiguration = false;
    let secretId: string | undefined;
    let provisioningUrl: string | undefined;
    const unrelatedName = `as-test-unrelated-${randomUUID()}`;
    const unrelatedData = { marker: "inert synthetic test data" };
    const unrelatedTarget = {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: unrelatedName, namespace: tenantName },
    };
    let unrelatedCreateAttempted = false;
    let unrelatedUid: string | undefined;
    await runSandboxApiWithCleanup(
      async () => {
        await fixture.startWorker();
        await waitFor("API test Namespace ready", async () => {
          const result = await fixture.requestChecked(NamespaceResponse, 200, "GET", base);
          return result.data.status === "ready" || undefined;
        });
        unrelatedCreateAttempted = true;
        const unrelated = await clients.objects.create<
          KubernetesObject & { data: typeof unrelatedData }
        >({
          ...unrelatedTarget,
          data: unrelatedData,
        });
        assert.equal(unrelated.metadata?.name, unrelatedName);
        assert.equal(unrelated.metadata?.namespace, tenantName);
        assert.ok(unrelated.metadata?.uid);
        unrelatedUid = unrelated.metadata.uid;
        assert.deepEqual(asRecord(unrelated)?.data, unrelatedData);
        const secret = await fixture.requestChecked(
          SecretResponse,
          201,
          "POST",
          `${base}/secrets`,
          {
            name: "Synthetic model fixture",
            value: modelKey,
          },
        );
        secretId = secret.data.id;
        const model = `codex/${defaultAgentModel}`;
        provisioningStarted = true;
        const request = await fixture.requestChecked(
          AgentProvisioningResponse,
          202,
          "POST",
          `${base}/agents/provision`,
          {
            requestId: `req_${randomUUID()}`,
            name: `sandbox-${randomUUID()}`,
            executionMode: "dedicated",
            configuration: {
              kind: "agent",
              values: {
                gateway: {
                  mode: "local",
                  controlUi: { enabled: false },
                  auth: {
                    mode: "trusted-proxy",
                    trustedProxy: {
                      userHeader: "x-occ-identity",
                      allowUsers: ["occ-workspace-files"],
                    },
                    identityScopes: { "occ-workspace-files": ["operator.admin"] },
                  },
                },
                agents: {
                  defaults: { model, models: { [model]: { agentRuntime: { id: "codex" } } } },
                },
              },
            },
            harnessAuth: { method: "api_key", source: secret.data.ref },
          },
        );
        provisioningUrl = request.data.provisioning.url;
        configurationId = request.data.provisioning.configurationId;
        let lastDeployment = "no observation";
        const complete = await waitFor(
          () => `OCC Agent Sandbox deployment (${lastDeployment})`,
          async () => {
            const result = await fixture.requestChecked(
              AgentProvisioningStatusResponse,
              200,
              "GET",
              request.data.provisioning.url,
            );
            agentId = result.data.agentId ?? agentId;
            if (result.data.configurationId !== undefined) {
              if (
                configurationId !== undefined &&
                configurationId !== result.data.configurationId
              ) {
                inconsistentConfiguration = true;
                throw new Error("Provisioning Configuration identity changed.");
              }
              configurationId = result.data.configurationId;
            }
            const attempt = result.data.progress?.lastAttempt;
            const diagnostic = attempt
              ? sandboxApiStatus("last attempt", { status: 200, body: { error: attempt } })
              : "last attempt unavailable";
            lastDeployment = `status ${result.data.status}, phase ${result.data.phase}, attempts ${result.data.attemptCount}, ${diagnostic}`;
            if (result.data.status === "failed") {
              throw new Error(
                sandboxApiStatus("Provisioning", {
                  status: 200,
                  body: { error: result.data.error },
                }),
              );
            }
            return result.data.status === "succeeded" ? result.data : undefined;
          },
          420_000,
        );
        assert.ok(complete.agentId && complete.revisionId);
        agentId = complete.agentId;
        const saved = await fixture.requestChecked(
          AgentRevisionReadResponse,
          200,
          "GET",
          `${base}/agents/${agentId}/revisions/${complete.revisionId}`,
        );
        assert.ok("harness" in saved.data, "The revision must expose its saved Harness settings.");
        assert.equal(asRecord(asRecord(saved.data.configuration)?.gateway)?.mode, "local");
        const savedProvider = asRecord(saved.data.harness.configuration.modelProvider);
        assert.equal(savedProvider?.baseUrl, "https://model.as03.test:8443/v1");
        assert.equal(savedProvider?.protocol, "openai-responses");
        const objects = clients.objects;
        const selector = `openclaw.dev/namespace=${namespaceId},openclaw.dev/agent=${agentId},openclaw.dev/revision=${complete.revisionId}`;
        const sandboxes = await objects.list(
          "agents.x-k8s.io/v1beta1",
          "Sandbox",
          tenantName,
          undefined,
          undefined,
          undefined,
          undefined,
          selector,
        );
        assert.equal(sandboxes.items.length, 1);
        const sandbox = sandboxes.items[0]!;
        assert.ok(sandbox.metadata?.uid);
        const pods = await objects.list(
          "v1",
          "Pod",
          tenantName,
          undefined,
          undefined,
          undefined,
          undefined,
          `${selector},openclaw.dev/workload-role=agent`,
        );
        assert.equal(pods.items.length, 1);
        assert.ok(
          pods.items[0]?.metadata?.ownerReferences?.some(
            (ref) => ref.controller === true && ref.uid === sandbox.metadata?.uid,
          ),
        );
        assert.ok(
          (
            asRecord(pods.items[0])?.status as { conditions?: { type: string; status: string }[] }
          )?.conditions?.some(
            (condition) => condition.type === "Ready" && condition.status === "True",
          ),
        );
        const evidenceFile = process.env.OCC_TEST_AGENT_SANDBOX_NETWORK_EVIDENCE_FILE;
        if (evidenceFile !== undefined) {
          const podUid = pods.items[0]?.metadata?.uid;
          assert.ok(podUid);
          t.diagnostic("Ready for independent network evidence.");
          await waitForNetworkEvidence(evidenceFile, sandbox.metadata.uid, podUid);
        }
        const stopped = await fixture.request("POST", `${base}/agents/${agentId}/stop`);
        assert.equal(stopped.status, 202);
        await waitFor(
          "OCC stops the owned Sandbox",
          async () => {
            const agent = await fixture.requestChecked(
              AgentReadResponse,
              200,
              "GET",
              `${base}/agents/${agentId}`,
            );
            const remaining = await objects.list(
              "agents.x-k8s.io/v1beta1",
              "Sandbox",
              tenantName,
              undefined,
              undefined,
              undefined,
              undefined,
              selector,
            );
            const remainingPods = await objects.list(
              "v1",
              "Pod",
              tenantName,
              undefined,
              undefined,
              undefined,
              undefined,
              selector,
            );
            return (
              (agent.data.desiredRuntimeState === "stopped" &&
                remaining.items.length === 0 &&
                remainingPods.items.length === 0) ||
              undefined
            );
          },
          180_000,
        );
        const preserved = await clients.objects.read(unrelatedTarget);
        assert.equal(preserved.metadata?.uid, unrelatedUid);
        assert.deepEqual(asRecord(preserved)?.data, unrelatedData);
      },
      async () => {
        if (
          provisioningStarted &&
          (!provisioningUrl || !agentId || !configurationId || inconsistentConfiguration)
        ) {
          await fixture.stopWorker();
          throw new Error(
            "Provisioning did not confirm its Agent and Configuration identities; preserve the disposable Namespace and inspect its pending work.",
          );
        }
        if (agentId) {
          const stopped = await fixture.request("POST", `${base}/agents/${agentId}/stop`);
          const stopStatus = sandboxApiStatus("Agent stop", stopped);
          t.diagnostic(stopStatus);
          if (stopped.status !== 202) {
            throw new Error(stopStatus);
          }
          await waitFor(
            "Agent stop cleanup",
            async () => {
              const result = await fixture.requestChecked(
                AgentReadResponse,
                200,
                "GET",
                `${base}/agents/${agentId}`,
              );
              return (
                (result.data.desiredRuntimeState === "stopped" &&
                  result.data.activeRevisionId === undefined) ||
                undefined
              );
            },
            180_000,
          );
          const ownerSelector = `openclaw.dev/namespace=${namespaceId},openclaw.dev/agent=${agentId}`;
          await waitFor(
            "owned Agent resources to terminate",
            async () => {
              const sandboxes = await clients.objects.list(
                "agents.x-k8s.io/v1beta1",
                "Sandbox",
                tenantName,
                undefined,
                undefined,
                undefined,
                undefined,
                ownerSelector,
              );
              const pods = await clients.objects.list(
                "v1",
                "Pod",
                tenantName,
                undefined,
                undefined,
                undefined,
                undefined,
                ownerSelector,
              );
              for (const list of [sandboxes, pods]) {
                const metadata = asRecord(list.metadata);
                if (
                  !Array.isArray(list.items) ||
                  metadata?.continue ||
                  metadata?._continue ||
                  metadata?.remainingItemCount
                ) {
                  throw new Error("Agent resource absence could not be verified.");
                }
              }
              return (sandboxes.items.length === 0 && pods.items.length === 0) || undefined;
            },
            180_000,
          );
          const removed = await fixture.request("DELETE", `${base}/agents/${agentId}`);
          const agentStatus = sandboxApiStatus("Agent deletion", removed);
          t.diagnostic(agentStatus);
          if (removed.status !== 202) {
            throw new Error(agentStatus);
          }
          await waitFor(
            "Agent deletion",
            async () =>
              (await fixture.request("GET", `${base}/agents/${agentId}`)).status === 404 ||
              undefined,
            180_000,
          );
        }
        if (configurationId) {
          const configurationPath = `${base}/configurations/${configurationId}`;
          const configuration = await fixture.requestChecked(
            ConfigurationResponse,
            200,
            "GET",
            configurationPath,
          );
          if (
            configuration.data.id !== configurationId ||
            configuration.data.namespaceId !== namespaceId
          ) {
            throw new Error("Provisioning Configuration ownership could not be confirmed.");
          }
          const removed = await fixture.request("DELETE", configurationPath);
          const configurationStatus = sandboxApiStatus("Configuration deletion", removed);
          t.diagnostic(configurationStatus);
          if (removed.status !== 204) {
            throw new Error(configurationStatus);
          }
          const remaining = await fixture.request("GET", configurationPath);
          if (remaining.status !== 404) {
            throw new Error(sandboxApiStatus("Configuration deletion readback", remaining));
          }
        }
        if (secretId) {
          const removed = await fixture.request("DELETE", `${base}/secrets/${secretId}`);
          const secretStatus = sandboxApiStatus("Synthetic Secret deletion", removed);
          t.diagnostic(secretStatus);
          if (![202, 204].includes(removed.status)) {
            throw new Error(secretStatus);
          }
          await waitFor(
            "Synthetic Secret deletion",
            async () =>
              (await fixture.request("GET", `${base}/secrets/${secretId}`)).status === 404 ||
              undefined,
            180_000,
          );
        }
        if (unrelatedCreateAttempted) {
          if (!unrelatedUid) {
            throw new Error("Unrelated ConfigMap creation was uncertain; preserve the Namespace.");
          }
          const unrelated = await clients.objects.read(unrelatedTarget);
          if (unrelated.metadata?.uid !== unrelatedUid) {
            throw new Error("Unrelated ConfigMap identity changed; preserve the Namespace.");
          }
          await clients.objects.delete(
            unrelatedTarget,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { preconditions: { uid: unrelatedUid } },
          );
        }
        const removedNamespace = await fixture.request("DELETE", base);
        const namespaceStatus = sandboxApiStatus("Namespace deletion", removedNamespace);
        t.diagnostic(namespaceStatus);
        if (removedNamespace.status !== 202) {
          throw new Error(namespaceStatus);
        }
        await waitFor(
          "Namespace deletion",
          async () => (await fixture.request("GET", base)).status === 404 || undefined,
          180_000,
        );
      },
    );
  },
);
