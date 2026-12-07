import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import type {
  V1ConfigMap,
  V1Namespace,
  V1PersistentVolume,
  V1PersistentVolumeClaim,
  V1PodList,
  V1PodSpec,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";

const workspace = "/home/node/workspace";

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

// Node strips the types before serialization. Send this check and synthetic inputs on stdin.
// Return only the failing stage, never file contents or exception text.
async function checkFiles(root: string, uid: number, files: Files) {
  const fs = await import("node:fs");
  const { own, peer, marker, content, phase } = files;
  let stage = "workspace owner";
  try {
    process.chdir(root);
    const dir = fs.statSync(".");
    assert.ok(process.getuid?.() === uid && dir.uid === uid && (dir.mode & 0o777) === 0o700);
    stage = "USER.md";
    const user = fs.lstatSync("USER.md");
    assert.ok(user.isFile() && user.uid === uid && fs.readFileSync("USER.md", "utf8") === content);
    stage = "own marker";
    if (phase === "initial") {
      assert.throws(() => fs.lstatSync(own), { code: "ENOENT" });
      return "verified";
    }
    const path = own + "/marker";
    if (phase === "seed") {
      fs.mkdirSync(own, { mode: 0o700 });
      fs.writeFileSync(path, marker, { flag: "wx", mode: 0o600 });
    }
    assert.ok(fs.lstatSync(own).isDirectory());
    const file = fs.lstatSync(path);
    assert.ok(file.isFile() && file.uid === uid && fs.readFileSync(path, "utf8") === marker);
    fs.closeSync(fs.openSync(path, "r+"));
    // Open the same relative paths on both sides without truncating even a visible peer.
    stage = "peer path";
    for (const mode of ["r", "r+"]) {
      assert.throws(() => fs.closeSync(fs.openSync(peer + "/marker", mode)), { code: "ENOENT" });
    }
    assert.throws(() => fs.lstatSync(peer), { code: "ENOENT" });
    return "verified";
  } catch {
    return stage;
  }
}

export function fileProgram(root: string, uid: number, files: Files) {
  return `import assert from "node:assert/strict"; console.log(await (${checkFiles})(...${JSON.stringify([root, uid, files])}));`;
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
  tenant: string,
  uid: string,
  namespace: string,
  signal: AbortSignal,
) {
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
      const meta = get("namespace", tenant).metadata;
      assert.ok(
        meta?.uid === uid &&
          !meta.deletionTimestamp &&
          meta.annotations?.["openclaw.dev/namespace-id"] === namespace &&
          meta.labels?.["pod-security.kubernetes.io/enforce"] === "restricted",
        "Check the approved Restricted tenant.",
      );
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
    const stage = ["workspace owner", "USER.md", "own marker", "peer path"].includes(result)
      ? result
      : "observation";
    assert.ok(result === "verified", `${pod} ${files.phase} failed at ${stage}.`);
  }
  return { inventory, inspect, probe };
}
