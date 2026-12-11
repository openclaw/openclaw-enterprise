import type {
  PluginComponentSelection,
  PluginPackagePreview as Preview,
} from "@openclaw-enterprise/contracts";
import { button, element } from "./dom.mjs";

export function componentSummary(
  data: { skills: readonly unknown[]; mcpServers: readonly unknown[] },
  excluded: number,
) {
  const skills = data.skills.length;
  const servers = data.mcpServers.length;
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
    const controls = items.map(({ name, detail }) => {
      const text = element(
        "span",
        {},
        name,
        detail ? element("span", { className: "hint" }, detail) : null,
      );
      const check = element("input", {
        type: "checkbox",
        checked: true,
        "aria-label": label + " " + name,
      });
      if (changed) {
        choices.push({ kind, name, check });
        list.append(element("label", {}, check, text));
      } else {
        list.append(text);
      }
      return check;
    });
    const toggleAll = button(
      "Clear all",
      () => {
        const select = controls.some((control) => !control.checked);
        for (const control of controls) {
          control.checked = select;
        }
        update();
        changed?.();
      },
      { tone: "link", size: "sm" },
    );
    function update() {
      const count = controls.filter((control) => control.checked).length;
      total.textContent = changed ? count + " of " + items.length : String(count);
      toggleAll.textContent = count === items.length ? "Clear all" : "Select all";
    }
    if (changed && items.length > 1) {
      heading.append(toggleAll);
    }
    list.addEventListener("change", () => {
      update();
      changed?.();
    });
    panel.append(heading, list);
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
    summary: () => componentSummary(changed ? selected() : data, data.unsupported.length),
  };
}
