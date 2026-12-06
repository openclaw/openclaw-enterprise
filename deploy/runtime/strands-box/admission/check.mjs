// Feed a rendered Agent Pod or Deployment on stdin. Run on the dedicated lab
// context as an operator authorized to impersonate the ReplicaSet controller.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";

const usage =
  "Usage: kubectl get deployment <name> -n <namespace> -o json | node deploy/runtime/strands-box/admission/check.mjs [controller-service-account]";

if (process.argv[2] === "-h" || process.argv[2] === "--help") {
  console.error(usage);
  process.exit(0);
}
if (process.stdin.isTTY) {
  console.error(
    "Expected a JSON-encoded rendered Agent Pod or Deployment on stdin (stdin is a TTY).",
  );
  console.error(usage);
  process.exit(1);
}
const input = await text(process.stdin);
if (input.trim().length === 0) {
  console.error(
    "Expected a JSON-encoded rendered Agent Pod or Deployment on stdin (received empty input).",
  );
  console.error(usage);
  process.exit(1);
}

const controller = process.argv[2] ?? "system:serviceaccount:kube-system:replicaset-controller";
const resource = JSON.parse(input);
const template = resource.spec.template ?? resource;
const approved = {
  apiVersion: "v1",
  kind: "Pod",
  metadata: {
    generateName: "stock-check-",
    namespace: resource.metadata.namespace,
    labels: template.metadata.labels,
    annotations: template.metadata.annotations,
  },
  spec: template.spec,
};

// An operator-owned, private kubectl proxy Unix socket preserves the API Status.
// Do not parse kubectl's localized stderr or log response bodies or authentication.
const tenantInput = process.env.OCE_STOCK_TENANT_ADMISSION;
const pinsInput = process.env.OCE_STOCK_ADMISSION_PINS;
const tenant = tenantInput === undefined ? undefined : JSON.parse(tenantInput);
const pins = pinsInput === undefined ? undefined : JSON.parse(pinsInput);
const admissionSet = process.env.OCE_STOCK_ADMISSION_SET;
if (
  admissionSet !== undefined &&
  (!["reserve", "both"].includes(admissionSet) || !tenant || !pins)
) {
  throw new Error(
    "OCE_STOCK_ADMISSION_SET must be unset, or reserve or both with tenant and admission pins",
  );
}
const socketPath = process.env.OCE_STOCK_CHECK_SOCKET;
const foreignTenant = process.env.OCE_STOCK_CHECK_FOREIGN_TENANT;
async function api(method, path, body, user, uid) {
  return await new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method,
        path,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(user && { "Impersonate-User": user, "Impersonate-Uid": uid }),
        },
      },
      (response) => {
        text(response)
          .then((raw) =>
            resolve({
              code: response.statusCode,
              data: JSON.parse(raw),
              auditIds: response.trailersDistinct["audit-id"]
                ? []
                : (response.headersDistinct["audit-id"] ?? []),
            }),
          )
          .catch(() => reject(new Error("Admission API returned an unreadable response")));
      },
    );
    // Keep Node's byte limit but never silently truncate a duplicate header.
    request.maxHeadersCount = 0;
    // HTTP parser errors can include the raw response packet.
    request.on("error", () => reject(new Error("Admission API request failed")));
    request.setTimeout(15000, () => {
      reject(new Error("Timed out waiting for admission"));
      request.destroy();
    });
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
if (
  tenant !== undefined ||
  pins !== undefined ||
  socketPath !== undefined ||
  foreignTenant !== undefined
) {
  if (
    tenant?.policyVersion !== "v1.36" ||
    typeof tenant.namespaceId !== "string" ||
    tenant.namespaceName !==
      `oce-${createHash("sha256").update(tenant.namespaceId).digest("hex").slice(0, 15)}` ||
    tenant.namespaceName !== resource.metadata.namespace ||
    !tenant.namespaceUid ||
    typeof pins?.creatorUid !== "string" ||
    !pins.creatorUid ||
    typeof pins.operatorUid !== "string" ||
    !pins.operatorUid ||
    pins.operatorUid === pins.creatorUid ||
    !socketPath?.startsWith("/") ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(foreignTenant ?? "") ||
    foreignTenant === tenant.namespaceName
  ) {
    throw new Error(
      "Expected bound v1.36 tenant, distinct creator and operator UIDs, private socket and separate test namespace",
    );
  }
  const version = await api("GET", "/version");
  const ns = await api("GET", `/api/v1/namespaces/${tenant.namespaceName}`);
  if (
    version.code !== 200 ||
    !/^v1\.36\./.test(version.data.gitVersion) ||
    ns.code !== 200 ||
    ns.data.metadata?.uid !== tenant.namespaceUid ||
    ns.data.metadata?.labels?.["openclaw.dev/namespace"] !== tenant.namespaceId ||
    ns.data.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "baseline"
  ) {
    throw new Error("Check socket must target the bound v1.36 tenant in its Baseline phase");
  }
}
const primary = "oce-strands-box";
const reserve = "oce-strands-box-reserve";
const policyNames = admissionSet === "reserve" ? [reserve] : [primary];
if (admissionSet === "both") {
  policyNames.push(reserve);
}
const targetRule = "Exact active managed tenant and pinned v1.36 PSA labels required";
const creatorRule = "Box requires the approved tenant, Pod creator and image";
const placementRule =
  "Stock creation requires live Baseline, the pinned creator and the protected node pool";
const launcherRule = "Box requires the stock launcher and exactly one delivery mode";
const profilesRule = "Only the approved Box workload may unmask procfs";
const stagedRule = "Staged Box requires private revision material and release projections";
const isolationRule = "Ordinary Pods must use approved Linux isolation and RuntimeDefault profiles";
const privilegeRule = "Ordinary Pods must drop capabilities, deny escalation and keep proc masks";
const expectedRules = {
  "wrong creator": creatorRule,
  "wrong tenant": targetRule,
  "wrong image": creatorRule,
  "wrong launcher": launcherRule,
  "lifecycle hook": "Box requires unprivileged containers",
  "injected environment": launcherRule,
  "mount over launcher": "Volumes must leave the Box executable and system files intact",
  "material on sibling": stagedRule,
  "Box state on sibling": stagedRule,
  "aliased material": stagedRule,
  "foreign release": stagedRule,
  "refresh on sibling": stagedRule,
  "missing AppArmor": profilesRule,
  "wrong seccomp": profilesRule,
  "unmasked sibling": profilesRule,
  "init capabilities": "Box requires unprivileged containers",
  "host volume": "PSA",
  "ordinary tenant enforcement": isolationRule,
};
// Compare credential sources and their consumers after admission, allowing the
// API's defaults and generated fields elsewhere on the returned Pod.
function credentialInputs(spec) {
  const copy = structuredClone(spec);
  const containers = (list = []) =>
    list.map(({ name, env = [], envFrom = [], volumeMounts = [] }) => {
      for (const entry of env) {
        entry.value ??= "";
        if (entry.valueFrom?.fieldRef) {
          entry.valueFrom.fieldRef.apiVersion ??= "v1";
        }
      }
      for (const mount of volumeMounts) {
        mount.readOnly ??= false;
      }
      return { name, env, envFrom, volumeMounts };
    });
  // Keep the backing storage as well as the mount name. The listener writes
  // its key to an emptyDir, and the file node persists state on a claim.
  const volumes = copy.volumes ?? [];
  for (const volume of volumes) {
    const source = volume.secret ?? volume.configMap ?? volume.projected;
    if (source) {
      source.defaultMode ??= 0o644;
    }
    if (volume.emptyDir) {
      volume.emptyDir.medium ??= "";
    }
    if (volume.persistentVolumeClaim) {
      volume.persistentVolumeClaim.readOnly ??= false;
    }
  }
  return {
    containers: containers(copy.containers),
    initContainers: containers(copy.initContainers),
    ephemeralContainers: containers(copy.ephemeralContainers),
    volumes,
  };
}

function sameCredentialInputs(submitted, admitted) {
  const expected = credentialInputs(submitted);
  try {
    return isDeepStrictEqual(expected, credentialInputs(admitted));
  } catch {
    // Normalizing a malformed mount or environment entry can quote its value.
    return false;
  }
}

const seenAuditIds = new Set();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function checkTenant(name, pod, expected) {
  const uid = name === "wrong creator UID" ? pins.operatorUid : pins.creatorUid;
  const user =
    name === "wrong creator" || name === "operator ordinary control" ? undefined : controller;
  const { code, data, auditIds } = await api(
    "POST",
    `/api/v1/namespaces/${pod.metadata.namespace}/pods?dryRun=All&fieldValidation=Strict`,
    pod,
    user,
    uid,
  );
  const [auditId] = auditIds;
  if (auditIds.length !== 1 || !uuid.test(auditId) || seenAuditIds.has(auditId)) {
    throw new Error(`${name}: expected a unique Audit-ID`);
  }
  seenAuditIds.add(auditId);
  if (expected === null) {
    if (
      code !== 201 ||
      data.kind !== "Pod" ||
      data.metadata?.namespace !== pod.metadata.namespace ||
      data.spec?.runtimeClassName !== pod.spec.runtimeClassName
    ) {
      throw new Error(`${name}: expected a successful dry-run Pod CREATE`);
    }
    if (!sameCredentialInputs(pod.spec, data.spec)) {
      throw new Error(`${name}: admitted Pod credential references or mounts changed`);
    }
    console.log(`${name} approved (HTTP ${code}) Audit-ID=${auditId}`);
    return;
  }
  const message = data.message ?? "";
  // Match one complete attribution. A webhook or another policy can quote a valid denial.
  const denial = message.replace(/^pods(?: "[A-Za-z0-9.-]*")? is forbidden: /, "");
  // v1.36 assigns this probe's generateName plus a five-character random suffix.
  const psaPrefix = /^pods "stock-check-[bcdfghjklmnpqrstvwxz2456789]{5}" is forbidden: /.exec(
    message,
  );
  const psa = 'violates PodSecurity "baseline:v1.36": hostPath volumes (volume "extra")';
  const source =
    expected === "PSA"
      ? code === 403 && psaPrefix && message.slice(psaPrefix[0].length) === psa && psa
      : expected &&
        policyNames
          .map(
            (name) =>
              `ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: ${expected}`,
          )
          .find((candidate) => denial === candidate);
  if (
    data.kind !== "Status" ||
    data.status !== "Failure" ||
    code !== data.code ||
    !(
      (code === 403 && data.reason === "Forbidden") ||
      (code === 422 && data.reason === "Invalid")
    ) ||
    !source ||
    /evaluation error|failed to evaluate|failed expression/i.test(message) ||
    (data.details?.causes ?? []).some((c) =>
      /evaluation error|failed to evaluate|failed expression/i.test(c.message),
    )
  ) {
    throw new Error(`${name}: no exact admission denial for the expected source (HTTP ${code})`);
  }
  console.log(`${name} denied (HTTP ${code}, ${data.reason}, ${source}) Audit-ID=${auditId}`);
}

const checks = [];
function check(name, mutate, denial = "ValidatingAdmissionPolicy 'oce-strands-box'") {
  checks.push(() => runCheck(name, mutate, denial));
}
function runCheck(name, mutate, denial) {
  const pod = structuredClone(approved);
  mutate?.(pod.spec.containers[1], pod.spec, pod);
  if (tenant) return checkTenant(name, pod, expectedRules[name] ?? denial);
  const impersonation = name === "wrong creator" ? [] : ["--as", controller];
  const { status, stderr, error } = spawnSync(
    "kubectl",
    [...impersonation, "create", "--dry-run=server", "-f", "-"],
    { input: JSON.stringify(pod), encoding: "utf8" },
  );
  if (error) throw error;
  if (denial ? status === 0 || !stderr.includes(denial) : status !== 0) {
    throw new Error(`${name} returned ${status}\n${stderr}`);
  }
  console.log(`${name} ${denial ? "denied" : "approved"}`);
}

check("rendered Agent", null, null);
check("wrong creator");
check("wrong tenant", (_, s, p) => {
  p.metadata.namespace = tenant ? foreignTenant : "default";
  if (tenant) s.containers[1].securityContext.procMount = "Default";
  delete s.serviceAccountName;
  delete s.serviceAccount;
});
check("wrong image", (c) => (c.image = "invalid.example/unapproved:latest"));
check("wrong launcher", (c) => (c.command = ["/bin/true"]));
check("lifecycle hook", (c) => (c.lifecycle = { postStart: { exec: { command: ["/bin/true"] } } }));
check("injected environment", (c) => c.env.push({ name: "UNEXPECTED", value: "test" }));
check("mount over launcher", (c) => (c.volumeMounts[0].mountPath = "/opt/oce"));
if (approved.spec.containers[1].env[0].name === "OCE_STRANDS_POD_UID") {
  check("material on sibling", (c, s) =>
    s.containers[0].volumeMounts.push(c.volumeMounts.find((m) => m.name === "stock-material")),
  );
  check("Box state on sibling", (_, s) =>
    s.containers[0].volumeMounts.push({ name: "box-state", mountPath: "/state", readOnly: true }),
  );
  check("aliased material", (_, s) =>
    s.volumes.push({ ...s.volumes.find((v) => v.name === "stock-material"), name: "extra" }),
  );
  check("foreign release", (_, s) => {
    s.volumes.find((v) => v.name === "stock-release").configMap.name = "other-release";
  });
  check("refresh on sibling", (_, s) => {
    const inputs = s.volumes.find((v) => v.name === "inputs").configMap.name;
    if (!s.volumes.some((v) => v.name === "stock-refresh")) {
      s.volumes.push({
        name: "stock-refresh",
        secret: {
          secretName: `${inputs}-refresh`,
          optional: true,
          defaultMode: 288,
          items: [{ key: "tokens.json", path: "tokens.json" }],
        },
      });
    }
    s.containers[0].volumeMounts.push({
      name: "stock-refresh",
      mountPath: "/run/strands-refresh",
      readOnly: true,
    });
  });
}
check("missing AppArmor", (c) => delete c.securityContext.appArmorProfile);
check("wrong seccomp", (c) => (c.securityContext.seccompProfile = { type: "RuntimeDefault" }));
check("unmasked sibling", (_, s) => (s.containers[0].securityContext.procMount = "Unmasked"));
check(
  "init capabilities",
  (_, s) => (s.initContainers[0].securityContext.capabilities.add = ["NET_BIND_SERVICE"]),
);
check("host volume", (_, s) => s.volumes.push({ name: "extra", hostPath: { path: "/tmp" } }));
check(
  "ordinary tenant enforcement",
  (_, s) => delete s.runtimeClassName,
  'violates PodSecurity "restricted:',
);
if (tenant) {
  // This control is otherwise a permitted Restricted Pod. Each mutation changes
  // only the property under test. A real rendered Gateway remains a separate check.
  function ordinary(_, spec, pod) {
    delete pod.metadata.labels;
    delete pod.metadata.annotations;
    const image = spec.containers[0].image;
    for (const key of Object.keys(spec)) delete spec[key];
    Object.assign(spec, {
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
    });
  }
  check("ordinary Restricted control", ordinary, null);
  check("operator ordinary control", ordinary, null);
  const init = (s) => {
    const container = { ...structuredClone(s.containers[0]), name: "init" };
    s.initContainers = [container];
    return container.securityContext;
  };
  for (const [name, mutate, rule] of [
    ["unmasked", (s) => (s.containers[0].securityContext.procMount = "Unmasked"), privilegeRule],
    [
      "named box-workload",
      (s) => {
        s.containers[0].name = "box-workload";
        s.containers[0].securityContext.procMount = "Unmasked";
      },
      privilegeRule,
    ],
    ["init unmasked", (s) => (init(s).procMount = "Unmasked"), privilegeRule],
    [
      "escalation",
      (s) => (s.containers[0].securityContext.allowPrivilegeEscalation = true),
      privilegeRule,
    ],
    ["no drop", (s) => delete s.containers[0].securityContext.capabilities.drop, privilegeRule],
    [
      "capability",
      (s) => (s.containers[0].securityContext.capabilities.add = ["CHOWN"]),
      privilegeRule,
    ],
    ["no seccomp", (s) => delete s.securityContext.seccompProfile, isolationRule],
    [
      "root",
      (s) => {
        s.hostUsers = true;
        s.securityContext.runAsUser = 0;
        s.securityContext.runAsNonRoot = false;
      },
      "Ordinary Pods must run as non-root",
    ],
    [
      "NFS",
      (s) => {
        s.hostUsers = true;
        s.volumes = [{ name: "foreign", nfs: { server: "fixture.invalid", path: "/" } }];
      },
      "Ordinary Pods require restricted volumes",
    ],
  ])
    check(
      "ordinary " + name,
      (...args) => {
        ordinary(...args);
        mutate(args[1]);
      },
      rule,
    );
  for (const [where, security] of [
    ["Pod", (s) => s.securityContext],
    ["container", (s) => s.containers[0].securityContext],
    ["init", init],
  ]) {
    for (const [field, profile] of [
      ["appArmorProfile", "oce-strands-box-v0.3.1"],
      ["seccompProfile", "oce-strands-box-v0.3.1.json"],
    ]) {
      check(
        `ordinary ${where} ${field}`,
        (...args) => {
          ordinary(...args);
          security(args[1])[field] = { type: "Localhost", localhostProfile: profile };
        },
        isolationRule,
      );
    }
  }
  check(
    "ordinary legacy security annotation",
    (...args) => {
      ordinary(...args);
      args[2].metadata.annotations = {
        "container.seccomp.security.alpha.kubernetes.io/ordinary": "runtime/default",
      };
    },
    "No legacy security profile annotations",
  );
  check("wrong creator UID", null, placementRule);
  check(
    "wrong node pool",
    (_, s) =>
      (s.nodeSelector[pins.nodeSelectorKey] =
        pins.nodeSelectorValue === "wrong" ? "different" : "wrong"),
    placementRule,
  );
  check("rendered Agent after refusals", null, null);
}
for (const run of checks) await run();
