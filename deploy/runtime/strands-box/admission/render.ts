// Default Kubernetes 1.35 dedicated lab mode. Bind this policy before installing
// runtime-class.yaml and granting a PSA runtimeClasses exemption. Revoke the
// exemption first during teardown. Fail covers evaluation errors, not removal
// of these objects. Only cluster operators may administer any of them.
// Tenant workload writers, Pod exec users and node operators must be trusted.
// Pin the tenant's rendered image and use the actual ReplicaSet controller SA.
// Render operator-owned Kubernetes admission objects for one approved tenant.
import { sha256ImageReferenceProblem } from "../../../../packages/occ/src/image-reference.ts";
import {
  DNS_LABEL_RE,
  PSA_PREFIX,
  RUNTIME_CLASS_NAME,
  SERVICE_ACCOUNT_RE,
  STOCK_RULE_MESSAGES,
  type StockAdmissionPins,
  type StockTenantAdmission,
  parseJsonObject,
  validateStockTenantAndPins,
} from "./common.ts";

interface ValidationRule {
  message: string;
  expression: string;
}

interface ValidatingAdmissionPolicy {
  apiVersion: string;
  kind: "ValidatingAdmissionPolicy";
  metadata: { name: string };
  spec: {
    failurePolicy: "Fail";
    matchConstraints: {
      resourceRules: Array<{
        apiGroups: string[];
        apiVersions: string[];
        resources: string[];
        operations: string[];
      }>;
    };
    matchConditions: Array<{ name: string; expression: string }>;
    variables?: Array<{ name: string; expression: string }>;
    validations: ValidationRule[];
  };
}

interface ValidatingAdmissionPolicyBinding {
  apiVersion: string;
  kind: "ValidatingAdmissionPolicyBinding";
  metadata: { name: string };
  spec: { policyName: string; validationActions: string[] };
}

const [namespace, image, creator] = process.argv.slice(2);
if (
  process.argv.length !== 5 ||
  !namespace ||
  !image ||
  !creator ||
  !DNS_LABEL_RE.test(namespace) ||
  sha256ImageReferenceProblem(image) !== undefined ||
  !SERVICE_ACCOUNT_RE.test(creator)
) {
  throw new Error("Expected tenant namespace, digest-pinned image and Pod creator ServiceAccount");
}

// Operator-only pins are separate from the four fields in Compute's registration.
// Never infer this mode from cluster labels, the class, or a missing PSA exemption.
const tenantInput = process.env.OCE_STOCK_TENANT_ADMISSION;
const guardInput = process.env.OCE_STOCK_ADMISSION_PINS;
const pinError = "Expected exact managed tenant registration and independent operator pins";
const rawTenant = tenantInput === undefined ? undefined : parseJsonObject(tenantInput, pinError);
const rawPins = guardInput === undefined ? undefined : parseJsonObject(guardInput, pinError);
const admissionSet = process.env.OCE_STOCK_ADMISSION_SET;
const workloadApi = process.env.OCE_STOCK_WORKLOAD_API;
if (workloadApi !== undefined && workloadApi !== "enabled") {
  throw new Error("OCE_STOCK_WORKLOAD_API must be unset or enabled");
}
if (admissionSet !== undefined && (admissionSet !== "reserve" || !rawTenant || !rawPins)) {
  throw new Error(
    "OCE_STOCK_ADMISSION_SET must be unset or reserve with tenant and admission pins",
  );
}
let bound: { tenant: StockTenantAdmission; pins: StockAdmissionPins } | undefined;
if (rawTenant !== undefined || rawPins !== undefined) {
  bound = validateStockTenantAndPins({
    tenant: rawTenant,
    pins: rawPins,
    namespace,
    creator,
    errorMessage: pinError,
  });
}

const enforce = `metadata.?labels.orValue({})[?"${PSA_PREFIX}enforce"].orValue('')`;
function tenantIdentity(
  object: string,
  tenant: StockTenantAdmission,
  pins: StockAdmissionPins,
): string {
  const metadata = `${object}.metadata`;
  const label = (key: string) => `${metadata}.?labels.orValue({})[?"${key}"].orValue('')`;
  return [
    `${metadata}.name == '${namespace}'`,
    `dyn(${metadata})["uid"] == '${tenant.namespaceUid}'`,
    `${object}.status.phase == "Active"`,
    `!has(dyn(${metadata}).deletionTimestamp)`,
    `${label("app.kubernetes.io/managed-by")} == "openclaw-enterprise"`,
    `${label("openclaw.dev/namespace")} == '${tenant.namespaceId}'`,
    `${label("openclaw.dev/gateway-namespace")} == '${tenant.namespaceId}'`,
    `${label("openclaw-enterprise.io/gateway")} == '${pins.gatewayMembership}'`,
    `${metadata}.?annotations.orValue({})[?"openclaw.dev/namespace-id"].orValue('') == '${tenant.namespaceId}'`,
    `!("openclaw.dev/namespace-lifecycle" in ${metadata}.?annotations.orValue({}))`,
    `${object}.${enforce} in ["restricted","baseline"]`,
    ...["audit", "warn"].map((k) => `${label(`${PSA_PREFIX}${k}`)} == "restricted"`),
    ...["enforce", "audit", "warn"].map((k) => `${label(`${PSA_PREFIX}${k}-version`)} == "v1.36"`),
  ].join(" && ");
}

const apiVersion = "admissionregistration.k8s.io/v1";
const setSuffix = admissionSet === "reserve" ? "-reserve" : "";
const name = RUNTIME_CLASS_NAME + setSuffix;
const safeAnnotations = `object.metadata.?annotations.orValue({}).all(k,
    !k.startsWith('container.apparmor.security.beta.kubernetes.io/') &&
    !k.startsWith('seccomp.security.alpha.kubernetes.io/') &&
    !k.startsWith('container.seccomp.security.alpha.kubernetes.io/'))`;

const policy: ValidatingAdmissionPolicy = {
  apiVersion,
  kind: "ValidatingAdmissionPolicy",
  metadata: { name },
  spec: {
    failurePolicy: "Fail",
    matchConstraints: {
      resourceRules: [
        {
          apiGroups: [""],
          apiVersions: ["v1"],
          resources: ["pods", "pods/ephemeralcontainers", "pods/resize"],
          operations: ["CREATE", "UPDATE"],
        },
      ],
    },
    matchConditions: [
      {
        name: "uses-approved-class",
        expression: `object.spec.?runtimeClassName.orValue('') == '${RUNTIME_CLASS_NAME}'`,
      },
    ],
    variables: [
      { name: "pod", expression: "object.spec" },
      { name: "security", expression: "object.spec.securityContext" },
      {
        name: "allContainers",
        expression: "object.spec.containers + object.spec.?initContainers.orValue([])",
      },
      { name: "box", expression: "object.spec.containers.filter(c, c.name == 'box-workload')[0]" },
      { name: "staged", expression: "variables.box.env[0].name == 'OCE_STRANDS_POD_UID'" },
      {
        name: "inputs",
        expression: "variables.pod.volumes.filter(v, v.name == 'inputs')[0].configMap.name",
      },
    ],
    validations: [],
  },
};
function requireRule(message: string, expression: string) {
  policy.spec.validations.push({ message, expression });
}
function stockRule(message: string, expression: string) {
  requireRule(message, bound ? `variables.stock ? (${expression}) : true` : expression);
}

stockRule(
  STOCK_RULE_MESSAGES.privateNamespaces,
  `
  variables.pod.hostUsers == false &&
  !variables.pod.?hostPID.orValue(false) &&
  !variables.pod.?hostIPC.orValue(false) &&
  !variables.pod.?hostNetwork.orValue(false) &&
  !variables.pod.?shareProcessNamespace.orValue(false) &&
  !has(variables.pod.ephemeralContainers) &&
  variables.pod.automountServiceAccountToken == false &&
  !has(variables.pod.os) &&
  !has(variables.security.sysctls) &&
  !has(variables.security.windowsOptions) &&
  !has(variables.security.seLinuxOptions) &&
  !has(variables.security.appArmorProfile) &&
  ${safeAnnotations}
`,
);

stockRule(
  STOCK_RULE_MESSAGES.unprivileged,
  `
  variables.allContainers.all(c,
    !c.securityContext.?privileged.orValue(false) &&
    !c.securityContext.allowPrivilegeEscalation &&
    c.securityContext.capabilities.drop == ['ALL'] &&
    !has(c.securityContext.capabilities.add) &&
    !has(c.securityContext.seLinuxOptions) &&
    !has(c.securityContext.windowsOptions) &&
    !has(c.lifecycle) && !has(c.ports) && !has(c.volumeDevices) &&
    !has(c.livenessProbe) && (!has(c.startupProbe) || (c.name == 'workspace-node' && has(c.startupProbe.exec))) &&
    (!has(c.readinessProbe) || (c.name == 'agent' && has(c.readinessProbe.exec))))
`,
);

stockRule(
  STOCK_RULE_MESSAGES.profiles,
  `
  variables.box.securityContext.procMount == 'Unmasked' &&
  ${bound ? "has(variables.box.securityContext.appArmorProfile) && has(variables.box.securityContext.seccompProfile) &&" : ""}variables.box.securityContext.appArmorProfile.type == 'Localhost' &&
  variables.box.securityContext.appArmorProfile.localhostProfile == 'oce-strands-box-v0.3.1' &&
  variables.box.securityContext.seccompProfile.type == 'Localhost' &&
  variables.box.securityContext.seccompProfile.localhostProfile == 'oce-strands-box-v0.3.1.json' &&
  variables.allContainers.all(c, c.name == 'box-workload' ||
    (!has(c.securityContext.appArmorProfile) && !has(c.securityContext.seccompProfile) &&
     c.securityContext.?procMount.orValue('Default') == 'Default'))
`,
);

stockRule(
  STOCK_RULE_MESSAGES.creator,
  `
  request.namespace == '${namespace}' &&
  ${bound ? `namespaceObject.${enforce} in ["restricted","baseline"]` : 'namespaceObject.metadata.labels["pod-security.kubernetes.io/enforce"] == "restricted"'} &&

  (request.operation != 'CREATE' || request.userInfo.username == '${creator}') &&
  variables.pod.containers.map(c, c.name) == ['agent', 'box-workload'] &&
  variables.pod.initContainers.all(c, c.name in
    ['initialize-listener', 'initialize-workspace-directories', 'initialize-workspace', 'workspace-node']) &&
  variables.allContainers.all(c, c.image == '${image}')
`,
);

stockRule(
  STOCK_RULE_MESSAGES.siblings,
  `
  variables.security.runAsNonRoot &&
  variables.security.runAsUser == 1000 &&
  variables.security.runAsGroup == 1000 &&
  variables.security.seccompProfile.type == 'RuntimeDefault' &&
  variables.allContainers.all(c,
    !has(c.securityContext.runAsNonRoot) &&
    !has(c.securityContext.runAsUser) &&
    !has(c.securityContext.runAsGroup) &&
    c.securityContext.readOnlyRootFilesystem &&
    c.terminationMessagePath == '/dev/termination-log' &&
    c.?volumeMounts.orValue([]).all(m, !has(m.mountPropagation))) &&
  variables.pod.volumes.all(v,${
    workloadApi
      ? `
    (v.name == 'workload-api' && has(v.csi) &&
      v.csi.driver == 'csi.spiffe.io' && v.csi.readOnly &&
      !has(v.csi.nodePublishSecretRef) && !has(v.csi.volumeAttributes) && !has(v.csi.fsType) &&
      variables.allContainers.all(c, c.?volumeMounts.orValue([]).all(m,
        m.name != 'workload-api' || (c.name == 'agent' && m.mountPath == '/run/spiffe' &&
          m.readOnly && !has(m.subPath) && !has(m.subPathExpr))))) ||`
      : ""
  }
    has(v.emptyDir) || has(v.secret) || has(v.configMap) ||
    has(v.projected) || has(v.persistentVolumeClaim))
`,
);

stockRule(
  STOCK_RULE_MESSAGES.launcher,
  `
  !variables.pod.enableServiceLinks &&
  variables.box.command == ['/usr/local/bin/node', '--jitless', '/opt/oce/strands-box/stock-launch.mjs'] &&
  !has(variables.box.args) && !has(variables.box.workingDir) &&
  !has(variables.box.envFrom) &&
  size(variables.box.env) == 1 &&
  (variables.staged
    ? variables.box.env[0].valueFrom.fieldRef.fieldPath == 'metadata.uid'
    : (variables.box.env[0].name == 'OCE_STRANDS_OPENAI_KEY' &&
       variables.box.env[0].valueFrom.secretKeyRef.key == 'OPENAI_API_KEY' &&
       !variables.box.env[0].valueFrom.secretKeyRef.?optional.orValue(false) &&
       variables.pod.volumes.all(v, !(v.name in ['stock-material','stock-release','stock-refresh']))))
`,
);

stockRule(
  STOCK_RULE_MESSAGES.volumes,
  `
  variables.pod.volumes.all(v, !(v.name in ['private-home','temporary','box-state','stock-control']) || has(v.emptyDir)) &&
  variables.box.volumeMounts.all(m,
    !has(m.subPathExpr) && !m.mountPath.contains('/../') && !m.mountPath.endsWith('/..') &&
    ((m.name == 'private-home' && m.mountPath == '/home/node') ||
     (m.name == 'temporary' && m.mountPath == '/tmp') ||
     (m.name == 'box-state' && m.mountPath == '/run/strands-box') ||${workloadApi ? "\n     (m.name == 'agent-metadata' && m.mountPath == '/run/strands-metadata' && m.readOnly && !has(m.subPath) && variables.pod.volumes.exists(v, v.name == m.name && has(v.emptyDir))) ||" : ""}
     (m.name == 'stock-control' && m.mountPath == '/run/strands-stock' && m.readOnly) ||
     (m.name == 'stock-material' && m.mountPath == '/run/strands-material' && m.readOnly && !has(m.subPath)) ||
     (m.name == 'stock-refresh' && m.mountPath == '/run/strands-refresh' && m.readOnly && !has(m.subPath)) ||
     (m.name == 'stock-release' && m.mountPath == '/run/strands-release' && m.readOnly && !has(m.subPath)) ||
     (m.name == 'inputs' && m.readOnly &&
       (m.mountPath in ['/etc/strands-box/box.toml', '/etc/strands-box/policy.dw', '/etc/strands-box/workload.json'] ||
        m.mountPath.startsWith('/run/strands-files/'))) ||
     (m.name.startsWith('workspace-') && m.mountPath.startsWith('/home/node/'))))
`,
);

stockRule(
  STOCK_RULE_MESSAGES.staged,
  `
  !variables.staged || (
    variables.pod.volumes.exists(v, v.name == 'stock-material' &&
      v.secret.secretName == variables.inputs + '-material' && v.secret.optional &&
      v.secret.defaultMode == 288 &&
      size(v.secret.items) == 1 && v.secret.items[0].key == 'material.json' &&
      v.secret.items[0].path == 'material.json' && !has(v.secret.items[0].mode)) &&
    variables.pod.volumes.exists(v, v.name == 'stock-release' &&
      v.configMap.name == variables.inputs + '-release' && v.configMap.optional &&
      size(v.configMap.items) == 1 && v.configMap.items[0].key == 'release' &&
      v.configMap.items[0].path == 'release') &&
    variables.pod.volumes.all(v, v.name != 'stock-refresh' || (
      v.secret.secretName == variables.inputs + '-refresh' && v.secret.optional &&
      v.secret.defaultMode == 288 &&
      size(v.secret.items) == 1 && v.secret.items[0].key == 'tokens.json' &&
      v.secret.items[0].path == 'tokens.json' && !has(v.secret.items[0].mode))) &&
    variables.box.volumeMounts.exists(m, m.name == 'stock-material') &&
    variables.box.volumeMounts.exists(m, m.name == 'stock-release') &&
    variables.pod.volumes.all(v,
      !has(v.projected) &&
      (v.name == 'stock-material' || !has(v.secret) || v.secret.secretName != variables.inputs + '-material') &&
      (v.name == 'stock-refresh' || !has(v.secret) || v.secret.secretName != variables.inputs + '-refresh') &&
      (v.name == 'stock-release' || !has(v.configMap) || v.configMap.name != variables.inputs + '-release')) &&
    variables.allContainers.all(c, c.name == 'box-workload' ||
      (!has(c.envFrom) &&
       c.?env.orValue([]).all(e, !has(e.valueFrom) || has(e.valueFrom.fieldRef)) &&
       c.?volumeMounts.orValue([]).all(m, !(m.name in ['stock-material','stock-refresh','stock-release','box-state'])))))
`,
);
const binding: ValidatingAdmissionPolicyBinding = {
  apiVersion,
  kind: "ValidatingAdmissionPolicyBinding",
  metadata: { name },
  spec: { policyName: name, validationActions: ["Deny"] },
};
const items: Array<ValidatingAdmissionPolicy | ValidatingAdmissionPolicyBinding> = [
  policy,
  binding,
];
if (bound) {
  const { tenant, pins } = bound;
  const inTenant = `request.namespace == '${namespace}'`;
  const stock = policy.spec.matchConditions[0]!.expression;
  policy.spec.matchConditions = [
    { name: "bound-tenant-or-stock-class", expression: `${inTenant} || (${stock})` },
  ];
  policy.spec.matchConstraints.resourceRules[0]!.resources.push("pods/status");
  policy.spec.variables!.unshift({ name: "stock", expression: stock });
  policy.spec.validations.unshift({
    message: STOCK_RULE_MESSAGES.target,
    expression: `${inTenant} && namespaceObject != null && ${tenantIdentity("namespaceObject", tenant, pins)}`,
  });
  requireRule(
    STOCK_RULE_MESSAGES.alternateClass,
    `(variables.stock || !has(variables.pod.runtimeClassName)) &&
      !(request.?subResource.orValue("") in ["ephemeralcontainers","resize"]) &&
      !has(variables.pod.ephemeralContainers)`,
  );
  requireRule(
    STOCK_RULE_MESSAGES.placement,
    `!variables.stock || (
      (request.operation != "CREATE" || (namespaceObject.${enforce} == "baseline" &&
       request.userInfo.uid == '${pins.creatorUid}' && !has(variables.pod.nodeName))) &&
      variables.pod.schedulerName == "default-scheduler" &&
      variables.pod.?nodeSelector.orValue({})[?'${pins.nodeSelectorKey}'].orValue('') == '${pins.nodeSelectorValue}')`,
  );

  // Native Baseline stays enabled. Ordinary Linux Pods must also meet Restricted,
  // including on init, updates and status. Disallow unqualified Localhost profiles
  // at every level, regardless of spelling, inheritance or container name.
  const probeHosts = ["livenessProbe", "readinessProbe", "startupProbe"]
    .flatMap((probe) =>
      ["httpGet", "tcpSocket"].map(
        (action) =>
          `(!has(c.${probe}) || !has(c.${probe}.${action}) || c.${probe}.${action}.?host.orValue("") == "")`,
      ),
    )
    .join(" && ");
  requireRule(STOCK_RULE_MESSAGES.legacyAnnotations, safeAnnotations);
  requireRule(
    STOCK_RULE_MESSAGES.ordinaryIsolation,
    `variables.stock ? true : (
      (!has(variables.pod.os) || variables.pod.os.name == "linux") &&
      !variables.pod.?hostPID.orValue(false) && !variables.pod.?hostIPC.orValue(false) &&
      !variables.pod.?hostNetwork.orValue(false) && has(variables.pod.securityContext) &&
      !has(variables.security.windowsOptions) && !has(variables.security.seLinuxOptions) &&
      !has(variables.security.sysctls) &&
      (!has(variables.security.appArmorProfile) || variables.security.appArmorProfile.type == "RuntimeDefault") &&
      (!has(variables.security.seccompProfile) || variables.security.seccompProfile.type == "RuntimeDefault") &&
      variables.allContainers.all(c, has(c.securityContext) &&
        !c.securityContext.?privileged.orValue(false) && !has(c.securityContext.windowsOptions) &&
        !has(c.securityContext.seLinuxOptions) && !has(c.lifecycle) &&
        (!has(c.securityContext.appArmorProfile) || c.securityContext.appArmorProfile.type == "RuntimeDefault") &&
        (has(c.securityContext.seccompProfile)
          ? c.securityContext.seccompProfile.type == "RuntimeDefault"
          : has(variables.security.seccompProfile)) &&
        c.?ports.orValue([]).all(p,p.?hostPort.orValue(0) == 0) && ${probeHosts}))`,
  );
  requireRule(
    STOCK_RULE_MESSAGES.ordinaryVolumes,
    `variables.stock || variables.pod.?volumes.orValue([]).all(v, has(v.configMap) || has(v.csi) ||
      has(v.downwardAPI) || has(v.emptyDir) || has(v.ephemeral) || has(v.image) ||
      has(v.persistentVolumeClaim) || has(v.projected) || has(v.secret))`,
  );
  requireRule(
    STOCK_RULE_MESSAGES.ordinaryNonRoot,
    `variables.stock ? true : (variables.security.?runAsNonRoot.orValue(true) &&
      variables.security.?runAsUser.orValue(1) != 0 &&
      variables.allContainers.all(c,
        c.securityContext.?runAsNonRoot.orValue(variables.security.?runAsNonRoot.orValue(false)) &&
        c.securityContext.?runAsUser.orValue(1) != 0))`,
  );
  requireRule(
    STOCK_RULE_MESSAGES.ordinaryPrivilege,
    `variables.stock || variables.allContainers.all(c,
      c.securityContext.allowPrivilegeEscalation == false &&
      "ALL" in c.securityContext.capabilities.?drop.orValue([]) &&
      c.securityContext.capabilities.?add.orValue([]).all(a, a == "NET_BIND_SERVICE") &&
      c.securityContext.?procMount.orValue("Default") == "Default")`,
  );

  function protect(
    suffix: string,
    resources: string[],
    operations: string[],
    match: string,
    message: string,
    expression: string,
  ) {
    const id = `${RUNTIME_CLASS_NAME}-${suffix}${setSuffix}`;
    items.push(
      {
        apiVersion,
        kind: policy.kind,
        metadata: { name: id },
        spec: {
          failurePolicy: "Fail",
          matchConstraints: {
            resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], resources, operations }],
          },
          matchConditions: [{ name: "target", expression: match }],
          validations: [{ message, expression }],
        },
      },
      { ...binding, metadata: { name: id }, spec: { ...binding.spec, policyName: id } },
    );
  }
  // Both binding endpoints can assign a node and copy annotations without a Pod UPDATE.
  // Independently protect scheduler identity, node labels, placement, and profile bytes.
  protect(
    "scheduling",
    ["bindings", "pods/binding"],
    ["CREATE"],
    inTenant,
    STOCK_RULE_MESSAGES.scheduling,
    `request.userInfo.username == "system:kube-scheduler" && ${safeAnnotations}`,
  );
  // Keep this lock until the operator has restored and verified Restricted. Compute
  // may reconcile other metadata but cannot change identity, PSA or the gateway pin.
  protect(
    "tenant",
    ["namespaces", "namespaces/status", "namespaces/finalize"],
    ["CREATE", "UPDATE", "DELETE"],
    `request.name == '${namespace}' || (object != null && object.metadata.name == '${namespace}') ||
      (oldObject != null && oldObject.metadata.name == '${namespace}')`,
    STOCK_RULE_MESSAGES.tenant,
    `request.operation == "UPDATE" && ${tenantIdentity("oldObject", tenant, pins)} && ${tenantIdentity("object", tenant, pins)} &&
      (object.${enforce} == oldObject.${enforce} ||
        (request.userInfo.username == '${pins.operator}' && request.userInfo.uid == '${pins.operatorUid}'))`,
  );
}
console.log(JSON.stringify({ apiVersion: "v1", kind: "List", items }, null, 2));
