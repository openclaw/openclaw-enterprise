import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/client";
import {
  ANY_EXECUTABLE,
  STANDARD_HTTP_METHODS,
  requestCovered,
  type DeploymentCredentialBinding,
  type DeploymentRequestMatch,
  type PluginManualOAuthRequirements,
  isAllowedDirectCredentialEnvironment,
  validRequestPath,
  type PluginDeploymentNetworkRequirement,
  isAllowedSecretBindingDestination,
  pathCovered,
  importedPluginDigest,
  type ImportedMcpServer,
  type PluginConnectionRelease,
  type PluginDesiredSelection,
  type PluginToolPolicy,
  type ConnectionEndpoint,
  type ConnectionTemplateVersion,
  type StoredCredentialSource as CredentialSource,
  type PluginCatalogEntry,
  type PluginDesiredState,
  type PluginDeploymentContract,
  type PluginDriver,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError, matchesPluginTemplate } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import { exactDnsName } from "../credential-source-endpoint.ts";
import { googleWorkspaceCredentialPolicy } from "./google-workspace/credential-policy.ts";
import { Type } from "typebox";
import { Check } from "typebox/value";

const httpsEndpoint = Type.String({ pattern: "^https://[a-z0-9.-]+/[a-zA-Z0-9/._~-]+$" });
const credentialSlot = Type.Object(
  {
    label: Type.String({ minLength: 1 }),
    issuer: Type.Union([Type.String({ pattern: "^https://[a-z0-9.-]+$" }), httpsEndpoint]),
    tokenEndpoint: httpsEndpoint,
    delivery: Type.Object(
      {
        role: Type.Literal("harness"),
        env: Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" }),
        presentation: Type.Literal("bearer"),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const endpointSetSlot = Type.Object(
  {
    label: credentialSlot.properties.label,
    endpoints: Type.Array(
      Type.Object(
        {
          issuer: credentialSlot.properties.issuer,
          authorizationUrl: httpsEndpoint,
          tokenUrl: httpsEndpoint,
        },
        { additionalProperties: false },
      ),
      { minItems: 1, uniqueItems: true },
    ),
    delivery: credentialSlot.properties.delivery,
  },
  { additionalProperties: false },
);

function singleSlot<T extends typeof credentialSlot | typeof endpointSetSlot | typeof mcpSlot>(
  slot: T,
) {
  return Type.Record(Type.String({ pattern: "^[a-z][a-z0-9-]*$" }), slot, {
    minProperties: 1,
    maxProperties: 1,
    additionalProperties: false,
  });
}

// A bundled package derives all runtime metadata from its reviewed image manifest.
function loadManagedInstall(packageName: string) {
  const directory = new URL(`../../../plugins/${packageName}/`, import.meta.url);
  const pkg = asRecord(JSON.parse(readFileSync(new URL("plugin.json", directory), "utf8")));
  const extension = asRecord(asRecord(pkg?.extensions)?.["ai.openclaw.oce"]);
  const policyScope = extension?.policyScope;
  const runtimeName =
    typeof extension?.id === "string"
      ? /^occ-plugin:([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u.exec(extension.id)?.[1]
      : undefined;
  if (
    (policyScope !== "enablement_only" && policyScope !== "tool_human_approval") ||
    extension?.release !== "./ai.openclaw.oce/release.json" ||
    !runtimeName ||
    !isNonEmptyString(extension.displayName) ||
    !isNonEmptyString(pkg?.version) ||
    !isNonEmptyString(pkg?.description)
  ) {
    throw new Error(`Invalid bundled package: ${packageName}.`);
  }
  const bytes = readFileSync(new URL(extension.release, directory));
  const release = asRecord(JSON.parse(bytes.toString("utf8")));
  const placement = asRecord(release?.placement);
  const computeImplementations = placement?.computeImplementations;
  if (
    !isNonEmptyString(placement?.harnessId) ||
    !isNonEmptyString(placement?.mode) ||
    !Array.isArray(computeImplementations) ||
    !computeImplementations.every(isNonEmptyString)
  ) {
    throw new Error(`Invalid placement in bundled package: ${packageName}.`);
  }

  const id = `${extension.id}@${pkg.version}`;
  return {
    id,
    packageName,
    directory,
    release,
    runtimeName,
    policyScope,
    placement: { harnessId: placement.harnessId, mode: placement.mode, computeImplementations },
    releaseSha256: createHash("sha256").update(bytes).digest("hex"),
    entry: {
      id,
      name: extension.displayName,
      description: pkg.description,
      selectableWithoutTools: true,
      tools: [],
    } satisfies PluginCatalogEntry,
  } as const;
}

const marketplaceSchema = Type.Object({
  plugins: Type.Array(
    Type.Object({
      name: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
      source: Type.String(),
    }),
    { minItems: 1 },
  ),
});
const marketplace: unknown = JSON.parse(
  readFileSync(new URL("../../../plugins/marketplace.json", import.meta.url), "utf8"),
);
if (!Check(marketplaceSchema, marketplace)) {
  throw new Error("Invalid bundled plugin marketplace.");
}
const bundledInstalls = marketplace.plugins.map(({ name, source }) => {
  if (source !== "./" + name) {
    throw new Error(`Invalid source for bundled package: ${name}.`);
  }
  return loadManagedInstall(name);
});
function loadManagedSkill(install: ReturnType<typeof loadManagedInstall>) {
  const { release } = install;
  if (
    install.policyScope !== "enablement_only" ||
    typeof release?.skill !== "string" ||
    !/^[a-z][a-z0-9-]*$/.test(release.skill) ||
    install.placement.harnessId !== "openclaw" ||
    install.placement.mode !== "dedicated"
  ) {
    throw new Error(`Invalid managed skill release: ${install.packageName}.`);
  }
  const skillBytes = readFileSync(new URL(`skills/${release.skill}/SKILL.md`, install.directory));
  const skillSha256 = createHash("sha256").update(skillBytes).digest("hex");
  if (skillSha256 !== release.skillSha256) {
    throw new Error(`The managed skill does not match its release: ${install.packageName}.`);
  }
  return { ...install, skill: release.skill, skillSha256 };
}

// Each reviewed operation map owns its executable's routes, including public discovery.
const operationPolicies = [googleWorkspaceCredentialPolicy];

function loadExecutable(install: ReturnType<typeof loadManagedSkill>) {
  const { release } = install;
  const credentials = release?.credentials;
  if (
    !Check(singleSlot(credentialSlot), credentials) ||
    !isNonEmptyString(release?.executable) ||
    !/^[a-z][a-z0-9-]*$/.test(release.executable) ||
    typeof release.runtimeDirectory !== "string" ||
    !/^\/usr\/local\/lib\/oce\/plugins\/[a-z][a-z0-9-]*$/.test(release.runtimeDirectory)
  ) {
    throw new Error(`Invalid managed CLI release: ${install.packageName}.`);
  }
  const artifacts = asRecord(release.artifacts);
  const binarySha256ByPlatform: Record<string, string> = {};
  for (const platform of ["linux-amd64", "linux-arm64"]) {
    const digest = asRecord(artifacts?.[platform])?.binarySha256;
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(
        `Invalid ${platform} executable digest in managed release: ${install.packageName}.`,
      );
    }
    binarySha256ByPlatform[platform] = digest;
  }
  const executable = {
    ...install,
    credentials,
    binarySha256ByPlatform,
    executable: release.executable,
    runtimeDirectory: release.runtimeDirectory,
    binaryPath: `${release.runtimeDirectory}/bin/${release.executable}`,
  };
  const policy = operationPolicies.find(({ packageName }) => packageName === install.packageName);
  if (!policy) {
    throw new Error(`No reviewed operation map for ${install.packageName}.`);
  }
  return { ...executable, networks: policy.deploymentNetworks(executable) };
}

// A missing executable must never grant access to every process. Direct requests
// explicitly select the worker-wide reader. Executable pins come from the operation map.
const httpRequests = Type.Array(
  Type.Object(
    {
      binary: Type.Literal(ANY_EXECUTABLE),
      host: Type.String(),
      method: Type.Union(STANDARD_HTTP_METHODS.map((method) => Type.Literal(method))),
      path: Type.String(),
    },
    { additionalProperties: false },
  ),
  { minItems: 1, uniqueItems: true },
);

function loadRequests(install: ReturnType<typeof loadManagedSkill>) {
  const requests = install.release?.requests;
  const credentials = install.release?.credentials;
  if (!Check(singleSlot(endpointSetSlot), credentials)) {
    throw new Error(`Invalid managed HTTP skill account: ${install.packageName}.`);
  }
  const slot = Object.values(credentials)[0]!;
  if (
    !isAllowedDirectCredentialEnvironment(slot.delivery.env) ||
    !Check(httpRequests, requests) ||
    requests.some(({ host, path }) => !exactDnsName(host) || !validRequestPath(path, true))
  ) {
    throw new Error(`Invalid managed HTTP skill: ${install.packageName}.`);
  }
  const networks: PluginDeploymentNetworkRequirement[] = requests.map(
    ({ binary, host, method, path }) => ({
      id: `${method}:${host}:${path}`,
      toolId: install.skill,
      purpose: "invocation",
      match: {
        binary,
        host,
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method, path },
      },
    }),
  );
  return { ...install, credentials, networks: { networkOnly: [], credential: networks } };
}
export type ManagedSkillInstall =
  ReturnType<typeof loadExecutable> | ReturnType<typeof loadRequests>;

const mcpSlot = Type.Object(
  {
    label: Type.String({ minLength: 1 }),
    issuer: Type.String({ minLength: 1 }),
    delivery: credentialSlot.properties.delivery,
    mcp: Type.Object({
      server: Type.String({ pattern: "^[a-zA-Z](?:[a-zA-Z0-9_-]{0,21}[a-zA-Z0-9])?$" }),
      resource: Type.String(),
      versions: Type.Array(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }), {
        minItems: 1,
        uniqueItems: true,
      }),
    }),
  },
  { additionalProperties: false },
);
const mcpEndpointUrl = /^https:\/\/[a-z0-9.-]+(?::[1-9][0-9]{0,4})?\/[a-zA-Z0-9/._~-]{0,255}$/u;

function loadManagedMcpInstall(install: ReturnType<typeof loadManagedInstall>) {
  const invalid = () => new Error(`Invalid managed MCP release: ${install.packageName}.`);
  const { release } = install;
  const slots = release?.credentials;
  if (
    install.policyScope !== "tool_human_approval" ||
    !Check(singleSlot(mcpSlot), slots) ||
    install.placement.harnessId !== "openclaw" ||
    install.placement.mode !== "dedicated"
  ) {
    throw invalid();
  }
  const [slotId, slot] = Object.entries(slots)[0]!;
  const { server, resource, versions } = slot.mcp;
  const bytes = readFileSync(new URL("mcp.json", install.directory));
  const manifestSha256 = createHash("sha256").update(bytes).digest("hex");
  if (manifestSha256 !== release?.mcpServersSha256) {
    throw invalid();
  }
  const manifest = asRecord(JSON.parse(bytes.toString("utf8")));
  const servers = asRecord(manifest?.mcpServers);
  const declaration = asRecord(servers?.[server]);
  const url =
    typeof declaration?.url === "string" && mcpEndpointUrl.test(declaration.url)
      ? URL.parse(declaration.url)
      : null;
  if (
    !servers ||
    Object.keys(servers).length !== 1 ||
    declaration?.type !== "streamable-http" ||
    !url ||
    url.href !== declaration.url ||
    !isAllowedSecretBindingDestination(slot.delivery.env) ||
    !exactDnsName(url.hostname) ||
    !url.hostname.includes(".") ||
    (resource !== url.origin && resource !== url.href)
  ) {
    throw invalid();
  }
  return {
    ...install,
    credentials: slots,
    server,
    slotId,
    manifestSha256,
    importedPluginId: undefined,
    url: url.href,
    endpoint: { host: url.hostname, port: Number(url.port || 443), path: url.pathname },
    credentialEnvironment: slot.delivery.env,
    credentialLabel: slot.label,
    binaryPath: "/usr/local/bin/node",
    mcpVersions: Object.freeze(versions),
  } as const;
}

export type ManagedMcpInstall =
  ReturnType<typeof loadManagedMcpInstall> | ReturnType<typeof importedMcpInstall>;

/** MCP protocol exchanges and exact tool calls the worker needs for this selection. */
export function managedMcpRequests(
  toolNames: readonly string[],
): readonly { method: string; toolName?: string }[] {
  const methods = toolNames.length
    ? ["ping", "initialize", "notifications/initialized", "tools/list"]
    : ["ping"];
  return [
    ...methods.map((method) => ({ method })),
    ...toolNames.map((toolName) => ({ method: "tools/call", toolName })),
  ];
}

// Each bundled release currently binds one account. Reject partial or competing
// declarations before they can select a different credential delivery path.
function loadBundledRelease(install: ReturnType<typeof loadManagedInstall>) {
  const { release, packageName } = install;
  if (!release || "capabilities" in release) {
    throw new Error(`Invalid managed release: ${packageName}.`);
  }
  const hasExecutable =
    "executable" in release ||
    "runtimeDirectory" in release ||
    "artifacts" in release ||
    "operationsSha256" in release;
  if ("mcpServersSha256" in release) {
    if (hasExecutable || "requests" in release || "skill" in release || "skillSha256" in release) {
      throw new Error(`Conflicting server and skill declarations: ${packageName}.`);
    }
    return loadManagedMcpInstall(install);
  }
  const skill = loadManagedSkill(install);
  if ("requests" in release) {
    if (hasExecutable) {
      throw new Error(`Conflicting executable and direct requests: ${packageName}.`);
    }
    return loadRequests(skill);
  }
  if (!hasExecutable) {
    throw new Error(`Missing credential consumer: ${packageName}.`);
  }
  return loadExecutable(skill);
}

export const managedInstalls = Object.freeze(bundledInstalls.map(loadBundledRelease));
export const managedMcpInstalls = managedInstalls.filter((install) => "server" in install);

type PluginConsumer = Extract<DeploymentCredentialBinding["consumer"], { kind: "plugin" }>;

/** A saved request can narrow the reviewed route, but cannot change its consumer. */
export function managedPluginRequestAllowed(
  consumer: PluginConsumer,
  environment: string,
  request: DeploymentRequestMatch,
): boolean {
  const install = managedInstalls.find(({ id }) => id === consumer.pluginId);
  if (!install || !("networks" in install)) {
    return request.binary !== ANY_EXECUTABLE;
  }
  return (
    consumer.connection === "default" &&
    Object.hasOwn(install.credentials, consumer.requirement) &&
    install.credentials[consumer.requirement]?.delivery.env === environment &&
    requestCovered(
      request,
      install.networks.credential.map(({ match }) => match),
    )
  );
}

type Releases = Readonly<Record<string, PluginConnectionRelease>>;

/** The release supplies only the endpoint. OCE owns the alias and placeholder. */
export function importedMcpInstall(
  release: Pick<PluginConnectionRelease, "digest">,
  server: ImportedMcpServer,
) {
  const url = URL.parse(server.url);
  if (
    !/^[a-f0-9]{64}$/.test(release.digest) ||
    !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(server.name) ||
    Object.hasOwn(Object.prototype, server.name) ||
    !mcpEndpointUrl.test(server.url) ||
    !url ||
    url.href !== server.url ||
    !exactDnsName(url.hostname) ||
    !url.hostname.includes(".") ||
    /(?:^|[.])(?:localhost|localdomain)$/.test(url.hostname)
  ) {
    throw new ConfigurationHarnessError(
      "Imported MCP requires a fixed HTTPS endpoint and a valid release and server name.",
    );
  }
  const suffix = createHash("sha256")
    .update(release.digest + ":" + server.name + ":" + url.href)
    .digest("hex")
    .slice(0, 24);
  const alias = /^[a-zA-Z](?:[a-zA-Z0-9_-]{0,21}[a-zA-Z0-9])?$/.test(server.name)
    ? server.name
    : "import_" + suffix.slice(0, 16);
  const environment = "PLUGIN_MCP_" + suffix.toUpperCase() + "_TOKEN";
  const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
  const id = `occ-mcp:${release.digest}:${server.name}`;
  return {
    id,
    importedPluginId: `occ-import:${release.digest}`,
    runtimeName: "import-" + suffix,
    server: alias,
    slotId: server.name,
    url: url.href,
    endpoint: { host: url.hostname, port: Number(url.port || 443), path: url.pathname },
    credentialEnvironment: environment,
    credentialLabel: server.name,
    credentials: {
      [server.name]: {
        label: server.name,
        delivery: { role: "harness", env: environment, presentation: "bearer" },
      },
    },
    entry: { id, name: server.name, selectableWithoutTools: true, tools: [] },
    binaryPath: "/usr/local/bin/node",
    mcpVersions: versions,
    releaseSha256: release.digest,
    policyScope: "tool_human_approval",
  } as const;
}

export function importedSlot(pluginId: string, slotId: string, release?: PluginConnectionRelease) {
  if (!release || pluginId !== `occ-import:${release.digest}`) {
    return undefined;
  }
  const server = release.mcpServers.find((entry) => entry.name === slotId);
  return server && importedMcpInstall(release, server);
}

function importedInstalls(releases: Releases) {
  return Object.entries(releases).flatMap(([id, release]) => {
    if (id !== `occ-import:${release.digest}`) {
      throw new ConfigurationHarnessError(
        "The selected imported release does not match its digest.",
      );
    }
    return release.mcpServers.map((server) => importedMcpInstall(release, server));
  });
}

function managedMcpInstallsForReleases(releases: Releases = {}): readonly ManagedMcpInstall[] {
  return [...managedMcpInstalls, ...importedInstalls(releases)];
}

export function managedInstallsForReleases(releases: Releases = {}) {
  return [...managedInstalls, ...importedInstalls(releases)];
}

type ServerBinding = {
  sourceId: string;
  toolNames: string[];
  tools?: Readonly<Record<string, PluginToolPolicy>>;
};

/** Parse before OCC resolves credentials. Only IDs from this release may select a slot. */
function importedServerBindings(
  pluginId: string,
  selection: PluginDesiredSelection,
): Record<string, ServerBinding> {
  const policy = selection.driverPolicy;
  if (!policy) {
    return {};
  }
  const servers = asRecord(policy.servers);
  if (
    !selection.enabled ||
    !servers ||
    policy.releaseSha256 !== importedPluginDigest(pluginId) ||
    Object.keys(policy).some((key) => key !== "releaseSha256" && key !== "servers")
  ) {
    throw new ConfigurationHarnessError(
      "Imported server bindings must name their enabled, published release.",
    );
  }
  const entries = Object.entries(servers).map(([name, raw]) => {
    const binding = asRecord(raw);
    const tools = asRecord(binding?.tools);
    if (
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      !binding ||
      typeof binding.sourceId !== "string" ||
      !binding.sourceId.startsWith("cs_") ||
      !Array.isArray(binding.toolNames) ||
      !binding.toolNames.every((tool) => typeof tool === "string") ||
      Object.keys(binding).some((key) => !["sourceId", "toolNames", "tools"].includes(key)) ||
      (binding.tools !== undefined &&
        (!tools || Object.values(tools).some((tool) => !asRecord(tool))))
    ) {
      throw new ConfigurationHarnessError(
        "An imported MCP server requires one Source and a list of selected tools.",
      );
    }
    return [
      name,
      {
        sourceId: binding.sourceId,
        toolNames: binding.toolNames,
        ...(tools && { tools: tools as Readonly<Record<string, PluginToolPolicy>> }),
      },
    ] as const;
  });
  return Object.fromEntries(entries);
}

/** Derive one runtime selection per connected server, retaining the release as the saved identity. */
export function managedSelectionsForImportedReleases(
  selections: PluginDesiredState,
  releases: Releases,
): PluginDesiredState {
  const effective: Record<string, PluginDesiredSelection> = { ...selections };
  for (const [id, selection] of Object.entries(selections)) {
    if (!importedPluginDigest(id)) {
      continue;
    }
    delete effective[id];
    const servers = importedServerBindings(id, selection);
    if (!selection.enabled) {
      continue;
    }
    const release = releases[id];
    if (!release || id !== `occ-import:${release.digest}`) {
      throw new ConfigurationHarnessError(
        "The selected imported plugin must match its published release digest.",
      );
    }
    for (const [slot, binding] of Object.entries(servers)) {
      const install = importedSlot(id, slot, release);
      if (!install) {
        throw new ConfigurationHarnessError(
          "The selected server is absent from the imported release.",
        );
      }
      if (Object.hasOwn(effective, install.id)) {
        throw new ConfigurationHarnessError("The same imported MCP server was selected twice.");
      }
      effective[install.id] = {
        enabled: true,
        driverPolicy: {
          releaseSha256: release.digest,
          credentials: { [slot]: binding.sourceId },
          toolNames: binding.toolNames,
        },
        ...(binding.tools && { tools: binding.tools }),
      };
    }
  }
  // The proxy has one credential authority per host/port. Refuse ambiguous registrations.
  const endpoints = new Set<string>();
  for (const { install } of managedMcpCredentialBindings(
    effective,
    managedMcpInstallsForReleases(releases),
  )) {
    const endpoint = install.endpoint.host + ":" + install.endpoint.port;
    if (endpoints.has(endpoint)) {
      throw new ConfigurationHarnessError(
        "More than one selected MCP server uses the same credentialed host and port.",
      );
    }
    endpoints.add(endpoint);
  }
  return effective;
}

function managedMcpToolNameFits(install: ManagedMcpInstall, name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[a-zA-Z](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(name) &&
    `oce_mcp_${install.server}_${name}`.length <= 64
  );
}

/** Discovery must offer only tool names that the reviewed Plugin can actually deploy. */
export function deployableManagedMcpToolNames(
  install: ManagedMcpInstall,
  names: readonly string[],
) {
  const candidates = [...new Set(names)].filter((name) => managedMcpToolNameFits(install, name));
  const counts = new Map<string, number>();
  for (const name of candidates) {
    const folded = name.toLowerCase();
    counts.set(folded, (counts.get(folded) ?? 0) + 1);
  }
  return new Set(candidates.filter((name) => counts.get(name.toLowerCase()) === 1));
}

if (
  new Set(managedInstalls.map(({ runtimeName }) => runtimeName)).size !== managedInstalls.length ||
  new Set(managedMcpInstalls.map(({ endpoint }) => `${endpoint.host}:${endpoint.port}`)).size !==
    managedMcpInstalls.length
) {
  throw new Error(
    "Bundled plugins must have distinct runtime names and managed MCP hosts and ports.",
  );
}

/** A selection holds references only. Installation without an account remains valid. */
export function managedCredentialBinding(
  selections: PluginDesiredState | undefined,
  install: ManagedSkillInstall,
) {
  const selection = selections?.[install.id];
  const policy = selection?.driverPolicy;
  if (policy === undefined) {
    return undefined;
  }
  const bindings = Object.entries(asRecord(policy.credentials) ?? {});
  const entry = bindings[0];
  if (policy.releaseSha256 !== install.releaseSha256) {
    throw new ConfigurationHarnessError(
      `The ${install.entry.name} release has changed. Select the account again for the current release.`,
    );
  }
  if (!selection?.enabled || Object.keys(policy).length !== 2 || bindings.length !== 1 || !entry) {
    throw new ConfigurationHarnessError(
      "Enable the plugin and select exactly one credential slot, or clear its credential policy.",
    );
  }
  const [slot, sourceId] = entry;
  const available = install.credentials;
  const credential = Object.hasOwn(available, slot) ? available[slot] : undefined;
  if (!credential || typeof sourceId !== "string" || !sourceId.startsWith("cs_")) {
    throw new ConfigurationHarnessError(
      "Select an Agent credential source for a declared plugin slot.",
    );
  }
  return { install, slot, sourceId, credential };
}

export function managedSkillCredentialBindings(selections: PluginDesiredState | undefined) {
  return managedInstalls
    .filter((install) => "skill" in install)
    .map((install) => managedCredentialBinding(selections, install))
    .filter((binding) => binding !== undefined);
}

/** Upstream tool names belong to one pinned MCP server. */
export function managedMcpCredentialBinding(
  selections: PluginDesiredState | undefined,
  install: ManagedMcpInstall,
) {
  const selection = selections?.[install.id];
  const policy = selection?.driverPolicy;
  if (policy === undefined) {
    return undefined;
  }
  if (policy.releaseSha256 !== install.releaseSha256) {
    throw new ConfigurationHarnessError(
      `The ${install.entry.name} release has changed. Select the account again for the current release.`,
    );
  }
  const credentials = asRecord(policy.credentials);
  const sourceId = credentials?.[install.slotId];
  if (
    !selection?.enabled ||
    Object.keys(policy).some(
      (key) => !["releaseSha256", "credentials", "toolNames"].includes(key),
    ) ||
    Object.keys(credentials ?? {}).length !== 1 ||
    typeof sourceId !== "string" ||
    !sourceId.startsWith("cs_")
  ) {
    throw new ConfigurationHarnessError(
      `Enable ${install.entry.name} and select exactly one credential, or clear its credential policy.`,
    );
  }
  const selected = policy.toolNames === undefined ? [] : policy.toolNames;
  // Literal names keep the OpenClaw alias stable and the OpenShell glob exact.
  if (
    !Array.isArray(selected) ||
    !selected.every((name) => managedMcpToolNameFits(install, name)) ||
    new Set(selected.map((name) => name.toLowerCase())).size !== selected.length
  ) {
    throw new ConfigurationHarnessError(
      `Select distinct literal ${install.entry.name} tool names whose OpenClaw aliases fit within 64 characters.`,
    );
  }
  const selectedNames = selected as string[];
  const approvalToolNames: string[] = [];
  for (const [name, tool] of Object.entries(selection.tools ?? {})) {
    if (
      !selectedNames.includes(name) ||
      Object.keys(tool).length !== 1 ||
      (tool.approval !== "none" && tool.approval !== "all_actions")
    ) {
      throw new ConfigurationHarnessError(
        `Select an enabled ${install.entry.name} tool and choose no approval or human approval for each override.`,
      );
    }
    if (tool.approval === "all_actions") {
      approvalToolNames.push(name);
    }
  }
  return { install, sourceId, toolNames: selectedNames, approvalToolNames };
}

export function managedMcpCredentialBindings(
  selections: PluginDesiredState | undefined,
  installs: readonly ManagedMcpInstall[] = managedMcpInstalls,
) {
  const servers = new Set<string>();
  const tools = new Set<string>();
  const bindings = [];
  for (const install of installs) {
    if (selections?.[install.id]?.enabled) {
      if (servers.has(install.server)) {
        throw new ConfigurationHarnessError(
          `Two enabled MCP packages use the same worker server name: ${install.server}.`,
        );
      }
      servers.add(install.server);
    }
    const binding = managedMcpCredentialBinding(selections, install);
    if (!binding) {
      continue;
    }
    for (const name of binding.toolNames) {
      const alias = `oce_mcp_${install.server}_${name}`.toLowerCase();
      if (tools.has(alias)) {
        throw new ConfigurationHarnessError(
          `Two selected MCP tools use the same Gateway name: ${alias}. Deselect one of them.`,
        );
      }
      tools.add(alias);
    }
    bindings.push(binding);
  }
  return bindings;
}

// Use the same resource boundary as OAuth discovery. A parent resource can protect
// several paths, but each imported slot still requires its exact approved server URL.
function importedResourceMatches(serverUrl: string, resource: string): boolean {
  const configuredResource = URL.parse(resource);
  return (
    !!configuredResource &&
    configuredResource.protocol === "https:" &&
    !configuredResource.username &&
    !configuredResource.password &&
    !configuredResource.hash &&
    checkResourceAllowed({
      requestedResource: resourceUrlFromServerUrl(new URL(serverUrl)),
      configuredResource,
    })
  );
}

export function managedMcpSlotAcceptsSource(
  install: ManagedMcpInstall,
  source: CredentialSource,
  template?: ConnectionTemplateVersion,
): boolean {
  if (
    source.ownerCapability !== "token_service" ||
    source.state !== "ready" ||
    !source.connectionTemplateId ||
    template?.templateId !== source.connectionTemplateId
  ) {
    return false;
  }
  const endpoint = install.endpoint;
  const destinationMatches = ({ host, port, path }: ConnectionEndpoint) =>
    host === endpoint.host && port === endpoint.port && pathCovered(endpoint.path, path);
  if (source.type === "static") {
    return (
      template.mode === "static" &&
      template.destinations.some(
        (destination) => destination.method === "POST" && destinationMatches(destination),
      )
    );
  }
  return (
    source.consent.kind === "connection_template" &&
    source.consent.revocationRequestedBy === undefined &&
    source.consent.revokedAt === undefined &&
    template.mode === "mcp_discovery" &&
    template.mcp?.serverUrl === install.url &&
    (install.importedPluginId !== undefined
      ? importedResourceMatches(install.url, template.mcp.resource)
      : template.issuer === install.credentials[install.slotId]!.issuer &&
        template.mcp.resource === install.credentials[install.slotId]!.mcp.resource) &&
    template.destinations.some(destinationMatches)
  );
}

function acceptsManagedSource(
  install: ManagedSkillInstall | ManagedMcpInstall,
  requirement: string,
  source: CredentialSource,
  template?: ConnectionTemplateVersion,
): boolean {
  if ("server" in install) {
    return requirement === install.slotId && managedMcpSlotAcceptsSource(install, source, template);
  }
  if (
    source.ownerCapability !== "token_service" ||
    source.state !== "ready" ||
    source.type !== "oauth2-refresh-token" ||
    source.consent.kind !== "connection_template" ||
    source.consent.revocationRequestedBy !== undefined ||
    source.consent.revokedAt !== undefined ||
    !template ||
    template.templateId !== source.connectionTemplateId
  ) {
    return false;
  }
  const requirements = manualOAuthRequirements(install, requirement);
  return !!requirements && matchesPluginTemplate(requirements, template);
}

function manualOAuthRequirements(
  install: ManagedSkillInstall,
  slotId: string,
): PluginManualOAuthRequirements | undefined {
  if (!Object.hasOwn(install.credentials, slotId)) {
    return undefined;
  }
  const slot = install.credentials[slotId]!;
  return {
    endpoints:
      "endpoints" in slot
        ? slot.endpoints
        : [{ issuer: slot.issuer, tokenUrl: slot.tokenEndpoint }],
    requests: install.networks.credential.map(({ match }) => match),
  };
}

function trustedRecipients(install: (typeof managedInstalls)[number], id: string) {
  if ("server" in install) {
    const { issuer, mcp } = install.credentials[id]!;
    return {
      issuers: [issuer],
      recipient: { mode: "mcp_discovery" as const, serverUrl: install.url, resource: mcp.resource },
    };
  }
  const slot = install.credentials[id]!;
  if ("endpoints" in slot) {
    const { endpoints } = slot;
    return {
      issuers: endpoints.map(({ issuer }) => issuer),
      recipient: { mode: "manual" as const, endpoints },
    };
  }
  const { issuer, tokenEndpoint } = slot;
  return { issuers: [issuer], recipient: { mode: "manual" as const, tokenUrl: tokenEndpoint } };
}

export function managedPluginCredentials(
  driver: PluginDeploymentContract,
): NonNullable<PluginDriver["credentials"]> {
  return {
    manualOAuthRequirements(pluginId, slotId) {
      const install = managedInstalls.find(({ id }) => id === pluginId);
      return install && "skill" in install ? manualOAuthRequirements(install, slotId) : undefined;
    },
    selectedBindings({ pluginId, selection }) {
      if (importedPluginDigest(pluginId)) {
        const servers = importedServerBindings(pluginId, selection);
        return Object.fromEntries(
          Object.entries(servers).map(([slot, binding]) => [slot, { default: binding.sourceId }]),
        );
      }
      const credentials = selection.driverPolicy?.credentials;
      if (credentials === undefined) {
        return {};
      }
      const slots = asRecord(credentials);
      if (!selection.enabled || !slots) {
        throw new ConfigurationHarnessError(`Invalid credential selection for ${pluginId}.`);
      }
      return Object.fromEntries(
        Object.entries(slots).map(([slot, sourceId]) => {
          if (
            !/^[a-z][a-z0-9-]*$/.test(slot) ||
            typeof sourceId !== "string" ||
            !sourceId.startsWith("cs_")
          ) {
            throw new ConfigurationHarnessError(`Invalid credential binding for ${pluginId}.`);
          }
          return [slot, { default: sourceId }];
        }),
      );
    },
    mcpToolDiscovery(
      pluginId: string,
      slotId: string,
      source: CredentialSource,
      template,
      release,
    ) {
      const install = importedPluginDigest(pluginId)
        ? importedSlot(pluginId, slotId, release)
        : managedMcpInstalls.find(({ id }) => id === pluginId);
      if (
        !install ||
        slotId !== install.slotId ||
        !managedMcpSlotAcceptsSource(install, source, template)
      ) {
        return undefined;
      }
      return { endpoint: install.url };
    },
    choices(sources: readonly CredentialSource[], templates, releases = []) {
      const bundled = managedInstalls.flatMap((install) =>
        Object.entries(install.credentials).map(([id, slot]) => ({
          pluginId: install.id,
          releaseSha256: install.releaseSha256,
          id,
          label: slot.label,
          ...("server" in install && { toolDiscovery: true as const }),
          ...trustedRecipients(install, id),
          sources: sources
            .filter((source) =>
              acceptsManagedSource(install, id, source, templates?.get(source.id)),
            )
            .map(({ id, name }) => ({ id, name })),
        })),
      );
      const imported = releases.flatMap((release) =>
        release.mcpServers.map((server) => {
          const install = importedMcpInstall(release, server);
          return {
            pluginId: `occ-import:${release.digest}`,
            releaseSha256: release.digest,
            id: server.name,
            label: server.name,
            serverUrl: server.url,
            toolDiscovery: true as const,
            sources: sources
              .filter((source) =>
                managedMcpSlotAcceptsSource(install, source, templates?.get(source.id)),
              )
              .map(({ id, name }) => ({ id, name })),
          };
        }),
      );
      return [...bundled, ...imported];
    },
    async validate(selections, sources, modelSourceId, templates, releases = {}, savedSlot) {
      const sourcesById = new Map(sources.map((source) => [source.id, source]));
      const effective = managedSelectionsForImportedReleases(selections, releases);
      const installs = managedInstallsForReleases(releases);
      for (const [pluginId, selection] of Object.entries(effective)) {
        const install = installs.find(({ id }) => id === pluginId);
        // Selection validity is checked above for the complete release. A saved
        // discovery grant belongs only to its server, even if a sibling lost access.
        if (
          savedSlot !== undefined &&
          install &&
          "server" in install &&
          install.importedPluginId !== undefined &&
          install.slotId !== savedSlot
        ) {
          continue;
        }
        const unavailable = () =>
          new ConfigurationHarnessError(
            `Select a ready ${install?.entry.name ?? pluginId} account that matches the reviewed credential slot.`,
          );
        if (install) {
          const selected = { [pluginId]: selection };
          const binding =
            "skill" in install
              ? managedCredentialBinding(selected, install)
              : managedMcpCredentialBinding(selected, install);
          if (binding) {
            const slot = Object.keys(asRecord(selection.driverPolicy?.credentials) ?? {})[0];
            const source = sourcesById.get(binding.sourceId);
            if (
              !slot ||
              !source ||
              source.id === modelSourceId ||
              !acceptsManagedSource(install, slot, source, templates?.get(source.id))
            ) {
              throw unavailable();
            }
            continue;
          }
        }
        // Existing Agent selections name one source per slot. Only OCC's authorized
        // source records can supply the Namespace and identity for its default connection.
        const connections = Object.fromEntries(
          Object.entries(asRecord(selection.driverPolicy?.credentials) ?? {}).map(
            ([requirement, id]) => {
              const source = typeof id === "string" ? sourcesById.get(id) : undefined;
              if (!source) {
                throw unavailable();
              }
              return [
                requirement,
                {
                  default: {
                    kind: "credential_source" as const,
                    namespaceId: source.namespaceId,
                    id: source.id,
                  },
                },
              ];
            },
          ),
        );
        const deployment = await driver.describeDeployment({
          plugin: { catalog: "driver", pluginId },
          selection,
          connections,
        });
        if (
          Object.values(deployment.credentials).some((accounts) => Object.keys(accounts).length)
        ) {
          throw unavailable();
        }
      }
    },
  };
}
