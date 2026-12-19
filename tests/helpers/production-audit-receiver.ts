import assert from "node:assert/strict";
import { hash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { selfSigned } from "./certificates.ts";
import { inlineProbeCommand } from "./kubernetes-real.ts";

type AuditFixture = {
  directory: string;
  monitoring: string;
  image: string;
  secret: () => string;
  createSecret: (name: string, data: Record<string, string>, namespace?: string) => Promise<string>;
  apply: (resource: object) => Promise<string>;
  metadata: (name: string, namespace: string, labels?: Record<string, string>) => object;
  kubectl: (...args: string[]) => Promise<string>;
};

// The parent fixture owns both Namespaces and the temporary certificate directory
// before this runs. Use only the existing in-cluster Worker egress and imported Node image.
export async function installAuditReceiver(f: AuditFixture) {
  const name = "audit-receiver";
  const host = `${name}.${f.monitoring}.svc.cluster.local`;
  const { cert, key } = await selfSigned(f.directory, {
    name,
    commonName: host,
    subjectAltName: `DNS:${host}`,
  });
  const endpoint = `https://${host}:4318/v1/logs`;
  const certSha256 = hash("sha256", new X509Certificate(cert).raw);
  const otlpExport = {
    enabled: true,
    endpoint,
    certSha256,
    tokenSecretName: "audit-export-token",
    tokenSecretKey: "receiver.token",
    caSecretName: "audit-export-trust",
    caSecretKey: "receiver.pem",
  };
  const first = f.secret();
  const second = f.secret();
  const project = (value: string) =>
    f.createSecret(otlpExport.tokenSecretName, { [otlpExport.tokenSecretKey]: value });
  await project(first);
  await f.createSecret(otlpExport.caSecretName, { [otlpExport.caSecretKey]: cert });
  // Keep the TLS private key in the monitoring Namespace. The receiver needs
  // only verifiers for two opaque token generations, not the tokens themselves.
  await f.createSecret(
    name,
    {
      "tls.crt": cert,
      "tls.key": key,
      first: hash("sha256", `Bearer ${first}`),
      second: hash("sha256", `Bearer ${second}`),
    },
    f.monitoring,
  );
  const labels = { app: name };
  const source = await readFile(
    new URL("../fixtures/audit-otlp-receiver.ts", import.meta.url),
    "utf8",
  );
  await f.apply({
    apiVersion: "v1",
    kind: "Pod",
    metadata: f.metadata(name, f.monitoring, labels),
    spec: {
      automountServiceAccountToken: false,
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 1,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name,
          image: f.image,
          imagePullPolicy: "Never",
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          command: inlineProbeCommand(source, "/receiver", "0.0.0.0", 4318),
          readinessProbe: { tcpSocket: { port: 4318 }, periodSeconds: 1 },
          resources: {
            requests: { cpu: "10m", memory: "32Mi" },
            limits: { cpu: "500m", memory: "128Mi" },
          },
          volumeMounts: [{ name, mountPath: "/receiver", readOnly: true }],
        },
      ],
      volumes: [{ name, secret: { secretName: name, defaultMode: 0o440 } }],
    },
  });
  await f.apply({
    apiVersion: "v1",
    kind: "Service",
    metadata: f.metadata(name, f.monitoring),
    spec: { selector: labels, ports: [{ port: 4318 }] },
  });
  await f.kubectl(
    "-n",
    f.monitoring,
    "wait",
    "--for=condition=Ready",
    `pod/${name}`,
    "--timeout=180s",
  );
  return {
    name,
    values: { enabled: true, otlpExport },
    destination: hash("sha256", `${endpoint}\n${certSha256}`),
    rotate: () => project(second),
    async receipts() {
      const logs = await f.kubectl("-n", f.monitoring, "logs", name);
      return logs
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const match = /^200 ([12]) ([0-9a-f]{64})$/.exec(line);
          assert.ok(match, "The audit receiver rejected a request or emitted an invalid receipt");
          return { generation: Number(match[1]), eventHash: match[2] };
        });
    },
  };
}
