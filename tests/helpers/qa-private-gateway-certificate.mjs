import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { captureQaCertificateWorkspace } from "./qa-certificate-workspace.ts";
import { registerQaSecret } from "./qa-secrets.ts";
import { renewQaCertificateInPlace } from "./qa-certificate-renewal.mjs";
import {
  createCertificateReferenceOwner,
  withCertificateRecovery,
} from "./qa-certificate-reference.mjs";

export async function verifyPrivateGatewayCertificate(f, agent) {
  const { installedQaGatewayRouting } = await import("./qa-installation.mjs");
  const { parseProductionChart } = await import("./production-chart.ts");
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
  assert.equal(original.spec.secretName, name);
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
  assert.ok(originalSecret.metadata.uid);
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
  const leafName = `qa-private-leaf-${randomUUID()}`;
  const reference = createCertificateReferenceOwner(gateway, {
    read: () => f.resource("gateway", routing.gatewayName, namespace),
    patch: (patch) =>
      f.kubectl(
        "-n",
        namespace,
        "patch",
        "gateway",
        routing.gatewayName,
        "--type=json",
        "-p",
        JSON.stringify(patch),
      ),
  });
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
  const assertQualificationAbsent = async (kind, resourceName = qualificationName) => {
    const found = await f.kubectl(
      "-n",
      namespace,
      "get",
      kind,
      resourceName,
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
  const waitForLeaf = (resourceName, previous, profile, signingCa) =>
    f.waitFor("private Gateway issued and served certificate", async () => {
      try {
        const certificate = await f.resource("certificate", resourceName, namespace);
        if (!ready(certificate)) {
          return undefined;
        }
        const leaf = await publicCertificate(certificate.spec.secretName);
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
  let current = originalLeaf;
  let renewed;
  let renewal;
  let qualificationCa;
  let recovered = false;
  let ownsQualification = false;
  let recovery;
  const recover = () => (recovery ??= restoreOriginal());
  async function restoreOriginal() {
    try {
      assert.equal(
        (await f.resource("certificate", name, namespace)).metadata.uid,
        original.metadata.uid,
      );
      await reference.restore();
      await waitForLeaf(name, undefined, false, ca);
      await f.waitFor(
        "authentic original private Gateway certificate served",
        async () => (await servedCertificate()).fingerprint256 === originalLeaf.fingerprint256,
      );
      const restoredSecret = JSON.parse(
        await privateKubectl(["get", "secret", name, "-o", "json"]),
      );
      assert.equal(restoredSecret.metadata.uid, originalSecret.metadata.uid);
      assert.equal(restoredSecret.type, originalSecret.type);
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
        for (const [kind, resourceName] of [
          ["certificate", leafName],
          ["secret", leafName],
          ["issuer", qualificationName],
          ["certificate", qualificationName],
          ["secret", qualificationName],
        ]) {
          await f.kubectl("-n", namespace, "delete", kind, resourceName, "--ignore-not-found=true");
          await assertQualificationAbsent(kind, resourceName);
        }
      }
      recovered = true;
    } catch (error) {
      f.retained = true;
      throw error;
    }
  }
  f.resources.after(recover);
  await withCertificateRecovery(async () => {
    for (const kind of ["issuer", "certificate", "secret"]) {
      await assertQualificationAbsent(kind);
    }
    for (const kind of ["certificate", "secret"]) {
      await assertQualificationAbsent(kind, leafName);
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
      `gatewayRouting.private.tlsSecretName=${leafName}`,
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
    const objects = await parseProductionChart(rendered);
    const leaf = objects.find(
      (object) => object?.kind === "Certificate" && object.metadata?.name === leafName,
    );
    const selectedGateway = objects.find(
      (object) => object?.kind === "Gateway" && object.metadata?.name === routing.gatewayName,
    );
    assert.ok(leaf, "The actual chart must produce the selected private Certificate");
    assert.deepEqual(leaf.spec.issuerRef, qualificationRef);
    assert.equal(leaf.spec.secretName, leafName);
    assert.deepEqual(leaf.spec.dnsNames, original.spec.dnsNames);
    // Apply only the real chart's leaf. The automatic root and both public
    // trust consumers remain unchanged; no signing key is read.
    await f.apply(leaf);
    await waitForReady("certificate", leafName);
    await reference.select(selectedGateway, leafName);
    current = await waitForLeaf(leafName, current, true, qualificationCa);
    await assertWorkspaceUnchanged();
    renewal = await renewQaCertificateInPlace({
      name: leafName,
      readCertificate: () => f.resource("certificate", leafName, namespace),
      readSecretUid: () =>
        f.kubectl("-n", namespace, "get", "secret", leafName, "-o", "jsonpath={.metadata.uid}"),
      patchStatus: (patch) =>
        f.kubectl(
          "-n",
          namespace,
          "patch",
          "certificate",
          leafName,
          "--subresource=status",
          "--type=json",
          "-p",
          JSON.stringify(patch),
        ),
      readLeaf: () => publicCertificate(leafName),
      servedCertificate,
      waitFor: (description, check) => f.waitFor(description, check),
      verifyNativeAccess: assertWorkspaceUnchanged,
    });
    renewed = await waitForLeaf(leafName, current, true, qualificationCa);
    assert.equal(renewed.fingerprint256, renewal.leaf.fingerprint256);
    current = renewed;
    await assertWorkspaceUnchanged();
  }, recover);
  await assertWorkspaceUnchanged();
  assert.equal(
    (await publicCertificate(issuer.spec.ca.secretName)).fingerprint256,
    ca.fingerprint256,
  );
  await f.record("private-gateway-certificate", {
    agentId: agent.id,
    originalSerial: originalLeaf.serialNumber,
    renewedSerial: renewed?.serialNumber,
    renewalSecretUid: renewal?.secretUid,
    renewalOriginalRevision: renewal?.originalRevision,
    renewalRevision: renewal?.revision,
    renewalOriginalSerial: renewal?.originalSerial,
    renewalPreservedSecret: true,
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
