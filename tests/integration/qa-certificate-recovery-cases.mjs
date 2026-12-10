import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import test from "node:test";
import { createResourceScope } from "../fixtures/repository-credentials/resources.ts";
import {
  createCertificateReferenceOwner,
  withCertificateRecovery,
} from "../helpers/qa-certificate-reference.mjs";
import { verifyPrivateGatewayCertificate } from "../helpers/qa-private-gateway-certificate.mjs";
import { parseProductionChart } from "../helpers/production-chart.ts";
import { gatewayRoutingValues, render } from "../helpers/production-chart-network-fixture.ts";

const gateway = () => ({
  metadata: {
    name: "private-gateway",
    namespace: "platform",
    uid: "gateway-uid",
    resourceVersion: "1",
  },
  spec: {
    listeners: [
      {
        name: "https",
        port: 443,
        protocol: "HTTPS",
        tls: {
          mode: "Terminate",
          certificateRefs: [{ group: "", kind: "Secret", name: "original-tls" }],
        },
      },
      { name: "http", port: 80, protocol: "HTTP" },
    ],
  },
});

function referenceFixture(initial = gateway()) {
  let current = structuredClone(initial);
  const patches = [];
  let rejectResponse = false;
  const owner = createCertificateReferenceOwner(initial, {
    read: async () => structuredClone(current),
    async patch(operations) {
      // Apply the actual JSON Patch preconditions against the independently held
      // API object. An intervening writer must cause a conflict before mutation.
      const expected = [
        current.metadata.uid,
        current.metadata.resourceVersion,
        current.spec.listeners,
      ];
      assert.deepEqual(
        operations.slice(0, 3).map(({ op, value }) => [op, value]),
        expected.map((value) => ["test", value]),
      );
      assert.deepEqual(
        operations.slice(0, 3).map(({ path }) => path),
        ["/metadata/uid", "/metadata/resourceVersion", "/spec/listeners"],
      );
      assert.equal(operations.length, 4);
      const replacement = operations[3];
      assert.equal(replacement.op, "replace");
      assert.equal(replacement.path, "/spec/listeners/0/tls/certificateRefs");
      current.spec.listeners[0].tls.certificateRefs = structuredClone(replacement.value);
      current.metadata.resourceVersion = String(Number(current.metadata.resourceVersion) + 1);
      patches.push(structuredClone(operations));
      if (rejectResponse) {
        throw new Error("response lost after applied patch");
      }
    },
  });
  return {
    owner,
    patches,
    read: () => structuredClone(current),
    change: (fn) => fn(current),
    loseResponse: (value) => {
      rejectResponse = value;
    },
  };
}

function selected(original = gateway()) {
  const value = structuredClone(original);
  value.spec.listeners[0].tls.certificateRefs[0].name = "temporary-tls";
  return value;
}

export function registerQaCertificateRecoveryCases() {
  test("certificate reference restores exact Gateway listeners without changing certificate objects", async () => {
    const f = referenceFixture();
    await f.owner.select(selected(), "temporary-tls");
    assert.deepEqual(f.read().spec, selected().spec);
    await f.owner.restore();
    await f.owner.restore();
    assert.deepEqual(f.read().spec, gateway().spec);
    assert.equal(f.patches.length, 2);
  });

  test("certificate reference refuses a replaced Gateway, unrelated edits, and another selection", async () => {
    for (const change of [
      (g) => {
        g.metadata.uid = "replacement";
      },
      (g) => {
        g.spec.listeners[1].port = 8080;
      },
    ]) {
      const f = referenceFixture();
      await f.owner.select(selected(), "temporary-tls");
      f.change(change);
      const before = f.read();
      await assert.rejects(f.owner.restore(), /Gateway/);
      assert.deepEqual(f.read(), before);
      assert.equal(f.patches.length, 1);
    }
    const f = referenceFixture();
    const invalid = selected();
    invalid.spec.listeners[1].port = 8080;
    await assert.rejects(f.owner.select(invalid, "temporary-tls"), /unrelated Gateway/);
    assert.equal(f.patches.length, 0);
    await f.owner.select(selected(), "temporary-tls");
    await assert.rejects(f.owner.select(selected(), "temporary-tls"), /already attempted/);
  });

  test("certificate reference reconciles an applied patch whose response was lost", async () => {
    const f = referenceFixture();
    f.loseResponse(true);
    await assert.rejects(f.owner.select(selected(), "temporary-tls"), /response lost/);
    f.loseResponse(false);
    await f.owner.restore();
    assert.deepEqual(f.read().spec, gateway().spec);
  });

  test("real chart selects a disposable leaf and retains every unrelated Gateway listener", async () => {
    const before = await parseProductionChart((await render(gatewayRoutingValues)).stdout);
    const original = before.find((object) => object.kind === "Gateway");
    const root = before.find(
      (object) => object.kind === "Certificate" && object.spec.isCA === true,
    );
    const after = await parseProductionChart(
      (
        await render({
          ...gatewayRoutingValues,
          "gatewayRouting.private.tlsSecretName": "temporary-tls",
          "gatewayRouting.private.issuerRef.name": "temporary-issuer",
          "gatewayRouting.private.issuerRef.kind": "Issuer",
          "gatewayRouting.private.caSecretName": root.spec.secretName,
          "gatewayRouting.private.caSecretKey": "tls.crt",
          "gatewayRouting.private.certificateProfile": "ecdsa-p384-sha384-v1",
        })
      ).stdout,
    );
    const leaf = after.find(
      (object) => object.kind === "Certificate" && object.metadata.name === "temporary-tls",
    );
    assert.equal(leaf.spec.secretName, "temporary-tls");
    assert.equal(leaf.spec.issuerRef.name, "temporary-issuer");
    const desired = after.find(
      (object) => object.kind === "Gateway" && object.metadata.name === original.metadata.name,
    );
    const f = referenceFixture({
      ...original,
      metadata: { ...original.metadata, uid: "gateway-uid", resourceVersion: "1" },
    });
    await f.owner.select(desired, "temporary-tls");
    await f.owner.restore();
    assert.deepEqual(f.read().spec, original.spec);
  });

  test("certificate recovery preserves primary, recovery, and primitive failures", async () => {
    const primary = new Error("issuance failed");
    const recovery = new Error("restoration failed");
    await assert.rejects(
      withCertificateRecovery(
        async () => {
          throw primary;
        },
        async () => {
          throw recovery;
        },
      ),
      (error) =>
        error instanceof AggregateError &&
        error.cause === primary &&
        error.errors[0] === primary &&
        error.errors[1] === recovery,
    );
    await assert.rejects(
      withCertificateRecovery(
        async () => {
          throw primary;
        },
        async () => {},
      ),
      (error) => error === primary,
    );
    await assert.rejects(
      withCertificateRecovery(
        async () => {},
        async () => {
          throw recovery;
        },
      ),
      (error) => error === recovery,
    );
    await assert.rejects(
      withCertificateRecovery(
        async () => {
          throw undefined;
        },
        async () => {
          throw recovery;
        },
      ),
      (error) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] === undefined,
    );
  });

  test("certificate scenario preserves its primary failure and does not retry failed fixture recovery", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "certificate-recovery-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      join(directory, "helm-values.json"),
      JSON.stringify({ gatewayRouting: { private: { tlsMode: "cert-manager" } } }),
    );
    // Real public X.509 bytes from Node's maintained trust store; no private key,
    // cert-manager, cluster, credential, or hosted runtime is exercised here.
    const ca = rootCertificates
      .map((pem) => new X509Certificate(pem))
      .find((cert) => cert.ca && cert.verify(cert.publicKey));
    assert.ok(ca);
    const primary = new Error("initial issuer observation failed");
    const recovery = new Error("original served certificate unavailable");
    let recoveryCalls = 0;
    const resources = createResourceScope();
    const original = {
      apiVersion: "cert-manager.io/v1",
      kind: "Certificate",
      metadata: { name: "original-tls", uid: "certificate-uid" },
      spec: {
        secretName: "original-tls",
        dnsNames: ["gateway.example.test"],
        issuerRef: { name: "root-issuer" },
      },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    };
    const f = {
      controlPlane: "kubernetes",
      state: { platformNamespace: "platform" },
      stateDirectory: directory,
      cluster: "unit",
      resources,
      async api(_method, path) {
        return path === "/installation/driver-configurations"
          ? {
              configurations: [
                {
                  capability: "compute",
                  startupConfiguration: { gatewayRouting: { gatewayName: "private-gateway" } },
                },
              ],
            }
          : { name: "AGENTS.md", content: "original\n" };
      },
      async resource(kind, name) {
        if (kind === "gateway") {
          return gateway();
        }
        if (kind === "issuer") {
          return { metadata: { uid: "issuer-uid" }, spec: { ca: { secretName: "root-ca" } } };
        }
        if (name === "root-ca") {
          return { metadata: { uid: "root-uid" }, spec: { isCA: true } };
        }
        return structuredClone(original);
      },
      async run(command, args) {
        assert.equal(command, "kubectl");
        assert.ok(args.includes("original-tls"));
        return JSON.stringify({
          type: "kubernetes.io/tls",
          metadata: { uid: "secret-uid" },
          data: { "tls.key": Buffer.from("unit-test-placeholder").toString("base64") },
        });
      },
      async kubectl(...args) {
        if (args.includes("jsonpath={.metadata.uid} {.metadata.resourceVersion}")) {
          return "root-secret-uid 1";
        }
        if (args.includes("jsonpath={.data.tls\\.crt}")) {
          return ca.raw.toString("base64");
        }
        throw primary;
      },
      async waitFor() {
        recoveryCalls += 1;
        throw recovery;
      },
    };
    await assert.rejects(
      verifyPrivateGatewayCertificate(f, { id: "agent", namespaceId: "namespace" }),
      (error) =>
        error instanceof AggregateError &&
        error.cause === primary &&
        error.errors[0] === primary &&
        error.errors[1] === recovery,
    );
    assert.equal(f.retained, true);
    await assert.rejects(
      resources.close(),
      (error) => error instanceof AggregateError && error.errors[0] === recovery,
    );
    assert.equal(recoveryCalls, 1);
  });
}
