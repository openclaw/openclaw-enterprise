import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { registerQaSecret } from "./qa-secrets.ts";

/** A disposable Vault in the QA cluster; only API and Worker receive its login identity. */
export async function prepareQaVault(f) {
  assert.equal(f.controlPlane, "kubernetes");
  const namespace = f.state.platformNamespace;
  const name = "qa-vault";
  const host = `${name}.${namespace}.svc`;
  const root = randomUUID();
  registerQaSecret(root);
  const metadata = { name, namespace };
  const policy =
    'path "oce/config" { capabilities = ["read"] }\npath "oce/metadata/qa/*" { capabilities = ["read"] }\npath "oce/data/qa/*" { capabilities = ["read", "create", "update"] }';
  await f.apply({ apiVersion: "v1", kind: "ServiceAccount", metadata });
  await f.apply({
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "ClusterRoleBinding",
    metadata: { name: `qa-vault-${f.suffix}` },
    roleRef: {
      apiGroup: "rbac.authorization.k8s.io",
      kind: "ClusterRole",
      name: "system:auth-delegator",
    },
    subjects: [{ kind: "ServiceAccount", name, namespace }],
  });
  await f.apply({ apiVersion: "v1", kind: "Secret", metadata, stringData: { token: root } });
  await f.apply({ apiVersion: "v1", kind: "ConfigMap", metadata, data: { "policy.hcl": policy } });
  await f.apply({
    apiVersion: "v1",
    kind: "Service",
    metadata,
    spec: {
      selector: { "app.kubernetes.io/name": name },
      ports: [{ port: 8200, targetPort: 8200 }],
    },
  });
  await f.apply({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata,
    spec: {
      podSelector: { matchLabels: { "app.kubernetes.io/name": name } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          from: [
            { podSelector: { matchLabels: { "app.kubernetes.io/name": "openclaw-enterprise" } } },
          ],
          ports: [{ protocol: "TCP", port: 8200 }],
        },
      ],
      egress: [{}],
    },
  });
  await f.apply({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { ...metadata, labels: { "app.kubernetes.io/name": name } },
    spec: {
      serviceAccountName: name,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 100,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name,
          image:
            "hashicorp/vault:1.21.0@sha256:62dd55c9ccbdc0af0a9269e87481a64650258907434d5ddb5e795e2eb2ac5780",
          command: ["vault"],
          args: [
            "server",
            "-dev",
            "-dev-tls",
            "-dev-no-store-token",
            "-dev-tls-cert-dir=/vault/tls",
            `-dev-tls-san=${host}`,
            "-dev-listen-address=0.0.0.0:8200",
          ],
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "100m", memory: "128Mi" },
            limits: { cpu: "1", memory: "512Mi" },
          },
          env: [
            ...["VAULT_DEV_ROOT_TOKEN_ID", "VAULT_TOKEN"].map((name) => ({
              name,
              valueFrom: { secretKeyRef: { name: "qa-vault", key: "token" } },
            })),
            { name: "VAULT_ADDR", value: "https://127.0.0.1:8200" },
            { name: "VAULT_CACERT", value: "/vault/tls/vault-ca.pem" },
          ],
          volumeMounts: [
            { name: "tls", mountPath: "/vault/tls" },
            { name: "tmp", mountPath: "/tmp" },
            { name: "setup", mountPath: "/setup", readOnly: true },
          ],
          readinessProbe: { exec: { command: ["vault", "status"] }, periodSeconds: 2 },
        },
      ],
      volumes: [
        { name: "tls", emptyDir: { medium: "Memory", sizeLimit: "4Mi" } },
        { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "4Mi" } },
        { name: "setup", configMap: { name } },
      ],
    },
  });
  await f.kubectl(
    "-n",
    namespace,
    "wait",
    "--for=condition=Ready",
    `pod/${name}`,
    "--timeout=180s",
  );
  const vault = (...args) => f.kubectl("-n", namespace, "exec", name, "--", "vault", ...args);
  await vault("secrets", "enable", "-path=oce", "kv-v2");
  await vault(
    "write",
    "oce/config",
    "cas_required=true",
    "max_versions=1",
    "delete_version_after=0s",
  );
  await vault("auth", "enable", "kubernetes");
  await vault(
    "write",
    "auth/kubernetes/config",
    "kubernetes_host=https://kubernetes.default.svc:443",
  );
  await vault("policy", "write", "oce", "/setup/policy.hcl");
  await vault(
    "write",
    "auth/kubernetes/role/controller",
    "bound_service_account_names=openclaw-enterprise-api,openclaw-enterprise-worker",
    `bound_service_account_namespaces=${namespace}`,
    "audience=vault",
    "token_policies=oce",
    "token_ttl=60s",
  );
  const ca = await f.kubectl("-n", namespace, "exec", name, "--", "cat", "/vault/tls/vault-ca.pem");
  await f.apply({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "qa-vault-ca", namespace },
    data: { "ca.crt": ca },
  });
  const values = JSON.parse(await readFile(join(f.stateDirectory, "helm-values.json"), "utf8"));
  values.vaultPrivateStore = { enabled: true, audience: "vault", caConfigMapName: "qa-vault-ca" };
  const valuesPath = await f.write("vault-helm-values.json", values);
  await f.run("helm", [
    "upgrade",
    "openclaw-enterprise",
    "deploy/helm/openclaw-enterprise",
    "--namespace",
    namespace,
    "--kubeconfig",
    join(f.stateDirectory, "kubeconfig"),
    "--kube-context",
    `k3d-${f.cluster}`,
    "-f",
    valuesPath,
    "--wait",
    "--timeout=300s",
  ]);
  f.configuration.drivers.token_service = {
    id: "occ",
    configuration: {
      privateStore: {
        id: "vault-kv-v2",
        configuration: {
          origin: `https://${host}:8200`,
          caFile: "/etc/openclaw/vault/ca.crt",
          mount: "oce",
          prefix: "qa",
          authentication: {
            mount: "kubernetes",
            role: "controller",
            audience: "vault",
            jwtFile: "/var/run/secrets/vault/token",
          },
        },
      },
    },
  };
  // The caller saves this configuration with the existing QA catalog setup before creating Sources.
  await f.record("vault-private-store", {
    image: "hashicorp/vault:1.21.0",
    authentication: "kubernetes",
    publicSecrets: "kubernetes",
  });
}
