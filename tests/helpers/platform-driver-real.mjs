import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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

export async function verifyPlatformDriver(t) {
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
        livenessProbe: probe("test ! -e /run/tickets/stall", 3),
      },
    ],
    harness: {
      env: [{ name: "SERVICE_FILE", value: "/run/tickets/credential" }],
      volumeMounts: [mount("shared", "/run/tickets")],
    },
  };
  const data = {
    version: 1,
    volumes: [config],
    harness: { volumeMounts: [mount("config", "/etc/test-data")] },
  };
  const imported = {
    version: 1,
    credential: { name: "file", format: "opaque", target: "reader", subjectEnv: "FILE_SUBJECT" },
    volumes: [{ name: "private", secretRef: { input: "file", file: "data" } }, shared],
    sidecars: [
      {
        startupProbe: probe('test "$FILE_SUBJECT" != blocked', 120),
        name: "reader",
        image,
        command: [
          "sh",
          "-c",
          'test -s /run/private/data && echo "$FILE_SUBJECT" >/run/tickets/subject && exec sleep infinity',
        ],
        volumeMounts: [mount("private", "/run/private"), mount("shared", "/run/tickets", false)],
      },
    ],
    harness: { volumeMounts: [mount("shared", "/run/tickets")] },
  };
  const manifests = {
    "test-credentials": credentials,
    data,
    imported,
    "conflicting-env": { version: 1, harness: { env: [{ name: "RUST_LOG", value: "debug" }] } },
    "conflicting-mount": {
      ...data,
      harness: { volumeMounts: [mount("config", "/run/workspace-setup/child")] },
    },
    keytab: { ...imported, credential: { ...imported.credential, format: "kerberos-keytab" } },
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
    await writeFile(manifestPath, JSON.stringify(m), { mode: 0o600 });
    registrations.push({ id, manifestPath });
  }
  const f = await createPluginDriverRealFixture(t, {
    scenario: "openclaw",
    pluginDriverId: "occ-plugin",
    platform: {
      registrations,
      policy: {
        images: [image],
        configMaps: ["platform-test"],
        destinations,
        apiServerAudiences: ["https://kubernetes.default.svc.cluster.local", "k3s"],
        tokenAudiences: ["test-platform-broker"],
      },
    },
  });
  const tenant = f.tenantNamespace;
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
  const create = async (name) => {
    const a = await f.createAgent({ harnessId: "codex", executionMode: "dedicated", name });
    await f.bindOpenAIModelSecret(a.id);
    return a;
  };
  const agent = await create("selected");
  const path = (a) => "/namespaces/" + f.namespaceId + "/agents/" + a.id;
  const api = async (method, url, body, expected = 200) => {
    const result = await f.request(method, url, body);
    assert.equal(result.status, expected, JSON.stringify(result.error));
    return result.data;
  };
  const select = (a, ids) => api("PATCH", path(a), { platformDrivers: ids });
  const setMode = (mode, a = agent) =>
    broker(
      "node",
      "-e",
      "const fs=require('fs');fs.writeFileSync('/tmp/broker/next',process.argv[1],{mode:0o600});fs.renameSync('/tmp/broker/next','/tmp/broker/settings')",
      JSON.stringify({
        mode,
        agent: a.id,
        username: "system:serviceaccount:" + tenant + ":agent-" + kubernetesHash(a.id),
      }),
    );
  const pods = async (a, role = "agent") =>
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
  const configPath = "/namespaces/" + f.namespaceId + "/configurations/" + agent.configurationId;
  const { values } = await api("GET", configPath);
  values.plugins.entries.codex.config.appServer.networkProxy = {
    enabled: true,
    mode: "limited",
    baseProfile: "read-only",
    allowLocalBinding: false,
    domains: { [ip]: "allow" },
  };
  await api("PATCH", configPath, { values });
  for (const ids of [["data", "data"], ["absent"], [{ id: "data" }]]) {
    await api("PATCH", path(agent), { platformDrivers: ids }, 400);
  }
  const readyIds = async () =>
    (await f.pool.query("SELECT platform_ready FROM occ.namespaces WHERE id=$1", [f.namespaceId]))
      .rows[0].platform_ready;
  assert.deepEqual(
    await readyIds(),
    registrations.map((d) => d.id),
  );
  await select(agent, ["data", "test-credentials"]);
  await setMode("pause");
  const deploying = f.deployAndWait(agent);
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
    deploying.then(() => assert.fail("Harness started before issuance")),
  ]);
  assert.ok(!gated.status.containerStatuses?.find((c) => c.name === "agent")?.state.running);
  await setMode("allow");
  const deployed = await deploying;
  const pod = (await pods(agent))[0];
  assert.deepEqual(deployed.revision.platformDrivers, ["test-credentials", "data"]);
  const daemon = pod.spec.initContainers.find((c) => c.restartPolicy === "Always");
  assert.ok(daemon);
  assert.equal(pod.spec.automountServiceAccountToken, false);
  const shell = (p, c, command) => exec(p, c, "sh", "-ec", command);
  await shell(
    pod,
    "agent",
    'test ! -e /run/identity/token && test -s "$SERVICE_FILE" && ! touch /run/tickets/write && test -s /etc/test-data/marker',
  );
  const url = "http://" + ip + ":8080/";
  const consume =
    "node -e 'fetch(\"" +
    url +
    '",{headers:{Authorization:"Bearer "+require("fs").readFileSync(process.env.SERVICE_FILE,"utf8")}}).then(r=>r.text()).then(console.log)\'';
  assert.equal((await shell(pod, "agent", consume)).trim(), (await status()).last.receipt);
  t.diagnostic("Broker accepted the projected identity and Harness reached the protected service.");
  const verifyChat = async () => {
    const before = (await status()).last;
    const chatCommand = `test -n "$SERVICE_FILE" || { echo PATH_UNSET; exit 1; }; test -s "$SERVICE_FILE" || { echo FILE_MISSING; exit 1; }; { printf "Authorization: Bearer "; cat "$SERVICE_FILE"; } | curl -fsS --max-time 5 -H @- ${url}`;
    const turn = await f.normalGatewayTurn({
      agent,
      gatewayPassword: deployed.gatewayPassword,
      prompt:
        "Use the native Codex shell tool to run the exact read-only request below. It uses the credential configured for this protected test service. Use the configured limited proxy and no escalation. Return only the new service receipt or the exact failure marker and never display the file contents. " +
        chatCommand,
      expectedPatterns: [],
    });
    const last = (await status()).last;
    const chatSucceeded =
      last.receipt !== before.receipt &&
      turn.includes(last.receipt) &&
      last.agent === agent.id &&
      last.uid === pod.metadata.uid;
    if (chatSucceeded) {
      t.diagnostic("Codex returned a fresh receipt from the protected service.");
    }
    if (!chatSucceeded) {
      // Classify failure without retaining a model response or any credential.
      const hints = turn.match(
        /PATH_UNSET|FILE_MISSING|denied|restricted|network|sandbox|approval|missing|not found|undefined|401|403|model|authentication|provider|quota|failed|unavailable|refused|error|permission|timeout|environment|rate limit|credential|invalid|timed out|unknown/gi,
      );
      t.diagnostic("Chat did not return a fresh receipt: " + JSON.stringify(hints));
    }
    assert.ok(chatSucceeded, "Codex must return a new service receipt for this Agent and Pod.");
  };
  await verifyChat();
  const ready = (p) => p?.status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
  const running = async () => (await pods(agent))[0];
  const daemonState = (p) => p.status.initContainerStatuses.find((c) => c.name === daemon.name);
  const agentState = (p) => p.status.containerStatuses.find((c) => c.name === "agent");
  const policy = async () =>
    JSON.parse(await k("get", "netpol", "-n", tenant, "-o", "json")).items.filter((p) =>
      p.metadata.name.startsWith("platform-"),
    );
  const [grant] = await policy();
  assert.deepEqual(
    grant.spec.egress[0].ports.map((p) => p.port),
    [8080, 8443],
  );
  assert.equal(grant.spec.egress.length, 1);
  assert.equal(grant.spec.podSelector.matchLabels["openclaw.dev/revision"], deployed.revision.id);

  // Keep the stale value inside the Harness and submit it only to the protected
  // fixture. The service must reject it after expiry even as new values work.
  await shell(pod, "agent", 'cp "$SERVICE_FILE" /tmp/expired');
  await setMode("pause");
  await until("readiness loss through expiry", async () => !ready(await running()));
  await shell(pod, "agent", 'test ! -e "$SERVICE_FILE"');
  await shell(pod, "agent", "SERVICE_FILE=/tmp/expired " + consume + "; rm /tmp/expired");
  assert.ok((await status()).expired > 0);
  await setMode("allow");
  await until("readiness recovery", async () => ready(await running()));
  await shell(pod, daemon.name, "touch /run/tickets/stall");
  await until("daemon-only restart", async () => {
    const p = await running();
    return ready(p) && daemonState(p).restartCount > daemonState(pod).restartCount;
  });
  assert.equal(agentState(await running()).containerID, agentState(pod).containerID);
  const sibling = await create("sibling");
  await f.deployAndWait(sibling);
  const isolated = async (p, c) => {
    await shell(
      p,
      c,
      "test ! -e /run/identity/token && test ! -e /run/tickets/credential && test ! -e /etc/test-data/marker",
    );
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
  await isolated((await pods(agent, "gateway"))[0], "gateway");
  await isolated((await pods(sibling))[0], "agent");
  // The valid token for the first Pod must never authenticate as its sibling.
  await setMode("allow", sibling);
  await until(
    "identity denial",
    async () => (await status()).rejected > 0 && !ready(await running()),
  );
  await shell(pod, "agent", 'test ! -e "$SERVICE_FILE"');
  await setMode("allow");
  await until("identity restored", async () => ready(await running()));
  for (const id of ["forbidden", "dns", "conflicting-env", "conflicting-mount"]) {
    await select(agent, [id]);
    const rejected = await f.request("POST", path(agent) + "/deploy", { development: true });
    assert.equal(rejected.status, 400);
    assert.equal((await f.getAgent(agent.id)).activeRevisionId, deployed.revision.id);
  }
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
  assert.equal((await shell(pod, "agent", consume)).trim(), (await status()).last.receipt);
  const logs = await k("logs", "-n", tenant, pod.metadata.name, "--all-containers=true");
  const stored = await f.pool.query("SELECT platform FROM occ.agent_revisions WHERE id=$1", [
    deployed.revision.id,
  ]);
  assert.ok(!/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/.test(logs + JSON.stringify([stored.rows, f.events])));
  t.diagnostic("Verified rotation, denial, native probes and negative network controls.");

  await api("DELETE", path(sibling), undefined, 202);
  await until("sibling cleanup", async () => !(await pods(sibling)).length);
  const late = { id: "late", manifestPath: registrations[1].manifestPath };
  let recoveryStarted;
  const duringOutage = async () => {
    const started = performance.now();
    // The private Agent just lost deploy authority. Neither workload can
    // depend on Worker heartbeats. Verify the unaffected Agent through Codex.
    await delay(160000);
    const healthy = await running();
    assert.ok(ready(healthy));
    assert.equal(healthy.metadata.uid, pod.metadata.uid);
    assert.equal(agentState(healthy).containerID, agentState(pod).containerID);
    await shell(healthy, daemon.name, "touch /run/tickets/stall");
    await until("kubelet restarts daemon without Worker", async () => {
      const current = await running();
      return (
        ready(current) && daemonState(current).restartCount > daemonState(healthy).restartCount
      );
    });
    assert.equal((await running()).metadata.uid, pod.metadata.uid);
    await verifyChat();
    t.diagnostic(
      "Worker offline for " +
        Math.floor((performance.now() - started) / 1000) +
        " seconds. Same Pod served Codex after sidecar restart.",
    );
    await writeFile(registrations[0].manifestPath, JSON.stringify({ version: 1 }));
    registrations.push(late);
    recoveryStarted = new Date();
  };
  await verifyImports({
    create,
    f,
    api,
    path,
    select,
    pods,
    shell,
    until,
    registrations,
    duringOutage,
  });
  await until("existing Namespace setup", async () => (await readyIds()).includes(late.id));
  // Readiness alone cannot prove that the restarted Worker rechecked the
  // frozen manifest and copies after the source ConfigMap was removed.
  await until(
    "frozen revision maintenance",
    async () =>
      (
        await f.pool.query(
          "SELECT 1 FROM occ.controller_work WHERE revision_id=$1 AND completed_at>$2 AND state='succeeded' AND reason_code='REVISION_ALREADY_ACTIVE'",
          [deployed.revision.id, recoveryStarted],
        )
      ).rows.length,
  );
  assert.equal((await running()).metadata.uid, pod.metadata.uid);
  assert.equal(
    (await shell(await running(), "agent", consume)).trim(),
    (await status()).last.receipt,
  );
  const detached = await f.deployAndWait(agent);
  await isolated((await pods(agent))[0], "agent");
  assert.deepEqual(detached.revision.platformDrivers, []);
  assert.equal((await policy()).length, 0);
  const audit = await f.pool.query(
    "SELECT details,actor_id FROM occ.audit_events WHERE action='openclaw.agents.platform.cleanup' AND resource_id=$1 ORDER BY (details->>'cleanupSequence')::integer",
    [deployed.revision.id],
  );
  assert.deepEqual(
    audit.rows.map((e) => [e.details.cleanupSequence, e.details.driverId]),
    [
      [1, "data"],
      [2, "test-credentials"],
    ],
  );
  assert.ok(audit.rows.every((e) => e.actor_id));
  t.diagnostic(
    "Only the revoked workload drained. Frozen inputs survived and detach removed access.",
  );
}

async function verifyImports({
  create,
  f,
  api,
  path,
  select,
  pods,
  shell,
  until,
  registrations,
  duringOutage,
}) {
  const a = await create("private");
  await select(a, ["imported"]);
  const credential = path(a) + "/platform-drivers/imported/credential";
  const body = { subject: "first", file: Buffer.from(randomUUID()).toString("base64") };
  const principal = await api(
    "POST",
    "/namespaces/" + f.namespaceId + "/iam/service-principals",
    {},
    201,
  );
  const key = await api(
    "POST",
    "/api/auth/service-keys",
    { servicePrincipalId: principal.id, namespaceId: f.namespaceId, name: "no-import" },
    201,
  );
  assert.equal((await f.requestAs(key.key)("PUT", credential, body)).status, 403);
  const sourceId = (await f.getAgent(a.id)).harnessAuth.sourceId;
  const iam = "/namespaces/" + f.namespaceId + "/iam";
  // Grant the deployer only ordinary Agent, Configuration and model Source
  // rights. It must still be refused an import after it gains both reads.
  let deployBinding;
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
    if (resourceKind === "agent") {
      deployBinding = binding.id;
    }
  }
  const scoped = async (method, url, body, status = 200) => {
    const result = await f.requestAs(key.key)(method, url, body);
    assert.equal(result.status, status, JSON.stringify(result.error));
    return result.data;
  };
  await scoped("PUT", credential, body, 403);
  // Forwarding alone cannot establish trusted HTTPS termination.
  for (const [peer, proto, expected] of [
    ["192.0.2.2", "https", 403],
    ["192.0.2.2", undefined, 400],
    ["192.0.2.1", "http", 400],
    ["192.0.2.1", "https,http", 400],
  ]) {
    assert.equal((await f.request("PUT", credential, body, { peer, proto })).status, expected);
  }
  const trusted = await f.request("PUT", credential, body, { peer: "192.0.2.1", proto: "https" });
  assert.equal(trusted.status, 200, JSON.stringify(trusted.error));
  const { version } = trusted.data;
  assert.deepEqual(await api("GET", credential), { version });
  await api("PUT", credential, body, 409);
  await f.provisionTransport(a.id);
  const intent = {
    key: randomUUID(),
    development: true,
    expectedConfigurationId: a.configurationId,
    expectedGeneration: 1,
    expectedPlatformDrivers: ["imported"],
    expectedPlatformAssignments: { imported: version },
  };
  await scoped(
    "POST",
    path(a) + "/deploy-first",
    { ...intent, expectedPlatformAssignments: { imported: randomUUID() } },
    409,
  );
  const receipt = await scoped("POST", path(a) + "/deploy-first", intent, 202);
  assert.deepEqual(await scoped("POST", path(a) + "/deploy-first", intent, 202), receipt);
  const params = new URLSearchParams({
    development: "true",
    expectedPlatformDrivers: JSON.stringify(intent.expectedPlatformDrivers),
    expectedPlatformAssignments: JSON.stringify(intent.expectedPlatformAssignments),
  });
  assert.deepEqual(
    await scoped(
      "GET",
      path(a) + "/deploy-first/" + intent.key + "/" + a.configurationId + "/1?" + params,
    ),
    receipt,
  );
  await until("private input projected", async () =>
    (await pods(a))[0]?.status.initContainerStatuses?.some(
      (c) => c.name.startsWith("platform-") && c.started,
    ),
  );
  // Rotation during preparation invalidates this revision before activation.
  const replacement = Buffer.from(randomUUID());
  const rotated = await api("PUT", credential, {
    ...body,
    subject: "rotated",
    expectedVersion: version,
    file: replacement.toString("base64"),
  });
  await until("withdrawn candidate drained", async () => !(await pods(a)).length);
  await f.deployAndWait(a, f.requestAs(key.key));
  const pod = (await pods(a))[0];
  await shell(
    pod,
    "agent",
    "test ! -e /run/private/data && test rotated = $(cat /run/tickets/subject)",
  );
  await shell(
    pod,
    pod.spec.initContainers.find((c) => c.restartPolicy === "Always").name,
    "test -s /run/private/data && test 440 = $(stat -Lc %a /run/private/data)",
  );
  const actual = (
    await shell(
      pod,
      pod.spec.initContainers.find((c) => c.restartPolicy === "Always").name,
      "sha256sum /run/private/data",
    )
  ).split(" ")[0];
  assert.ok(actual === createHash("sha256").update(replacement).digest("hex"));
  await f.stopWorker();
  await api("DELETE", credential, { expectedVersion: version }, 409);
  assert.ok(deployBinding);
  await api("DELETE", iam + "/access-bindings/" + deployBinding, undefined, 204);
  await duringOutage();
  const retained = (await pods(a))[0];
  assert.equal(retained.metadata.uid, pod.metadata.uid);
  assert.ok(retained.status.conditions.some((c) => c.type === "Ready" && c.status === "True"));
  // Loss of deploy authority withdraws a serving revision while its assignment
  // is current. A missing hook owner blocks only release completion.
  // Restore it on a fresh Worker and let the durable cleanup retry.
  await f.restartWorker(registrations.filter((d) => d.id !== "imported"));
  await until(
    "interrupted release",
    async () =>
      (
        await f.pool.query(
          "SELECT 1 FROM occ.controller_work_progress WHERE work_id LIKE $1 AND reason_code='PLATFORM_RELEASE_PENDING'",
          ["agent_revision:" + pod.metadata.labels["openclaw.dev/revision"] + ":%"],
        )
      ).rows.length,
  );
  assert.equal((await pods(a)).length, 0);
  assert.deepEqual(await api("GET", credential), rotated);
  await api("DELETE", credential, { expectedVersion: rotated.version });
  await select(a, []);
  await f.stopWorker();
  await f.restartWorker();
  const successor = await f.deployAndWait(a);
  assert.equal((await f.getAgent(a.id)).activeRevisionId, successor.revision.id);
  const audit = await f.pool.query("SELECT details FROM occ.audit_events WHERE namespace_id=$1", [
    f.namespaceId,
  ]);
  assert.ok(!JSON.stringify(audit.rows).includes(body.file));
  await verifyImportRecovery(f, api, path(a) + "/platform-drivers/keytab/credential");
  // A permanently unready candidate must drain even with a current assignment.
  await api("PUT", credential, { ...body, subject: "blocked" });
  await select(a, ["imported"]);
  await f.stopWorker();
  await f.restartWorker(registrations, 45000);
  const failed = await api("POST", path(a) + "/deploy", { development: true }, 202);
  await until("blocked sidecar placed", async () =>
    (await pods(a)).some((p) => p.metadata.labels["openclaw.dev/revision"] === failed.id),
  );
  await until("failed candidate cleanup", async () => {
    const state = await f.pool.query(
      "SELECT platform_state->'cleaned' AS cleaned FROM occ.agents WHERE id=$1",
      [a.id],
    );
    return (
      state.rows[0].cleaned.includes(failed.id) &&
      (await f.getDeploymentStatus(a.id, failed.id)).status === "failed"
    );
  });
  assert.equal((await pods(a)).length, 0);
  const copies = await f.kubectl(
    "get",
    "secret,configmap,networkpolicy",
    "-n",
    f.tenantNamespace,
    "-l",
    "openclaw.dev/revision=" + failed.id,
    "-o",
    "name",
  );
  assert.ok(!copies.includes("/platform-"));
  await f.stopWorker();
  await f.restartWorker();
  await verifyStaleCandidate(f, a, api, path, pods);
  await api("DELETE", path(a), undefined, 202);
  await until(
    "private Agent deletion",
    async () =>
      (await f.pool.query("SELECT id FROM occ.agents WHERE id=$1", [a.id])).rows.length === 0,
  );
  const addresses = await f.kubectl(
    "get",
    "secrets",
    "-n",
    f.platformNamespace,
    "-o",
    'go-template={{range .items}}{{index .metadata.annotations "openclaw.dev/private-secret-id"}}{{"\\n"}}{{end}}',
  );
  assert.ok(!addresses.includes(":" + a.id + ":"));
}

// Build a synthetic v2 keytab with one principal and Heimdal flags.
async function verifyImportRecovery(f, api, path) {
  const entry = Buffer.concat([
    Buffer.from([0, 1, 0, 1, 82, 0, 1, 85]),
    Buffer.alloc(9),
    Buffer.from([0, 17, 0, 16]),
    Buffer.alloc(16, 42),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1]),
  ]);
  const record = Buffer.concat([Buffer.from([5, 2, 0, 0, 0, entry.length]), entry]);
  const body = { subject: "U@R", file: record.toString("base64") };
  for (const invalid of [
    { ...body, subject: "other@R" },
    {
      ...body,
      file: Buffer.concat([record, Buffer.from([255, 255, 255, 255, 1])]).toString("base64"),
    },
    { ...body, file: record.subarray(0, -1).toString("base64") },
  ]) {
    assert.equal((await f.request("PUT", path, invalid)).status, 400);
  }
  const current = await api("PUT", path, body);
  // Force a Kubernetes failure after reservation. GET must return the committed
  // version while a new write is blocked by unresolved publication.
  await f.kubectl(
    "create",
    "quota",
    "hold-import",
    "-n",
    f.platformNamespace,
    "--hard=count/secrets=0",
  );
  try {
    await until(
      "Secret quota",
      async () =>
        JSON.parse(
          await f.kubectl("get", "quota", "hold-import", "-n", f.platformNamespace, "-o", "json"),
        ).status?.hard,
    );
    await api("PUT", path, { ...body, expectedVersion: current.version }, 503);
    assert.deepEqual(await api("GET", path), current);
    await api("PUT", path, { ...body, expectedVersion: current.version }, 409);
  } finally {
    await f.kubectl("delete", "quota", "hold-import", "-n", f.platformNamespace);
  }
}

// Recover the last claim after a real unready Pod and private copy exist.
// Only the queue clock is advanced, after the Worker has stopped.
async function verifyStaleCandidate(f, a, api, path, pods) {
  const { PostgresWorkQueue } = await import("../../packages/occ/src/index.ts");
  const { expireWorkLease, deferWork } = await import("./postgres-worker-revision-queue.ts");
  const revision = await api("POST", path(a) + "/deploy", { development: true }, 202);
  await until("stale candidate placed", async () =>
    (await pods(a)).some((p) => p.metadata.labels["openclaw.dev/revision"] === revision.id),
  );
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
          "SELECT 1 FROM occ.agents WHERE id=$1 AND (platform_state->'cleaned') ? $2",
          [a.id, revision.id],
        )
      ).rows.length,
  );
  assert.equal((await pods(a)).length, 0);
  assert.ok(
    !(
      await f.kubectl(
        "get",
        "secrets",
        "-n",
        f.tenantNamespace,
        "-l",
        "openclaw.dev/revision=" + revision.id,
        "-o",
        "name",
      )
    ).includes("/platform-"),
  );
}
