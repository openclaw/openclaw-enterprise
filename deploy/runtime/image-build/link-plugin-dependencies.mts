import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

// Bundled chunks directly under dist resolve from the package root. Keep core's
// versions and expose missing plugin dependencies using links that survive COPY.
const plugins = process.env.OPENCLAW_PLUGINS?.split(/[\s,]+/u).filter(Boolean) ?? [];
if (plugins.length === 0) {
  throw new Error("Plugin dependency linking requires OPENCLAW_PLUGINS");
}
// Match the ID grammar in upstream's docker-plugin-selection.mjs before linking any plugin.
if (plugins.some((plugin) => !/^[a-z0-9][a-z0-9-]*$/u.test(plugin))) {
  throw new Error("Invalid OPENCLAW_PLUGINS plugin ID");
}
for (const plugin of plugins) {
  const root = resolve("dist/extensions", plugin);
  const manifest: { dependencies?: Record<string, unknown> } = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const destination = resolve("node_modules", name);
    if (existsSync(destination)) {
      continue;
    }
    const source = realpathSync(resolve(root, "node_modules", name));
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(relative(dirname(destination), source), destination);
  }
}
