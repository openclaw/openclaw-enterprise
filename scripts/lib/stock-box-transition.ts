import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isMap,
  isScalar,
  parseDocument,
} from "../../apps/controller/node_modules/yaml/dist/index.js";
import {
  isKubernetesNamespaceName,
  isKubernetesResourceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/resource-name.ts";

interface Transition {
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
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function check(valid: unknown, message: string): asserts valid {
  if (!valid) {
    throw new Error(message);
  }
}

function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  check(
    typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      (!allowed || Object.keys(value).every((key) => allowed.includes(key))),
    "Expected a supported stock transition object.",
  );
  return value as Record<string, unknown>;
}

// The renderer owns both documents. Compare their original bytes after removing
// only the checked launcher value and (when bound) tenant registration.
function withoutBinding(source: string, namespace: string, tenant?: Transition["tenant"]) {
  const doc = parseDocument(source);
  const kubernetes = ["drivers", "sandbox", "configuration", "kubernetes"];
  check(
    doc.errors.length === 0 &&
      doc.warnings.length === 0 &&
      doc.getIn(["drivers", "compute", "id"]) === "compute-kubernetes" &&
      doc.getIn(["drivers", "sandbox", "id"]) === "strands-box-sandbox" &&
      doc.getIn([...kubernetes, "controlPlanePeer", "namespace"]) === namespace,
    "Expected the stock Kubernetes profile for the control namespace.",
  );
  const launcher = doc.getIn([...kubernetes, "stockLauncher", "namespace"], true);
  check(
    isScalar(launcher) &&
      launcher.range &&
      typeof launcher.value === "string" &&
      (tenant
        ? launcher.value === tenant.namespaceName
        : /^stock-box-unused-[a-z0-9-]+$/.test(launcher.value)),
    "Stock launcher targets do not match.",
  );
  const ranges = [[launcher.range[0], launcher.range[1]] as const];
  const config = doc.getIn(["drivers", "compute", "configuration"], true);
  check(isMap(config), "Missing or ambiguous stock profile field.");
  const registration = config.items.find(
    ({ key }) => isScalar(key) && key.value === "stockTenantAdmission",
  );
  if (tenant) {
    check(
      registration &&
        isScalar(registration.key) &&
        registration.key.range &&
        isMap(registration.value) &&
        registration.value.range,
      "Missing or ambiguous stock profile field.",
    );
    check(
      isDeepStrictEqual(registration.value.toJSON(), tenant),
      "Bound profile does not register the pinned tenant.",
    );
    const start = source.lastIndexOf("\n", registration.key.range[0]) + 1;
    check(
      !source.slice(start, registration.key.range[0]).trim(),
      "Expected a standalone registration field.",
    );
    ranges.push([start, registration.value.range[1]]);
  } else {
    check(!registration, "Unexpected bootstrap tenant registration.");
  }
  for (const [start, end] of ranges.sort(([a], [b]) => b - a)) {
    source = source.slice(0, start) + source.slice(end);
  }
  return source;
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

export function prepareStockBoxTransition(input: Transition) {
  const { direction, installationId, namespace, predecessor, successorName } = input;
  check(direction === "bind" || direction === "unbind", "Invalid stock transition direction.");
  const { namespaceId, namespaceName, namespaceUid, policyVersion } = input.tenant;
  check(
    namespaceId.startsWith("ns_") &&
      uuid.test(namespaceId.slice(3)) &&
      namespaceName === "oce-" + digest(namespaceId).slice(0, 15) &&
      uuid.test(namespaceUid) &&
      policyVersion === "v1.36",
    "Invalid stock tenant identity or policy version.",
  );
  check(
    withoutBinding(input.bootstrapInstallation, namespace) ===
      withoutBinding(input.boundInstallation, namespace, input.tenant),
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
      uuid.test(installationId.slice(4)),
    "Invalid control namespace or Installation ID.",
  );
  check(
    isKubernetesResourceName(predecessor.name) &&
      installation.secretName === predecessor.name &&
      secretKey(key) &&
      (count === 1 || count === "1" || recovering) &&
      record(values.strandsBox).workerReadiness === true &&
      record(values.gatewayRouting).enabled === true,
    "Expected the current stock release values.",
  );
  check(
    Object.keys(record(values.preprovisionedNamespace)).length === 0 &&
      record(values.executionCluster).enabled === false,
    "Expected one cluster and the ordinary initialization hook.",
  );
  check(
    isKubernetesResourceName(successorName) && !usesSecret(values, successorName),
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
