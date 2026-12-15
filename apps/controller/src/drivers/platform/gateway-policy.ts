import type {
  AgentRevision,
  PlatformManifest,
  GatewayContribution,
} from "@openclaw-enterprise/contracts";
import {
  NetworkDestinationRuleSchema,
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
    podLabels: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Array(Type.String({ maxLength: 63 }), { minItems: 1, uniqueItems: true }),
      ),
    ),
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

// Operator labels must never influence resource ownership or OCE policy selectors.
function reservedLabel(key: string) {
  const [prefix] = key.split("/");
  return (
    /(^|\.)(kubernetes\.io|k8s\.io|openclaw\.dev|openclaw-enterprise\.io|openclaw\.ai|openshell\.ai|envoyproxy\.io|openshift\.io)$/.test(
      prefix!,
    ) ||
    /^(pod-template-hash|controller-revision-hash|controller-uid|job-name|statefulset\.kubernetes\.io|app|role|component|tier|release|heritage|__proto__|constructor|prototype)$/.test(
      key,
    )
  );
}

export class GatewayPlatformPolicy {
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
    if (revision.harness.mode !== "dedicated") {
      denied();
    }
    const labels = new Map<string, string>();
    const approved = normalizeNetworkDestinationRules(this.policy.destinations ?? []);
    const routes = new Map<string, Set<number>>();
    checkConsumer({
      env: manifests.flatMap((m) => m.gateway?.env ?? []),
      volumeMounts: manifests.flatMap((m) => m.gateway?.volumeMounts ?? []),
    });
    for (const input of manifests) {
      const m = validateManifest(input);
      for (const [key, value] of Object.entries(m.podLabels ?? {})) {
        const allowed = this.policy.podLabels;
        if (
          reservedLabel(key) ||
          !allowed ||
          !Object.hasOwn(allowed, key) ||
          !allowed[key]?.includes(value) ||
          (labels.has(key) && labels.get(key) !== value)
        ) {
          denied();
        }
        labels.set(key, value);
      }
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
    contributions: readonly GatewayContribution[],
    template: unknown,
  ) {
    const { spec: pod, metadata } = template as {
      spec: Pod;
      metadata: { labels: Record<string, string> };
    };
    const labels = { ...metadata.labels };
    for (const { manifest } of contributions) {
      for (const [key, value] of Object.entries(manifest.podLabels ?? {})) {
        if (Object.hasOwn(metadata.labels, key)) {
          denied();
        }
        labels[key] = value;
      }
    }
    metadata.labels = labels;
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
    const init: Container[] = [];
    const daemons: Container[] = [];
    const volumes = (pod.volumes ??= []);
    for (const { registrationId, manifest: m } of contributions) {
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
        (gateway.volumeMounts ??= []).push(...mounts(m.gateway));
        (gateway.env ??= []).push(...(m.gateway.env ?? []));
      }
      for (const [processes, output] of [
        [m.initContainers, init],
        [m.sidecars, daemons],
      ] as const) {
        for (const c of processes ?? []) {
          const env = [...(c.env ?? [])];
          const process = {
            ...c,
            name: scoped(c.name),
            env,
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
    const added = contributions.flatMap((c) => c.manifest.gateway?.volumeMounts ?? []);
    for (const mount of added) {
      for (const existing of gateway.volumeMounts ?? []) {
        if (!existing.name.startsWith("platform-")) {
          checkConsumer({ volumeMounts: [mount, existing] });
        }
      }
    }
    checkConsumer({ env: gateway.env ?? [] });
    pod.initContainers = [...(pod.initContainers ?? []), ...init, ...daemons];
  }
}
