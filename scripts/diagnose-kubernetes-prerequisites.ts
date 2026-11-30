#!/usr/bin/env node
import { spawn } from "node:child_process";
import { hash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createConnection, isIP, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";

type PeakAdditional = { jobs: number; replicaSets: number };
type DeploymentSelection = { namespace: string; name: string };
type CrdSelection = { name: string; version: string };
type ServiceDependency = {
  service: DeploymentSelection & { port: number };
  policy: DeploymentSelection;
  tls?: { secretName: string; serverName: string };
};

type ClientCertificate = {
  workload: DeploymentSelection & { kind: "Deployment" | "StatefulSet" };
  container: string;
  certificatePath: string;
};
type ProjectedCheck =
  | { kind: "controller"; selection: DeploymentSelection }
  | { kind: "serving"; selection: DeploymentSelection; serverName: string }
  | { kind: "client"; selection: ClientCertificate };
type ProjectionRequest = {
  policy: KubercSnapshot | null;
  check: ProjectedCheck;
  socketPrefix: string;
  kubeconfig: string;
  context: string;
  timeout: number;
};

type PlanInput = {
  kubeconfig?: unknown;
  context?: unknown;
  namespace?: unknown;
  gatewayClass?: { name?: unknown; controllerName?: unknown };
  controllers?: { namespace?: unknown; name?: unknown }[];
  crds?: { name?: unknown; version?: unknown }[];
  apiCidrs?: unknown;
  serviceDependency?: unknown;
  clientCertificate?: unknown;
  peakAdditional?: Partial<Record<keyof PeakAdditional, unknown>>;
  eks?: { clusterArn?: unknown; webhookCidrs?: unknown };
};

type EksTarget = { clusterArn: string; region: string; account: string; cluster: string };
type InventoryPlan = {
  mode: "inventory";
  kubeconfig: string;
  context: string;
  eks: EksTarget;
};

type DiagnosticPlan = {
  mode: "diagnose";
  kubeconfig: string;
  context: string;
  namespace: string;
  gatewayClass: { name: string; controllerName: string };
  controllers: DeploymentSelection[];
  crds: CrdSelection[];
  apiCidrs: string[];
  serviceDependency: ServiceDependency | undefined;
  clientCertificate: ClientCertificate | undefined;
  peakAdditional: PeakAdditional | undefined;
  eks: (EksTarget & { webhookCidrs: string[] }) | undefined;
};

type KubernetesMetadata = { uid?: string; generation?: number; deletionTimestamp?: string };
type NamedMetadata = KubernetesMetadata & {
  namespace?: string;
  name?: string;
  resourceVersion?: string;
};
type ResourceObservation = DeploymentSelection & {
  kind: "Service" | "NetworkPolicy" | "Secret" | ClientCertificate["workload"]["kind"];
  uid: string;
  resourceVersion: string;
};
type Condition = { type: string; status: string; observedGeneration?: number };
type NamedObject = {
  kind: string;
  apiVersion: string;
  metadata: NamedMetadata;
};
type TlsSecret = NamedObject & { data?: Record<string, unknown> };
type ClientWorkload = NamedObject & { spec?: unknown };
type SecretVolumeMapping = {
  name: string;
  optional: boolean;
  items: { key: string; path: string; invalidPath: boolean }[];
};

type KubeConnection = {
  server: string;
  "tls-server-name"?: string;
  "certificate-authority-data"?: string;
  "insecure-skip-tls-verify"?: boolean;
};

type KubeconfigView = {
  "current-context"?: string;
  clusters?: { cluster?: KubeConnection }[];
  users?: {
    user?: {
      token?: string;
      tokenFile?: string;
      exec?: { command?: string };
      "auth-provider"?: object;
      "client-certificate"?: string;
      "client-certificate-data"?: string;
      "client-key"?: string;
      "client-key-data"?: string;
      username?: string;
      password?: string;
    };
  }[];
};

type ApiService = {
  metadata?: NamedMetadata;
  spec: {
    type?: string;
    clusterIP: string;
    clusterIPs?: string[];
    selector?: Record<string, string>;
    ports?: { port: number; protocol?: string; targetPort?: number | string }[];
  };
};

type LabelSelector = { matchLabels?: Record<string, string>; matchExpressions?: unknown[] };
type EgressPeer = {
  ipBlock?: { cidr: string; except?: string[] };
  namespaceSelector?: LabelSelector;
  podSelector?: LabelSelector;
};
type NetworkPolicy = {
  metadata?: NamedMetadata;
  spec?: {
    podSelector?: LabelSelector;
    policyTypes?: string[];
    egress?: {
      to?: EgressPeer[];
      ports?: { protocol?: string; port?: number | string; endPort?: number }[];
    }[];
  };
};

type KubernetesList<T> = { metadata?: { continue?: string }; items: T[] };

type CustomResourceDefinition = {
  metadata?: KubernetesMetadata;
  status?: { conditions?: Condition[] };
  spec?: { versions?: { name: string; served: boolean }[] };
};

type GatewayClass = {
  metadata?: KubernetesMetadata;
  status?: { conditions?: Condition[] };
  spec?: { controllerName?: string };
};

type Deployment = NamedObject & {
  spec?: { replicas?: number };
  status?: {
    conditions?: Condition[];
    observedGeneration?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
    replicas?: number;
  };
};

type QuotaResource = "count/jobs.batch" | "count/replicasets.apps";
type QuotaQuantities = Partial<Record<QuotaResource, string>>;

type ResourceQuota = {
  metadata: { name: string; namespace: string };
  spec: {
    hard: QuotaQuantities;
    scopes?: string[];
    scopeSelector?: { matchExpressions?: unknown[] };
  };
  status?: { hard?: QuotaQuantities; used?: QuotaQuantities };
};

type EksCluster = {
  endpoint: string;
  arn: string;
  name: string;
  certificateAuthority?: { data?: string };
  resourcesVpcConfig: { vpcId: string; clusterSecurityGroupId: string };
};

type NetworkInterfaces = {
  NextToken?: string;
  NetworkInterfaces: { PrivateIpAddresses: { PrivateIpAddress: string }[] }[];
};

type CheckStatus = "passed" | "failed" | "unknown";
type QuotaLimit = {
  quota: string;
  resource: QuotaResource;
  additional: number | undefined;
} & ({ status: "unknown" } | { status: "passed" | "failed"; hard: string; used: string });

type CheckResult = {
  status: CheckStatus;
  summary: string;
  action?: string;
  resource?: string;
  missing?: string[];
  stale?: string[];
  limits?: QuotaLimit[];
  resources?: ResourceObservation[];
};

type CheckReport = CheckResult & { id: string };
// The address fields have the same shape as the prerequisite plan.
type AddressInventory = {
  context: string;
  checkedAt: string;
  apiCidrs: string[];
  eks: { clusterArn: string; webhookCidrs: string[] };
};

type DiagnosticReport = {
  expectedClusterArn?: unknown;
  context: string;
  namespace: string;
  checkedAt: string;
  checks: CheckReport[];
  limits: string[];
};

class DiagnosticError extends Error {}
const namePattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/;

// Kubernetes bounds the whole resource name. A TLS hostname also limits each label.
function isResourceName(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))
  );
}

function isDnsName(value: string): boolean {
  return value.length <= 253 && value.split(".").every((part) => dnsLabel.test(part));
}

function isObject(value: unknown, fields?: string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (!fields || Object.keys(value).every((key) => fields.includes(key)))
  );
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function requireName(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 253 || !namePattern.test(value)) {
    throw new DiagnosticError(`${field} must be a Kubernetes resource name`);
  }
  return value;
}

function requireCidrs(value: unknown, field: string): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (cidr: unknown) =>
        typeof cidr !== "string" || !cidr.endsWith("/32") || isIP(cidr.slice(0, -3)) !== 4,
    )
  ) {
    throw new DiagnosticError(`${field} must contain explicit IPv4 /32 CIDRs`);
  }
}

function requireSelection(value: unknown, field: "kubeconfig" | "context"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new DiagnosticError(`${field} is required`);
  }
  return value;
}

function requirePeakCount(count: unknown): number {
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new DiagnosticError(
      "peakAdditional must specify nonnegative integer jobs and replicaSets",
    );
  }
  return count;
}

function requireEksTarget(clusterArn: unknown): EksTarget {
  const arn =
    typeof clusterArn === "string"
      ? /^arn:(aws|aws-us-gov|aws-cn):eks:([a-z0-9-]+):(\d{12}):cluster\/([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/.exec(
          clusterArn,
        )
      : null;
  const [, , region, account, cluster] = arn ?? [];
  if (typeof clusterArn !== "string" || !region || !account || !cluster) {
    throw new DiagnosticError("eks.clusterArn must identify the intended EKS cluster");
  }
  return { clusterArn, region, account, cluster };
}

function serviceDependency(value: unknown): ServiceDependency | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value, ["service", "policy", "tls"])) {
    throw new DiagnosticError("serviceDependency accepts only service, policy and tls");
  }
  const { service, policy, tls } = value;
  if (!isObject(service, ["namespace", "name", "port"])) {
    throw new DiagnosticError("serviceDependency.service must specify namespace, name and port");
  }
  if (!isObject(policy, ["namespace", "name"])) {
    throw new DiagnosticError("serviceDependency.policy must specify namespace and name");
  }
  const serviceName = requireName(service.name, "serviceDependency.service.name");
  const serviceNamespace = requireName(service.namespace, "serviceDependency.service.namespace");
  const policyName = requireName(policy.name, "serviceDependency.policy.name");
  const policyNamespace = requireName(policy.namespace, "serviceDependency.policy.namespace");
  if (
    ![serviceName, serviceNamespace, policyNamespace].every((name) => dnsLabel.test(name)) ||
    !isResourceName(policyName)
  ) {
    throw new DiagnosticError(
      "serviceDependency requires valid Service, namespace and NetworkPolicy names",
    );
  }
  if (!isPort(service.port)) {
    throw new DiagnosticError(
      "serviceDependency.service.port must be a TCP port from 1 through 65535",
    );
  }
  const selection: ServiceDependency = {
    service: { namespace: serviceNamespace, name: serviceName, port: service.port },
    policy: { namespace: policyNamespace, name: policyName },
  };
  if (tls !== undefined) {
    if (!isObject(tls, ["secretName", "serverName"])) {
      throw new DiagnosticError("serviceDependency.tls must specify secretName and serverName");
    }
    const secretName = requireName(tls.secretName, "serviceDependency.tls.secretName");
    const serverName = typeof tls.serverName === "string" ? tls.serverName.toLowerCase() : "";
    if (!isResourceName(secretName) || !isDnsName(serverName) || isIP(serverName)) {
      throw new DiagnosticError(
        "serviceDependency.tls requires a Secret name and a DNS serverName",
      );
    }
    selection.tls = { secretName, serverName };
  }
  return selection;
}

function clientCertificate(value: unknown): ClientCertificate | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value, ["workload", "container", "certificatePath"])) {
    throw new DiagnosticError(
      "clientCertificate accepts only workload, container and certificatePath",
    );
  }
  const { workload, container, certificatePath } = value;
  if (!isObject(workload, ["kind", "name", "namespace"])) {
    throw new DiagnosticError("clientCertificate.workload must specify kind, name and namespace");
  }
  const { kind, name, namespace } = workload;
  if (
    (kind !== "Deployment" && kind !== "StatefulSet") ||
    typeof name !== "string" ||
    !isResourceName(name) ||
    typeof namespace !== "string" ||
    !dnsLabel.test(namespace) ||
    typeof container !== "string" ||
    !dnsLabel.test(container)
  ) {
    throw new DiagnosticError(
      "clientCertificate requires a named Deployment or StatefulSet and container",
    );
  }
  if (
    typeof certificatePath !== "string" ||
    Buffer.byteLength(certificatePath) > 1024 ||
    !posix.isAbsolute(certificatePath) ||
    certificatePath.endsWith("/") ||
    certificatePath.includes("\0") ||
    posix.normalize(certificatePath) !== certificatePath
  ) {
    throw new DiagnosticError(
      "clientCertificate.certificatePath must be a normalized absolute file path",
    );
  }
  return { workload: { kind, name, namespace }, container, certificatePath };
}

function validateConfig(value: unknown): DiagnosticPlan {
  if (
    !isObject(value, [
      "kubeconfig",
      "context",
      "namespace",
      "gatewayClass",
      "controllers",
      "crds",
      "apiCidrs",
      "serviceDependency",
      "clientCertificate",
      "peakAdditional",
      "eks",
    ])
  ) {
    throw new DiagnosticError(
      "The plan must be a JSON object with only supported top-level fields.",
    );
  }
  const config = value as PlanInput;
  const kubeconfig = requireSelection(config.kubeconfig, "kubeconfig");
  const context = requireSelection(config.context, "context");
  const namespace = requireName(config.namespace, "namespace");
  const gatewayName = requireName(config.gatewayClass?.name, "gatewayClass.name");
  const controllerName = config.gatewayClass?.controllerName;
  if (typeof controllerName !== "string" || !controllerName.includes("/")) {
    throw new DiagnosticError("gatewayClass.controllerName is required");
  }
  if (
    !Array.isArray(config.controllers) ||
    config.controllers.length === 0 ||
    config.controllers.length > 20
  ) {
    throw new DiagnosticError("controllers must select between one and twenty Deployments");
  }
  const controllers = config.controllers.map((controller) => ({
    namespace: requireName(controller.namespace, "controllers.namespace"),
    name: requireName(controller.name, "controllers.name"),
  }));
  if (!Array.isArray(config.crds) || config.crds.length === 0 || config.crds.length > 20) {
    throw new DiagnosticError("crds must select between one and twenty required CRDs");
  }
  const crds = config.crds.map((crd) => ({
    name: requireName(crd.name, "crds.name"),
    version: requireName(crd.version, "crds.version"),
  }));
  const apiCidrs = config.apiCidrs;
  requireCidrs(apiCidrs, "apiCidrs");
  let peakAdditional: PeakAdditional | undefined;
  if (config.peakAdditional !== undefined) {
    peakAdditional = {
      jobs: requirePeakCount(config.peakAdditional?.jobs),
      replicaSets: requirePeakCount(config.peakAdditional?.replicaSets),
    };
  }
  let eks: DiagnosticPlan["eks"];
  if (config.eks !== undefined) {
    const { clusterArn, webhookCidrs } = config.eks;
    const target = requireEksTarget(clusterArn);
    requireCidrs(webhookCidrs, "eks.webhookCidrs");
    eks = { ...target, webhookCidrs };
  }
  return {
    mode: "diagnose",
    kubeconfig,
    context,
    namespace,
    gatewayClass: { name: gatewayName, controllerName },
    controllers,
    crds,
    apiCidrs,
    serviceDependency: serviceDependency(config.serviceDependency),
    clientCertificate: clientCertificate(config.clientCertificate),
    peakAdditional,
    eks,
  };
}

const commandEnv: NodeJS.ProcessEnv = { ...process.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" };
type KubercSnapshot = {
  executable: string;
  clientIdentity: string;
  source: string;
  copy: string;
  sha256: string;
};
type ReadCommand = {
  executable: string;
  argv0?: "kubectl";
  env: NodeJS.ProcessEnv;
  prefix: string[];
  policy: KubercSnapshot | null;
};
const withoutKuberc: ReadCommand = {
  executable: "kubectl",
  env: { ...commandEnv, KUBECTL_KUBERC: "false", KUBERC: "off" },
  prefix: [],
  policy: null,
};

// Once a required policy is lost, even an independent diagnostic check must stop.
class KubercError extends DiagnosticError {}
const policyChanged =
  "The required kuberc or kubectl changed or became unreadable. Check both and start a new run.";
const projectionPolicyFailure = 3;

async function readKuberc(path: string): Promise<Buffer> {
  // Do not follow a final symlink, block on a FIFO or read an unbounded stream.
  await using file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const info = await file.stat();
  if (!info.isFile() || info.size < 1 || info.size > 65536) {
    throw new KubercError("KUBERC must identify a nonempty regular policy file of at most 64 KiB.");
  }
  const bytes = Buffer.alloc(info.size + 1);
  // Reject a short read or growth instead of parsing a prefix as a policy.
  const { bytesRead } = await file.read(bytes);
  if (bytesRead !== info.size) {
    throw new KubercError("The required kuberc changed during the read.");
  }
  return bytes.subarray(0, bytesRead);
}

function isPolicyEntry(entry: unknown): boolean {
  if (!isObject(entry, ["name"]) || typeof entry.name !== "string") {
    return false;
  }
  const parts = entry.name.startsWith("/") ? entry.name.slice(1).split("/") : [entry.name];
  return parts.every((part) => /^[A-Za-z0-9_+.-]+$/u.test(part) && part !== "." && part !== "..");
}

function isPolicyOnly(text: string): boolean {
  const policy: unknown = JSON.parse(text);
  if (
    !isObject(policy, [
      "apiVersion",
      "kind",
      "credentialPluginPolicy",
      "credentialPluginAllowlist",
    ]) ||
    policy.apiVersion !== "kubectl.config.k8s.io/v1beta1" ||
    policy.kind !== "Preference"
  ) {
    return false;
  }
  const entries = policy.credentialPluginAllowlist;
  const supported =
    (policy.credentialPluginPolicy === "DenyAll" && entries === undefined) ||
    (policy.credentialPluginPolicy === "Allowlist" &&
      Array.isArray(entries) &&
      entries.length > 0 &&
      entries.every(isPolicyEntry));
  // All admitted keys and values are ASCII without whitespace. This round trip
  // rejects duplicate keys and escapes. Hand kubectl the original bytes.
  return supported && text.replace(/[ \t\r\n]/gu, "") === JSON.stringify(policy);
}

async function kubectlExecutable(): Promise<string> {
  // Resolve once so config view and the supervised proxy use the client checked
  // below. The operator must supply a trusted stock kubectl and trusted PATH.
  for (const directory of (commandEnv.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) {
      break;
    }
    try {
      return await realpath(`${directory}${sep}kubectl`);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        continue;
      }
      break;
    }
  }
  throw new KubercError("Required kuberc needs a trusted kubectl on an absolute PATH.");
}

// Qualify both plugin denial and a matching allowlist with each stock client.
const qualifiedKubectlVersions = ["v1.35.0", "v1.36.2", "v1.36.4"];

async function kubectlIdentity(path: string): Promise<string> {
  const { dev, ino, ctimeNs } = await stat(path, { bigint: true });
  return `${dev}:${ino}:${ctimeNs}`;
}

async function verifyPolicy(policy: KubercSnapshot | null) {
  if (policy === null) {
    return;
  }
  try {
    if (
      (await kubectlIdentity(policy.executable)) === policy.clientIdentity &&
      hash("sha256", await readKuberc(policy.source)) === policy.sha256 &&
      hash("sha256", await readKuberc(policy.copy)) === policy.sha256
    ) {
      return;
    }
  } catch {
    // Filesystem details and policy contents must stay out of reports.
  }
  throw new KubercError(policyChanged);
}

function requiredKubectl(policy: KubercSnapshot): ReadCommand {
  return {
    executable: policy.executable,
    argv0: "kubectl",
    prefix: ["--kuberc", policy.copy],
    env: { ...commandEnv, KUBECTL_KUBERC: "true", KUBERC: policy.copy },
    policy,
  };
}

async function withRequiredKuberc(
  directory: string,
  deadline: number,
  signal: AbortSignal,
): Promise<ReadCommand> {
  if (process.platform === "win32") {
    throw new KubercError("Required kuberc needs Unix file and socket support.");
  }
  const source = commandEnv.KUBERC;
  if (
    !source ||
    !isAbsolute(source) ||
    (commandEnv.KUBECTL_KUBERC !== undefined && commandEnv.KUBECTL_KUBERC !== "true")
  ) {
    throw new KubercError(
      "Policy enforcement requires an absolute KUBERC path and KUBECTL_KUBERC unset or true.",
    );
  }
  const copy = resolve(directory, "kuberc.json");
  let original: Buffer;
  try {
    original = await readKuberc(source);
    if (!isPolicyOnly(original.toString("utf8"))) {
      throw new Error();
    }
    await writeFile(copy, original, { flag: "wx", mode: 0o600 });
  } catch {
    throw new KubercError(
      "Required kuberc must be a readable, policy-only v1beta1 JSON Preference with DenyAll or a nonempty Allowlist.",
    );
  }
  const executable = await kubectlExecutable();
  const kubectl = requiredKubectl({
    executable,
    clientIdentity: await kubectlIdentity(executable),
    source,
    copy,
    sha256: hash("sha256", original),
  });
  // The client-only probe must never resolve the selected or ambient credentials.
  const result = parseJson<unknown>(
    await commandOutput(
      kubectl,
      ["--kubeconfig", "/dev/null", "version", "--client", "-o", "json"],
      deadline,
      signal,
    ),
  );
  const version = isObject(result) ? result.clientVersion : undefined;
  if (
    !isObject(version) ||
    version.major !== "1" ||
    version.gitTreeState !== "clean" ||
    version.platform !== "linux/amd64" ||
    typeof version.gitVersion !== "string" ||
    !qualifiedKubectlVersions.includes(version.gitVersion) ||
    version.minor !== version.gitVersion.split(".")[1]
  ) {
    throw new KubercError(
      `Required kuberc needs a trusted stock kubectl release for Linux amd64. Supported versions are ${qualifiedKubectlVersions.join(", ")}.`,
    );
  }
  return kubectl;
}

const outputLimit = 2 * 1024 * 1024;

// A credential plugin can inherit its parent's pipes. Bound both the wait and the
// captured bytes even when the CLI or a descendant never closes those pipes.
async function commandOutput(
  command: ReadCommand,
  args: string[],
  deadline: number,
  signal: AbortSignal,
  projection?: ProjectionRequest,
): Promise<string> {
  await verifyPolicy(command.policy);
  signal.throwIfAborted();
  const timeout = Math.min(projection ? projectionTimeout : 20_000, deadline - performance.now());
  if (timeout <= 0) {
    throw new DiagnosticError("The collection deadline expired.");
  }
  const grouped = process.platform !== "win32";
  const child = spawn(command.executable, [...command.prefix, ...args], {
    argv0: command.argv0,
    detached: grouped,
    stdio: projection ? ["ignore", "pipe", "ignore", "ipc"] : ["ignore", "pipe", "pipe"],
    env: command.env,
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let size = 0;
  const result = await new Promise<number | null>((resolve, reject) => {
    function stop(reason: string) {
      if (grouped && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
            child.kill("SIGKILL");
          }
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      cleanup();
      reject(new DiagnosticError(reason));
    }
    const timer = setTimeout(() => stop("The selected command exceeded its deadline."), timeout);
    const abort = () => stop("The collection was interrupted.");
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    signal.addEventListener("abort", abort, { once: true });
    for (const [stream, output] of [
      [child.stdout, stdout],
      [child.stderr, stderr],
    ] as const) {
      stream?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > outputLimit) {
          stop("The read exceeded the output limit.");
        } else {
          output.push(chunk);
        }
      });
    }
    child.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(
        new DiagnosticError(
          error.code === "ENOENT"
            ? "A required command is not installed."
            : "The command could not start.",
        ),
      );
    });
    child.once("close", (code) => {
      cleanup();
      resolve(code);
    });
    if (projection) {
      child.send(projection, (error) => {
        if (error) {
          stop("Could not start the private resource check.");
        }
      });
    }
  });
  if (projection && result === projectionPolicyFailure) {
    throw new KubercError(policyChanged);
  }
  await verifyPolicy(command.policy);
  if (result !== 0) {
    const text = Buffer.concat(stderr).toString();
    let reason = "The read failed or returned incomplete data.";
    if (/Forbidden|forbidden|AccessDenied|UnauthorizedOperation/.test(text)) {
      reason = "The selected identity is not authorized to read this resource.";
    } else if (/Unauthorized|must be logged in|ExpiredToken|InvalidClientTokenId/.test(text)) {
      reason = "The selected credentials could not authenticate.";
    } else if (/x509:|certificate|TLS handshake error/.test(text)) {
      reason = "The selected endpoint's TLS connection could not be verified.";
    } else if (
      /connection refused|no route to host|timeout|context deadline exceeded|no such host|Unable to connect to the server/i.test(
        text,
      )
    ) {
      reason = "The selected endpoint could not be reached.";
    }
    throw new DiagnosticError(reason);
  }
  return Buffer.concat(stdout).toString().trim();
}

// A proxy uses a single upstream round trip. Neither it nor node:http follows a
// redirect. Use a new, path-filtered socket per read to preserve token-file and
// exec credential reloading. The supervisor closes the group on parent death
// (stdin EOF) or deadline, including when a credential plugin is still running.
const proxySupervisor = `
  import { spawn } from "node:child_process";
  const [timeout, socketFd, executable, ...args] = process.argv.slice(1);
  const proxy = spawn(executable, args, {
    argv0: "kubectl",
    stdio: ["ignore", "ignore", "ignore", ...(socketFd === "3" ? [3] : [])],
  });
  const stop = () => process.kill(-process.pid, "SIGKILL");
  proxy.once("error", stop);
  proxy.once("exit", stop);
  process.stdin.once("end", stop).resume();
  setTimeout(stop, Number(timeout));
`;

async function kubernetesGet<T>(
  kubectl: ReadCommand,
  socket: string,
  kubeconfig: string,
  context: string,
  path: string,
  deadline: number,
  signal: AbortSignal,
  optional: boolean,
): Promise<T | null> {
  const timeout = Math.floor(Math.min(15_000, deadline - performance.now()));
  if (timeout <= 0) {
    throw new DiagnosticError("The collection deadline expired.");
  }
  if (process.platform === "win32") {
    throw new DiagnosticError("Kubernetes reads require a private Unix socket.");
  }
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  requestSignal.throwIfAborted();
  // Unix socket paths are limited in bytes. On Linux pin the same private
  // directory by descriptor and use the short procfs spelling on both ends.
  const useDirectoryFd = Buffer.byteLength(socket) > 103;
  if (useDirectoryFd && process.platform !== "linux") {
    throw new DiagnosticError(
      "The selected endpoint requires a shorter private TMPDIR for its Unix socket.",
    );
  }
  await using socketDirectory = useDirectoryFd
    ? await open(dirname(socket), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    : undefined;
  const socketName = basename(socket);
  const localSocket = socketDirectory
    ? `/proc/self/fd/${socketDirectory.fd}/${socketName}`
    : socket;
  const proxySocket = socketDirectory ? `/proc/self/fd/3/${socketName}` : socket;
  await verifyPolicy(kubectl.policy);
  requestSignal.throwIfAborted();
  const exactPath = path.replace(/\?.*$/u, "").replaceAll(".", "\\.");
  const proxy = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      proxySupervisor,
      String(timeout),
      socketDirectory ? "3" : "",
      kubectl.executable,
      ...kubectl.prefix,
      "--kubeconfig",
      kubeconfig,
      "--context",
      context,
      "proxy",
      "--append-server-path",
      "--unix-socket",
      proxySocket,
      `--accept-paths=^${exactPath}$`,
      // kubectl filters methods by rejection. Only the three letters of GET can pass.
      "--reject-methods=^(.?.?|.{4}.*|[^G]..|G[^E].|GE[^T])$",
    ],
    {
      detached: true,
      stdio: ["pipe", "ignore", "ignore", ...(socketDirectory ? [socketDirectory.fd] : [])],
      env: kubectl.env,
    },
  );
  proxy.stdin?.on("error", () => {});
  let closed = false;
  const settled = new Promise<void>((resolve) => {
    proxy.once("error", () => {});
    proxy.once("close", () => {
      closed = true;
      resolve();
    });
  });
  // bind creates the socket file before listen. Retry only local connection
  // failures during startup. No HTTP request exists until this loop finishes.
  async function connectProxy() {
    while (!closed) {
      requestSignal.throwIfAborted();
      const connection = createConnection(localSocket);
      try {
        await once(connection, "connect", { signal: requestSignal });
        return connection;
      } catch (error) {
        connection.destroy();
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")
        ) {
          throw error;
        }
      }
      await delay(20, undefined, { signal: requestSignal });
    }
    throw new DiagnosticError("The private transport to the selected endpoint could not start.");
  }

  let transport: Socket | undefined;
  try {
    const connection = await connectProxy();
    transport = connection;
    // The proxy can disconnect during the asynchronous policy check.
    connection.on("error", () => {});
    await verifyPolicy(kubectl.policy);
    if (connection.destroyed) {
      throw new DiagnosticError("The private transport to the selected endpoint closed.");
    }
    requestSignal.throwIfAborted();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(
        {
          createConnection: () => connection,
          path,
          headers: { host: "localhost", accept: "application/json" },
          signal: requestSignal,
        },
        resolve,
      ).once("error", reject);
    });
    const code = response.statusCode ?? 0;
    const optionalNotFound = code === 404 && optional;
    if (code !== 200 && !optionalNotFound) {
      response.destroy();
      if (code >= 300 && code < 400) {
        throw new DiagnosticError("The selected endpoint returned an unexpected redirect.");
      }
      if (code === 401 || code === 403) {
        throw new DiagnosticError(
          code === 401
            ? "The selected credentials could not authenticate."
            : "The selected identity is not authorized to read this resource.",
        );
      }
      throw new DiagnosticError(
        "The selected endpoint did not return a usable Kubernetes response.",
      );
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk)) {
        throw new DiagnosticError("The Kubernetes response could not be read.");
      }
      size += chunk.length;
      if (size > outputLimit) {
        throw new DiagnosticError("The read exceeded the output limit.");
      }
      chunks.push(chunk);
    }
    const resource = parseJson<unknown>(Buffer.concat(chunks).toString());
    if (optionalNotFound) {
      if (
        isObject(resource) &&
        resource.apiVersion === "v1" &&
        resource.kind === "Status" &&
        resource.status === "Failure" &&
        resource.reason === "NotFound" &&
        resource.code === 404
      ) {
        return null;
      }
      throw new DiagnosticError(
        "The selected endpoint did not confirm that the resource is absent.",
      );
    }
    if (
      !isObject(resource) ||
      typeof resource.apiVersion !== "string" ||
      !resource.apiVersion ||
      typeof resource.kind !== "string" ||
      !resource.kind ||
      !isObject(resource.metadata)
    ) {
      throw new DiagnosticError("The Kubernetes response did not contain a resource JSON object.");
    }
    return resource as T;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DiagnosticError) {
      throw error;
    }
    if (requestSignal.aborted) {
      throw new DiagnosticError("The selected endpoint did not respond before the deadline.");
    }
    throw new DiagnosticError("The read failed or returned incomplete data.");
  } finally {
    transport?.destroy();
    proxy.stdin?.end();
    await settled;
    // The enclosing run removes the directory even if this early unlink fails.
    await rm(localSocket, { force: true }).catch(() => {});
  }
}

function parseJson<T>(output: string): T {
  // Callers project only the fields they inspect. Keep incomplete or malformed
  // observations subject to each check's existing tests and error handling.
  const parsed: unknown = output ? JSON.parse(output) : null;
  return parsed as T;
}

async function readSelectedKubeconfig(
  kubectl: ReadCommand,
  config: Pick<DiagnosticPlan, "kubeconfig" | "context">,
  deadline: number,
  signal: AbortSignal,
): Promise<KubeconfigView> {
  const view = parseJson<KubeconfigView>(
    await commandOutput(
      kubectl,
      [
        "--kubeconfig",
        config.kubeconfig,
        "--context",
        config.context,
        "config",
        "view",
        "--raw",
        "--flatten",
        "--minify",
        "-o",
        "json",
      ],
      deadline,
      signal,
    ),
  );
  if (view?.["current-context"] !== config.context || !view.clusters?.[0]?.cluster) {
    throw new DiagnosticError("The selected kubeconfig context could not be resolved.");
  }

  // Flatten embeds CA and client certificate/key data. Explicit-file config view
  // leaves tokenFile and path-based exec commands relative to the original file.
  const user = view.users?.[0]?.user;
  const sourceDirectory = dirname(resolve(config.kubeconfig));
  if (user?.tokenFile && !isAbsolute(user.tokenFile)) {
    user.tokenFile = resolve(sourceDirectory, user.tokenFile);
  }
  if (user?.exec?.command?.includes(sep) && !isAbsolute(user.exec.command)) {
    user.exec.command = resolve(sourceDirectory, user.exec.command);
  }
  return view;
}

function verifiedHttpsEndpoint(server: string) {
  // Require the authority in the input that kubectl will parse. WHATWG URL
  // parsing alone accepts forms such as "https:1234", which kubectl can use
  // as a plaintext host and port.
  const [, authority, suffix = ""] = /^https:\/\/([^/?#]+)(.*)$/iu.exec(server) ?? [];
  if (!authority || /[@%]/u.test(authority) || /[?#\\\s\p{Cc}]/u.test(server)) {
    return undefined;
  }
  const url = URL.parse(server);
  return url?.hostname ? { url, authority, suffix } : undefined;
}

const namedResources = {
  CustomResourceDefinition: {
    apiVersion: "apiextensions.k8s.io/v1",
    plural: "customresourcedefinitions",
  },
  GatewayClass: { apiVersion: "gateway.networking.k8s.io/v1", plural: "gatewayclasses" },
  Deployment: { apiVersion: "apps/v1", plural: "deployments" },
  StatefulSet: { apiVersion: "apps/v1", plural: "statefulsets" },
  Service: { apiVersion: "v1", plural: "services" },
  NetworkPolicy: { apiVersion: "networking.k8s.io/v1", plural: "networkpolicies" },
  Secret: { apiVersion: "v1", plural: "secrets" },
  Namespace: { apiVersion: "v1", plural: "namespaces" },
};

function namedReader(kube: <T>(path: string, optional: boolean) => Promise<T | null>) {
  return async function getNamed<T>(
    kind: keyof typeof namedResources,
    { name, namespace }: { name: string; namespace?: string },
    optional = true,
  ): Promise<T | null> {
    const { apiVersion, plural } = namedResources[kind];
    const api = apiVersion === "v1" ? "/api/v1" : `/apis/${apiVersion}`;
    const scope = namespace === undefined ? api : `${api}/namespaces/${namespace}`;
    const item = await kube<T & NamedObject>(`${scope}/${plural}/${name}`, optional);
    if (
      item !== null &&
      (item.apiVersion !== apiVersion ||
        item.kind !== kind ||
        item.metadata.name !== name ||
        item.metadata.namespace !== namespace)
    ) {
      throw new DiagnosticError("The Kubernetes response does not identify the selected resource.");
    }
    return item;
  };
}

function observeResource(
  kind: ResourceObservation["kind"],
  selection: DeploymentSelection,
  metadata: NamedMetadata | undefined,
): ResourceObservation {
  if (
    metadata?.namespace !== selection.namespace ||
    metadata.name !== selection.name ||
    typeof metadata.uid !== "string" ||
    metadata.uid.length === 0 ||
    typeof metadata.resourceVersion !== "string" ||
    metadata.resourceVersion.length === 0
  ) {
    throw new DiagnosticError(
      "The response lacks the selected resource identity or resourceVersion.",
    );
  }
  return {
    kind,
    namespace: selection.namespace,
    name: selection.name,
    uid: metadata.uid,
    resourceVersion: metadata.resourceVersion,
  };
}

function exactLabels(selector: LabelSelector | undefined, labels: Record<string, string>): boolean {
  return (
    isDeepStrictEqual(selector?.matchLabels, labels) &&
    (selector?.matchExpressions === undefined || selector.matchExpressions.length === 0)
  );
}

function resourceFailure(resources: ResourceObservation[]) {
  return (summary: string, action: string): CheckResult => ({
    status: "failed",
    summary,
    action,
    resources,
  });
}

async function serviceEgress(
  selection: ServiceDependency,
  service: ApiService | null,
  readPolicy: () => Promise<NetworkPolicy | null>,
): Promise<CheckResult> {
  const serviceAction = "Verify the selected Service and its configuration with the Service owner.";
  const policyAction = "Verify the selected NetworkPolicy with the policy owner.";
  if (service === null) {
    return {
      status: "failed",
      summary: "The selected Service does not exist.",
      action: serviceAction,
    };
  }
  const resources = [observeResource("Service", selection.service, service.metadata)];
  const failure = resourceFailure(resources);
  if (service.metadata?.deletionTimestamp) {
    return failure("The selected Service is terminating.", serviceAction);
  }
  const spec = service.spec;
  if (!isObject(spec)) {
    throw new DiagnosticError("The response lacks a complete Service spec.");
  }
  if (spec.type === "ExternalName") {
    return failure(
      "The selected Service is an ExternalName alias and has no ClusterIP.",
      serviceAction,
    );
  }
  if (
    (spec.type !== undefined && !["ClusterIP", "NodePort", "LoadBalancer"].includes(spec.type)) ||
    !Array.isArray(spec.ports)
  ) {
    throw new DiagnosticError("The response lacks a complete Service spec.");
  }
  const addresses = spec.clusterIPs ?? [spec.clusterIP];
  if (
    !Array.isArray(addresses) ||
    addresses.some(
      (address) => address !== "None" && (typeof address !== "string" || !isIP(address)),
    )
  ) {
    throw new DiagnosticError("The response lacks a complete Service address inventory.");
  }
  const ipv4 = addresses.filter((address) => isIP(address) === 4);
  const ports = spec.ports.filter(
    ({ port, protocol = "TCP" }) => port === selection.service.port && protocol === "TCP",
  );
  if (
    ipv4.length !== 1 ||
    ports.length !== 1 ||
    !spec.selector ||
    Object.keys(spec.selector).length === 0
  ) {
    return failure(
      "The selected Service must have one IPv4 ClusterIP, the selected TCP port and a Pod selector.",
      serviceAction,
    );
  }
  const { selector } = spec;
  if (!isObject(selector) || Object.values(selector).some((value) => typeof value !== "string")) {
    throw new DiagnosticError("The response lacks a valid Service Pod selector.");
  }
  const cidr = `${ipv4[0]}/32`;
  const targetPort = ports[0]?.targetPort ?? selection.service.port;
  if (!isPort(targetPort) && (typeof targetPort !== "string" || !targetPort.length)) {
    throw new DiagnosticError("The response lacks a valid Service target port.");
  }
  const policy = await readPolicy();
  if (policy === null) {
    return failure("The selected NetworkPolicy does not exist.", policyAction);
  }
  resources.push(observeResource("NetworkPolicy", selection.policy, policy.metadata));
  if (policy.metadata?.deletionTimestamp) {
    return failure("The selected NetworkPolicy is terminating.", policyAction);
  }
  const policySpec = policy.spec;
  if (!isObject(policySpec?.podSelector) || !Array.isArray(policySpec.policyTypes)) {
    throw new DiagnosticError("The response lacks a complete NetworkPolicy spec.");
  }
  const rules = policySpec.policyTypes.includes("Egress") ? (policySpec.egress ?? []) : [];
  if (!Array.isArray(rules)) {
    throw new DiagnosticError("The response lacks a complete NetworkPolicy egress ruleset.");
  }
  // Match each peer and its port inside one rule, as rendered by service_edges.
  const grants = (port: number | string, matches: (peer: EgressPeer) => boolean) =>
    rules.some(
      (rule) =>
        rule.ports?.some(
          (entry) =>
            (entry.protocol ?? "TCP") === "TCP" &&
            entry.port === port &&
            (entry.endPort === undefined || entry.endPort === port),
        ) && rule.to?.some(matches),
    );
  const serviceGrant = grants(
    selection.service.port,
    (peer) =>
      peer.ipBlock?.cidr === cidr &&
      !peer.ipBlock.except?.length &&
      peer.namespaceSelector === undefined &&
      peer.podSelector === undefined,
  );
  const podGrant = grants(
    targetPort,
    (peer) =>
      peer.ipBlock === undefined &&
      exactLabels(peer.namespaceSelector, {
        "kubernetes.io/metadata.name": selection.service.namespace,
      }) &&
      exactLabels(peer.podSelector, selector),
  );
  const missing: string[] = [];
  if (!serviceGrant) {
    missing.push(`${cidr} TCP/${selection.service.port}`);
  }
  if (!podGrant) {
    missing.push(`${selection.service.namespace} Service-selected Pods TCP/${targetPort}`);
  }
  if (missing.length) {
    return {
      status: "failed",
      summary: "The selected NetworkPolicy lacks a required Service egress grant.",
      action:
        "Reconcile the exact Service /32 and destination Pod grants through the NetworkPolicy owner.",
      missing,
      resources,
    };
  }
  return {
    status: "passed",
    summary: "The selected NetworkPolicy has both required Service egress grants.",
    missing,
    resources,
  };
}

function inspectCertificate(
  selection: DeploymentSelection,
  secret: TlsSecret | null,
  purpose: { serverName: string } | { volume: SecretVolumeMapping },
): CheckResult {
  const secretAction = "Verify the selected TLS Secret with the certificate owner.";
  if (secret === null) {
    return {
      status: "failed",
      summary: "The selected TLS Secret does not exist.",
      action: secretAction,
    };
  }
  const resources = [observeResource("Secret", selection, secret.metadata)];
  const failure = resourceFailure(resources);
  if (secret.metadata?.deletionTimestamp) {
    return failure("The selected TLS Secret is terminating.", secretAction);
  }
  const data = secret.data;
  if (data !== undefined && !isObject(data)) {
    throw new DiagnosticError("The selected Secret has unreadable key data.");
  }
  if ("volume" in purpose) {
    const { items, optional } = purpose.volume;
    const itemPathAction = "Ask the workload owner to correct the Secret volume's item paths.";
    const paths = new Set<string>();
    for (const { key, path, invalidPath } of items) {
      const value = data && Object.hasOwn(data, key) ? data[key] : undefined;
      if (value === undefined && optional) {
        continue;
      }
      if (typeof value !== "string") {
        return failure(
          "The selected Secret volume maps a required key that the Secret lacks.",
          secretAction,
        );
      }
      if (invalidPath) {
        return failure(
          "A mapped item in the selected Secret volume has a NUL byte or exceeds the filesystem path length limit.",
          itemPathAction,
        );
      }
      paths.add(path);
    }
    for (const path of paths) {
      for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
        if (paths.has(parent)) {
          return failure(
            "The selected Secret volume maps one path as both a file and a directory.",
            itemPathAction,
          );
        }
      }
    }
  }
  const entry = data?.["tls.crt"];
  const certificate = typeof entry === "string" ? entry : "";
  const bytes = Buffer.from(certificate, "base64");
  const pem = bytes
    .toString("utf8")
    .match(/^\s*(-----BEGIN CERTIFICATE-----\s[\s\S]+?-----END CERTIFICATE-----)/u)?.[1];
  let leaf: X509Certificate;
  try {
    if (!pem || bytes.toString("base64") !== certificate) {
      throw new Error("invalid leaf");
    }
    leaf = new X509Certificate(pem);
  } catch {
    return failure(
      "The selected TLS Secret lacks a readable X.509 leaf in tls.crt.",
      "Ask the certificate owner to verify that tls.crt contains the public certificate.",
    );
  }
  const now = Date.now();
  const notBefore = leaf.validFromDate.getTime();
  const notAfter = leaf.validToDate.getTime();
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) {
    return failure("The selected TLS leaf has an unreadable validity window.", secretAction);
  }
  if (now < notBefore) {
    return failure(
      "The selected TLS leaf is not yet valid.",
      "Check the collection clock and ask the certificate owner to verify the leaf's validity window.",
    );
  }
  if (now > notAfter) {
    return failure(
      "The selected TLS leaf has expired.",
      "Ask the certificate owner to renew the expired leaf.",
    );
  }
  if ("serverName" in purpose) {
    if (!leaf.checkHost(purpose.serverName, { subject: "never", partialWildcards: false })) {
      return failure(
        "The selected TLS leaf lacks a DNS SAN matching the expected serverName.",
        "Confirm the expected serverName and ask the certificate owner to correct the DNS SAN if needed.",
      );
    }
    return {
      status: "passed",
      summary: "The selected TLS leaf is within its validity window and has a matching DNS SAN.",
      resources,
    };
  }
  const usages = leaf.keyUsage;
  // Node reports undefined for both absent and undecodable extensions.
  if (usages === undefined) {
    return {
      status: "unknown",
      summary:
        "The client certificate in the selected Secret is current. Its extended key usage does not establish client authentication suitability.",
      resources,
    };
  }
  if (!usages.includes("1.3.6.1.5.5.7.3.2") && !usages.includes("2.5.29.37.0")) {
    return failure(
      "The selected TLS leaf's extended key usage does not permit client authentication.",
      secretAction,
    );
  }
  return {
    status: "passed",
    summary:
      "The client certificate in the selected Secret is within its validity window and its extended key usage permits client use.",
    resources,
  };
}

function objectList(value: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(value) && value.every((entry) => isObject(entry)) ? value : undefined;
}

function mountedClientSecret(
  selection: ClientCertificate,
  workload: ClientWorkload,
): SecretVolumeMapping | undefined {
  const { spec } = workload;
  if (!isObject(spec) || !isObject(spec.template) || !isObject(spec.template.spec)) {
    throw new DiagnosticError("The selected workload response lacks its Pod template.");
  }
  const pod = spec.template.spec;
  const containers = objectList(pod.containers);
  const init = objectList(pod.initContainers ?? []);
  if (!containers || !init) {
    throw new DiagnosticError("The selected workload response lacks its Pod template containers.");
  }
  const selected = [
    ...containers,
    ...init.filter((item) => item.restartPolicy === "Always"),
  ].filter((item) => item.name === selection.container);
  const [container] = selected;
  if (selected.length !== 1 || !container) {
    return undefined;
  }
  const mounts = objectList(container.volumeMounts ?? []);
  if (!mounts) {
    throw new DiagnosticError("The response lacks valid mount paths in the selected container.");
  }
  const path = selection.certificatePath;
  const matching = [];
  for (const mount of mounts) {
    if (
      typeof mount.name !== "string" ||
      !dnsLabel.test(mount.name) ||
      typeof mount.mountPath !== "string" ||
      !posix.isAbsolute(mount.mountPath)
    ) {
      throw new DiagnosticError("The response lacks valid mount paths in the selected container.");
    }
    const directory = posix.normalize(mount.mountPath).replace(/\/$/u, "");
    if (path === directory || path.startsWith(`${directory}/`)) {
      matching.push({ mount, file: path.slice(directory.length + 1) });
    }
  }
  const [candidate] = matching;
  // Any other mount over the selected file makes ownership ambiguous.
  if (matching.length !== 1 || !candidate?.file) {
    return undefined;
  }
  const { mount, file } = candidate;
  if (
    [mount.subPath, mount.subPathExpr].some(
      (part) => part !== undefined && typeof part !== "string",
    )
  ) {
    throw new DiagnosticError("The selected volume mount has an invalid subpath.");
  }
  if (mount.subPath || mount.subPathExpr) {
    return undefined;
  }
  if (selection.workload.kind === "StatefulSet") {
    const claims = objectList(spec.volumeClaimTemplates ?? []);
    if (
      !claims ||
      !claims.every(({ metadata }) => isObject(metadata) && typeof metadata.name === "string")
    ) {
      throw new DiagnosticError("The response lacks a valid StatefulSet volume claim inventory.");
    }
    // The StatefulSet controller gives claims precedence over same-name Pod volumes.
    if (claims.some(({ metadata }) => isObject(metadata) && metadata.name === mount.name)) {
      return undefined;
    }
  }
  const volumes = objectList(pod.volumes ?? []);
  if (!volumes) {
    throw new DiagnosticError("The response lacks a valid Pod volume inventory.");
  }
  const matchingVolumes = volumes.filter((volume) => volume.name === mount.name);
  const secret = matchingVolumes.length === 1 ? matchingVolumes[0]?.secret : undefined;
  if (
    !isObject(secret) ||
    typeof secret.secretName !== "string" ||
    !isResourceName(secret.secretName)
  ) {
    return undefined;
  }
  const items = objectList(secret.items ?? []);
  if (!items || (secret.optional !== undefined && typeof secret.optional !== "boolean")) {
    throw new DiagnosticError("The response lacks the selected Secret volume's item mapping.");
  }
  const volume: SecretVolumeMapping = {
    name: secret.secretName,
    optional: secret.optional === true,
    items: [],
  };
  if (!items.length) {
    return file === "tls.crt" ? volume : undefined;
  }
  let certificateMapped = false;
  for (const { key, path: itemPath } of items) {
    if (typeof key !== "string" || key.length > 253 || !/^[\w.-]+(?![\s\S])/u.test(key)) {
      throw new DiagnosticError("The selected Secret volume has an invalid item key.");
    }
    if (
      typeof itemPath !== "string" ||
      !itemPath ||
      posix.isAbsolute(itemPath) ||
      itemPath.startsWith("..") ||
      itemPath.split("/").includes("..")
    ) {
      return undefined;
    }
    const target = posix.normalize(itemPath).replace(/\/$/u, "");
    if (target === "." || target.startsWith("..")) {
      return undefined;
    }
    if (target === file) {
      if (certificateMapped || key !== "tls.crt") {
        return undefined;
      }
      certificateMapped = true;
    }
    // The Kubernetes atomic writer measures raw paths before normalizing them.
    const invalidPath =
      itemPath.includes("\0") ||
      Buffer.byteLength(itemPath) > 4_096 ||
      itemPath.split("/").some((component) => Buffer.byteLength(component) > 255);
    volume.items.push({ key, path: target, invalidPath });
  }
  return certificateMapped ? volume : undefined;
}

const projectionTimeout = 45_000;

function unreadable(error: unknown): CheckResult {
  if (error instanceof KubercError) {
    throw error;
  }
  return {
    status: "unknown",
    summary:
      error instanceof DiagnosticError
        ? error.message
        : "The read failed or returned incomplete data.",
  };
}

function controllerReadiness(selection: DeploymentSelection, item: Deployment | null): CheckResult {
  if (item === null) {
    return {
      status: "failed",
      summary: "The selected controller Deployment does not exist.",
    };
  }
  const identity = observeResource("Deployment", selection, item.metadata);
  const desired = item.spec?.replicas ?? 1;
  const current =
    !item.metadata?.deletionTimestamp &&
    Number.isInteger(item.metadata?.generation) &&
    item.status?.observedGeneration === item.metadata?.generation;
  const available = item.status?.conditions?.some(
    (condition) => condition.type === "Available" && condition.status === "True",
  );
  const ready =
    current &&
    available &&
    desired > 0 &&
    item.status?.updatedReplicas === desired &&
    item.status?.availableReplicas === desired &&
    item.status?.replicas === desired;
  return {
    status: ready ? "passed" : "failed",
    summary: ready
      ? "All intended controller replicas are updated and available."
      : "The controller has not completed its current rollout.",
    resource: `${selection.namespace}/${selection.name}@${identity.uid}`,
  };
}

async function projectCheck(
  { policy, check, socketPrefix, kubeconfig, context, timeout }: ProjectionRequest,
  signal: AbortSignal,
): Promise<CheckResult> {
  if (
    basename(kubeconfig) !== "kubeconfig.json" ||
    dirname(socketPrefix) !== dirname(kubeconfig) ||
    !/^oce-prerequisites-[A-Za-z0-9]+$/u.test(basename(dirname(kubeconfig))) ||
    !/^\d+$/u.test(basename(socketPrefix))
  ) {
    throw new DiagnosticError("The selected observation requires a private collection directory.");
  }
  // Reuse the parent's qualified client and original policy digest. Opening a
  // new snapshot here would admit a policy loosened since the first API read.
  if (policy !== null && policy?.copy !== resolve(dirname(kubeconfig), "kuberc.json")) {
    throw new KubercError(policyChanged);
  }
  const kubectl = policy === null ? withoutKuberc : requiredKubectl(policy);
  if (
    kubectl.env.KUBERC !== commandEnv.KUBERC ||
    kubectl.env.KUBECTL_KUBERC !== commandEnv.KUBECTL_KUBERC
  ) {
    throw new KubercError(policyChanged);
  }
  const deadline = performance.now() + timeout;
  let readNumber = 0;
  const read = namedReader(<T>(path: string, optional: boolean) =>
    kubernetesGet<T>(
      kubectl,
      `${socketPrefix}-${++readNumber}`,
      kubeconfig,
      context,
      path,
      deadline,
      signal,
      optional,
    ),
  );

  if (check.kind === "controller") {
    return controllerReadiness(
      check.selection,
      await read<Deployment>("Deployment", check.selection),
    );
  }
  if (check.kind === "serving") {
    return inspectCertificate(check.selection, await read<TlsSecret>("Secret", check.selection), {
      serverName: check.serverName,
    });
  }
  const { selection } = check;
  const { kind, namespace } = selection.workload;
  const workload = await read<ClientWorkload>(kind, selection.workload);
  if (!workload) {
    return { status: "failed", summary: "The selected client workload does not exist." };
  }
  const identity = observeResource(kind, selection.workload, workload.metadata);
  const resources = [identity];
  if (workload.metadata.deletionTimestamp) {
    return {
      status: "failed",
      summary: "The selected client workload is terminating.",
      resources,
    };
  }
  try {
    const mount = mountedClientSecret(selection, workload);
    if (!mount) {
      return {
        status: "failed",
        summary:
          "The certificate path does not resolve to one mounted tls.crt Secret item in the selected container.",
        resources,
      };
    }
    const secretSelection = { namespace, name: mount.name };
    const secret = await read<TlsSecret>("Secret", secretSelection);
    const current = await read<ClientWorkload>(kind, selection.workload);
    if (
      !current ||
      current.metadata.deletionTimestamp ||
      !isDeepStrictEqual(observeResource(kind, selection.workload, current.metadata), identity)
    ) {
      throw new DiagnosticError(
        "The response could not bind the selected Secret to the observed workload volume. Run the check again.",
      );
    }
    const result = inspectCertificate(secretSelection, secret, { volume: mount });
    return { ...result, resources: [...resources, ...(result.resources ?? [])] };
  } catch (error) {
    signal.throwIfAborted();
    return { ...unreadable(error), resources };
  }
}

function quantity(value: unknown) {
  if (typeof value !== "string" || value.length > 100) {
    return undefined;
  }
  const match = /^(\d+)(?:\.(\d+))?(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei|[eE][+-]?\d+)?$/.exec(
    value,
  );
  if (!match) {
    return undefined;
  }
  const decimal: Record<string, number> = {
    n: -9,
    u: -6,
    m: -3,
    k: 3,
    M: 6,
    G: 9,
    T: 12,
    P: 15,
    E: 18,
  };
  const binary: Record<string, number> = { Ki: 10, Mi: 20, Gi: 30, Ti: 40, Pi: 50, Ei: 60 };
  const suffix = match[3] ?? "";
  let exponent = 0;
  const decimalExponent = decimal[suffix];
  if (decimalExponent !== undefined) {
    exponent = decimalExponent;
  } else if (/^[eE]/.test(suffix) && suffix !== "E") {
    exponent = Number(suffix.slice(1));
  }
  if (Math.abs(exponent) > 100) {
    return undefined;
  }
  const digits = match[2] ?? "";
  const binaryExponent = binary[suffix];
  return {
    text: value,
    numerator:
      BigInt(match[1] + digits) *
      (binaryExponent === undefined
        ? 10n ** BigInt(Math.max(0, exponent))
        : 2n ** BigInt(binaryExponent)),
    denominator: 10n ** BigInt(digits.length + Math.max(0, -exponent)),
  };
}

function ipv4HostCidrs(addresses: string[]): string[] {
  return [...new Set(addresses)].sort().map((address) => `${address}/32`);
}

function apiServiceIpv4({ spec }: ApiService): string[] {
  const addresses = spec?.clusterIPs === undefined ? [spec?.clusterIP] : spec.clusterIPs;
  if (
    !Array.isArray(addresses) ||
    addresses.length === 0 ||
    addresses[0] !== spec?.clusterIP ||
    addresses.some((address: unknown) => typeof address !== "string" || isIP(address) === 0)
  ) {
    throw new DiagnosticError("The Kubernetes Service address inventory is incomplete.");
  }
  return addresses.filter((address) => isIP(address) === 4);
}

function isCompleteList(
  value: unknown,
  version: string,
  kind: string,
): value is KubernetesList<unknown> {
  return (
    isObject(value) &&
    value.apiVersion === version &&
    value.kind === kind &&
    isObject(value.metadata) &&
    (value.metadata.continue === undefined || value.metadata.continue === "") &&
    (value.metadata.remainingItemCount === undefined || value.metadata.remainingItemCount === 0) &&
    Array.isArray(value.items)
  );
}

function apiEndpointSliceIpv4(list: unknown): string[] {
  const incomplete = "The API EndpointSlice inventory is incomplete.";
  if (!isCompleteList(list, "discovery.k8s.io/v1", "EndpointSliceList")) {
    throw new DiagnosticError(incomplete);
  }

  const ipv4: string[] = [];
  for (const slice of list.items) {
    if (
      !isObject(slice) ||
      !isObject(slice.metadata) ||
      typeof slice.metadata.name !== "string" ||
      !namePattern.test(slice.metadata.name) ||
      slice.metadata.namespace !== "default" ||
      !isObject(slice.metadata.labels) ||
      slice.metadata.labels["kubernetes.io/service-name"] !== "kubernetes" ||
      (slice.addressType !== "IPv4" && slice.addressType !== "IPv6") ||
      !Array.isArray(slice.endpoints)
    ) {
      throw new DiagnosticError(incomplete);
    }

    const family = slice.addressType === "IPv4" ? 4 : 6;
    for (const endpoint of slice.endpoints) {
      if (
        !isObject(endpoint) ||
        !Array.isArray(endpoint.addresses) ||
        endpoint.addresses.length === 0 ||
        endpoint.addresses.some(
          (address: unknown) => typeof address !== "string" || isIP(address) !== family,
        )
      ) {
        throw new DiagnosticError(incomplete);
      }
      if (family === 4) {
        ipv4.push(...endpoint.addresses);
      }
    }
  }
  return ipv4;
}

async function diagnose(
  config: DiagnosticPlan | InventoryPlan,
  directory: string,
  signal: AbortSignal,
  requireKuberc: boolean,
): Promise<DiagnosticReport | AddressInventory> {
  const deadline = performance.now() + 120_000;
  const kubectl = requireKuberc
    ? await withRequiredKuberc(directory, deadline, signal)
    : withoutKuberc;
  const kubeconfig = join(directory, "kubeconfig.json");
  const checks: CheckReport[] = [];
  let localFailure: CheckResult | undefined;
  let connection: KubeConnection | undefined;
  let selectedEndpoint: ReturnType<typeof verifiedHttpsEndpoint>;
  let blocker: { id: "eks-cluster-identity" | "kubernetes-api"; summary: string } | undefined;
  try {
    const view = await readSelectedKubeconfig(kubectl, config, deadline, signal);
    connection = view.clusters?.[0]?.cluster;
    selectedEndpoint = connection && verifiedHttpsEndpoint(connection.server);
    const user = view.users?.[0]?.user;
    const token = user?.token || user?.tokenFile;
    const certificate = user?.["client-certificate"] || user?.["client-certificate-data"];
    const key = user?.["client-key"] || user?.["client-key-data"];
    if (user?.["auth-provider"] !== undefined) {
      // Built-in providers can rotate credentials and persist the successor
      // into the selected file. The temporary copy cannot own that refresh.
      localFailure = {
        status: "failed",
        summary: "The selected context uses an unsupported built-in kubeconfig auth-provider.",
        action:
          "Ask the credential owner for a context using an exec plugin, token or client certificate.",
      };
    } else if (
      requireKuberc &&
      user?.exec &&
      (token || certificate || key || user.username || user.password)
    ) {
      // A second credential can authenticate the request without running the plugin.
      localFailure = {
        status: "failed",
        summary: "Required kuberc cannot use a context combining exec with other credentials.",
        action: "Ask the credential owner for a context with a single credential source.",
      };
    } else if (
      !requireKuberc &&
      user?.exec?.command &&
      commandEnv.KUBERC !== "off" &&
      commandEnv.KUBECTL_KUBERC !== "false"
    ) {
      // Require the operator to opt out before running an exec plugin with
      // kuberc disabled, even if no policy exists when the context is resolved.
      localFailure = {
        status: "failed",
        summary: "Choose how kubectl should authorize the selected credential plugin.",
        action:
          "Set KUBERC to the credential owner’s policy file, or use an approved non-plugin context. Set KUBECTL_KUBERC=false only if the owner permits disabling preferences.",
      };
    } else if (
      !selectedEndpoint ||
      connection?.["insecure-skip-tls-verify"] ||
      !(token || user?.exec?.command || (certificate && key) || (user?.username && user?.password))
    ) {
      localFailure = {
        status: "failed",
        summary:
          "The selected context requires a verified https:// endpoint and configured credentials.",
      };
    } else {
      signal.throwIfAborted();
      await writeFile(kubeconfig, JSON.stringify(view), { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof KubercError) {
      throw error;
    }
    localFailure = {
      status: "unknown",
      summary:
        error instanceof DiagnosticError
          ? error.message
          : "The selected kubeconfig could not be resolved into a private copy.",
    };
  }
  let readNumber = 0;
  function nextSocket() {
    if (blocker) {
      throw new DiagnosticError(blocker.summary);
    }
    return join(directory, String(++readNumber));
  }
  const kube = <T>(path: string, optional = false) => {
    return kubernetesGet<T>(
      kubectl,
      nextSocket(),
      kubeconfig,
      config.context,
      path,
      deadline,
      signal,
      optional,
    );
  };
  const getNamed = namedReader(kube);
  async function project(check: ProjectedCheck): Promise<CheckResult> {
    const request: ProjectionRequest = {
      policy: kubectl.policy,
      check,
      kubeconfig,
      context: config.context,
      socketPrefix: nextSocket(),
      timeout: Math.floor(Math.min(projectionTimeout, deadline - performance.now())),
    };
    return parseJson<CheckResult>(
      await commandOutput(
        { executable: process.execPath, env: kubectl.env, prefix: [], policy: kubectl.policy },
        [import.meta.filename],
        deadline,
        signal,
        request,
      ),
    );
  }

  async function check(
    id: string,
    action: string,
    inspect: () => Promise<CheckResult>,
  ): Promise<CheckResult> {
    signal.throwIfAborted();
    let result: CheckResult;
    try {
      result = await inspect();
    } catch (error) {
      signal.throwIfAborted();
      // Provider errors can contain credential-plugin output or private endpoints.
      result = unreadable(error);
    }
    checks.push({
      id,
      ...result,
      ...(result.status === "passed"
        ? {}
        : {
            action:
              result.action ??
              (blocker ? `Resolve ${blocker.id} before retrying this check.` : action),
          }),
    });
    return result;
  }
  function comparison(expected: string[], actual: string[]): CheckResult {
    const observed = new Set(actual);
    const configured = new Set(expected);
    const missing = [...observed].filter((cidr) => !configured.has(cidr)).sort();
    const stale = [...configured].filter((cidr) => !observed.has(cidr)).sort();
    return {
      status: missing.length || stale.length ? "failed" : "passed",
      summary:
        missing.length || stale.length
          ? "Configured addresses differ from the current inventory."
          : "Configured addresses match the current inventory.",
      missing,
      stale,
    };
  }

  let webhookCidrs: string[] | undefined;
  const eks = config.eks;
  if (eks) {
    const aws = async <T>(...args: string[]) =>
      parseJson<T>(
        await commandOutput(
          // Direct AWS calls retain the caller’s environment.
          { executable: "aws", env: commandEnv, prefix: [], policy: kubectl.policy },
          [
            ...args,
            "--region",
            eks.region,
            "--output",
            "json",
            "--no-cli-pager",
            "--cli-connect-timeout",
            "5",
            "--cli-read-timeout",
            "15",
          ],
          deadline,
          signal,
        ),
      );
    let verifiedCluster: EksCluster | undefined;
    const identity = await check(
      "eks-cluster-identity",
      "Verify the named EKS cluster and selected kubeconfig endpoint or tunnel TLS server name; never combine inventories from different clusters.",
      async () => {
        if (localFailure) {
          return {
            status: "unknown",
            summary: "The selected kubeconfig did not pass local validation.",
            action: "Resolve kubernetes-api before verifying EKS identity.",
          };
        }
        const identity = await aws<{ Account?: string } | null>("sts", "get-caller-identity");
        if (!/^\d{12}$/.test(identity?.Account ?? "")) {
          throw new Error("incomplete AWS identity");
        }
        if (identity?.Account !== eks.account) {
          return {
            status: "failed",
            summary: "The authenticated AWS account does not match the intended cluster ARN.",
          };
        }
        const { cluster } = await aws<{ cluster: EksCluster }>(
          "eks",
          "describe-cluster",
          "--name",
          eks.cluster,
        );
        const expected = verifiedHttpsEndpoint(cluster.endpoint);
        if (!connection || !selectedEndpoint || !expected) {
          throw new Error("incomplete selected connection");
        }
        const { url: endpoint, authority, suffix } = selectedEndpoint;
        const port = /^(?:127\.0\.0\.1|\[::1\]):([0-9]+)$/u.exec(authority)?.[1];
        const tunnel =
          isPort(Number(port)) && connection["tls-server-name"] === expected.url.hostname;
        const loopback = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]";
        const actualHost = connection["tls-server-name"] ?? endpoint.hostname;
        const caData = cluster.certificateAuthority?.data;
        const matches =
          cluster.arn === eks.clusterArn &&
          cluster.name === eks.cluster &&
          typeof caData === "string" &&
          caData.length > 0 &&
          connection["certificate-authority-data"] === caData &&
          (expected.suffix === "" || expected.suffix === "/") &&
          (suffix === "" || suffix === "/") &&
          (loopback ? tunnel : endpoint.href === expected.url.href) &&
          actualHost === expected.url.hostname;
        if (matches) {
          // Each API read uses the same private config verified here.
          verifiedCluster = cluster;
        }
        return {
          status: matches ? "passed" : "failed",
          summary: matches
            ? "The AWS account, cluster ARN, TLS endpoint and CA identify the intended EKS cluster."
            : "The cluster ARN, Kubernetes TLS endpoint or CA does not identify the intended EKS cluster.",
        };
      },
    );
    if (identity?.status === "passed") {
      await check(
        "webhook-addresses",
        "Refresh the named EKS control-plane interface inventory; reconcile infrastructure-owned webhook ingress /32s without widening them.",
        async () => {
          if (!verifiedCluster) {
            throw new Error("missing verified cluster");
          }
          const { vpcId, clusterSecurityGroupId } = verifiedCluster.resourcesVpcConfig;
          if (!/^vpc-[a-f0-9]+$/.test(vpcId) || !/^sg-[a-f0-9]+$/.test(clusterSecurityGroupId)) {
            throw new Error("incomplete EKS VPC inventory");
          }
          const result = await aws<NetworkInterfaces>(
            "ec2",
            "describe-network-interfaces",
            "--filters",
            `Name=vpc-id,Values=${vpcId}`,
            `Name=group-id,Values=${clusterSecurityGroupId}`,
            `Name=description,Values=Amazon EKS ${eks.cluster}`,
          );
          if (result.NextToken) {
            throw new DiagnosticError("The EKS webhook interface inventory is incomplete.");
          }
          const addresses = result.NetworkInterfaces.flatMap((item) => {
            if (!item.PrivateIpAddresses.length) {
              throw new Error("empty interface address inventory");
            }
            return item.PrivateIpAddresses.map((address) => address.PrivateIpAddress);
          });
          if (addresses.length === 0 || addresses.some((address) => isIP(address) !== 4)) {
            throw new DiagnosticError(
              "The EKS webhook interface inventory has no complete IPv4 address set.",
            );
          }
          webhookCidrs = ipv4HostCidrs(addresses);
          return "webhookCidrs" in eks
            ? comparison(eks.webhookCidrs, webhookCidrs)
            : { status: "passed", summary: "Collected the selected EKS webhook addresses." };
        },
      );
    } else {
      if (!localFailure) {
        blocker = {
          id: "eks-cluster-identity",
          summary: "The selected Kubernetes target could not be bound to the intended EKS cluster.",
        };
      }
      checks.push({
        id: "webhook-addresses",
        status: "unknown",
        summary: "The EKS cluster identity was not verified.",
        action: localFailure
          ? "Resolve kubernetes-api before verifying EKS identity and comparing webhook addresses."
          : "Resolve eks-cluster-identity before comparing webhook addresses.",
      });
    }
  }

  let service: ApiService | null | undefined;
  const api = await check(
    "kubernetes-api",
    "Verify the selected kubeconfig, credentials, TLS trust and private API route; retry this read from the intended operator network.",
    async () => {
      if (localFailure) {
        return localFailure;
      }
      service = await getNamed<ApiService>(
        "Service",
        { namespace: "default", name: "kubernetes" },
        false,
      );
      if (typeof service?.metadata?.uid !== "string" || !service.metadata.uid) {
        throw new Error("incomplete API Service");
      }
      return {
        status: "passed",
        summary: "The selected identity can read the Kubernetes API Service.",
      };
    },
  );

  if (
    !blocker &&
    (localFailure || (api.status === "unknown" && /endpoint|target|deadline/.test(api.summary)))
  ) {
    blocker = { id: "kubernetes-api", summary: api.summary };
  }

  async function readApiCidrs(): Promise<string[]> {
    if (api.status !== "passed") {
      throw new DiagnosticError(api.summary);
    }
    if (!service) {
      throw new Error("missing observed API Service");
    }
    const serviceIPs = apiServiceIpv4(service);
    const endpoints = apiEndpointSliceIpv4(
      await kube<unknown>(
        "/apis/discovery.k8s.io/v1/namespaces/default/endpointslices?labelSelector=kubernetes.io%2Fservice-name%3Dkubernetes",
      ),
    );
    if (!serviceIPs.length || !endpoints.length) {
      throw new DiagnosticError(
        "The Kubernetes Service or EndpointSlices have no complete IPv4 address set.",
      );
    }
    return ipv4HostCidrs([...serviceIPs, ...endpoints]);
  }

  if (config.mode === "inventory") {
    const incomplete = checks.find((check) => check.status !== "passed");
    if (incomplete) {
      const next = incomplete.action ? `\n  Next: ${incomplete.action}` : "";
      throw new DiagnosticError(`${incomplete.id}: ${incomplete.summary}${next}`);
    }
    if (!webhookCidrs) {
      throw new DiagnosticError("The EKS webhook interface inventory is incomplete.");
    }
    const apiCidrs = await readApiCidrs();
    return {
      context: config.context,
      checkedAt: new Date().toISOString(),
      apiCidrs,
      eks: { clusterArn: config.eks.clusterArn, webhookCidrs },
    };
  }

  for (const crd of config.crds) {
    await check(
      `crd:${crd.name}`,
      "Verify that the prerequisite installer established this CRD and serves the required API version.",
      async () => {
        const item = await getNamed<CustomResourceDefinition>("CustomResourceDefinition", crd);
        if (item === null) {
          return { status: "failed", summary: "The required CRD does not exist." };
        }
        const established =
          !item.metadata?.deletionTimestamp &&
          ["Established", "NamesAccepted"].every((type) =>
            item.status?.conditions?.some(
              (condition) => condition.type === type && condition.status === "True",
            ),
          );
        const served = item.spec?.versions?.some(
          (version) => version.name === crd.version && version.served,
        );
        return {
          status: established && served ? "passed" : "failed",
          summary:
            established && served
              ? "The established CRD serves the required API version."
              : "The required CRD is not established or does not serve the selected version.",
        };
      },
    );
  }

  await check(
    "gateway-class",
    "Inspect the selected GatewayClass owner and its controller; require a current Accepted condition before installing OCE.",
    async () => {
      const item = await getNamed<GatewayClass>("GatewayClass", config.gatewayClass);
      if (item === null) {
        return { status: "failed", summary: "The selected GatewayClass does not exist." };
      }
      if (!item.metadata?.generation || typeof item.spec?.controllerName !== "string") {
        throw new Error("incomplete GatewayClass");
      }
      const accepted = item.status?.conditions?.find((condition) => condition.type === "Accepted");
      const owner =
        !item.metadata.deletionTimestamp &&
        item.spec.controllerName === config.gatewayClass.controllerName;
      const fresh = accepted?.observedGeneration === item.metadata.generation;
      return {
        status: owner && fresh && accepted.status === "True" ? "passed" : "failed",
        summary:
          owner && fresh && accepted.status === "True"
            ? "The selected controller accepted this GatewayClass generation."
            : "The GatewayClass owner or current Accepted condition does not match.",
        resource: `${config.gatewayClass.name}@${item.metadata.uid}`,
      };
    },
  );

  for (const controller of config.controllers) {
    await check(
      `controller:${controller.namespace}/${controller.name}`,
      "Inspect this Deployment's rollout, Pods and events; restore its intended replicas before installing OCE.",
      () => project({ kind: "controller", selection: controller }),
    );
  }

  await check(
    "api-addresses",
    api.status === "passed"
      ? "Refresh the selected API Service and EndpointSlice inventory; reconcile the expected /32s and infrastructure-owned policies before installation."
      : "Resolve kubernetes-api before comparing API addresses.",
    async () => comparison(config.apiCidrs, await readApiCidrs()),
  );

  const dependency = config.serviceDependency;
  if (dependency) {
    const { service: selectedService, policy, tls } = dependency;
    await check(
      "service-egress",
      "Verify read access to the selected Service and NetworkPolicy, then retry the checks.",
      async () => {
        const observedService = await getNamed<ApiService>("Service", selectedService);
        return serviceEgress(dependency, observedService, () =>
          getNamed<NetworkPolicy>("NetworkPolicy", policy),
        );
      },
    );
    if (tls) {
      await check(
        "service-tls",
        "Verify named Secret read access or ask the certificate owner to run this check.",
        () =>
          project({
            kind: "serving",
            selection: { namespace: selectedService.namespace, name: tls.secretName },
            serverName: tls.serverName,
          }),
      );
    }
  }

  if (config.clientCertificate) {
    const selection = config.clientCertificate;
    await check(
      "client-certificate",
      "Verify the workload, certificate path and named read access with their owners, then retry.",
      () => project({ kind: "client", selection }),
    );
  }

  await check(
    "resource-quotas",
    "Inspect ResourceQuota status and planned chart requests in this namespace; ask its owner to resolve exhausted or unreported quotas.",
    async () => {
      const namespace = await getNamed<{ metadata?: KubernetesMetadata }>("Namespace", {
        name: config.namespace,
      });
      if (namespace === null) {
        return {
          status: "unknown",
          summary: "The target namespace does not exist; its admission quotas cannot be inspected.",
        };
      }
      const list = await kube<KubernetesList<ResourceQuota>>(
        `/api/v1/namespaces/${config.namespace}/resourcequotas`,
      );
      if (
        !isCompleteList(list, "v1", "ResourceQuotaList") ||
        namespace.metadata?.deletionTimestamp
      ) {
        throw new Error("incomplete quota inventory");
      }
      const limits: QuotaLimit[] = [];
      for (const quota of list.items) {
        if (
          quota.metadata?.namespace !== config.namespace ||
          typeof quota.metadata.name !== "string" ||
          !isResourceName(quota.metadata.name)
        ) {
          throw new Error("invalid quota identity");
        }
        for (const [resource, field] of [
          ["count/jobs.batch", "jobs"],
          ["count/replicasets.apps", "replicaSets"],
        ] as const) {
          if (!(resource in quota.spec.hard) && !(resource in (quota.status?.hard ?? {}))) {
            continue;
          }
          const additional = config.peakAdditional?.[field];
          const hardValue = quota.status?.hard?.[resource];
          const usedValue = quota.status?.used?.[resource];
          const limit = { quota: quota.metadata.name, resource, additional };
          const hard = quantity(hardValue);
          const configured = quantity(quota.spec.hard[resource]);
          const used = quantity(usedValue);
          if (
            !hard ||
            !configured ||
            !used ||
            additional === undefined ||
            hard.numerator * configured.denominator !== configured.numerator * hard.denominator ||
            quota.spec.scopes?.length ||
            quota.spec.scopeSelector?.matchExpressions?.length
          ) {
            limits.push({ ...limit, status: "unknown" });
            continue;
          }
          const needed = used.numerator + BigInt(additional) * used.denominator;
          limits.push({
            ...limit,
            status:
              needed * hard.denominator > hard.numerator * used.denominator ? "failed" : "passed",
            used: used.text,
            hard: hard.text,
          });
        }
      }
      if (limits.some((limit) => limit.status === "failed")) {
        return {
          status: "failed",
          summary: "At least one object quota cannot fit the planned peak.",
          limits,
        };
      }
      if (limits.some((limit) => limit.status === "unknown")) {
        return {
          status: "unknown",
          summary: "An object quota lacks a comparable limit, usage, scope or planned peak.",
          limits,
        };
      }
      return {
        status: "passed",
        summary: limits.length
          ? "Observed object quotas can fit the planned peak."
          : "No Job or ReplicaSet object quota is configured in this namespace.",
        limits,
      };
    },
  );

  return {
    ...(config.eks ? { expectedClusterArn: config.eks.clusterArn } : {}),
    context: config.context,
    namespace: config.namespace,
    checkedAt: new Date().toISOString(),
    checks,
    limits: [
      "Observations are not atomic and may change immediately.",
      "Address inventory does not verify NetworkPolicy enforcement, webhook admission or Pod connectivity.",
      ...(config.serviceDependency
        ? [
            "Verify the selected NetworkPolicy source Pod selector covers the calling workload.",
            "Verify policy enforcement, the served TLS leaf and its trust chain separately from the caller's network.",
          ]
        : []),
      ...(config.clientCertificate
        ? [
            "The client certificate check observes the workload template and Secret. Verify the mounted bytes, active process credentials, gateway client-CA policy, peer identity and mTLS RPC separately.",
          ]
        : []),
      "Quota observations do not predict chart admission, node capacity or storage availability.",
    ],
  };
}

const cancellation = new AbortController();
let signalExitCode: number | undefined;
const stopCollection = (exitCode: number) => () => {
  signalExitCode ??= exitCode;
  cancellation.abort();
};
const hangup = stopCollection(129);
const interrupt = stopCollection(130);
const terminate = stopCollection(143);
process.on("SIGHUP", hangup);
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      json: { type: "boolean", default: false },
      "inventory-eks": { type: "string" },
      "require-kuberc": { type: "boolean", default: false },
      kubeconfig: { type: "string" },
      context: { type: "string" },
    },
  });
  // An empty or conflicting selection must never fall back to unrestricted exec.
  const requireKuberc =
    values["require-kuberc"] ||
    (commandEnv.KUBERC !== undefined && commandEnv.KUBERC !== "off") ||
    (commandEnv.KUBECTL_KUBERC !== undefined && commandEnv.KUBECTL_KUBERC !== "false");
  let config: DiagnosticPlan | InventoryPlan;
  if (values["inventory-eks"] !== undefined && values.config === undefined && !values.json) {
    // Require an explicit choice before a mutable kubeconfig can select a plugin.
    if (!requireKuberc && commandEnv.KUBECTL_KUBERC !== "false") {
      throw new DiagnosticError(
        "Set KUBERC to the credential owner’s policy file, or obtain the inventory from the infrastructure owner. Running without preferences requires explicit KUBECTL_KUBERC=false and the credential owner’s permission.",
      );
    }
    config = {
      mode: "inventory",
      kubeconfig: requireSelection(values.kubeconfig, "kubeconfig"),
      context: requireSelection(values.context, "context"),
      eks: requireEksTarget(values["inventory-eks"]),
    };
  } else if (
    values.config &&
    values["inventory-eks"] === undefined &&
    values.kubeconfig === undefined &&
    values.context === undefined
  ) {
    config = validateConfig(JSON.parse(await readFile(values.config, "utf8")));
  } else {
    throw new DiagnosticError(
      "Usage: node scripts/diagnose-kubernetes-prerequisites.ts --config FILE [--json] [--require-kuberc] or --inventory-eks CLUSTER_ARN --kubeconfig FILE --context NAME [--require-kuberc]",
    );
  }
  const directory = await mkdtemp(join(tmpdir(), "oce-prerequisites-"));
  let report: DiagnosticReport | AddressInventory;
  let cleanupFailed = false;
  try {
    report = await diagnose(config, directory, cancellation.signal, requireKuberc);
  } finally {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch {
      process.stderr.write(
        `Could not remove the credential-bearing temporary directory ${JSON.stringify(directory)}. Remove only this directory when the process has stopped.\n`,
      );
      cleanupFailed = true;
    }
  }
  if (cleanupFailed) {
    throw new DiagnosticError("The private kubeconfig cleanup failed.");
  }
  cancellation.signal.throwIfAborted();
  if (!("checks" in report)) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Context ${JSON.stringify(report.context)}, namespace ${report.namespace}\n`,
    );
    if (report.expectedClusterArn) {
      process.stdout.write(`Expected EKS cluster ${report.expectedClusterArn}\n`);
    }
    for (const check of report.checks) {
      process.stdout.write(`${check.status.toUpperCase()} ${check.id}: ${check.summary}\n`);
      if (check.action) {
        process.stdout.write(`  Next: ${check.action}\n`);
      }
      for (const field of ["missing", "stale", "limits", "resources"] as const) {
        if (check[field]?.length) {
          process.stdout.write(`  ${field}: ${JSON.stringify(check[field])}\n`);
        }
      }
    }
    process.stdout.write(`${report.limits.join("\n")}\n`);
  }
  if (report.checks.some((check) => check.status === "failed")) {
    process.exitCode = 1;
  } else if (report.checks.some((check) => check.status === "unknown")) {
    process.exitCode = 2;
  }
}

try {
  if (process.connected && process.send && process.argv.length === 2) {
    // Only the private Node IPC channel starts a projection. The parent sends
    // the request after validating the public plan and copying the kubeconfig.
    const disconnected = new AbortController();
    const stop = () => disconnected.abort();
    const signal = AbortSignal.any([cancellation.signal, disconnected.signal]);
    process.once("disconnect", stop);
    try {
      const [request] = await once(process, "message", { signal });
      // Only the reduced result crosses stdout. The Secret stays in this child.
      const result = await projectCheck(request as ProjectionRequest, signal).catch(unreadable);
      signal.throwIfAborted();
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      if (!(error instanceof KubercError)) {
        throw error;
      }
      // Stop all checks even if the original policy was restored before exit.
      process.exitCode = projectionPolicyFailure;
    } finally {
      process.off("disconnect", stop);
      if (process.connected) {
        process.disconnect?.();
      }
    }
  } else {
    await main();
  }
} catch (error) {
  if (signalExitCode !== undefined) {
    process.exitCode = signalExitCode;
  } else {
    process.stderr.write(
      `Prerequisite command failed: ${error instanceof DiagnosticError ? error.message : "check command options and required inputs; a read may have returned incomplete data"}\n`,
    );
    process.exitCode = 2;
  }
} finally {
  process.off("SIGHUP", hangup);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}
