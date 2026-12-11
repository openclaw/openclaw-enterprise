import type { PluginMarketplaceListing } from "@openclaw-enterprise/contracts";
import { element, field } from "./dom.mjs";

export type MarketplaceEntry = PluginMarketplaceListing["entries"][number];

export function marketplacePicker(
  listing: PluginMarketplaceListing,
  onChange: (entries: MarketplaceEntry[]) => void,
) {
  const search = element("input", { type: "search", placeholder: "Search marketplace" });
  const searchField = field({
    label: "Search marketplace",
    control: search,
    className: "marketplace-search",
  });
  searchField.querySelector("label")!.className = "visually-hidden";
  const all = element("input", { type: "checkbox" });
  const label = element("span");
  const count = element("span", { className: "hint", role: "status" });
  const empty = element("p", { className: "hint", hidden: true }, "No matching plugins");
  const list = element("div", { className: "marketplace-entries" }, empty);
  const rows = listing.entries.map((entry) => {
    const check = element("input", {
      type: "checkbox",
      disabled: !entry.available,
      "aria-label": entry.name,
    });
    const hint = element(
      "span",
      { className: "hint" },
      entry.available ? entry.description : (entry.unavailableReason ?? "Unavailable"),
    );
    const row = element("label", {}, check, element("span", {}, entry.name, hint));
    list.append(row);
    return { entry, check, row, hint };
  });
  const panel = element(
    "fieldset",
    { className: "marketplace-picker" },
    element("legend", {}, "Marketplace plugins"),
    searchField,
    element("div", { className: "marketplace-count" }, element("label", {}, all, label), count),
    list,
    listing.standalone
      ? element(
          "p",
          { className: "hint" },
          "Leave all entries unchecked to preview the root plugin.",
        )
      : null,
  );
  const visible = () => rows.filter(({ row, check }) => !row.hidden && !check.disabled);
  function update(notify: boolean) {
    const selected = rows.filter(({ check }) => check.checked);
    const shown = visible();
    const checked = shown.filter(({ check }) => check.checked).length;
    all.disabled = !shown.length;
    all.checked = checked > 0 && checked === shown.length;
    all.indeterminate = checked > 0 && checked < shown.length;
    count.textContent = selected.length + " selected";
    if (notify) {
      onChange(selected.map(({ entry }) => entry));
    }
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    for (const { row, entry } of rows) {
      row.hidden = ![entry.name, entry.description].some((s) => s?.toLowerCase().includes(query));
    }
    empty.hidden = rows.some(({ row }) => !row.hidden);
    label.textContent = query ? "Select all matching" : "Select all available";
    update(false);
  }
  search.addEventListener("input", filter);
  list.addEventListener("change", () => update(true));
  all.addEventListener("change", () => {
    for (const { check } of visible()) {
      check.checked = all.checked;
    }
    update(true);
  });
  filter();
  return {
    panel,
    search,
    markPublished(names: Set<string>) {
      for (const { check, entry, hint } of rows) {
        if (names.has(entry.name)) {
          check.checked = false;
          check.disabled = true;
          hint.textContent = "Published";
        }
      }
      update(true);
    },
  };
}
