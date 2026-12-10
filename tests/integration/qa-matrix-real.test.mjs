import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { authenticatedHeaders, signInWithEmailPassword } from "../helpers/auth-session.ts";
import { createConsoleFixtureTransport } from "../helpers/console-fixture-transport.ts";
import { gatewayStartupDigestCommand } from "../helpers/gateway-startup-digest.ts";
import { assertLinkedAgentAudit } from "../helpers/qa-agent-audit.ts";
import {
  captureQaCertificateWorkspace,
  certificateWorkspaceDefaults,
} from "../helpers/qa-certificate-workspace.ts";
import { grantQaSource, registerQaSecret } from "../helpers/qa-secrets.ts";
import { selectQaMatrix, validateQaInputs } from "../helpers/qa-selection.mjs";

const selected = process.env.OCC_TEST_QA_MATRIX === "1";

async function verifyPrivateGatewayNativeTls(f) {
  assert.equal(f.controlPlane, "kubernetes");
  assert.equal(f.engine, "docker");
  // importRuntime builds this tag, or imports the explicitly selected image,
  // before createQaInstallation returns. Resolve the actual engine identity.
  const runtime =
    f.env.OCC_KUBERNETES_RUNTIME_IMAGE ?? "openclaw-enterprise-runtime:kubernetes-quickstart";
  const [image] = JSON.parse(await f.run(f.engine, ["image", "inspect", runtime]));
  assert.match(image.Id, /^sha256:[a-f0-9]{64}$/);
  const nativeSource = JSON.parse(await readFile("deploy/runtime/openclaw-source.json", "utf8"));
  assert.equal(image.Config.Labels["org.openclaw.image.revision"], nativeSource.commit);
  const imageLane = JSON.parse(
    await readFile("scripts/ci/test-suites/images-runtime-startup.json", "utf8"),
  );
  const envoy = imageLane.prepare.defaultEnv.OCC_TEST_WORKSPACE_ENVOY_IMAGE;
  assert.match(envoy, /@sha256:[a-f0-9]{64}$/);
  await f.run(f.engine, ["pull", envoy]);
  const env = {
    ...f.env,
    OCC_TEST_RUNTIME_IMAGE: image.Id,
    OCC_TEST_WORKSPACE_ENVOY_IMAGE: envoy,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.OCC_TEST_WORKSPACE_TLS_DIRECTORY;
  const stdout = await f.run(
    process.execPath,
    ["--test", "tests/integration/workspace-files-native.test.ts"],
    {
      env,
      timeout: 600_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  assert.match(stdout, /\btests 1(?:\r?\n|$)/);
  assert.match(stdout, /\bpass 1(?:\r?\n|$)/);
  assert.match(stdout, /\bfail 0(?:\r?\n|$)/);
  assert.match(stdout, /(?:skipped|skip) 0(?:\r?\n|$)/);
  await f.record("private-gateway-native-tls", {
    source: (await f.run("git", ["rev-parse", "HEAD"])).trim(),
    installedRuntime: f.configuration.drivers.compute.configuration.images.gateway,
    runtimeImage: image.Id,
    nativeSource: nativeSource.commit,
    envoy,
    stdout,
  });
}

async function verifyPrivateGatewayCertificate(f, agent) {
  const { installedQaGatewayRouting } = await import("../helpers/qa-installation.mjs");
  const { parseProductionChart } = await import("../helpers/production-chart.ts");
  assert.equal(f.controlPlane, "kubernetes");
  const namespace = f.state.platformNamespace;
  const routing = await installedQaGatewayRouting(f);
  const valuesPath = join(f.stateDirectory, "helm-values.json");
  const originalValues = await readFile(valuesPath);
  assert.equal(
    JSON.parse(originalValues.toString("utf8")).gatewayRouting.private.tlsMode,
    "cert-manager",
  );
  const gateway = await f.resource("gateway", routing.gatewayName, namespace);
  const name = gateway.spec.listeners.find(({ name }) => name === "https").tls.certificateRefs[0]
    .name;
  const original = await f.resource("certificate", name, namespace);
  assert.ok(original.metadata.uid);
  // Keep the disposable leaf private key in memory. Neither failure logs nor
  // public QA evidence may contain Secret data.
  const privateKubectl = (args, options = {}) =>
    f.run(
      "kubectl",
      [
        "--kubeconfig",
        join(f.stateDirectory, "kubeconfig"),
        "--context",
        `k3d-${f.cluster}`,
        "-n",
        namespace,
        ...args,
      ],
      { ...options, privateFailureOutput: true },
    );
  const originalSecret = JSON.parse(await privateKubectl(["get", "secret", name, "-o", "json"]));
  assert.equal(originalSecret.type, "kubernetes.io/tls");
  assert.ok(originalSecret.data?.["tls.key"]);
  registerQaSecret(originalSecret.data["tls.key"]);
  registerQaSecret(Buffer.from(originalSecret.data["tls.key"], "base64").toString());
  assert.equal(original.spec.issuerRef.kind ?? "Issuer", "Issuer");
  assert.equal(original.spec.issuerRef.group ?? "cert-manager.io", "cert-manager.io");
  const issuer = await f.resource("issuer", original.spec.issuerRef.name, namespace);
  assert.ok(issuer.spec.ca?.secretName, "The disposable installation must have its own CA issuer");
  const rootCertificate = await f.resource("certificate", issuer.spec.ca.secretName, namespace);
  assert.equal(rootCertificate.spec.isCA, true);
  const rootSecretIdentity = () =>
    f.kubectl(
      "-n",
      namespace,
      "get",
      "secret",
      issuer.spec.ca.secretName,
      "-o",
      "jsonpath={.metadata.uid} {.metadata.resourceVersion}",
    );
  const originalRootSecretIdentity = await rootSecretIdentity();
  assert.ok(originalRootSecretIdentity.trim());
  const publicCertificate = async (secret) =>
    new X509Certificate(
      Buffer.from(
        await f.kubectl(
          "-n",
          namespace,
          "get",
          "secret",
          secret,
          "-o",
          "jsonpath={.data.tls\\.crt}",
        ),
        "base64",
      ),
    );
  const ca = await publicCertificate(issuer.spec.ca.secretName);
  const originalLeaf = await publicCertificate(original.spec.secretName);
  assert.equal(originalLeaf.verify(ca.publicKey), true);
  const qualificationName = `qa-private-ca-${randomUUID()}`;
  const qualificationRef = {
    name: qualificationName,
    kind: "Issuer",
    group: "cert-manager.io",
  };
  const ready = (object) =>
    object.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True");
  const waitForReady = (kind, resourceName) =>
    f.waitFor(`${kind}/${resourceName} Ready`, async () => {
      const object = await f.resource(kind, resourceName, namespace);
      return ready(object) ? object : undefined;
    });
  const assertQualificationAbsent = async (kind) => {
    const found = await f.kubectl(
      "-n",
      namespace,
      "get",
      kind,
      qualificationName,
      "--ignore-not-found=true",
      "-o",
      "name",
    );
    assert.equal(found.trim(), "");
  };
  const servedCertificate = async () => {
    const encoded = await f.kubectl(
      "-n",
      namespace,
      "exec",
      "deployment/openclaw-enterprise-api",
      "--",
      "node",
      "-e",
      `
      const tls = require("node:tls");
      const socket = tls.connect({host:process.argv[1],servername:process.argv[1],port:Number(process.argv[2])});
      socket.setTimeout(10000,()=>socket.destroy(new Error("TLS timeout")));
      socket.on("error",()=>{process.exitCode=1;});
      socket.on("secureConnect",()=>{process.stdout.write(socket.getPeerCertificate().raw.toString("base64"));socket.end();});
    `,
      original.spec.dnsNames[0],
      String(routing.endpointPort ?? 443),
    );
    return new X509Certificate(Buffer.from(encoded.trim(), "base64"));
  };
  const waitForLeaf = (previous, profile, signingCa) =>
    f.waitFor("private Gateway issued and served certificate", async () => {
      try {
        const certificate = await f.resource("certificate", name, namespace);
        if (!ready(certificate)) {
          return undefined;
        }
        const leaf = await publicCertificate(original.spec.secretName);
        if (
          (previous && leaf.serialNumber === previous.serialNumber) ||
          (await servedCertificate()).fingerprint256 !== leaf.fingerprint256
        ) {
          return undefined;
        }
        if (!leaf.verify(signingCa.publicKey)) {
          return undefined;
        }
        assert.equal(leaf.checkHost(original.spec.dnsNames[0]), original.spec.dnsNames[0]);
        if (
          !profile &&
          (leaf.publicKey.asymmetricKeyType !== originalLeaf.publicKey.asymmetricKeyType ||
            !isDeepStrictEqual(
              leaf.publicKey.asymmetricKeyDetails,
              originalLeaf.publicKey.asymmetricKeyDetails,
            ) ||
            leaf.signatureAlgorithmOid !== originalLeaf.signatureAlgorithmOid)
        ) {
          return undefined;
        }
        if (profile) {
          assert.equal(leaf.publicKey.asymmetricKeyDetails?.namedCurve, "secp384r1");
          assert.equal(leaf.signatureAlgorithmOid, "1.2.840.10045.4.3.3");
        }
        return leaf;
      } catch (error) {
        if (error instanceof assert.AssertionError) {
          throw error;
        }
        return undefined;
      }
    });
  const assertWorkspaceUnchanged = await captureQaCertificateWorkspace(f, agent);
  const restore = {
    apiVersion: original.apiVersion,
    kind: original.kind,
    metadata: { name, namespace },
    spec: original.spec,
  };
  let current = originalLeaf;
  let renewed;
  let qualificationCa;
  let recovered = false;
  let ownsQualification = false;
  let leafChanged = false;
  const recover = async () => {
    if (recovered) {
      return;
    }
    try {
      assert.equal(
        (await f.resource("certificate", name, namespace)).metadata.uid,
        original.metadata.uid,
      );
      if (leafChanged) {
        await f.apply(restore);
        await waitForLeaf(undefined, false, ca);
        const currentSecret = JSON.parse(
          await privateKubectl(["get", "secret", name, "-o", "json"]),
        );
        const metadata = structuredClone(originalSecret.metadata);
        for (const key of ["uid", "resourceVersion", "creationTimestamp", "managedFields"]) {
          delete metadata[key];
        }
        // Renewal deliberately recreates the leaf Secret. Restore its actual
        // original data and ownership metadata against the current resourceVersion.
        await privateKubectl(["replace", "-f", "-"], {
          input: JSON.stringify({
            apiVersion: originalSecret.apiVersion,
            kind: "Secret",
            type: originalSecret.type,
            metadata: { ...metadata, resourceVersion: currentSecret.metadata.resourceVersion },
            data: originalSecret.data,
          }),
        });
      }
      await waitForLeaf(undefined, false, ca);
      await f.waitFor(
        "authentic original private Gateway certificate served",
        async () => (await servedCertificate()).fingerprint256 === originalLeaf.fingerprint256,
      );
      const restoredSecret = JSON.parse(
        await privateKubectl(["get", "secret", name, "-o", "json"]),
      );
      assert.ok(
        isDeepStrictEqual(restoredSecret.data, originalSecret.data),
        "original TLS Secret data was not restored",
      );
      for (const key of ["labels", "annotations", "ownerReferences", "finalizers"]) {
        assert.ok(
          isDeepStrictEqual(restoredSecret.metadata[key], originalSecret.metadata[key]),
          `original TLS Secret ${key} was not restored`,
        );
      }
      assert.ok(
        (await readFile(valuesPath)).equals(originalValues),
        "launcher Helm values changed",
      );
      assert.deepEqual((await f.resource("certificate", name, namespace)).spec, original.spec);
      await assertWorkspaceUnchanged();
      assert.equal(
        (await publicCertificate(issuer.spec.ca.secretName)).fingerprint256,
        ca.fingerprint256,
      );
      assert.equal(await rootSecretIdentity(), originalRootSecretIdentity);
      const restoredIssuer = await f.resource("issuer", original.spec.issuerRef.name, namespace);
      assert.equal(restoredIssuer.metadata.uid, issuer.metadata.uid);
      assert.deepEqual(restoredIssuer.spec, issuer.spec);
      const restoredRoot = await f.resource("certificate", issuer.spec.ca.secretName, namespace);
      assert.equal(restoredRoot.metadata.uid, rootCertificate.metadata.uid);
      assert.deepEqual(restoredRoot.spec, rootCertificate.spec);
      if (ownsQualification) {
        // Never remove the signing path until the original leaf is served and
        // fresh native access has proved recovery. Failed recovery retains the
        // disposable installation and its issuer for diagnosis.
        for (const kind of ["issuer", "certificate", "secret"]) {
          await f.kubectl(
            "-n",
            namespace,
            "delete",
            kind,
            qualificationName,
            "--ignore-not-found=true",
          );
          await assertQualificationAbsent(kind);
        }
      }
      recovered = true;
    } catch (error) {
      f.retained = true;
      throw error;
    }
  };
  f.resources.after(recover);
  try {
    for (const kind of ["issuer", "certificate", "secret"]) {
      await assertQualificationAbsent(kind);
    }
    ownsQualification = true;
    // The CA issuer chooses the leaf certificate signature from its signing
    // key. A P-384 intermediate under the existing root supports SHA-384 while
    // both issuance paths retain the same already-distributed trust anchor.
    await f.apply({
      apiVersion: "cert-manager.io/v1",
      kind: "Certificate",
      metadata: { name: qualificationName, namespace },
      spec: {
        isCA: true,
        commonName: qualificationName,
        secretName: qualificationName,
        duration: "2160h",
        renewBefore: "720h",
        privateKey: {
          algorithm: "ECDSA",
          size: 384,
          encoding: "PKCS8",
          rotationPolicy: "Never",
        },
        usages: ["cert sign", "crl sign"],
        issuerRef: original.spec.issuerRef,
      },
    });
    await waitForReady("certificate", qualificationName);
    qualificationCa = await publicCertificate(qualificationName);
    assert.equal(qualificationCa.ca, true);
    assert.equal(qualificationCa.publicKey.asymmetricKeyDetails?.namedCurve, "secp384r1");
    assert.equal(qualificationCa.verify(ca.publicKey), true);
    await f.apply({
      apiVersion: "cert-manager.io/v1",
      kind: "Issuer",
      metadata: { name: qualificationName, namespace },
      spec: { ca: { secretName: qualificationName } },
    });
    await waitForReady("issuer", qualificationName);
    assert.equal((await servedCertificate()).fingerprint256, originalLeaf.fingerprint256);
    await assertWorkspaceUnchanged();
    const rendered = await f.run(process.env.OCC_HELM_BIN ?? "helm", [
      "template",
      "openclaw-enterprise",
      "deploy/helm/openclaw-enterprise",
      "--namespace",
      namespace,
      "--values",
      valuesPath,
      "--set-string",
      `gatewayRouting.private.issuerRef.name=${qualificationName}`,
      "--set-string",
      "gatewayRouting.private.tlsMode=cert-manager",
      "--set-string",
      "gatewayRouting.private.issuerRef.kind=Issuer",
      "--set-string",
      `gatewayRouting.private.caSecretName=${issuer.spec.ca.secretName}`,
      "--set-string",
      "gatewayRouting.private.caSecretKey=tls.crt",
      "--set-string",
      "gatewayRouting.private.certificateProfile=ecdsa-p384-sha384-v1",
      "--show-only",
      "templates/gateway-routing.yaml",
    ]);
    const leaf = (await parseProductionChart(rendered)).find(
      (object) => object?.kind === "Certificate" && object.metadata?.name === name,
    );
    assert.ok(leaf, "The actual chart must produce the selected private Certificate");
    assert.deepEqual(leaf.spec.issuerRef, qualificationRef);
    assert.equal(leaf.spec.secretName, original.spec.secretName);
    assert.deepEqual(leaf.spec.dnsNames, original.spec.dnsNames);
    // Apply only the real chart's leaf. The automatic root and both public
    // trust consumers remain unchanged; no signing key is read.
    leafChanged = true;
    await f.apply(leaf);
    current = await waitForLeaf(current, true, qualificationCa);
    await assertWorkspaceUnchanged();
    await f.kubectl("-n", namespace, "delete", "secret", original.spec.secretName);
    renewed = await waitForLeaf(current, true, qualificationCa);
    assert.notEqual(
      renewed.publicKey.export({ type: "spki", format: "der" }).toString("hex"),
      current.publicKey.export({ type: "spki", format: "der" }).toString("hex"),
    );
    current = renewed;
    await assertWorkspaceUnchanged();
  } finally {
    await recover();
  }
  await assertWorkspaceUnchanged();
  assert.equal(
    (await publicCertificate(issuer.spec.ca.secretName)).fingerprint256,
    ca.fingerprint256,
  );
  await f.record("private-gateway-certificate", {
    agentId: agent.id,
    originalSerial: originalLeaf.serialNumber,
    renewedSerial: renewed?.serialNumber,
    qualificationIssuerFingerprint: qualificationCa?.fingerprint256,
    unchangedTrustAnchor: ca.fingerprint256,
    CAUnchanged: true,
    originalTlsMode: "cert-manager",
    originalCertificateUid: original.metadata.uid,
    originalSecretUid: originalSecret.metadata.uid,
    restoredSecretUid: JSON.parse(await privateKubectl(["get", "secret", name, "-o", "json"]))
      .metadata.uid,
    restoredFingerprint: (await servedCertificate()).fingerprint256,
    launcherValuesSha256: createHash("sha256").update(originalValues).digest("hex"),
    restored: recovered,
  });
}

async function managedOpenClawPod(f, agent) {
  const { managedHarnessPodSelector, assertManagedHarnessBinding } =
    await import("../helpers/openshell-kubernetes-real.mjs");
  // The managed workload keeps its identity across revisions. OCC identifies
  // the active revision and the Sandbox identifies the worker that serves it.
  const selector = managedHarnessPodSelector(agent.namespaceId, agent.id);
  const pods = JSON.parse(await f.kubectl("get", "pods", "-A", "-l", selector, "-o", "json"));
  const ready = pods.items.filter(
    (pod) =>
      !pod.metadata.deletionTimestamp &&
      pod.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
  );
  assert.equal(ready.length, 1, "expected one Ready OpenShell worker");
  const [pod] = ready;
  const owner = pod.metadata.ownerReferences.find(({ kind }) => kind === "Sandbox");
  assert.ok(owner?.name, "OpenShell must own the worker");
  const sandbox = await f.resource("sandboxes.agents.x-k8s.io", owner.name, pod.metadata.namespace);
  assertManagedHarnessBinding(pod.metadata.namespace, agent.revision, sandbox, pod);
  return pod;
}

function configureModelProvider(values, dedicated) {
  // Dedicated OpenClaw accepts only openai/<model>. Use an explicit provider
  // reference for the same staged Source. Embedded execution can also rename it.
  if (dedicated) {
    values.secrets = { providers: { model: { source: "env", allowlist: ["OPENAI_API_KEY"] } } };
    values.models.providers.openai.apiKey = {
      source: "env",
      provider: "model",
      id: "OPENAI_API_KEY",
    };
    return values.agents.defaults.model;
  }
  const model = values.agents.defaults.model;
  const primary = typeof model === "string" ? model : model.primary;
  const id = primary.slice(primary.indexOf("/") + 1);
  const custom = `configured/${id}`;
  values.models.providers = {
    configured: {
      ...values.models.providers.openai,
      apiKey: {
        source: "env",
        provider: "default",
        id: "OCE_MODEL_API_KEY",
      },
    },
  };
  values.agents.defaults.model = custom;
  values.agents.defaults.models = {
    [custom]: {
      ...values.agents.defaults.models[primary],
      agentRuntime: { id: "openclaw" },
    },
  };
  return custom;
}

async function verifyGatewayStartupCredentials(f, agent, stopQaAgent) {
  const { registerQaSecret } = await import("../helpers/qa-secrets.ts");
  const base = `/namespaces/${agent.namespaceId}`;
  const variable = "QA_GATEWAY_TOKEN";
  const value = `qa-gateway-${randomUUID()}`;
  registerQaSecret(value);
  const source = await f.api("POST", `${base}/credential-sources`, {
    name: `${agent.name}-gateway`,
    type: "static",
    secret: value,
  });
  const configuration = await f.api("GET", `${base}/configurations/${agent.configurationId}`);
  await f.api("PATCH", `${base}/configurations/${configuration.id}`, {
    values: configuration.values,
    secretBindings: {
      ...configuration.secretBindings,
      [variable]: { source: source.ref, delivery: { type: "env" } },
    },
  });

  // Give the deployer authority over each exact resource needed for this deploy.
  const principal = await f.api("POST", `${base}/iam/service-principals`, {});
  const role = await f.api("POST", `${base}/iam/roles`, {
    name: `${agent.name}-deployer`,
    permissions: [
      { action: "read", resourceKind: "agent" },
      { action: "operate", resourceKind: "agent" },
      { action: "deploy", resourceKind: "agent" },
      { action: "read", resourceKind: "configuration" },
      { action: "read", resourceKind: "credential_source" },
    ],
  });
  for (const [resourceKind, resourceId] of [
    ["agent", agent.id],
    ["configuration", configuration.id],
    ["credential_source", agent.harnessAuth.sourceId],
    ["credential_source", source.id],
  ]) {
    await f.api("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: role.id,
      resourceKind,
      resourceId,
    });
  }
  await grantQaSource(
    f,
    agent.namespaceId,
    principal.id,
    agent.harnessAuth.sourceId,
    `${agent.name}-model-use`,
  );
  const gatewayGrantId = await grantQaSource(
    f,
    agent.namespaceId,
    principal.id,
    source.id,
    `${agent.name}-gateway-use`,
  );
  const key = await f.api("POST", "/api/auth/service-keys", {
    namespaceId: agent.namespaceId,
    servicePrincipalId: principal.id,
    name: `gw-${randomUUID().slice(0, 8)}`,
  });
  registerQaSecret(key.key);
  const deployPath = `${base}/agents/${agent.id}/deploy`;
  const deployAsPrincipal = (body) =>
    fetch(f.apiUrl + deployPath, {
      method: "POST",
      headers: { "x-api-key": key.key, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  const { deployQaAgentAndWait } = await import("../helpers/qa-agent-deployment.ts");
  await deployQaAgentAndWait(
    {
      ...f,
      async api(method, path, body, options) {
        if (method !== "POST" || path !== deployPath) {
          return f.api(method, path, body, options);
        }
        const response = await deployAsPrincipal(body);
        assert.equal(response.status, 202);
        const { data, meta } = await response.json();
        options?.onMeta?.(meta);
        return data;
      },
    },
    agent,
  );
  // OCC IAM delegates the authorized deployer's exact Source-use grant to the
  // Agent in the deployment transaction (RFC-0026).
  const bindings = await f.api("GET", `${base}/iam/access-bindings`);
  const granted = bindings.find(({ id }) => id === `binding_${agent.id}_${source.id}_operate`);
  assert.deepEqual(
    [granted?.subjectId, granted?.resourceKind, granted?.resourceId],
    [agent.servicePrincipalId, "credential_source", source.id],
  );

  const gateway = await f.pod(agent, "gateway");
  const container = gateway.spec.containers.find(({ name }) => name === "gateway");
  const projection = container?.env?.find(({ name }) => name === variable)?.valueFrom?.secretKeyRef;
  assert.ok(projection?.name, "Gateway Pod must reference a staged Kubernetes Secret");
  assert.equal(projection.key, variable);
  const stagedRevision = await f.kubectl(
    "-n",
    gateway.metadata.namespace,
    "get",
    "secret",
    projection.name,
    "-o",
    'go-template={{index .metadata.labels "openclaw.dev/revision"}}',
  );
  assert.equal(stagedRevision.trim(), agent.revision.id);
  const stagedCopyIdentity = () =>
    f.kubectl(
      "-n",
      gateway.metadata.namespace,
      "get",
      "secret",
      projection.name,
      "-o",
      "jsonpath={.metadata.uid}:{.metadata.resourceVersion}",
    );
  const copyBefore = await stagedCopyIdentity();
  assert.match(copyBefore, /^[^:]+:[^:]+$/);

  // Revoke only Gateway Source use. Keep read access and the same development
  // mode so the denial isolates the operate check before any revision or copy changes.
  await f.api("DELETE", `${base}/iam/access-bindings/${gatewayGrantId}`);
  const denied = await deployAsPrincipal({ development: true });
  assert.equal(denied.status, 403);
  const denial = (await denied.json()).error;
  assert.equal(denial?.code, "FORBIDDEN");
  assert.match(denial?.message, /CredentialSource operate/);
  assert.equal(
    (await f.api("GET", `${base}/agents/${agent.id}`)).activeRevisionId,
    agent.revision.id,
  );
  assert.equal(await stagedCopyIdentity(), copyBefore);
  const harness = await f.pod(agent, "agent");
  assert.equal(
    harness.spec.containers.some(({ env }) => env?.some(({ name }) => name === variable)),
    false,
    "the dedicated Harness must not receive the Gateway credential",
  );

  const digestCommand = gatewayStartupDigestCommand(variable, "native");
  const observed = await f.execRole(agent, "gateway", digestCommand);
  assert.equal(observed.stdout.trim(), createHash("sha256").update(value).digest("hex"));
  const replacement = `qa-gateway-${randomUUID()}`;
  registerQaSecret(replacement);
  await f.api("PATCH", `${base}/credential-sources/${source.id}`, { secret: replacement });
  const retained = await f.execRole(agent, "gateway", digestCommand);
  assert.equal(retained.stdout.trim(), createHash("sha256").update(value).digest("hex"));
  await f.deployAndWait(agent);
  const replaced = await f.execRole(agent, "gateway", digestCommand);
  assert.equal(replaced.stdout.trim(), createHash("sha256").update(replacement).digest("hex"));
  const replacementGateway = await f.pod(agent, "gateway");
  const replacementSecret = replacementGateway.spec.containers
    .find(({ name }) => name === "gateway")
    .env.find(({ name }) => name === variable).valueFrom.secretKeyRef.name;
  await stopQaAgent(f, agent);
  await f.waitFor(
    "stopped revision Gateway credential Secret removal",
    async () =>
      !(
        await f.kubectl(
          "-n",
          gateway.metadata.namespace,
          "get",
          "secret",
          projection.name,
          "--ignore-not-found",
          "-o",
          "name",
        )
      ).trim(),
  );
  await f.waitFor(
    "replacement Gateway credential Secret removal",
    async () =>
      !(
        await f.kubectl(
          "-n",
          replacementGateway.metadata.namespace,
          "get",
          "secret",
          replacementSecret,
          "--ignore-not-found",
          "-o",
          "name",
        )
      ).trim(),
  );
  await f.record("gateway-startup-credentials", {
    agentId: agent.id,
    revisionId: agent.revision.id,
    sourceId: source.id,
    nativeGatewayReceivedCredential: true,
    grantLossDeniedWithoutRevisionOrCopyChange: true,
    stagedSecretRemoved: true,
  });
}

async function verifyAgentAudit(f, agent) {
  const transport = createConsoleFixtureTransport(f.consoleUrl, f.apiUrl);
  const signIn = (credentials) =>
    signInWithEmailPassword({
      ...credentials,
      origin: f.consoleUrl,
      fetch: transport.fetchThroughLoopback,
      headers: { origin: f.consoleUrl },
    });
  const request = async (session, method, path, expectedStatus, body) => {
    const result = await transport.rawRequest(method, path, {
      headers: authenticatedHeaders(session),
      body,
      timeout: 30_000,
    });
    assert.equal(result.response.status, expectedStatus, `${method} ${path.split("?")[0]}`);
    return JSON.parse(result.text);
  };
  const base = `/namespaces/${agent.namespaceId}`;
  const agentPath = `${base}/agents/${agent.id}`;
  const auditPath = `${agentPath}/audit-events?limit=100`;
  const admin = await signIn(f.credentials);
  const credentials = { email: `qa-audit-${randomUUID()}@example.test`, password: randomUUID() };
  const { data: reader } = await request(admin, "POST", "/api/auth/accounts", 201, credentials);
  const session = await signIn(credentials);
  // This account must have a direct grant on this Agent to see its audit records.
  await request(session, "GET", auditPath, 403);
  const role = await f.api("POST", `${base}/iam/roles`, {
    name: "qa-agent-audit",
    permissions: [
      { action: "read", resourceKind: "agent" },
      { action: "read_audit", resourceKind: "agent" },
    ],
  });
  await f.api("POST", `${base}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: reader.principalId,
    roleId: role.id,
    resourceKind: "agent",
    resourceId: agent.id,
  });

  const { meta } = await request(session, "GET", agentPath, 200);
  await assertLinkedAgentAudit({
    auditPath,
    readRequestId: meta.requestId,
    deployRequestId: agent.deployRequestId,
    readPage: async (path) => (await request(session, "GET", path, 200)).data,
  });
}

test(
  "shipped installations: canonical QA matrix",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_QA_MATRIX=1; see docs/testing/ci.md#qa-matrix for authorized credentials.",
    timeout: 14_400_000,
  },
  async (context) => {
    const selection = selectQaMatrix();
    validateQaInputs(selection);
    const { createQaReport } = await import("../helpers/qa-report.mjs");
    const artifacts = process.env.OCC_TEST_QA_ARTIFACTS
      ? resolve(process.env.OCC_TEST_QA_ARTIFACTS)
      : await mkdtemp(join(tmpdir(), "oce-qa-matrix-evidence-"));
    await mkdir(artifacts, { recursive: true, mode: 0o700 });
    const executionFilters = process.execArgv.filter((argument) =>
      /^--test-(?:name|skip)-pattern(?:=|$)/.test(argument),
    );
    const concurrency = Number(process.env.OCC_TEST_QA_CONCURRENCY ?? "2");
    assert.ok(
      Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4,
      "OCC_TEST_QA_CONCURRENCY must be an integer from 1 to 4",
    );
    const { stage, save } = createQaReport(join(artifacts, "matrix.json"), {
      scope: executionFilters.length > 0 ? "partial:filtered" : selection.scope,
      selection: selection.cells,
      executionFilters,
      concurrency,
      exclusions: selection.scimStaging
        ? selection.exclusions
        : [
            ...selection.exclusions,
            ...(selection.linearRead
              ? []
              : ["OpenShell Linear READ requires the explicit openshell-linear-read scenario"]),
            "Embedded OpenClaw Slack: unsupported",
            "OpenClaw Codex-native approvals: not applicable",
          ],
    });
    await save();
    context.diagnostic(`QA evidence: ${artifacts}`);
    for (const exclusion of selection.exclusions) {
      context.diagnostic(`Excluded: ${exclusion}`);
    }
    if (selection.scimStaging) {
      const { verifyQaScimStaging } = await import("../helpers/qa-scim-staging.ts");
      await stage(
        context,
        "staging/controller",
        "SCIM User, Group and token lifecycle over verified HTTPS",
        verifyQaScimStaging,
        "scim-staging",
      );
      return;
    }
    const { createQaInstallation, prepareQaPluginCatalogs, createQaAgent, cleanupQaScenario } =
      await import("../helpers/qa-installation.mjs");
    const { protectedText } = await import("../helpers/qa-secrets.ts");
    const { createQaBrowser } = await import("../helpers/qa-browser.mjs");
    const { prepareQaRepository, verifyQaRepository, stopQaAgent } =
      await import("../helpers/qa-repository.ts");
    const { verifyQaSlack } = await import("../helpers/qa-slack.mjs");
    const { assertGatewayModelTurn } = await import("../helpers/kubernetes-real.ts");
    if (selection.channelUpgrade) {
      await stage(
        context,
        "kubernetes/Codex",
        "one-off channel upgrade through the regular Agent workflow",
        async () => {
          const result = await promisify(execFile)(
            process.execPath,
            [
              "--test",
              "--test-concurrency=1",
              "tests/integration/channel-egress-disabled-helm-real.test.ts",
              "tests/integration/channel-egress-upgrade-helm-real.test.ts",
            ],
            {
              env: {
                ...process.env,
                OCC_TEST_SLACK_LIVE: "1",
                OCC_TEST_CHANNEL_EGRESS_UPGRADE: "1",
              },
              timeout: 1_800_000,
              maxBuffer: 8 * 1024 * 1024,
            },
          );
          assert.match(result.stdout, /(?:skipped|skip) 0/);
          context.diagnostic(result.stdout);
        },
        "channel-egress-upgrade",
      );
    }
    if (selection.nativeRestart) {
      const { arrangeProductionTopology, assertInterruptedGatewayTurnResumes } =
        await import("../helpers/harness-topology-k3d-real.mjs");
      const { boundedTeardown } = await import("../helpers/bounded-teardown.ts");
      await stage(
        context,
        "kubernetes/Codex",
        "native restart continuation and cancellation",
        async () => {
          const { context: topologyContext } = boundedTeardown(context, {
            label: "native restart topology teardown",
          });
          const topology = await arrangeProductionTopology(
            topologyContext,
            "dedicated",
            undefined,
            {
              gatewayPassword: true,
              nativeAdmin: { enabled: true },
            },
          );
          // Reuse the real Agent API workflow, retained volumes and native model turns.
          await assertInterruptedGatewayTurnResumes(topologyContext, topology);
        },
        "native-restart",
      );
    }
    if (selection.namespaceLifecycle) {
      const { verifyQaOpenShellWorkflow } = await import("../helpers/qa-openshell-workflow.mjs");
      await stage(context, "kubernetes/OpenShell", "Namespace gateway before any Agent", () =>
        verifyQaOpenShellWorkflow(artifacts, "namespace-lifecycle"),
      );
    }
    if (selection.optionalPluginWithdrawal) {
      const { verifyOpenShellOptionalPluginWithdrawal } =
        await import("../helpers/openshell-optional-plugin-withdrawal.ts");
      await stage(
        context,
        "kubernetes/OpenClaw/OpenShell",
        "optional Slack withdrawal preserves other native bindings and Source custody",
        () => verifyOpenShellOptionalPluginWithdrawal(context),
        "openshell-optional-plugin-withdrawal",
      );
    }
    if (selection.sandboxGithubActions) {
      await stage(
        context,
        "kubernetes/Codex/OpenShell+StrandsBox",
        "managed GitHub Actions logs and artifact bytes through real Agent turns",
        async () => {
          const env = { ...process.env, OCC_TEST_SANDBOX_ACTIONS_REAL: "1" };
          delete env.NODE_TEST_CONTEXT;
          const result = await promisify(execFile)(
            process.execPath,
            ["--test", "tests/integration/sandbox-github-actions-real.test.ts"],
            { env, timeout: 1_800_000, maxBuffer: 1024 * 1024 },
          );
          assert.match(result.stdout, /\btests 2(?:\r?\n|$)/);
          assert.match(result.stdout, /(?:skipped|skip) 0/);
          context.diagnostic(result.stdout);
        },
        "sandbox-github-actions",
      );
    }
    if (selection.tokenServiceAgent) {
      await stage(
        context,
        "kubernetes/OpenClaw/OpenShell",
        "native Source custody, dedicated model turn, rotation and withdrawal",
        async () => {
          const env = { ...process.env, OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_REAL: "1" };
          // The parent test runner marks its worker with this variable. Passing it to a new
          // node --test process makes Node suppress the child suite as a recursive run.
          delete env.NODE_TEST_CONTEXT;
          const result = await promisify(execFile)(
            process.execPath,
            ["--test", "tests/integration/openshell-token-service-agent-real.test.ts"],
            {
              env,
              timeout: 1_800_000,
              maxBuffer: 8 * 1024 * 1024,
            },
          );
          assert.match(result.stdout, /\btests 1(?:\r?\n|$)/);
          assert.match(result.stdout, /(?:skipped|skip) 0/);
          context.diagnostic(result.stdout);
        },
        "openshell-token-service-agent",
      );
    }
    if (selection.oidcAgentChat) {
      const { runOidcAgentChatScenario } = await import("../helpers/native-admin-browser.mjs");
      await stage(
        context,
        "kubernetes/OpenClaw",
        "OIDC enrollment, real chat, administrative denial and a Console automation visible in the Gateway UI",
        () => runOidcAgentChatScenario(context),
        "oidc-agent-chat",
      );
    }
    if (selection.templateResources) {
      const { verifyOpenShellTemplateResources } =
        await import("../helpers/openshell-template-resources.mjs");
      const inputs = JSON.parse(
        await readFile(process.env.OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE, "utf8"),
      );
      for (const workspaceMode of ["managed"]) {
        assert.ok(inputs[workspaceMode], `Select the prepared ${workspaceMode} installation`);
        await stage(
          context,
          `kubernetes/Codex/OpenShell/${workspaceMode}`,
          `${workspaceMode} template sizing, workspace access and real model turn`,
          () => verifyOpenShellTemplateResources(context, inputs[workspaceMode], workspaceMode),
          "openshell-template-resources",
        );
      }
    }
    if (selection.scratchVolume) {
      const { verifyQaOpenShellWorkflow } = await import("../helpers/qa-openshell-workflow.mjs");
      await stage(
        context,
        "kubernetes/Codex/OpenShell",
        "admitted scratch and workspace access with invalid claim refusal",
        () => verifyQaOpenShellWorkflow(artifacts, "scratch-volume"),
        "scratch-volume",
      );
    }
    if (selection.harnessOverrides) {
      const { verifyQaHarnessOverrides } = await import("../helpers/qa-harness-overrides.mjs");
      await stage(
        context,
        "kubernetes/OpenShell",
        "revision-owned model destinations and withdrawal",
        () => verifyQaHarnessOverrides(context, artifacts, selection.presets),
        "harness-overrides",
      );
    }
    if (selection.linearRead) {
      const { verifyOpenShellLinearRead } = await import("../helpers/openshell-linear-read.mjs");
      await stage(
        context,
        "kubernetes/Codex/OpenShell",
        "installed Linear plugin executes a real read",
        () => verifyOpenShellLinearRead(context, artifacts),
        "openshell-linear-read",
      );
    }
    for (const installation of selection.installations.filter((value) =>
      selection.cells.some((cell) => cell.installation === value && cell.scenarios.length > 0),
    )) {
      await context.test(
        `${installation} OCC + Kubernetes compute / Sandbox ${process.env.OCC_TEST_QA_SANDBOX_DRIVER ?? "none"}`,
        { timeout: 7_000_000 },
        async (installationContext) => {
          const f = await stage(
            installationContext,
            installation,
            "shipped startup, default Namespace, presets and both plugin catalogs",
            async () => {
              const fixture = await createQaInstallation(
                installationContext,
                installation,
                artifacts,
                {
                  repositoryInputs: selection.repository,
                  gatewayTlsMode: selection.cells.some(
                    (cell) =>
                      cell.installation === installation &&
                      cell.scenarios.includes("private-gateway-certificate"),
                  )
                    ? "cert-manager"
                    : "existingSecret",
                  disableNativeAdmin: selection.cells
                    .filter((cell) => cell.installation === installation)
                    .every((cell) => cell.scenarios.every((scenario) => scenario === "http-chat")),
                },
              );
              if (
                selection.cells.some(
                  (cell) =>
                    cell.installation === installation &&
                    cell.scenarios.some((scenario) =>
                      ["gateway-startup-credentials", "vault-gateway-startup-credentials"].includes(
                        scenario,
                      ),
                    ),
                )
              ) {
                // The Sandbox-none launcher does not select TokenService. Qualify
                // the supported OCC owner on this run-owned installation only.
                fixture.configuration.drivers.token_service = { id: "occ", configuration: {} };
              }
              if (
                selection.cells.some(
                  (cell) =>
                    cell.installation === installation &&
                    cell.scenarios.includes("vault-gateway-startup-credentials"),
                )
              ) {
                const { prepareQaVault } = await import("../helpers/qa-vault.mjs");
                await prepareQaVault(fixture);
              }
              await prepareQaPluginCatalogs(fixture);
              return fixture;
            },
          );
          const cells = selection.cells.filter(
            (cell) => cell.installation === installation && cell.scenarios.length > 0,
          );
          let browser;
          let repositoryReady;
          if (f && selection.browser) {
            browser = await stage(
              installationContext,
              installation,
              "authenticated console login",
              () =>
                createQaBrowser(f, {
                  themed: cells.some((cell) => cell.scenarios.includes("model-ui")),
                }),
            );
          }
          if (f && selection.repository) {
            repositoryReady = await stage(
              installationContext,
              installation,
              "repository broker setup",
              async () => {
                await prepareQaRepository(f);
                return true;
              },
            );
          }
          for (const selectedCell of cells) {
            const { preset, cell } = selectedCell;
            await installationContext.test(
              `Standard ${preset}`,
              { timeout: 3_000_000 },
              async (cellContext) => {
                const ready = await stage(
                  cellContext,
                  cell,
                  "check preset prerequisites",
                  async () => {
                    assert.ok(f, "blocked by installation startup failure");
                    assert.ok(
                      !f.retained && f.pendingRepositories.size === 0,
                      "blocked by unresolved repository cleanup",
                    );
                    if (selectedCell.scenarios.includes("codex-search-config")) {
                      f.configuration.drivers.compute.configuration.runtime.modelProvider = {
                        protocol: "openai-responses",
                        baseUrl: process.env.OCC_TEST_QA_CODEX_MODEL_BASE_URL,
                      };
                      await f.saveInstallation(f.configuration);
                    }
                    return true;
                  },
                );
                async function runScenario(parent, name, work) {
                  // Keep the preset's overall deadline; a shorter worker deadline
                  // could interrupt cleanup after individually valid stage durations.
                  await parent.test(name, async (scenarioContext) => {
                    const step = (title, action) =>
                      stage(scenarioContext, cell, title, action, name);
                    const suffix = `-${name}`;
                    const owner = { closed: false };
                    try {
                      const agent = await step(
                        "preset deployment and supported authentication",
                        async () => {
                          assert.ok(ready, "blocked by preset preparation failure");
                          return createQaAgent(f, preset, browser?.nativeOrigin, suffix, {
                            owner,
                            apiKeyAuth: name === "codex-search-config" || name === "http-chat",
                            httpChat: name === "http-chat",
                            initialWorkspaceFiles:
                              name === "private-gateway-certificate"
                                ? certificateWorkspaceDefaults
                                : undefined,
                          });
                        },
                      );
                      await work(agent, (title, action) =>
                        step(title, async () => {
                          assert.ok(agent, "blocked by Agent deployment failure");
                          return action();
                        }),
                      );
                    } finally {
                      await cleanupQaScenario(f, owner, step);
                    }
                  });
                }
                const scenarios = [
                  [
                    "http-chat",
                    async (agent, step) => {
                      const { verifyQaHttpChat } = await import("../helpers/qa-http-chat.ts");
                      await step("human and service HTTP turns and isolated conversations", () =>
                        verifyQaHttpChat(f, agent),
                      );
                    },
                  ],
                  [
                    "agent-audit",
                    async (agent, step) => {
                      await step("authorized Agent reads and linked deployment audit records", () =>
                        verifyAgentAudit(f, agent),
                      );
                    },
                  ],
                  [
                    "console-secrets",
                    async (agent, step) => {
                      await step(
                        "Console Credential Source lifecycle, Configuration references and Namespace deletion blockers",
                        async () => {
                          assert.ok(browser, "blocked by browser setup failure");
                          await browser.verifyCredentialSource(agent);
                          await browser.verifyNamespaceDeletionBlockers(agent);
                        },
                      );
                    },
                  ],
                ];
                if (preset === "OpenClaw") {
                  scenarios.push([
                    "model-ui",
                    async (agent, step) => {
                      const dedicated = f.sandbox === "openshell";
                      // Retain the exact revision's redacted cause before ordinary Agent cleanup.
                      const modelStep = (title, action) =>
                        step(title, () => agent.native.withRuntimeFailureLogs(agent, action));
                      await modelStep(
                        "real model nonce, unauthenticated denial and exact identity",
                        async () => {
                          const gateway = await f.gatewayUrl(agent);
                          try {
                            const nonce = `QA_MODEL_${randomUUID()}`;
                            await assertGatewayModelTurn({
                              gatewayUrl: gateway.url,
                              gatewayPassword: gateway.gatewayPassword,
                              nonce,
                              secrets: [
                                await protectedText(
                                  process.env.OCC_TEST_QA_OPENAI_KEY_FILE,
                                  "model credential",
                                ),
                              ],
                            });
                            assert.equal(
                              (await f.pod(agent, "gateway")).metadata.uid,
                              gateway.pod.metadata.uid,
                            );
                            assert.equal(agent.revision.gatewayManagedMode, true);
                            assert.equal(
                              (
                                await f.api(
                                  "GET",
                                  `/namespaces/${agent.namespaceId}/agents/${agent.id}`,
                                )
                              ).activeRevisionId,
                              agent.revision.id,
                            );
                            assert.equal(
                              agent.revision.harness.mode,
                              dedicated ? "dedicated" : "embedded",
                            );
                            const native = dedicated
                              ? await managedOpenClawPod(f, agent)
                              : gateway.pod;
                            if (dedicated) {
                              assert.notEqual(native.metadata.uid, gateway.pod.metadata.uid);
                            }
                            await f.record(`${preset}-model`, {
                              agentId: agent.id,
                              revisionId: agent.revision.id,
                              gatewayManagedMode: agent.revision.gatewayManagedMode,
                              podUid: gateway.pod.metadata.uid,
                              nativePodUid: native.metadata.uid,
                              images: gateway.pod.status.containerStatuses.map(
                                ({ name, imageID }) => ({
                                  name,
                                  imageID,
                                }),
                              ),
                              nonce,
                              unauthenticatedRejected: true,
                            });
                          } finally {
                            await gateway.close();
                          }
                        },
                      );
                      await step(
                        dedicated
                          ? "dedicated configured-provider Source and real model turn"
                          : "embedded configured-provider Source and real model turn",
                        async () => {
                          const values = structuredClone(agent.configuration.values);
                          const custom = configureModelProvider(values, dedicated);
                          const previousRevision = agent.revision.id;
                          // An active staged credential cannot be replaced in place.
                          if (dedicated) {
                            await stopQaAgent(f, agent);
                          }
                          await f.api(
                            "PATCH",
                            `/namespaces/${agent.namespaceId}/configurations/${agent.configuration.id}`,
                            { values },
                          );
                          await f.deployAndWait(agent);
                          assert.notEqual(agent.revision.id, previousRevision);
                          assert.deepEqual(agent.revision.harnessAuth, agent.harnessAuth);
                          const gateway = await f.gatewayUrl(agent);
                          try {
                            await assertGatewayModelTurn({
                              gatewayUrl: gateway.url,
                              gatewayPassword: gateway.gatewayPassword,
                              nonce: `QA_CUSTOM_${randomUUID()}`,
                              secrets: [
                                await protectedText(
                                  process.env.OCC_TEST_QA_OPENAI_KEY_FILE,
                                  "model credential",
                                ),
                              ],
                            });
                          } finally {
                            await gateway.close();
                          }
                          await f.record(`${agent.revision.harness.mode}-configured-provider`, {
                            agentId: agent.id,
                            revisionId: agent.revision.id,
                            model: custom,
                          });
                        },
                      );
                      await modelStep(
                        "trusted native UI and live WebSocket model response",
                        async () => {
                          assert.ok(browser, "blocked by browser setup failure");
                          await browser.verify(agent);
                        },
                      );
                    },
                  ]);
                } else {
                  scenarios.push(
                    [
                      "private-gateway-certificate",
                      async (agent, step) => {
                        await step("source-built native Gateway through Envoy TLS", () =>
                          verifyPrivateGatewayNativeTls(f),
                        );
                        await step(
                          "chart-selected leaf, actual issuer, native workspace access, renewal and recovery",
                          () => verifyPrivateGatewayCertificate(f, agent),
                        );
                      },
                    ],
                    [
                      selectedCell.scenarios.includes("vault-gateway-startup-credentials")
                        ? "vault-gateway-startup-credentials"
                        : "gateway-startup-credentials",
                      async (agent, step) => {
                        await step(
                          "Source authorization, native Gateway delivery and revision cleanup",
                          () => verifyGatewayStartupCredentials(f, agent, stopQaAgent),
                        );
                      },
                    ],
                    [
                      "git-write",
                      async (agent, step) => {
                        await step(
                          "native repository clone/edit/commit/push to the granted branch and disposal",
                          async () => {
                            assert.ok(repositoryReady, "blocked by repository setup failure");
                            await verifyQaRepository(f, agent);
                          },
                        );
                      },
                    ],
                    [
                      "codex-search-config",
                      async (agent, step) => {
                        const readConfig = async () =>
                          (
                            await f.execRole(agent, "agent", [
                              "node",
                              "-e",
                              "process.stdout.write(require('node:fs').readFileSync(require('node:path').join(process.env.CODEX_HOME,'config.toml'),'utf8'))",
                            ])
                          ).stdout;
                        let baseline;
                        await step(
                          "installed API-key Agent starts without a search declaration",
                          async () => {
                            baseline = await readConfig();
                            assert.equal(
                              baseline.includes("supports_standalone_web_search"),
                              false,
                            );
                            assert.ok(baseline.includes('model_provider = "openai-compatible"'));
                            assert.equal(agent.harnessAuth.method, "credential_source");
                          },
                        );
                        for (const enabled of [false, true]) {
                          await step(
                            `search declaration ${enabled} through supported stop and deploy`,
                            async () => {
                              await stopQaAgent(f, agent);
                              f.configuration.drivers.compute.configuration.runtime.modelProvider.supportsStandaloneWebSearch =
                                enabled;
                              await f.saveInstallation(f.configuration);
                              await f.deployAndWait(agent);
                              const actual = await readConfig();
                              const expected = enabled
                                ? baseline.replace(
                                    "supports_websockets = false\n",
                                    "supports_websockets = false\nsupports_standalone_web_search = true\n",
                                  )
                                : baseline;
                              assert.equal(
                                actual === expected,
                                true,
                                "only the explicit capability declaration changes",
                              );
                            },
                          );
                        }
                        await step(
                          "enabled declaration survives another supported stop and deploy",
                          async () => {
                            const before = await f.pod(agent, "agent");
                            const config = await readConfig();
                            await stopQaAgent(f, agent);
                            await f.deployAndWait(agent);
                            assert.notEqual(
                              (await f.pod(agent, "agent")).metadata.uid,
                              before.metadata.uid,
                            );
                            assert.equal((await readConfig()) === config, true);
                            await f.record("codex-search-config", {
                              agentId: agent.id,
                              revisionId: agent.revision.id,
                              omitted: false,
                              explicitFalse: false,
                              explicitTrue: true,
                              persistedAfterRedeploy: true,
                              proof:
                                "installed user configuration and native startup, not live search",
                            });
                          },
                        );
                      },
                    ],
                    [
                      "git-push-denied",
                      async (agent, step) => {
                        await step(
                          "push outside the granted branch rejected and session disposed",
                          async () => {
                            assert.ok(repositoryReady, "blocked by repository setup failure");
                            await verifyQaRepository(f, agent, "git-push-denied");
                          },
                        );
                      },
                    ],
                  );
                }
                await cellContext.test(
                  "independent agent scenarios",
                  { concurrency },
                  async (workers) => {
                    await Promise.all(
                      scenarios
                        .filter(([name]) => selectedCell.scenarios.includes(name))
                        .map(([name, work]) => runScenario(workers, name, work)),
                    );
                  },
                );
                // Slack changes installation-wide proxy configuration and shares
                // Socket Mode credentials across installations. Join all workers
                // before setup, and disable its consumer before the next cell.
                if (selectedCell.scenarios.includes("slack")) {
                  await runScenario(cellContext, "slack", async (agent, step) => {
                    await step(
                      "single Slack ingress, one threaded reply and native outbound root",
                      () => verifyQaSlack(f, agent),
                    );
                  });
                } else if (preset === "OpenClaw") {
                  cellContext.diagnostic(
                    "Slack and Codex-native approval policy: not applicable to Standard OpenClaw. Linear READ uses its separate OpenShell scenario.",
                  );
                }
              },
            );
          }
        },
      );
    }
    await save();
  },
);
