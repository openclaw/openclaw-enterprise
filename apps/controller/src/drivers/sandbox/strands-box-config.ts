import {
  isCanonicalRepositoryGrantList,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import type { StrandsBoxOptions } from "./strands-box.ts";

// Reviewed whole-workload route. Box 0.3.3 formats env:// phantom
// credentials as Authorization: Bearer <key> unless configured otherwise.
export const OPENAI_RESPONSES = {
  host: "api.openai.com",
  port: 443,
  method: "POST",
  path: "/v1/responses",
  key: "OPENAI_API_KEY",
  launcherKey: "OCE_STRANDS_OPENAI_KEY",
} as const;

function endpointPermit(index: number, host: string, port: number, requestScope: string): string {
  const endpoint = `context.input.host == ${JSON.stringify(host)} && context.input.port == ${port}`;
  return `// Installation-approved destination, including its HTTP authorization.
@id("connect_${index}_${port}")
permit (principal, action == Box::Action::"net:connect", resource)
when { ${endpoint} };
@id("request_${index}_${port}")
permit (principal, action == Box::Action::"http:request", resource)
when { ${endpoint}${requestScope} };`;
}

/** Keep request predicates and Box's prefix destinations derived from the same operations.
 * The caller must first authorize the entire subject and credential. This only renders transport. */
export function interceptedEndpoint(
  index: number,
  host: string,
  port: number,
  requests: readonly [
    { method: "GET" | "POST"; path: string },
    ...{ method: "GET" | "POST"; path: string }[],
  ],
) {
  const exact = requests.map(
    ({ method, path }) =>
      `context.input.method == ${JSON.stringify(method)} && context.input.path == ${JSON.stringify(path)}`,
  );
  const alternatives =
    exact.length === 1 ? exact[0] : `(${exact.map((match) => `(${match})`).join(" || ")})`;
  const requestScope = ` && context.input.intercepted && ${alternatives}`;
  return {
    policy: endpointPermit(index, host, port, requestScope),
    policyAt: (routeIndex: number) => endpointPermit(routeIndex, host, port, requestScope),
    destinations: JSON.stringify(requests.map(({ path }) => `${host}:${port}${path}`)),
  };
}

export function responsesRoute(index = 0) {
  return interceptedResponses(
    OPENAI_RESPONSES.host,
    OPENAI_RESPONSES.port,
    OPENAI_RESPONSES.key,
    index,
  );
}

export function interceptedResponses(host: string, port: number, key: string, index = 0) {
  const { method, path } = OPENAI_RESPONSES;
  const route = interceptedEndpoint(index, host, port, [{ method, path }]);
  return {
    policy: route.policy,
    policyAt: route.policyAt,
    egress: `
[egress.model]
destinations = ${route.destinations}
secret.ref = ${JSON.stringify(`env://${key}`)}
secret.inject = "phantom"
`,
  };
}

/** Render smart HTTP only after admitting a whole-Agent repository grant.
 * Both discovery services share a path. Only a write grant permits the push POST. */
export function gitRoute(grants: readonly RepositoryNetworkGrant[], index = 0) {
  if (!isCanonicalRepositoryGrantList(grants)) {
    throw new Error("Git transport requires canonical repository grants");
  }
  const operations: { method: "GET" | "POST"; path: string }[] = [];
  for (const { repository, access, apiLimits } of grants) {
    if (
      (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
      (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none")
    ) {
      throw new Error("Git transport does not support API grants");
    }
    const root = `/${repository}.git`;
    operations.push(
      { method: "GET", path: `${root}/info/refs` },
      { method: "POST", path: `${root}/git-upload-pack` },
    );
    if (access === "write") {
      operations.push({ method: "POST", path: `${root}/git-receive-pack` });
    }
  }
  const [first, ...rest] = operations;
  if (!first) {
    throw new Error("Git transport requires a repository grant");
  }
  const route = interceptedEndpoint(index, "github.com", 443, [first, ...rest]);
  return {
    policy: route.policy,
    policyAt: route.policyAt,
    secretSources: true,
    egress: `
[egress.git]
destinations = ${route.destinations}
secret.ref = "credsd://github"
secret.type = "token"
secret.env = "GITHUB_TOKEN"
secret.placement = "basic_auth"
secret.inject = "phantom"
`,
  };
}

export function receiverEndpointPermits(network: StrandsBoxOptions["policy"]["network"]): string[] {
  return network.endpoints.flatMap(({ host, ports }, index) =>
    ports.map((port) => endpointPermit(index, host, port, "")),
  );
}

function grantRoots(paths: readonly string[]): string[] {
  return [...new Set(paths)].filter(
    (path) => !paths.some((other) => other !== path && path.startsWith(`${other}/`)),
  );
}

function assertUniquePolicyIds(policy: string): void {
  const seen = new Set<string>();
  for (const [, id] of policy.matchAll(/^@id\("([^"]+)"\)/gmu)) {
    if (seen.has(id!)) {
      throw new Error(`Duplicate Cedar policy @id: ${id}`);
    }
    seen.add(id!);
  }
}

export function workspacePolicy(permits: readonly string[], workspace: string): string {
  const shellWorkspace = workspace.replace(/^\/home\/node(?=\/)/u, "~");
  const policy = [
    ...permits,
    '@id("workspace_shell")\npermit (principal, action == Box::Action::"shell:exec", resource);',
    `@id("workspace_files")\npermit (principal, action in [Box::Action::"fs:read", Box::Action::"fs:write", Box::Action::"fs:delete"], resource)\nwhen { context.input.path == ${JSON.stringify(shellWorkspace)} || context.input.path like ${JSON.stringify(`${shellWorkspace}/*`)} };`,
    '@id("dev_null")\npermit (principal, action in [Box::Action::"fs:read", Box::Action::"fs:write"], resource)\nwhen { context.input.path == "/dev/null" };',
  ].join("\n");
  assertUniquePolicyIds(policy);
  return policy;
}

/** The two nonsecret ConfigMap files consumed by the Box launcher. */
export function boxConfigFiles({
  name,
  state,
  policyFile,
  command,
  workspace,
  read,
  write,
  exec,
  network,
}: {
  name: string;
  state: string;
  policyFile: string;
  command: readonly string[];
  workspace: string;
  read: readonly string[];
  write: readonly string[];
  exec: readonly string[];
  network:
    | {
        routes: readonly {
          policy: string;
          policyAt?: (index: number) => string;
          egress: string;
          secretSources?: boolean;
        }[];
      }
    | { receiver: string[] };
}) {
  const stock = "routes" in network;
  const permits = stock
    ? network.routes.map((route, index) => (route.policyAt ? route.policyAt(index) : route.policy))
    : network.receiver;
  // Keep the original spaced TOML arrays for the production launcher.
  const array = (values: readonly string[]) =>
    `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
  const features =
    stock && network.routes.some((route) => route.secretSources)
      ? "[experimental-features]\nsecret-sources = true\n"
      : "";
  const launchMode = stock ? features : "[experimental-features]\ncontainer-agent = true\n";
  const toml = `name = "${name.slice(0, 32)}"\nbox_dir = ${JSON.stringify(state)}\npolicy = ${JSON.stringify(policyFile)}\n${launchMode}[agent]\ncommand = ${array(command)}\nworkspace = ${JSON.stringify(workspace)}\n[agent.filesystem]\nread = ${JSON.stringify(grantRoots(read))}\nwrite = ${JSON.stringify(grantRoots(write))}\nexec = ${array(exec)}\n`;
  return {
    "policy.dw": workspacePolicy(permits, workspace),
    "box.toml": toml + (stock ? network.routes.map((route) => route.egress).join("") : ""),
  };
}
