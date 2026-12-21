import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { isIP } from "node:net";

// The kubelet supplies the in-cluster API endpoint. Refuse missing or malformed
// values rather than allowing the HTTPS client to fall back to localhost.
const hostname = process.env.KUBERNETES_SERVICE_HOST;
const portValue = process.env.KUBERNETES_SERVICE_PORT_HTTPS;
const port = Number(portValue);
const validDnsName =
  hostname &&
  hostname.length <= 253 &&
  hostname
    .replace(/\.$/, "")
    .split(".")
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
if (
  !hostname ||
  (!isIP(hostname) && !validDnsName) ||
  !portValue ||
  !/^\d+$/.test(portValue) ||
  !Number.isSafeInteger(port) ||
  port < 1 ||
  port > 65535
) {
  throw new Error("Invalid in-cluster Kubernetes API endpoint");
}

// Kubernetes projects the credential and trust bundle for API authentication.
// Send the token only to the kubelet-selected, CA-verified API endpoint.
// The chart also limits egress to the configured API CIDRs and port.
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const token = readFileSync(serviceAccount + "/token", "utf8").trim();
const ca = readFileSync(serviceAccount + "/ca.crt");
const ownNamespace = readFileSync(serviceAccount + "/namespace", "utf8").trim();
const bindings = JSON.parse(process.env.OCC_TENANT_BINDINGS);
const membership = process.env.OCC_GATEWAY_MEMBERSHIP;
const policy = process.env.OCC_BINDING_POLICY;

async function api(path, { method = "GET", body, contentType = "application/json" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname,
        port,
        ca,
        rejectUnauthorized: true,
        path,
        method,
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
          "Content-Type": contentType,
        },
        signal: AbortSignal.timeout(10_000),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function eligible(namespace) {
  const { name, labels = {}, annotations = {}, deletionTimestamp } = namespace.metadata;
  const id = annotations["openclaw.dev/namespace-id"];
  if (!/^ns_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id ?? "")) {
    return false;
  }
  const expectedName = "oce-" + createHash("sha256").update(id).digest("hex").slice(0, 15);
  return (
    name === expectedName &&
    namespace.status?.phase === "Active" &&
    deletionTimestamp === undefined &&
    !Object.hasOwn(annotations, "openclaw.dev/namespace-lifecycle") &&
    labels["app.kubernetes.io/managed-by"] === "openclaw-enterprise" &&
    labels["openclaw.dev/namespace"] === id &&
    labels["openclaw.dev/gateway-namespace"] === id &&
    labels["openclaw-enterprise.io/gateway"] === membership
  );
}

function bindingObject(namespace, binding) {
  return {
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: { name: binding.name, namespace },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: binding.role },
    subjects: [{ kind: "ServiceAccount", name: binding.account, namespace: ownNamespace }],
  };
}

function bindingPath(namespace) {
  return "/apis/rbac.authorization.k8s.io/v1/namespaces/" + namespace + "/rolebindings";
}

// Do not write bindings until the API server has activated the admission guard.
const probe = bindingObject(ownNamespace, bindings[0]);
probe.metadata.name = process.env.OCC_BINDING_ADMISSION_PROBE;
const denied = await api(bindingPath(ownNamespace) + "?dryRun=All", {
  method: "POST",
  body: probe,
});
if (
  ![403, 422].includes(denied.status) ||
  !denied.data.message?.includes("ValidatingAdmissionPolicy '" + policy + "'")
) {
  throw new Error("Tenant RoleBinding admission guard did not deny the dry-run probe");
}

const selector = [
  "app.kubernetes.io/managed-by=openclaw-enterprise",
  "openclaw.dev/namespace",
  "openclaw-enterprise.io/gateway=" + membership,
].join(",");
const query = new URLSearchParams({ labelSelector: selector, limit: "200" });
// Finish paging before making grants so slow binding requests do not expire the
// Namespace list continuation token. Admission checks ownership again on writes.
const namespaces = [];
do {
  const page = await api("/api/v1/namespaces?" + query);
  if (page.status !== 200) {
    throw new Error("Kubernetes Namespace list failed: HTTP " + page.status);
  }
  for (const namespace of page.data.items) {
    if (eligible(namespace)) {
      namespaces.push(namespace.metadata.name);
    }
  }
  query.set("continue", page.data.metadata.continue ?? "");
} while (query.get("continue"));

async function ensureBinding(namespace, binding) {
  const path = bindingPath(namespace) + "/" + binding.name;
  const desired = bindingObject(namespace, binding);
  const current = await api(path);
  if (current.status === 200) {
    if (current.data.metadata.deletionTimestamp) {
      throw new Error("RoleBinding is terminating");
    }
    const { roleRef, subjects } = current.data;
    const subject = subjects?.[0];
    if (
      roleRef.apiGroup === desired.roleRef.apiGroup &&
      roleRef.kind === desired.roleRef.kind &&
      roleRef.name === desired.roleRef.name &&
      subjects?.length === 1 &&
      subject.kind === "ServiceAccount" &&
      !subject.apiGroup &&
      subject.name === binding.account &&
      subject.namespace === ownNamespace
    ) {
      return;
    }
  } else if (current.status !== 404) {
    throw new Error("reading RoleBinding: HTTP " + current.status);
  }
  const result = await api(path + "?fieldManager=occ-tenant-bindings", {
    method: "PATCH",
    contentType: "application/apply-patch+yaml",
    body: desired,
  });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error("applying RoleBinding: HTTP " + result.status);
  }
}

// Each run visits the full list. CronJob concurrency control prevents overlap,
// and each request has its own timeout so a failed namespace cannot stall the run.
for (const namespace of namespaces) {
  for (const binding of bindings) {
    try {
      await ensureBinding(namespace, binding);
    } catch (error) {
      console.error(`Tenant binding failed: ${namespace}/${binding.name}: ${error.message}`);
      process.exitCode = 1;
      // The Worker grant follows both API grants for this namespace.
      break;
    }
  }
}
