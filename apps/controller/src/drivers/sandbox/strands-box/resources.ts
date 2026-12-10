import type { KubernetesObject } from "@kubernetes/client-node";
import type { SandboxHarnessContext } from "@openclaw-enterprise/contracts";
import { sha256Hex } from "@openclaw-enterprise/utils";
import { posix } from "node:path";
import type { KubernetesGatewayRoutingOptions } from "../../compute/kubernetes/index.ts";
import { harnessWorkspacePreparationScript } from "../../compute/kubernetes/harness/workspace-preparation.ts";
import {
  BOX_SKILLS_DIRECTORY,
  copyImageSkills,
} from "../../compute/kubernetes/repository-native-configuration.ts";
import {
  NATIVE_HOOK_CREDENTIAL_DIRECTORY,
  RUNTIME_WRAPPER_COMMAND,
  splitBoxWorkspaceLaunch,
} from "../../compute/kubernetes/runtime-entrypoints.ts";
import {
  WORKSPACE_SETUP_RUNTIME,
  workspaceSetupVerifier,
} from "../../compute/workspace-setup-runtime.ts";
import { nodeProgramArguments } from "../../compute/node-program.ts";
import { resolverEgress } from "../../kubernetes/network-policy.ts";
import { boxConfigFiles, parseStrandsBoxExcludedCidr } from "./config.ts";
import {
  compileStockRoutes,
  GITHUB_GIT_ENV,
  hasStrandsBoxPublicGitReads,
  OPENAI_RESPONSES,
  STOCK_BOX_PROFILE,
  receiverEndpointPermits,
  refuse,
  responsesRoute,
  stockModelDelivery,
} from "./model.ts";
import type { StrandsBoxOptions } from "./driver.ts";

const PRIVATE = [
  ".codex",
  NATIVE_HOOK_CREDENTIAL_DIRECTORY,
  ".openclaw",
  ".cache",
  ".local",
  "openclaw-runtime-assets",
  "tmp",
  "workspace",
].map((part) => `/home/node/${part}`);
export const STRANDS_STATUS_PORT = 18791;
const ROOT = "/etc/strands-box";

const SHARED_IMAGE_PATHS = [
  "usr/local/bin/node",
  "usr/bin/env",
  "usr/bin/tini",
  "usr/lib/aarch64-linux-gnu",
  "app",
  "opt/oce",
  "etc/ssl/certs",
  "usr/share/zoneinfo",
];
// The receiver build runs only on Linux AArch64. Box already grants the
// loader's directory (usr/lib64 on x86-64) read-only and refuses an exec grant there.
function libraryPath(arch: string | undefined, stock: boolean): string {
  if (arch === "arm64") {
    return "/usr/lib/aarch64-linux-gnu";
  }
  if (arch === "amd64" && stock) {
    return "/usr/lib/x86_64-linux-gnu";
  }
  refuse();
}
function absolute(path: string): void {
  if (!path.startsWith("/") || posix.normalize(path) !== path || path === "/") {
    refuse();
  }
}
function relative(path: string): void {
  if (
    path.startsWith("/") ||
    posix.normalize(path) !== path ||
    path.split("/").some((part) => ["", ".", ".."].includes(part))
  ) {
    refuse();
  }
}

function harnessPort(context: SandboxHarnessContext): number {
  const entry = context.requirements.environment.find(({ name }) => name === "APP_SERVER_PORT");
  const port = entry && "value" in entry ? Number(entry.value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === STRANDS_STATUS_PORT) {
    refuse();
  }
  return port;
}

export function strandsBoxService(
  context: SandboxHarnessContext,
  name: string,
  labels: Readonly<Record<string, string>>,
  hash: string,
  diagnostic: boolean,
) {
  const port = harnessPort(context);
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      namespace: context.namespace.name,
      name: diagnostic ? `${name}-status` : name,
      labels: { ...context.requirements.labels, ...labels },
      annotations: { "openclaw.dev/strands-box-input-sha256": hash },
    },
    spec: {
      selector: labels,
      ports: diagnostic
        ? [{ name: "readiness", port: STRANDS_STATUS_PORT, targetPort: STRANDS_STATUS_PORT }]
        : [{ name: "harness", port, targetPort: port }],
      // Only the controller's held-failure read uses the unready route.
      ...(diagnostic ? { publishNotReadyAddresses: true } : {}),
    },
  };
}

export const STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT = Object.freeze([
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const);

// Omit ::ffff:0:0/96: Kubernetes validates IPv4-mapped IPv6 CIDRs as IPv4 and rejects them under ::/0; IPv4 private/reserved ranges are excluded by the 0.0.0.0/0 rule.
export const STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT = Object.freeze([
  "::/128",
  "::1/128",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
] as const);

export type StrandsBoxEndpointEgressRule =
  | {
      readonly to: readonly [{ readonly ipBlock: { readonly cidr: string } }];
      readonly ports: readonly [{ readonly protocol: "TCP"; readonly port: number }];
    }
  | {
      readonly to: readonly [
        { readonly ipBlock: { readonly cidr: string; readonly except: readonly string[] } },
      ];
      readonly ports: readonly [{ readonly protocol: "TCP"; readonly port: number }];
    };

export function strandsBoxEndpointEgress({
  cidr,
  port,
}: {
  cidr: string;
  port: number;
}): StrandsBoxEndpointEgressRule {
  return { to: [{ ipBlock: { cidr } }], ports: [{ protocol: "TCP", port }] };
}

export function strandsBoxPublicHttps443Egress(
  excludedCidrs: readonly string[] = [],
): readonly StrandsBoxEndpointEgressRule[] {
  const ipv4: string[] = [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT];
  const ipv6: string[] = [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT];
  const seenV4 = new Set<string>(ipv4);
  const seenV6 = new Set<string>(ipv6);
  for (const cidr of excludedCidrs) {
    const parsed = parseStrandsBoxExcludedCidr(cidr);
    if (!parsed) {
      throw new Error("Invalid Strands Box excluded CIDR.");
    }
    if (parsed.family === 4) {
      if (!seenV4.has(parsed.canonical)) {
        seenV4.add(parsed.canonical);
        ipv4.push(parsed.canonical);
      }
    } else if (!seenV6.has(parsed.canonical)) {
      seenV6.add(parsed.canonical);
      ipv6.push(parsed.canonical);
    }
  }
  return [
    {
      to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ipv4 } }],
      ports: [{ protocol: "TCP", port: 443 }],
    },
    {
      to: [{ ipBlock: { cidr: "::/0", except: ipv6 } }],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ];
}

export function strandsBoxGatewayEgress(routing: KubernetesGatewayRoutingOptions) {
  return {
    to: [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": routing.envoyNamespace },
        },
        podSelector: {
          matchLabels: {
            "app.kubernetes.io/component": "proxy",
            "app.kubernetes.io/managed-by": "envoy-gateway",
            "app.kubernetes.io/name": "envoy",
            "gateway.envoyproxy.io/owning-gateway-namespace": routing.gatewayNamespace,
            "gateway.envoyproxy.io/owning-gateway-name": routing.gatewayName,
          },
        },
      },
    ],
    ports: [{ protocol: "TCP", port: routing.envoyHttpsTargetPort ?? 10443 }],
  };
}

export type StrandsBoxGateway = {
  readonly host: string;
  readonly port: number;
  readonly egress: ReturnType<typeof strandsBoxGatewayEgress>;
};

/** Static routes depend on prepared inputs, including enrollment intent even after its Secret is retired. */
export function strandsBoxStaticNetworkPolicySpec(
  context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  options: StrandsBoxOptions,
  labels: Readonly<Record<string, string>>,
  dns: Parameters<typeof resolverEgress>[0],
  routing: KubernetesGatewayRoutingOptions,
  port: number,
  gateway: boolean,
) {
  return {
    podSelector: { matchLabels: labels },
    policyTypes: ["Ingress", "Egress"],
    ingress: [
      {
        from: [
          {
            podSelector: {
              matchLabels: {
                "openclaw.dev/namespace": context.namespace.id,
                "openclaw.dev/agent": context.revision.agentId,
                "openclaw.dev/workload-role": "gateway",
              },
            },
          },
        ],
        ports: [{ protocol: "TCP", port }],
      },
      {
        from: [
          {
            namespaceSelector: {
              matchLabels: {
                "kubernetes.io/metadata.name": options.kubernetes.controlPlanePeer.namespace,
              },
            },
            podSelector: { matchLabels: options.kubernetes.controlPlanePeer.podLabels },
          },
        ],
        ports: [{ protocol: "TCP", port: STRANDS_STATUS_PORT }],
      },
    ],
    egress: [...(gateway ? [strandsBoxGatewayEgress(routing)] : []), resolverEgress(dns)],
  };
}

export function strandsBoxResourceInputs(
  context: SandboxHarnessContext,
  options: StrandsBoxOptions,
  labels: Readonly<Record<string, string>>,
  dns: Parameters<typeof resolverEgress>[0],
  routing: KubernetesGatewayRoutingOptions,
) {
  const gateway = context.requirements.environment.some(
    ({ name }) => name === "OPENCLAW_NODE_SETUP_CODE",
  );
  const stock = stockModelDelivery(context, options);
  const networkPolicy = strandsBoxStaticNetworkPolicySpec(
    context,
    options,
    labels,
    dns,
    routing,
    harnessPort(context),
    gateway,
  );
  return { stock, networkPolicy };
}

/** Prepared revision inputs drive projections; Box config contains no Secret values. */
export function strandsBoxResources(
  context: SandboxHarnessContext,
  options: StrandsBoxOptions,
  name: string,
  labels: Readonly<Record<string, string>>,
  hash: string,
  transportHash: string,
  gateway: StrandsBoxGateway | undefined,
  { stock, networkPolicy }: ReturnType<typeof strandsBoxResourceInputs>,
  endpointEgress: readonly StrandsBoxEndpointEgressRule[],
): readonly KubernetesObject[] {
  const r = context.requirements;
  const library = libraryPath(
    options.kubernetes.nodeSelector["kubernetes.io/arch"],
    stock !== undefined,
  );
  // Keep Compute's exact init options with the supervisor. Only the original
  // workload and its arguments cross the Box boundary.
  const workloadStart = RUNTIME_WRAPPER_COMMAND.indexOf("--") + 1;
  if (
    r.credentialAttachments.length ||
    !["api_key", "codex_pat"].includes(r.loginMode) ||
    !r.image ||
    RUNTIME_WRAPPER_COMMAND[0] !== "/usr/bin/tini" ||
    workloadStart === 0 ||
    r.command.length <= RUNTIME_WRAPPER_COMMAND.length ||
    !RUNTIME_WRAPPER_COMMAND.every((part, index) => r.command[index] === part)
  ) {
    refuse();
  }
  const service = strandsBoxService(context, name, labels, hash, false);
  const diagnosticService = strandsBoxService(context, name, labels, hash, true);
  const { metadata } = service;
  const transport = r.environment.find((entry) => entry.name === "APP_SERVER_TOKEN");
  if (!transport || !("valueFrom" in transport)) {
    refuse();
  }
  const enrollment = r.environment.find((entry) => entry.name === "OPENCLAW_NODE_SETUP_CODE");
  const verifier = r.workspaceSetup
    ? workspaceSetupVerifier(
        {
          ...r.workspaceSetup,
          namespaceId: context.namespace.id,
          agentId: context.revision.agentId,
        },
        { environment: "OPENCLAW_WORKSPACE_DIR" },
      )
    : "";
  const roles = enrollment && splitBoxWorkspaceLaunch(r.command, verifier);
  const literal = (key: string) => {
    const item = r.environment.find((entry) => entry.name === key);
    return item && "value" in item ? item.value : undefined;
  };
  const statePath = literal("OPENCLAW_NODE_STATE_DIR");
  const workspacePath = literal("OPENCLAW_WORKSPACE_DIR");
  if (
    enrollment &&
    (!roles ||
      !("valueFrom" in enrollment) ||
      statePath !== "/home/node/.openclaw-node" ||
      !workspacePath ||
      !r.workspaceMounts.some((mount) => mount.mountPath === statePath && !mount.readOnly))
  ) {
    refuse();
  }
  const staged = stock?.staged;
  const stagedSources = staged?.sources;
  const publicGitReads = hasStrandsBoxPublicGitReads(context.revision.sandboxPolicy?.defaults);
  const hasRepository = stagedSources?.some((s) => s.presentation === "github_repository") ?? false;
  const hasGit = hasRepository || publicGitReads;
  // Only revisions with public reads narrow the header scope, so a revision saved
  // without the default renders the same workload.json as before.
  const managedGitRepositories =
    hasRepository && publicGitReads
      ? [
          ...new Set(
            (
              context.revision.credentialDeployment?.injectionPolicies.find(
                ({ bindingRef }) =>
                  bindingRef ===
                  context.revision.credentialDeployment?.bindings.find(
                    ({ consumer }) => consumer.kind === "repository",
                  )?.bindingRef,
              )?.allowedRequests ?? []
            ).flatMap((match) => {
              if (match.host !== "github.com" || match.requestPolicy?.type !== "http") {
                return [];
              }
              const parsed = /^\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99})\.git\//u.exec(
                match.requestPolicy.path,
              );
              return parsed ? [parsed[1]!] : [];
            }),
          ),
        ].sort()
      : [];
  const hasDirectApi =
    context.revision.credentialDeployment?.bindings.some(
      ({ consumer }) => consumer.kind === "credential_source",
    ) ?? false;
  const hasRotating = stagedSources?.some((s) => s.rotating) ?? false;
  const material = `${name}-material`;
  const refresh = `${name}-refresh`;
  if (
    staged &&
    (r.workspaceSetup?.secretKeyRef.name === material ||
      r.workspaceSetup?.secretKeyRef.name === refresh ||
      r.environment.some(
        (entry) =>
          "valueFrom" in entry &&
          (entry.valueFrom.secretKeyRef.name === material ||
            entry.valueFrom.secretKeyRef.name === refresh),
      ))
  ) {
    refuse();
  }
  if (
    stock &&
    (!roles ||
      literal("CODEX_LOGIN_MODE") !== "api_key" ||
      literal("CODEX_HOME") !== "/home/node/.codex" ||
      workspacePath !== "/home/node/workspace")
  ) {
    refuse();
  }
  const model = literal("OPENCLAW_HARNESS_MODEL");
  if (stock && (!model || !/^(?:openai|codex)\/[a-zA-Z0-9._:-]{1,256}$/u.test(model))) {
    refuse();
  }
  const environment: Record<string, string> = {};
  const secretEnvironment: Record<string, string> = {};
  const volumes: Record<string, unknown>[] = [
    { name: "inputs", configMap: { name } },
    { name: "listener-identity", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
    stock
      ? { name: "stock-control", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }
      : { name: "shared-runtime", emptyDir: { sizeLimit: "4Gi" } },
    { name: "private-home", emptyDir: { sizeLimit: "2Gi" } },
    { name: "box-state", emptyDir: { sizeLimit: "256Mi" } },
    { name: "temporary", emptyDir: { sizeLimit: "64Mi" } },
  ];
  if (stock) {
    // Pinning follows listener initialization. Mount the optional directory
    // (no subPath) so the listener sees the immutable receipt once created.
    volumes.push({
      name: "listener-receipt",
      configMap: {
        name: `${name}-listener`,
        optional: true,
        items: [{ key: "certificate", path: "certificate" }],
      },
    });
  }
  const mounts: Record<string, unknown>[] = [
    { name: "private-home", mountPath: "/home/node" },
    { name: "box-state", mountPath: "/run/strands-box" },
    { name: "temporary", mountPath: "/tmp" },
    ...["box.toml", "policy.dw", "workload.json"].map((file) => ({
      name: "inputs",
      mountPath: `${ROOT}/${file}`,
      subPath: file,
      readOnly: true,
    })),
  ];
  const read = ["/app", "/opt/oce", `${ROOT}/workload.json`, "/etc/ssl/certs", ...PRIVATE];
  const write = [...PRIVATE];
  const data: Record<string, string> = {};
  if (staged) {
    // A staged Pod starts held. Kubelet publishes each immutable projection
    // after admission without a restart. Neither path is in the child grants.
    volumes.push(
      {
        name: "stock-material",
        secret: {
          secretName: material,
          optional: true,
          items: [{ key: "material.json", path: "material.json" }],
          defaultMode: 0o440,
        },
      },
      {
        name: "stock-release",
        configMap: {
          name: `${name}-release`,
          optional: true,
          items: [{ key: "release", path: "release" }],
        },
      },
    );
    mounts.push(
      { name: "stock-material", mountPath: "/run/strands-material", readOnly: true },
      { name: "stock-release", mountPath: "/run/strands-release", readOnly: true },
    );
    if (hasRotating) {
      volumes.push({
        name: "stock-refresh",
        secret: {
          secretName: refresh,
          optional: true,
          items: [{ key: "tokens.json", path: "tokens.json" }],
          defaultMode: 0o440,
        },
      });
      mounts.push({ name: "stock-refresh", mountPath: "/run/strands-refresh", readOnly: true });
    }
    data.transportRef = JSON.stringify(transport.valueFrom.secretKeyRef);
  }
  const boxManagedEnvs = new Set<string>([
    OPENAI_RESPONSES.key,
    ...(stagedSources?.flatMap((source) => [
      source.environment,
      ...(source.presentation === "github_repository" ? [GITHUB_GIT_ENV] : []),
    ]) ?? []),
  ]);
  const seen = new Set<string>();
  for (const [index, entry] of r.environment.entries()) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(entry.name) ||
      seen.has(entry.name) ||
      /^(?:https?_proxy|all_proxy|no_proxy)$/iu.test(entry.name)
    ) {
      refuse();
    }
    seen.add(entry.name);
    if (stock && boxManagedEnvs.has(entry.name)) {
      // Box supplies the child environment entry through its credential proxy.
      continue;
    }
    if (
      roles &&
      [
        "OPENCLAW_NODE_SETUP_CODE",
        "OPENCLAW_NODE_STATE_DIR",
        "OPENCLAW_NODE_DISPLAY_NAME",
        "OPENCLAW_WORKSPACE_BOOTSTRAP",
      ].includes(entry.name)
    ) {
      continue;
    }
    if (entry.name === "APP_SERVER_TOKEN") {
      // The supervisor receives only its verifier. The inner relay generates
      // an independent credential for its private native hop.
      continue;
    }
    if (entry.name === "APP_TOKEN_SHA") {
      refuse();
    }
    if ("value" in entry) {
      environment[entry.name] = entry.value;
    } else {
      const path = `/run/strands-secrets/env-${index}`;
      volumes.push({
        name: `env-${index}`,
        secret: {
          secretName: entry.valueFrom.secretKeyRef.name,
          items: [{ key: entry.valueFrom.secretKeyRef.key, path: "value" }],
        },
      });
      mounts.push({ name: `env-${index}`, mountPath: path, readOnly: true });
      secretEnvironment[entry.name] = `${path}/value`;
      read.push(path);
    }
  }
  if (environment.HOME !== undefined && environment.HOME !== "/home/node") {
    refuse();
  }
  const port = service.spec.ports[0]!.port;
  if (!/^[a-f0-9]{64}$/u.test(transportHash ?? "")) {
    refuse();
  }
  const claims = new Map<string, { name: string; paths: string[] }>();
  for (const mount of r.workspaceMounts) {
    absolute(mount.mountPath);
    relative(mount.subPath);
    if (
      stock &&
      ![
        "/home/node/workspace",
        "/home/node/.openclaw-node",
        "/home/node/.codex/generated_images",
        "/home/node/.codex/sessions",
      ].includes(mount.mountPath)
    ) {
      refuse();
    }
    if (!mount.mountPath.startsWith("/home/node/") || typeof mount.readOnly !== "boolean") {
      refuse();
    }
    let claim = claims.get(mount.claimName);
    if (!claim) {
      claim = { name: `workspace-${sha256Hex(mount.claimName, 12)}`, paths: [] };
      claims.set(mount.claimName, claim);
      volumes.push({ name: claim.name, persistentVolumeClaim: { claimName: mount.claimName } });
    }
    claim.paths.push(`/claims/${claim.name}/${mount.subPath}`);
    mounts.push({
      name: claim.name,
      subPath: mount.subPath,
      mountPath: mount.mountPath,
      readOnly: mount.readOnly,
    });
    if (roles && mount.mountPath === statePath) {
      continue;
    }
    read.push(mount.mountPath);
    if (!mount.readOnly) {
      write.push(mount.mountPath);
    }
  }
  for (const file of r.files) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(file.name) ||
      seen.has(file.environmentVariable) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(file.environmentVariable)
    ) {
      refuse();
    }
    const key = `file-${file.name}`;
    data[key] = file.content;
    environment[file.environmentVariable] = `/run/strands-files/${file.name}`;
    mounts.push({
      name: "inputs",
      mountPath: environment[file.environmentVariable],
      subPath: key,
      readOnly: true,
    });
    read.push(`/run/strands-files/${file.name}`);
    seen.add(file.environmentVariable);
  }
  const identity = r.workloadIdentity;
  if (identity) {
    absolute(identity.token.mountPath);
    relative(identity.token.path);
    if (identity.token.readOnly !== true) {
      refuse();
    }
    volumes.push({
      name: "workload-identity",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: identity.token.audience,
              expirationSeconds: identity.token.expirationSeconds,
              path: identity.token.path,
            },
          },
        ],
      },
    });
    mounts.push({ name: "workload-identity", mountPath: identity.token.mountPath, readOnly: true });
    read.push(identity.token.mountPath);
  }
  if (hasGit) {
    if (seen.has("GIT_CONFIG_GLOBAL") || seen.has("GIT_TERMINAL_PROMPT")) {
      refuse();
    }
    // inner.mjs writes /home/node/tmp/gitconfig with sslVerify/followRedirects
    // and scopes any phantom Basic extraHeader strictly to selected managed repos.
    environment.GIT_CONFIG_GLOBAL = "/home/node/tmp/gitconfig";
    environment.GIT_TERMINAL_PROMPT = "0";
    seen.add("GIT_CONFIG_GLOBAL");
    seen.add("GIT_TERMINAL_PROMPT");
  }
  if (hasRepository) {
    read.push("/usr/local/lib/oce", BOX_SKILLS_DIRECTORY, "/usr/share/git-core");
  } else if (publicGitReads) {
    read.push("/usr/share/git-core");
  }
  const workspace = environment.OPENCLAW_WORKSPACE_DIR ?? "/home/node/workspace";
  if (!r.workspaceMounts.some((mount) => mount.mountPath === workspace && !mount.readOnly)) {
    refuse();
  }
  const manifest = {
    port,
    transportHash,
    ...(stock && { stockTransport: true }),
    ...(staged && { stockStaged: staged }),
    ...(managedGitRepositories.length > 0 && { managedGitRepositories }),
    // The split workspace node needs Gateway egress, but the nested Agent needs no tunnel.
    ...(gateway && !stock ? { gateway } : {}),
    command: roles ? roles.codex : r.command.slice(workloadStart),
    revisionId: context.revision.id,
    statusPort: STRANDS_STATUS_PORT,
    ...(roles && { workspaceOutcome: "/run/oce-workspace/outcome.sock" }),
    environment,
    secretEnvironment,
    workspace,
    privateDirectories: PRIVATE,
  };
  data["workload.json"] = JSON.stringify(manifest);
  const stockRoutes =
    staged && context.revision.credentialDeployment
      ? compileStockRoutes(
          context.revision.credentialDeployment,
          context.revision.credentialSources,
          publicGitReads,
        ).routes
      : [responsesRoute()];
  const extraExec = hasRepository
    ? ["/usr/bin/git", "/usr/lib/git-core", "/usr/local/bin/gh", "/usr/bin/curl"]
    : [
        ...(publicGitReads ? ["/usr/bin/git", "/usr/lib/git-core"] : []),
        ...(hasDirectApi ? ["/usr/bin/curl"] : []),
      ];
  const agentEnv: Record<string, string> | undefined = hasRepository
    ? {
        TMPDIR: "/home/node/tmp",
        GH_CONFIG_DIR: "/home/node/tmp/gh",
        GIT_CONFIG_GLOBAL: "/home/node/tmp/gitconfig",
        GIT_TERMINAL_PROMPT: "0",
      }
    : publicGitReads
      ? {
          TMPDIR: "/home/node/tmp",
          GIT_CONFIG_GLOBAL: "/home/node/tmp/gitconfig",
          GIT_TERMINAL_PROMPT: "0",
        }
      : undefined;
  // File subPath projections avoid the atomic symlink generation directory that
  // the Box config protection masks. Secret references remain private files.
  Object.assign(
    data,
    boxConfigFiles({
      name,
      state: "/run/strands-box/state",
      policyFile: `${ROOT}/policy.dw`,
      command: [
        "/usr/local/bin/node",
        "--jitless",
        "/opt/oce/strands-box/inner.mjs",
        `${ROOT}/workload.json`,
      ],
      workspace,
      read,
      write,
      exec: [
        "/usr/bin/tini",
        "/usr/bin/env",
        "/usr/local/bin/node",
        library,
        "/app/node_modules",
        "/opt/oce/runtime",
        ...extraExec,
      ],
      ...(agentEnv ? { agentEnv } : {}),
      network: stock
        ? { routes: stockRoutes }
        : { receiver: receiverEndpointPermits(options.policy.network) },
    }),
  );
  const securityContext = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  };
  const initMounts = [
    ...(roles ? [{ name: "node-scratch", mountPath: "/node-scratch" }] : []),
    { name: "private-home", mountPath: "/home/node" },
    { name: "temporary", mountPath: "/tmp" },
    ...[...claims.values()].map((claim) => ({
      name: claim.name,
      mountPath: `/claims/${claim.name}`,
    })),
  ];
  const initialize = `const fs=require("node:fs"); for(const path of ${JSON.stringify(roles ? [...PRIVATE, "/node-scratch/home", "/node-scratch/tmp"] : PRIVATE)}) fs.mkdirSync(path,{recursive:true,mode:0o700});\n${hasRepository ? `${copyImageSkills(BOX_SKILLS_DIRECTORY)}\n` : ""}${harnessWorkspacePreparationScript([...claims.values()].flatMap((claim) => claim.paths))}`;
  const initContainers: Record<string, unknown>[] = [
    {
      name: "initialize-listener",
      image: r.image,
      command: [
        "node",
        "/opt/oce/strands-box/initialize-listener.mjs",
        `${name}.${context.namespace.name}.svc`,
        `${name}-status.${context.namespace.name}.svc`,
      ],
      env: [{ name: "POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } }],
      volumeMounts: [{ name: "listener-identity", mountPath: "/run/strands-listener" }],
      terminationMessagePath: "/dev/termination-log",
      terminationMessagePolicy: "File",
      securityContext,
    },
  ];
  if (!stock) {
    initContainers.push({
      name: "prepare-shared-runtime",
      image: r.image,
      imagePullPolicy: "IfNotPresent",
      securityContext,
      command: [
        "/bin/bash",
        "-euo",
        "pipefail",
        "-c",
        // An init-container retry can reuse the Pod's emptyDir. Publish only a complete tree.
        `cd /shared-runtime
if test -d image; then exit 0; fi
if test -d preparing; then
  find preparing -type d -exec chmod u+rwx {} +
  rm -rf -- preparing
fi
mkdir preparing
chmod g-s preparing
tar -C / -cf - -- "$@" | tar -C preparing --no-same-owner --delay-directory-restore -xf -
mv -T preparing image`,
        "prepare",
        ...SHARED_IMAGE_PATHS,
      ],
      volumeMounts: [{ name: "shared-runtime", mountPath: "/shared-runtime" }],
    });
  }
  initContainers.push({
    name: "initialize-workspace-directories",
    image: r.image,
    command: ["/usr/bin/tini", "-s", "--", "node", "-e", ...nodeProgramArguments(initialize)],
    volumeMounts: initMounts,
    securityContext,
  });
  if (r.workspaceSetup) {
    const setup = r.workspaceSetup.secretKeyRef;
    volumes.push({
      name: "workspace-setup",
      secret: { secretName: setup.name, items: [{ key: setup.key, path: "setup.json" }] },
    });
    initContainers.push({
      name: "initialize-workspace",
      image: r.image,
      command: [
        "/usr/bin/tini",
        "-s",
        "--",
        "node",
        "-e",
        ...nodeProgramArguments(WORKSPACE_SETUP_RUNTIME),
      ],
      env: [
        { name: "HOME", value: "/home/node" },
        { name: "OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF", value: "1" },
        { name: "OPENCLAW_WORKSPACE_DIR", value: workspace },
        { name: "OPENCLAW_WORKSPACE_SETUP_PATH", value: "/run/workspace-setup/setup.json" },
      ],
      volumeMounts: [
        ...mounts.filter(
          (mount) =>
            mount.name === "private-home" ||
            mount.name === "temporary" ||
            [...claims.values()].some((claim) => claim.name === mount.name),
        ),
        { name: "workspace-setup", mountPath: "/run/workspace-setup", readOnly: true },
      ],
      securityContext,
    });
  }
  // Only the two-container receiver needs shared executable identities.
  const workloadMounts = [
    ...mounts.filter((mount) => !roles || mount.mountPath !== statePath),
    ...(stock
      ? [{ name: "stock-control", mountPath: "/run/strands-stock", readOnly: true }]
      : SHARED_IMAGE_PATHS.map((path) => ({
          name: "shared-runtime",
          mountPath: `/${path}`,
          subPath: `image/${path}`,
          readOnly: true,
        }))),
  ];
  if (roles && enrollment && "valueFrom" in enrollment) {
    const setup = enrollment.valueFrom.secretKeyRef;
    volumes.push(
      { name: "workspace-outcome", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
      { name: "node-scratch", emptyDir: { sizeLimit: "1Gi" } },
      {
        name: "node-enrollment",
        secret: {
          secretName: setup.name,
          optional: true,
          items: [{ key: setup.key, path: "code" }],
          defaultMode: 0o440,
        },
      },
    );
    const fileEnvironment = new Set([
      "HOME",
      "PATH",
      "OPENCLAW_NODE_STATE_DIR",
      "OPENCLAW_NODE_DISPLAY_NAME",
      "OPENCLAW_NODE_CA_PEM",
      "OPENCLAW_WORKSPACE_BOOTSTRAP",
      "OPENCLAW_WORKSPACE_DIR",
    ]);
    initContainers.push({
      name: "workspace-node",
      restartPolicy: "Always",
      image: r.image,
      command: roles.fileNode,
      env: [
        ...r.environment.filter((entry) => fileEnvironment.has(entry.name) && "value" in entry),
        { name: "OPENCLAW_NODE_SETUP_PATH", value: "/run/node-enrollment/code" },
      ],
      volumeMounts: [
        { name: "workspace-outcome", mountPath: "/run/oce-workspace" },
        { name: "node-scratch", subPath: "home", mountPath: "/home/node" },
        { name: "node-scratch", subPath: "tmp", mountPath: "/tmp" },
        { name: "node-enrollment", mountPath: "/run/node-enrollment", readOnly: true },
        ...mounts.filter(
          (mount) => mount.mountPath === statePath || mount.mountPath === workspacePath,
        ),
      ],
      securityContext,
      startupProbe: {
        exec: {
          command: [
            "node",
            "-e",
            'const s=require("node:net").connect("/run/oce-workspace/outcome.sock");s.on("error",()=>process.exit(1));s.resume();',
          ],
        },
        periodSeconds: 5,
        timeoutSeconds: 3,
        failureThreshold: 180,
      },
      resources: {
        requests: { cpu: "100m", memory: "256Mi" },
        limits: { cpu: "2", memory: "2Gi" },
      },
    });
  }
  const configMap = { apiVersion: "v1", kind: "ConfigMap", metadata, immutable: true, data };
  const network = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata,
    spec: { ...networkPolicy, egress: [...networkPolicy.egress, ...endpointEgress] },
  };
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata,
    spec: {
      enableServiceLinks: false,
      hostUsers: false,
      ...(stock && { runtimeClassName: "oce-strands-box" }),
      shareProcessNamespace: false,
      automountServiceAccountToken: false,
      ...(identity ? { serviceAccountName: identity.serviceAccountName } : {}),
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 20,
      nodeSelector: options.kubernetes.nodeSelector,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        fsGroupChangePolicy: "OnRootMismatch",
        seccompProfile: { type: "RuntimeDefault" },
      },
      volumes,
      initContainers,
      containers: [
        {
          name: "agent",
          image: r.image,
          command: [
            ...r.command.slice(0, workloadStart),
            "node",
            "/opt/oce/strands-box/outer.mjs",
            `${ROOT}/workload.json`,
          ],
          env: [{ name: "HOME", value: "/home/node" }],
          volumeMounts: [
            ...(stock
              ? [
                  {
                    name: "inputs",
                    mountPath: `${ROOT}/workload.json`,
                    subPath: "workload.json",
                    readOnly: true,
                  },
                  { name: "stock-control", mountPath: "/run/strands-stock" },
                  { name: "listener-receipt", mountPath: "/run/strands-receipt", readOnly: true },
                ]
              : workloadMounts),
            ...(roles
              ? [{ name: "workspace-outcome", mountPath: "/run/oce-workspace", readOnly: true }]
              : []),
            { name: "listener-identity", mountPath: "/run/strands-listener" },
          ],
          securityContext,
          readinessProbe: {
            exec: {
              command: [
                "/usr/local/bin/node",
                "--jitless",
                "/opt/oce/strands-box/readiness.mjs",
                "/run/strands-listener/probe.sock",
              ],
            },
            periodSeconds: 5,
            timeoutSeconds: 6,
            failureThreshold: 1,
          },
          resources: {
            requests: { cpu: "250m", memory: "1Gi" },
            limits: { cpu: "2", memory: "4Gi" },
          },
        },
        {
          name: "box-workload",
          image: r.image,
          command: stock
            ? ["/usr/local/bin/node", "--jitless", "/opt/oce/strands-box/stock-launch.mjs"]
            : [
                "/opt/strands-box/strands-box-contain-trampoline",
                "--receive-container",
                "/run/strands-box/state/private/container.sock",
              ],
          ...(stock && {
            env: staged
              ? [
                  {
                    name: "OCE_STRANDS_POD_UID",
                    valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
                  },
                ]
              : [
                  {
                    name: OPENAI_RESPONSES.launcherKey,
                    valueFrom: { secretKeyRef: stock.secretKeyRef },
                  },
                ],
          }),
          volumeMounts: workloadMounts,
          securityContext: {
            ...securityContext,
            // The released launcher mounts private procfs in a nested PID namespace.
            ...(stock && {
              procMount: "Unmasked",
              appArmorProfile: { type: "Localhost", localhostProfile: STOCK_BOX_PROFILE },
            }),
            seccompProfile: {
              type: "Localhost",
              localhostProfile: options.kubernetes.seccompProfile,
            },
          },
          resources: {
            requests: { cpu: "250m", memory: "1Gi" },
            limits: { cpu: "2", memory: "4Gi" },
          },
        },
      ],
    },
  };
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata,
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: labels },
      template: {
        metadata: { labels: metadata.labels, annotations: metadata.annotations },
        spec: { ...pod.spec, restartPolicy: "Always" },
      },
    },
  };
  return [configMap, service, diagnosticService, network, deployment];
}
