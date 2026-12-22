import type { AgentRead, PluginDirectory } from "@openclaw-enterprise/contracts";
import { link, namespacePath } from "./agents/list.mjs";
import { requestFailure } from "./api-client.mjs";
import { openConnectionTemplateEditor } from "./connection-templates.mjs";
import { resourceActionIcon } from "./resource-actions.mjs";
import {
  button,
  collectionSearch,
  dismissOnBackdrop,
  element,
  statusBlock,
  withRequestId,
} from "./dom.mjs";
import { connectionTemplatesPage } from "./navigation.mjs";
import { pluginTemplateExamples } from "./mcp-template-editor.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import { componentSummary } from "./plugin-components.mjs";
import { pluginLogo } from "./plugin-logo.mjs";
import { pluginDetails } from "./plugin-details.mjs";
import { openPluginImport, pluginReleasePath, type PublicationScope } from "./plugin-import.mjs";

type Plugin = PluginDirectory["plugins"][number];
type Catalog = PublicationScope & PluginDirectory;
type AgentRef = Pick<AgentRead, "id" | "name">;

// The Agent picker combines publications by catalog ID, including those shared across scopes.
function agentsByPlugin(agents: readonly AgentRead[]) {
  const usage = new Map<string, AgentRef[]>();
  for (const agent of [...agents].sort((a, b) => a.name.localeCompare(b.name))) {
    if (agent.status === "deleting" || "configurationReadError" in agent) {
      continue;
    }
    for (const [id, selection] of Object.entries(agent.plugins ?? {})) {
      if (selection.enabled) {
        const matches = usage.get(id) ?? [];
        matches.push({ id: agent.id, name: agent.name });
        usage.set(id, matches);
      }
    }
  }
  return usage;
}

function agentLinks(context: ConsolePageContext, plugin: Plugin, agents: AgentRef[]) {
  const agentLink = (agent: AgentRef) =>
    link(agent.name, `agents/${agent.id}?revision=draft&tab=plugins`, context);
  if (!agents.length) {
    return element("span", { className: "muted" }, "None");
  }
  if (agents.length <= 2) {
    return element("div", { className: "plugin-agent-links" }, ...agents.map(agentLink));
  }
  return button(
    `${agents.length} Agents`,
    () => {
      const title = `Agents using ${plugin.name}`;
      const dialog = element("dialog", { className: "dialog dialog--framed", "aria-label": title });
      dialog.append(
        element(
          "div",
          { className: "dialog-header" },
          element("p", {}, context.namespace?.name),
          element("h2", {}, title),
        ),
        element(
          "ul",
          { className: "dialog-body collection" },
          ...agents.map((agent) => element("li", {}, agentLink(agent))),
        ),
        element(
          "div",
          { className: "dialog-actions" },
          button("Close", () => dialog.close()),
        ),
      );
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      dismissOnBackdrop(dialog);
      context.view.append(dialog);
      dialog.showModal();
    },
    { tone: "link", "aria-haspopup": "dialog", "aria-description": plugin.name },
  );
}

function scopeName(scope: PublicationScope) {
  return scope.id === null ? "Installation" : `Namespace · ${scope.name}`;
}

export function renderPluginDirectory(context: ConsolePageContext) {
  const { view, namespace } = context;
  const { search, field: searchField } = collectionSearch(
    {
      "aria-label": "Search plugins",
      placeholder: "Search plugins, sources, skills or MCPs",
    },
    resourceActionIcon("remove"),
  );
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
  const usageNotice = element("div", { role: "status" });
  const usage = namespace && loadUsage(namespace.id);
  const content = element("div");

  async function loadUsage(namespaceId: string) {
    try {
      const agents = (await context.request(`${namespacePath(namespaceId)}/agents`, {
        revalidate: false,
      })) as AgentRead[];
      if (agents.some((agent) => "configurationReadError" in agent)) {
        usageNotice.textContent = "Usage excludes Agents whose saved settings could not be read.";
      }
      return agentsByPlugin(agents);
    } catch (cause) {
      if (context.isCurrent() && requestFailure(cause).status === 401) {
        context.onExpired();
      }
      return null;
    }
  }

  function usageCell(plugin: Plugin) {
    if (!usage) {
      return null;
    }
    const value = element("div", {}, "Loading…");
    void usage.then((index) => {
      value.replaceChildren(
        index ? agentLinks(context, plugin, index.get(plugin.id) ?? []) : "Unavailable",
      );
    });
    return element(
      "div",
      { className: "plugin-usage" },
      element("span", { className: "visually-hidden" }, "Used by"),
      value,
    );
  }

  view.append(
    element(
      "div",
      { className: "collection-toolbar plugin-directory-toolbar" },
      searchField,
      scope,
      publish,
    ),
    feedback,
    usageNotice,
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
            plugin.sourceLabel,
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
        { tone: "link", ...(plugin.sourceLabel && { "aria-description": plugin.sourceLabel }) },
      );
      list.append(
        element(
          "li",
          { className: "resource-linked plugin-directory-row" },
          element(
            "div",
            { className: "plugin-identity" },
            pluginLogo(plugin.name, plugin.logo),
            element(
              "div",
              {},
              element(
                "div",
                { className: "resource-name" },
                open,
                plugin.bundled
                  ? element("span", { className: "badge" }, "Bundled")
                  : plugin.sourceLabel && plugin.sourceLabel !== plugin.name
                    ? element("span", { className: "plugin-source" }, "· ", plugin.sourceLabel)
                    : null,
              ),
              plugin.description
                ? element("div", { className: "muted" }, plugin.description)
                : null,
            ),
          ),
          element("div", {}, componentSummary(plugin.skillNames.length, plugin.mcpServers.length)),
          element("div", {}, scopeName(catalog)),
          element(
            "div",
            {},
            plugin.version,
            plugin.digest &&
              element("div", { className: "resource-id" }, plugin.digest.slice(0, 12)),
          ),
          usageCell(plugin),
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
          namespace &&
            element(
              "span",
              {
                className: "plugin-usage",
                title: `Agents in ${namespace.name} with this plugin enabled in saved settings`,
              },
              "Used by",
            ),
        ),
        list,
      ),
    );
  }

  async function load() {
    // Another publication can refresh the directory before this read finishes.
    const next: Catalog[] = [];
    catalogs = next;
    const current = () => catalogs === next && context.isCurrent();
    content.textContent = "Loading plugins…";
    publish.hidden = true;
    try {
      const directory = (await context.request(pluginReleasePath(namespace?.id ?? null), {
        revalidate: false,
      })) as PluginDirectory;
      if (!current()) {
        return;
      }
      if (namespace) {
        next.push({ id: namespace.id, name: namespace.name, ...directory });
      }
      const installation = namespace ? directory.installation : directory;
      if (installation) {
        next.push({ id: null, name: "Installation", ...installation });
      }
      publish.hidden = !next.some((catalog) => catalog.canPublish);
      render();
    } catch (cause) {
      if (!current()) {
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
    className: "dialog dialog--wide dialog--framed plugin-release-dialog",
    "aria-label": plugin.name,
  });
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
  const close = button("Close", () => dialog.close());
  const actions = element(
    "div",
    { className: "dialog-actions" },
    element(
      "span",
      { className: "muted" },
      [scopeName(catalog), plugin.version].filter(Boolean).join(" · "),
    ),
    close,
  );
  if (catalog.canUnpublish && plugin.digest) {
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
  const canSetup = context.installationAdmin && (plugin.mcpServers.length || examples.length);
  dialog.append(
    pluginDetails(context, plugin, catalog.id, canSetup ? setup : undefined),
    notice,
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
