import { element } from "../dom.mjs";
import { renderNativeAdminAccess } from "./native-admin.mjs";

// Browser access is independent of both Namespace and Agent read. Only the status
// response can offer a launch, and opening it still requires a separate user action.
export function renderNativeReturnAccess(
  context: Parameters<typeof renderNativeAdminAccess>[0],
  agentPath: string,
  view: HTMLElement,
  showUnavailable: () => void,
) {
  // The panel is mounted first: a cached refusal settles before this returns.
  const panel = element(
    "section",
    { className: "state-panel" },
    element("h2", {}, "Open this Agent"),
    element("p", {}, "You cannot view this Agent’s details. Browser access is checked separately."),
  );
  view.replaceChildren(panel);
  const access = renderNativeAdminAccess(context, agentPath, undefined, {
    versionLabel: () => "current version",
    recovery: () => null,
    configurationEditable: () => false,
    // A refusal, including on Refresh access, restores the original page denial.
    settled: (visible) => {
      if (!visible && context.isCurrent()) {
        showUnavailable();
      }
    },
  });
  panel.append(access.launch, access.unavailable, access.section);
}
