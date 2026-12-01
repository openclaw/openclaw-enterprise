import type { V1Volume } from "@kubernetes/client-node";
import { isIPv4 } from "node:net";
import type { AgentRevision, PlatformSnapshot } from "@openclaw-enterprise/contracts";
import { sha256Hex } from "@openclaw-enterprise/utils";
import { ConfigurationFailure } from "./failures.ts";

const simple = /^[a-z][a-z0-9-]{0,39}$/;
const variable = /^[A-Z][A-Z0-9_]{0,63}$/;
const unsafeVariable = /^(?:LD_|NODE_|PATH$|HOME$|OPENCLAW_|CODEX_|OCC_)/;

export function platformName(revisionId: string, integration: string, kind: string) {
  return `platform-${kind}-${sha256Hex(integration, 10)}-${sha256Hex(revisionId, 20)}`;
}

export function validatePlatformRuntime(revision: Readonly<AgentRevision>) {
  const ids = new Set<string>();
  const harnessNames = new Set<string>();
  const reject = (): never => {
    throw new ConfigurationFailure("Invalid or conflicting Platform runtime contribution.");
  };
  for (const snapshot of revision.platform ?? []) {
    const { id, runtime } = snapshot;
    if (
      !simple.test(id) ||
      ids.has(id) ||
      snapshot.agentId !== revision.agentId ||
      snapshot.namespaceId !== revision.namespaceId ||
      snapshot.revisionId !== revision.id
    ) {
      reject();
    }
    ids.add(id);
    const root = `/run/oce-platform/${id}/`;
    const volumes = new Set<string>();
    const secrets = new Set<string>();
    const companionNames = new Set<string>();
    const paths = new Set<string>();
    for (const { source, volume, file } of runtime.secrets) {
      if (
        source.namespaceId !== revision.namespaceId ||
        !simple.test(volume) ||
        !simple.test(file) ||
        volumes.has(volume) ||
        !source.version ||
        !source.backend.uid
      ) {
        reject();
      }
      volumes.add(volume);
      secrets.add(volume);
    }
    for (const { name, maxMiB } of runtime.ephemeral) {
      if (
        !simple.test(name) ||
        volumes.has(name) ||
        !Number.isInteger(maxMiB) ||
        maxMiB < 1 ||
        maxMiB > 16
      ) {
        reject();
      }
      volumes.add(name);
    }
    for (const mount of runtime.mounts) {
      const key = `${mount.target}:${mount.path}`;
      if (
        !volumes.has(mount.volume) ||
        !mount.path.startsWith(root) ||
        !simple.test(mount.path.slice(root.length)) ||
        paths.has(key) ||
        !["harness", "companion"].includes(mount.target) ||
        (mount.target === "harness" && (!mount.readOnly || secrets.has(mount.volume))) ||
        (mount.toolReadable &&
          (mount.target !== "harness" || !mount.readOnly || secrets.has(mount.volume))) ||
        (secrets.has(mount.volume) && !mount.readOnly)
      ) {
        reject();
      }
      paths.add(key);
    }
    const status = runtime.mounts.find(
      (mount) => mount.target === "harness" && runtime.condition.path === `${mount.path}/valid`,
    );
    if (
      !status ||
      !runtime.mounts.some(
        (mount) =>
          mount.volume === status.volume && mount.target === "companion" && !mount.readOnly,
      ) ||
      !Number.isInteger(runtime.condition.maxAgeSeconds) ||
      runtime.condition.maxAgeSeconds < 1 ||
      runtime.condition.maxAgeSeconds > 15
    ) {
      reject();
    }
    for (const { name, target, value } of runtime.environment) {
      const names = target === "harness" ? harnessNames : companionNames;
      if (
        !["harness", "companion"].includes(target) ||
        !variable.test(name) ||
        unsafeVariable.test(name) ||
        names.has(name) ||
        typeof value !== "string" ||
        value.includes("\0")
      ) {
        reject();
      }
      names.add(name);
    }
    if (
      !/^[a-z0-9][a-z0-9.\-/:]+@sha256:[a-f0-9]{64}$/.test(runtime.companion.image) ||
      runtime.companion.command.length !== 1 ||
      !/^\/usr\/local\/bin\/[a-z0-9-]+$/.test(runtime.companion.command[0] ?? "")
    ) {
      reject();
    }
    for (const { address, port, protocol } of runtime.egress) {
      if (
        !isIPv4(address) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        !["TCP", "UDP"].includes(protocol)
      ) {
        reject();
      }
    }
  }
}

export const leaseDirectory = "/run/oce-platform-lease";

/** tini exits with this supervisor. Container exit terminates every remaining descendant. */
export function gatedArguments(
  args: readonly string[],
  snapshots: readonly PlatformSnapshot[],
): string[] {
  const conditions = snapshots.map(({ runtime }) => runtime.condition);
  const program = `
    const fs = require("node:fs");
    const {spawn} = require("node:child_process");
    const conditions = ${JSON.stringify(conditions)};
    const lease = ${JSON.stringify(leaseDirectory + "/until")};
    let child;
    function valid() {
      try {
        const now = Date.now();
        const expiry = Number(fs.readFileSync(lease, "utf8"));
        if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 180000) return false;
        return conditions.every(({path,maxAgeSeconds}) => {
          const age = now - Number(fs.readFileSync(path, "utf8")) * 1000;
          return age >= 0 && age <= maxAgeSeconds * 1000;
        });
      } catch { return false; }
    }
    function tick() {
      if (!valid()) {
        if (child) { child.kill("SIGKILL"); process.exit(78); }
        return;
      }
      if (child) return;
      child = spawn(process.execPath, ["-e", ...process.argv.slice(1)], {stdio:"inherit"});
      child.on("error", () => process.exit(78));
      child.on("exit", code => process.exit(code ?? 1));
    }
    tick();
    setInterval(tick, 500);
  `;
  return [program, ...args];
}

export function platformPod(snapshots: readonly PlatformSnapshot[]) {
  const volumes: V1Volume[] = [];
  const harnessMounts: { name: string; mountPath: string; readOnly: boolean }[] = [];
  const harnessEnv: { name: string; value: string }[] = [];
  const companions: Record<string, unknown>[] = [];
  const revisionId = snapshots[0]!.revisionId;
  volumes.push({
    name: "platform-lease",
    secret: {
      secretName: platformName(revisionId, "all", "lease"),
      defaultMode: 0o440,
      items: [{ key: "until", path: "until" }],
    },
  });
  harnessMounts.push({ name: "platform-lease", mountPath: leaseDirectory, readOnly: true });
  for (const { id, runtime } of snapshots) {
    const name = (volume: string) => `pd-${sha256Hex(id, 10)}-${volume}`;
    for (const entry of runtime.secrets) {
      volumes.push({
        name: name(entry.volume),
        secret: {
          secretName: platformName(revisionId, id, entry.volume),
          defaultMode: 0o440,
          items: [{ key: entry.file, path: entry.file }],
        },
      });
    }
    for (const entry of runtime.ephemeral) {
      volumes.push({
        name: name(entry.name),
        emptyDir: { medium: "Memory", sizeLimit: `${entry.maxMiB}Mi` },
      });
    }
    const mounts = (target: "harness" | "companion") =>
      runtime.mounts
        .filter((m) => m.target === target)
        .map((m) => ({
          name: name(m.volume),
          mountPath: m.path,
          readOnly: m.readOnly,
        }));
    const env = (target: "harness" | "companion") =>
      runtime.environment
        .filter((item) => item.target === target)
        .map(({ name, value }) => ({ name, value }));
    harnessMounts.push(...mounts("harness"));
    harnessEnv.push(...env("harness"));
    companions.push({
      name: `platform-${id}`,
      image: runtime.companion.image,
      imagePullPolicy: "IfNotPresent",
      command: [...runtime.companion.command],
      env: env("companion"),
      volumeMounts: mounts("companion"),
      resources: {
        requests: { cpu: "10m", memory: "16Mi" },
        limits: { cpu: "100m", memory: "64Mi" },
      },
      securityContext: {
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
        seccompProfile: { type: "RuntimeDefault" },
      },
    });
  }
  return { volumes, harnessMounts, harnessEnv, companions };
}
