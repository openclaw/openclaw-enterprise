import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import type {
  V1ConfigMap,
  V1Namespace,
  V1PersistentVolume,
  V1PersistentVolumeClaim,
  V1PodList,
  V1PodSpec,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import {
  kubernetesNamespaceName,
  StockKubernetesNamespace,
  validateGatewayRouting,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { gatewayRouting, routedOptions } from "./kubernetes-routed-options.ts";

const workspace = "/home/node/workspace";
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

type Tenant = { namespaceId: string; namespaceName: string; namespaceUid: string };

// Neither the observed labels nor the first Agent can select the test's trust boundary.
export function workspaceChecks(tenant: Tenant, sourceId?: string, gateway?: string) {
  const { namespaceId, namespaceName, namespaceUid } = tenant;
  let commissioned: StockKubernetesNamespace | undefined;
  if (sourceId !== undefined || gateway !== undefined) {
    assert.ok(
      sourceId?.startsWith("cs_") && uuid.test(sourceId.slice(3)) && gateway,
      "Supply both the shared model Source ID and the commissioned Gateway namespace/name.",
    );
    const [gatewayNamespace, gatewayName, extra] = gateway.split("/");
    assert.ok(
      gatewayNamespace && gatewayName && extra === undefined,
      "Expected Gateway namespace/name.",
    );
    const routing = { ...gatewayRouting, gatewayNamespace, gatewayName };
    validateGatewayRouting(routing);
    assert.ok(namespaceName === kubernetesNamespaceName(namespaceId), "Wrong tenant name.");
    commissioned = StockKubernetesNamespace.from(
      routedOptions({
        gatewayRouting: routing,
        stockTenantAdmission: { ...tenant, policyVersion: "v1.36" },
      }),
    );
    assert.ok(commissioned);
  }

  function verifyNamespace(observed: V1Namespace) {
    if (commissioned) {
      commissioned.verify(namespaceId, observed);
      return;
    }
    const meta = observed.metadata;
    assert.ok(
      meta?.uid === namespaceUid &&
        !meta.deletionTimestamp &&
        meta.annotations?.["openclaw.dev/namespace-id"] === namespaceId &&
        meta.labels?.["pod-security.kubernetes.io/enforce"] === "restricted",
      "Check the approved Restricted tenant.",
    );
  }

  function verifyManagedAuth(auth: unknown) {
    if (sourceId !== undefined) {
      assert.ok(
        isDeepStrictEqual(auth, { method: "credential_source", sourceId }),
        "Expected the pinned shared model Source.",
      );
    }
  }

  function verifyRevision(revision: Record<string, unknown>) {
    const sandbox = commissioned
      ? "strands-box-sandbox-stock-model-source-v1"
      : "strands-box-sandbox-stock-model-credential-preview-v1";
    assert.ok(revision.sandboxDriverId === sandbox, "Unexpected stock Box Sandbox Driver.");
    verifyManagedAuth(revision.harnessAuth);
  }

  // Only the original revision can still be draining. A successor or a changed
  // saved Source means the next deploy would no longer test the same binding.
  function stopSettled(
    agent: string,
    current: { principal: string; revision: string },
    state: Record<string, unknown>,
  ) {
    assert.ok(
      sourceId !== undefined &&
        state.namespaceId === namespaceId &&
        state.id === agent &&
        state.servicePrincipalId === current.principal &&
        state.status === "active" &&
        state.desiredRuntimeState === "stopped" &&
        (state.activeRevisionId === current.revision || state.activeRevisionId === undefined),
      "Unexpected Agent state during managed Stop.",
    );
    verifyManagedAuth(state.harnessAuth);
    return state.activeRevisionId === undefined;
  }

  return {
    namespaceId,
    namespaceName,
    sourceId,
    verifyNamespace,
    verifyManagedAuth,
    verifyRevision,
    stopSettled,
  };
}

function identity(value: string | undefined) {
  assert.ok(
    typeof value === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(value),
    "Missing Kubernetes identity.",
  );
  return value;
}

// Check both the rendered Pod template and the admitted Pod against the file layout.
export function workspaceClaim(spec: V1PodSpec) {
  assert.ok(spec.hostUsers === false && spec.runtimeClassName === "oce-strands-box");
  const claims = spec.volumes?.filter((v) => v.persistentVolumeClaim);
  assert.ok(claims?.length === 1);
  const volume = claims[0]!;
  assert.ok(!volume.persistentVolumeClaim?.readOnly);
  const listener = spec.containers.find((c) => c.name === "agent");
  assert.ok(
    listener &&
      !listener.volumeMounts?.some((m) => m.name === volume.name || m.mountPath === workspace),
  );
  const node = spec.initContainers?.find((c) => c.name === "workspace-node");
  const box = spec.containers.find((c) => c.name === "box-workload");
  for (const role of [node, box]) {
    const mount = role?.volumeMounts?.find((m) => m.mountPath === workspace);
    assert.ok(
      mount && mount.name === volume.name && mount.subPath === "workspace" && !mount.readOnly,
    );
  }
  const sessions = box?.volumeMounts?.find((m) => m.mountPath === "/home/node/.codex/sessions");
  assert.ok(sessions && sessions.name === volume.name && sessions.subPath === "codex-sessions");
  return identity(volume.persistentVolumeClaim?.claimName);
}

type Files = {
  own: string;
  peer: string;
  marker: string;
  content: string;
  phase: "initial" | "seed" | "check";
};

// Node has no openat binding. On Linux, open one component at a time through
// the held parent descriptor. Check names only to detect replacement. Always
// read, write and sync the same descriptors that passed the ownership checks.
function pinFiles(uid: number) {
  const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_NOCTTY } = fs.constants;
  const held: { path: string; fd: number }[] = [];

  function child(parent: number, name: string) {
    assert.ok(name && name !== "." && name !== ".." && !name.includes("/"));
    return `/proc/self/fd/${parent}/${name}`;
  }

  function open(path: string, flags: number) {
    const fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY, 0o600);
    held.push({ path, fd });
    return fd;
  }

  function directory(path: string) {
    assert.ok(path.startsWith("/"));
    let fd = open("/", O_DIRECTORY);
    for (const name of path.slice(1).split("/")) {
      fd = open(child(fd, name), O_DIRECTORY);
    }
    return fd;
  }

  function privateDirectory(fd: number) {
    const dir = fs.fstatSync(fd);
    assert.ok(dir.isDirectory() && dir.uid === uid && (dir.mode & 0o777) === 0o700);
  }

  function regular(fd: number, mode?: number) {
    const file = fs.fstatSync(fd);
    assert.ok(file.isFile() && file.uid === uid && file.nlink === 1);
    assert.ok(mode === undefined || (file.mode & 0o777) === mode);
  }

  // A positional read also works after writing through the very same descriptor.
  function read(fd: number, expected: string) {
    const bytes = Buffer.from(expected);
    assert.equal(fs.fstatSync(fd).size, bytes.length);
    const actual = Buffer.alloc(bytes.length);
    assert.equal(fs.readSync(fd, actual, 0, actual.length, 0), actual.length);
    assert.ok(actual.equals(bytes));
    return actual.toString("utf8");
  }

  function verify() {
    for (const { path, fd } of held) {
      const file = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(path, { bigint: true });
      assert.ok(file.dev === named.dev && file.ino === named.ino);
    }
  }

  function close() {
    for (const { fd } of held.reverse()) {
      fs.closeSync(fd);
    }
  }

  return { child, open, directory, privateDirectory, regular, read, verify, close };
}

// Node strips the types before serialization. Send this check and synthetic inputs on stdin.
// Return only the failing stage, never file contents or exception text.
function checkFiles(root: string, uid: number, files: Files) {
  const { own, peer, marker, content, phase } = files;
  const { O_DIRECTORY, O_RDONLY, O_RDWR, O_CREAT, O_EXCL } = fs.constants;
  const pins = pinFiles(uid);
  let stage = "workspace owner";
  try {
    assert.equal(process.getuid?.(), uid);
    const dir = pins.directory(root);
    pins.privateDirectory(dir);
    stage = "USER.md";
    const user = pins.open(pins.child(dir, "USER.md"), O_RDONLY);
    pins.regular(user);
    pins.read(user, content);
    stage = "own marker";
    const path = pins.child(dir, own);
    if (phase === "initial") {
      assert.throws(() => pins.open(path, O_DIRECTORY), { code: "ENOENT" });
      stage = "path binding";
      pins.verify();
      return "verified";
    }
    if (phase === "seed") {
      fs.mkdirSync(path, { mode: 0o700 });
    }
    const parent = pins.open(path, O_DIRECTORY);
    pins.privateDirectory(parent);
    const flags = phase === "seed" ? O_RDWR | O_CREAT | O_EXCL : O_RDWR;
    const file = pins.open(pins.child(parent, "marker"), flags);
    pins.regular(file, 0o600);
    if (phase === "seed") {
      pins.verify();
      fs.writeFileSync(file, marker);
    }
    pins.read(file, marker);
    stage = "peer path";
    // Resolve the peer directory without following it, even on a failed probe.
    const other = pins.child(dir, peer);
    for (const mode of [O_RDONLY, O_RDWR]) {
      assert.throws(
        () => {
          const parent = pins.open(other, O_DIRECTORY);
          pins.open(pins.child(parent, "marker"), mode);
        },
        { code: "ENOENT" },
      );
    }
    assert.throws(() => pins.open(other, O_DIRECTORY), { code: "ENOENT" });
    stage = "path binding";
    pins.verify();
    return "verified";
  } catch {
    return stage;
  } finally {
    pins.close();
  }
}

export function fileProgram(root: string, uid: number, files: Files) {
  return `import assert from "node:assert/strict"; import * as fs from "node:fs";
    ${pinFiles}
    console.log((${checkFiles})(...${JSON.stringify([root, uid, files])}));`;
}

// The reporter discards ordinary output on success. Keep a separate operator
// record. Exclude competing writers and keep the trusted path stable throughout.
export function openReceipt(t: TestContext, path: string) {
  const pins = pinFiles(process.geteuid!());
  t.after(pins.close);
  const { O_RDWR, O_CREAT, O_EXCL } = fs.constants;
  let dir: number;
  let fd: number;
  try {
    assert.equal(resolve(path), path);
    dir = pins.directory(dirname(path));
    pins.privateDirectory(dir);
    fd = pins.open(pins.child(dir, basename(path)), O_RDWR | O_CREAT | O_EXCL);
    pins.regular(fd, 0o600);
    fs.fsyncSync(dir);
    pins.verify();
  } catch {
    throw new Error("Use a fresh absolute receipt path in a trusted private directory.");
  }

  let written = "";
  function read() {
    try {
      pins.privateDirectory(dir);
      pins.regular(fd, 0o600);
      const result = pins.read(fd, written);
      pins.verify();
      return result;
    } catch {
      throw new Error("Cannot verify the workspace receipt. Reconcile before continuing.");
    }
  }

  // Calls are serial. Flush and check every intent before dispatch, even if
  // no reply follows. A missing or replaced record stops the next operation.
  function save(event: Record<string, string | number | undefined>) {
    read();
    const line = JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n";
    try {
      fs.writeFileSync(fd, line);
      fs.fsyncSync(fd);
    } catch {
      throw new Error("Cannot preserve the workspace receipt. Reconcile before continuing.");
    }
    written += line;
    read();
  }

  return { save, read };
}

type Resources = {
  namespace: V1Namespace;
  pods: V1PodList;
  pvc: V1PersistentVolumeClaim;
  pv: V1PersistentVolume;
  configmap: V1ConfigMap;
};

export function cluster(
  config: string,
  context: string,
  checks: ReturnType<typeof workspaceChecks>,
  signal: AbortSignal,
) {
  const { namespaceId: namespace, namespaceName: tenant } = checks;
  const flags = ["--kubeconfig", config, "--context", context, "-n", identity(tenant)];
  function run(args: string[], input?: string) {
    signal.throwIfAborted();
    try {
      return execFileSync("kubectl", [...flags, ...args], {
        encoding: "utf8",
        stdio: "pipe",
        input,
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
      }).trim();
    } catch {
      throw new Error(`Workspace check failed during kubectl ${args[0]} ${args[1]}.`);
    }
  }

  function json<T>(args: string[]): T {
    const raw = run(args);
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("Invalid kubectl response.");
    }
  }
  type KubeConfig = {
    clusters: {
      cluster: { server: string; "insecure-skip-tls-verify"?: boolean; "proxy-url"?: string };
    }[];
  };
  const selected = json<KubeConfig>(["config", "view", "--minify", "-o", "json"]).clusters;
  const target = selected?.[0]?.cluster;
  assert.ok(
    selected?.length === 1 &&
      target &&
      /^https:\/\/(127\.0\.0\.1|\[::1\]):\d+\/?$/u.test(target.server) &&
      !target["insecure-skip-tls-verify"] &&
      !target["proxy-url"],
    "Select the disposable loopback cluster with TLS verification.",
  );

  function get<K extends keyof Resources>(kind: K, name?: string): Resources[K] {
    return json(["get", kind, ...(name ? [name] : []), "-o", "json"]);
  }

  async function inventory(retiring?: string) {
    const deadline = Date.now() + 120_000;
    for (;;) {
      checks.verifyNamespace(get("namespace", tenant));
      const pods = get("pods").items;
      // Successful deployment can precede removal of the exact old Pod.
      if (!retiring || !pods.some((p) => p.metadata?.uid === retiring)) {
        return pods;
      }
      assert.ok(Date.now() < deadline, "Previous Pod still present.");
      await delay(2000, undefined, { signal });
    }
  }

  function inspect(pods: V1PodList["items"], agent: string, revision: string) {
    const matching = pods.filter(({ metadata }) => {
      const labels = metadata?.labels;
      return (
        labels?.["openclaw.dev/namespace"] === namespace &&
        labels["openclaw.dev/agent"] === agent &&
        labels["openclaw.dev/revision"] === revision &&
        labels["openclaw.dev/strands-box"] !== undefined
      );
    });
    const [pod] = matching;
    assert.ok(
      matching.length === 1 &&
        pod?.metadata &&
        pod.spec &&
        !pod.metadata.deletionTimestamp &&
        pod.status?.phase === "Running" &&
        pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
      "Expected one ready stock Harness Pod.",
    );
    const name = workspaceClaim(pod.spec);
    // ReadWriteOnce permits multiple Pods on the same node.
    for (const other of pods) {
      assert.ok(
        other === pod ||
          (other.spec &&
            !other.spec.volumes?.some((v) => v.persistentVolumeClaim?.claimName === name)),
        "Another Pod references the workspace claim.",
      );
    }
    const pin = pod.spec.volumes?.find((v) => v.name === "listener-receipt");
    const receipt = get("configmap", identity(pin?.configMap?.name));
    const podUid = identity(pod.metadata.uid);
    assert.ok(
      receipt.immutable && !receipt.metadata?.deletionTimestamp && receipt.data?.podUid === podUid,
      "Listener receipt must pin this Pod.",
    );
    const claim = get("pvc", name);
    const owner = claim.metadata;
    assert.ok(
      owner &&
        !owner.deletionTimestamp &&
        claim.status?.phase === "Bound" &&
        owner.labels?.["openclaw.dev/namespace"] === namespace &&
        owner.labels["openclaw.dev/agent"] === agent &&
        owner.annotations?.["openclaw.dev/namespace-id"] === namespace &&
        owner.annotations["openclaw.dev/agent-id"] === agent,
      "Check the bound claim owner.",
    );
    const binding = get("pv", identity(claim.spec?.volumeName));
    const ref = binding.spec?.claimRef;
    const claimUid = identity(owner.uid);
    assert.ok(
      binding.status?.phase === "Bound" &&
        !binding.metadata?.deletionTimestamp &&
        ref?.uid === claimUid &&
        ref.name === name &&
        ref.namespace === tenant,
      "Check the reverse volume binding.",
    );
    return {
      pod: identity(pod.metadata.name),
      uid: podUid,
      receipt: identity(receipt.metadata?.uid),
      revision,
      storage: { claim: claimUid, volume: identity(binding.metadata?.uid) },
    };
  }

  function probe(pod: string, files: Files) {
    const input = `import { readFileSync } from "node:fs";
      const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\\n");
      if (!mounts.some(line => line.split(" ")[4] === "${workspace}")) { throw Error("Missing workspace mount"); }
      ${fileProgram(workspace, 1000, files)}`;
    const node = ["/usr/local/bin/node", "--jitless", "--input-type=module", "-"];
    const result = run(["exec", pod, "-i", "-c", "workspace-node", "--", ...node], input);
    const stage = [
      "workspace owner",
      "USER.md",
      "own marker",
      "peer path",
      "path binding",
    ].includes(result)
      ? result
      : "observation";
    assert.ok(result === "verified", `${pod} ${files.phase} failed at ${stage}.`);
  }
  return { inventory, inspect, probe };
}
