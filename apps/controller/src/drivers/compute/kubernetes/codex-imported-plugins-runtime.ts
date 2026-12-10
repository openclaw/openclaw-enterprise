// The native launcher reads exactly one source for its verified local marketplace.
export type NativePluginInput = { readonly nativePluginArchiveSha256: string } & (
  | { readonly nativePluginChunks: number; readonly nativePluginArchive?: never }
  | { readonly nativePluginArchive: string; readonly nativePluginChunks?: never }
);

// Only the local-marketplace Codex launch includes this program. The trusted
// controller supplies both the pinned archive digest and the native allowlist.
export const CODEX_IMPORTED_PLUGINS_RUNTIME = String.raw`
function codexImportCheck(ok) {
  if (!ok) throw new Error("The local Codex plugin does not match the admitted release or policy.");
}

function importedCodexAuthArguments(manifest, home) {
  if (!manifest.nativePlugins.some(({ servers }) =>
    servers.some(({ credentialEnvironment }) => credentialEnvironment === undefined))) return [];
  // Codex normally looks in the OS keyring, then CODEX_HOME/.credentials.json.
  // A public server must never inherit an earlier MCP login from either store.
  const credentials = safeRuntimePath(home, ".credentials.json");
  codexImportCheck(!require("node:fs").lstatSync(credentials, { throwIfNoEntry: false }));
  return ["-c", 'mcp_oauth_credentials_store="file"'];
}

function importedCodexFiles(manifest) {
  const count = manifest.nativePluginChunks;
  let encoded = manifest.nativePluginArchive;
  if (count !== undefined) {
    codexImportCheck(encoded === undefined && Number.isInteger(count) && count >= 1 && count <= 32);
    encoded = "";
    for (let i = 0; i < count; i++) {
      const chunk = pluginReadFileSync("/var/run/oce-codex-plugins/chunk-" + i, "utf8");
      codexImportCheck(chunk.length > 0 && chunk.length <= 768 * 1024);
      encoded += chunk;
    }
  }
  codexImportCheck(typeof encoded === "string" && encoded.length <= 24 * 1024 * 1024 &&
    require("node:crypto").createHash("sha256").update(encoded).digest("hex") === manifest.nativePluginArchiveSha256);
  const raw = require("node:zlib").gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: 16 * 1024 * 1024 });
  const files = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  codexImportCheck(isPlainObject(files));
  return files;
}

function stageImportedCodexPlugins(manifest, root, env) {
  const plugins = manifest.nativePlugins;
  codexImportCheck(Array.isArray(plugins) && plugins.length > 0 && Object.keys(manifest.selections).length === 0);
  const files = importedCodexFiles(manifest);
  const indexPath = ".agents/plugins/marketplace.json";
  const index = JSON.parse(files[indexPath]);
  codexImportCheck(index.name === "oce-imports" && Array.isArray(index.plugins) && index.plugins.length === plugins.length);
  const selected = new Map();
  const servers = new Set();
  for (const { name, digest, version, servers: admitted } of plugins) {
    codexImportCheck(/^[a-f0-9]{64}$/.test(digest) && name === "oce-" + digest.slice(0, 24) &&
      !selected.has(name) && Array.isArray(admitted));
    const base = "plugins/" + name + "/";
    const entry = index.plugins.find((item) => item.name === name);
    codexImportCheck(entry?.source?.source === "local" && entry.source.path === "./plugins/" + name &&
      entry.policy?.authentication === "ON_USE");
    const descriptor = JSON.parse(files[base + ".codex-plugin/plugin.json"]);
    codexImportCheck(descriptor.name === name && descriptor.version === version && typeof version === "string");
    const mcp = files[base + ".mcp.json"];
    const definitions = mcp === undefined ? {} : JSON.parse(mcp).mcpServers;
    codexImportCheck(isPlainObject(definitions) && Object.keys(definitions).length === admitted.length);
    for (const server of admitted) {
      const definition = definitions[server.name];
      const variable = server.credentialEnvironment;
      // A missing managed placeholder must never fall back to public access.
      // Public entries allow only the URL and tools, with no header overrides.
      codexImportCheck(!servers.has(server.name) && server.tools.length > 0 &&
        typeof definition?.url === "string" &&
        (variable === undefined || isManagedPluginPlaceholder(variable, env[variable], "mcp")) &&
        pluginDeepEqual(definition, {
          url: definition.url, enabled_tools: server.tools,
          ...(variable === undefined ? {} : { bearer_token_env_var: variable }),
        }));
      servers.add(server.name);
    }
    selected.set(name, { name, version, id: name + "@oce-imports", skills: [],
      servers: admitted.map((server) => ({ ...server, origin: new URL(definitions[server.name].url).origin })) });
  }
  for (const [path, contents] of Object.entries(files)) {
    const parts = path.split("/");
    const plugin = selected.get(parts[1]);
    codexImportCheck(typeof contents === "string" && !path.includes("\\") &&
      parts.every((part) => part && part !== "." && part !== "..") &&
      (path === indexPath || (parts[0] === "plugins" && plugin && (
        (parts[2] === "skills" && parts.length >= 5) ||
        (parts[2] === ".mcp.json" && parts.length === 3) ||
        (parts[2] === ".codex-plugin" && parts[3] === "plugin.json" && parts.length === 4)))));
    if (parts[2] === "skills" && parts.length === 5 && parts[4] === "SKILL.md") {
      plugin.skills.push(plugin.name + ":" + parts[3]);
    }
    const target = safeRuntimePath(root, path);
    pluginMkdirSync(pluginDirname(target), { recursive: true, mode: 0o700 });
    pluginWriteFileSync(target, contents, { flag: "wx", mode: 0o400 });
  }
  return { marketplacePath: safeRuntimePath(root, indexPath), selected: [...selected.values()] };
}

async function checkImportedCodexPolicy(request, selected, cwd) {
  // Include trusted workspace layers. A different source or a wider tool grant
  // must fail before a serving app-server or a native MCP connection is started.
  const { config } = await request("config/read", { cwd });
  codexImportCheck(config?.features?.plugins === true && config.features.apps === false &&
    config.features.remote_plugin === false && config.plugins?._default?.enabled === false &&
    Object.keys(config.mcp_servers ?? {}).length === 0);
  for (const [id, policy] of Object.entries(config.plugins)) {
    codexImportCheck(policy.enabled === false || selected.some((plugin) => plugin.id === id));
  }
  for (const { id, servers } of selected) {
    const policy = config.plugins[id];
    codexImportCheck(policy?.enabled === true && Object.keys(policy.mcp_servers ?? {}).length === servers.length);
    for (const { name, tools } of servers) {
      const rule = policy.mcp_servers[name];
      codexImportCheck(rule?.enabled !== false && pluginDeepEqual(rule?.enabled_tools, tools) &&
        Object.keys(rule).every((key) => key === "enabled" || key === "enabled_tools"));
    }
  }
}

async function prepareImportedCodexPlugins(manifest, command, args, options) {
  const root = pluginMkdtempSync(pluginResolve(pluginTmpdir(), "oce-codex-plugins-"));
  try {
    const { selected, marketplacePath } = stageImportedCodexPlugins(manifest, root, options.env);
    await withCodexPluginStdio(command, args, options, async (request) => {
      await checkImportedCodexPolicy(request, selected, options.cwd);
      for (const plugin of selected) {
        const params = { marketplacePath, pluginName: plugin.name };
        const result = await request("plugin/install", params);
        codexImportCheck(result?.authPolicy === "ON_USE" && result.appsNeedingAuth?.length === 0);
        const { plugin: detail } = await request("plugin/read", params);
        const summary = detail?.summary;
        codexImportCheck(summary?.id === plugin.id && summary.localVersion === plugin.version &&
          summary.installed === true && summary.enabled === true && summary.authPolicy === "ON_USE" &&
          summary.source?.type === "local" && summary.source.path === pluginResolve(root, "plugins", plugin.name) &&
          pluginDeepEqual(detail.mcpServers.slice().sort(), plugin.servers.map(({ name }) => name).sort()));
      }
      await checkImportedCodexPolicy(request, selected, options.cwd);
      const { data } = await request("skills/list", { cwds: [options.cwd], forceReload: true });
      const skills = data.find((row) => row.cwd === options.cwd)?.skills;
      codexImportCheck(Array.isArray(skills));
      for (const plugin of selected) {
        const active = skills.filter((skill) => skill.enabled && skill.pluginId === plugin.id);
        codexImportCheck(pluginDeepEqual(active.map(({ name }) => name).sort(), plugin.skills.sort()));
      }
      const expected = selected.flatMap(({ id, servers }) => servers.map((server) => ({ id, ...server })));
      const statuses = await readCodexToolStatuses(request);
      codexImportCheck(statuses.length === expected.length);
      for (const { id, name, tools, origin, credentialEnvironment } of expected) {
        const status = statuses.find((item) => item.pluginId === id && item.name === name);
        // OAuth discovery can report notLoggedIn even when the anonymous tool list succeeds.
        const authMatches = credentialEnvironment === undefined
          ? status?.authStatus === "unsupported" || status?.authStatus === "notLoggedIn"
          : status?.authStatus === "bearerToken";
        codexImportCheck(status?.httpOrigin === origin && authMatches &&
          status.toolsError == null && pluginDeepEqual(Object.keys(status.tools).sort(), [...tools].sort()));
      }
    });
  } finally {
    // Codex installs a private copy under CODEX_HOME. No source is needed at serving time.
    pluginRmSync(root, { recursive: true, force: true });
  }
}
`;
