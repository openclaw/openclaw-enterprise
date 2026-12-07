import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CredentialSourceId, NamespaceId } from "../../packages/contracts/src/index.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { openShellWorkspaceName } from "../../apps/controller/src/backends/openshell/backend.ts";
import { protectedText } from "./qa-secrets.ts";
import { validateExplicitK3dLoopbackContext } from "./kubernetes-real.ts";
import { createOpenShellKubernetesFixture } from "./openshell-kubernetes-real.mjs";

async function prepareInstallation(context, input, selection) {
  // Validate file-supplied path segments before reading credentials or contacting the cluster.
  assert.ok(
    typeof input.namespaceId === "string" &&
      new RegExp(NamespaceId.pattern, "u").test(input.namespaceId),
    "Invalid Namespace ID",
  );
  assert.ok(
    typeof input.modelSourceId === "string" &&
      new RegExp(CredentialSourceId.pattern, "u").test(input.modelSourceId),
    "Invalid Credential Source ID",
  );
  await validateExplicitK3dLoopbackContext(selection);
  const fixture = createOpenShellKubernetesFixture(selection);
  const apiUrl = new URL(input.apiUrl);
  assert.ok(!apiUrl.username && !apiUrl.password && !apiUrl.search && !apiUrl.hash);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].find((host) => host === apiUrl.hostname);
  assert.ok(loopback, "Select the disposable Installation's loopback API");
  assert.ok(apiUrl.protocol === "https:" || apiUrl.protocol === "http:");
  const scheme = apiUrl.protocol === "https:" ? "https" : "http";
  const origin = `${scheme}://${loopback}${apiUrl.port ? ":" + Number(apiUrl.port) : ""}`;
  assert.equal(apiUrl.origin, origin);
  const serviceKey = await protectedText(input.serviceKeyFile, "template resource service key");
  const api = async (method, path, body, allowMissing = false) => {
    const destination = new URL(origin);
    destination.pathname = path;
    assert.ok(destination.pathname.startsWith("/namespaces/"));
    const response = await fetch(destination, {
      method,
      headers: {
        "x-api-key": serviceKey,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    if (allowMissing && response.status === 404) {
      return undefined;
    }
    // Do not put credential source bodies or server diagnostics into failure output.
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`);
    return response.status === 204 ? undefined : (await response.json()).data;
  };
  const base = `/namespaces/${input.namespaceId}`;
  const namespace = await api("GET", base);
  assert.equal(namespace.status, "ready");
  // Compute passes the mapped Kubernetes Namespace name to the OpenShell Drivers.
  const workspace = openShellWorkspaceName({ ...namespace, name: input.gatewayNamespace });
  const gateway = new GrpcOpenShellGatewayClient(input.gatewayClient);
  context.after(() => gateway.close());
  const signal = () => AbortSignal.timeout(30_000);
  const wait = async (label, observe) => {
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      const result = await observe();
      if (result) {
        return result;
      }
      await delay(1000);
    }
    throw new Error(`Timed out: ${label}`);
  };
  const source = await api("GET", `${base}/credential-sources/${input.modelSourceId}`);
  assert.equal(source.state, "ready", "Select a ready model Credential Source");
  const role = await api("POST", `${base}/iam/roles`, {
    name: `Template resource Source ${randomUUID()}`,
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  });
  let agent;
  let binding;
  context.after(async () => {
    // Only the Agent, Role and grant belong to this run. Keep the prepared Source.
    if (agent) {
      await api("DELETE", `${base}/agents/${agent.id}`, undefined, true);
      await wait("Agent deletion", async () => {
        const remaining = await api("GET", `${base}/agents`);
        return !remaining.some((entry) => entry.id === agent.id);
      });
    }
    if (binding) {
      const remaining = await api("GET", `${base}/iam/access-bindings`);
      if (remaining.some((entry) => entry.id === binding.id)) {
        await api("DELETE", `${base}/iam/access-bindings/${binding.id}`);
      }
    }
    await api("DELETE", `${base}/iam/roles/${role.id}`, undefined, true);
  });
  agent = await api("POST", `${base}/agents`, {
    name: `template-resources-${randomUUID()}`,
    configurationId: input.configurationId,
    executionMode: "dedicated",
    harnessAuth: { method: "credential_source", sourceId: source.id },
    credentialSources: [{ sourceId: source.id }],
  });
  await api("POST", `${base}/agents/${agent.id}/runtime-credentials`, {});
  binding = await api("POST", `${base}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: agent.servicePrincipalId,
    roleId: role.id,
    resourceKind: "credential_source",
    resourceId: source.id,
  });
  const revision = await api("POST", `${base}/agents/${agent.id}/deploy`);
  await wait("revision activation", async () => {
    const status = await api("GET", `${base}/agents/${agent.id}/deployments/${revision.id}`);
    assert.ok(!["failed", "cancelled"].includes(status.status), `Deployment ${status.status}`);
    return status.status === "succeeded";
  });
  const turn = async () => {
    const pods = await fixture.resources("pods", input.gatewayNamespace);
    const pod = pods.find(
      (entry) =>
        !entry.metadata.deletionTimestamp &&
        entry.metadata.labels?.["openclaw.dev/agent"] === agent.id &&
        entry.metadata.labels?.["openclaw.dev/revision"] === revision.id &&
        entry.metadata.labels?.["openclaw.dev/workload-role"] === "gateway",
    );
    assert.ok(pod, "The active revision must have a Gateway Pod");
    // Wait for the authenticated transport before submitting the single model turn.
    await wait("Codex Harness WebSocket readiness", async () => {
      try {
        await fixture.kubectl(
          "exec",
          pod.metadata.name,
          "--namespace",
          input.gatewayNamespace,
          "--",
          "node",
          "-e",
          `
            const WebSocket = require("ws");
            const socket = new WebSocket(process.env.APP_SERVER_URL, {
              headers: { authorization: "Bearer " + process.env.APP_SERVER_TOKEN },
              handshakeTimeout: 5000,
            });
            socket.on("open", () => process.exit(0));
            socket.on("error", () => process.exit(1));
            socket.on("close", () => process.exit(1));
          `,
        );
        return true;
      } catch {
        return undefined;
      }
    });
    const nonce = `resources-${randomUUID()}`;
    const result = await fixture.requestCodexTurnFromGatewayPod({
      namespace: input.gatewayNamespace,
      gatewayPod: pod.metadata.name,
      providerModel: input.model,
      prompt: `Reply with exactly ${nonce}.`,
    });
    assert.ok(result.assistant.includes(nonce), "The real model turn must return its nonce");
  };
  return { fixture, gateway, workspace, signal, agent, revision, turn };
}

// ExecSandbox returns only an exit status, so each cgroup check has its own.
const cgroupProofFailures = {
  11: "The Sandbox must see only its own cgroup: /proc/self/cgroup is not 0::/ (cgroup v2, private namespace)",
  12: "The Harness must read its CPU limit from /sys/fs/cgroup/cpu.max",
  13: "The Harness must read its memory limit from /sys/fs/cgroup/memory.max",
  14: "The cgroup grant must be read-only",
  15: "The Sandbox /sys/fs/cgroup mount must be a cgroup2 filesystem rooted at / in /proc/self/mountinfo",
  16: "The Sandbox /sys/fs/cgroup mount must be scoped to the workload's own cgroup (current PID missing from /sys/fs/cgroup/cgroup.procs)",
  17: "The Sandbox /sys/fs/cgroup mount must not expose unrelated host or sibling cgroup subdirectories",
};

// The kubelet writes cpu.max as quota and period in microseconds (using the node's
// configured cpuCFSQuotaPeriod, default 100 ms) and memory.max in bytes.
function cgroupLimits(limits) {
  const cpu = /^(?:([0-9]+)|([0-9]+)m)$/.exec(limits?.cpu ?? "");
  const memory = /^([0-9]+)(Ki|Mi|Gi)?$/.exec(limits?.memory ?? "");
  assert.ok(
    cpu && memory,
    "Give the CPU limit in cores or millicores and the memory limit in bytes, Ki, Mi or Gi",
  );
  const millicores = cpu[1] === undefined ? Number(cpu[2]) : Number(cpu[1]) * 1000;
  const shift = { Ki: 10n, Mi: 20n, Gi: 30n }[memory[2]] ?? 0n;
  return {
    cpuMillicores: String(millicores),
    memoryMax: String(BigInt(memory[1]) << shift),
  };
}

export async function verifyOpenShellTemplateResources(context, inputFile, workspaceMode) {
  const input = JSON.parse(await readFile(inputFile, "utf8"));
  assert.equal(input.disposable, true, "Resource proof requires a disposable installation");
  assert.equal(input.existingCluster, undefined);
  assert.ok(["operator", "managed"].includes(workspaceMode));
  assert.ok(input.expectedResources, "Supply independently expected Agent container resources");
  if (workspaceMode === "operator") {
    assert.ok(input.expectedMounts?.length, "Select the approved operator mounts");
    for (const mount of input.expectedMounts) {
      assert.ok(mount.mountPath?.startsWith("/sandbox/"));
      assert.ok(mount.subPath, "Select the approved PVC subpath, not just its mount path");
    }
  }

  const { kubeconfigPath, kubernetesContext, harnessNamespace } = input;
  assert.ok(
    kubeconfigPath && kubernetesContext,
    "Select this installation's kubeconfig and context",
  );
  assert.match(harnessNamespace, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
  const { fixture, gateway, workspace, signal, agent, revision, turn } = await prepareInstallation(
    context,
    input,
    { kubeconfigPath, kubernetesContext },
  );
  const pods = await fixture.resources("pods", harnessNamespace);
  const candidates = pods.filter(
    (entry) =>
      !entry.metadata.deletionTimestamp &&
      entry.metadata.labels?.["openclaw.dev/agent"] === agent.id &&
      entry.spec.containers.some((container) => container.name === "agent"),
  );
  assert.equal(candidates.length, 1, "OpenShell must create one real Agent Pod");
  const [pod] = candidates;
  const owner = pod.metadata.ownerReferences?.find(
    (ref) => ref.controller && ref.kind === "Sandbox",
  );
  assert.ok(owner?.uid);
  const { metadata } = JSON.parse(
    await fixture.kubectl(
      "get",
      "sandboxes.agents.x-k8s.io",
      owner.name,
      "--namespace",
      harnessNamespace,
      "-o",
      "json",
    ),
  );
  assert.equal(metadata.uid, owner.uid);
  const name = metadata.annotations?.["openshell.ai/sandbox-name"];
  assert.ok(name);
  const current = await gateway.getSandbox({ workspace, name }, signal());
  assert.ok(current?.id);
  assert.equal(current.id, pod.metadata.annotations?.["openshell.ai/sandbox-id"]);
  assert.equal(current.annotations["openclaw.dev/revision-id"], revision.id);
  assert.ok(current.spec.template.resources, "OpenShell must retain template sizing");
  const container = pod.spec.containers.find((entry) => entry.name === "agent");
  assert.deepEqual(container.resources, input.expectedResources);
  assert.equal(container.resources.requests["ephemeral-storage"], "256Mi");
  assert.equal(container.resources.limits["ephemeral-storage"], "1Gi");
  if (workspaceMode === "managed") {
    assert.equal(current.spec.template.driver_config, undefined);
    // A negative control distinguishes disabled caller config from merely omitting
    // it in a permissive installation. Cleanup removes an unexpectedly accepted probe.
    const probeName = `rp-${randomUUID().slice(0, 12)}`;
    const probeId = randomUUID();
    try {
      await assert.rejects(
        gateway.createSandbox(
          {
            name: probeName,
            workspace,
            requestId: randomUUID(),
            labels: {},
            annotations: { "openclaw.dev/probe-id": probeId },
            serviceExposures: [],
            spec: {
              command: ["/bin/true"],
              policy: current.spec.policy,
              template: {
                image: current.spec.template.image,
                driver_config: {
                  fields: {
                    kubernetes: {
                      structValue: {
                        fields: { pod: { structValue: { fields: {} } } },
                      },
                    },
                  },
                },
              },
            },
          },
          signal(),
        ),
        (error) => error.requestDiagnostic?.validationCategory === "CALLER_DRIVER_CONFIG_DISABLED",
      );
    } finally {
      const probe = await gateway.getSandbox({ workspace, name: probeName }, signal());
      if (probe) {
        assert.equal(probe.annotations["openclaw.dev/probe-id"], probeId);
        await gateway.deleteSandbox({ workspace, name: probeName }, signal());
      }
    }
  } else {
    assert.ok(current.spec.template.driver_config);
    for (const expected of input.expectedMounts) {
      assert.ok(
        container.volumeMounts.some((mount) =>
          Object.entries(expected).every(([key, value]) => mount[key] === value),
        ),
        "Operator mount must survive resource serialization",
      );
    }
  }
  const nonce = randomUUID();
  const workspacePath = current.spec.environment.OPENCLAW_WORKSPACE_DIR;
  assert.ok(workspacePath?.startsWith("/sandbox/"));
  assert.equal(
    await gateway.execSandbox(
      {
        workspace,
        sandbox: current.name,
        command: [
          "/bin/sh",
          "-ec",
          'printf %s "$2" > "$1"; test "$(cat "$1")" = "$2"; rm "$1"',
          "resources-proof",
          `${workspacePath}/resources-${nonce}`,
          nonce,
        ],
        stdin: "",
        timeoutSeconds: 25,
      },
      signal(),
    ),
    0,
    "The deployed Harness must retain workspace access",
  );
  // Runtimes size thread pools and heaps from these files. Read them as the Harness does,
  // under the Sandbox's Landlock policy, and compare them with the Pod's own limits.
  const filesystem = current.spec.policy?.filesystem;
  assert.ok(
    filesystem?.read_only?.includes("/sys/fs/cgroup"),
    "Omit policy.filesystem so the Sandbox uses the default filesystem policy",
  );
  const { cpuMillicores, memoryMax } = cgroupLimits(container.resources.limits);
  const cgroupProof = await gateway.execSandbox(
    {
      workspace,
      sandbox: current.name,
      command: [
        "/bin/sh",
        "-c",
        `[ "$(cat /proc/self/cgroup)" = "0::/" ] || exit 11
         mount_ok=0
         while read -r _ _ _ root mp _ rest; do
           [ "$root" = "/" ] && [ "$mp" = "/sys/fs/cgroup" ] || continue
           case " $rest " in *" - cgroup2 "*) mount_ok=1 ;; esac
         done < /proc/self/mountinfo
         [ "$mount_ok" = 1 ] || exit 15
         grep -qx "$$" /sys/fs/cgroup/cgroup.procs || exit 16
         for d in /sys/fs/cgroup/*/ /sys/fs/cgroup/.[!.]*/ /sys/fs/cgroup/..?*/; do
           [ -d "$d" ] && exit 17
         done
         read -r cpu_quota cpu_period < /sys/fs/cgroup/cpu.max || exit 12
         case "$cpu_quota:$cpu_period" in ''|*[!0-9:]*) exit 12 ;; esac
         [ -n "$cpu_quota" ] && [ -n "$cpu_period" ] && [ "$cpu_quota" -gt 0 ] && [ "$cpu_period" -gt 0 ] || exit 12
         [ $((cpu_quota * 1000)) -eq $(($1 * cpu_period)) ] || exit 12
         [ "$(cat /sys/fs/cgroup/memory.max)" = "$2" ] || exit 13
         if true 2>/dev/null >/sys/fs/cgroup/cgroup.procs; then exit 14; fi`,
        "cgroup-proof",
        cpuMillicores,
        memoryMax,
      ],
      stdin: "",
      timeoutSeconds: 25,
    },
    signal(),
  );
  assert.equal(cgroupProof, 0, cgroupProofFailures[cgroupProof] ?? `exit ${cgroupProof}`);
  await turn();
  return {
    workspaceMode,
    agentId: agent.id,
    revisionId: revision.id,
    podUid: pod.metadata.uid,
    resources: container.resources,
  };
}
