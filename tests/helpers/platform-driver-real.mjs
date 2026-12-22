import { boundedTeardown } from "./bounded-teardown.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createKubernetesClient,
  explicitK3dSelection,
  validateExplicitK3dLoopbackContext,
  kubernetesHash,
} from "./kubernetes-real.ts";
import { createPluginDriverRealFixture } from "./plugin-driver-real.ts";
import {
  platformExtensions,
  verifyFailedExtension,
  verifyGatewayTransfer,
} from "./platform-gateway-extension.mjs";

async function until(name, check, seconds = 180) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await check();
    if (value) {
      return value;
    }
    await delay(1000);
  }
  assert.fail("Timed out waiting for " + name);
}

export async function verifyPlatformDriver(testContext, deployPlatformOpenShell) {
  const { context: t } = boundedTeardown(testContext, { label: "Platform Gateway teardown" });
  const selection = explicitK3dSelection();
  await validateExplicitK3dLoopbackContext(selection);
  const { kubectl: k, applyManifest: apply } = createKubernetesClient({ selection });
  const applyManifest = (obj) => apply(JSON.stringify(obj));
  const dir = await mkdtemp(join(tmpdir(), "platform-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ns = "platform-" + randomUUID().slice(0, 8);
  const image = process.env.OCC_TEST_KUBERNETES_AGENT_IMAGE;
  await k("create", "namespace", ns);
  t.after(async () => {
    await k("delete", "clusterrolebinding", ns, "--ignore-not-found");
    await k("delete", "clusterrole", ns, "--ignore-not-found");
    await k("delete", "namespace", ns, "--ignore-not-found");
  });
  // Only the broker receives TokenReview. The Agent gets no Kubernetes API grant.
  await k(
    "create",
    "clusterrole",
    ns,
    "--verb=create",
    "--resource=tokenreviews.authentication.k8s.io",
  );
  await k(
    "create",
    "clusterrolebinding",
    ns,
    "--clusterrole=" + ns,
    "--serviceaccount=" + ns + ":default",
  );
  const source = (name) =>
    readFile(new URL("../fixtures/platform/" + name + ".mjs", import.meta.url), "utf8");
  const brokerSource = await source("broker");
  await applyManifest({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { namespace: ns, name: "broker" },
    spec: {
      terminationGracePeriodSeconds: 1,
      containers: [
        {
          name: "broker",
          image,
          command: ["node", "--input-type=module", "-e", brokerSource],
          readinessProbe: { tcpSocket: { port: 8443 }, periodSeconds: 1 },
        },
      ],
    },
  });
  await k("wait", "-n", ns, "pod/broker", "--for=condition=Ready", "--timeout=90s");
  const broker = (...args) => k("exec", "-n", ns, "broker", "--", ...args);
  const ip = (await k("get", "pod", "broker", "-n", ns, "-o", "jsonpath={.status.podIP}")).trim();
  const status = async () => JSON.parse(await broker("curl", "-fsS", "http://127.0.0.1:9080/"));
  const destinations = [{ destination: { kind: "ip", address: ip }, ports: [8443, 8080] }];
  const mount = (name, mountPath, readOnly = true) => ({ name, mountPath, readOnly });
  const config = { name: "config", configMap: { name: "platform-test" } };
  const shared = { name: "shared", emptyDir: { medium: "Memory", sizeLimit: "4Mi" } };
  const probe = (script, failureThreshold) => ({
    exec: { command: ["/bin/sh", "-c", script] },
    periodSeconds: 1,
    failureThreshold,
  });
  const credentials = {
    version: 1,
    destinations: [...destinations, ...destinations],
    volumes: [
      config,
      shared,
      {
        name: "identity",
        projected: {
          sources: [
            {
              serviceAccountToken: {
                audience: "test-platform-broker",
                expirationSeconds: 600,
                path: "token",
              },
            },
          ],
        },
      },
    ],
    initContainers: [
      {
        name: "initialize",
        image,
        command: ["sh", "-c", "touch /run/tickets/initialized"],
        volumeMounts: [mount("shared", "/run/tickets", false)],
      },
    ],
    sidecars: [
      {
        name: "renew",
        image,
        command: ["node", "/run/config/renew.mjs"],
        env: [{ name: "BROKER_IP", value: ip }],
        volumeMounts: [
          mount("identity", "/run/identity"),
          mount("config", "/run/config"),
          mount("shared", "/run/tickets", false),
        ],
        startupProbe: probe(
          "test -e /run/tickets/initialized && test -s /run/tickets/credential",
          180,
        ),
        readinessProbe: probe("test -s /run/tickets/credential", 1),
        // Bound a liveness restart independently of the Gateway's graceful drain.
        livenessProbe: {
          ...probe("test ! -e /run/tickets/stall", 3),
          terminationGracePeriodSeconds: 5,
        },
      },
    ],
    gateway: {
      env: [{ name: "SERVICE_FILE", value: "/run/tickets/credential" }],
      volumeMounts: [mount("shared", "/run/tickets")],
    },
  };
  const extensions = await platformExtensions();
  const data = {
    version: 1,
    volumes: [config],
    gateway: { volumeMounts: [mount("config", "/etc/test-data")], extensions: [extensions.hook] },
  };
  const ids = ["test-credentials", "data", "observer", "example-transfer"];
  const observer = {
    name: "observe",
    image,
    command: ["node", "-e", 'process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},60000)'],
  };
  const cleanupTarget = {
    version: 1,
    destinations,
    volumes: [{ name: "settings", configMap: { name: "platform-cleanup" } }],
    sidecars: [{ ...observer, volumeMounts: [mount("settings", "/etc/reports")] }],
  };
  const manifests = {
    "test-credentials": credentials,
    data,
    observer: { version: 1, sidecars: [observer], gateway: { extensions: [extensions.publisher] } },
    "failed-extension": { version: 1, gateway: { extensions: [extensions.failing] } },
    "example-transfer": extensions.manifest,
    lifecycle: cleanupTarget,
    blocked: {
      ...cleanupTarget,
      sidecars: [{ ...cleanupTarget.sidecars[0], startupProbe: probe("exit 1", 120) }],
    },
    "conflicting-env": { version: 1, gateway: { env: [{ name: "LOG_FORMAT", value: "debug" }] } },
    "conflicting-mount": {
      ...data,
      gateway: { volumeMounts: [mount("config", "/run/workspace-setup/child")] },
    },
    forbidden: { ...data, destinations: [{ ...destinations[0], ports: [8081] }] },
    dns: {
      ...data,
      destinations: [
        { destination: { kind: "dns", name: "example.test", match: "exact" }, ports: [443] },
      ],
    },
  };
  const registrations = [];
  for (const [id, m] of Object.entries(manifests)) {
    const manifestPath = join(dir, id + ".yaml");
    await writeFile(manifestPath, typeof m === "string" ? m : JSON.stringify(m), { mode: 0o600 });
    registrations.push({ id, manifestPath });
  }
  const platform = {
    registrations,
    ids,
    policy: {
      images: [image],
      configMaps: ["platform-test", "platform-cleanup"],
      // Even allowlisted names require enforcement that native NetworkPolicy lacks.
      destinations: [...destinations, ...manifests.dns.destinations],
      apiServerAudiences: ["https://kubernetes.default.svc.cluster.local", "k3s"],
      tokenAudiences: ["test-platform-broker"],
    },
  };
  let tenant;
  let agent;
  const prepare = async (namespace, owner) => {
    tenant = namespace;
    agent = owner;
    await applyManifest({
      apiVersion: "v1",
      kind: "ConfigMap",
      immutable: true,
      metadata: { name: "platform-test", namespace: tenant },
      data: {
        ca: await broker("cat", "/tmp/broker/ca"),
        "renew.mjs": await source("renew"),
        marker: "approved",
      },
    });
  };
  const setMode = (mode, a = agent) =>
    broker(
      "node",
      "-e",
      "const fs=require('fs');fs.writeFileSync('/tmp/broker/next',process.argv[1],{mode:0o600});fs.renameSync('/tmp/broker/next','/tmp/broker/settings')",
      JSON.stringify({
        mode,
        agent: a.id,
        username: "system:serviceaccount:" + tenant + ":gateway-" + kubernetesHash(a.id),
      }),
    );
  const shell = (pod, container, command) =>
    k(
      "exec",
      "-n",
      pod.metadata.namespace,
      pod.metadata.name,
      "-c",
      container,
      "--",
      "sh",
      "-ec",
      command,
    );
  const consume = `node -e 'fetch("http://${ip}:8080/",{headers:{Authorization:"Bearer "+require("fs").readFileSync(process.env.SERVICE_FILE,"utf8")}}).then(r=>r.text()).then(console.log)'`;
  const verifyGateway = async (pod, harness, revision, pool) => {
    assert.equal(pod.spec.serviceAccountName, "gateway-" + kubernetesHash(agent.id));
    assert.equal(pod.spec.automountServiceAccountToken, false);
    const companions = pod.spec.initContainers.filter((c) => c.restartPolicy === "Always");
    assert.equal(companions.length, 2);
    assert.ok(companions[0].startupProbe);
    assert.equal(companions[1].startupProbe, undefined);
    assert.equal(
      pod.spec.volumes.filter((v) =>
        v.projected?.sources?.some(
          (s) => s.serviceAccountToken?.audience === "test-platform-broker",
        ),
      ).length,
      1,
    );
    await shell(
      pod,
      companions[1].name,
      "test ! -e /run/identity/token && test ! -e /run/tickets/credential",
    );
    await shell(
      pod,
      "gateway",
      'test ! -e /run/identity/token && test -s "$SERVICE_FILE" && ! touch /run/tickets/write && test -s /etc/test-data/marker',
    );
    const receipt = (await shell(pod, "gateway", consume)).trim();
    const last = (await status()).last;
    assert.deepEqual(last, { agent: agent.id, uid: pod.metadata.uid, receipt });
    assert.ok(!harness.spec.volumes.some((v) => v.name.startsWith("platform-")));
    assert.ok(!(harness.spec.initContainers ?? []).some((c) => c.name.startsWith("platform-")));
    assert.ok(!harness.spec.containers.some((c) => c.env?.some((e) => e.name === "SERVICE_FILE")));
    await shell(
      harness,
      "agent",
      "test ! -e /run/identity/token && test ! -e /run/tickets/credential && test ! -e /etc/test-data/marker",
    );
    await shell(harness, "agent", "test ! -e /runtime-state/extensions/sample-file/index.mjs");
    t.diagnostic("Gateway verified broker receipt. The Harness had no Platform mounts or code.");
    return verifyGatewayTransfer({
      t,
      k,
      until,
      pod,
      harness,
      revision,
      pool,
      expected: extensions.expected,
    });
  };
  if (deployPlatformOpenShell) {
    const topology = await deployPlatformOpenShell(t, {
      ...platform,
      prepare: async (namespace, owner) => {
        await prepare(namespace, owner);
        await setMode("allow");
      },
    });
    assert.equal(topology.revision.development, false);
    assert.deepEqual(topology.revision.platformDrivers, ids);
    const transfer = await verifyGateway(
      topology.gatewayPod,
      topology.harnessPod,
      topology.revision,
      topology.observerPool,
    );
    const detached = await transfer.retireDuringWrite(() =>
      topology.stopAndDetach(() =>
        verifyFailedExtension({
          t,
          k,
          until,
          request: topology.request,
          agentPath: topology.agentPath,
          gatewayNamespace: topology.gatewayPlacement,
          harnessNamespace: topology.harnessNamespace,
          restartWorker: async (timeout) => {
            await topology.pauseWorker();
            await topology.resumeWorker(timeout);
          },
        }),
      ),
    );
    await shell(detached.gateway, "gateway", "test ! -e /runtime-state/extensions");
    await transfer.verifySuccessor(detached.harness);
    t.diagnostic("Stop removed the extension. The detached revision kept the workspace file.");
    return;
  }
  const f = await createPluginDriverRealFixture(t, {
    scenario: "openclaw",
    pluginDriverId: "occ-plugin",
    platform,
  });
  await f.stopWorker();
  await f.restartWorker();
  const create = async (name, platformDrivers) => {
    const a = await f.createAgent({
      harnessId: "codex",
      executionMode: "dedicated",
      name,
      platformDrivers,
    });
    await f.bindOpenAIModelSecret(a.id);
    return a;
  };
  await prepare(f.tenantNamespace, await create("selected", ["observer"]));
  await applyManifest({
    apiVersion: "v1",
    kind: "ConfigMap",
    immutable: true,
    metadata: { name: "platform-cleanup", namespace: tenant },
    data: { marker: "operator-owned" },
  });
  const artifacts = async (id) =>
    (
      await f.kubectl(
        "get",
        "configmap,networkpolicy",
        "-n",
        tenant,
        "-l",
        "openclaw.dev/revision=" + id,
        "-o",
        "name",
      )
    )
      .trim()
      .split("\n")
      .filter((name) => name.includes("/platform-"))
      .sort();
  const audit = async (action, resourceId) =>
    (
      await f.pool.query(
        `SELECT actor_id,namespace_id,resource_kind,outcome,details FROM occ.audit_events
       WHERE action=$1 AND resource_id=$2 AND kind='mutation' AND outcome='success' ORDER BY occurred_at`,
        ["openclaw.agents." + action, resourceId],
      )
    ).rows;
  const expectAudit = async (action, resourceId, actor, expected) => {
    const rows = await until(action + " audit delivery", async () => {
      const matches = await audit(action, resourceId);
      return matches.length >= expected.length && matches;
    });
    assert.deepEqual(
      rows.map((r) => [
        r.actor_id,
        r.namespace_id,
        r.resource_kind,
        r.outcome,
        r.details?.platformDrivers,
      ]),
      expected.map((ids) => [
        actor,
        tenantId,
        action === "create" || action === "update" ? "agent" : "agent_revision",
        "success",
        ids,
      ]),
    );
    return rows;
  };
  const tenantId = f.namespaceId;
  const path = (a) => "/namespaces/" + f.namespaceId + "/agents/" + a.id;
  const api = async (method, url, body, expected = 200) => {
    const result = await f.request(method, url, body);
    assert.equal(result.status, expected, JSON.stringify(result.error));
    return result.data;
  };
  const select = (a, ids) => api("PATCH", path(a), { platformDrivers: ids });
  const pods = async (a, role = "gateway") =>
    JSON.parse(
      await k(
        "get",
        "pods",
        "-n",
        tenant,
        "-l",
        "openclaw.dev/agent=" + a.id + ",openclaw.dev/workload-role=" + role,
        "-o",
        "json",
      ),
    ).items;
  const exec = (pod, container, ...args) =>
    k("exec", "-n", tenant, pod.metadata.name, "-c", container, "--", ...args);
  for (const ids of [["data", "data"], ["absent"], [{ id: "data" }]]) {
    await api("PATCH", path(agent), { platformDrivers: ids }, 400);
  }
  assert.deepEqual((await f.getAgent(agent.id)).platformDrivers, ["observer"]);
  await expectAudit("create", agent.id, f.adminId, [["observer"]]);
  // The model binding changed independently. It must not claim a selection change.
  await expectAudit("update", agent.id, f.adminId, [undefined]);
  await select(agent, [...ids].reverse());
  await expectAudit("update", agent.id, f.adminId, [undefined, [...ids].reverse()]);
  await setMode("pause");
  const deployer = await createDeployer(f, agent, api);
  const deploying = f.deployAndWait(agent, deployer.request);
  const gated = await Promise.race([
    until("sidecar startup gate", async () => {
      const p = (await pods(agent))[0];
      return (
        p?.status.initContainerStatuses?.some(
          (c) =>
            c.name === p.spec.initContainers.find((i) => i.restartPolicy === "Always")?.name &&
            c.state.running &&
            !c.started,
        ) && p
      );
    }),
    deploying.then(() => assert.fail("Gateway started before issuance")),
  ]);
  assert.ok(!gated.status.containerStatuses?.find((c) => c.name === "gateway")?.state.running);
  await setMode("allow");
  const deployed = await deploying;
  const pod = (await pods(agent))[0];
  assert.deepEqual(deployed.revision.platformDrivers, ids);
  const [deploymentAudit] = await expectAudit(
    "deploy",
    deployed.revision.id,
    deployer.principalId,
    [ids],
  );
  assert.equal(deploymentAudit.details.iamEvidence.identityId, deployer.principalId);
  const owned = await artifacts(deployed.revision.id);
  assert.equal(owned.filter((n) => n.startsWith("configmap/")).length, 2);
  assert.equal(owned.filter((n) => n.startsWith("networkpolicy")).length, 1);
  const daemon = pod.spec.initContainers.find((c) => c.restartPolicy === "Always");
  const harness = (await pods(agent, "agent"))[0];
  const transfer = await verifyGateway(pod, harness, deployed.revision, f.pool);
  const verifyChat = async () => {
    // The reference extension sends only its synthetic file. A real Codex
    // turn must remain available, and the broker input stays with the Gateway.
    const nonce = "gateway-" + randomUUID();
    await f.normalGatewayTurn({
      agent,
      gatewayPassword: deployed.gatewayPassword,
      prompt: "Reply exactly " + nonce,
      expectedPatterns: [nonce],
    });
    const reply = (await shell(await running(), "gateway", consume)).trim();
    assert.equal(reply, (await status()).last.receipt);
  };
  const ready = (p) => p?.status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
  const running = async () => (await pods(agent))[0];
  const daemonState = (p) => p.status.initContainerStatuses.find((c) => c.name === daemon.name);
  const agentState = (p) => p.status.containerStatuses.find((c) => c.name === "gateway");
  const policy = async () =>
    JSON.parse(await k("get", "netpol", "-n", tenant, "-o", "json")).items.filter((p) =>
      p.metadata.name.startsWith("platform-"),
    );
  await verifyChat();
  await shell(pod, "gateway", 'grep -q "^test-issued-" "$SERVICE_FILE"');
  const [grant] = await policy();
  assert.equal(
    grant.spec.podSelector.matchLabels["openclaw.dev/network-profile"],
    "broad-egress-v1",
  );
  assert.equal(grant.spec.podSelector.matchLabels["openclaw.dev/agent"], agent.id);
  assert.equal(grant.spec.podSelector.matchLabels["openclaw.dev/workload-role"], "gateway");
  assert.deepEqual(
    grant.spec.egress[0].ports.map((p) => p.port),
    [8080, 8443],
  );
  assert.equal(grant.spec.egress.length, 1);
  assert.equal(grant.spec.podSelector.matchLabels["openclaw.dev/revision"], deployed.revision.id);

  // Keep the stale value inside the Gateway and submit it only to the protected
  // fixture. The service must reject it after expiry even as new values work.
  await shell(pod, "gateway", 'cp "$SERVICE_FILE" /tmp/expired');
  await setMode("pause");
  await until("readiness loss through expiry", async () => !ready(await running()));
  await shell(pod, "gateway", 'test ! -e "$SERVICE_FILE"');
  await shell(pod, "gateway", "SERVICE_FILE=/tmp/expired " + consume + "; rm /tmp/expired");
  assert.ok((await status()).expired > 0);
  await setMode("allow");
  await until("readiness recovery", async () => ready(await running()));
  const restartDaemon = async (before) => {
    const previous = daemonState(before);
    await shell(before, daemon.name, "touch /run/tickets/stall");
    // A restart count can advance before kubelet updates the Pod's Ready condition.
    // Require a fresh response after the new daemon starts, even if the old cache survives.
    let issued;
    await until("daemon-only restart and fresh issuance", async () => {
      const current = await running();
      assert.equal(current.metadata.uid, before.metadata.uid);
      assert.equal(agentState(current).containerID, agentState(before).containerID);
      const next = daemonState(current);
      if (
        !next.started ||
        !next.ready ||
        !next.state.running ||
        next.restartCount <= previous.restartCount ||
        next.containerID === previous.containerID
      ) {
        return false;
      }
      const observed = (await status()).issued;
      issued ??= observed;
      return observed > issued && ready(current);
    });
  };
  await restartDaemon(pod);
  const sibling = await create("sibling");
  await f.deployAndWait(sibling);
  const isolated = async (p, c) => {
    await shell(
      p,
      c,
      "test ! -e /run/identity/token && test ! -e /run/tickets/credential && test ! -e /etc/test-data/marker",
    );
    await shell(p, c, "test ! -e /runtime-state/extensions/sample-file/index.mjs");
    // A TCP connection to either live endpoint is a failure, even an HTTP 403.
    for (const port of [8443, 8080]) {
      await exec(
        p,
        c,
        "node",
        "-e",
        `const s=require("net").connect(${port},"${ip}",()=>process.exit(1)); s.setTimeout(1800,()=>process.exit(0));s.on("error",()=>process.exit(0));`,
      );
    }
  };
  await isolated(harness, "agent");
  await isolated((await pods(sibling))[0], "gateway");
  // The valid token for the first Pod must never authenticate as its sibling.
  await setMode("allow", sibling);
  await until(
    "identity denial",
    async () => (await status()).rejected > 0 && !ready(await running()),
  );
  await shell(pod, "gateway", 'test ! -e "$SERVICE_FILE"');
  await setMode("allow");
  await until("identity restored", async () => ready(await running()));
  for (const id of ["forbidden", "dns", "conflicting-env", "conflicting-mount"]) {
    await select(agent, [id]);
    const rejected = await f.request("POST", path(agent) + "/deploy", { development: true });
    assert.equal(rejected.status, 400, id);
    assert.equal((await f.getAgent(agent.id)).activeRevisionId, deployed.revision.id);
  }
  assert.equal((await running()).metadata.uid, pod.metadata.uid);
  await select(agent, ["data"]);
  await api("POST", path(agent) + "/deploy", {}, 409);
  await select(agent, []);
  // Retiring the source must block new deployments without interrupting
  // maintenance or recovery from the verified immutable revision copy.
  await k("delete", "configmap", "platform-test", "-n", tenant);
  await select(agent, ["data"]);
  await api("POST", path(agent) + "/deploy", { development: true }, 400);
  await select(agent, []);
  await until("kubelet token rotation", async () => (await status()).identities.length >= 2, 650);
  assert.equal((await running()).metadata.uid, pod.metadata.uid);
  assert.equal((await shell(pod, "gateway", consume)).trim(), (await status()).last.receipt);
  const logs = await k("logs", "-n", tenant, pod.metadata.name, "--all-containers=true");
  const stored = await f.pool.query("SELECT platform FROM occ.agent_revisions WHERE id=$1", [
    deployed.revision.id,
  ]);
  const privateOutput = logs + JSON.stringify([stored.rows, f.events]);
  assert.ok(!/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|test-issued-/.test(privateOutput));
  t.diagnostic("Verified rotation, denial, native probes and negative network controls.");

  await api("DELETE", path(sibling), undefined, 202);
  await until("sibling cleanup", async () => !(await pods(sibling)).length);
  let pendingId;
  const duringOutage = async () => {
    const started = performance.now();
    // Queue a detach while the deployer is still authorized. Revoke only
    // deploy before the Worker can stop the serving Gateway.
    const pending = await deployer.request("POST", path(agent) + "/deploy", { development: true });
    assert.equal(pending.status, 202, JSON.stringify(pending.error));
    pendingId = pending.data.id;
    await deployer.revokeDeploy();
    const refused = await deployer.request("POST", path(agent) + "/deploy", { development: true });
    assert.equal(refused.status, 403, JSON.stringify(refused.error));
    assert.equal((await deployer.request("GET", path(agent))).status, 200);
    await delay(160000);
    const healthy = await running();
    assert.ok(ready(healthy));
    assert.equal(healthy.metadata.uid, pod.metadata.uid);
    assert.equal(agentState(healthy).containerID, agentState(pod).containerID);
    await restartDaemon(healthy);
    await verifyChat();
    t.diagnostic(
      "Worker offline for " +
        Math.floor((performance.now() - started) / 1000) +
        " seconds. Same Pod served Codex after sidecar restart.",
    );
    await writeFile(registrations[0].manifestPath, JSON.stringify({ version: 1 }));
    // Reload the Worker with different source. Repair must keep the approved
    // module in the serving revision snapshot and its running service.
    await writeFile(
      registrations.find((r) => r.id === "example-transfer").manifestPath,
      extensions.manifest + "        // newer installation\n",
    );
  };
  const confirmServing = async (candidateId) => {
    await until(
      "pending replacement refused",
      async () => (await f.getDeploymentStatus(agent.id, candidateId)).status === "failed",
    );
    const refusal = await f.pool.query(
      "SELECT reason_code FROM occ.controller_work WHERE idempotency_key=$1",
      ["agent_revision:" + candidateId + ":reconcile"],
    );
    assert.ok(["ACTOR_REVOKED", "AUTHORIZATION_DENIED"].includes(refusal.rows[0].reason_code));
    // A Ready Pod alone cannot show that maintenance reauthorized resources
    // and repaired this version after the original deployer's grant changed.
    await until(
      "serving revision reconciled after refusal",
      async () =>
        (
          await f.pool.query(
            `SELECT 1 FROM occ.controller_work m JOIN occ.controller_work d ON d.idempotency_key=$2
        WHERE m.revision_id=$1 AND m.completed_at>d.completed_at AND m.state='succeeded'
        AND m.reason_code='REVISION_ALREADY_ACTIVE' AND m.idempotency_key LIKE 'agent_revision:%:maintenance:%'`,
            [deployed.revision.id, "agent_revision:" + candidateId + ":reconcile"],
          )
        ).rows.length,
    );
    assert.equal((await f.getAgent(agent.id)).activeRevisionId, deployed.revision.id);
    const current = await running();
    assert.equal(current.metadata.uid, pod.metadata.uid);
    assert.equal(agentState(current).containerID, agentState(pod).containerID);
    await verifyChat();
  };
  await verifyWithdrawal({
    create,
    f,
    api,
    path,
    select,
    pods,
    until,
    registrations,
    duringOutage,
    artifacts,
    expectAudit,
    failedExtension: (a) =>
      verifyFailedExtension({
        t,
        k,
        until,
        request: f.request,
        agentPath: path(a),
        gatewayNamespace: tenant,
        harnessNamespace: tenant,
        development: true,
        restartWorker: async (timeout) => {
          await f.stopWorker();
          await f.restartWorker(registrations, timeout);
        },
      }),
    afterRecovery: async () => {
      await confirmServing(pendingId);
      t.diagnostic(
        "Lost deploy permission denied new deployment and pending detach. Original Gateway reconciled and served Codex.",
      );
      // Account departure is independent of IAM grant removal. Disable the
      // human account with its restored grant while another deployment waits.
      await deployer.grantDeploy();
      await f.stopWorker();
      await select(agent, ["observer"]);
      const pending = await deployer.request("POST", path(agent) + "/deploy", {
        development: true,
      });
      assert.equal(pending.status, 202, JSON.stringify(pending.error));
      await deployer.disable();
      assert.equal(
        (await deployer.request("POST", path(agent) + "/deploy", { development: true })).status,
        401,
      );
      await f.restartWorker();
      await confirmServing(pending.data.id);
      await select(agent, []);
      t.diagnostic(
        "Disabled deployer could not deploy. Reconciliation preserved the serving Agent.",
      );
    },
  });
  await until("detach audit delivery", async () => {
    const edits = await audit("update", agent.id);
    return edits.at(-1)?.details.platformDrivers?.length === 0;
  });
  assert.deepEqual(await artifacts(deployed.revision.id), owned);
  const detached = await transfer.retireDuringWrite(() => f.deployAndWait(agent));
  await isolated((await pods(agent))[0], "gateway");
  await transfer.verifySuccessor((await pods(agent, "agent"))[0]);
  const oldSnapshot = pod.spec.volumes.find((v) => v.name === "openclaw-configuration").configMap
    .name;
  await until(
    "retired Gateway snapshot cleanup",
    async () =>
      !(
        await k("get", "configmap", oldSnapshot, "-n", tenant, "--ignore-not-found", "-o", "name")
      ).trim(),
  );
  assert.deepEqual(detached.revision.platformDrivers, []);
  assert.equal((await policy()).length, 0);
  assert.deepEqual(await artifacts(deployed.revision.id), []);
  await expectAudit("platform.cleanup", deployed.revision.id, f.adminId, [ids]);
  await expectAudit("deploy", detached.revision.id, f.adminId, [[]]);
  const evidence = await f.pool.query(
    "SELECT details FROM occ.audit_events WHERE namespace_id=$1",
    [tenantId],
  );
  const serialized = JSON.stringify(evidence.rows);
  assert.ok(
    !serialized.includes(dir) &&
      !/manifestPath|BROKER_IP|test-issued-|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/.test(serialized),
  );
  assert.equal(
    (await f.resource("configmap", "platform-cleanup", tenant)).data.marker,
    "operator-owned",
  );
  await api("DELETE", path(agent), undefined, 202);
  await until(
    "detached Agent cleanup",
    async () =>
      !(await f.pool.query("SELECT id FROM occ.agents WHERE id=$1", [agent.id])).rows.length,
  );
  // Deletion visits all historical revisions. It cannot issue a second cleanup event.
  assert.equal((await audit("platform.cleanup", deployed.revision.id)).length, 1);
  t.diagnostic(
    "Only the revoked workload drained. Frozen inputs survived and detach removed access.",
  );
}

async function createDeployer(f, agent, api) {
  const admin = await f.signIn();
  const credentials = {
    email: "deployer-" + randomUUID() + "@example.test",
    password: randomUUID(),
  };
  const created = await admin("POST", "/api/auth/accounts", {
    ...credentials,
    name: "Platform deployer",
  });
  assert.equal(created.status, 201, JSON.stringify(created.error));
  const principalId = created.data.principalId;
  const iam = "/namespaces/" + f.namespaceId + "/iam";
  const grant = async (resourceKind, resourceId, action) => {
    const role = await api(
      "POST",
      iam + "/roles",
      { permissions: [{ resourceKind, action }] },
      201,
    );
    return api(
      "POST",
      iam + "/access-bindings",
      {
        roleId: role.id,
        subjectKind: "identity",
        subjectId: principalId,
        resourceKind,
        resourceId,
      },
      201,
    );
  };
  await grant("namespace", f.namespaceId, "read");
  await grant("agent", agent.id, "read");
  await grant("configuration", agent.configurationId, "read");
  await grant("credential_source", (await f.getAgent(agent.id)).harnessAuth.sourceId, "operate");
  const grantDeploy = () => grant("agent", agent.id, "deploy");
  const binding = await grantDeploy();
  return {
    principalId,
    request: await f.signIn(credentials),
    grantDeploy,
    revokeDeploy: () => api("DELETE", iam + "/access-bindings/" + binding.id, undefined, 204),
    async disable() {
      const path = "/api/auth/accounts/" + created.data.id;
      const account = await admin("GET", path);
      assert.equal(account.status, 200, JSON.stringify(account.error));
      const disabled = await admin("POST", path + "/disable", {
        expectedVersion: account.data.version,
      });
      assert.equal(disabled.status, 200, JSON.stringify(disabled.error));
    },
  };
}

async function verifyWithdrawal({
  create,
  f,
  api,
  path,
  select,
  pods,
  until,
  registrations,
  duringOutage,
  artifacts,
  expectAudit,
  failedExtension,
  afterRecovery,
}) {
  const a = await create("revoked");
  await select(a, ["lifecycle"]);
  const principal = await api(
    "POST",
    "/namespaces/" + f.namespaceId + "/iam/service-principals",
    {},
    201,
  );
  const key = await api(
    "POST",
    "/api/auth/service-keys",
    { servicePrincipalId: principal.id, namespaceId: f.namespaceId, name: "deployer" },
    201,
  );

  const sourceId = (await f.getAgent(a.id)).harnessAuth.sourceId;
  const iam = "/namespaces/" + f.namespaceId + "/iam";
  // Grant the deployer only ordinary Agent, Configuration and model Source
  // rights. Revocation must still allow the Worker to release the revision.
  let sourceBinding;
  for (const [resourceKind, resourceId, actions] of [
    ["agent", a.id, ["deploy", "read"]],
    ["namespace", f.namespaceId, ["read"]],
    ["configuration", a.configurationId, ["read"]],
    ["credential_source", sourceId, ["operate"]],
  ]) {
    const role = await api(
      "POST",
      iam + "/roles",
      { permissions: actions.map((action) => ({ resourceKind, action })) },
      201,
    );
    const binding = await api(
      "POST",
      iam + "/access-bindings",
      {
        roleId: role.id,
        subjectKind: "identity",
        subjectId: principal.id,
        resourceKind,
        resourceId,
      },
      201,
    );
    if (resourceKind === "credential_source") {
      sourceBinding = binding.id;
    }
  }
  const first = await f.deployAndWait(a, f.requestAs(key.key));
  const initial = await artifacts(first.revision.id);
  assert.equal(initial.length, 2);
  const copy = initial.find((n) => n.startsWith("configmap/"));
  assert.ok(copy);
  const pod = (await pods(a))[0];
  await f.stopWorker();
  // Revoke a separate credential grant. This must still drain only this
  // revision even though losing deploy on the other Agent does not.
  assert.ok(sourceBinding);
  await api("DELETE", iam + "/access-bindings/" + sourceBinding, undefined, 204);
  await duringOutage();
  const retained = (await pods(a))[0];
  assert.equal(retained.metadata.uid, pod.metadata.uid);
  assert.ok(retained.status.conditions.some((c) => c.type === "Ready" && c.status === "True"));
  // Hold only the owned copy. Compute must retry after the registration
  // disappears, and it cannot report success while deletion is pending.
  const removed = registrations.filter((d) => d.id !== "lifecycle");
  const patchFinalizers = (finalizers) =>
    f.kubectl(
      "patch",
      copy,
      "-n",
      f.tenantNamespace,
      "--type=merge",
      "-p",
      JSON.stringify({ metadata: { finalizers } }),
    );
  await patchFinalizers(["platform-test.example.org/hold"]);
  try {
    await f.restartWorker(removed);
    await until(
      "interrupted release",
      async () =>
        (
          await f.pool.query(
            "SELECT 1 FROM occ.controller_work_progress WHERE work_id LIKE $1 AND reason_code='PLATFORM_RELEASE_PENDING'",
            ["agent_revision:" + first.revision.id + ":%"],
          )
        ).rows.length,
    );
    assert.deepEqual(await artifacts(first.revision.id), [copy]);
    assert.equal((await pods(a)).length, 0);
    await f.stopWorker();
  } finally {
    await patchFinalizers([]);
  }
  await f.restartWorker(removed);
  await expectAudit("platform.cleanup", first.revision.id, principal.id, [["lifecycle"]]);
  assert.deepEqual(await artifacts(first.revision.id), []);
  await afterRecovery();
  const successor = await f.deployAndWait(a);
  assert.equal((await f.getAgent(a.id)).activeRevisionId, successor.revision.id);
  const successorAssets = await artifacts(successor.revision.id);
  assert.equal(successorAssets.length, 2);
  assert.ok(successorAssets.every((n) => !initial.includes(n)));
  await expectAudit("platform.cleanup", first.revision.id, principal.id, [["lifecycle"]]);
  // Withdrawing a startup credential cannot retract the copy inside a running
  // process. The Source must stay pending until an authorized Stop retires it.
  const withdrawal = await api(
    "POST",
    path(a) + "/credential-sources/" + sourceId + "/withdraw",
    undefined,
    202,
  );
  assert.equal(withdrawal.revisionId, successor.revision.id);
  const withdrawalState = async () =>
    (
      await f.pool.query(
        "SELECT state, last_reason FROM occ.credential_withdrawals WHERE revision_id=$1 AND credential_source_id=$2",
        [successor.revision.id, sourceId],
      )
    ).rows[0];
  await until("startup Source awaiting retirement", async () => {
    const current = await withdrawalState();
    return (
      current.state === "pending" &&
      current.last_reason === "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT"
    );
  });
  await api("POST", path(a) + "/stop", undefined, 202);
  await until(
    "explicit Stop releases the exact revision",
    async () =>
      !(await pods(a)).length &&
      (
        await f.pool.query("SELECT 1 FROM occ.agents WHERE id=$1 AND active_revision_id IS NULL", [
          a.id,
        ])
      ).rows.length,
  );
  assert.equal((await withdrawalState()).state, "revoked");
  assert.deepEqual(await artifacts(successor.revision.id), []);
  await expectAudit("platform.cleanup", successor.revision.id, f.adminId, [["lifecycle"]]);
  const rejected = await failedExtension(a);
  await expectAudit("platform.cleanup", rejected, f.adminId, [["failed-extension"]]);
  // A failing restartable init must never leave a live deployment behind.
  await select(a, ["blocked"]);
  await f.stopWorker();
  await f.restartWorker(registrations, 45000);
  const failed = await api("POST", path(a) + "/deploy", { development: true }, 202);
  await until("blocked sidecar placed", async () =>
    (await pods(a)).some((p) => p.metadata.labels["openclaw.dev/revision"] === failed.id),
  );
  assert.equal((await artifacts(failed.id)).length, 2);
  await until(
    "failed candidate cleanup",
    async () =>
      (await f.getDeploymentStatus(a.id, failed.id)).status === "failed" && !(await pods(a)).length,
  );
  await expectAudit("platform.cleanup", failed.id, f.adminId, [["blocked"]]);
  assert.deepEqual(await artifacts(failed.id), []);
  await f.stopWorker();
  await f.restartWorker();
  await verifyStaleCandidate(f, a, api, path, pods, artifacts, expectAudit);
  await api("DELETE", path(a), undefined, 202);
  await until(
    "revoked Agent deletion",
    async () =>
      (await f.pool.query("SELECT id FROM occ.agents WHERE id=$1", [a.id])).rows.length === 0,
  );
}

// Recover the last claim after Compute has placed the unready Gateway.
async function verifyStaleCandidate(f, a, api, path, pods, artifacts, expectAudit) {
  const { PostgresWorkQueue } = await import("../../packages/occ/src/index.ts");
  const { expireWorkLease, deferWork } = await import("./postgres-worker-revision-queue.ts");
  const revision = await api("POST", path(a) + "/deploy", { development: true }, 202);
  // Recover an actual stalled daemon. Pod creation can precede process startup.
  const candidate = await until("stale candidate daemon running", async () =>
    (await pods(a)).find(
      (p) =>
        p.metadata.labels["openclaw.dev/revision"] === revision.id &&
        p.status.initContainerStatuses?.some(
          (c) => c.name.startsWith("platform-") && c.state.running && !c.started,
        ),
    ),
  );
  assert.equal((await artifacts(revision.id)).length, 2);
  await f.stopWorker();
  const key = "agent_revision:" + revision.id + ":reconcile";
  const {
    rows: [work],
  } = await f.pool.query(
    "SELECT state,attempt_count FROM occ.controller_work WHERE idempotency_key=$1",
    [key],
  );
  const queue = new PostgresWorkQueue(f.pool, {
    maxAttempts: work.attempt_count + (work.state === "queued" ? 1 : 0),
  });
  if (work.state === "queued") {
    await deferWork(f.pool, key, "-1 hour");
    assert.equal((await queue.claim()).idempotencyKey, key);
  } else {
    assert.equal(work.state, "claimed");
  }
  await expireWorkLease(f.pool, { key, state: "claimed" });
  const result = await queue.recoverStale();
  assert.ok(result.failed.some((w) => w.idempotencyKey === key));
  const {
    rows: [release],
  } = await f.pool.query(
    "SELECT state FROM occ.controller_work WHERE revision_id=$1 AND agent_target='credentials_withdrawn'",
    [revision.id],
  );
  assert.equal(release?.state, "queued");
  await f.restartWorker();
  await until(
    "stale candidate release",
    async () =>
      (
        await f.pool.query(
          "SELECT 1 FROM occ.controller_work WHERE revision_id=$1 AND reason_code='PLATFORM_WITHDRAWN' AND state='succeeded'",
          [revision.id],
        )
      ).rows.length,
    // Allow the Gateway Pod its configured shutdown grace before checking release.
    candidate.spec.terminationGracePeriodSeconds + 60,
  );
  assert.equal((await pods(a)).length, 0);
  await expectAudit("platform.cleanup", revision.id, f.adminId, [["blocked"]]);
  assert.deepEqual(await artifacts(revision.id), []);
}
