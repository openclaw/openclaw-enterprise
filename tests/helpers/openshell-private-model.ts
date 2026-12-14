import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { asRecord } from "../../packages/utils/src/objects.ts";
import type { createKubernetesClient } from "./kubernetes-real.ts";

type Fixture = Pick<
  ReturnType<typeof createKubernetesClient>,
  "applyManifest" | "kubectl" | "waitFor" | "resource"
>;

// The caller owns the disposable platform namespace and its cert-manager Issuer.
export async function startPrivateModel({
  namespace,
  issuerName,
  image,
  credential,
  harnessId,
  applyManifest,
  kubectl,
  waitFor,
  resource,
}: Fixture & {
  namespace: string;
  issuerName: string;
  image: string;
  credential: string;
  harnessId: "codex" | "openclaw";
}) {
  const name = `private-model-${harnessId}`;
  const labels = { app: name };
  const metadata = { name, namespace };
  const service = `${name}.${namespace}.svc.cluster.local`;
  const alias = `${name}-alias.${namespace}.svc.cluster.local`;
  const apply = (manifest: object) => applyManifest(JSON.stringify(manifest));

  // Both the IP and Service name reach the same TLS listener. Expose a second
  // working port outside the Template and a closed port for startup failure.
  await apply({
    apiVersion: "v1",
    kind: "Service",
    metadata,
    spec: {
      selector: labels,
      ports: [
        { name: "model", port: 8443 },
        { name: "closed", port: 9443 },
        { name: "unauthorized", port: 10443, targetPort: 8443 },
      ],
    },
  });
  const spec = asRecord(asRecord(await resource("service", name, namespace))?.spec);
  const ip = spec?.clusterIP;
  assert.ok(typeof ip === "string" && isIPv4(ip), "The fixture needs an IPv4 ClusterIP.");

  // This second Service reaches the same healthy server but its name is absent
  // from the certificate, so a DNS or connectivity error cannot prove TLS refusal.
  await apply({
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: name + "-alias", namespace },
    spec: { selector: labels, ports: [{ port: 8443 }] },
  });
  await apply({
    apiVersion: "cert-manager.io/v1",
    kind: "Certificate",
    metadata,
    spec: {
      secretName: name,
      dnsNames: [service],
      ipAddresses: [ip],
      issuerRef: { name: issuerName, kind: "Issuer" },
    },
  });

  const salt = randomBytes(16);
  const digest = scryptSync(credential, salt, 32).toString("hex");
  await apply({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata,
    data: {
      "endpoint.mjs": await readFile(
        new URL("../fixtures/runtime-model-probe-endpoint.mjs", import.meta.url),
        "utf8",
      ),
    },
  });
  await apply({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { ...metadata, labels },
    spec: {
      automountServiceAccountToken: false,
      restartPolicy: "Never",
      containers: [
        {
          name: "model",
          image,
          imagePullPolicy: "IfNotPresent",
          command: ["node", "/fixture/endpoint.mjs"],
          env: [
            { name: "PROBE_ENDPOINT_HOST", value: "0.0.0.0" },
            { name: "PROBE_PRIVATE_MODEL_HARNESS", value: harnessId },
            { name: "PROBE_ENDPOINT_CREDENTIAL_SALT", value: salt.toString("hex") },
            {
              name: "PROBE_ENDPOINT_CREDENTIAL_HASHES",
              value: JSON.stringify({ "private-model": digest }),
            },
          ],
          volumeMounts: [{ name: "fixture", mountPath: "/fixture", readOnly: true }],
          readinessProbe: { tcpSocket: { port: 8443 } },
        },
      ],
      volumes: [
        {
          name: "fixture",
          projected: {
            sources: [
              { configMap: { name } },
              {
                secret: {
                  name,
                  items: [
                    { key: "tls.crt", path: "cert.pem" },
                    { key: "tls.key", path: "key.pem" },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  });
  await waitFor("private model HTTPS listener", async () => {
    const pod = asRecord(await resource("pod", name, namespace));
    const conditions = asRecord(pod?.status)?.conditions;
    return (
      Array.isArray(conditions) &&
      conditions.some(({ type, status }) => type === "Ready" && status === "True")
    );
  });

  async function observations() {
    const logs = await kubectl("logs", "pod/" + name, "-n", namespace);
    return logs
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  async function checkedRequests() {
    const events = await observations();
    for (const event of events) {
      if (event.event === "private-request") {
        assert.ok(
          event.host === ip + ":8443" || event.host === service + ":8443",
          "No request should reach an unapproved destination or TLS alias.",
        );
        assert.equal(event.approvedRoute, true, "Only POST /v1/responses should reach the model.");
        assert.equal(event.authenticated, true, "Expected the enrolled Bearer key at the model.");
      }
    }
    return events;
  }
  return {
    serviceUrl: `https://${service}:8443/v1`,
    ipUrl: `https://${ip}:8443/v1`,
    unauthorizedUrl: `https://${ip}:10443/v1`,
    untrustedUrl: `https://${alias}:8443/v1`,
    unreachableUrl: `https://${service}:9443/v1`,
    prompt: "OCE_PRIVATE_TOOL",
    async assertNoInjection() {
      await checkedRequests();
    },
    async assertToolRoundTrip(baseUrl: string) {
      const host = new URL(baseUrl).host;
      const events = (await checkedRequests()).filter((event) => event.host === host);
      const call = events.findLast((event) => event.event === "private-call");
      assert.ok(call, `Model received no tool turn at ${host}.`);
      assert.ok(
        events.some((event) => event.event === "private-result" && event.callId === call.callId),
        `Missing tool output at ${host}.`,
      );
    },
    async assertRejectedCertificate() {
      assert.ok(
        (await checkedRequests()).some(
          (event) => event.event === "tls-error" && event.servername === alias,
        ),
        "Expected a failed TLS handshake for the name missing from the certificate.",
      );
    },
  };
}
