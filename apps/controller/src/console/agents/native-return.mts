import { element } from "../dom.mjs";
import type { AgentAccessContext } from "./credential-access.mjs";
import { renderNativeAdminAccess } from "./native-admin.mjs";

type NativeReturnContext = Omit<AgentAccessContext, "namespaceId"> &
  Parameters<typeof renderNativeAdminAccess>[0];

// A caller who may open only this Agent's browser UI cannot read its Namespace, so its Console
// page is unavailable. This offers the launch alone; it grants no read access and opens nothing
// until the caller chooses it.
export function renderNativeReturnAccess(
  context: NativeReturnContext,
  agentPath: string,
  view: HTMLElement,
  showUnavailable: () => void,
) {
  // The panel is mounted first: a cached refusal settles before this returns.
  const panel = element(
    "section",
    { className: "state-panel" },
    element("h2", {}, "Open this Agent"),
    element(
      "p",
      {},
      "Your access lets you open this Agent’s browser UI. It does not include its Console page.",
    ),
  );
  view.replaceChildren(panel);
  const access = renderNativeAdminAccess(context, agentPath, undefined, {
    versionLabel: () => "current version",
    recovery: () => null,
    configurationEditable: () => false,
    // A caller the API refuses, on any read including Refresh access, or an Agent without
    // browser access, gets the Namespace refusal.
    settled: (visible) => {
      if (!visible && context.isCurrent()) {
        showUnavailable();
      }
    },
  });
  panel.append(access.launch, access.unavailable, access.section);
}
