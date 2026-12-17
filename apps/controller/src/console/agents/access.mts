import type { Agent, Permission } from "@openclaw-enterprise/contracts";
import {
  INSTALLATION_ADMINISTRATION,
  type RequestOptions,
  requestFailure,
  responseFields,
} from "../api-client.mjs";
import {
  button,
  dismissOnBackdrop,
  element,
  field,
  revealStatus,
  setHidden,
  setStatusTone,
  setText,
  setUnavailable,
  statusBlock,
  validateOnSubmit,
  withRequestId,
} from "../dom.mjs";
import {
  type AgentAccessContext,
  createdPolicyRole,
  matchesRole,
  policyBinding,
  policyList,
  policyRole,
} from "./credential-access.mjs";
import { describeFailure, message, namespacePath, shortId } from "./list.mjs";

const discoveryPermissions = [{ action: "read", resourceKind: "namespace" }] satisfies Permission[];
// People receive `prn_` Principal IDs; emails and other text never name an IAM subject.
const principalIdPattern = /^prn_[A-Za-z0-9-]{1,196}$/;

function principalIdProblem(value: string) {
  if (principalIdPattern.test(value)) {
    return null;
  }
  return value.includes("@")
    ? "Enter the person’s Principal ID (it starts with prn_), not an email address. Sharing does not look up accounts by email."
    : "Enter a Principal ID that starts with prn_, exactly as returned when the person was provisioned.";
}

type PolicyBinding = ReturnType<typeof policyBinding>;
type PolicyRole = ReturnType<typeof policyRole>;
type DirectGrant = { binding: PolicyBinding; role: PolicyRole | undefined };

// Keep even the percent-encoded request within the API's 4,000-character ids limit.
function* roleQueries(ids: ReadonlySet<string>) {
  let query = "";
  for (const id of ids) {
    const encoded = encodeURIComponent(id);
    if (query && query.length + 1 + encoded.length > 4000) {
      yield query;
      query = "";
    }
    query = query ? `${query},${encoded}` : encoded;
  }
  if (query) {
    yield query;
  }
}

function subjectLabel({ subjectKind, subjectId }: PolicyBinding) {
  if (subjectKind === "group") {
    return "Group";
  }
  if (principalIdPattern.test(subjectId)) {
    return "Principal";
  }
  if (subjectId.startsWith("spn_") || subjectId.startsWith("service-agent-")) {
    return "Service Principal";
  }
  return "Identity";
}

const viewAgentLabel = "View Agent in OCC";

function bindingCapabilities(
  permissions: PolicyRole["permissions"] | undefined,
  isPrincipal: boolean,
): string {
  if (!permissions) {
    return "Permissions unavailable";
  }
  if (!permissions.length) {
    return "No Agent permissions";
  }
  const labels = new Set<string>();
  for (const { action } of permissions) {
    if (action === "read") {
      labels.add(viewAgentLabel);
    } else if (action === "interact") {
      labels.add("Chat access");
    } else if (action === "operate") {
      labels.add(isPrincipal ? "Stop Agent" : "Operate Agent");
    } else if (action === "administer") {
      labels.add("Administer Agent");
    } else if (action === "update") {
      labels.add("Edit Agent");
    } else {
      labels.add("Other permissions");
    }
  }
  return [...labels].join(" · ");
}

function directGrantLabel(grants: readonly DirectGrant[]) {
  const has = (action: Permission["action"]) =>
    grants.some(({ role }) =>
      role?.permissions.some(
        (permission) => permission.resourceKind === "agent" && permission.action === action,
      ),
    );
  // The native launcher checks administer before interact. These labels describe only the grants
  // in this list, not the result of a browser admission check for this Principal.
  if (has("administer")) {
    return "Open Agent UI · administer";
  }
  if (has("interact")) {
    return "Chat access · interact";
  }
  if (grants.some(({ role }) => role === undefined)) {
    return "Browser grant unknown";
  }
  return has("read") ? viewAgentLabel : "No direct browser grant";
}

// The Agent page's Access tab (spec 3.8). `onDenied` runs when the policy read is refused, after
// the panel hides itself. `onWriting` runs with true when a share or removal starts and false
// when it ends: the page holds version and page changes meanwhile (finding 2108). `recheck` reads
// the policy again on return. Retry first refreshes the caller's permission answers.
export function renderAgentAccess(
  context: AgentAccessContext,
  agent: Pick<Agent, "id" | "name">,
  {
    onDenied,
    onWriting,
    rereadAccess,
  }: {
    onDenied?(): void;
    onWriting?(writing: boolean): void;
    rereadAccess?(): Promise<unknown>;
  } = {},
) {
  const { namespaceId } = context;
  const path = `${namespacePath(namespaceId)}/iam`;
  const section = element("section", {
    className: "agent-access",
    "aria-labelledby": "agent-access-title",
  });
  // role=status is an implicit polite live region without matching the page-view selector.
  const feedback = element("div", { role: "status" });
  const grants = element("div");
  const principal = element("input", {
    id: "share-principal-id",
    type: "text",
    required: true,
    autocomplete: "off",
    "aria-describedby": "share-principal-help",
  });
  const access = element(
    "select",
    { id: "share-access-level" },
    element("option", { value: "interact" }, "Chat"),
    element("option", { value: "administer" }, "Native administration"),
  );
  const explanation = element("span", { "aria-live": "polite" });
  const acknowledge = element("input", { type: "checkbox" });
  const consent = element(
    "label",
    { className: "agent-access-consent" },
    acknowledge,
    "I understand this grants full native administration of this Agent. Removing the Agent grant leaves the Namespace discovery grant in place.",
  );
  function describeAccess() {
    const admin = access.value === "administer";
    acknowledge.checked = false;
    acknowledge.required = admin;
    setHidden(consent, !admin);
    setText(
      explanation,
      admin
        ? "Recipients can administer native conversations, settings, tools and accessible credentials."
        : "Recipients can chat in the browser and over HTTP. They can see shared conversation history. Chat can use the Agent’s tools to change files or schedule jobs.",
    );
  }
  access.addEventListener("change", describeAccess);
  describeAccess();
  // The Agent page's one primary action is its next deployment step, not sharing.
  const share = element("button", { type: "submit" }, "Share Agent");
  const retry = button("Retry", () => void load({ reread: true }), {
    size: "sm",
    "aria-describedby": "agent-access-error",
  });
  const grantsTitle = element("h3", { tabindex: "-1" }, "Direct Agent grants");
  const form = element(
    "form",
    { className: "agent-access-form" },
    element(
      "div",
      { className: "form-field" },
      element("label", { for: "share-principal-id" }, "Existing person’s Principal ID"),
      principal,
    ),
    element(
      "p",
      { id: "share-principal-help", className: "hint" },
      "Use the Principal ID returned when the person was provisioned in this Installation. This does not create an account.",
    ),
    field({ label: "Access level", control: access, help: explanation }),
    consent,
    element("div", { className: "form-actions" }, share),
  );
  // The console checks the Principal ID and the acknowledgement, not the browser (UX plan C3).
  validateOnSubmit(form);
  const state = {
    pending: false,
    loaded: false,
    needsRefresh: false,
    roles: [] as PolicyRole[],
    bindings: [] as PolicyBinding[],
    names: new Map<string, string>(),
    progress: [] as string[],
    error: null as string | null,
    // Set once the API accepts a write in the current change.
    saved: false,
  };
  let nameRead: AbortController | undefined;
  // Two cards (spec 3.8): sharing, then the direct grants it lists. The region keeps the
  // "Share Agent" name and holds both.
  section.append(
    element(
      "div",
      { className: "card agent-access-share" },
      element("h3", { id: "agent-access-title" }, "Share Agent"),
      statusBlock(
        "info",
        "What sharing grants",
        "Both options grant Namespace discovery and read access to this Agent, including permitted workspace files. Sharing keeps existing grants.",
        [],
        { role: null },
      ),
      feedback,
      form,
    ),
    element(
      "div",
      { className: "card agent-access-grants" },
      grantsTitle,
      element(
        "p",
        { className: "hint" },
        "These are explicit bindings to this Agent. Labels describe direct grants, not what someone can do now. Other policy can still affect access.",
      ),
      grants,
    ),
  );

  function render({ sharing = false } = {}) {
    const blocked = state.pending || !state.loaded || state.needsRefresh;
    // The form shows disabled while the policy loads, instead of popping in above the grants
    // once it has (finding 1410); it hides only when the policy could not be read.
    form.hidden = !state.loaded && !state.pending;
    // The first read holds the line its "Current policy loaded" result takes, so the form
    // below does not move when it lands.
    const progress =
      state.progress.length || state.loaded || !state.pending || state.error
        ? state.progress
        : ["Reading the current sharing policy…"];
    feedback.replaceChildren(
      ...(progress.length
        ? [
            element(
              "ul",
              { className: "agent-access-progress" },
              ...progress.map((text) => element("li", {}, text)),
            ),
          ]
        : []),
      ...(state.error
        ? [element("p", { id: "agent-access-error", role: "alert" }, state.error)]
        : []),
    );
    // A refusal shows in the danger status block (UX plan C1).
    const refusal = feedback.querySelector<HTMLElement>("[role=alert]");
    if (refusal) {
      setStatusTone(refusal, "danger");
      if (state.needsRefresh && !state.pending) {
        feedback.append(retry);
      }
    }
    // A refusal keeps the controls reachable so it can explain why they are unavailable.
    // While sharing, keep focus on the submit button and block repeat activation.
    const reason = state.needsRefresh ? refusal : null;
    for (const control of [principal, access, acknowledge, share]) {
      const canKeepFocus = reason !== null || (sharing && control === share);
      setUnavailable(control, blocked && canKeepFocus, reason);
      if (blocked && !canKeepFocus) {
        control.disabled = true;
      }
    }
    const openRows = new Set(
      Array.from(
        grants.querySelectorAll<HTMLDetailsElement>("details[open][data-subject]"),
        (row) => row.dataset.subject,
      ),
    );
    const openBindingDetails = new Set(
      Array.from(
        grants.querySelectorAll<HTMLDetailsElement>("details[open][data-binding-details]"),
        (details) => details.dataset.bindingDetails,
      ),
    );
    const active = document.activeElement;
    const focusedSubject =
      active instanceof HTMLElement && grants.contains(active)
        ? active.closest<HTMLElement>("details[data-subject]")?.dataset.subject
        : undefined;
    const focusedBinding = active?.matches(".agent-access-binding-details > summary")
      ? active.closest<HTMLElement>("details[data-binding-details]")?.dataset.bindingDetails
      : undefined;
    grants.replaceChildren();
    if (!state.loaded) {
      grants.append(
        element(
          "p",
          { className: "muted" },
          state.pending ? "Loading sharing policy…" : "Sharing policy unavailable.",
        ),
      );
      return;
    }
    if (state.needsRefresh) {
      grants.append(element("p", { className: "muted" }, "Direct grants need a fresh read."));
      return;
    }
    const direct = directBindings();
    if (!direct.length) {
      grants.append(element("p", { className: "muted" }, "No direct Agent grants."));
      if (focusedSubject) {
        grantsTitle.focus({ preventScroll: true });
      }
      return;
    }
    renderRoster(direct, openRows, openBindingDetails, { focusedSubject, focusedBinding, blocked });
  }

  function directBindings() {
    return state.bindings.filter(
      (binding) =>
        binding.namespaceId === namespaceId &&
        binding.resourceKind === "agent" &&
        binding.resourceId === agent.id,
    );
  }

  function renderRoster(
    direct: readonly PolicyBinding[],
    openRows: ReadonlySet<string | undefined>,
    openBindingDetails: ReadonlySet<string | undefined>,
    {
      focusedSubject,
      focusedBinding,
      blocked,
    }: { focusedSubject: string | undefined; focusedBinding: string | undefined; blocked: boolean },
  ) {
    const roles = new Map(
      state.roles.filter((role) => role.namespaceId === namespaceId).map((role) => [role.id, role]),
    );
    const subjects = new Map<string, [DirectGrant, ...DirectGrant[]]>();
    for (const binding of direct) {
      const key = `${binding.subjectKind}:${binding.subjectId}`;
      const entry = { binding, role: roles.get(binding.roleId) };
      const bucket = subjects.get(key);
      if (bucket) {
        bucket.push(entry);
      } else {
        subjects.set(key, [entry]);
      }
    }
    const principals = element("ul", {
      className: "agent-access-roster",
      role: "list",
      "aria-label": "Principal grants",
    });
    const others = element("ul", {
      className: "agent-access-roster",
      role: "list",
      "aria-label": "Other binding subjects",
    });
    let restoreFocus: HTMLElement | undefined;
    // Names arrive asynchronously. Sort by the subject key to keep rows in place.
    for (const [key, entries] of [...subjects].sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const { binding } = entries[0];
      const { subjectId } = binding;
      const label = subjectLabel(binding);
      const isPrincipal = label === "Principal";
      const summary = element(
        "summary",
        {},
        element(
          "span",
          {},
          element("span", { className: "agent-access-subject-kind" }, label),
          isPrincipal
            ? principalLabel(subjectId)
            : element(
                "strong",
                { className: "resource-id" },
                subjectId.length > 20 ? shortId(subjectId) : subjectId,
              ),
        ),
        ...(isPrincipal
          ? [element("span", { className: "badge" }, directGrantLabel(entries))]
          : []),
      );
      const row = element(
        "details",
        { "data-subject": key },
        summary,
        element(
          "p",
          {
            className: "hint agent-access-subject-id",
            hidden: isPrincipal && (state.names.get(subjectId) ?? subjectId) === subjectId,
          },
          `${label} ID: `,
          element("code", { className: "resource-id" }, subjectId),
        ),
        element(
          "ul",
          { className: "agent-access-bindings", role: "list", "aria-label": "Direct bindings" },
          ...entries.map(({ binding, role }) =>
            renderBinding(binding, role, {
              blocked,
              isPrincipal,
              detailsOpen: openBindingDetails.has(binding.id),
            }),
          ),
        ),
      );
      row.open = openRows.has(key);
      const list = isPrincipal ? principals : others;
      list.append(element("li", {}, row));
      if (key === focusedSubject) {
        const bindingIds = Array.from(
          row.querySelectorAll<HTMLDetailsElement>("details[data-binding-details]"),
        ).find((details) => details.dataset.bindingDetails === focusedBinding);
        restoreFocus = bindingIds?.querySelector<HTMLElement>(":scope > summary") ?? summary;
      }
    }
    if (principals.childElementCount) {
      grants.append(
        element("p", { className: "hint" }, "Expand a named row to see the full Principal ID."),
        principals,
      );
    }
    if (others.childElementCount) {
      grants.append(
        element("h4", { className: "agent-access-other-title" }, "Other binding subjects"),
        others,
      );
    }
    if (focusedSubject) {
      (restoreFocus ?? grantsTitle).focus({ preventScroll: true });
    }
  }

  function principalLabel(principalId: string) {
    const name = state.names.get(principalId);
    return element(
      "strong",
      {
        className: name === undefined ? "resource-id" : "agent-access-display-name",
        "data-principal-label": principalId,
      },
      name ?? principalId,
    );
  }

  async function loadDisplayNames() {
    const principals = new Set(
      directBindings()
        .filter((binding) => subjectLabel(binding) === "Principal")
        .map((binding) => binding.subjectId),
    );
    if (!principals.size || !state.loaded || state.needsRefresh) {
      return;
    }
    const read = new AbortController();
    nameRead = read;
    try {
      // No caller-supplied identities: the server derives the roster from the exact Agent.
      const response = await context.request(
        `${namespacePath(namespaceId)}/agents/${encodeURIComponent(agent.id)}/access-display-names`,
        { signal: read.signal },
      );
      if (!context.isCurrent() || read.signal.aborted || !Array.isArray(response)) {
        return;
      }
      for (const entry of response) {
        const { principalId, displayName } = responseFields(entry);
        if (
          typeof principalId === "string" &&
          principals.has(principalId) &&
          typeof displayName === "string" &&
          displayName.trim()
        ) {
          state.names.set(principalId, displayName.trim());
        }
      }
      // Update names in place to preserve disclosure, focus and writes.
      for (const label of grants.querySelectorAll<HTMLElement>("[data-principal-label]")) {
        const principalId = label.dataset.principalLabel;
        const name = principalId === undefined ? undefined : state.names.get(principalId);
        if (principalId && name !== undefined) {
          const subjectId = label
            .closest("details")
            ?.querySelector<HTMLElement>(":scope > .agent-access-subject-id");
          if (subjectId) {
            setHidden(subjectId, name === principalId);
          }
          label.replaceWith(principalLabel(principalId));
        }
      }
    } catch (cause) {
      if (!read.signal.aborted && context.isCurrent() && requestFailure(cause).status === 401) {
        context.onExpired();
      }
      // Names are optional; denial or failure cannot hide the authorized bindings.
    } finally {
      if (nameRead === read) {
        nameRead = undefined;
      }
    }
  }

  function renderBinding(
    binding: PolicyBinding,
    role: PolicyRole | undefined,
    {
      blocked,
      isPrincipal,
      detailsOpen,
    }: { blocked: boolean; isPrincipal: boolean; detailsOpen: boolean },
  ) {
    const title = role ? (role.name ?? "Unnamed role") : "Role unavailable";
    const permissions = role?.permissions.filter(({ resourceKind }) => resourceKind === "agent");
    const descriptionId = `agent-access-binding-${encodeURIComponent(binding.id)}`;
    const actionsId = `${descriptionId}-actions`;
    const trigger = element(
      "button",
      {
        type: "button",
        className: "button button--sm agent-access-actions-trigger",
        "aria-label": `Actions for ${title}`,
        popovertarget: actionsId,
        disabled: blocked,
      },
      "⋯",
    );
    const actions = element("div", {
      id: actionsId,
      className: "menu agent-access-actions",
      popover: "auto",
    });
    actions.append(
      button("Remove binding", () => {
        actions.hidePopover();
        trigger.focus();
        confirmRemoveBinding(binding, title);
      }),
    );
    const details = element(
      "details",
      { className: "agent-access-binding-details", "data-binding-details": binding.id },
      element("summary", { "aria-describedby": descriptionId }, "Role and binding IDs"),
      element(
        "p",
        { className: "hint" },
        "Role ID: ",
        element("code", { className: "resource-id" }, binding.roleId),
      ),
      element(
        "p",
        { className: "hint" },
        "Binding ID: ",
        element("code", { className: "resource-id" }, binding.id),
      ),
    );
    details.open = detailsOpen;
    return element(
      "li",
      { className: "agent-access-grant" },
      element("div", {}, element("strong", { id: descriptionId }, title), details),
      element(
        "div",
        {},
        element(
          "div",
          { className: "agent-access-permissions" },
          ...(permissions ?? []).map(({ resourceKind, action }) =>
            element("code", {}, `${resourceKind}:${action}`),
          ),
        ),
        element("p", { className: "hint" }, bindingCapabilities(permissions, isPrincipal)),
      ),
      element("div", { className: "agent-access-action-cell" }, trigger, actions),
    );
  }

  function confirmRemoveBinding(binding: PolicyBinding, roleName: string) {
    const displayName = state.names.get(binding.subjectId);
    const subject =
      displayName !== undefined && displayName !== binding.subjectId
        ? `${displayName} (${binding.subjectId})`
        : binding.subjectId;
    const titleId = "agent-access-remove-title";
    const descriptionId = "agent-access-remove-description";
    const dialog = element("dialog", {
      className: "dialog",
      "aria-labelledby": titleId,
      "aria-describedby": descriptionId,
    });
    dialog.append(
      element("h2", { id: titleId }, "Remove binding?"),
      element(
        "p",
        { id: descriptionId },
        `Remove the ${roleName} binding for ${subject} on ${agent.name}? Other grants may still provide Agent access.`,
      ),
      element(
        "div",
        { className: "dialog-actions" },
        button("Cancel", () => dialog.close()),
        button(
          "Remove binding",
          () => {
            dialog.close();
            void removeBinding(binding);
          },
          { tone: "danger" },
        ),
      ),
    );
    dismissOnBackdrop(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    section.append(dialog);
    dialog.showModal();
  }

  // Read sequentially so a denial stops the remaining requests after one audited refusal.
  async function readDirectGrants() {
    const result = await context.request(
      `${path}/access-bindings?resourceKind=agent&resourceId=${encodeURIComponent(agent.id)}`,
      INSTALLATION_ADMINISTRATION,
    );
    const bindings = policyList(result, policyBinding);
    const roles: PolicyRole[] = [];
    const ids = new Set(bindings.map((binding) => binding.roleId));
    for (const query of roleQueries(ids)) {
      if (!context.isCurrent()) {
        return;
      }
      const batch = await context.request(
        `${path}/roles?ids=${query}`,
        INSTALLATION_ADMINISTRATION,
      );
      roles.push(...policyList(batch, policyRole));
    }
    if (context.isCurrent()) {
      state.bindings = bindings;
      state.roles = roles;
      state.loaded = true;
    }
  }

  // Writes still need the complete Namespace policy for Role reuse and discovery.
  async function readPolicy() {
    const roles = await context.request(`${path}/roles`, INSTALLATION_ADMINISTRATION);
    const bindings = await context.request(`${path}/access-bindings`, INSTALLATION_ADMINISTRATION);
    if (!context.isCurrent()) {
      throw new DOMException("View closed", "AbortError");
    }
    state.roles = policyList(roles, policyRole);
    state.bindings = policyList(bindings, policyBinding);
    state.loaded = true;
  }

  // OCC answers 400 naming /subjectId or /resourceId when the Principal cannot be bound in
  // this Namespace or the Agent is being deleted; both mean the same thing to the sharer.
  function unavailableShareInput(cause: unknown) {
    const { detailPaths } = responseFields(cause);
    return (
      Array.isArray(detailPaths) &&
      detailPaths.some((path: unknown) => path === "/subjectId" || path === "/resourceId")
    );
  }

  function failure(error: unknown, mutation: boolean, sharing = false) {
    const { status, requestId } = requestFailure(error);
    if (status === 401) {
      context.onExpired();
      return;
    }
    state.needsRefresh = true;
    // A rejected write shows the API's sentence; once a write in this change was accepted,
    // later failures keep the generic text.
    state.error =
      status === 403
        ? "Sharing policy requires Installation administration. Your other Agent controls remain available according to their own permissions."
        : sharing && (status === 404 || (status === 400 && unavailableShareInput(error)))
          ? "No existing person with that Principal ID can be granted access here, or this Agent is no longer available. Check the Principal ID."
          : mutation && !state.saved
            ? describeFailure(error, { mutation, form: true, next: "" })
            : message(error, mutation);
    if (state.loaded) {
      state.error += " Select Retry to read current policy before another change.";
    }
    if (requestId) {
      state.error = withRequestId(state.error, requestId);
    }
  }

  async function load({ recheck = false, reread = false } = {}) {
    if (state.pending || !context.isCurrent()) {
      return;
    }
    const refocus = document.activeElement === retry;
    nameRead?.abort();
    state.names.clear();
    state.pending = true;
    state.error = null;
    render();
    try {
      // Recheck a previous refusal before sending another audited policy request.
      if (reread) {
        await rereadAccess?.();
        if (!context.isCurrent()) {
          return;
        }
      }
      await readDirectGrants();
      if (!context.isCurrent()) {
        return;
      }
      section.hidden = false;
      state.needsRefresh = false;
      // What the listed bindings cannot confirm is said once, in the page's disclosure. A recheck
      // keeps what the panel said, a share's outcome too.
      if (!recheck) {
        state.progress = ["Current policy loaded."];
      }
    } catch (error) {
      if (context.isCurrent()) {
        state.loaded = false;
        if (recheck) {
          state.progress = [];
        }
        if (requestFailure(error).status === 403) {
          // Sharing is an Installation administration task; hide it rather than show an error.
          section.hidden = true;
          onDenied?.();
        } else {
          failure(error, false);
        }
      }
    } finally {
      if (context.isCurrent()) {
        state.pending = false;
        render();
        if (refocus && !section.hidden && document.activeElement === document.body) {
          (state.error ? retry : principal).focus({ preventScroll: true });
        }
        void loadDisplayNames();
      }
    }
  }

  async function write(url: string, options: RequestOptions) {
    const result = await context.request(url, options);
    state.saved = true;
    return result;
  }

  async function ensureGrant(
    subjectId: string,
    resourceKind: "agent" | "namespace",
    resourceId: string,
    permissions: readonly Permission[],
    label: string,
  ) {
    let role = state.roles.find((candidate) => matchesRole(candidate, namespaceId, permissions));
    if (!role) {
      const created = await write(`${path}/roles`, {
        method: "POST",
        body: { name: label, permissions },
      });
      if (!context.isCurrent()) {
        throw new DOMException("View closed", "AbortError");
      }
      role = createdPolicyRole(created, namespaceId, permissions);
      state.roles.push(role);
    }
    const matchesTarget = (binding: PolicyBinding) =>
      binding.namespaceId === namespaceId &&
      binding.subjectKind === "identity" &&
      binding.subjectId === subjectId &&
      binding.resourceKind === resourceKind &&
      binding.resourceId === resourceId;
    const existing = state.bindings.find(
      (binding) =>
        matchesTarget(binding) &&
        state.roles.some(
          (candidate) =>
            candidate.id === binding.roleId && matchesRole(candidate, namespaceId, permissions),
        ),
    );
    if (existing) {
      return;
    }
    const binding = await write(`${path}/access-bindings`, {
      method: "POST",
      body: { subjectKind: "identity", subjectId, roleId: role.id, resourceKind, resourceId },
    });
    if (!context.isCurrent()) {
      throw new DOMException("View closed", "AbortError");
    }
    const saved = policyBinding(binding);
    if (saved.roleId !== role.id || !matchesTarget(saved)) {
      throw new Error("The API did not confirm the requested access binding.");
    }
    state.bindings.push(saved);
  }

  async function mutate(work: () => Promise<void>, sharing = false) {
    if (state.pending || !state.loaded || state.needsRefresh || !context.isCurrent()) {
      return;
    }
    nameRead?.abort();
    state.names.clear();
    state.pending = true;
    state.error = null;
    state.progress = [];
    state.saved = false;
    let mutationStarted = false;
    render({ sharing });
    onWriting?.(true);
    try {
      // Read first so explicit retries reuse current policy; writes are never replayed automatically.
      await readPolicy();
      mutationStarted = true;
      await work();
    } catch (error) {
      if (context.isCurrent()) {
        failure(error, mutationStarted, sharing && mutationStarted);
      }
    } finally {
      onWriting?.(false);
      if (context.isCurrent()) {
        state.pending = false;
        render();
        // Bring refusals above the form into view while focus is still in this panel or on the page.
        revealStatus(feedback.querySelector("[role=alert]"), section);
        void loadDisplayNames();
      }
    }
  }

  function removeBinding(binding: PolicyBinding) {
    return mutate(async () => {
      await write(`${path}/access-bindings/${encodeURIComponent(binding.id)}`, {
        method: "DELETE",
        expectedStatus: 204,
      });
      if (!context.isCurrent()) {
        return;
      }
      state.bindings = state.bindings.filter((candidate) => candidate.id !== binding.id);
      state.progress.push(
        "Binding removed. Namespace discovery is unchanged. Other policy may still provide Agent access.",
      );
    });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const subjectId = principal.value.trim();
    const admin = access.value === "administer";
    if (!subjectId || (admin && !acknowledge.checked)) {
      return;
    }
    const problem = principalIdProblem(subjectId);
    if (problem) {
      state.progress = [];
      state.error = problem;
      render();
      principal.focus();
      return;
    }
    void mutate(async () => {
      await ensureGrant(
        subjectId,
        "namespace",
        namespaceId,
        discoveryPermissions,
        "Namespace discovery",
      );
      state.progress.push("Namespace discovery is enabled.");
      render({ sharing: true });
      await ensureGrant(
        subjectId,
        "agent",
        agent.id,
        [
          { action: "read", resourceKind: "agent" },
          { action: admin ? "administer" : "interact", resourceKind: "agent" },
        ],
        admin ? "Agent native administration" : "Agent chat",
      );
      state.progress.push(
        "Agent access is shared. Effective access remains subject to current IAM policy.",
      );
      acknowledge.checked = false;
    }, true);
  });
  // The panel is built once per page, so a return to the tab shows what it read before, and
  // access can change meanwhile. An administrator revoked with the page open kept the old grants,
  // "Current policy loaded." and an enabled Remove binding (finding D790). A return to a panel
  // that shows the policy reads it again, its controls disabled meanwhile: a refusal takes the
  // member path a page load takes. A panel that shows an error already offers Retry.
  function recheck() {
    if (state.loaded && !state.needsRefresh && !state.error) {
      void load({ recheck: true });
    }
  }

  render();
  void load();
  return { section, recheck };
}
