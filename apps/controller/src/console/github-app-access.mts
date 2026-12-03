import type {
  GitHubAppClient,
  GitHubAppInstallation,
  GitHubDiscoveredRepository,
  GitHubNamespaceAccess,
  GitHubRepositoryChange,
  GitHubRepositoryLimit,
  Namespace,
} from "@openclaw-enterprise/contracts";
import { INSTALLATION_ADMINISTRATION, requestFailure } from "./api-client.mjs";
import { sameValue } from "./carry.mjs";
import { button, element, field, setStatusTone } from "./dom.mjs";
import type { ConsolePageContext } from "./page-context.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
type Installations = {
  version: string;
  approved: GitHubAppInstallation[];
  installations?: GitHubAppInstallation[];
};
type Repositories = {
  version: string;
  installation: GitHubAppInstallation;
  repositories?: GitHubDiscoveredRepository[];
  limits: GitHubRepositoryLimit[];
};
const hint = (text: string) => element("p", { className: "hint" }, text);
const option = (value: string, label: string) => element("option", { value }, label);
const permissions = (item: GitHubAppInstallation) =>
  Object.entries(item.permissions)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([permission, level]) => permission.replaceAll("_", " ") + " " + level)
    .join(", ") || "None";

export function installationChoices(
  available: readonly GitHubAppInstallation[] | undefined,
  approved: readonly GitHubAppInstallation[] = [],
  fixedUrls?: readonly string[],
) {
  const list = element("div", { className: "github-list" });
  const saved = new Map(approved.map((item) => [item.installationId, item]));
  const selections = new Map(saved);
  const current = new Map(available?.map((item) => [item.installationId, item]));
  for (const [id, item] of new Map([...current, ...saved])) {
    const fresh = current.get(id);
    const shown = fresh ?? item;
    const prior = saved.get(id);
    const outside = fixedUrls && !fixedUrls.includes(shown.tokenUrl);
    const changed = prior && fresh && !sameValue(prior, fresh);
    const selectable = !!fresh && !shown.suspended && !outside;
    let status = available ? "No longer listed" : "Saved only";
    if (fresh) {
      status = shown.suspended ? "Suspended" : "Active";
    }
    const input = element("input", {
      type: "checkbox",
      checked: !!prior,
      disabled: !prior && !selectable,
      "aria-label": shown.accountLogin + " installation " + id,
    });
    const update = element("input", { type: "checkbox", disabled: !selectable });
    const review = changed
      ? element(
          "label",
          { className: "github-check" },
          update,
          "Approve the new details. The saved approval is for " +
            prior.accountLogin +
            " (" +
            prior.accountId +
            ") with " +
            permissions(prior) +
            ".",
        )
      : null;
    function select() {
      update.disabled = !input.checked || !selectable;
      if (input.checked) {
        selections.set(id, prior && !update.checked ? prior : shown);
      } else {
        selections.delete(id);
      }
    }
    input.addEventListener("change", select);
    update.addEventListener("change", select);
    list.append(
      element(
        "div",
        { className: "github-item" },
        element(
          "label",
          { className: "github-check" },
          input,
          element("strong", {}, shown.accountLogin),
          " · " + shown.accountType + " · " + status,
        ),
        hint("Account " + shown.accountId + " · GitHub installation " + id),
        hint("Permissions · " + permissions(shown)),
        element("code", {}, shown.tokenUrl),
        outside ? hint("Register a separate OpenShell Client to use this URL.") : null,
        review,
      ),
    );
  }
  return { list, selected: () => [...selections.values()] };
}

export function openGitHubAccess(
  context: Context,
  parent: HTMLElement,
  client: GitHubAppClient,
  namespaces: readonly Namespace[],
  openshell: boolean,
  refresh: () => void,
  registered = false,
) {
  const path = "/credential-clients/" + encodeURIComponent(client.id) + "/github-app/installations";
  const title = element("h2", { tabindex: "-1" }, "GitHub repository access");
  const content = element("fieldset", { className: "connection-template-fields" });
  const status = element("p", { className: "hint", role: "status", tabindex: "-1" });
  const body = element("div", { className: "dialog-body" }, status, content);
  const close = button("Close", () => dialog.close());
  const actions = element("div", { className: "dialog-actions" }, close);
  const dialog = element(
    "dialog",
    {
      className: "dialog dialog--framed connection-template-dialog github-access",
      "aria-label": "GitHub repository access",
    },
    element("header", { className: "dialog-header" }, title, element("p", {}, client.displayName)),
    body,
    actions,
  );
  let approved = client.installations ?? [];
  let pending = false;
  let generation = 0;
  const current = () => dialog.open && context.isCurrent();
  function show(heading: string, message = "", ...controls: HTMLElement[]) {
    title.textContent = heading;
    status.textContent = message;
    setStatusTone(status, null);
    content.replaceChildren();
    actions.replaceChildren(...controls, close);
    body.scrollTop = 0;
    title.focus();
  }
  function home(message = "") {
    generation++;
    show("GitHub installations", message);
    content.append(
      element(
        "p",
        {},
        approved.length
          ? "Choose an approved account to manage its repositories."
          : "This Client has no approved GitHub installations.",
      ),
      ...approved.map((item) =>
        button(
          item.accountLogin + " · Installation " + item.installationId,
          () => void load(item),
          { className: "github-account" },
        ),
      ),
      button("Review installations", () => void load(), { tone: "secondary" }),
    );
  }
  async function load(item?: GitHubAppInstallation, readSaved = false, message = "") {
    const request = ++generation;
    const url = item
      ? path + "/" + encodeURIComponent(item.installationId) + "/repositories"
      : path;
    const back = button("All installations", () => home());
    show(
      item ? item.accountLogin + " repositories" : "Review installations",
      readSaved ? "Loading saved access…" : "Checking GitHub…",
      back,
    );
    try {
      const data = (await context.request(url + (readSaved ? "?savedOnly=true" : ""), {
        ...INSTALLATION_ADMINISTRATION,
        expectedStatus: 200,
      })) as Installations | Repositories;
      if (!current() || request !== generation) {
        return;
      }
      status.textContent = message;
      const savedOnly = "limits" in data ? !data.repositories : !data.installations;
      if (savedOnly) {
        content.append(
          hint(
            "GitHub was not checked. You can reduce or remove saved access. Check GitHub again before granting access.",
          ),
        );
      }
      if ("limits" in data) {
        repositoryEditor(
          content,
          actions,
          back,
          data,
          () => void load(item, !savedOnly),
          namespaces.filter((ns) => !client.namespaceId || client.namespaceId === ns.id),
          (change) =>
            void save(
              url,
              { version: data.version, changes: [change] },
              () => void load(item, savedOnly, "Saved access for " + change.repository + "."),
            ),
        );
      } else {
        const choices = installationChoices(
          data.installations,
          data.approved,
          openshell ? client.allowedTokenUrls : undefined,
        );
        content.append(
          element(
            "p",
            {},
            "Only checked installations stay approved. Removing one blocks new access. Deployed access can continue until withdrawal completes.",
          ),
        );
        if (openshell) {
          content.append(
            hint(
              "OpenShell keeps the original token URLs. Register another Client for a new URL. To remove a URL from OpenShell, move remaining users and retire the old Client.",
            ),
          );
        }
        content.append(choices.list);
        if (!choices.list.childElementCount) {
          content.append(
            hint(
              data.installations
                ? "No GitHub installations found."
                : "No installations are approved.",
            ),
          );
        }
        actions.append(
          button(
            "Save installations",
            () =>
              void save(
                url,
                { version: data.version, installations: choices.selected() },
                (result) => {
                  approved = (result as GitHubAppClient).installations ?? [];
                  home("Saved the approved installations.");
                },
              ),
            { tone: "primary" },
          ),
        );
      }
    } catch (cause) {
      if (!current() || request !== generation) {
        return;
      }
      const failure = requestFailure(cause);
      setStatusTone(status, "danger");
      status.textContent =
        failure.serverMessage ||
        "Could not load the complete list. Check your access and try again.";
      if (openshell && !readSaved) {
        content.append(
          hint(
            "Stored-key discovery requires Gateway-wide RevealSecret. Review operator access before enabling it.",
          ),
        );
      }
      content.append(button("Retry", () => void load(item, readSaved)));
      if (!readSaved && failure.status !== 403) {
        content.append(button("Review saved access", () => void load(item, true)));
      }
    }
  }
  async function save(url: string, body: unknown, done: (result: unknown) => void) {
    if (pending) {
      return;
    }
    pending = content.disabled = true;
    for (const action of actions.querySelectorAll("button")) {
      action.disabled = true;
    }
    status.textContent = "Saving access…";
    setStatusTone(status, null);
    let result: unknown;
    try {
      result = await context.request(url, {
        ...INSTALLATION_ADMINISTRATION,
        method: "PUT",
        expectedStatus: 200,
        body,
      });
    } catch (cause) {
      const failure = requestFailure(cause);
      setStatusTone(status, "danger");
      status.textContent =
        (failure.serverMessage || "Could not confirm the change.") +
        " Reopen the list to check saved access before trying again.";
      status.focus();
      return;
    } finally {
      pending = content.disabled = false;
      for (const action of actions.querySelectorAll("button")) {
        action.disabled = false;
      }
    }
    if (current()) {
      done(result);
    }
  }
  dialog.addEventListener("cancel", (event) => {
    if (pending) {
      event.preventDefault();
    }
  });
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      if (context.isCurrent()) {
        refresh();
      }
    },
    { once: true },
  );
  parent.append(dialog);
  dialog.showModal();
  const message = registered
    ? "Client registered. Set an Installation limit and assign a Namespace before configuring an Agent."
    : "";
  if (approved.length === 1) {
    void load(approved[0], false, message);
  } else {
    home(message);
  }
}

// Edit one repository at a time. Other repositories, including names outside a search,
// never enter a replacement request.
function repositoryEditor(
  content: HTMLFieldSetElement,
  actions: HTMLElement,
  back: HTMLButtonElement,
  data: Repositories,
  switchView: () => void,
  namespaces: readonly Namespace[],
  save: (change: GitHubRepositoryChange) => void,
) {
  const saved = new Map(data.limits.map((item) => [item.repositoryId, item]));
  const savedOnly = data.repositories === undefined;
  const available = new Map(data.repositories?.map((item) => [item.repositoryId, item]));
  const all = new Map<string, GitHubDiscoveredRepository>([...saved, ...available]);
  const search = element("input", {
    type: "search",
    placeholder: "Search by owner or repository",
    autocomplete: "off",
  });
  const list = element("div", { className: "github-list" });
  const browser = element(
    "div",
    {},
    all.size > 5 ? field({ label: "Find a repository", control: search }) : null,
    list,
    button(savedOnly ? "Check GitHub again" : "Review saved access", switchView, { tone: "link" }),
  );
  const editor = element("div", { hidden: true });
  let count = 20;
  function results() {
    const query = search.value.trim().toLowerCase();
    const matches = [...all.values()].filter((item) =>
      item.repository.toLowerCase().includes(query),
    );
    list.replaceChildren(
      ...matches.slice(0, count).map((item) => {
        const limit = saved.get(item.repositoryId);
        const label = limit
          ? (limit.access === "write" ? "Write" : "Read") +
            " limit · " +
            limit.namespaces.length +
            " assigned"
          : "No access";
        const missing = savedOnly ? " · Saved only" : " · No longer listed";
        const row = button(
          element(
            "span",
            {},
            element("strong", {}, item.repository),
            element(
              "span",
              { className: "hint" },
              label + (available.has(item.repositoryId) ? "" : missing),
            ),
          ),
          () => edit(item, row),
          { className: "github-repository" },
        );
        return row;
      }),
    );
    if (!matches.length) {
      const empty = savedOnly
        ? "No repository limits are saved."
        : "No repositories are available.";
      list.append(hint(all.size ? "No matching repositories." : empty));
    }
    if (matches.length > count) {
      list.append(
        button("Show more", () => {
          count += 20;
          results();
          list.querySelectorAll("button")[count - 20]?.focus();
        }),
      );
    }
  }
  search.addEventListener("input", () => {
    count = 20;
    results();
  });
  results();
  content.append(browser, editor);
  function edit(item: GitHubDiscoveredRepository, row: HTMLButtonElement) {
    const previous = saved.get(item.repositoryId);
    const offline = !available.has(item.repositoryId);
    const permissions = data.installation.permissions;
    const canAssign =
      !offline && (permissions.contents === "read" || permissions.contents === "write");
    const limit = element(
      "select",
      {},
      option("none", "No access"),
      option("read", "Read"),
      !offline || previous?.access === "write" ? option("write", "Write") : null,
    );
    limit.value = previous?.access ?? "none";
    const assignments = element("div", { className: "github-list" });
    const prior = new Map(previous?.namespaces.map((entry) => [entry.namespaceId, entry]));
    const rows = new Map<string, { level: HTMLSelectElement; publish: HTMLInputElement }>();
    const add = element("select", {}, option("", "Choose a Namespace"));
    const addField = field({ label: "Assign a Namespace", control: add });
    const warning = element("p", { className: "github-notice" });
    const changedName = !!previous && previous.repository !== item.repository;
    const confirmName = element("input", { type: "checkbox" });
    const cancel = button("Back to repositories", () => {
      editor.hidden = true;
      editor.replaceChildren();
      browser.hidden = back.hidden = false;
      cancel.remove();
      submit.remove();
      row.focus();
    });
    function change(): GitHubRepositoryChange {
      const access = limit.value === "write" ? "write" : limit.value === "read" ? "read" : "none";
      const selected: GitHubNamespaceAccess[] = [];
      for (const [namespaceId, { level, publish }] of rows) {
        if (access === "none" || level.value === "none") {
          continue;
        }
        selected.push({
          namespaceId,
          access: level.value === "write" ? "write" : "read",
          ...(publish.checked &&
            !publish.disabled && { apiLimits: { pull_requests: "write" as const } }),
        });
      }
      return {
        repositoryId: item.repositoryId,
        repository: access === "none" && previous ? previous.repository : item.repository,
        access,
        namespaces: selected,
      };
    }
    const submit = button("Save repository access", () => save(change()), { tone: "primary" });
    function update() {
      const denied = limit.value === "none";
      for (const { level, publish } of rows.values()) {
        level.disabled = denied;
        const write = level.querySelector<HTMLOptionElement>('option[value="write"]');
        if (write) {
          write.disabled = limit.value !== "write";
        }
        if (limit.value === "read" && level.value === "write") {
          level.value = "read";
        }
        publish.disabled = denied || level.value !== "write";
        if (publish.disabled) {
          publish.checked = false;
        }
      }
      addField.hidden = denied || !canAssign || add.options.length < 2;
      warning.hidden = !previous;
      warning.textContent = denied
        ? "Removing this Installation limit removes all Namespace assignments for this repository across every Client. Deployed access can continue until withdrawal completes."
        : "Reducing the Installation limit affects every Client. Reducing a Namespace grant affects this Client. Deployed access can continue until withdrawal completes.";
      submit.disabled = (!previous && denied) || (changedName && !denied && !confirmName.checked);
    }
    function addRow(id: string) {
      const savedAccess = prior.get(id);
      const namespace = namespaces.find((ns) => ns.id === id);
      const name = namespace?.name ?? id;
      const canWrite =
        canAssign && namespace?.status === "ready" && permissions.contents === "write";
      const level = element(
        "select",
        {},
        option("none", "No access"),
        option("read", "Read"),
        canWrite || savedAccess?.access === "write" ? option("write", "Write") : null,
      );
      level.value = savedAccess?.access ?? "none";
      const hadPublication = savedAccess?.apiLimits?.pull_requests === "write";
      const publish = element("input", { type: "checkbox", checked: hadPublication });
      const canPublish = hadPublication || (canWrite && permissions.pull_requests === "write");
      rows.set(id, { level, publish });
      assignments.append(
        element(
          "div",
          { className: "github-item" },
          field({ label: name, control: level }),
          canPublish
            ? element(
                "label",
                { className: "github-check" },
                publish,
                "Allow creating pull requests with Write access",
              )
            : null,
        ),
      );
      level.addEventListener("change", update);
      add.querySelector(`option[value="${CSS.escape(id)}"]`)?.remove();
      update();
      return level;
    }
    const availableNamespaces = namespaces.filter((ns) => ns.status === "ready");
    for (const ns of availableNamespaces) {
      add.append(option(ns.id, ns.name));
    }
    for (const id of prior.keys()) {
      addRow(id);
    }
    if (canAssign && !prior.size && availableNamespaces.length === 1) {
      addRow(availableNamespaces[0]!.id);
    }
    add.addEventListener("change", () => {
      if (add.value) {
        addRow(add.value).focus();
      }
    });
    limit.addEventListener("change", update);
    confirmName.addEventListener("change", update);
    editor.replaceChildren(
      element(
        "div",
        {},
        element("h3", {}, item.repository),
        hint("GitHub repository " + item.repositoryId),
        offline ? hint("GitHub access is unverified. You can only reduce saved access.") : null,
        changedName
          ? element(
              "label",
              { className: "github-check" },
              confirmName,
              "I reviewed the change from " +
                previous.repository +
                " to " +
                item.repository +
                ". Saving the new path removes assignments through other Clients and installations.",
            )
          : null,
        field({
          label: "Installation limit",
          control: limit,
          help: "This is the maximum Git access for every Client. Write includes Read.",
        }),
        element("h3", {}, "Namespace access"),
        !offline && !canAssign
          ? hint(
              "This GitHub installation needs Contents permission before you can assign a Namespace.",
            )
          : null,
        hint(
          "Choose which Namespaces can use this repository through this Client and GitHub installation. Agents still need their own selection.",
        ),
        assignments,
        addField,
        warning,
      ),
    );
    browser.hidden = back.hidden = true;
    editor.hidden = false;
    actions.append(cancel, submit);
    update();
    limit.focus();
  }
}
