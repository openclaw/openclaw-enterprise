import type { PluginDirectory, PluginReleaseDetails } from "@openclaw-enterprise/contracts";
import { requestFailure } from "./api-client.mjs";
import { button, element, statusBlock, withRequestId } from "./dom.mjs";
import type { ConsolePageContext } from "./page-context.mjs";
import { pluginReleasePath } from "./plugin-import.mjs";
import { resourceActionIcon } from "./resource-actions.mjs";
import { renderSkillMarkdown } from "./skill-markdown.mjs";

type Plugin = PluginDirectory["plugins"][number];

function logo(fallback: string | SVGElement, source?: string) {
  const frame = element("span", { className: "plugin-logo", "aria-hidden": "true" }, fallback);
  if (source) {
    const image = element("img", { alt: "", decoding: "async" });
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = source;
    frame.append(image);
  }
  return frame;
}

function header(icon: HTMLElement, title: string, subtitle?: string) {
  return element(
    "header",
    { className: "plugin-identity" },
    icon,
    element(
      "div",
      {},
      element("h2", {}, title),
      subtitle ? element("p", { className: "muted" }, subtitle) : null,
    ),
  );
}

function section(label: string, rows: HTMLElement[]) {
  return element(
    "section",
    { "aria-label": label },
    element("h3", {}, label, element("span", { className: "muted" }, String(rows.length))),
    ...rows,
  );
}

function skillDetails({ description, instructions }: PluginReleaseDetails["skills"][number]) {
  return element(
    "section",
    { "aria-label": "Skill" },
    description ? element("p", { className: "plugin-release-description" }, description) : null,
    element("h3", {}, "Skill"),
    element("div", { className: "plugin-skill-document" }, renderSkillMarkdown(instructions)),
  );
}

// Keep the overview and its loaded release in this dialog while visiting individual components.
export function pluginDetails(
  context: ConsolePageContext,
  plugin: Plugin,
  namespaceId: string | null,
  setup?: (url?: string) => HTMLButtonElement,
) {
  const base = pluginReleasePath(context.namespace?.id ?? null);
  const target = {
    pluginId: plugin.id,
    scope: namespaceId === null ? "installation" : "namespace",
  };
  const body = element("div", { className: "plugin-release-body" });
  const overview = element("div", { className: "plugin-release-content" });
  function row(
    name: string,
    summary: string | undefined,
    icon: () => HTMLElement,
    open: () => HTMLElement,
    detailTitle = name,
  ) {
    let detail: HTMLElement | undefined;
    const control = button(
      icon(),
      () => {
        const scroll = body.scrollTop;
        const back = button(
          "← Back to plugin",
          () => {
            body.replaceChildren(overview);
            body.scrollTop = scroll;
            control.focus({ preventScroll: true });
          },
          { tone: "link", "aria-label": "Back to plugin" },
        );
        const page = element(
          "div",
          { className: "plugin-release-content" },
          back,
          header(icon(), detailTitle),
          (detail ??= open()),
        );
        body.replaceChildren(page);
        body.scrollTop = 0;
        back.focus({ preventScroll: true });
      },
      { tone: "ghost", className: "plugin-component", "aria-label": name },
    );
    control.append(
      element(
        "span",
        {},
        element("strong", {}, name),
        summary ? element("span", { className: "muted" }, summary) : null,
      ),
      element("span", { "aria-hidden": "true" }, "›"),
    );
    return control;
  }

  function serverDetails({
    name,
    url,
    publicDiscovery,
  }: PluginReleaseDetails["mcpServers"][number]) {
    const result = element("div", { role: "status", className: "plugin-public-tools" });
    const discover = button(
      "Discover public tools",
      async () => {
        discover.disabled = true;
        result.textContent = "Looking up tools…";
        try {
          const { tools } = (await context.request(base + "/tools", {
            method: "POST",
            body: { ...target, slot: name },
            readOnly: true,
          })) as { tools: string[] };
          result.replaceChildren(
            tools.length
              ? section(
                  "Public tools",
                  tools.map((tool) => element("code", {}, tool)),
                )
              : "This server returned no public tools.",
          );
        } catch (cause) {
          const error = requestFailure(cause);
          if (error.status === 401 && context.isCurrent()) {
            context.onExpired();
            return;
          }
          result.replaceChildren(
            statusBlock(
              "warning",
              null,
              withRequestId(
                "Could not list public tools. This server may require a connection. Configure access in the Agent’s plugin picker.",
                error.requestId,
              ),
            ),
          );
        } finally {
          discover.disabled = false;
        }
      },
      { size: "sm" },
    );
    return element(
      "section",
      { "aria-label": "Remote MCP server" },
      element("h3", {}, "Remote MCP server"),
      element("div", { className: "muted" }, "Slot · ", element("code", {}, name)),
      element("p", { className: "resource-id" }, url),
      !publicDiscovery
        ? element(
            "p",
            { className: "muted" },
            "Select a connection in the Agent’s plugin picker to discover tools.",
          )
        : null,
      element(
        "div",
        { className: "plugin-server-actions" },
        publicDiscovery ? discover : null,
        setup?.(url),
      ),
      result,
    );
  }

  function render({ presentation: info, skills, mcpServers }: PluginReleaseDetails) {
    const title = info?.displayName || plugin.name;
    const byline = [info?.developerName && "By " + info.developerName, info?.shortDescription]
      .filter(Boolean)
      .join(" · ");
    overview.replaceChildren(
      header(logo(title.slice(0, 1).toUpperCase(), info?.logo || info?.logoDark), title, byline),
    );
    if (info?.screenshots?.length) {
      overview.append(
        element(
          "div",
          { className: "plugin-screenshots", role: "region", "aria-label": "Screenshots" },
          ...info.screenshots.map((src, index) =>
            element("img", { src, alt: title + " screenshot " + (index + 1), loading: "lazy" }),
          ),
        ),
      );
    }
    const description = info?.longDescription || plugin.description;
    if (description && description !== info?.shortDescription) {
      overview.append(element("p", { className: "plugin-release-description" }, description));
    }
    if (skills.length) {
      const rows = skills.map((skill) =>
        row(
          skill.name,
          skill.description,
          () => logo(resourceActionIcon("repository"), info?.skillIcons?.[skill.name]),
          () => skillDetails(skill),
        ),
      );
      overview.append(section("Skills", rows));
    }
    if (mcpServers.length) {
      const rows = mcpServers.map((server) => {
        // Direct URL imports use a hashed slot for routing. Show the host when browsing.
        const label = /^mcp_[0-9a-f]{16}$/.test(server.name)
          ? new URL(server.url).hostname
          : server.name;
        return row(
          label,
          server.url,
          () => logo(resourceActionIcon("server")),
          () => serverDetails(server),
          mcpServers.length === 1 ? title : label,
        );
      });
      overview.append(section("Remote MCP servers", rows));
    } else if (setup) {
      overview.append(setup());
    }
    if (info?.prompts?.length) {
      overview.append(
        element(
          "details",
          { className: "plugin-examples" },
          element("summary", {}, "Example prompts"),
          element("ul", {}, ...info.prompts.map((prompt) => element("li", {}, prompt))),
        ),
      );
    }
    const website = info?.websiteUrl;
    const source = info?.sourceUrl;
    const meta = [info?.category, info?.license].filter(Boolean).join(" · ");
    if (meta || source || website || plugin.digest) {
      const link = (href: string, label: string) =>
        element("a", { href, target: "_blank", rel: "noopener noreferrer" }, label + " ↗");
      overview.append(
        element(
          "footer",
          { className: "muted" },
          meta,
          source ? link(source, "View source") : null,
          website ? link(website, "Website") : null,
          plugin.digest
            ? element("div", { className: "resource-id" }, "SHA-256 · " + plugin.digest)
            : null,
        ),
      );
    }
    body.replaceChildren(overview);
  }

  async function load() {
    body.replaceChildren(element("p", { role: "status" }, "Loading plugin details…"));
    const params = new URLSearchParams(target);
    try {
      // Only this dialog needs the documents and artwork. Keep them out of the page replay cache.
      const details = (await context.request(base + "/details?" + params, {
        revalidate: false,
      })) as PluginReleaseDetails;
      if (context.isCurrent() && body.isConnected) {
        render(details);
      }
    } catch (cause) {
      if (!context.isCurrent() || !body.isConnected) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      body.replaceChildren(
        element("h2", {}, plugin.name),
        statusBlock(
          "danger",
          null,
          withRequestId("Could not load plugin details.", error.requestId),
          [button("Try again", load)],
        ),
      );
    }
  }
  void load();
  return body;
}
