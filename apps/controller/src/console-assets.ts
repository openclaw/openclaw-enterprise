import { globSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";

import {
  modelProviderBrowserModules,
  SandboxNetworkGrantsSchema,
} from "@openclaw-enterprise/contracts";

import type { SetupLink } from "./console/connection-template-examples.mjs";
import { templateDraftProblem, type TemplateDraft } from "./console/connection-template-draft.mts";
import { renderConsoleThemeShell, type ConsoleTheme } from "./console-theme.ts";

export interface ConsoleAsset {
  readonly body: Buffer;
  readonly contentType: string;
  readonly statusCode: 200 | 404;
  /** Set when `body` is compressed for the request's Accept-Encoding. */
  readonly contentEncoding?: "br" | "gzip";
  /** Static script and style assets vary by Accept-Encoding; the HTML shell never does. */
  readonly variesByEncoding?: true;
}

interface EncodedAsset {
  readonly identity: Buffer;
  readonly br: Buffer;
  readonly gzip: Buffer;
}

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
// Compressed once per asset content: the files are static per build.
const encodedAssets = new Map<string, Promise<EncodedAsset>>();
const encodedThemes = new WeakMap<ConsoleTheme, Map<string, Promise<EncodedAsset>>>();

const CONSOLE_ROOT = new URL("./console/", import.meta.url);
const CONSOLE_SHELL = new URL("index.html", CONSOLE_ROOT);
const CONSOLE_ASSETS = new Map([
  ...Object.entries({
    "image/png": [
      "oce-mascot.png",
      "oce-mascot-inverse.png",
      "favicon-16.png",
      "favicon-32.png",
      "apple-touch-icon.png",
    ],
    "image/vnd.microsoft.icon": ["favicon.ico"],
    "text/javascript; charset=utf-8": [
      "startup-recovery.mts",
      "api-client.mts",
      "sign-in-presentation.mts",
      "configuration-fields.mts",
      "connection-templates.mts",
      "model-providers.mts",
      "model-provider-options.mts",
      "mcp-template-editor.mts",
      "connection-template-import.mts",
      "connection-template-draft.mts",
      "credential-clients.mts",
      "oauth-catalog.mts",
      "oauth-deletion.mts",
      "oauth-client-registration.mts",
      "github-app-access.mts",
      "driver-configurations.mts",
      "network-policy-ceiling.mts",
      "scim-settings.mts",
      "service-key-settings.mts",
      "view-lifetime.mts",
      "request-turns.mts",
      "navigation.mts",
      "shell.mts",
      "namespaces.mts",
      "namespace-deletion.mts",
      "resource-actions.mts",
      "credential-value.mts",
      "credential-sources.mts",
      "credential-consent.mts",
      "credential-source-metadata.mts",
      "credential-source-dialog.mts",
      "credential-source-picker.mts",
      "credential-source-actions.mts",
      "runtime-images.mts",
      "agents/list.mts",
      "agents/access-reasons.mts",
      "agents/collection.mts",
      "agents/lifecycle-confirmation.mts",
      "agents/logs.mts",
      "agents/audit.mts",
      "agents/audit-evidence.mts",
      "agents/audit-event.mts",
      "agents/sandbox-policy.mts",
      "agents/gateway-safety.mts",
      "agents/logs-view.mts",
      "agents/presets.mts",
      "agents/create.mts",
      "agents/named-provider-choices.mts",
      "agents/provisioning-job.mts",
      "agents/plugin-connection.mts",
      "agents/plugin-discovery.mts",
      "agents/channel-directory.mts",
      "agents/slack-directory-provider.mts",
      "agents/slack-approvers.mts",
      "agents/plugin-fields.mts",
      "plugin-directory.mts",
      "plugin-details.mts",
      "plugin-logo.mts",
      "skill-markdown.mts",
      "plugin-import.mts",
      "plugin-components.mts",
      "plugin-marketplace-picker.mts",
      "agents/plugins.mts",
      "agents/repositories.mts",
      "agents/repository-profiles.mts",
      "agents/starter-model.mts",
      "agents/workspace.mts",
      "agents/access.mts",
      "agents/configuration-settings.mts",
      "agents/detail.mts",
      "agents/automation-editor.mts",
      "agents/automations.mts",
      "agents/deployment-evidence.mts",
      "agents/deployment-diagnostics.mts",
      "agents/deployment-recovery.mts",
      "agents/deletion.mts",
      "agents/stop.mts",
      "agents/native-admin.mts",
      "agents/harness-auth.mts",
      "agents/device-login.mts",
      "agents/credential-access.mts",
      "agents/network-proxy.mts",
      "agents/configuration-credentials.mts",
      "agents/credentials.mts",
      "agents/direct-credential-sources.mts",
      "channels/slack.mts",
      "channels/teams.mts",
      "channels/shared-ui.mts",
      "channels.mts",
      "agents.mts",
      "carry.mts",
      "drafts.mts",
      "dom.mts",
      "console.mts",
    ],
    "font/woff2": ["fonts/instrument-sans-latin.woff2"],
    "text/css; charset=utf-8": ["console.css", "channels.css"],
  }).flatMap(([contentType, paths]) =>
    paths.map((path) => {
      // Browser imports use JavaScript extensions. Source paths never come from the request.
      const url = `/console/${path.replace(/\.mts$/, ".mjs")}`;
      return [url, { path: new URL(path, CONSOLE_ROOT), contentType }] as const;
    }),
  ),
  [
    "/console/marked.mjs",
    {
      path: pathToFileURL(createRequire(import.meta.url).resolve("marked")),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/workspace-defaults.mjs",
    {
      path: new URL("../../../packages/contracts/src/workspace-defaults.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/preset-variables.mjs",
    {
      path: new URL("../../../packages/contracts/src/preset-variables.mts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/secret-bindings.mjs",
    {
      path: new URL("../../../packages/contracts/src/secret-bindings.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/openclaw-host-env-policy.mjs",
    {
      path: new URL("../../../packages/contracts/src/openclaw-host-env-policy.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // The Console reads Slack tokens with OCC's environment reference grammar.
  [
    "/console/environment-references.mjs",
    {
      path: new URL("../../../packages/occ/src/environment-references.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // Preview the same inference request and template matching rules used at admission.
  [
    "/console/model-provider-contract.mjs",
    {
      path: modelProviderBrowserModules.modelProviders,
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/connection-template-contract.mjs",
    {
      path: modelProviderBrowserModules.connectionTemplates,
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/console/request-path.mjs",
    {
      path: modelProviderBrowserModules.requestPath,
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // Source eligibility and Compute admission use the same model endpoint normalization.
  [
    "/console/openai-endpoint-url.mjs",
    {
      path: new URL("./drivers/openai-endpoint-url.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // The Console shows the Gateway security values deployment admission fills from OCC's own table.
  [
    "/console/gateway-security-defaults.mjs",
    {
      path: new URL("../../../packages/occ/src/gateway-security-defaults.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // The Console holds a draft's Deploy with the refusal OCC's stored-row rules give first, in
  // deploy's order (finding 3093). It imports OCC's environment reference and retired setting
  // modules, which are served here too.
  [
    "/console/stored-configuration-rules.mjs",
    {
      path: new URL("../../../packages/occ/src/stored-configuration-rules.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // OCC's retired OpenClaw settings, which the stored-row rules above read.
  [
    "/console/retired-openclaw-settings.mjs",
    {
      path: new URL("../../../packages/occ/src/retired-openclaw-settings.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  // The Console offers each failed deployment's next step from OCC's own table.
  [
    "/console/deployment-failure-steps.mjs",
    {
      path: new URL("../../../packages/occ/src/deployment-failure-steps.ts", import.meta.url),
      contentType: "text/javascript; charset=utf-8",
    },
  ],
]);
const CONSOLE_SHELL_ROUTES = new Set([
  "/console",
  "/console/",
  "/console/login",
  "/console/agents",
  "/console/plugins",
  "/console/model-providers",
  "/console/backends",
  "/console/namespaces",
  "/console/credentials",
  "/console/credentials/connection-templates",
  "/console/credentials/credential-clients",
  "/console/settings",
]);

export const CONSOLE_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Package images are embedded as data URLs. Hosted catalogs can supply HTTPS images.
  "img-src 'self' https: data:",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
].join("; ");

const templateExamplesPath = "/console/connection-template-examples.mjs";

// Public build assets come only from the bundled marketplace, never from uploaded plugins.
function bundledExamples() {
  const root = new URL("../plugins/", import.meta.url);
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
  const { plugins } = read("marketplace.json") as { plugins: { name: string }[] };
  return plugins.flatMap(({ name }) => {
    const pkg = read(name + "/plugin.json");
    const pluginId = pkg.extensions["ai.openclaw.oce"].id + "@" + pkg.version;
    return globSync(name + "/ai.openclaw.oce/connection-templates/*.json", { cwd: root })
      .sort()
      .map((file) => {
        const draft: TemplateDraft = read(file);
        const problem = templateDraftProblem(draft);
        if (problem) {
          throw new Error(file + ": " + problem);
        }
        const links: SetupLink[] | undefined = pkg.extensions["ai.openclaw.oce"].setupLinks;
        if (!links) {
          return { pluginId, draft };
        }
        // Only the bundled package can supply setup links, never an imported template.
        const { mcpServers } = read(name + "/mcp.json") as {
          mcpServers: Record<string, { url: string }>;
        };
        const setupLinks = links.map((link) => {
          const url = new URL(link.url);
          if (url.protocol !== "https:" || url.username || url.password) {
            throw new Error(file + ": Provide an HTTPS setup link without credentials.");
          }
          const parameter = link.serverParameter;
          if (!parameter) {
            return link;
          }
          const valuesByServer = Object.fromEntries(
            Object.entries(mcpServers).map(([id, { url }]) => [url, parameter.valuesByServer[id]]),
          );
          if (
            draft.mode !== "oauth" ||
            !("mcpServers" in draft.oauthMetadata) ||
            draft.oauthMetadata.mcpServers.length !== Object.keys(mcpServers).length ||
            draft.oauthMetadata.mcpServers.some(
              ({ serverUrl }) => !valuesByServer[serverUrl]?.length,
            )
          ) {
            throw new Error(file + ": Provide setup link values for each MCP server.");
          }
          return { ...link, serverParameter: { ...parameter, valuesByServer } };
        });
        return { pluginId, draft, setupLinks };
      });
  });
}
const templateExamples = Buffer.from("export default " + JSON.stringify(bundledExamples()) + ";\n");

/** The public files Storybook gets from the same reader as the controller. */
export function consoleAssetPaths(): Iterable<string> {
  return [...CONSOLE_ASSETS.keys(), templateExamplesPath, "/console/network-policy-definition.mjs"];
}

const browserModules = new Map<string, { source: Buffer; javascript: Buffer }>();

// The Console URL of each source file it serves, so an OCC module's import of another can name it.
const consoleUrls = new Map([...CONSOLE_ASSETS].map(([url, { path }]) => [path.href, url]));

// Node 24 erases types without moving source lines. Reuse that result until the file changes;
// the Console TypeScript project checks types and rejects syntax that would require a transform.
// An OCC module imports a sibling by its `.ts` source name, which the browser cannot load, so the
// import is pointed at the Console URL that serves the same file, beside the importing module's.
// A module that imports a file the Console does not serve there is refused, so it fails in tests,
// not in a browser. `href` is the module's source file URL.
function browserJavaScript(pathname: string, source: Buffer, href: string): Buffer {
  const previous = browserModules.get(pathname);
  if (previous?.source.equals(source)) {
    return previous.javascript;
  }
  const directory = pathname.slice(0, pathname.lastIndexOf("/") + 1);
  const javascript = Buffer.from(
    stripTypeScriptTypes(source.toString("utf8")).replaceAll(
      /(?<=\bfrom ")\.\.?\/[^"]+\.ts(?=";)/g,
      (specifier) => {
        const name = specifier.slice(2);
        const url = name.includes("/")
          ? undefined
          : consoleUrls.get(`${href.slice(0, href.lastIndexOf("/") + 1)}${name}`);
        if (url === undefined || url.slice(0, url.lastIndexOf("/") + 1) !== directory) {
          throw new Error(`${pathname} imports ${specifier}, which the Console does not serve.`);
        }
        return `./${url.slice(directory.length)}`;
      },
    ),
  );
  browserModules.set(pathname, { source, javascript });
  return javascript;
}

/**
 * Reads a console asset. Pass the request's Accept-Encoding to receive a brotli or gzip body for
 * static scripts and styles. Only these build-time files are compressed: they carry no secret or
 * request data, so compression cannot leak one (BREACH). The HTML shell, which also answers the
 * sign-in route, stays identity.
 */
export async function readConsoleAsset(
  pathname: string,
  acceptEncoding?: string,
  theme?: ConsoleTheme,
): Promise<ConsoleAsset> {
  if (pathname.startsWith("/console/theme/")) {
    const asset = theme?.assets.get(pathname);
    if (theme === undefined || asset === undefined) {
      return {
        body: Buffer.from("Theme asset not found.\n"),
        contentType: "text/plain; charset=utf-8",
        statusCode: 404,
      };
    }
    if (!asset.contentType.startsWith("text/")) {
      return { ...asset, statusCode: 200 };
    }
    let cache = encodedThemes.get(theme);
    if (cache === undefined) {
      cache = new Map();
      encodedThemes.set(theme, cache);
    }
    return encodedAsset(pathname, asset.body, asset.contentType, acceptEncoding, cache);
  }
  if (pathname === "/console/network-policy-definition.mjs") {
    return encodedAsset(
      pathname,
      Buffer.from(`export default ${JSON.stringify(SandboxNetworkGrantsSchema)};\n`),
      "text/javascript; charset=utf-8",
      acceptEncoding,
    );
  }
  if (pathname === templateExamplesPath) {
    return encodedAsset(
      pathname,
      templateExamples,
      "text/javascript; charset=utf-8",
      acceptEncoding,
    );
  }
  if (pathname === "/console/default-codex-preset.mjs") {
    const preset = JSON.parse(
      await readFile(
        new URL("../../../deploy/presets/default-codex.json", import.meta.url),
        "utf8",
      ),
    );
    return encodedAsset(
      pathname,
      Buffer.from(`export default ${JSON.stringify(preset)};\n`),
      "text/javascript; charset=utf-8",
      acceptEncoding,
    );
  }
  const asset = CONSOLE_ASSETS.get(pathname);
  if (asset !== undefined) {
    const source = await readFile(asset.path);
    if (!asset.contentType.startsWith("text/")) {
      return { body: source, contentType: asset.contentType, statusCode: 200 };
    }
    const body = /\.m?ts$/.test(asset.path.pathname)
      ? browserJavaScript(pathname, source, asset.path.href)
      : source;
    return encodedAsset(pathname, body, asset.contentType, acceptEncoding);
  }
  const shell = await readFile(CONSOLE_SHELL);
  return {
    body:
      theme === undefined
        ? shell
        : Buffer.from(renderConsoleThemeShell(shell.toString("utf8"), theme)),
    contentType: "text/html; charset=utf-8",
    statusCode: isConsolePage(canonicalConsolePath(pathname)) ? 200 : 404,
  };
}

// A page path with trailing slashes names the same page, so it gets the same status; the
// console then shows the address without them (navigation.mts). `/console/` itself stays.
// Assets never match: an asset path with a slash is not an asset (finding 1906).
function canonicalConsolePath(pathname: string) {
  return pathname.startsWith("/console/")
    ? `/console/${pathname.slice("/console/".length).replace(/\/+$/, "")}`
    : pathname;
}

function isConsolePage(pathname: string) {
  return (
    CONSOLE_SHELL_ROUTES.has(pathname) || /^\/console\/agents\/(new|agt_[a-f0-9-]+)$/.test(pathname)
  );
}

async function encodedAsset(
  pathname: string,
  body: Buffer,
  contentType: string,
  acceptEncoding: string | undefined,
  cache = encodedAssets,
): Promise<ConsoleAsset> {
  const identity = { body, contentType, statusCode: 200, variesByEncoding: true } as const;
  const encoding = preferredEncoding(acceptEncoding);
  if (encoding === undefined) {
    return identity;
  }
  // Look the entry up without awaiting first, so concurrent first requests share one compression.
  const existing = cache.get(pathname);
  let encoded = existing === undefined ? undefined : await existing.catch(() => undefined);
  if (encoded === undefined || !encoded.identity.equals(body)) {
    const pending = Promise.all([
      brotliAsync(body, {
        params: {
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          // Quality 10 is within 3% of 11 at under half the one-time CPU.
          [zlib.BROTLI_PARAM_QUALITY]: 10,
          [zlib.BROTLI_PARAM_SIZE_HINT]: body.length,
        },
      }),
      gzipAsync(body, { level: zlib.Z_BEST_COMPRESSION }),
    ]).then(([br, gzipped]) => ({ identity: body, br, gzip: gzipped }));
    cache.set(pathname, pending);
    // Never cache a failure: the next request compresses again.
    pending.catch(() => {
      if (cache.get(pathname) === pending) {
        cache.delete(pathname);
      }
    });
    encoded = await pending;
  }
  const compressed = encoded[encoding];
  return compressed.length < body.length
    ? { ...identity, body: compressed, contentEncoding: encoding }
    : identity;
}

/** The accepted coding with the highest q-value; brotli wins a tie. Unlisted codings fall to `*`. */
function preferredEncoding(acceptEncoding: string | undefined): "br" | "gzip" | undefined {
  if (acceptEncoding === undefined) {
    return undefined;
  }
  const weights = new Map<string, number>();
  for (const entry of acceptEncoding.split(",")) {
    const [name = "", ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name, Number.isFinite(weight) ? Math.min(Math.max(weight, 0), 1) : 0);
  }
  const weight = (name: string) => weights.get(name) ?? weights.get("*") ?? 0;
  const br = weight("br");
  const gzipWeight = weight("gzip");
  // Identity is an acceptable fallback by default; an explicit higher weight also makes it
  // the preferred representation. Keep the existing compression preference on a tie.
  if ((weights.get("identity") ?? 0) > Math.max(br, gzipWeight)) {
    return undefined;
  }
  if (br > 0 && br >= gzipWeight) {
    return "br";
  }
  return gzipWeight > 0 ? "gzip" : undefined;
}
