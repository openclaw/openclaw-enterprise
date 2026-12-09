import type {
  AgentRevision,
  PlatformManifest,
  RuntimeContribution,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import {
  NetworkDestinationRuleSchema,
  normalizeNetworkDestinationRules,
  SANDBOX_FACETS,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { checkConsumer, digest, validateManifest } from "./manifest.ts";

const strings = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }));
const schema = Type.Object(
  {
    images: strings,
    configMaps: strings,
    apiServerAudiences: strings,
    tokenAudiences: strings,
    maxTokenLifetimeSeconds: Type.Optional(Type.Integer({ minimum: 600, maximum: 86400 })),
    destinations: Type.Optional(Type.Array(NetworkDestinationRuleSchema)),
  },
  { additionalProperties: false },
);

export function platformResource(revisionId: string, driverId = "", name = "") {
  return "platform-" + digest([revisionId, driverId, name]).slice(0, 32);
}

function denied(): never {
  throw new Error("Platform contribution exceeds Installation policy or cannot be isolated.");
}

// Reserve the maximum relative Worker/node clock error and one supervisor
// poll. Even a node five seconds behind cannot extend the 150-second grant.
const maxClockSkewMs = 5000;
const pollMs = 250;

export function projectedDeadline(expires: number) {
  return Math.floor((expires - maxClockSkewMs - pollMs) / 1000);
}

// PID 1 exits on lease expiry, destroying the private PID namespace. Every start
// checks the projected absolute deadline again. Probes cannot extend this deadline.
const supervisor = `import ctypes, os, signal, sys, time
# PR_SET_DUMPABLE prevents same-UID ptrace and /proc memory access.
if os.getpid() != 1 or ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:
    os._exit(125)
def check():
    try:
        with open("/run/oce-platform-lease/expires", "rb") as f:
            deadline = int(f.read(32))
        if not 0 < deadline - time.time() <= 150:
            os._exit(125)
    except Exception:
        os._exit(125)
check()
child = os.fork()
if child == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
signal.signal(signal.SIGTERM, lambda sig, frame: os.kill(child, sig))
while True:
    check()
    pid, status = os.waitpid(-1, os.WNOHANG)
    if pid == child:
        os._exit(os.waitstatus_to_exitcode(status) % 256)
    if pid == 0:
        time.sleep(${pollMs / 1000})
`;

type Container = {
  name: string;
  command?: string[];
  args?: string[];
  env?: { name: string; value: string }[];
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean }[];
};
type Pod = {
  containers: Container[];
  initContainers?: Container[];
  volumes?: unknown[];
  automountServiceAccountToken?: boolean;
  shareProcessNamespace?: boolean;
  hostPID?: boolean;
  hostNetwork?: boolean;
};

export class KubernetesPlatformSandbox implements SandboxDriver {
  readonly capability = "sandbox";
  readonly implementation = "kubernetes-platform-v1";
  readonly id = this.implementation;
  readonly facets = SANDBOX_FACETS;
  readonly supportsHarnessExecutionMode = immutableCopy({
    openclaw: { dedicated: { supported: false }, embedded: { supported: false } },
  } as const);
  readonly policy: Type.Static<typeof schema>;

  constructor(policy: unknown) {
    if (!Check(schema, policy)) {
      denied();
    }
    // Kubernetes discovery does not publish the full --api-audiences list.
    // Broker projection requires the operator to declare all API audiences.
    if (
      policy.tokenAudiences?.length &&
      (!policy.apiServerAudiences?.length ||
        policy.apiServerAudiences.some(
          (audience) => !audience.trim() || policy.tokenAudiences!.includes(audience),
        ))
    ) {
      throw new Error(
        "Declare all API server audiences separately from Platform broker audiences.",
      );
    }
    this.policy = immutableCopy(policy);
  }

  validate(revision: AgentRevision, manifests: readonly PlatformManifest[], oceAudience?: string) {
    if (
      revision.harness.mode !== "dedicated" ||
      revision.harness.id !== "codex" ||
      revision.sandboxDriverId ||
      !revision.development
    ) {
      denied();
    }
    const approved = normalizeNetworkDestinationRules(this.policy.destinations ?? []);
    const routes = new Map<string, Set<number>>();
    checkConsumer({
      env: manifests.flatMap((m) => m.harness?.env ?? []),
      volumeMounts: manifests.flatMap((m) => m.harness?.volumeMounts ?? []),
    });
    for (const input of manifests) {
      const m = validateManifest(input);
      for (const c of [...(m.sidecars ?? []), ...(m.initContainers ?? [])]) {
        if (!this.policy.images?.includes(c.image)) {
          denied();
        }
      }
      for (const v of m.volumes ?? []) {
        if ("configMap" in v && !this.policy.configMaps?.includes(v.configMap.name)) {
          denied();
        }
        if ("projected" in v) {
          const t = v.projected.sources[0].serviceAccountToken;
          if (
            t.audience === oceAudience ||
            !this.policy.tokenAudiences?.includes(t.audience) ||
            t.expirationSeconds > (this.policy.maxTokenLifetimeSeconds ?? 3600)
          ) {
            denied();
          }
        }
      }
      for (const { destination, ports } of m.destinations ?? []) {
        // Native NetworkPolicy cannot enforce a DNS name. Never resolve it once
        // and convert a changing name to permanent address authority.
        if (destination.kind === "dns") {
          denied();
        }
        const cidr =
          destination.kind === "cidr"
            ? destination.cidr
            : destination.address + (destination.address.includes(":") ? "/128" : "/32");
        const grant = routes.get(cidr) ?? new Set<number>();
        for (const port of ports) {
          if (
            !approved.some(
              (rule) =>
                digest(rule.destination) === digest(destination) && rule.ports.includes(port),
            )
          ) {
            denied();
          }
          grant.add(port);
        }
        routes.set(cidr, grant);
      }
    }
    return [...routes].map(([cidr, ports]) => ({
      to: [{ ipBlock: { cidr } }],
      ports: [...ports].sort((a, b) => a - b).map((port) => ({ protocol: "TCP", port })),
    }));
  }

  confine(
    revision: AgentRevision,
    contributions: readonly RuntimeContribution[],
    template: unknown,
  ) {
    const pod = template as Pod;
    const agent = pod.containers.find((c) => c.name === "agent");
    if (
      !agent ||
      pod.shareProcessNamespace ||
      pod.hostPID ||
      pod.hostNetwork ||
      pod.automountServiceAccountToken !== false
    ) {
      denied();
    }
    const init: Container[] = [];
    const daemons: Container[] = [];
    const volumes = (pod.volumes ??= []);
    for (const { registrationId, manifest: m, file } of contributions) {
      const scoped = (name: string) => platformResource(revision.id, registrationId, name);
      for (const v of m.volumes ?? []) {
        const name = scoped(v.name);
        if ("secretRef" in v) {
          if (!file) {
            denied();
          }
          volumes.push({
            name,
            secret: {
              secretName: scoped(""),
              defaultMode: file.mode,
              items: [{ key: "input", path: v.secretRef.file }],
            },
          });
        } else if ("configMap" in v) {
          volumes.push({ name, configMap: { name: scoped(v.configMap.name) } });
        } else {
          volumes.push({ ...v, name });
        }
      }
      const mounts = (c: NonNullable<PlatformManifest["harness"]>) =>
        (c.volumeMounts ?? []).map((v) => ({ ...v, name: scoped(v.name) }));
      if (m.harness) {
        (agent.volumeMounts ??= []).push(...mounts(m.harness));
        (agent.env ??= []).push(...(m.harness.env ?? []));
      }
      for (const [processes, output] of [
        [m.initContainers, init],
        [m.sidecars, daemons],
      ] as const) {
        for (const c of processes ?? []) {
          const env = [...(c.env ?? [])];
          if (file && c.name === m.credential?.target) {
            env.push({ name: m.credential.subjectEnv, value: file.subject });
          }
          const process = {
            ...c,
            name: scoped(c.name),
            env,
            command: [...c.command],
            args: [...(c.args ?? [])],
            volumeMounts: mounts(c),
            resources: c.resources ?? { limits: { cpu: "250m", memory: "128Mi" } },
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ["ALL"] },
            },
            ...(output === daemons && { restartPolicy: "Always" }),
          };
          output.push(process);
        }
      }
    }
    // Compute can legitimately mount nested runtime paths. Compare only the
    // additions with those existing paths, not Compute's mounts with each other.
    const added = contributions.flatMap((c) => c.manifest.harness?.volumeMounts ?? []);
    for (const mount of added) {
      for (const existing of agent.volumeMounts ?? []) {
        if (!existing.name.startsWith("platform-")) {
          checkConsumer({ volumeMounts: [mount, existing] });
        }
      }
    }
    checkConsumer({ env: agent.env ?? [] });
    volumes.push({ name: "platform-lease", configMap: { name: platformResource(revision.id) } });
    for (const c of [agent, ...init, ...daemons]) {
      if (!c.command?.length) {
        denied();
      }
      (c.volumeMounts ??= []).push({
        name: "platform-lease",
        mountPath: "/run/oce-platform-lease",
        readOnly: true,
      });
      c.command = ["/usr/bin/python3", "-I", "-S", "-c", supervisor, ...c.command];
    }
    pod.initContainers = [...(pod.initContainers ?? []), ...init, ...daemons];
  }

  async cleanup() {
    // Compute deletes the confined Pod before releasing revision resources.
  }
}
