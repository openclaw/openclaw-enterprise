import { namedDenial, requestFailure, responseFields } from "../api-client.mjs";
import { button, element, setUnavailable, statusBlock, withRequestId } from "../dom.mjs";
import type { ConsolePageContext } from "../page-context.mjs";
import {
  automationChanges,
  automationEditor,
  automationSchedule,
  describeSchedule,
  type AutomationFields,
} from "./automation-editor.mjs";

type AutomationContext = Pick<ConsolePageContext, "isCurrent" | "onExpired" | "request">;
const PAGE_SIZE = 20;

function automationRow(value: unknown) {
  const fields = responseFields(value);
  const { id, name, enabled, configRevision } = fields;
  if (typeof id !== "string" || !id || typeof name !== "string" || typeof enabled !== "boolean") {
    throw new Error("Invalid automation response");
  }
  const schedule = automationSchedule(fields.schedule);
  const payload = responseFields(fields.payload);
  const prompt =
    payload.kind === "agentTurn" && typeof payload.message === "string"
      ? payload.message
      : undefined;
  return {
    id,
    name,
    enabled,
    schedule,
    revision: typeof configRevision === "string" && configRevision ? configRevision : undefined,
    edit: schedule && prompt !== undefined ? { name, enabled, schedule, prompt } : undefined,
  };
}
type AutomationRow = ReturnType<typeof automationRow>;

function resultPage(value: unknown, key: "jobs" | "entries") {
  const fields = responseFields(value);
  const rows = fields[key];
  if (!Array.isArray(rows)) {
    throw new Error("Invalid automation page");
  }
  const { nextOffset } = fields;
  return {
    rows,
    next: typeof nextOffset === "number" && Number.isSafeInteger(nextOffset) ? nextOffset : null,
  };
}

function confirmedJob(
  value: unknown,
  expectedId: string | undefined,
  changes: Partial<AutomationFields>,
) {
  const saved = automationRow(value);
  if (
    !saved.revision ||
    (expectedId !== undefined && saved.id !== expectedId) ||
    (changes.name !== undefined && saved.name !== changes.name) ||
    (changes.enabled !== undefined && saved.enabled !== changes.enabled) ||
    (changes.prompt !== undefined && saved.edit?.prompt !== changes.prompt) ||
    (changes.schedule !== undefined && saved.schedule?.kind !== changes.schedule.kind)
  ) {
    throw new Error("Unexpected saved automation");
  }
  return saved;
}

function dateText(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(new Date(value).valueOf())
    ? new Date(value).toLocaleString()
    : null;
}

export function renderAgentAutomations(
  context: AutomationContext,
  agentPath: string,
  running: () => boolean,
  allowed: boolean | undefined,
  onWriting: (writing: boolean) => void,
) {
  const path = `${agentPath}/automations`;
  const jobs = element("div");
  const feedback = element("div");
  const section = element("section", { className: "section", "aria-label": "Agent automations" });
  const create = button("New automation", () => openEditor(), { tone: "primary" });
  const refresh = button("Refresh automations", () => void load(offset));
  const disabledReason = element("p", { id: "automation-unavailable", className: "hint" });
  section.append(
    element("div", { className: "collection-toolbar" }, create, refresh),
    disabledReason,
    feedback,
    jobs,
  );
  let offset = 0;
  let read = 0;
  let hasList = false;
  let access = allowed;
  let dialog: HTMLDialogElement | undefined;
  let submitted: { modal: HTMLDialogElement; retire(): void } | undefined;

  function updateControls() {
    const reason =
      access === false
        ? "You need operate permission on this Agent."
        : !running()
          ? "Start the Agent to manage its automations."
          : "";
    disabledReason.textContent = reason;
    disabledReason.hidden = !reason;
    setUnavailable(create, Boolean(reason) || !hasList, reason ? disabledReason.id : undefined);
    setUnavailable(refresh, Boolean(reason), reason ? disabledReason.id : undefined);
  }

  const jobPath = (id: string) => `${path}/${encodeURIComponent(id)}`;
  const pagePath = (base: string, start: number) => `${base}?offset=${start}&limit=${PAGE_SIZE}`;

  function pager(start: number, next: number | null, go: (target: number) => void) {
    if (start === 0 && next === null) {
      return null;
    }
    return element(
      "div",
      { className: "collection-toolbar", "aria-label": "Pagination" },
      button("Previous page", () => go(Math.max(0, start - PAGE_SIZE)), { disabled: start === 0 }),
      button(
        "Next page",
        () => {
          if (next !== null) {
            go(next);
          }
        },
        { disabled: next === null },
      ),
    );
  }

  function active() {
    return context.isCurrent() && access !== false;
  }

  function denyAccess() {
    access = false;
    hasList = false;
    read += 1;
    dialog?.close();
    jobs.replaceChildren();
    feedback.replaceChildren();
    updateControls();
  }

  function showReadError(cause: unknown, target: HTMLElement, retry: () => void) {
    const failure = requestFailure(cause);
    if (failure.status === 401) {
      context.onExpired();
    } else if (failure.status === 403) {
      denyAccess();
      feedback.replaceChildren(
        statusBlock(
          "danger",
          "Automations unavailable",
          withRequestId(
            namedDenial(cause) ?? "You need operate permission on this Agent.",
            failure.requestId,
          ),
        ),
      );
    } else {
      target.replaceChildren(
        statusBlock(
          "danger",
          "Automations unavailable",
          withRequestId(
            failure.status === 503
              ? "The Gateway is unavailable. Check that the Agent is running, then try again."
              : "Could not load automations. Try again.",
            failure.requestId,
          ),
          [button("Retry", retry)],
        ),
      );
    }
  }

  function row(job: AutomationRow) {
    return element(
      "div",
      { className: "resource-linked automation-row" },
      element(
        "div",
        {},
        element("div", { className: "resource-name" }, job.name),
        element(
          "p",
          { className: "muted" },
          describeSchedule(job.schedule),
          " · ",
          job.enabled ? "Enabled" : "Paused",
        ),
        job.edit
          ? null
          : element(
              "p",
              { className: "hint" },
              job.schedule
                ? "The Console can only edit jobs that run a prompt."
                : "The Console can’t edit this job’s schedule type.",
            ),
      ),
      element(
        "div",
        { className: "resource-row-actions" },
        ...(job.edit
          ? [
              button(
                "Edit",
                (event) => void openJobEditor(job, event.currentTarget as HTMLElement),
                { "aria-label": `Edit ${job.name}`, size: "sm" },
              ),
            ]
          : []),
        button(
          job.enabled ? "Pause" : "Enable",
          (event) => openStateDialog(job, false, event.currentTarget as HTMLElement),
          {
            "aria-label": `${job.enabled ? "Pause" : "Enable"} ${job.name}`,
            size: "sm",
          },
        ),
        button("Run history", (event) => openHistory(job, event.currentTarget as HTMLElement), {
          "aria-label": `Run history for ${job.name}`,
          size: "sm",
        }),
        button(
          "Delete",
          (event) => openStateDialog(job, true, event.currentTarget as HTMLElement),
          { "aria-label": `Delete ${job.name}`, size: "sm" },
        ),
      ),
    );
  }

  async function load(start: number) {
    const version = ++read;
    hasList = false;
    updateControls();
    if (!active() || !running()) {
      jobs.replaceChildren();
      return;
    }
    jobs.replaceChildren(statusBlock("info", null, "Loading automations…"));
    try {
      const page = resultPage(
        await context.request(pagePath(path, start), { revalidate: false }),
        "jobs",
      );
      if (!active() || read !== version) {
        return;
      }
      if (!page.rows.length && start > 0) {
        await load(Math.max(0, start - PAGE_SIZE));
        return;
      }
      offset = start;
      jobs.replaceChildren();
      if (page.rows.length) {
        jobs.append(
          element(
            "div",
            { className: "resource-list" },
            element(
              "div",
              { className: "collection" },
              ...page.rows.map((value) => row(automationRow(value))),
            ),
          ),
        );
      } else {
        jobs.append(
          statusBlock(
            "info",
            "No automations",
            "Create an automation to run a prompt on a schedule.",
          ),
        );
      }
      const navigation = pager(start, page.next, (target) => void load(target));
      if (navigation) {
        jobs.append(navigation);
      }
      hasList = true;
      updateControls();
    } catch (cause) {
      if (active() && read === version) {
        showReadError(cause, jobs, () => void load(start));
      }
    }
  }

  function openDialog(title: string, opener: HTMLElement) {
    const heading = element("h2", { id: "automation-dialog-heading" }, title);
    const modal = element(
      "dialog",
      { className: "dialog", "aria-labelledby": heading.id },
      heading,
    );
    dialog = modal;
    modal.addEventListener(
      "close",
      () => {
        modal.remove();
        if (dialog === modal) {
          dialog = undefined;
        }
        if (submitted?.modal === modal) {
          submitted = undefined;
        }
        if (active()) {
          (opener.isConnected ? opener : create).focus();
        }
      },
      { once: true },
    );
    section.append(modal);
    return modal;
  }

  function confirmMutation({
    modal,
    form,
    submit,
    opener,
    fallback,
    request,
    success,
    unknownOutcome = "The change may have taken effect. Close this dialog and refresh automations to check the job. Do not retry while the outcome is unclear.",
  }: {
    modal: HTMLDialogElement;
    form: HTMLFormElement;
    submit: HTMLButtonElement;
    opener: HTMLElement;
    fallback: string;
    request: () => (() => Promise<void>) | undefined;
    success: string;
    unknownOutcome?: string | undefined;
  }) {
    const result = element("div");
    const runtimeNote = element(
      "p",
      { className: "hint", hidden: true },
      "The Agent’s runtime changed. Close this dialog to check the current automations.",
    );
    const cancel = button("Cancel", () => modal.close());
    form.append(
      result,
      runtimeNote,
      element("div", { className: "dialog-actions" }, cancel, submit),
    );
    let writing = false;
    let retired = false;
    modal.addEventListener("cancel", (event) => {
      if (writing) {
        event.preventDefault();
      }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (writing || retired || submit.disabled || !active() || !running()) {
        return;
      }
      let write: ReturnType<typeof request>;
      try {
        write = request();
      } catch (cause) {
        result.replaceChildren(
          statusBlock(
            "danger",
            null,
            cause instanceof Error ? cause.message : "Check the entered values.",
          ),
        );
        return;
      }
      if (!write) {
        modal.close();
        return;
      }
      writing = true;
      submitted = {
        modal,
        retire() {
          retired = true;
          submit.disabled = true;
          runtimeNote.hidden = false;
        },
      };
      onWriting(true);
      cancel.disabled = true;
      submit.disabled = true;
      result.replaceChildren(statusBlock("info", null, "Saving…"));
      let retryable = true;
      try {
        await write();
        if (!active() || !modal.open) {
          return;
        }
        modal.close();
        feedback.replaceChildren(statusBlock("success", null, success));
      } catch (cause) {
        if (!active() || !modal.open) {
          return;
        }
        const failure = requestFailure(cause);
        if (failure.status === 401) {
          context.onExpired();
          return;
        }
        if (failure.status === 403) {
          showReadError(cause, jobs, () => {});
          return;
        }
        retryable = failure.status === 400 || failure.status === 429;
        const detail =
          failure.status === 409 || failure.status === 404
            ? "The automation changed or was removed. Close this dialog, then refresh automations."
            : failure.status === 400
              ? "The Gateway rejected these values. Check the name, prompt, and schedule."
              : failure.status === 429
                ? "Too many requests. Wait a moment and try again."
                : unknownOutcome;
        result.replaceChildren(
          statusBlock("danger", fallback, withRequestId(detail, failure.requestId)),
        );
        return;
      } finally {
        writing = false;
        onWriting(false);
        cancel.disabled = false;
        submit.disabled = retired || !retryable;
      }
      // A read after a confirmed write must not keep the operator on this page.
      await load(offset);
      if (active() && !opener.isConnected && document.activeElement === document.body) {
        create.focus();
      }
    });
    modal.append(form);
    modal.showModal();
  }

  function openEditor(job?: AutomationRow, opener: HTMLElement = create) {
    const initial = job?.edit;
    if (job && (!initial || !job.revision)) {
      return;
    }
    const modal = openDialog(initial ? "Edit automation" : "New automation", opener);
    const { form, submit, values } = automationEditor(initial);
    confirmMutation({
      modal,
      form,
      submit,
      opener,
      fallback: "Could not save automation",
      success: job ? "Automation updated." : "Automation created.",
      unknownOutcome: job
        ? undefined
        : "The automation may have been created. Close this dialog, refresh automations, and check all pages for a match. An enabled one-time automation may already have run and been removed. Do not retry while the outcome is unclear.",
      request: () => {
        const fields = values();
        const changes = initial ? automationChanges(initial, fields) : fields;
        if (!Object.keys(changes).length) {
          return;
        }
        return async () => {
          const saved = await context.request(job ? jobPath(job.id) : path, {
            method: job ? "PATCH" : "POST",
            body: job ? { ...changes, expectedConfigRevision: job.revision } : changes,
            expectedStatus: job ? 200 : 201,
            keepsTab: true,
          });
          confirmedJob(saved, job?.id, changes);
        };
      },
    });
  }

  async function openJobEditor(job: AutomationRow, opener: HTMLElement) {
    opener.setAttribute("aria-busy", "true");
    try {
      const detail = automationRow(await context.request(jobPath(job.id), { revalidate: false }));
      if (!active() || !opener.isConnected || dialog?.open) {
        return;
      }
      if (detail.id !== job.id || !detail.edit || !detail.revision) {
        feedback.replaceChildren(
          statusBlock("warning", null, "This job changed. Refresh automations before editing it."),
        );
        return;
      }
      openEditor(detail, opener);
    } catch (cause) {
      if (active() && opener.isConnected) {
        showReadError(cause, feedback, () => void openJobEditor(job, opener));
      }
    } finally {
      opener.removeAttribute("aria-busy");
    }
  }

  function openStateDialog(job: AutomationRow, removing: boolean, opener: HTMLElement) {
    const revision = job.revision;
    if (!revision) {
      feedback.replaceChildren(
        statusBlock(
          "warning",
          null,
          "Refresh automations to load the current job before making changes.",
        ),
      );
      return;
    }
    const verb = removing ? "Delete" : job.enabled ? "Pause" : "Enable";
    const modal = openDialog(`${verb} automation`, opener);
    const submit = button(verb, () => {}, {
      type: "submit",
      tone: removing ? "danger" : "primary",
    });
    const form = element(
      "form",
      { className: "form-stack" },
      element(
        "p",
        {},
        removing ? `Delete “${job.name}” and stop its future runs?` : `${verb} “${job.name}”?`,
      ),
    );
    confirmMutation({
      modal,
      form,
      submit,
      opener,
      fallback: `Could not ${verb.toLowerCase()} automation`,
      success: removing
        ? "Automation deleted."
        : job.enabled
          ? "Automation paused."
          : "Automation enabled.",
      request: () => async () => {
        if (removing) {
          const query = new URLSearchParams({ expectedConfigRevision: revision });
          await context.request(`${jobPath(job.id)}?${query}`, {
            method: "DELETE",
            expectedStatus: 204,
            keepsTab: true,
          });
        } else {
          const enabled = !job.enabled;
          const saved = await context.request(jobPath(job.id), {
            method: "PATCH",
            body: { enabled, expectedConfigRevision: revision },
            keepsTab: true,
          });
          confirmedJob(saved, job.id, { enabled });
        }
      },
    });
  }

  function openHistory(job: AutomationRow, opener: HTMLElement) {
    const modal = openDialog("Run history", opener);
    const entries = element("div");
    modal.append(
      element("p", {}, job.name),
      entries,
      element(
        "div",
        { className: "dialog-actions" },
        button("Close", () => modal.close()),
      ),
    );
    modal.showModal();
    async function loadRuns(start: number) {
      entries.replaceChildren(statusBlock("info", null, "Loading run history…"));
      try {
        const page = resultPage(
          await context.request(pagePath(`${jobPath(job.id)}/runs`, start), { revalidate: false }),
          "entries",
        );
        if (!active() || !modal.open) {
          return;
        }
        if (page.rows.length) {
          entries.replaceChildren(
            element(
              "ul",
              { className: "collection" },
              ...page.rows.map((entry) => {
                const fields = responseFields(entry);
                const state =
                  fields.status === "ok"
                    ? "Succeeded"
                    : fields.status === "error"
                      ? "Failed"
                      : fields.status === "skipped"
                        ? "Skipped"
                        : "Unknown status";
                const detail =
                  typeof fields.error === "string"
                    ? fields.error
                    : typeof fields.summary === "string"
                      ? fields.summary
                      : null;
                return element(
                  "li",
                  {},
                  element("strong", {}, state),
                  " · ",
                  dateText(fields.runAtMs ?? fields.ts) ?? "Unknown time",
                  detail ? element("p", {}, detail) : null,
                );
              }),
            ),
          );
        } else {
          entries.replaceChildren(statusBlock("info", null, "No runs yet."));
        }
        const navigation = pager(start, page.next, (target) => void loadRuns(target));
        if (navigation) {
          entries.append(navigation);
        }
      } catch (cause) {
        if (!active() || !modal.open) {
          return;
        }
        const failure = requestFailure(cause);
        if (failure.status === 403 || failure.status === 401) {
          showReadError(cause, entries, () => {});
        } else {
          entries.replaceChildren(
            statusBlock(
              "danger",
              "Run history unavailable",
              withRequestId("Could not load run history. Try again.", failure.requestId),
              [button("Retry", () => void loadRuns(start))],
            ),
          );
        }
      }
    }
    void loadRuns(0);
  }

  void load(0);
  return {
    section,
    servingChanged() {
      // A submitted dialog owns its outcome. Do not close it or let it send again using stale data.
      if (submitted && submitted.modal === dialog) {
        submitted.retire();
      } else {
        dialog?.close();
      }
      offset = 0;
      void load(offset);
    },
    applyOperate(next: boolean | undefined) {
      if (next === false) {
        denyAccess();
      } else if (next === true && access === false) {
        access = true;
        void load(0);
      }
    },
  };
}
