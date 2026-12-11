import type { PluginDirectory } from "@openclaw-enterprise/contracts";
import { requestFailure } from "./api-client.mjs";
import { openConnectionTemplateEditor } from "./connection-templates.mjs";
import { button, dismissOnBackdrop, element, statusBlock, withRequestId } from "./dom.mjs";
import { connectionTemplatesPage } from "./navigation.mjs";
import { pluginTemplateExamples } from "./mcp-template-editor.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import { openPluginImport, pluginReleasePath, type PublicationScope } from "./plugin-import.mjs";

type Plugin = PluginDirectory["plugins"][number];
type Catalog = PublicationScope & PluginDirectory;

function scopeName(scope: PublicationScope) {
  return scope.id === null ? "Installation" : `Namespace · ${scope.name}`;
}

function components(plugin: Plugin) {
  const skills = plugin.skillNames.length;
  const servers = plugin.mcpServers.length;
  return [
    skills && `${skills} skill${skills === 1 ? "" : "s"}`,
    servers && `${servers} MCP server${servers === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function renderPluginDirectory(context: ConsolePageContext) {
  const { view, namespace } = context;
  const search = element("input", {
    type: "search",
    "aria-label": "Search plugins",
    placeholder: "Search plugins, skills or MCP servers",
  });
  const scope = element(
    "select",
    { "aria-label": "Scope", hidden: !namespace },
    element("option", { value: "all" }, "All scopes"),
    element("option", { value: "installation" }, "Installation"),
    element("option", { value: "namespace" }, "Namespace"),
  );
  let catalogs: Catalog[] = [];
  const publish = button(
    "Import plugin",
    () => {
      const targets = catalogs.filter((c) => c.canPublish);
      if (scope.value === "installation") {
        targets.reverse();
      }
      openPluginImport(context, publish, targets, (published) => {
        search.value = "";
        if (scope.value !== "all") {
          scope.value = published.id === null ? "installation" : "namespace";
        }
        feedback.replaceChildren();
        void load();
      });
    },
    { tone: "primary", size: "sm", hidden: true },
  );
  const feedback = element("div", { role: "status" });
  const content = element("div");

  view.append(
    element(
      "div",
      { className: "collection-toolbar plugin-directory-toolbar" },
      search,
      scope,
      publish,
    ),
    feedback,
    content,
  );
  function render() {
    if (!catalogs.length) {
      return;
    }
    const query = search.value.trim().toLowerCase();
    const rows = catalogs
      .flatMap((catalog) => catalog.plugins.map((plugin) => ({ catalog, plugin })))
      .filter(({ catalog, plugin }) => {
        if (
          scope.value !== "all" &&
          scope.value !== (catalog.id === null ? "installation" : "namespace")
        ) {
          return false;
        }
        return (
          !query ||
          [
            plugin.name,
            plugin.description,
            plugin.version,
            plugin.digest,
            ...plugin.skillNames,
            ...plugin.mcpServers.flatMap((server) => [server.name, server.url]),
          ].some((text) => text?.toLowerCase().includes(query))
        );
      });
    if (!rows.length) {
      const filtered = query || scope.value !== "all";
      content.replaceChildren(
        element(
          "section",
          { className: "state-panel" },
          element("h2", {}, filtered ? "No matching plugins" : "No plugins available"),
          element(
            "p",
            {},
            filtered
              ? "Try another search or scope."
              : publish.hidden
                ? "Ask an administrator to publish a plugin."
                : "Import a plugin to make it available to Agents.",
          ),
        ),
      );
      return;
    }
    const list = element("ul", { className: "collection", "aria-label": "Plugins" });
    for (const { catalog, plugin } of rows.sort((a, b) =>
      a.plugin.name.localeCompare(b.plugin.name),
    )) {
      const open = button(
        plugin.name,
        () => {
          openDetails(context, catalog, plugin, () => {
            const message = `${plugin.name} was unpublished from ${scopeName(catalog)}.`;
            feedback.replaceChildren(statusBlock("success", null, message));
            search.focus();
            void load();
          });
        },
        { tone: "link" },
      );
      list.append(
        element(
          "li",
          { className: "resource-linked plugin-directory-row" },
          element(
            "div",
            {},
            element(
              "div",
              { className: "resource-name" },
              open,
              plugin.bundled ? element("span", { className: "badge" }, "Bundled") : null,
            ),
            plugin.description ? element("div", { className: "muted" }, plugin.description) : null,
          ),
          element("div", {}, components(plugin)),
          element("div", {}, scopeName(catalog)),
          element(
            "div",
            {},
            plugin.version,
            plugin.digest &&
              element("div", { className: "resource-id" }, plugin.digest.slice(0, 12)),
          ),
        ),
      );
    }
    content.replaceChildren(
      element(
        "div",
        { className: "resource-list" },
        element(
          "div",
          { className: "resource-list-header plugin-directory-row", "aria-hidden": "true" },
          ...["Plugin", "Contents", "Scope", "Release"].map((label) => element("span", {}, label)),
        ),
        list,
      ),
    );
  }

  async function load() {
    catalogs = [];
    content.textContent = "Loading plugins…";
    publish.hidden = true;
    try {
      const directory = (await context.request(
        pluginReleasePath(namespace?.id ?? null),
      )) as PluginDirectory;
      if (!context.isCurrent()) {
        return;
      }
      if (namespace) {
        catalogs.push({ id: namespace.id, name: namespace.name, ...directory });
      }
      const installation = namespace ? directory.installation : directory;
      if (installation) {
        catalogs.push({ id: null, name: "Installation", ...installation });
      }
      publish.hidden = !catalogs.some((catalog) => catalog.canPublish);
      render();
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      content.replaceChildren(
        statusBlock(
          "danger",
          null,
          withRequestId("Could not load plugins. Refresh to try again.", error.requestId),
        ),
      );
    }
  }
  search.addEventListener("input", render);
  scope.addEventListener("change", render);
  void load();
}

function openDetails(
  context: ConsolePageContext,
  catalog: Catalog,
  plugin: Plugin,
  onUnpublished: () => void,
) {
  const dialog = element("dialog", {
    className: "dialog dialog--framed",
    "aria-label": plugin.name,
  });
  const body = element(
    "div",
    { className: "dialog-body" },
    plugin.description ? element("p", {}, plugin.description) : null,
  );
  const notice = element("div", { role: "status" });
  const examples = pluginTemplateExamples(plugin.id);
  function setup(mcpServerUrl?: string) {
    return button(
      "Create connection template",
      () => {
        openConnectionTemplateEditor(context, {
          parent: dialog,
          namespaces: context.namespace ? [context.namespace] : [],
          currentNamespace: context.namespaceId,
          initialAvailability: catalog.id,
          lockAvailability: catalog.id !== null,
          examples,
          example: examples.length === 1 ? examples[0] : undefined,
          ...(mcpServerUrl && { prefill: { mcpServerUrl } }),
          onSaved(saved) {
            notice.replaceChildren(
              statusBlock("success", null, `Created ${saved.displayName}.`, [
                element(
                  "a",
                  { href: context.pageUrl(connectionTemplatesPage) },
                  "Open connection templates",
                ),
              ]),
            );
          },
          onUnconfirmed() {
            notice.textContent = "Check connection templates before trying again.";
          },
        });
      },
      { size: "sm" },
    );
  }
  if (plugin.skillNames.length) {
    body.append(
      element("h3", {}, "Skills"),
      element("ul", {}, ...plugin.skillNames.map((name) => element("li", {}, name))),
    );
  }
  if (plugin.mcpServers.length) {
    body.append(element("h3", {}, "Remote MCP servers"));
    for (const server of plugin.mcpServers) {
      body.append(
        element(
          "div",
          {},
          element("strong", {}, server.name),
          element("p", { className: "resource-id" }, server.url),
          context.installationAdmin ? setup(server.url) : null,
        ),
      );
    }
  } else if (context.installationAdmin && examples.length) {
    body.append(setup());
  }
  const close = button("Close", () => dialog.close());
  const actions = element("div", { className: "dialog-actions" }, close);
  if (catalog.canPublish && !plugin.bundled && plugin.digest) {
    const path = pluginReleasePath(catalog.id) + "/" + plugin.digest;
    const confirm = button(
      "Confirm unpublish",
      async () => {
        close.disabled = confirm.disabled = true;
        try {
          await context.request(path, { method: "DELETE", expectedStatus: 204 });
          if (context.isCurrent()) {
            dialog.close();
            onUnpublished();
          }
        } catch (cause) {
          if (context.isCurrent()) {
            const error = requestFailure(cause);
            const message =
              error.serverMessage ??
              "Refresh the directory to check whether this release was unpublished.";
            notice.replaceChildren(
              statusBlock("danger", null, withRequestId(message, error.requestId)),
            );
            confirm.remove();
            close.disabled = false;
            close.focus();
          }
        }
      },
      { tone: "danger" },
    );
    const unpublish = button(
      "Unpublish",
      () => {
        notice.replaceChildren(
          statusBlock(
            "warning",
            "Unpublish this release?",
            `This removes ${plugin.name} from ${scopeName(catalog)}. Existing deployments keep their pinned release.`,
          ),
        );
        unpublish.replaceWith(confirm);
        confirm.focus();
      },
      { tone: "danger" },
    );
    actions.append(unpublish);
  }
  if (plugin.digest) {
    body.append(element("p", { className: "resource-id" }, "SHA-256 · " + plugin.digest));
  }
  body.append(notice);
  dialog.append(
    element(
      "header",
      { className: "dialog-header" },
      element("p", {}, [scopeName(catalog), plugin.version].filter(Boolean).join(" · ")),
      element("h2", {}, plugin.name),
    ),
    body,
    actions,
  );
  dialog.addEventListener("cancel", (event) => {
    if (close.disabled) {
      event.preventDefault();
    }
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dismissOnBackdrop(dialog);
  context.view.append(dialog);
  dialog.showModal();
}
