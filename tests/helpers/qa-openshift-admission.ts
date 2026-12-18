import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { V1Pod } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { deployQaAgentAndWait } from "./qa-agent-deployment.ts";
import { createQaAgent } from "./qa-installation.mjs";
import { protectedText } from "./qa-secrets.ts";
import { waitFor } from "./qa-wait.ts";

const run = promisify(execFile);

export async function verifyQaOpenShiftAdmission(preset: string): Promise<void> {
  const {
    OCC_TEST_QA_OPENSHIFT_ORIGIN: origin,
    OCC_TEST_QA_OPENSHIFT_INSTALLATION: installationId,
    OCC_TEST_QA_OPENSHIFT_NAMESPACE: controlNamespace,
    OCC_TEST_QA_OPENSHIFT_SERVICE_KEY_FILE: keyFile,
    OCC_TEST_KUBERNETES_KUBECONFIG: kubeconfig,
    OCC_TEST_KUBERNETES_CONTEXT: context,
  } = process.env;
  const url = origin ? URL.parse(origin) : null;
  assert.ok(
    url?.protocol === "https:" &&
      url.origin === origin &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
    "Use the verified HTTPS origin of the disposable Installation",
  );
  assert.ok(kubeconfig && context && controlNamespace && installationId);
  const key = await protectedText(keyFile, "disposable Installation service key", {
    exactMode: 0o600,
  });
  const kubectl = async (...args: string[]) =>
    (
      await run("kubectl", ["--kubeconfig", kubeconfig, "--context", context, ...args], {
        timeout: 210_000,
      })
    ).stdout;
  const api = async (
    method: string,
    path: string,
    body?: object,
    options?: { onMeta?: (meta: unknown) => void },
  ) => {
    const response = await fetch(url.origin + path, {
      method,
      headers: {
        "x-api-key": key,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined))?.error;
      const code =
        typeof failure?.code === "string" && /^[A-Z0-9_]+$/.test(failure.code)
          ? ` (${failure.code})`
          : "";
      // Agent creation posts resource references, not the credential value itself.
      const detail =
        response.status === 400 &&
        /\/namespaces\/[^/]+\/agents$/u.test(path) &&
        typeof failure?.message === "string"
          ? `: ${failure.message}`
          : "";
      assert.fail(`${method} ${path} returned ${response.status}${code}${detail}`);
    }
    if (response.status === 204) {
      return undefined;
    }
    const payload = await response.json().catch(() => assert.fail(`Invalid JSON from ${path}`));
    options?.onMeta?.(payload.meta ?? {});
    return payload.data;
  };
  assert.equal((await api("GET", "/installation")).id, installationId);
  const listPods = async (namespace: string, selector: string) =>
    (
      JSON.parse(await kubectl("-n", namespace, "get", "pods", "-l", selector, "-o", "json")) as {
        items: V1Pod[];
      }
    ).items;
  function assertScc(pod: V1Pod) {
    assert.equal(pod.metadata?.annotations?.["openshift.io/scc"], "restricted-v2");
    const { spec } = pod;
    assert.ok(spec);
    const uid = spec.securityContext?.runAsUser ?? spec.containers[0]?.securityContext?.runAsUser;
    assert.ok(
      typeof uid === "number" && uid > 0 && uid !== 1000,
      "expected the namespace-assigned UID",
    );
    for (const container of [...(spec.initContainers ?? []), ...spec.containers]) {
      assert.equal(container.securityContext?.runAsUser ?? uid, uid);
    }
    assert.ok(spec.securityContext?.fsGroup, "restricted-v2 did not assign filesystem group");
    return uid;
  }
  for (const component of ["initialization", "api", "worker"]) {
    const pods = await listPods(
      controlNamespace,
      `app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/component=${component}`,
    );
    assert.equal(pods.length, 1, `expected one qualification ${component} Pod`);
    assertScc(pods[0]!);
    if (component === "initialization") {
      assert.equal(pods[0]?.status?.phase, "Succeeded");
    } else {
      assert.ok(
        pods[0]?.status?.conditions?.some(
          ({ type, status }) => type === "Ready" && status === "True",
        ),
      );
    }
  }
  const namespaceName = process.env.OCC_TEST_QA_OPENSHIFT_TENANT ?? "default";
  const namespace = (await api("GET", "/namespaces")).find(
    (item: { name: string }) => item.name === namespaceName,
  );
  assert.equal(
    namespace?.status,
    "ready",
    "apply ordinary tenant RoleBindings before qualification",
  );
  const physical = JSON.parse(
    await kubectl(
      "get",
      "namespaces",
      "-l",
      `openclaw.dev/namespace=${namespace.id}`,
      "-o",
      "json",
    ),
  ).items;
  assert.equal(physical.length, 1, "expected one tenant namespace for the selected Installation");
  const tenant: string = physical[0].metadata.name;
  const plugin = preset === "Codex" ? "codex-plugin" : "occ-plugin";
  const agents: { id: string }[] = [];
  // Reuse preset rendering, credential staging, and the supported deploy API used in the regular QA matrix.
  const fixture = {
    api,
    agents,
    namespace,
    installation: { id: installationId },
    configuration: { drivers: { plugin: [{ id: plugin }] } },
    presets: await api("GET", `/namespaces/${namespace.id}/presets`),
    useNativeRelay: true,
    suffix: randomUUID().slice(0, 8),
    record: async () => {},
    deployAndWait: (agent: Parameters<typeof deployQaAgentAndWait>[1]) =>
      deployQaAgentAndWait(fixture, agent),
  };
  try {
    const agent = await createQaAgent(fixture, preset, undefined, "-scc", { apiKeyAuth: true });
    const selector = `openclaw.dev/agent=${agent.id}`;
    const roles = preset === "Codex" ? ["gateway", "agent"] : ["gateway"];
    async function readyPod(role: string, predecessor?: string) {
      return waitFor(
        `${role} Pod under restricted-v2`,
        async () => {
          const pods = await listPods(tenant, `${selector},openclaw.dev/workload-role=${role}`);
          const ready = pods.find(
            (pod) =>
              pod.metadata?.uid !== predecessor &&
              !pod.metadata?.deletionTimestamp &&
              pod.status?.conditions?.some(
                ({ type, status }) => type === "Ready" && status === "True",
              ),
          );
          if (ready) {
            assertScc(ready);
          }
          return ready;
        },
        600_000,
      );
    }
    async function execPod(pod: V1Pod, ...args: string[]) {
      return kubectl("-n", tenant, "exec", pod.metadata!.name!, "--", ...args);
    }
    const before = await Promise.all(roles.map((role) => readyPod(role)));
    const podIdentities = before.map(assertScc);
    const deployments = (
      JSON.parse(
        await kubectl("-n", tenant, "get", "deployments", "-l", selector, "-o", "json"),
      ) as { items: { spec: { template: V1Pod } }[] }
    ).items;
    assert.equal(deployments.length, roles.length);
    for (const {
      spec: { template },
    } of deployments) {
      assert.ok(template.spec);
      const securityContexts = [
        template.spec.securityContext,
        ...[...(template.spec.initContainers ?? []), ...template.spec.containers].map(
          (container) => container.securityContext,
        ),
      ];
      for (const security of securityContexts) {
        for (const field of [
          "runAsUser",
          "runAsGroup",
          "fsGroup",
          "seLinuxOptions",
          "supplementalGroups",
        ]) {
          assert.ok(
            !security || !Object.hasOwn(security, field),
            `Deployment must not pin ${field}`,
          );
        }
      }
    }
    const session = `agent:main:scc-${randomUUID()}`;
    const nonce = randomUUID();
    async function turn(gateway: V1Pod, prompt: string) {
      const port = gateway.spec?.containers
        .find(({ name }) => name === "gateway")
        ?.ports?.find(({ name }) => name === "http")?.containerPort;
      assert.ok(port, "expected a Gateway HTTP port");
      // Use the staged password inside the Pod. Only a pass/fail result leaves the process.
      await execPod(
        gateway,
        "node",
        "-e",
        `
        const [port, session, prompt, nonce] = process.argv.slice(1);
        fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + process.env.OPENCLAW_GATEWAY_PASSWORD,
            'content-type': 'application/json',
            'x-openclaw-session-key': session,
          },
          body: JSON.stringify({ model: 'openclaw/default', messages: [{ role: 'user', content: prompt }] }),
          signal: AbortSignal.timeout(180_000)
        }).then(async response => {
          const completion = await response.json().catch(() => null);
          if (!response.ok || !completion?.choices?.[0]?.message?.content?.includes(nonce)) {
            console.error('Gateway chat HTTP ' + response.status + ': expected test code not returned');
            process.exitCode = 1;
          }
        }).catch(() => {
          console.error('Gateway chat request did not complete');
          process.exitCode = 1;
        });`,
        String(port),
        session,
        prompt,
        nonce,
      );
    }
    const workspaceOwner = before.at(-1)!;
    const marker = `.scc-${randomUUID()}`;
    await execPod(
      workspaceOwner,
      "node",
      "-e",
      `
      const fs = require('node:fs');
      const workspace = process.env.OPENCLAW_WORKSPACE_DIR || '/home/node/.openclaw/workspace';
      const stat = fs.statSync(workspace);
      if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) process.exit(1);
      fs.writeFileSync(workspace + '/' + process.argv[1], 'retained', { mode: 0o600, flag: 'wx' });`,
      marker,
    );
    await turn(
      before[0]!,
      `Remember this test code for my next message. Reply only with ${nonce}.`,
    );
    for (const pod of before) {
      await kubectl("-n", tenant, "delete", "pod", pod.metadata!.name!, "--wait=false");
    }
    const after = await Promise.all(
      roles.map((role, index) => readyPod(role, before[index]?.metadata?.uid)),
    );
    assert.deepEqual(
      after.map(assertScc),
      podIdentities,
      "replacement must use the same private state owner",
    );
    await execPod(
      after.at(-1)!,
      "node",
      "-e",
      `
      const fs = require('node:fs');
      const workspace = process.env.OPENCLAW_WORKSPACE_DIR || '/home/node/.openclaw/workspace';
      const marker = workspace + '/' + process.argv[1];
      const directory = fs.statSync(workspace);
      const file = fs.statSync(marker);
      if (directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700 ||
          file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600 ||
          fs.readFileSync(marker, 'utf8') !== 'retained') process.exit(1);`,
      marker,
    );
    // The replacement must recover the code from the existing session, not from this prompt.
    await turn(after[0]!, "Reply only with the test code I gave you in my previous message.");
  } finally {
    // Stop only Agents returned by this run; the operator owns disposal of the qualification Installation.
    for (const agent of agents) {
      const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
      await api("POST", path + "/stop");
      await waitFor(
        "Agent stop",
        async () => {
          const current = await api("GET", path);
          return (
            current.desiredRuntimeState === "stopped" &&
            !current.activeRevisionId &&
            (await listPods(tenant, `openclaw.dev/agent=${agent.id}`)).length === 0
          );
        },
        180_000,
      );
    }
  }
}
