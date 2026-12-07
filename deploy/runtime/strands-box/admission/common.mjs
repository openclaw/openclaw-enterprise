// Shared constants, validation, and hardened Unix-socket API helpers for stock Box admission tools.
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import http from "node:http";
import { dirname, isAbsolute } from "node:path";

export const PSA_PREFIX = "pod-security.kubernetes.io/";
export const RUNTIME_CLASS_NAME = "oce-strands-box";
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const SERVICE_ACCOUNT_RE = /^system:serviceaccount:[a-z0-9-]+:[a-z0-9.-]+$/;
export const GATEWAY_MEMBERSHIP_RE = /^[a-f0-9]{12}$/;
export const LABEL_VALUE_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,61}[a-zA-Z0-9])?$/;
export const EVALUATION_ERROR_RE = /evaluation error|failed to evaluate|failed expression/i;

export const STOCK_RULE_MESSAGES = Object.freeze({
  privateNamespaces: "Box requires private namespaces and no ephemeral containers",
  unprivileged: "Box requires unprivileged containers",
  profiles: "Only the approved Box workload may unmask procfs",
  creator: "Box requires the approved tenant, Pod creator and image",
  siblings: "Box siblings must retain Restricted defaults",
  launcher: "Box requires the stock launcher and exactly one delivery mode",
  volumes: "Volumes must leave the Box executable and system files intact",
  staged: "Staged Box requires private revision material and release projections",
  target: "Exact active managed tenant and pinned v1.36 PSA labels required",
  alternateClass: "No alternate class, ephemeral containers or resize in the stock tenant",
  placement:
    "Stock creation requires live Baseline, the pinned creator and the protected node pool",
  legacyAnnotations: "No legacy security profile annotations",
  ordinaryIsolation: "Ordinary Pods must use approved Linux isolation and RuntimeDefault profiles",
  ordinaryVolumes: "Ordinary Pods require restricted volumes",
  ordinaryNonRoot: "Ordinary Pods must run as non-root",
  ordinaryPrivilege: "Ordinary Pods must drop capabilities, deny escalation and keep proc masks",
  scheduling: "Only the trusted scheduler may bind, without legacy security annotations",
  tenant: "Keep the managed tenant pinned and reserve PSA transitions for its operator",
});

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasExactStringFields(value, keys) {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => typeof value[key] === "string" && value[key].length > 0)
  );
}

export function managedNamespaceName(namespaceId) {
  return `oce-${createHash("sha256").update(namespaceId).digest("hex").slice(0, 15)}`;
}

export function isNodeRestrictionKey(key) {
  if (typeof key !== "string") {
    return false;
  }
  const slash = key.indexOf("/");
  if (slash <= 0 || key.indexOf("/", slash + 1) !== -1) {
    return false;
  }
  const prefix = key.slice(0, slash);
  const name = key.slice(slash + 1);
  if (!LABEL_VALUE_RE.test(name) || prefix.length > 253) {
    return false;
  }
  if (prefix === "node-restriction.kubernetes.io") {
    return true;
  }
  const suffix = ".node-restriction.kubernetes.io";
  if (!prefix.endsWith(suffix)) {
    return false;
  }
  return prefix
    .slice(0, -suffix.length)
    .split(".")
    .every((label) => DNS_LABEL_RE.test(label));
}

export function parseJsonObject(raw, errorMessage) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(errorMessage);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(errorMessage);
  }
  return parsed;
}

const TENANT_KEYS = ["namespaceId", "namespaceName", "namespaceUid", "policyVersion"];
const PIN_KEYS = [
  "creatorUid",
  "operator",
  "operatorUid",
  "gatewayMembership",
  "nodeSelectorKey",
  "nodeSelectorValue",
];

export function validateStockTenantAndPins({ tenant, pins, namespace, creator, errorMessage }) {
  const message =
    errorMessage ?? "Expected exact managed tenant registration and independent operator pins";
  if (
    !hasExactStringFields(tenant, TENANT_KEYS) ||
    !tenant.namespaceId.startsWith("ns_") ||
    !UUID_RE.test(tenant.namespaceId.slice(3)) ||
    tenant.namespaceName !== managedNamespaceName(tenant.namespaceId) ||
    (namespace !== undefined && tenant.namespaceName !== namespace) ||
    !UUID_RE.test(tenant.namespaceUid) ||
    tenant.policyVersion !== "v1.36" ||
    !hasExactStringFields(pins, PIN_KEYS) ||
    !UUID_RE.test(pins.creatorUid) ||
    !UUID_RE.test(pins.operatorUid) ||
    !SERVICE_ACCOUNT_RE.test(pins.operator) ||
    pins.operator === creator ||
    pins.operatorUid === pins.creatorUid ||
    !GATEWAY_MEMBERSHIP_RE.test(pins.gatewayMembership) ||
    !isNodeRestrictionKey(pins.nodeSelectorKey) ||
    !LABEL_VALUE_RE.test(pins.nodeSelectorValue)
  ) {
    throw new Error(message);
  }
}

export function guardObjectName(role, reserve) {
  return `${RUNTIME_CLASS_NAME}${role}${reserve ? "-reserve" : ""}`;
}

export function vapDenialMessage(policyName, rule) {
  return `ValidatingAdmissionPolicy '${policyName}' with binding '${policyName}' denied request: ${rule}`;
}

export async function verifyPrivateSocket(socketPath, errorMessage = "Expected a private Unix socket") {
  if (typeof socketPath !== "string" || !isAbsolute(socketPath)) {
    throw new Error(errorMessage);
  }
  let resolved;
  let dir;
  let socket;
  try {
    resolved = await realpath(socketPath);
    dir = await lstat(dirname(socketPath));
    socket = await lstat(socketPath);
  } catch {
    throw new Error(errorMessage);
  }
  const uid = process.getuid?.();
  if (
    resolved !== socketPath ||
    uid === undefined ||
    !dir.isDirectory() ||
    dir.uid !== uid ||
    (dir.mode & 0o077) !== 0 ||
    !socket.isSocket() ||
    socket.uid !== uid
  ) {
    throw new Error(errorMessage);
  }
}

export function requestUnixJson(
  socketPath,
  { method, path, body, impersonate, timeoutMs = 15_000, maxBytes = 1_048_576 },
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (message) => {
      if (!settled) {
        settled = true;
        reject(new Error(message));
      }
    };
    const req = http.request(
      {
        socketPath,
        method,
        path,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(impersonate && {
            "Impersonate-User": impersonate.name,
            "Impersonate-Uid": impersonate.uid,
          }),
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            fail("Admission API response exceeded size limit");
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => fail("Admission API returned an unreadable response"));
        res.on("end", () => {
          if (settled) {
            return;
          }
          try {
            const raw = Buffer.concat(chunks, total).toString("utf8");
            const data = JSON.parse(raw);
            if (!isPlainObject(data) || typeof res.statusCode !== "number") {
              fail("Admission API returned an unreadable response");
              return;
            }
            const auditIds = res.trailersDistinct["audit-id"]
              ? []
              : (res.headersDistinct["audit-id"] ?? []);
            settled = true;
            resolve({ code: res.statusCode, data, auditIds });
          } catch {
            fail("Admission API returned an unreadable response");
          }
        });
      },
    );
    // Keep Node's byte limit but never silently truncate a duplicate header.
    req.maxHeadersCount = 0;
    // HTTP parser errors can include the raw response packet.
    req.on("error", () => fail("Admission API request failed"));
    req.setTimeout(timeoutMs, () => {
      fail("Timed out waiting for admission");
      req.destroy();
    });
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export function extractUniqueAuditId(auditIds, seen, label) {
  const [auditId] = auditIds;
  if (auditIds.length !== 1 || !UUID_RE.test(auditId) || seen.has(auditId)) {
    throw new Error(`${label}: expected a unique Audit-ID`);
  }
  seen.add(auditId);
  return auditId;
}

export function isValidManagedNamespace(data, { tenant, gatewayMembership, expectedEnforce }) {
  if (
    !isPlainObject(data) ||
    data.kind !== "Namespace" ||
    data.apiVersion !== "v1" ||
    !isPlainObject(data.status) ||
    data.status.phase !== "Active" ||
    !isPlainObject(data.metadata)
  ) {
    return false;
  }
  const meta = data.metadata;
  const labels = meta.labels;
  const annotations = meta.annotations;
  if (
    meta.uid !== tenant.namespaceUid ||
    meta.name !== tenant.namespaceName ||
    "deletionTimestamp" in meta ||
    !isPlainObject(labels) ||
    !isPlainObject(annotations) ||
    labels["app.kubernetes.io/managed-by"] !== "openclaw-enterprise" ||
    labels["openclaw.dev/namespace"] !== tenant.namespaceId ||
    labels["openclaw.dev/gateway-namespace"] !== tenant.namespaceId ||
    labels["openclaw-enterprise.io/gateway"] !== gatewayMembership ||
    annotations["openclaw.dev/namespace-id"] !== tenant.namespaceId ||
    "openclaw.dev/namespace-lifecycle" in annotations
  ) {
    return false;
  }
  for (const mode of ["enforce", "audit", "warn"]) {
    if (
      labels[`${PSA_PREFIX}${mode}`] !== (mode === "enforce" ? expectedEnforce : "restricted") ||
      labels[`${PSA_PREFIX}${mode}-version`] !== "v1.36"
    ) {
      return false;
    }
  }
  return true;
}

export function ordinaryRestrictedPodSpec(image) {
  return {
    automountServiceAccountToken: false,
    hostUsers: false,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [
      {
        name: "ordinary",
        image,
        command: ["/bin/true"],
        securityContext: {
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
        },
      },
    ],
  };
}
