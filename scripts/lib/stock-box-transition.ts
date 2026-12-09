import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "../../apps/controller/node_modules/yaml/dist/index.js";
import {
  isKubernetesNamespaceName,
  isKubernetesResourceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/resource-name.ts";

export interface StockBoxTransitionInput {
  direction: "bind" | "unbind";
  installationId: string;
  namespace: string;
  tenant: {
    namespaceId: string;
    namespaceName: string;
    namespaceUid: string;
    policyVersion: "v1.36";
  };
  predecessor: { name: string; uid: string; resourceVersion: string; sha256: string };
  successorName: string;
  values: unknown;
  secret: unknown;
  bootstrapInstallation: string;
  boundInstallation: string;
}

const owner = "openclaw.dev/installation-id";
const uuidv4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const kubeUid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function check(valid: unknown, message: string): asserts valid {
  if (!valid) {
    throw new Error(message);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, allowed?: readonly string[]): Record<string, unknown> {
  check(
    isRecord(value) && (!allowed || Object.keys(value).every((key) => allowed.includes(key))),
    "Expected a supported stock transition object.",
  );
  return value;
}

function nonEmptyText(value: unknown, message: string): string {
  check(typeof value === "string" && value.length > 0 && !value.includes("\0"), message);
  return value;
}

// Both documents are emitted by renderInstallationProfile. Parse strictly and
// compare full JSON structures after normalizing only the launcher target and
// (when bound) the pinned tenant registration.
function normalizeInstallation(
  source: string,
  namespace: string,
  tenant?: StockBoxTransitionInput["tenant"],
) {
  const doc = parseDocument(source);
  check(
    doc.errors.length === 0 && doc.warnings.length === 0,
    "Invalid stock installation YAML document.",
  );
  const root = record(doc.toJSON());
  const drivers = record(root.drivers);
  const compute = record(drivers.compute);
  const computeConfig = record(compute.configuration);
  const sandbox = record(drivers.sandbox);
  const sandboxConfig = record(sandbox.configuration);
  const kubernetes = record(sandboxConfig.kubernetes);
  const peer = record(kubernetes.controlPlanePeer);
  check(
    compute.id === "compute-kubernetes" &&
      sandbox.id === "strands-box-sandbox" &&
      !Object.hasOwn(drivers, "credential_proxy") &&
      peer.namespace === namespace,
    "Expected the stock Kubernetes profile for the control namespace.",
  );
  const launcher = record(kubernetes.stockLauncher);
  const launcherNamespace = launcher.namespace;
  check(
    typeof launcherNamespace === "string" &&
      (tenant
        ? launcherNamespace === tenant.namespaceName
        : /^stock-box-unused-[a-z0-9-]+$/.test(launcherNamespace)),
    "Stock launcher targets do not match.",
  );
  if (tenant) {
    check(
      Object.hasOwn(computeConfig, "stockTenantAdmission") &&
        isDeepStrictEqual(computeConfig.stockTenantAdmission, tenant),
      "Bound profile does not register the pinned tenant.",
    );
    delete computeConfig.stockTenantAdmission;
  } else {
    check(
      !Object.hasOwn(computeConfig, "stockTenantAdmission"),
      "Unexpected bootstrap tenant registration.",
    );
  }
  launcher.namespace = "<stock-launcher>";
  return root;
}

function secretKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    /^[-._A-Za-z0-9]{1,253}$/.test(key) &&
    key !== "." &&
    !key.startsWith("..")
  );
}

function usesSecret(value: unknown, name: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.entries(value).some(
      ([key, child]) =>
        (/(?:secret|secretName)$/i.test(key) && child === name) || usesSecret(child, name),
    )
  );
}

export function prepareStockBoxTransition(input: StockBoxTransitionInput) {
  const { direction, installationId, namespace, predecessor, successorName } = input;
  check(direction === "bind" || direction === "unbind", "Invalid stock transition direction.");
  const { namespaceId, namespaceName, namespaceUid, policyVersion } = input.tenant;
  check(
    namespaceId.startsWith("ns_") &&
      uuidv4.test(namespaceId.slice(3)) &&
      namespaceName === `oce-${digest(namespaceId).slice(0, 15)}` &&
      kubeUid.test(namespaceUid) &&
      policyVersion === "v1.36",
    "Invalid stock tenant identity or policy version.",
  );
  check(
    isDeepStrictEqual(
      normalizeInstallation(input.bootstrapInstallation, namespace),
      normalizeInstallation(input.boundInstallation, namespace, input.tenant),
    ),
    "Unexpected change outside the stock tenant binding.",
  );
  const [before, after] =
    direction === "bind"
      ? [input.bootstrapInstallation, input.boundInstallation]
      : [input.boundInstallation, input.bootstrapInstallation];
  const values = record(input.values);
  const installation = record(values.installation);
  const controlPlane = record(values.controlPlane);
  const worker = record(values.worker);
  // An interrupted bind can leave the bound API installed with the Worker at zero.
  const count = worker.replicaCount;
  const recovering = direction === "unbind" && (Object.is(count, 0) || count === "0");
  const key = installation.key;
  check(
    isKubernetesNamespaceName(namespace) &&
      namespace !== input.tenant.namespaceName &&
      installationId.startsWith("ins_") &&
      uuidv4.test(installationId.slice(4)),
    "Invalid control namespace or Installation ID.",
  );
  const gatewayRouting = record(values.gatewayRouting);
  check(
    isKubernetesResourceName(predecessor.name) &&
      installation.secretName === predecessor.name &&
      secretKey(key) &&
      (controlPlane.stockModelConfigSHA256 === undefined ||
        controlPlane.stockModelConfigSHA256 === "") &&
      (count === 1 || count === "1" || recovering) &&
      record(values.strandsBox).workerReadiness === true &&
      gatewayRouting.enabled === true &&
      record(values.channelEgress).enabled === false,
    "Expected the current stock release values.",
  );
  check(
    Object.keys(record(values.preprovisionedNamespace)).length === 0 &&
      record(values.executionCluster).enabled === false,
    "Expected one cluster and the ordinary initialization hook.",
  );
  // A partial snapshot must never select a default image, auth, database or DNS setting.
  nonEmptyText(record(values.images).controller, "Missing effective controller image.");
  const database = record(values.database);
  nonEmptyText(database.secretName, "Missing effective database Secret name.");
  nonEmptyText(database.appUrlKey, "Missing effective database appUrlKey.");
  nonEmptyText(database.migrationUrlKey, "Missing effective database migrationUrlKey.");
  const auth = record(values.auth);
  nonEmptyText(auth.secretName, "Missing effective auth Secret name.");
  nonEmptyText(auth.secretKey, "Missing effective auth Secret key.");
  nonEmptyText(
    record(gatewayRouting.private).apiKeySecretName,
    "Missing effective Gateway API key Secret name.",
  );
  const dns = record(values.dns);
  nonEmptyText(dns.namespace, "Missing effective DNS namespace.");
  check(Object.keys(record(dns.podLabels)).length > 0, "Missing effective DNS podLabels.");

  const auditGenerated =
    isRecord(values.controlPlaneAudit) && values.controlPlaneAudit.enabled === true
      ? ["openclaw-enterprise-runtime-audit-root", "openclaw-enterprise-runtime-audit-tls"]
      : [];
  check(
    isKubernetesResourceName(successorName) &&
      !usesSecret(values, successorName) &&
      !auditGenerated.includes(successorName),
    "Successor must be a distinct, unused Secret name.",
  );
  check(
    predecessor.sha256 === digest(before) &&
      controlPlane.installationChecksum === predecessor.sha256,
    "Startup checksum does not match the selected profile and release.",
  );
  const secret = record(input.secret, [
    "apiVersion",
    "kind",
    "metadata",
    "type",
    "immutable",
    "data",
  ]);
  const metadata = record(secret.metadata, [
    "name",
    "namespace",
    "uid",
    "resourceVersion",
    "creationTimestamp",
    "annotations",
    "labels",
  ]);
  const annotations = record(metadata.annotations, [owner]);
  if (metadata.labels !== undefined) {
    record(metadata.labels, []);
  }
  check(
    secret.apiVersion === "v1" &&
      secret.kind === "Secret" &&
      secret.type === "Opaque" &&
      (secret.immutable === undefined || typeof secret.immutable === "boolean") &&
      metadata.name === predecessor.name &&
      metadata.namespace === namespace &&
      typeof metadata.uid === "string" &&
      /\S/.test(metadata.uid) &&
      metadata.uid === predecessor.uid &&
      typeof metadata.resourceVersion === "string" &&
      /\S/.test(metadata.resourceVersion) &&
      metadata.resourceVersion === predecessor.resourceVersion &&
      annotations[owner] === installationId,
    "Startup Secret type, identity or ownership does not match.",
  );
  const data = record(secret.data);
  let size = 0;
  for (const [name, value] of Object.entries(data)) {
    check(
      secretKey(name) &&
        typeof value === "string" &&
        Buffer.from(value, "base64").toString("base64") === value,
      "Invalid startup Secret data.",
    );
    size += Buffer.byteLength(value, "base64");
  }
  check(
    Object.hasOwn(data, key) && data[key] === Buffer.from(before).toString("base64"),
    "Mounted startup data does not match the selected profile.",
  );
  check(
    size - Buffer.byteLength(before) + Buffer.byteLength(after) <= 1024 * 1024,
    "Successor exceeds the Kubernetes Secret size limit.",
  );

  const apiAttempt = randomUUID();
  const workerAttempt = randomUUID();
  check(
    apiAttempt !== workerAttempt &&
      apiAttempt !== installation.upgradeAttemptId &&
      workerAttempt !== installation.upgradeAttemptId,
    "Upgrade attempt ID collision.",
  );
  const stage = (replicaCount: 0 | 1, upgradeAttemptId: string) => ({
    ...values,
    installation: { ...installation, secretName: successorName, upgradeAttemptId },
    controlPlane: { ...controlPlane, installationChecksum: digest(after) },
    worker: {
      ...worker,
      replicaCount: typeof count === "string" ? String(replicaCount) : replicaCount,
    },
  });
  return {
    secret: {
      apiVersion: "v1",
      kind: "Secret",
      type: "Opaque",
      immutable: true,
      metadata: { name: successorName, namespace, annotations: { [owner]: installationId } },
      data: { ...data, [key]: Buffer.from(after).toString("base64") },
    },
    apiValues: stage(0, apiAttempt),
    workerValues: stage(1, workerAttempt),
  };
}
