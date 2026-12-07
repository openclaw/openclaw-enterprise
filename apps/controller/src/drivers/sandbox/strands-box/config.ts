import { isDeepStrictEqual } from "node:util";

import {
  injectionRequestMatch,
  isCanonicalRepositoryGrantList,
  bindingUsesHeader,
  type CredentialSourceSnapshot,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { BOX_SKILLS_DIRECTORY } from "../../compute/kubernetes/repository-native-configuration.ts";
import { isGitHubRepositoryReadRequest } from "../../repo/github/access/registry.ts";
import type { StrandsBoxOptions } from "./driver.ts";

// Box's Shell names a path under the operator home (/home/node) as ~/...
const SHELL_SKILLS = BOX_SKILLS_DIRECTORY.replace(/^\/home\/node(?=\/)/u, "~");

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

export const GITHUB_GIT_ENV = "OCE_GITHUB_GIT_AUTH";

export interface StockStagedSourceDescriptor {
  readonly sourceId: string;
  readonly bindingRef: string;
  readonly environment: string;
  /** Stock launcher profile. Both client profiles require Authorization on every rule. */
  readonly presentation: "bearer" | "github_repository";
  readonly rotating: boolean;
  readonly credsd?: readonly string[];
}

export type StockHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export const STOCK_HTTP_METHODS: ReadonlySet<string> = new Set<StockHttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
]);

type StockHttpRequest = { method: StockHttpMethod; path: string; guardRepositoryRead?: boolean };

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

function cedarPathPredicate(path: string, guardRepositoryRead = false): string {
  if (!path.endsWith("/**")) {
    return `context.input.path == ${JSON.stringify(path)}`;
  }
  const base = path.slice(0, -3);
  if (base === "") {
    return 'context.input.path like "/*"';
  }
  const family = `(context.input.path == ${JSON.stringify(base)} || context.input.path like ${JSON.stringify(`${base}/*`)})`;
  if (!guardRepositoryRead) {
    return family;
  }
  // Box forwards the canonical URI path. Exclude escapes and segments an origin
  // could normalize again across the repository boundary. Keep .diff and .patch.
  // These forms match the read families, so this guard is the only rule that refuses them.
  return `${family} && !(context.input.path like "*%*") && !(context.input.path like "*;*") && !(context.input.path like "*//*") && !(context.input.path like ${JSON.stringify(`${base}/*..*`)}) && !(context.input.path like ${JSON.stringify(`${base}/*.+*.*`)})`;
}

export function boxDestinationPattern(host: string, port: number, path: string): string {
  if (!path.endsWith("/**")) {
    return `${host}:${port}${path}`;
  }
  const base = path.slice(0, -3);
  return base === "" ? `${host}:${port}` : `${host}:${port}${base}`;
}

// Dogwood limits expression nesting to 32. Keep large multi-repository policies shallow.
function cedarAlternatives(predicates: readonly string[], balance: boolean): string {
  if (predicates.length === 1) {
    return predicates[0]!;
  }
  if (!balance || predicates.length <= 12) {
    return `(${predicates.map((match) => `(${match})`).join(" || ")})`;
  }
  const mid = Math.floor(predicates.length / 2);
  return `(${cedarAlternatives(predicates.slice(0, mid), true)} || ${cedarAlternatives(predicates.slice(mid), true)})`;
}

/** Keep request predicates and Box's prefix destinations derived from the same operations.
 * The caller must first authorize the entire subject and credential. This only renders transport. */
export function interceptedEndpoint(
  index: number,
  host: string,
  port: number,
  requests: readonly [StockHttpRequest, ...StockHttpRequest[]],
  balance = false,
) {
  const predicates = requests.map(
    ({ method, path, guardRepositoryRead }) =>
      `context.input.method == ${JSON.stringify(method)} && ${cedarPathPredicate(path, guardRepositoryRead)}`,
  );
  const alternatives = cedarAlternatives(predicates, balance);
  const requestScope = ` && context.input.intercepted && ${alternatives}`;
  const destinations = [
    ...new Set(requests.map(({ path }) => boxDestinationPattern(host, port, path))),
  ];
  return {
    policy: endpointPermit(index, host, port, requestScope),
    policyAt: (routeIndex: number) => endpointPermit(routeIndex, host, port, requestScope),
    destinations: JSON.stringify(destinations),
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

function renderEnvEgress(
  section: string,
  destinations: readonly string[],
  environment: string,
): string {
  const lines = [
    "",
    `[egress.${section}]`,
    `destinations = ${JSON.stringify(destinations)}`,
    `secret.ref = ${JSON.stringify(`env://${environment}`)}`,
  ];
  lines.push('secret.inject = "phantom"', "");
  return lines.join("\n");
}

function renderCredsdEgress(
  section: string,
  destinations: readonly string[],
  credential: string,
  environment: string,
  options?: { readonly placement?: "basic_auth"; readonly prefix?: string },
): string {
  const lines = [
    "",
    `[egress.${section}]`,
    `destinations = ${JSON.stringify(destinations)}`,
    `secret.ref = ${JSON.stringify(`credsd://${credential}`)}`,
    'secret.type = "token"',
    `secret.env = ${JSON.stringify(environment)}`,
  ];
  if (options?.placement) {
    lines.push(`secret.placement = ${JSON.stringify(options.placement)}`);
  }
  if (options?.prefix) {
    lines.push(`secret.prefix = ${JSON.stringify(options.prefix)}`);
  }
  lines.push('secret.inject = "phantom"', "");
  return lines.join("\n");
}

function normalizeDestinationPath(path: string): string {
  if (path === "" || path === "/") {
    return "/";
  }
  return path.endsWith("/") ? path.slice(0, -1) : path;
}

export function pathPrefixCovers(prefix: string, candidate: string): boolean {
  const normalizedPrefix = normalizeDestinationPath(prefix);
  const normalizedCandidate = normalizeDestinationPath(candidate);
  if (normalizedPrefix === "/") {
    return true;
  }
  return (
    normalizedCandidate === normalizedPrefix ||
    normalizedCandidate.startsWith(`${normalizedPrefix}/`)
  );
}

export function httpDestinations(matches: readonly DeploymentRequestMatch[]): string[] {
  const entries: {
    authority: string;
    path: string;
    normalizedPath: string;
    destination: string;
  }[] = [];
  const seen = new Map<string, number>();
  for (const match of matches) {
    const port = match.ports[0]?.from;
    const req = match.requestPolicy;
    if (port === undefined || req?.type !== "http") {
      continue;
    }
    const destination = boxDestinationPattern(match.host, port, req.path);
    const authority = `${match.host}:${port}`;
    const path = destination.slice(authority.length);
    const normalizedPath = normalizeDestinationPath(path);
    const dedupKey = `${authority}${normalizedPath}`;
    const existingIndex = seen.get(dedupKey);
    if (existingIndex !== undefined) {
      // When both a trailing-slash path and its non-trailing-slash equivalent appear
      // (for example, /v1/items/ before /v1/items), always retain the broader
      // non-trailing-slash destination regardless of input order.
      if (entries[existingIndex]!.path.endsWith("/") && !path.endsWith("/")) {
        entries[existingIndex] = { authority, path, normalizedPath, destination };
      }
      continue;
    }
    seen.set(dedupKey, entries.length);
    entries.push({ authority, path, normalizedPath, destination });
  }
  // Box refuses overlapping destination prefixes even within one [egress.*] entry.
  // Collapse narrower paths covered by a broader prefix on the same host:port;
  // Cedar policy.dw still enforces every exact method and path predicate.
  return entries
    .filter(
      (entry, index) =>
        !entries.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            other.authority === entry.authority &&
            (other.normalizedPath !== entry.normalizedPath || otherIndex < index) &&
            pathPrefixCovers(other.path, entry.path),
        ),
    )
    .map(({ destination }) => destination);
}

/** Compile all admitted whole-Agent routes into Cedar permits, Box egress blocks, and descriptors. */
export function compileStockRoutes(
  policy: DeploymentPolicy,
  credentialSources?: readonly CredentialSourceSnapshot[],
): {
  readonly routes: readonly {
    readonly policy: string;
    readonly egress: string;
    readonly secretSources?: boolean;
  }[];
  readonly descriptors: readonly StockStagedSourceDescriptor[];
  readonly expectedPhantomEnvs: readonly string[];
} {
  const repository = policy.bindings.find(({ consumer }) => consumer.kind === "repository");
  const repositoryReads = policy.injectionPolicies
    .find(({ bindingRef }) => bindingRef === repository?.bindingRef)
    ?.allowedRequests.map(injectionRequestMatch)
    .filter(isGitHubRepositoryReadRequest);
  // Group all admitted network requests by host:port preserving first-seen order.
  const endpointGroups = new Map<
    string,
    { host: string; port: number; requests: StockHttpRequest[] }
  >();
  for (const match of policy.networkAccessPolicy.allowed) {
    const port = match.ports[0]?.from;
    const req = match.requestPolicy;
    if (port === undefined || req?.type !== "http" || !STOCK_HTTP_METHODS.has(req.method)) {
      throw new Error("Unsupported Strands Box HTTP route.");
    }
    const key = `${match.host}:${port}`;
    let group = endpointGroups.get(key);
    if (!group) {
      group = { host: match.host, port, requests: [] };
      endpointGroups.set(key, group);
    }
    const method = req.method as StockHttpMethod;
    if (!group.requests.some((r) => r.method === method && r.path === req.path)) {
      group.requests.push({
        method,
        path: req.path,
        guardRepositoryRead:
          repositoryReads?.some((read) => isDeepStrictEqual(read, match)) ?? false,
      });
    }
  }
  const policies: string[] = [];
  let endpointIndex = 0;
  for (const group of endpointGroups.values()) {
    const [first, ...rest] = group.requests;
    if (!first) {
      continue;
    }
    policies.push(
      interceptedEndpoint(
        endpointIndex++,
        group.host,
        group.port,
        [first, ...rest],
        !!repositoryReads?.length,
      ).policy,
    );
  }

  const injections = new Map(
    policy.injectionPolicies.map((entry) => [entry.bindingRef, entry.allowedRequests]),
  );
  const egressBlocks: string[] = [];
  const descriptors: StockStagedSourceDescriptor[] = [];
  const expectedPhantomEnvs: string[] = [];

  const snapshotsBySourceId = new Map(
    (credentialSources ?? []).map((snapshot) => [snapshot.sourceId, snapshot]),
  );
  let directApiIndex = 0;

  for (const binding of policy.bindings) {
    if (!bindingUsesHeader(policy, binding.bindingRef, "authorization")) {
      throw new Error("Stock Strands Box requires Authorization for each credential request.");
    }
    const allowed = injections.get(binding.bindingRef) ?? [];
    if (binding.consumer.kind === "model") {
      const destinations = httpDestinations(allowed);
      egressBlocks.push(renderEnvEgress("model", destinations, binding.projection.environment));
      descriptors.push({
        sourceId: binding.sourceRef.id,
        bindingRef: binding.bindingRef,
        environment: binding.projection.environment,
        presentation: "bearer",
        rotating: false,
      });
      expectedPhantomEnvs.push(binding.projection.environment);
    } else if (binding.consumer.kind === "repository") {
      const gitRequests = allowed.filter((m) => m.host === "github.com");
      const apiRequests = allowed.filter((m) => m.host === "api.github.com");
      const credsd: string[] = [];
      if (gitRequests.length > 0) {
        egressBlocks.push(
          renderCredsdEgress(
            "github_git",
            httpDestinations(gitRequests),
            "github_git",
            GITHUB_GIT_ENV,
            { placement: "basic_auth" },
          ),
        );
        credsd.push("github_git");
        expectedPhantomEnvs.push(GITHUB_GIT_ENV);
      }
      if (apiRequests.length > 0) {
        // gh CLI sends `Authorization: token <GITHUB_TOKEN>` on REST API calls.
        egressBlocks.push(
          renderCredsdEgress(
            "github_api",
            httpDestinations(apiRequests),
            "github_api",
            binding.projection.environment,
            { prefix: "token " },
          ),
        );
        credsd.push("github_api");
        expectedPhantomEnvs.push(binding.projection.environment);
      }
      descriptors.push({
        sourceId: binding.sourceRef.id,
        bindingRef: binding.bindingRef,
        environment: binding.projection.environment,
        presentation: "github_repository",
        rotating: true,
        credsd,
      });
    } else if (binding.consumer.kind === "credential_source") {
      const snapshot = snapshotsBySourceId.get(binding.sourceRef.id);
      if (snapshot?.sourceType !== "static" && snapshot?.sourceType !== "oauth2-refresh-token") {
        throw new Error("Unsupported Strands Box direct credential source type.");
      }
      const rotating = snapshot.sourceType === "oauth2-refresh-token";
      const section = `api_${directApiIndex++}`;
      // Box 0.3.3 requires env:// secret.env to match the outer env name, whereas credsd://
      // supports arbitrary admitted secret.env names with zero direct keys in launcher env.
      // Static entries omit expires_at in stock-credsd so Box binds them as BoundSecret::Fixed.
      egressBlocks.push(
        renderCredsdEgress(
          section,
          httpDestinations(allowed),
          section,
          binding.projection.environment,
        ),
      );
      descriptors.push({
        sourceId: binding.sourceRef.id,
        bindingRef: binding.bindingRef,
        environment: binding.projection.environment,
        presentation: "bearer",
        rotating,
        credsd: [section],
      });
      expectedPhantomEnvs.push(binding.projection.environment);
    } else {
      throw new Error("Unsupported Strands Box credential binding.");
    }
  }

  const hasRepository = policy.bindings.some((binding) => binding.consumer.kind === "repository");
  const hasDirectApi = policy.bindings.some(
    (binding) => binding.consumer.kind === "credential_source",
  );
  if (hasRepository) {
    const spawnMatch = ["/usr/bin/git", "/usr/local/bin/gh", "/usr/bin/curl"]
      .map((programPath) => `context.input.program_path == ${JSON.stringify(programPath)}`)
      .join(" || ");
    policies.push(
      `@id("admitted_tools")\npermit (principal, action == Box::Action::"shell:spawn", resource)\nwhen { ${spawnMatch} };`,
    );
    policies.push(
      `@id("oce_skills")\npermit (principal, action == Box::Action::"fs:read", resource)\nwhen { context.input.path == ${JSON.stringify(SHELL_SKILLS)} || context.input.path like ${JSON.stringify(`${SHELL_SKILLS}/*`)} };`,
    );
  } else if (hasDirectApi) {
    policies.push(
      `@id("admitted_tools")\npermit (principal, action == Box::Action::"shell:spawn", resource)\nwhen { context.input.program_path == ${JSON.stringify("/usr/bin/curl")} };`,
    );
  }

  const usesCredsd = descriptors.some((descriptor) => (descriptor.credsd?.length ?? 0) > 0);
  const routes = policies.map((item, idx) => ({
    policy: item,
    egress: idx === 0 ? egressBlocks.join("") : "",
    ...(idx === 0 && usesCredsd ? { secretSources: true } : {}),
  }));
  return { routes, descriptors, expectedPhantomEnvs };
}

export function compileStockPolicy(
  policy: DeploymentPolicy,
  workspace = "/home/node/workspace",
  credentialSources?: readonly CredentialSourceSnapshot[],
): string {
  const { routes } = compileStockRoutes(policy, credentialSources);
  return workspacePolicy(
    routes.map((route) => route.policy),
    workspace,
  );
}

type GitOperation = { method: "GET" | "POST"; path: string };

/** Both callers validate the grant before rendering its Git smart-HTTP operations. */
export function gitOperationsForGrant(
  repository: string,
  access: RepositoryNetworkGrant["access"],
) {
  const root = `/${repository}.git`;
  const operations: GitOperation[] = [
    { method: "GET", path: `${root}/info/refs` },
    { method: "POST", path: `${root}/git-upload-pack` },
  ];
  if (access === "write") {
    operations.push({ method: "POST", path: `${root}/git-receive-pack` });
  }
  return operations;
}

/** Render smart HTTP only after admitting a whole-Agent repository grant.
 * Both discovery services share a path. Only a write grant permits the push POST. */
export function gitRoute(grants: readonly RepositoryNetworkGrant[], index = 0) {
  if (!isCanonicalRepositoryGrantList(grants)) {
    throw new Error("Git transport requires canonical repository grants");
  }
  const operations: GitOperation[] = [];
  for (const { repository, access, apiLimits } of grants) {
    if (
      (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
      (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none")
    ) {
      throw new Error("Git transport does not support API grants");
    }
    operations.push(...gitOperationsForGrant(repository, access));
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
  agentEnv,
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
  agentEnv?: Readonly<Record<string, string>>;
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
  const envEntries = Object.entries(agentEnv ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const envTable =
    envEntries.length > 0
      ? `\n[agent.env]\n${envEntries
          .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
          .join("\n")}\n`
      : "";
  const toml = `name = "${name.slice(0, 32)}"\nbox_dir = ${JSON.stringify(state)}\npolicy = ${JSON.stringify(policyFile)}\n${launchMode}[agent]\ncommand = ${array(command)}\nworkspace = ${JSON.stringify(workspace)}\n[agent.filesystem]\nread = ${JSON.stringify(grantRoots(read))}\nwrite = ${JSON.stringify(grantRoots(write))}\nexec = ${array(exec)}\n${envTable}`;
  return {
    "policy.dw": workspacePolicy(permits, workspace),
    "box.toml": toml + (stock ? network.routes.map((route) => route.egress).join("") : ""),
  };
}
