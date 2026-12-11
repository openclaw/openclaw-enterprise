import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/client";
import {
  ANY_EXECUTABLE,
  STANDARD_HTTP_METHODS,
  requestCovered,
  type DeploymentCredentialBinding,
  type DeploymentRequestMatch,
  isAllowedDirectCredentialEnvironment,
  validRequestPath,
  type PluginDeploymentNetworkRequirement,
  isAllowedSecretBindingDestination,
  pathCovered,
  isManagedPluginId,
  publishedPluginId,
  type ReleaseSkill,
  type ImportedMcpServer,
  type PluginRelease,
  type PluginReleaseMap,
  type PluginRevisionState,
  type PluginDesiredSelection,
  type PluginToolPolicy,
  type ConnectionEndpoint,
  type ConnectionTemplateVersion,
  type StoredCredentialSource as CredentialSource,
  type PluginDesiredState,
  type PluginDriver,
} from "@openclaw-enterprise/contracts";
import {
  ConfigurationHarnessError,
  matchesPluginTemplate,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import { exactDnsName } from "../credential-source-endpoint.ts";
import { googleWorkspaceCredentialPolicy } from "./google-workspace/credential-policy.ts";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";

const credentialSlot = Type.Object(
  {
    label: Type.String({ minLength: 1 }),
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

function singleSlot<T extends TSchema>(slot: T) {
  return Type.Record(Type.String({ pattern: "^[a-z][a-z0-9-]*$" }), slot, {
    minProperties: 1,
    maxProperties: 1,
    additionalProperties: false,
  });
}

// A bundled package derives all runtime metadata from its reviewed image manifest.
function readImageManifest(packageName: string) {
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
    version: pkg.version,
    packageName,
    directory,
    release,
    runtimeName,
    policyScope,
    placement: { harnessId: placement.harnessId, mode: placement.mode, computeImplementations },
    digest: createHash("sha256").update(bytes).digest("hex"),
    name: extension.displayName,
    description: pkg.description,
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
function loadManagedSkill(install: ReturnType<typeof readImageManifest>) {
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
  if (!Check(singleSlot(credentialSlot), credentials)) {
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

function loadManagedMcpInstall(install: ReturnType<typeof readImageManifest>) {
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
    delivery: "image-manifest",
    manifestSha256,
    publicAccess: false,
    url: url.href,
    endpoint: { host: url.hostname, port: Number(url.port || 443), path: url.pathname },
    credentialEnvironment: slot.delivery.env,
    credentialLabel: slot.label,
    binaryPath: "/usr/local/bin/node",
    mcpVersions: Object.freeze(versions),
  } as const;
}

export type ManagedMcpInstall = ReturnType<typeof mcpInstall>;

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
function verifyImageComponents(install: ReturnType<typeof readImageManifest>) {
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

export const bundledReleases = Object.freeze(
  marketplace.plugins.map(({ name, source }) => {
    if (source !== "./" + name) {
      throw new Error(`Invalid source for bundled package: ${name}.`);
    }
    const image = verifyImageComponents(readImageManifest(name));
    return {
      ...image,
      // Image skills don't contribute to the per-turn upload limit.
      skills: "skill" in image ? [{ name: image.skill, bytes: 0 }] : [],
      mcpServers: "server" in image ? [{ name: image.slotId, url: image.url }] : [],
    } satisfies PluginRelease & typeof image;
  }),
);
export const bundledById = new Map(bundledReleases.map((release) => [release.id, release]));
export const managedMcpInstalls = bundledReleases.filter((install) => "server" in install);

type PluginConsumer = Extract<DeploymentCredentialBinding["consumer"], { kind: "plugin" }>;

/** A saved request can narrow the reviewed route, but cannot change its consumer. */
export function managedPluginRequestAllowed(
  consumer: PluginConsumer,
  environment: string,
  request: DeploymentRequestMatch,
): boolean {
  const install = bundledById.get(consumer.pluginId);
  if (isManagedPluginId(consumer.pluginId) && (!install || "server" in install)) {
    return consumer.connection === "default" && request.requestPolicy?.type === "mcp";
  }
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

/** The release supplies only the endpoint. OCE owns the alias and placeholder. */
export function managedMcpSettings(id: string, server: ImportedMcpServer) {
  const image = bundledById.get(id);
  if (image && "server" in image) {
    return image;
  }
  const url = URL.parse(server.url);
  if (
    !isManagedPluginId(id) ||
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
    .update(id + ":" + server.name + ":" + url.href)
    .digest("hex")
    .slice(0, 24);
  const alias = /^[a-zA-Z](?:[a-zA-Z0-9_-]{0,21}[a-zA-Z0-9])?$/.test(server.name)
    ? server.name
    : "import_" + suffix.slice(0, 16);
  const environment = "PLUGIN_MCP_" + suffix.toUpperCase() + "_TOKEN";
  const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
  return {
    id,
    runtimeName: "import-" + suffix,
    server: alias,
    slotId: server.name,
    delivery: "inline",
    publicAccess: server.bearerEnv === undefined,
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
    name: server.name,
    binaryPath: "/usr/local/bin/node",
    mcpVersions: versions,
    policyScope: "tool_human_approval",
  } as const;
}

export function mcpInstall(release: PluginRelease, server: ImportedMcpServer) {
  const settings = managedMcpSettings(release.id, server);
  return settings.delivery === "inline" ? { ...settings, digest: release.digest } : settings;
}

export function managedRelease(id: string, published?: PluginRelease): PluginRelease | undefined {
  if (!published) {
    return bundledById.get(id);
  }
  return published.id === id && publishedPluginId(published) === id ? published : undefined;
}

export function credentialConsumers(releases: readonly PluginRelease[]) {
  return [
    ...bundledReleases,
    ...releases.flatMap((release) =>
      release.mcpServers.map((server) => mcpInstall(release, server)),
    ),
  ];
}

const serverTools = Type.Optional(
  Type.Record(
    Type.String(),
    Type.Object(
      {
        approval: Type.Union([Type.Literal("none"), Type.Literal("all_actions")]),
      },
      { additionalProperties: false },
    ),
  ),
);

const access = { toolNames: Type.Array(Type.String()), tools: serverTools };
const mcpBindings = Type.Record(
  Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$" }),
  Type.Union([
    Type.Object(
      { sourceId: Type.String({ pattern: "^cs_" }), ...access },
      { additionalProperties: false },
    ),
    Type.Object({ public: Type.Literal(true), ...access }, { additionalProperties: false }),
  ]),
  { additionalProperties: false },
);

const bindingPolicy = Type.Object(
  {
    releaseSha256: Type.String(),
    credentials: Type.Optional(singleSlot(Type.String({ pattern: "^cs_" }))),
    servers: Type.Optional(mcpBindings),
  },
  { additionalProperties: false, minProperties: 2 },
);

// Source authorization reads these references before OCC loads a release.
function componentBindings({
  enabled,
  driverPolicy,
}: PluginDesiredSelection): Partial<Static<typeof bindingPolicy>> {
  if (!driverPolicy) {
    return {};
  }
  if (!enabled || !Check(bindingPolicy, driverPolicy)) {
    throw new ConfigurationHarnessError(
      "Enable the plugin and select a valid account or MCP server and its tools.",
    );
  }
  return driverPolicy;
}

// Keep idle accounts on the draft for discovery. Only enabled tools need a live server.
export function revisionSelections(selections: PluginDesiredState): PluginDesiredState {
  const active = { ...selections };
  for (const [id, selection] of Object.entries(selections)) {
    if (!isManagedPluginId(id) || !selection.driverPolicy?.servers) {
      continue;
    }
    const { credentials, servers } = componentBindings(selection);
    const connected = Object.entries(servers ?? {}).filter(([, server]) => server.toolNames.length);
    active[id] =
      connected.length || credentials
        ? {
            ...selection,
            driverPolicy: { ...selection.driverPolicy, servers: Object.fromEntries(connected) },
          }
        : { enabled: selection.enabled };
  }
  return active;
}

export function selectedBindings({ selection }: { selection: PluginDesiredSelection }) {
  // Compute also checks selections owned by other Plugin Drivers.
  const policy = selection.driverPolicy;
  if (policy?.credentials === undefined && policy?.servers === undefined) {
    return {};
  }
  const { credentials, servers } = componentBindings(selection);
  const bindings: Record<string, { default: string }> = {};
  for (const [slot, sourceId] of Object.entries(credentials ?? {})) {
    bindings[slot] = { default: sourceId };
  }
  for (const [slot, binding] of Object.entries(servers ?? {})) {
    if ("sourceId" in binding) {
      bindings[slot] = { default: binding.sourceId };
    }
  }
  return bindings;
}

export function planPlugin(release: PluginRelease, selection: PluginDesiredSelection) {
  if (
    typeof selection.enabled !== "boolean" ||
    Object.keys(selection).some((key) => key !== "enabled" && key !== "driverPolicy")
  ) {
    throw new ConfigurationHarnessError(
      `The ${release.name} package supports enablement and component bindings.`,
    );
  }
  if (selection.driverPolicy && selection.driverPolicy.releaseSha256 !== release.digest) {
    throw new ConfigurationHarnessError(
      `The ${release.name} release has changed. Select the account again for the current release.`,
    );
  }
  const { credentials, servers: slots = {} } = componentBindings(selection);
  const image = bundledById.get(release.id);
  const skillAccounts = Object.entries(credentials ?? {}).map(([slot, sourceId]) => {
    if (!image || !("skill" in image) || !Object.hasOwn(image.credentials, slot)) {
      throw new ConfigurationHarnessError(
        "Select an Agent credential source for a declared plugin slot.",
      );
    }
    return { install: image, slot, sourceId };
  });
  for (const name of Object.keys(slots)) {
    if (!release.mcpServers.some((server) => server.name === name)) {
      throw new ConfigurationHarnessError("The selected server is absent from the release.");
    }
  }
  // Follow manifest order even when the Agent connected its servers in a different order.
  const servers: ManagedMcpBinding[] = release.mcpServers.flatMap((server) => {
    const slot = server.name;
    const binding = slots[slot];
    if (!binding) {
      return [];
    }
    const install = mcpInstall(release, server);
    const sourceId = "sourceId" in binding ? binding.sourceId : undefined;
    if (!sourceId && !install.publicAccess) {
      throw new ConfigurationHarnessError(
        "An MCP server that declares a bearer credential requires a Source.",
      );
    }
    const tools = mcpToolSelection(install, binding.toolNames, binding.tools);
    // An empty public draft has no reason to open a network route.
    return !sourceId && !tools.toolNames.length ? [] : [{ install, slot, sourceId, ...tools }];
  });
  return { image, skillAccounts, servers };
}

export function planPluginDeployment(
  selections: PluginDesiredState = {},
  releases: PluginReleaseMap = {},
  phase?: "draft" | "deployment",
) {
  const skills = new Map<string, ReleaseSkill>();
  const skillAccounts = [];
  const servers = [];
  const images = [];
  const plugins = [];
  const disconnected = new Set<string>();
  for (const [id, selection] of Object.entries(selections)) {
    const release = managedRelease(id, releases[id]);
    if (!release) {
      // Disabled imports have no material in an immutable revision.
      if (
        isManagedPluginId(id) &&
        (selection.enabled || selection.driverPolicy || selection.tools)
      ) {
        throw new ConfigurationHarnessError(
          "The selected imported plugin must match its published release digest.",
        );
      }
      continue;
    }
    const resolved = planPlugin(release, selection);
    if (resolved.image) {
      images.push({
        install: resolved.image,
        enabled: selection.enabled,
        binding: resolved.servers[0],
      });
    }
    if (!selection.enabled) {
      continue;
    }
    if (
      phase === "deployment" &&
      !release.skills.length &&
      release.mcpServers.length &&
      !resolved.servers.some(({ toolNames }) => toolNames.length)
    ) {
      throw new ResourceStateConflictError(
        `Select at least one tool for ${release.name} or disable the plugin before deploying.`,
      );
    }
    for (const skill of release.skills) {
      if (skills.has(skill.name)) {
        throw new ConfigurationHarnessError(
          `Two enabled plugins provide the skill "${skill.name}". Select one of them.`,
        );
      }
      skills.set(skill.name, skill);
    }
    plugins.push({ id, digest: release.digest, servers: resolved.servers });
    skillAccounts.push(...resolved.skillAccounts);
    servers.push(...resolved.servers);
    if (resolved.image && "server" in resolved.image && !resolved.servers.length) {
      disconnected.add(resolved.image.server);
    }
  }
  checkMcpConflicts(servers, disconnected);
  plugins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { skills: [...skills.values()], skillAccounts, servers, images, plugins };
}

export function supportsCodexPlugin(plugin: string | PluginRelease): boolean {
  const id = typeof plugin === "string" ? plugin : plugin.id;
  const image = bundledById.get(id);
  // Bundled skill packages require a CLI or a direct HTTP credential binding.
  if (!isManagedPluginId(id) || (image && "skill" in image)) {
    return false;
  }
  // Placement can route by ID before OCC loads the authorized release.
  return (
    typeof plugin === "string" ||
    (plugin.skills.length
      ? plugin.skills.every((skill) => skill.textOnly !== false)
      : plugin.mcpServers.length > 0)
  );
}

export function planCodexPluginDeployment(
  selections: PluginDesiredState = {},
  releases: PluginReleaseMap = {},
  phase?: "draft" | "deployment",
) {
  for (const id of Object.keys(selections)) {
    if (!supportsCodexPlugin(releases[id] ?? id)) {
      throw new ConfigurationHarnessError(
        `The local Codex catalog does not include ${id}. Select a release with remote MCP servers or text-only skills.`,
      );
    }
  }
  const plan = planPluginDeployment(selections, releases, phase);
  if (plan.servers.some((binding) => binding.hasOverrides)) {
    throw new ConfigurationHarnessError(
      "Select skills and remote MCP servers without per-tool approval overrides.",
    );
  }
  return plan;
}

export function deploymentForRevision(state?: PluginRevisionState) {
  return planPluginDeployment(state?.plugins, state?.importedReleases, "deployment");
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
  new Set(bundledReleases.map(({ runtimeName }) => runtimeName)).size !== bundledReleases.length ||
  new Set(managedMcpInstalls.map(({ endpoint }) => `${endpoint.host}:${endpoint.port}`)).size !==
    managedMcpInstalls.length
) {
  throw new Error(
    "Bundled plugins must have distinct runtime names and managed MCP hosts and ports.",
  );
}

function mcpToolSelection(
  install: ManagedMcpInstall,
  selected: readonly string[],
  tools?: Readonly<Record<string, PluginToolPolicy>>,
) {
  // Literal names keep the OpenClaw alias stable and the OpenShell glob exact.
  if (
    !selected.every((name) => managedMcpToolNameFits(install, name)) ||
    new Set(selected.map((name) => name.toLowerCase())).size !== selected.length
  ) {
    throw new ConfigurationHarnessError(
      `Select distinct literal ${install.name} tool names whose OpenClaw aliases fit within 64 characters.`,
    );
  }
  const approvalToolNames: string[] = [];
  for (const [name, tool] of Object.entries(tools ?? {})) {
    if (!selected.includes(name)) {
      throw new ConfigurationHarnessError(
        `Select an enabled ${install.name} tool and choose no approval or human approval for each override.`,
      );
    }
    if (tool.approval === "all_actions") {
      approvalToolNames.push(name);
    }
  }
  return {
    toolNames: selected,
    approvalToolNames,
    hasOverrides: Object.keys(tools ?? {}).length > 0,
  };
}

export interface ManagedMcpBinding {
  readonly install: ManagedMcpInstall;
  readonly slot: string;
  readonly sourceId: string | undefined;
  readonly toolNames: readonly string[];
  readonly approvalToolNames: readonly string[];
  readonly hasOverrides: boolean;
}

function checkMcpConflicts(bindings: readonly ManagedMcpBinding[], servers: Set<string>) {
  const tools = new Set<string>();
  const endpoints = new Map<string, boolean>();
  for (const binding of bindings) {
    const { install, toolNames } = binding;
    if (servers.has(install.server)) {
      throw new ConfigurationHarnessError(
        `Two enabled MCP packages use the same worker server name: ${install.server}.`,
      );
    }
    servers.add(install.server);
    for (const name of toolNames) {
      const alias = `oce_mcp_${install.server}_${name}`.toLowerCase();
      if (tools.has(alias)) {
        throw new ConfigurationHarnessError(
          `Two selected MCP tools use the same Gateway name: ${alias}. Deselect one of them.`,
        );
      }
      tools.add(alias);
    }
    // The proxy has one credential authority per host/port. Public-only routes can share it.
    const endpoint = install.endpoint.host + ":" + install.endpoint.port;
    const authenticated = binding.sourceId !== undefined;
    if (endpoints.has(endpoint) && (endpoints.get(endpoint) || authenticated)) {
      throw new ConfigurationHarnessError(
        "More than one selected MCP server uses the same credentialed host and port.",
      );
    }
    endpoints.set(endpoint, authenticated);
  }
}

// Use the same resource boundary as OAuth discovery. A parent resource can protect
// several paths, but each slot still requires its exact approved server URL.
function mcpResourceMatches(serverUrl: string, resource: string): boolean {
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
  if (template.mode !== "mcp_discovery" || source.consent.kind !== "connection_template") {
    return false;
  }
  const { requestedScopes, grantedScopes } = source.consent;
  const mcp = template.mcpServers
    ? template.mcpServers.find(
        (server) =>
          server.serverUrl === install.url &&
          server.scopes.some(
            (scope) => requestedScopes.includes(scope) && grantedScopes.includes(scope),
          ),
      )
    : template.mcp;
  const slot = install.credentials[install.slotId]!;
  return (
    source.consent.revocationRequestedBy === undefined &&
    source.consent.revokedAt === undefined &&
    mcp?.serverUrl === install.url &&
    ("issuer" in slot
      ? template.issuer === slot.issuer && mcp.resource === slot.mcp.resource
      : mcpResourceMatches(install.url, mcp.resource)) &&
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
  const requests = manualSlotRequests(install, requirement);
  return !!requests && matchesPluginTemplate(requests, template);
}

function manualSlotRequests(install: ManagedSkillInstall, slotId: string) {
  return Object.hasOwn(install.credentials, slotId)
    ? install.networks.credential.map(({ match }) => match)
    : undefined;
}

function slotRecipient(install: ManagedSkillInstall | ManagedMcpInstall, id: string) {
  if (!("server" in install)) {
    return { recipient: { mode: "manual" as const } };
  }
  const slot = install.credentials[id]!;
  if ("issuer" in slot) {
    return {
      issuers: [slot.issuer],
      recipient: {
        mode: "mcp_discovery" as const,
        serverUrl: install.url,
        resource: slot.mcp.resource,
      },
    };
  }
  return { serverUrl: install.url, ...(install.publicAccess && { publicAccess: true as const }) };
}

export function managedPluginCredentials(): NonNullable<PluginDriver["credentials"]> {
  return {
    credentialRequests(pluginId, slotId) {
      const install = bundledById.get(pluginId);
      return install && "skill" in install ? manualSlotRequests(install, slotId) : undefined;
    },
    selectedBindings,
    mcpToolDiscovery(
      pluginId: string,
      slotId: string,
      source: CredentialSource | null,
      template,
      release,
    ) {
      const pkg = managedRelease(pluginId, release);
      const server = pkg?.mcpServers.find(({ name }) => name === slotId);
      if (!pkg || !server) {
        return undefined;
      }
      const install = mcpInstall(pkg, server);
      const allowed =
        source === null
          ? install.publicAccess && template === undefined
          : managedMcpSlotAcceptsSource(install, source, template);
      return allowed ? { endpoint: install.url } : undefined;
    },
    choices(sources: readonly CredentialSource[], templates, releases = []) {
      return credentialConsumers(releases).flatMap((install) =>
        Object.entries(install.credentials).map(([id, slot]) => ({
          pluginId: install.id,
          releaseSha256: install.digest,
          id,
          label: slot.label,
          ...("server" in install && { toolDiscovery: true as const }),
          ...slotRecipient(install, id),
          sources: sources
            .filter((source) =>
              acceptsManagedSource(install, id, source, templates?.get(source.id)),
            )
            .map(({ id, name }) => ({ id, name })),
        })),
      );
    },
    async validate(selections, sources, modelSourceId, templates, releases = {}, savedSlot) {
      const sourcesById = new Map(sources.map((source) => [source.id, source]));
      const { skillAccounts, servers } = planPluginDeployment(selections, releases);
      for (const { install, sourceId, slot } of [...skillAccounts, ...servers]) {
        if (!sourceId) {
          continue;
        }
        // Saved discovery checks the requested server even if a sibling lost access.
        if (savedSlot !== undefined && "server" in install && install.slotId !== savedSlot) {
          continue;
        }
        const source = sourcesById.get(sourceId);
        if (
          !source ||
          source.id === modelSourceId ||
          !acceptsManagedSource(install, slot, source, templates?.get(source.id))
        ) {
          throw new ConfigurationHarnessError(
            `Select a ready ${install.name} account that matches the reviewed credential slot.`,
          );
        }
      }
    },
  };
}
