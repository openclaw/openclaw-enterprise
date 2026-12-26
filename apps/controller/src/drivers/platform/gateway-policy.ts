import type {
  AgentRevision,
  PlatformManifest,
  PlatformVolume,
  GatewayContribution,
} from "@openclaw-enterprise/contracts";
import {
  NetworkDestinationRuleSchema,
  type NetworkDestinationRule,
  normalizeNetworkDestinationRules,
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

type Container = {
  name: string;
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

function destinationKey(
  destination: Exclude<NetworkDestinationRule["destination"], { kind: "dns" }>,
) {
  return destination.kind === "ip" ? "ip:" + destination.address : "cidr:" + destination.cidr;
}

export class GatewayPlatformPolicy {
  private readonly approved = new Map<string, Set<number>>();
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
    for (const { destination, ports } of normalizeNetworkDestinationRules(
      policy.destinations ?? [],
    )) {
      if (destination.kind === "dns") {
        continue;
      }
      const key = destinationKey(destination);
      const allowed = this.approved.get(key) ?? new Set<number>();
      for (const port of ports) {
        allowed.add(port);
      }
      this.approved.set(key, allowed);
    }
  }

  plan(
    revision: AgentRevision,
    contributions: readonly GatewayContribution[],
    oceAudience?: string,
  ) {
    if (revision.harness.mode !== "dedicated") {
      denied();
    }
    const routes = new Map<string, Set<number>>();
    const init: Container[] = [];
    const daemons: Container[] = [];
    const volumes: PlatformVolume[] = [];
    const env: NonNullable<Container["env"]> = [];
    const volumeMounts: NonNullable<Container["volumeMounts"]> = [];
    for (const { registrationId, manifest } of contributions) {
      const m = validateManifest(manifest);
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
        const allowed = this.approved.get(destinationKey(destination));
        for (const port of ports) {
          if (!allowed?.has(port)) {
            denied();
          }
          grant.add(port);
        }
        routes.set(cidr, grant);
      }
      const scoped = (name: string) => platformResource(revision.id, registrationId, name);
      for (const v of m.volumes ?? []) {
        const name = scoped(v.name);
        if ("configMap" in v) {
          volumes.push({ name, configMap: { name: scoped(v.configMap.name) } });
        } else {
          volumes.push({ ...v, name });
        }
      }
      const mounts = (c: NonNullable<PlatformManifest["gateway"]>) =>
        (c.volumeMounts ?? []).map((v) => ({ ...v, name: scoped(v.name) }));
      if (m.gateway) {
        volumeMounts.push(...mounts(m.gateway));
        env.push(...(m.gateway.env ?? []));
      }
      for (const [processes, output] of [
        [m.initContainers, init],
        [m.sidecars, daemons],
      ] as const) {
        for (const c of processes ?? []) {
          const process = {
            ...c,
            name: scoped(c.name),
            env: [...(c.env ?? [])],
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
    checkConsumer({ env, volumeMounts });
    const egress = [...routes].map(([cidr, ports]) => ({
      to: [{ ipBlock: { cidr } }],
      ports: [...ports].sort((a, b) => a - b).map((port) => ({ protocol: "TCP", port })),
    }));
    return { env, volumeMounts, volumes, initContainers: [...init, ...daemons], egress };
  }

  apply(plan: ReturnType<GatewayPlatformPolicy["plan"]>, template: unknown) {
    const { spec: pod } = template as { spec: Pod };
    const gateway = pod.containers.find((c) => c.name === "gateway");
    if (
      !gateway ||
      pod.shareProcessNamespace ||
      pod.hostPID ||
      pod.hostNetwork ||
      pod.automountServiceAccountToken !== false
    ) {
      denied();
    }
    // Existing Compute mounts can nest. Check additions against them without
    // rejecting legitimate overlaps among Compute's own mounts.
    for (const mount of plan.volumeMounts) {
      for (const existing of gateway.volumeMounts ?? []) {
        checkConsumer({ volumeMounts: [mount, existing] });
      }
    }
    const env = [...(gateway.env ?? []), ...plan.env];
    checkConsumer({ env });
    if (plan.env.length) {
      gateway.env = env;
    }
    if (plan.volumeMounts.length) {
      (gateway.volumeMounts ??= []).push(...plan.volumeMounts);
    }
    if (plan.volumes.length) {
      (pod.volumes ??= []).push(...plan.volumes);
    }
    if (plan.initContainers.length) {
      (pod.initContainers ??= []).push(...plan.initContainers);
    }
  }
}
