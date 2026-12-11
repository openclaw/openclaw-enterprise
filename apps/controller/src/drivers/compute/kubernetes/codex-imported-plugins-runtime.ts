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
  // Without an Authorization header, Codex looks up MCP OAuth tokens by server name
  // and URL. Force an empty file store so public connections cannot reuse a previous
  // MCP login. The separate model login in auth.json is unaffected.
  const credentials = safeRuntimePath(home, ".credentials.json");
  codexImportCheck(!require("node:fs").lstatSync(credentials, { throwIfNoEntry: false }));
  return ["-c", 'mcp_oauth_credentials_store="file"'];
}

function stageImportedCodexPlugins(manifest, root, env) {
  // Compute generated the marketplace. Verify the delivery before unpacking it.
  const encoded = manifest.nativePluginArchive ?? Array.from({ length: manifest.nativePluginChunks },
    (_, i) => pluginReadFileSync("/var/run/oce-codex-plugins/chunk-" + i, "utf8")).join("");
  const digest = require("node:crypto").createHash("sha256").update(encoded).digest("hex");
  codexImportCheck(digest === manifest.nativePluginArchiveSha256);
  const raw = require("node:zlib").gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: 16 * 1024 * 1024 });
  const files = JSON.parse(raw.toString("utf8"));
  const selected = new Map();
  for (const { name, servers } of manifest.nativePlugins) {
    const mcp = servers.length ? JSON.parse(files["plugins/" + name + "/.mcp.json"]).mcpServers : {};
    const expected = servers.map((server) => {
      // A missing managed placeholder must never fall back to public access.
      const variable = server.credentialEnvironment;
      if (variable) codexImportCheck(isManagedPluginPlaceholder(variable, env[variable], { requireAlias: false }));
      return { ...server, origin: new URL(mcp[server.name].url).origin };
    });
    selected.set(name, { name, id: name + "@oce-imports", skills: [], servers: expected });
  }
  for (const [path, contents] of Object.entries(files)) {
    const target = safeRuntimePath(root, path);
    pluginMkdirSync(pluginDirname(target), { recursive: true, mode: 0o700 });
    pluginWriteFileSync(target, contents, { flag: "wx", mode: 0o400 });
    const skill = /^plugins\/([^/]+)\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (skill) selected.get(skill[1]).skills.push(skill[1] + ":" + skill[2]);
  }
  return { marketplacePath: safeRuntimePath(root, ".agents/plugins/marketplace.json"), selected: [...selected.values()] };
}

async function checkImportedCodexPolicy(request, selected, cwd) {
  // Check workspace overrides before installation can trigger MCP OAuth discovery.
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
      for (const { name } of selected) {
        await request("plugin/install", { marketplacePath, pluginName: name });
      }
      // For local sources plugin/read describes the marketplace. Verify what Codex loaded.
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
