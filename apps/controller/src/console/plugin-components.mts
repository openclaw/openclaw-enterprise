import type {
  PluginComponentSelection,
  PluginPackagePreview as Preview,
} from "@openclaw-enterprise/contracts";
import { button, element } from "./dom.mjs";

export function componentSummary(skills: number, servers: number, excluded = 0) {
  return [
    skills && skills + (skills === 1 ? " skill" : " skills"),
    servers && servers + (servers === 1 ? " MCP server" : " MCP servers"),
    excluded && excluded + " excluded",
  ]
    .filter(Boolean)
    .join(" · ");
}

// Keep the inspected inventory while subsequent previews return only the chosen subset.
export function pluginComponents(data: Preview, changed?: () => void) {
  const panel = element("fieldset", {
    className: "plugin-components",
    "aria-label": "Plugin contents",
  });
  const choices: { kind: keyof PluginComponentSelection; name: string; check: HTMLInputElement }[] =
    [];
  function group(
    kind: keyof PluginComponentSelection,
    title: string,
    label: string,
    items: { name: string; detail?: string }[],
  ) {
    if (!items.length) {
      return;
    }
    const list = element("div", { className: "plugin-component-list" });
    const total = element("span", { className: "hint" });
    const heading = element(
      "div",
      { className: "plugin-component-heading" },
      element("h4", {}, title),
      total,
    );
    const controls: HTMLInputElement[] = [];
    for (const { name, detail } of items) {
      const text = element(
        "span",
        {},
        name,
        detail ? element("span", { className: "hint" }, detail) : null,
      );
      if (!changed) {
        list.append(text);
        continue;
      }
      const check = element("input", {
        type: "checkbox",
        checked: true,
        "aria-label": label + " " + name,
      });
      choices.push({ kind, name, check });
      controls.push(check);
      list.append(element("label", {}, check, text));
    }
    panel.append(heading, list);
    if (!changed) {
      total.textContent = String(items.length);
      return;
    }
    const toggleAll = button(
      "Clear all",
      () => {
        const select = controls.some((control) => !control.checked);
        for (const control of controls) {
          control.checked = select;
        }
        update();
        changed();
      },
      { tone: "link", size: "sm" },
    );
    function update() {
      const count = controls.filter((control) => control.checked).length;
      total.textContent = count + " of " + items.length;
      toggleAll.textContent = count === items.length ? "Clear all" : "Select all";
    }
    if (items.length > 1) {
      heading.append(toggleAll);
    }
    list.addEventListener("change", () => {
      update();
      changed();
    });
    update();
    return update;
  }
  const updateSkills = group(
    "skills",
    "Skills",
    "Skill",
    data.skills.map((name) => ({ name })),
  );
  const updateServers = group(
    "mcpServers",
    "Hosted MCP servers",
    "MCP server",
    data.mcpServers.map((s) => ({
      name: s.name,
      detail: s.url + (s.bearerEnv ? " · Requires " + s.bearerEnv : ""),
    })),
  );
  if (data.unsupported.length) {
    panel.append(
      element(
        "details",
        { className: "plugin-exclusions" },
        element("summary", {}, "Excluded components (" + data.unsupported.length + ")"),
        element(
          "ul",
          {},
          ...data.unsupported.map((s) => element("li", {}, s.component + " · " + s.reason)),
        ),
      ),
    );
  }
  if (data.mcpServers.length) {
    panel.append(
      element(
        "p",
        { className: "hint" },
        "When adding this plugin to an Agent, choose tools for each server and connect an account if needed.",
      ),
    );
  }
  if (data.skills.length) {
    panel.append(
      element(
        "p",
        { className: "hint" },
        "A workspace skill with the same name can override an imported skill. Review skill names before deployment.",
      ),
    );
  }
  function selected(): PluginComponentSelection {
    const selection: PluginComponentSelection = { skills: [], mcpServers: [] };
    for (const { kind, name, check } of choices) {
      if (check.checked) {
        selection[kind].push(name);
      }
    }
    return selection;
  }
  return {
    panel,
    overrides: () =>
      choices.every(({ check }) => check.checked) ? {} : { components: selected() },
    empty: () => choices.length > 0 && choices.every(({ check }) => !check.checked),
    selectAll() {
      for (const { check } of choices) {
        check.checked = true;
      }
      updateSkills?.();
      updateServers?.();
    },
    summary() {
      const { skills, mcpServers } = changed ? selected() : data;
      return componentSummary(skills.length, mcpServers.length, data.unsupported.length);
    },
  };
}
