import type {
  GitHubAppClient,
  GitHubAppInstallation,
  GitHubDiscoveredRepository,
  GitHubNamespaceAccess,
  GitHubRepositoryChange,
  GitHubRepositoryLimit,
  Namespace,
} from "@openclaw-enterprise/contracts";
import { INSTALLATION_ADMINISTRATION, requestFailure, responseFields } from "./api-client.mjs";
import { sameValue } from "./carry.mjs";
import { button, element, field, setStatusTone } from "./dom.mjs";
import type { ConsolePageContext } from "./page-context.mjs";

type Context = Pick<ConsolePageContext, "request" | "isCurrent">;
export type GitHubDiscovery = {
  requiresSecretReveal: boolean;
  fixedTokenUrlLimit?: number;
};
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
        outside ? hint("Register a separate Client to use this URL.") : null,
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
  discovery: GitHubDiscovery | undefined,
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
          status,
          back,
          data,
          () => void load(item, !savedOnly),
          namespaces,
          client.namespaceId,
          (body, done) => void save(url, body, done),
        );
      } else {
        const fixedUrls =
          discovery?.fixedTokenUrlLimit !== undefined ? client.allowedTokenUrls : undefined;
        const choices = installationChoices(data.installations, data.approved, fixedUrls);
        content.append(
          element(
            "p",
            {},
            "Only checked installations stay approved. Removing one blocks new access. Deployed access can continue until withdrawal completes.",
          ),
        );
        if (fixedUrls) {
          content.append(
            hint(
              "This Client keeps its original token URLs. Register another Client for a new URL. To remove a URL, move remaining users and retire the old Client.",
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
      if (discovery?.requiresSecretReveal && !readSaved) {
        content.append(
          hint(
            "Before enabling RevealSecret, review operator access. The setting lets authorized operators read Workspace Secrets across the entire OpenShell Gateway.",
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
    try {
      const result = await context.request(url, {
        ...INSTALLATION_ADMINISTRATION,
        method: "PUT",
        expectedStatus: 200,
        body,
      });
      if (current()) {
        done(result);
      }
    } catch (cause) {
      const failure = requestFailure(cause);
      setStatusTone(status, "danger");
      status.textContent =
        (failure.serverMessage || "Could not confirm the change.") +
        " Reopen the list to check saved access before trying again.";
      status.focus();
    } finally {
      pending = content.disabled = false;
      for (const action of actions.querySelectorAll("button")) {
        action.disabled = false;
      }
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
    ? "Client registered. Choose a repository to set Namespace access."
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
  status: HTMLElement,
  back: HTMLButtonElement,
  data: Repositories,
  switchView: () => void,
  namespaces: readonly Namespace[],
  fixedNamespaceId: string | undefined,
  save: (
    body: { version: string; changes: GitHubRepositoryChange[] },
    done: (result: unknown) => void,
  ) => void,
) {
  let version = data.version;
  const limits = new Map(data.limits.map((item) => [item.repositoryId, item]));
  const saved = data.limits.filter((item) => item.namespaces.length);
  const savedOnly = data.repositories === undefined;
  const available = new Map(data.repositories?.map((item) => [item.repositoryId, item]));
  const all = new Map<string, GitHubDiscoveredRepository>(
    [...saved, ...available.values()].map((item) => [item.repositoryId, item]),
  );
  const namespace = (id: string) => namespaces.find((ns) => ns.id === id);
  function summary(grants: readonly GitHubNamespaceAccess[]) {
    const grant = grants[0];
    if (!grant) {
      return "No access";
    }
    if (grants.length > 1) {
      return grants.length + " Namespaces";
    }
    return (
      (namespace(grant.namespaceId)?.name ?? grant.namespaceId) +
      " · " +
      (grant.access === "read" ? "Read" : "Write") +
      (grant.apiLimits?.pull_requests === "write" ? " and pull request creation" : "") +
      (grant.apiLimits?.actions === "read" ? " and Actions job logs" : "")
    );
  }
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
        const label = summary(limits.get(item.repositoryId)?.namespaces ?? []);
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
        ? "No Namespace access is saved for this account."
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
    status.textContent = "";
    const previous = limits.get(item.repositoryId);
    const offline = !available.has(item.repositoryId);
    const permissions = data.installation.permissions;
    const cap = previous?.installationLimit;
    const canAssign =
      !offline &&
      cap !== "none" &&
      (permissions.contents === "read" || permissions.contents === "write");
    const assignments = element("div", { className: "github-list" });
    const prior = new Map(previous?.namespaces.map((entry) => [entry.namespaceId, entry]));
    const canGrantLogs =
      canAssign && (permissions.actions === "read" || permissions.actions === "write");
    const savedLogs = previous?.namespaces.some((entry) => entry.apiLimits?.actions === "read");
    const rows = new Map<
      string,
      { level: HTMLSelectElement; publish: HTMLInputElement; logs: HTMLInputElement }
    >();
    const add = element("select", {}, option("", "Choose a Namespace"));
    const addField = field({ label: "Assign a Namespace", control: add });
    const changedName = !!previous?.namespaces.length && previous.repository !== item.repository;
    const confirmName = element("input", { type: "checkbox" });
    function showList() {
      editor.hidden = true;
      editor.replaceChildren();
      browser.hidden = back.hidden = false;
      cancel.remove();
      submit.remove();
    }
    const cancel = button("Back to repositories", () => {
      showList();
      row.focus();
    });
    function change(): GitHubRepositoryChange {
      const selected: GitHubNamespaceAccess[] = [];
      for (const [namespaceId, { level, publish, logs }] of rows) {
        if (level.value === "none") {
          continue;
        }
        const apiLimits = {
          ...(level.value === "write" && publish.checked && { pull_requests: "write" as const }),
          ...(logs.checked && { actions: "read" as const }),
        };
        selected.push({
          namespaceId,
          access: level.value === "write" ? "write" : "read",
          ...(Object.keys(apiLimits).length > 0 && { apiLimits }),
        });
      }
      return {
        repositoryId: item.repositoryId,
        repository: !selected.length && previous ? previous.repository : item.repository,
        namespaces: selected,
      };
    }
    function submitChange() {
      const next = change();
      save({ version, changes: [next] }, (result) => {
        const updated = responseFields(result).version;
        if (typeof updated !== "string" || !updated || updated === version) {
          throw new Error("Missing updated repository policy version.");
        }
        version = updated;
        // OCC accepts the exact Namespace grants or rejects the save. The independent
        // Installation limit still applies, even when the last grant is removed.
        limits.set(item.repositoryId, { ...previous, ...next });
        if (offline && !next.namespaces.length) {
          all.delete(item.repositoryId);
        }
        showList();
        results();
        status.textContent = "Saved access for " + next.repository + ".";
        status.focus();
      });
    }
    const submit = button("Save repository access", submitChange, { tone: "primary" });
    function update() {
      addField.hidden = !canAssign || add.options.length < 2;
      const next = change().namespaces;
      submit.disabled =
        changedName && next.length
          ? !confirmName.checked
          : sameValue(next, previous?.namespaces ?? []);
    }
    function addRow(id: string) {
      const savedAccess = prior.get(id);
      const ns = namespace(id);
      const name = ns?.name ?? id;
      const canRead = canAssign && ns?.status === "ready";
      const canWrite = canRead && cap !== "read" && permissions.contents === "write";
      const level = element(
        "select",
        { disabled: !canRead && !savedAccess },
        option("none", "No access"),
        canRead || savedAccess ? option("read", "Read") : null,
        canWrite || savedAccess?.access === "write" ? option("write", "Write") : null,
      );
      level.value = savedAccess?.access ?? "none";
      const hadPublication = savedAccess?.apiLimits?.pull_requests === "write";
      const publish = element("input", { type: "checkbox", checked: hadPublication });
      const canPublish = hadPublication || (canWrite && permissions.pull_requests === "write");
      const hadLogs = savedAccess?.apiLimits?.actions === "read";
      const logs = element("input", { type: "checkbox", checked: hadLogs });
      const canReadLogs = hadLogs || (canRead && canGrantLogs);
      const logsField = element(
        "label",
        { className: "github-check", hidden: level.value === "none" },
        logs,
        "Allow reading Actions job logs for " + name,
      );
      rows.set(id, { level, publish, logs });
      const publishField = element(
        "label",
        { className: "github-check", hidden: level.value !== "write" },
        publish,
        "Allow creating pull requests for " + name,
      );
      assignments.append(
        element(
          "div",
          { className: fixedNamespaceId ? "" : "github-item" },
          field({ label: name, control: level }),
          canPublish ? publishField : null,
          canReadLogs ? logsField : null,
        ),
      );
      level.addEventListener("change", () => {
        logsField.hidden = level.value === "none";
        if (logsField.hidden) {
          logs.checked = false;
        }
        publishField.hidden = level.value !== "write";
        if (publishField.hidden) {
          publish.checked = false;
        }
        update();
      });
      publish.addEventListener("change", update);
      logs.addEventListener("change", update);
      add.querySelector(`option[value="${CSS.escape(id)}"]`)?.remove();
      return level;
    }
    if (fixedNamespaceId) {
      addRow(fixedNamespaceId);
    } else {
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
    }
    add.addEventListener("change", () => {
      if (add.value) {
        addRow(add.value).focus();
        update();
      }
    });
    confirmName.addEventListener("change", update);
    const heading = element("h3", { tabindex: "-1" }, item.repository);
    editor.replaceChildren(
      element(
        "div",
        {},
        heading,
        hint("GitHub repository " + item.repositoryId),
        offline && !savedOnly
          ? hint("GitHub no longer lists this repository. You can only reduce saved access.")
          : null,
        changedName
          ? element(
              "label",
              { className: "github-check" },
              confirmName,
              "I reviewed the change from " + previous.repository + " to " + item.repository + ".",
            )
          : null,
        element("h3", {}, "Namespace access"),
        canGrantLogs || savedLogs
          ? element(
              "p",
              { className: "hint" },
              "With OCC TokenService on OpenShell, an Agent using only this repository can read its job logs. Every process can also GET any path on the ",
              element(
                "a",
                {
                  href: "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/reference/repository-credentials/access-levels.md#signed-actions-downloads",
                  target: "_blank",
                  rel: "noopener noreferrer",
                },
                "approved storage hosts",
              ),
              " without a GitHub redirect. Clearing job access withdraws Git from revisions using it. Review and deploy again to restore Git.",
            )
          : null,
        cap === "none" ? hint("Installation policy blocks access to this repository.") : null,
        cap === "read" && permissions.contents === "write"
          ? hint(
              "Installation policy limits this repository to Read. Write and pull request creation are unavailable.",
            )
          : null,
        !offline && cap !== "none" && !canAssign
          ? hint(
              "This GitHub installation needs Contents permission before you can assign a Namespace.",
            )
          : null,
        hint(
          "These grants apply only through this Client and GitHub account. Select repositories separately for each Agent.",
        ),
        assignments,
        fixedNamespaceId ? null : addField,
        prior.size
          ? hint(
              "Reducing access can affect deployed Agents. Their access can continue until withdrawal completes.",
            )
          : null,
      ),
    );
    browser.hidden = back.hidden = true;
    editor.hidden = false;
    actions.append(cancel, submit);
    update();
    heading.focus();
  }
}
