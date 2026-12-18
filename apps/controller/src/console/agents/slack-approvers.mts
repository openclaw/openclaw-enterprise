import type { PluginApprovers } from "@openclaw-enterprise/contracts";
import { element } from "../dom.mjs";
import { createChannelDirectoryField, type ChannelDirectoryContext } from "./channel-directory.mjs";
import { SLACK_DIRECTORY } from "./slack-directory-provider.mjs";

export function createSlackApproverField({
  context,
  label,
  getSourceId,
  agentId,
  getValue,
  onChange,
  inheritedLabel,
  allowInherit = true,
  lazyNames = false,
  directorySetup = null,
  onDirectoryVisibilityChange,
}: {
  context: ChannelDirectoryContext;
  label: string;
  getSourceId(): string | null | undefined;
  agentId?: string;
  getValue(): PluginApprovers | undefined;
  onChange(approvers: PluginApprovers | undefined): void;
  inheritedLabel?: string;
  allowInherit?: boolean;
  lazyNames?: boolean;
  directorySetup?: HTMLElement | null;
  onDirectoryVisibilityChange?(visible: boolean): void;
}) {
  const inheritedCopy =
    inheritedLabel === undefined
      ? {
          label: "Use OpenClaw routing",
          hint: "No default approver list is set.",
          chosenHint: "No Slack users selected. OpenClaw routing will apply.",
        }
      : {
          label: inheritedLabel,
          hint: `${inheritedLabel}. No approver list is set at this level.`,
          chosenHint: "Select people to replace the inherited approvers.",
        };
  const id = `slack-approvers-${crypto.randomUUID()}`;
  const helper = element("p", { className: "hint", id: `${id}-hint` });
  const select = element(
    "select",
    { "aria-label": `${label} mode`, "aria-describedby": helper.id },
    ...(allowInherit ? [element("option", { value: "inherit" }, inheritedCopy.label)] : []),
    element("option", { value: "none" }, "No Slack approvers"),
    element("option", { value: "chosen" }, "Selected Slack users"),
  );
  const control = element("input", {
    id,
    type: "hidden",
  });
  const picker = createChannelDirectoryField({
    context,
    provider: SLACK_DIRECTORY,
    kind: "users",
    control,
    label: `${label} people`,
    lookupInput: () => {
      const sourceId = getSourceId();
      return sourceId ? { sourceId } : null;
    },
    agentId,
    qualifyUsers: true,
    lazyNames,
  });
  control.addEventListener("input", () => {
    const other = (getValue() ?? []).filter((entry) => entry.channel !== "slack");
    const slack = control.value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => ({ channel: "slack", id }));
    onChange([...other, ...slack]);
    render();
  });
  select.addEventListener("change", () => {
    if (select.value === "inherit") {
      onChange(undefined);
    } else if (select.value === "none") {
      onChange((getValue() ?? []).filter((entry) => entry.channel !== "slack"));
    }
    render();
    picker.refreshValue();
  });
  function render() {
    const current = getValue();
    const slack = current?.filter((entry) => entry.channel === "slack") ?? [];
    const otherCount = (current?.length ?? 0) - slack.length;
    control.value = slack.map((entry) => entry.id).join(", ");
    helper.textContent =
      current === undefined
        ? select.value === "chosen"
          ? inheritedCopy.chosenHint
          : inheritedCopy.hint
        : select.value === "none"
          ? `No Slack user can approve.${otherCount ? ` ${otherCount} other channel entries are preserved.` : ""}`
          : current.length === 0
            ? "No Slack user can approve until people are selected."
            : `${slack.length} Slack approver${slack.length === 1 ? "" : "s"} selected.${otherCount ? ` ${otherCount} other channel entries are preserved.` : ""}`;
    picker.hidden = select.value !== "chosen";
    if (directorySetup) {
      directorySetup.hidden = picker.hidden;
    }
    onDirectoryVisibilityChange?.(!picker.hidden);
  }
  function refresh() {
    const current = getValue();
    select.value =
      current === undefined
        ? "inherit"
        : current.some((entry) => entry.channel === "slack") || select.value === "chosen"
          ? "chosen"
          : "none";
    render();
    picker.refreshValue();
  }
  const caption = document.createTextNode(label);
  const modeLabel = element("label");
  modeLabel.append(caption, select);
  const field = element(
    "div",
    { className: "slack-approver-field" },
    modeLabel,
    helper,
    directorySetup,
    picker,
  );
  refresh();
  return Object.assign(field, {
    isCurrent: picker.isCurrent,
    setLabel(value: string) {
      if (caption.data === value) {
        return;
      }
      caption.data = value;
      select.setAttribute("aria-label", `${value} mode`);
      picker.setLabel(`${value} people`);
    },
    refreshValue: refresh,
    refreshDirectory: picker.refreshValue,
    refreshNames() {
      render();
      picker.refreshNames();
    },
    pauseNames: picker.pauseNames,
  });
}
