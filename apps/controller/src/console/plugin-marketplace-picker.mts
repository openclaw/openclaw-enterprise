import type {
  PluginMarketplaceListing,
  PluginComponentSelection,
  PluginPackagePreview as Preview,
} from "@openclaw-enterprise/contracts";
import { requestFailure } from "./api-client.mjs";
import { button, element, field, setHidden, setText } from "./dom.mjs";
import { componentSummary, pluginComponents } from "./plugin-components.mjs";

type Inspect = (marketplaceEntry: string) => Promise<MarketplaceResult | undefined>;
type MarketplaceEntry = PluginMarketplaceListing["entries"][number];
export type MarketplaceSelection = {
  marketplaceEntry: string;
  displayName?: string;
  description?: string;
  components?: PluginComponentSelection;
};

export function pluginMetadata(entry?: MarketplaceEntry) {
  const displayName = element("input", {
    name: "displayName",
    type: "text",
    maxLength: 128,
    placeholder: "Use the plugin name",
  });
  const description = element("textarea", {
    name: "description",
    rows: 2,
    maxLength: 4096,
    placeholder: "What does this plugin do?",
  });
  displayName.defaultValue = entry?.name ?? "";
  description.defaultValue = entry?.description ?? "";
  const panel = element(
    "div",
    {},
    field({ label: "Display name (optional)", control: displayName }),
    field({ label: "Description (optional)", control: description }),
  );
  function overrides() {
    const name = displayName.value.trim();
    const text = description.value.trim();
    return {
      ...(name && name !== displayName.defaultValue.trim() && { displayName: name }),
      ...(text && text !== description.defaultValue.trim() && { description: text }),
    };
  }
  return { panel, displayName, description, overrides };
}

export interface MarketplaceResult {
  preview?: Preview;
  error?: string;
  published?: boolean;
}

function pluginRow(
  entry: MarketplaceEntry,
  inspect: Inspect,
  changed: () => void,
  filter: () => void,
) {
  const check = element("input", {
    type: "checkbox",
    disabled: !entry.available,
    "aria-label": entry.name,
  });
  const title = element("strong", {}, entry.name);
  const summary = element("span", { className: "hint" }, entry.description);
  const contents = element("span", { className: "marketplace-contents" });
  const badge = element("span", { className: "badge", hidden: true });
  const preview = element("div");
  const details = element("div", { className: "marketplace-details", hidden: true });
  const toggle = button(
    element("span", { className: "marketplace-text" }, title, summary),
    () => {
      expand(!!details.hidden);
      if (!details.hidden) {
        row.scrollIntoView({ block: "nearest" });
      }
    },
    {
      tone: "ghost",
      className: "marketplace-toggle",
      "aria-label": "Details for " + entry.name,
      "aria-expanded": false,
    },
  );
  toggle.append(
    contents,
    badge,
    element("span", { className: "marketplace-chevron", "aria-hidden": true }),
  );
  const row = element(
    "li",
    { className: "marketplace-row" },
    element("label", {}, check),
    toggle,
    details,
  );
  let editor: ReturnType<typeof pluginMetadata> | undefined;
  let result: MarketplaceResult = {};

  let components: ReturnType<typeof pluginComponents> | undefined;
  let loading = false;
  let inventory: Preview | undefined;
  function updateSummary() {
    const data = result.preview ?? inventory;
    contents.textContent = result.error
      ? ""
      : (components?.summary() ??
        (data
          ? componentSummary(data.skills.length, data.mcpServers.length, data.unsupported.length)
          : ""));
  }
  function include(value: boolean) {
    check.checked = value;
    if (value && components?.empty()) {
      components.selectAll();
      updateSummary();
    }
  }
  check.addEventListener("change", () => {
    include(check.checked);
    changed();
  });

  function showComponents(data: Preview) {
    inventory = data;
    components = pluginComponents(
      data,
      result.published
        ? undefined
        : () => {
            check.checked = !components?.empty();
            changed();
            updateSummary();
          },
    );
    preview.replaceChildren(components.panel);
    updateSummary();
  }
  async function loadComponents() {
    if (loading || components || !entry.available) {
      return;
    }
    if (inventory) {
      showComponents(inventory);
      return;
    }
    loading = true;
    preview.replaceChildren(
      element("p", { className: "hint", role: "status" }, "Loading skills and MCP servers…"),
    );
    let inspection: MarketplaceResult | undefined;
    try {
      inspection = await inspect(entry.name);
    } catch (cause) {
      inspection = {
        error: requestFailure(cause).serverMessage ?? "Could not load this plugin’s contents.",
      };
    } finally {
      loading = false;
    }
    if (components || !row.isConnected) {
      return;
    }
    if (inspection?.preview) {
      showComponents(inspection.preview);
    } else {
      preview.replaceChildren(
        element(
          "p",
          { className: "hint", role: "status" },
          inspection?.error ?? "Preview unavailable",
        ),
        button("Retry", () => void loadComponents(), { tone: "link", size: "sm" }),
      );
    }
  }

  function updateText() {
    const edits = editor?.overrides();
    title.textContent = edits?.displayName ?? entry.name;
    summary.textContent =
      result.error ?? entry.unavailableReason ?? edits?.description ?? entry.description ?? "";
  }
  function renderDetails() {
    details.replaceChildren();
    if (entry.available && !result.published) {
      if (!editor) {
        editor = pluginMetadata(entry);
        editor.panel.className = "marketplace-fields";
        editor.panel.addEventListener("input", () => {
          updateText();
          if (check.checked) {
            changed();
          } else {
            filter();
          }
        });
        editor.panel.addEventListener("focusout", ({ relatedTarget }) => {
          if (!(relatedTarget instanceof Node && editor?.panel.contains(relatedTarget))) {
            filter();
          }
        });
      }
      details.append(editor.panel);
    } else {
      details.append(
        element(
          "p",
          {},
          result.preview?.description ?? entry.description ?? entry.unavailableReason,
        ),
      );
    }
    details.append(preview);
    void loadComponents();
  }
  function expand(open: boolean) {
    details.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      renderDetails();
    }
  }
  function setResult(next: MarketplaceResult) {
    result = next;
    if (next.published) {
      check.checked = false;
      check.disabled = true;
    }
    badge.textContent = !entry.available
      ? "Unavailable"
      : next.published
        ? "Published"
        : next.error
          ? "Skipped"
          : next.preview
            ? "Ready"
            : "";
    badge.hidden = !badge.textContent;
    badge.dataset.tone = next.error
      ? "warning"
      : next.published || next.preview
        ? "success"
        : "neutral";
    updateText();
    if (next.preview) {
      inventory ??= next.preview;
      if (next.published) {
        inventory = next.preview;
        components = undefined;
        preview.replaceChildren();
        if (!details.hidden) {
          renderDetails();
        }
      } else if (!details.hidden && !components) {
        showComponents(inventory);
      }
    }
    updateSummary();
  }
  if (!entry.available) {
    setResult({});
  }
  return {
    entry,
    check,
    include,
    row,
    expand,
    setResult,
    get result() {
      return result;
    },
    get activeEditor() {
      return editor?.panel.contains(document.activeElement) ? editor : undefined;
    },
    selection: (): MarketplaceSelection => ({
      marketplaceEntry: entry.name,
      ...editor?.overrides(),
      ...components?.overrides(),
    }),
    matches: (query: string) =>
      [entry.name, title.textContent, summary.textContent].some((s) =>
        s?.toLowerCase().includes(query),
      ),
  };
}

export function marketplacePicker(
  listing: PluginMarketplaceListing,
  options: {
    sourceName: string;
    status: HTMLElement;
    inspect: Inspect;
    changeSource(): void;
    onChange(): void;
  },
) {
  const search = element("input", {
    type: "search",
    placeholder: "Search marketplace",
    "aria-label": "Search marketplace",
  });
  const all = element("input", { type: "checkbox" });
  const label = element("span");
  const count = element("span", { className: "hint", role: "status" });
  const heading = element("h3", { tabindex: -1 }, "Marketplace plugins");
  let reviewed: Set<string> | undefined;
  let heldRow: HTMLLIElement | undefined;
  const showAll = button(
    "Show all",
    () => {
      showAll.hidden = true;
      search.value = "";
      filter();
      search.focus();
    },
    { tone: "link", size: "sm", hidden: true },
  );
  const empty = element("p", { className: "hint", hidden: true }, "No matching plugins");
  const rows = listing.entries.map((entry) =>
    pluginRow(entry, options.inspect, invalidate, filter),
  );
  const list = element("ul", { className: "marketplace-entries" }, ...rows.map((item) => item.row));
  const panel = element(
    "fieldset",
    { className: "marketplace-picker", "aria-label": "Marketplace plugins" },
    element(
      "div",
      { className: "marketplace-source" },
      element(
        "div",
        {},
        element("strong", {}, options.sourceName),
        listing.commit
          ? element("span", { className: "resource-id" }, "Commit " + listing.commit)
          : null,
      ),
      button("Change source", options.changeSource, { tone: "link", size: "sm" }),
    ),
    listing.standalone
      ? element(
          "p",
          { className: "hint" },
          "Leave all entries unchecked to preview the root plugin.",
        )
      : null,
    element(
      "div",
      { className: "marketplace-tools" },
      element(
        "div",
        { className: "marketplace-heading" },
        heading,
        showAll,
        element("div", { className: "field" }, search),
      ),
      options.status,
      element("div", { className: "marketplace-count" }, element("label", {}, all, label), count),
    ),
    list,
    empty,
  );
  const selectedRows = () => rows.filter(({ check }) => check.checked);
  function matchingRows() {
    const query = search.value.trim().toLowerCase();
    const scope = showAll.hidden ? rows : rows.filter(({ entry }) => reviewed?.has(entry.name));
    const matches = query ? scope.filter((item) => item.matches(query)) : scope;
    return {
      query,
      shown: new Set(matches),
      available: matches.filter(({ check }) => !check.disabled),
    };
  }
  function departingRow() {
    const editing = rows.find((item) => item.activeEditor);
    return editing && !matchingRows().shown.has(editing) ? editing : undefined;
  }
  function filter() {
    const { query, shown, available } = matchingRows();
    for (const item of rows) {
      // Finish typing in place, but exclude a nonmatch from bulk actions immediately.
      setHidden(item.row, !shown.has(item) && item.row !== heldRow && !item.activeEditor);
    }
    setHidden(
      empty,
      rows.some(({ row }) => !row.hidden),
    );
    const unfiltered = showAll.hidden ? "Select all available" : "Select all shown";
    setText(label, query ? "Select all matching" : unfiltered);
    const checked = available.filter(({ check }) => check.checked).length;
    all.disabled = !available.length;
    all.checked = checked > 0 && checked === available.length;
    all.indeterminate = checked > 0 && checked < available.length;
    setText(count, selectedRows().length + " selected");
  }
  function invalidate() {
    if (reviewed) {
      for (const item of rows) {
        if (!item.result.published && (item.result.preview || item.result.error)) {
          item.setResult({});
        }
      }
      heading.textContent = "Marketplace plugins";
    }
    filter();
    options.onChange();
  }
  function renderResults(title: string, results: Map<string, MarketplaceResult>) {
    reviewed = new Set(results.keys());
    heading.textContent = title;
    search.value = "";
    showAll.hidden = false;
    for (const item of rows) {
      const result = results.get(item.entry.name);
      if (result) {
        item.setResult(result);
        if (results.size === 1 && result.preview && !result.published) {
          item.expand(true);
        }
      }
    }
    filter();
    panel.scrollIntoView({ block: "start" });
    heading.focus({ preventScroll: true });
  }
  search.addEventListener("input", filter);
  list.addEventListener("keydown", (event) => {
    const { key, altKey, ctrlKey, metaKey } = event;
    if (key !== "Tab" || altKey || ctrlKey || metaKey || event.defaultPrevented) {
      return;
    }
    // Only intercept an exit: the next row control would disappear during focusout.
    const editor = departingRow()?.activeEditor;
    if (editor && event.target === (event.shiftKey ? editor.displayName : editor.description)) {
      event.preventDefault();
      (all.disabled ? search : all).focus();
    }
  });
  panel.addEventListener("pointerdown", ({ button, isPrimary, pointerId }) => {
    if (!isPrimary || button !== 0 || heldRow) {
      return;
    }
    // Let the browser move focus normally without moving the pressed control before release.
    heldRow = departingRow()?.row;
    if (!heldRow) {
      return;
    }
    const press = new AbortController();
    function release(event: Event) {
      if (event instanceof PointerEvent && event.pointerId !== pointerId) {
        return;
      }
      press.abort();
      heldRow = undefined;
      // A change refreshes the rows on click. A canceled press has no change event.
      requestAnimationFrame(filter);
    }
    const capture = { capture: true, signal: press.signal };
    window.addEventListener("pointerup", release, capture);
    window.addEventListener("pointercancel", release, capture);
    window.addEventListener("blur", release, { signal: press.signal });
  });
  all.addEventListener("change", () => {
    for (const item of matchingRows().available) {
      item.include(all.checked);
    }
    invalidate();
  });
  filter();
  return {
    panel,
    search,
    get selectedCount() {
      return selectedRows().length;
    },
    selected: () => selectedRows().map((item) => item.selection()),
    renderResults,
  };
}
