import type { ChannelDirectoryResult } from "@openclaw-enterprise/contracts";
import type { ChannelDrawerContext } from "../channels/shared-ui.mjs";
import { requestFailure } from "../api-client.mjs";
import { button, element } from "../dom.mjs";
import { notIncluded } from "./access-reasons.mjs";
import { namedRefusal, namespacePath } from "./list.mjs";

type Candidate = ChannelDirectoryResult["candidates"][number];
type Lookup = { sourceId: string; context: { appId: string; tenantId: string; teamId: string } };

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NATIVE_TEAM = /^19:[^\s]{1,170}@thread\.(?:tacv2|skype)$/;

export function teamsReference(value: string) {
  const text = value.trim();
  if (GUID.test(text)) {
    return { groupId: text };
  }
  if (NATIVE_TEAM.test(text)) {
    return { nativeId: text };
  }
  try {
    const url = new URL(text);
    const nativeId = decodeURIComponent(
      /^\/l\/team\/([^/]+)\/conversations\/?$/.exec(url.pathname)?.[1] ?? "",
    );
    const groupId = url.searchParams.get("groupId");
    if (
      url.origin === "https://teams.microsoft.com" &&
      !url.username &&
      !url.password &&
      GUID.test(groupId ?? "") &&
      NATIVE_TEAM.test(nativeId)
    ) {
      return { nativeId, groupId };
    }
  } catch {
    // Exact native IDs remain usable without Graph consent or a Team link.
  }
  return null;
}

const LOOKUP_REASONS: Readonly<Record<string, string>> = {
  CHANNEL_DIRECTORY_MISSING_SCOPE:
    "Directory consent is missing. Reinstall the app in this Team with ChannelSettings.Read.Group and TeamMember.Read.Group, or enter exact IDs.",
  CHANNEL_DIRECTORY_CREDENTIALS_REJECTED:
    "Microsoft rejected the app credentials. Check the app, tenant and selected app password Credential Source.",
  CHANNEL_DIRECTORY_RATE_LIMITED: "Microsoft rate limited the directory. Try again shortly.",
  CHANNEL_DIRECTORY_INVALID_RESPONSE:
    "Check the Team reference. Microsoft returned an unexpected directory response.",
  CHANNEL_DIRECTORY_UNAVAILABLE: "Teams directory is unavailable. Try again or enter exact IDs.",
  // The Teams Driver refused the app, tenant or Team context before calling Microsoft.
  INVALID_REQUEST: "Check the app ID, tenant ID and Team reference, then search again.",
};

function lookupError(error: unknown) {
  const failure = requestFailure(error);
  const reason = failure.code === undefined ? undefined : LOOKUP_REASONS[failure.code];
  if (reason !== undefined) {
    return reason;
  }
  if (failure.status === 403) {
    // The API checks Source operate and the target Agent or Configuration grant, so show its
    // exact named denial when available.
    return (
      namedRefusal("Teams lookup", error) ??
      notIncluded(
        "looking up Teams members and channels with the selected app password Credential Source",
        "Credential Source operate on it",
      )
    );
  }
  if (failure.status === 501) {
    return "Teams directory lookup is unavailable. Ask your operator to configure the API channel directory proxy, or enter exact IDs.";
  }
  return "Teams directory is unavailable. Enter exact IDs or ask your operator to check directory egress.";
}

/** Names are transient; the regular Configuration save owns only exact selected IDs. */
export function createTeamsDirectoryField({
  context,
  control,
  label,
  kind,
  getLookup,
  onWorkspace,
}: {
  context: ChannelDrawerContext;
  control: HTMLInputElement;
  label: string;
  kind: "users" | "channels";
  getLookup(): Lookup | null;
  onWorkspace(id: string): boolean;
}) {
  const search = element("input", {
    id: `${control.id}-search`,
    className: "slack-directory-search",
    type: "text",
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": "false",
    "aria-controls": `${control.id}-results`,
    autocomplete: "off",
  });
  const results = element("div", {
    id: `${control.id}-results`,
    className: "slack-directory-results",
    role: "listbox",
    hidden: true,
    "aria-label": `${label} results`,
  });
  const status = element("p", { className: "hint", role: "status", "aria-live": "polite" });
  const selected = element("div", { className: "slack-directory-chips" });
  const more = button("Load more", () => lookup(false, nextCursor), {
    className: "button-secondary",
  });
  more.hidden = true;
  more.addEventListener("pointerdown", (event) => event.preventDefault());
  const field = element(
    "div",
    { className: "channel-field slack-directory-field teams-directory-field" },
    element("label", { for: search.id }, label),
    search,
    selected,
    results,
    more,
    status,
    element("label", { for: control.id }, `${label} — exact IDs`),
    control,
  );
  let active = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: AbortController | undefined;
  let nextCursor: string | undefined;
  let scope: string | undefined;
  let candidates: readonly Candidate[] = [];
  let names = new Map<string, Candidate>();
  const ids = () => [
    ...new Set(
      control.value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  const close = () => {
    results.hidden = true;
    search.setAttribute("aria-expanded", "false");
  };
  const renderNames = () => {
    selected.replaceChildren(
      ...ids().map((id) =>
        element(
          "span",
          { className: "slack-directory-chip", title: id },
          names.get(id)?.name ?? id,
        ),
      ),
    );
  };
  const current = (generation: number, key: string | undefined) =>
    control.isConnected &&
    context.isCurrent() &&
    active === generation &&
    JSON.stringify(getLookup()) === key;
  const choose = (candidate: Candidate) => {
    control.value = [...new Set([...ids(), candidate.id])].join(", ");
    names.set(candidate.id, candidate);
    renderNames();
    search.value = "";
    close();
    control.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const lookup = async (hydrate = false, cursor?: string) => {
    clearTimeout(timer);
    abort?.abort();
    const generation = ++active;
    const input = getLookup();
    const key = JSON.stringify(input);
    if (!control.isConnected || control.disabled || !input || (hydrate && !ids().length)) {
      return;
    }
    abort = new AbortController();
    status.textContent = "Loading Teams directory…";
    try {
      const page = (await context.request(
        `${namespacePath(context.namespaceId)}/channel-directory/lookup`,
        {
          method: "POST",
          readOnly: true,
          signal: abort.signal,
          body: {
            ...input,
            provider: "msteams",
            kind,
            ...(hydrate
              ? { ids: ids().slice(0, 20) }
              : { query: search.value.trim(), ...(cursor ? { cursor } : {}) }),
            ...(context.configurationId ? { configurationId: context.configurationId } : {}),
          },
        },
      )) as ChannelDirectoryResult;
      if (!current(generation, key)) {
        return;
      }
      if (onWorkspace(page.workspaceId) === false) {
        throw Object.assign(new Error("Mismatched Team identity"), {
          code: "CHANNEL_DIRECTORY_INVALID_RESPONSE",
        });
      }
      for (const candidate of page.candidates) {
        names.set(candidate.id, candidate);
      }
      renderNames();
      if (!hydrate) {
        candidates = cursor ? [...candidates, ...page.candidates] : page.candidates;
        results.replaceChildren(
          ...candidates.map((candidate) => {
            const option = element(
              "button",
              {
                type: "button",
                role: "option",
                className: "slack-directory-result",
                "aria-selected": String(ids().includes(candidate.id)),
              },
              candidate.name,
              element("small", {}, candidate.id),
            );
            // Safari blurs the search without focusing buttons; keep results until click.
            option.addEventListener("pointerdown", (event) => event.preventDefault());
            option.addEventListener("click", () => choose(candidate));
            return option;
          }),
        );
        results.hidden = false;
        search.setAttribute("aria-expanded", "true");
        nextCursor = page.nextCursor;
        more.hidden = !nextCursor;
      }
      if (hydrate) {
        status.textContent = "Names resolved for selected Team members and channels.";
      } else if (candidates.length) {
        status.textContent = "Select a result; only its exact ID will be saved.";
      } else if (page.complete) {
        status.textContent = "No matching results in this Team.";
      } else {
        status.textContent = "No matches in this page. Load more to continue.";
      }
    } catch (error) {
      if (!current(generation, key)) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      close();
      more.hidden = true;
      status.textContent = lookupError(error);
    }
  };
  const refresh = () => {
    clearTimeout(timer);
    abort?.abort();
    active += 1;
    close();
    more.hidden = true;
    nextCursor = undefined;
    const input = getLookup();
    const key = JSON.stringify(input);
    if (key !== scope) {
      scope = key;
      names = new Map<string, Candidate>();
      candidates = [];
      search.value = "";
    }
    search.disabled = !input || control.disabled;
    status.textContent = input
      ? "Search this Team, or enter comma-separated exact IDs below."
      : "Enter app and tenant IDs, select an app password Credential Source, and paste a Team link or group UUID to search. Exact IDs remain available.";
    renderNames();
    if (input && !control.disabled && ids().length) {
      timer = setTimeout(() => lookup(true), 300);
    }
  };
  search.addEventListener("input", () => {
    active += 1;
    abort?.abort();
    close();
    more.hidden = true;
    clearTimeout(timer);
    timer = setTimeout(() => lookup(), 300);
  });
  search.addEventListener("focus", () => {
    if (!search.disabled && results.hidden) {
      lookup();
    }
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      close();
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      results.querySelector("button")?.focus();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (candidates.length === 1 && !results.hidden) {
        choose(candidates[0]!);
      } else {
        lookup();
      }
    }
  });
  results.addEventListener("keydown", (event) => {
    const options = [...results.querySelectorAll("button")];
    const index = options.findIndex((option) => option === document.activeElement);
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      options[
        (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length
      ]?.focus();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      search.focus();
      close();
    }
  });
  field.addEventListener("focusout", (event) => {
    if (!(event.relatedTarget instanceof Node && field.contains(event.relatedTarget))) {
      clearTimeout(timer);
      abort?.abort();
      active += 1;
      close();
      more.hidden = true;
    }
  });
  control.addEventListener("input", renderNames);
  const directoryField = Object.assign(field, { refreshValue: refresh, refreshNames: refresh });
  queueMicrotask(refresh);
  return directoryField;
}
