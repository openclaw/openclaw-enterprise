// Feed a rendered Agent Pod or Deployment on stdin. Run on the dedicated lab
// context as an operator authorized to impersonate the ReplicaSet controller.
import { spawnSync } from "node:child_process";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import {
  DNS_LABEL_RE,
  EVALUATION_ERROR_RE,
  type JsonObject,
  SERVICE_ACCOUNT_RE,
  STOCK_RULE_MESSAGES,
  type StockAdmissionPins,
  type StockTenantAdmission,
  extractUniqueAuditId,
  guardObjectName,
  isPlainObject,
  isValidManagedNamespace,
  ordinaryRestrictedPodSpec,
  parseJsonObject,
  requestUnixJson,
  validateStockTenantAndPins,
  vapDenialMessage,
  verifyPrivateSocket,
} from "./common.ts";

interface EnvEntry {
  name?: string;
  value?: string;
  valueFrom?: { fieldRef?: { apiVersion?: string; fieldPath?: string }; secretKeyRef?: JsonObject };
}

interface VolumeMount {
  name: string;
  mountPath: string;
  readOnly?: boolean;
}

interface ContainerSpec {
  name: string;
  image?: string;
  command?: string[];
  lifecycle?: JsonObject;
  env?: EnvEntry[];
  envFrom?: JsonObject[];
  volumeMounts?: VolumeMount[];
  securityContext?: {
    procMount?: string;
    allowPrivilegeEscalation?: boolean;
    appArmorProfile?: { type: string; localhostProfile?: string };
    seccompProfile?: { type: string; localhostProfile?: string };
    capabilities?: { drop?: string[]; add?: string[] };
  };
}

interface VolumeSpec {
  name: string;
  hostPath?: { path: string };
  nfs?: { server: string; path: string };
  emptyDir?: { medium?: string };
  persistentVolumeClaim?: { claimName?: string; readOnly?: boolean };
  secret?: { secretName?: string; defaultMode?: number; optional?: boolean; items?: JsonObject[] };
  configMap?: { name?: string; defaultMode?: number };
  projected?: { defaultMode?: number };
}

interface PodSpec {
  runtimeClassName?: string;
  serviceAccountName?: string;
  serviceAccount?: string;
  hostUsers?: boolean;
  automountServiceAccountToken?: boolean;
  nodeSelector?: Record<string, string>;
  securityContext?: {
    runAsNonRoot?: boolean;
    runAsUser?: number;
    appArmorProfile?: { type: string; localhostProfile?: string };
    seccompProfile?: { type: string; localhostProfile?: string };
  };
  containers: ContainerSpec[];
  initContainers?: ContainerSpec[];
  ephemeralContainers?: ContainerSpec[];
  volumes?: VolumeSpec[];
}

interface PodManifest {
  apiVersion: "v1";
  kind: "Pod";
  metadata: {
    generateName: string;
    namespace: string;
    labels?: unknown;
    annotations?: unknown;
  };
  spec: PodSpec;
}

type PodMutator = (box: ContainerSpec, spec: PodSpec, pod: PodManifest) => void;

const usage =
  "Usage: kubectl get deployment <name> -n <namespace> -o json | node deploy/runtime/strands-box/admission/check.ts [controller-service-account]";

// Compare credential sources and their consumers after admission, allowing the
// API's defaults and generated fields elsewhere on the returned Pod.
function credentialInputs(spec: PodSpec) {
  const copy = structuredClone(spec);
  const containers = (list: ContainerSpec[] = []) =>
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

function sameCredentialInputs(submitted: PodSpec, admitted: unknown): boolean {
  const expected = credentialInputs(submitted);
  try {
    if (!isPlainObject(admitted)) {
      return false;
    }
    return isDeepStrictEqual(expected, credentialInputs(admitted as unknown as PodSpec));
  } catch {
    // Normalizing a malformed mount or environment entry can quote its value.
    return false;
  }
}

class CheckError extends Error {}

async function main() {
  if (process.argv[2] === "-h" || process.argv[2] === "--help") {
    console.error(usage);
    return;
  }
  if (process.stdin.isTTY) {
    console.error(
      "Expected a JSON-encoded rendered Agent Pod or Deployment on stdin (stdin is a TTY).",
    );
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  const input = await text(process.stdin);
  if (input.trim().length === 0) {
    console.error(
      "Expected a JSON-encoded rendered Agent Pod or Deployment on stdin (received empty input).",
    );
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const controller = process.argv[2] ?? "system:serviceaccount:kube-system:replicaset-controller";
  if (process.argv.length > 3 || !SERVICE_ACCOUNT_RE.test(controller)) {
    throw new CheckError("Expected a valid controller ServiceAccount argument");
  }
  const resource = parseJsonObject(
    input,
    "Expected a JSON-encoded rendered Agent Pod or Deployment",
  );
  const template =
    isPlainObject(resource.spec) && isPlainObject(resource.spec.template)
      ? resource.spec.template
      : resource;
  if (
    !isPlainObject(resource.metadata) ||
    typeof resource.metadata.namespace !== "string" ||
    !isPlainObject(template.metadata) ||
    !isPlainObject(template.spec) ||
    !Array.isArray(template.spec.containers) ||
    template.spec.containers.length < 2
  ) {
    throw new CheckError("Expected a rendered Agent Pod or Deployment manifest on stdin");
  }
  const approved: PodManifest = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      generateName: "stock-check-",
      namespace: resource.metadata.namespace,
      labels: template.metadata.labels,
      annotations: template.metadata.annotations,
    },
    spec: template.spec as unknown as PodSpec,
  };

  // An operator-owned, private kubectl proxy Unix socket preserves the API Status.
  // Do not parse kubectl's localized stderr or log response bodies or authentication.
  const tenantInput = process.env.OCE_STOCK_TENANT_ADMISSION;
  const pinsInput = process.env.OCE_STOCK_ADMISSION_PINS;
  const pinError =
    "Expected bound v1.36 tenant, distinct creator and operator UIDs, private socket and separate test namespace";
  const rawTenant = tenantInput === undefined ? undefined : parseJsonObject(tenantInput, pinError);
  const rawPins = pinsInput === undefined ? undefined : parseJsonObject(pinsInput, pinError);
  const admissionSet = process.env.OCE_STOCK_ADMISSION_SET;
  if (
    admissionSet !== undefined &&
    (!["reserve", "both"].includes(admissionSet) || !rawTenant || !rawPins)
  ) {
    throw new CheckError(
      "OCE_STOCK_ADMISSION_SET must be unset, or reserve or both with tenant and admission pins",
    );
  }
  const rawSocketPath = process.env.OCE_STOCK_CHECK_SOCKET;
  const foreignTenant = process.env.OCE_STOCK_CHECK_FOREIGN_TENANT;

  let bound:
    | {
        tenant: StockTenantAdmission;
        pins: StockAdmissionPins;
        socketPath: string;
        foreignTenant: string;
      }
    | undefined;

  async function api(
    socketPath: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    user?: string,
    uid?: string,
  ) {
    try {
      return await requestUnixJson(socketPath, {
        method,
        path,
        body,
        impersonate: user && uid ? { name: user, uid } : undefined,
      });
    } catch (error) {
      throw new CheckError(error instanceof Error ? error.message : "Admission API request failed");
    }
  }

  if (
    rawTenant !== undefined ||
    rawPins !== undefined ||
    rawSocketPath !== undefined ||
    foreignTenant !== undefined
  ) {
    let verified: { tenant: StockTenantAdmission; pins: StockAdmissionPins };
    let socketPath: string;
    try {
      verified = validateStockTenantAndPins({
        tenant: rawTenant,
        pins: rawPins,
        namespace: resource.metadata.namespace,
        creator: controller,
        errorMessage: pinError,
      });
      if (
        !foreignTenant ||
        !DNS_LABEL_RE.test(foreignTenant) ||
        foreignTenant === verified.tenant.namespaceName
      ) {
        throw new Error(pinError);
      }
      socketPath = await verifyPrivateSocket(rawSocketPath, pinError);
    } catch (error) {
      throw new CheckError(error instanceof Error ? error.message : pinError);
    }
    const version = await api(socketPath, "GET", "/version");
    const ns = await api(socketPath, "GET", `/api/v1/namespaces/${verified.tenant.namespaceName}`);
    if (
      version.code !== 200 ||
      typeof version.data.gitVersion !== "string" ||
      !/^v1\.36\./.test(version.data.gitVersion) ||
      ns.code !== 200 ||
      !isValidManagedNamespace(ns.data, {
        tenant: verified.tenant,
        gatewayMembership: verified.pins.gatewayMembership,
        expectedEnforce: "baseline",
      })
    ) {
      throw new CheckError("Check socket must target the bound v1.36 tenant in its Baseline phase");
    }
    bound = { ...verified, socketPath, foreignTenant };
  }

  const primary = guardObjectName("", false);
  const reserve = guardObjectName("", true);
  const policyNames = admissionSet === "reserve" ? [reserve] : [primary];
  if (admissionSet === "both") {
    policyNames.push(reserve);
  }
  const expectedRules: Record<string, string> = {
    "wrong creator": STOCK_RULE_MESSAGES.creator,
    "wrong tenant": STOCK_RULE_MESSAGES.target,
    "wrong image": STOCK_RULE_MESSAGES.creator,
    "wrong launcher": STOCK_RULE_MESSAGES.launcher,
    "lifecycle hook": STOCK_RULE_MESSAGES.unprivileged,
    "injected environment": STOCK_RULE_MESSAGES.launcher,
    "mount over launcher": STOCK_RULE_MESSAGES.volumes,
    "material on sibling": STOCK_RULE_MESSAGES.staged,
    "Box state on sibling": STOCK_RULE_MESSAGES.staged,
    "aliased material": STOCK_RULE_MESSAGES.staged,
    "foreign release": STOCK_RULE_MESSAGES.staged,
    "refresh on sibling": STOCK_RULE_MESSAGES.staged,
    "missing AppArmor": STOCK_RULE_MESSAGES.profiles,
    "wrong seccomp": STOCK_RULE_MESSAGES.profiles,
    "unmasked sibling": STOCK_RULE_MESSAGES.profiles,
    "init capabilities": STOCK_RULE_MESSAGES.unprivileged,
    "host volume": "PSA",
    "ordinary tenant enforcement": STOCK_RULE_MESSAGES.ordinaryIsolation,
  };

  const seenAuditIds = new Set<string>();
  async function checkTenant(
    active: NonNullable<typeof bound>,
    name: string,
    pod: PodManifest,
    expected: string | null,
  ) {
    const uid = name === "wrong creator UID" ? active.pins.operatorUid : active.pins.creatorUid;
    const user =
      name === "wrong creator" || name === "operator ordinary control" ? undefined : controller;
    const { code, data, auditIds } = await api(
      active.socketPath,
      "POST",
      `/api/v1/namespaces/${pod.metadata.namespace}/pods?dryRun=All&fieldValidation=Strict`,
      pod,
      user,
      uid,
    );
    let auditId: string;
    try {
      auditId = extractUniqueAuditId(auditIds, seenAuditIds, name);
    } catch (error) {
      throw new CheckError(
        error instanceof Error ? error.message : `${name}: expected a unique Audit-ID`,
      );
    }
    if (expected === null) {
      const metadata = isPlainObject(data.metadata) ? data.metadata : undefined;
      const spec = isPlainObject(data.spec) ? data.spec : undefined;
      if (
        code !== 201 ||
        data.kind !== "Pod" ||
        metadata?.namespace !== pod.metadata.namespace ||
        spec?.runtimeClassName !== pod.spec.runtimeClassName
      ) {
        throw new CheckError(`${name}: expected a successful dry-run Pod CREATE`);
      }
      if (!sameCredentialInputs(pod.spec, spec)) {
        throw new CheckError(`${name}: admitted Pod credential references or mounts changed`);
      }
      console.log(`${name} approved (HTTP ${code}) Audit-ID=${auditId}`);
      return;
    }
    const message = typeof data.message === "string" ? data.message : "";
    // Match one complete attribution. A webhook or another policy can quote a valid denial.
    const denial = message.replace(/^pods(?: "[A-Za-z0-9.-]*")? is forbidden: /, "");
    // v1.36 assigns this probe's generateName plus a five-character random suffix.
    const psaPrefix = /^pods "stock-check-[bcdfghjklmnpqrstvwxz2456789]{5}" is forbidden: /.exec(
      message,
    );
    const psa = 'violates PodSecurity "baseline:v1.36": hostPath volumes (volume "extra")';
    const source =
      expected === "PSA"
        ? code === 403 && psaPrefix && message.slice(psaPrefix[0].length) === psa
          ? psa
          : undefined
        : policyNames
            .map((policyName) => vapDenialMessage(policyName, expected))
            .find((candidate) => denial === candidate);
    const details = isPlainObject(data.details) ? data.details : undefined;
    const causes = details?.causes;
    const causesValid =
      causes === undefined ||
      (Array.isArray(causes) &&
        causes.every(
          (cause) =>
            isPlainObject(cause) &&
            typeof cause.message === "string" &&
            !EVALUATION_ERROR_RE.test(cause.message) &&
            cause.message === source,
        ));
    if (
      data.kind !== "Status" ||
      data.status !== "Failure" ||
      code !== data.code ||
      !(
        (code === 403 && data.reason === "Forbidden") ||
        (code === 422 && data.reason === "Invalid")
      ) ||
      !source ||
      EVALUATION_ERROR_RE.test(message) ||
      !causesValid
    ) {
      throw new CheckError(
        `${name}: no exact admission denial for the expected source (HTTP ${code})`,
      );
    }
    console.log(
      `${name} denied (HTTP ${code}, ${String(data.reason)}, ${source}) Audit-ID=${auditId}`,
    );
  }

  const checks: Array<() => Promise<void> | void> = [];
  function check(
    name: string,
    mutate?: PodMutator | null,
    denial: string | null = "ValidatingAdmissionPolicy 'oce-strands-box'",
  ) {
    checks.push(() => runCheck(name, mutate ?? null, denial));
  }
  function runCheck(name: string, mutate: PodMutator | null, denial: string | null) {
    const pod = structuredClone(approved);
    mutate?.(pod.spec.containers[1]!, pod.spec, pod);
    if (bound) {
      return checkTenant(bound, name, pod, expectedRules[name] ?? denial);
    }
    const impersonation = name === "wrong creator" ? [] : ["--as", controller];
    const { status, stderr, error } = spawnSync(
      "kubectl",
      [...impersonation, "create", "--dry-run=server", "-f", "-"],
      { input: JSON.stringify(pod), encoding: "utf8" },
    );
    if (error) {
      throw error;
    }
    if (denial ? status === 0 || !stderr.includes(denial) : status !== 0) {
      throw new CheckError(`${name} returned ${status}\n${stderr}`);
    }
    console.log(`${name} ${denial ? "denied" : "approved"}`);
  }

  check("rendered Agent", null, null);
  check("wrong creator");
  check("wrong tenant", (_, s, p) => {
    p.metadata.namespace = bound ? bound.foreignTenant : "default";
    if (bound) {
      s.containers[1]!.securityContext!.procMount = "Default";
    }
    delete s.serviceAccountName;
    delete s.serviceAccount;
  });
  check("wrong image", (c) => {
    c.image = "invalid.example/unapproved:latest";
  });
  check("wrong launcher", (c) => {
    c.command = ["/bin/true"];
  });
  check("lifecycle hook", (c) => {
    c.lifecycle = { postStart: { exec: { command: ["/bin/true"] } } };
  });
  check("injected environment", (c) => {
    c.env!.push({ name: "UNEXPECTED", value: "test" });
  });
  check("mount over launcher", (c) => {
    c.volumeMounts![0]!.mountPath = "/opt/oce";
  });
  if (approved.spec.containers[1]!.env?.[0]?.name === "OCE_STRANDS_POD_UID") {
    check("material on sibling", (c, s) => {
      s.containers[0]!.volumeMounts!.push(
        c.volumeMounts!.find((m) => m.name === "stock-material")!,
      );
    });
    check("Box state on sibling", (_, s) => {
      s.containers[0]!.volumeMounts!.push({
        name: "box-state",
        mountPath: "/state",
        readOnly: true,
      });
    });
    check("aliased material", (_, s) => {
      s.volumes!.push({ ...s.volumes!.find((v) => v.name === "stock-material")!, name: "extra" });
    });
    check("foreign release", (_, s) => {
      s.volumes!.find((v) => v.name === "stock-release")!.configMap!.name = "other-release";
    });
    check("refresh on sibling", (_, s) => {
      const inputs = s.volumes!.find((v) => v.name === "inputs")!.configMap!.name!;
      if (!s.volumes!.some((v) => v.name === "stock-refresh")) {
        s.volumes!.push({
          name: "stock-refresh",
          secret: {
            secretName: `${inputs}-refresh`,
            optional: true,
            defaultMode: 288,
            items: [{ key: "tokens.json", path: "tokens.json" }],
          },
        });
      }
      s.containers[0]!.volumeMounts!.push({
        name: "stock-refresh",
        mountPath: "/run/strands-refresh",
        readOnly: true,
      });
    });
  }
  check("missing AppArmor", (c) => {
    delete c.securityContext!.appArmorProfile;
  });
  check("wrong seccomp", (c) => {
    c.securityContext!.seccompProfile = { type: "RuntimeDefault" };
  });
  check("unmasked sibling", (_, s) => {
    s.containers[0]!.securityContext!.procMount = "Unmasked";
  });
  check("init capabilities", (_, s) => {
    s.initContainers![0]!.securityContext!.capabilities!.add = ["NET_BIND_SERVICE"];
  });
  check("host volume", (_, s) => {
    s.volumes!.push({ name: "extra", hostPath: { path: "/tmp" } });
  });
  check(
    "ordinary tenant enforcement",
    (_, s) => {
      delete s.runtimeClassName;
    },
    'violates PodSecurity "restricted:',
  );
  if (bound) {
    const activePins = bound.pins;
    // This control is otherwise a permitted Restricted Pod. Each mutation changes
    // only the property under test. A real rendered Gateway remains a separate check.
    const ordinary: PodMutator = (_, spec, pod) => {
      delete pod.metadata.labels;
      delete pod.metadata.annotations;
      const image = spec.containers[0]!.image!;
      for (const key of Object.keys(spec) as Array<keyof PodSpec>) {
        delete spec[key];
      }
      Object.assign(spec, ordinaryRestrictedPodSpec(image));
    };
    check("ordinary Restricted control", ordinary, null);
    check("operator ordinary control", ordinary, null);
    const init = (s: PodSpec) => {
      const container = { ...structuredClone(s.containers[0]!), name: "init" };
      s.initContainers = [container];
      return container.securityContext!;
    };
    const ordinaryCases: ReadonlyArray<[string, (s: PodSpec) => void, string]> = [
      [
        "unmasked",
        (s) => {
          s.containers[0]!.securityContext!.procMount = "Unmasked";
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "named box-workload",
        (s) => {
          s.containers[0]!.name = "box-workload";
          s.containers[0]!.securityContext!.procMount = "Unmasked";
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "init unmasked",
        (s) => {
          init(s).procMount = "Unmasked";
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "escalation",
        (s) => {
          s.containers[0]!.securityContext!.allowPrivilegeEscalation = true;
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "no drop",
        (s) => {
          delete s.containers[0]!.securityContext!.capabilities!.drop;
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "capability",
        (s) => {
          s.containers[0]!.securityContext!.capabilities!.add = ["CHOWN"];
        },
        STOCK_RULE_MESSAGES.ordinaryPrivilege,
      ],
      [
        "no seccomp",
        (s) => {
          delete s.securityContext!.seccompProfile;
        },
        STOCK_RULE_MESSAGES.ordinaryIsolation,
      ],
      [
        "root",
        (s) => {
          s.hostUsers = true;
          s.securityContext!.runAsUser = 0;
          s.securityContext!.runAsNonRoot = false;
        },
        STOCK_RULE_MESSAGES.ordinaryNonRoot,
      ],
      [
        "NFS",
        (s) => {
          s.hostUsers = true;
          s.volumes = [{ name: "foreign", nfs: { server: "fixture.invalid", path: "/" } }];
        },
        STOCK_RULE_MESSAGES.ordinaryVolumes,
      ],
    ];
    for (const [name, mutate, rule] of ordinaryCases) {
      check(
        `ordinary ${name}`,
        (...args) => {
          ordinary(...args);
          mutate(args[1]);
        },
        rule,
      );
    }
    const profileTargets: ReadonlyArray<
      [
        string,
        (s: PodSpec) => {
          appArmorProfile?: { type: string; localhostProfile?: string };
          seccompProfile?: { type: string; localhostProfile?: string };
        },
      ]
    > = [
      ["Pod", (s) => s.securityContext!],
      ["container", (s) => s.containers[0]!.securityContext!],
      ["init", init],
    ];
    const profileFields: ReadonlyArray<["appArmorProfile" | "seccompProfile", string]> = [
      ["appArmorProfile", "oce-strands-box-v0.3.1"],
      ["seccompProfile", "oce-strands-box-v0.3.1.json"],
    ];
    for (const [where, security] of profileTargets) {
      for (const [field, profile] of profileFields) {
        check(
          `ordinary ${where} ${field}`,
          (...args) => {
            ordinary(...args);
            security(args[1])[field] = { type: "Localhost", localhostProfile: profile };
          },
          STOCK_RULE_MESSAGES.ordinaryIsolation,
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
      STOCK_RULE_MESSAGES.legacyAnnotations,
    );
    check("wrong creator UID", null, STOCK_RULE_MESSAGES.placement);
    check(
      "wrong node pool",
      (_, s) => {
        s.nodeSelector = {
          ...(s.nodeSelector ?? {}),
          [activePins.nodeSelectorKey]:
            activePins.nodeSelectorValue === "wrong" ? "different" : "wrong",
        };
      },
      STOCK_RULE_MESSAGES.placement,
    );
    check("rendered Agent after refusals", null, null);
  }
  for (const run of checks) {
    await run();
  }
}

try {
  await main();
} catch (error) {
  // Never leak raw stdin, environment JSON, or API payloads via uncaught parser errors.
  console.error(error instanceof CheckError ? error.message : "Admission check failed");
  process.exitCode = 1;
}
