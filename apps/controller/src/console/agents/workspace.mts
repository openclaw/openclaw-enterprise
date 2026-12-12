import type { AgentRead } from "@openclaw-enterprise/contracts";
import {
  type createApiClient,
  namedDenial,
  requestFailure,
  responseFields,
} from "../api-client.mjs";
import {
  element,
  button,
  setFieldError,
  setHidden,
  setText,
  setUnavailable,
  statusBlock,
  validateFields,
  requestIdText,
} from "../dom.mjs";
import type { createDraftStore } from "../drafts.mjs";
import {
  WORKSPACE_READ_DENIED,
  WORKSPACE_SAVE_DENIED,
  WORKSPACE_SAVE_REFUSED,
} from "./access-reasons.mjs";
import { describeFailure } from "./list.mjs";

const workspaceFiles = [
  {
    name: "AGENTS.md",
    label: "Instructions",
    title: "Working instructions",
    description:
      "Working instructions and workspace conventions: startup steps, tool use, memory practices, and rules for completing tasks.",
  },
  {
    name: "SOUL.md",
    label: "Personality",
    title: "Personality and behavior",
    description:
      "The Agent’s personality, tone, values, and behavioral boundaries. Use this file to guide how it communicates and approaches its work.",
  },
  {
    name: "IDENTITY.md",
    label: "Identity",
    title: "Name and appearance",
    description:
      "The Agent’s name, persona, emoji, and avatar. Use this file for how the Agent identifies and presents itself.",
  },
  {
    name: "USER.md",
    label: "User context",
    title: "User preferences and context",
    description:
      "Stable preferences and background about the person this Agent supports, such as communication style and ongoing work. This is Agent-wide context, shared across its workspace.",
  },
];
// Shown when the caller's permission answer denies Agent operate, which saving a file needs.
const OPERATE_DENIED = WORKSPACE_SAVE_DENIED;

interface WorkspaceContext {
  request: ReturnType<typeof createApiClient>;
  drafts: ReturnType<ReturnType<typeof createDraftStore>["scope"]>;
  isCurrent(): boolean;
  onExpired(): void;
}

interface WorkspaceDraft {
  text: string;
  baseline: string | undefined;
  editBaseline: string | undefined;
  outcomeUnknown: boolean;
}

type FileFailure = ReturnType<typeof requestFailure>;

// The API's workspace file rule (normalizeInitialWorkspaceFiles in
// packages/contracts/src/workspace-setup.ts and the workspace file write route): valid Unicode,
// no NUL, at most 16 KiB of UTF-8.
const WORKSPACE_FILE_MAX_BYTES = 16384;

/**
 * Why the API would refuse `content` for the workspace file `name`, naming the file and only the
 * rule it breaks, or "" when it would accept it. The Workspace tab and Create Agent's initial
 * workspace files share it (findings 2341, 2366).
 */
export function workspaceFileProblem(name: string, content: string) {
  if (content.includes("\0") || !content.isWellFormed()) {
    return `Use valid Unicode without NUL characters in ${name}.`;
  }
  if (new TextEncoder().encode(content).length > WORKSPACE_FILE_MAX_BYTES) {
    return `Use at most 16 KiB (16,384 UTF-8 bytes) in ${name}.`;
  }
  return "";
}

const WORKSPACE_READ_FAILED = "This file could not be read.";
const WORKSPACE_API_UNREACHABLE =
  "The request did not reach the API. Check your connection, then reload this file.";

function fileError(error: FileFailure, writing: boolean, failure: unknown) {
  // A file read can return 503 even when the Gateway answers.
  const { name } = responseFields(failure);
  let text =
    error.status === 409 || error.status === 429
      ? describeFailure(error)
      : error.status === undefined && (name === "TypeError" || name === "TimeoutError")
        ? WORKSPACE_API_UNREACHABLE
        : WORKSPACE_READ_FAILED;
  if (error.status === 403) {
    // Saving a file is an Agent operate action (finding 1540); reading one is Agent read, unless
    // the API names another grant.
    text = writing ? WORKSPACE_SAVE_REFUSED : (namedDenial(error) ?? WORKSPACE_READ_DENIED);
  }
  if (error.status === 404) {
    text = "File unavailable or missing. Check Agent access before creating it.";
  }
  if (error.status === 400 || error.status === 413) {
    text =
      "The file was rejected. Use valid Unicode without NUL characters, within 16 KiB of UTF-8 content.";
  }
  if (writing && unanswered(error.status)) {
    text =
      "Outcome unknown. Your write may have succeeded. Reload this file and review its current contents before saving again.";
  }
  // A new request ID must not rewrap the same failure and move the actions below it.
  return error.requestId
    ? [
        text,
        " ",
        element("span", { className: "workspace-request-id" }, requestIdText(error.requestId)),
      ]
    : [text];
}

// Only this answer confirms the file itself is absent. A resource or scope 404 does not establish
// the native file's current state.
function confirmsMissingFile(error: FileFailure) {
  return (
    error.status === 404 &&
    error.code === "NOT_FOUND" &&
    error.serverMessage === "The requested workspace file was not found."
  );
}

// Nothing answered for the file itself: the request did not reach the API, or the API or the
// gateway failed. A write then has an unknown outcome, and the section's Retry can repeat a read.
function unanswered(status: number | undefined) {
  return status === undefined || ![400, 403, 404, 409, 413, 429].includes(status);
}

// Returns the section and `refresh`, which rereads the files in place after another version
// becomes current. `operateAllowed` is the caller's Agent operate answer: when it is false, every
// Save is marked unavailable with the reason before the reader edits anything (finding 521). A
// missing answer leaves Save on its usual path; the API still refuses the write.
export function renderWorkspaceFiles(
  context: WorkspaceContext,
  agent: Pick<AgentRead, "activeRevisionId">,
  path: string,
  operateAllowed?: Promise<boolean | undefined> | null,
  compact = () => false,
) {
  const refreshers: Array<() => Promise<void>> = [];
  const denials: Array<() => void> = [];
  const restorations: Array<() => void> = [];
  let operateDenied = false;
  const section = element(
    "section",
    { className: "workspace-files" },
    element("h2", {}, "Workspace files"),
  );
  const saveNote = statusBlock(
    "info",
    null,
    "These files belong to the Agent's live workspace. Saving replaces one file immediately and does not change Configuration or Agent versions. Concurrent writes use the last saved contents.",
    [],
    { role: null },
  );
  section.append(saveNote);
  const operateNote = element("p", {
    id: "workspace-operate-denied",
    className: "muted",
    role: "status",
    hidden: true,
  });
  section.append(operateNote);
  if (!agent.activeRevisionId) {
    section.append(
      element(
        "p",
        { className: "muted", role: "status" },
        "Workspace files require a deployed Agent with a current version and a reachable gateway. Deploy the Agent to read or edit them.",
      ),
    );
    return { section, refresh: () => {} };
  }
  const selectionKey = "workspace:selection";
  const retainedSelection = context.drafts.get(selectionKey);
  let selectedFile =
    workspaceFiles.find((file) => file.name === retainedSelection)?.name ?? "AGENTS.md";
  context.drafts.track(selectionKey, () => selectedFile);
  context.drafts.unsavedWhen(selectionKey, () => false);
  const fileTabs = element("div", {
    className: "workspace-file-tabs",
    role: "tablist",
    "aria-label": "Workspace file",
  });
  const fileSelect = element("select", { id: "workspace-file-picker" });
  const mobilePicker = element(
    "div",
    { className: "workspace-file-mobile" },
    element("label", { for: fileSelect.id }, "Workspace file"),
    fileSelect,
  );
  const title = element("h3");
  const description = element("p", { id: "workspace-file-description" });
  const surface = element(
    "div",
    { className: "workspace-picker-surface" },
    fileTabs,
    mobilePicker,
    element(
      "div",
      { className: "workspace-file-intro" },
      title,
      description,
      element(
        "p",
        { className: "workspace-file-switch-note" },
        "Switching files keeps unsaved edits. Save applies only to the selected file.",
      ),
    ),
  );
  section.append(surface);
  const choices: Array<{
    name: string;
    title: string;
    description: string;
    tab: HTMLButtonElement;
    panel: HTMLElement;
  }> = [];
  // Reads that nothing answered and that Retry can repeat, by file. One notice above the files
  // names them, and none of them is marked Needs attention. Each file still shows its own reason.
  const unreached = new Map<string, () => Promise<void>>();
  // Reads in progress. The notice waits for them, so files that fail together are announced once.
  let reading = 0;
  // A read leaves the offer as soon as it starts. New failures join only when all reads settle.
  let offered = new Map(unreached);
  let retryingGroup = false;
  function startReads(...reads: Array<() => Promise<void>>) {
    for (const read of reads) {
      void read();
    }
    // Publish one offer after the whole group has started.
    if (context.isCurrent() && reading) {
      showUnreached();
    }
  }
  const retry = button("Retry", () => startReads(...offered.values()));
  const unreachedText = element("p", { className: "status-body" });
  const unreachedNotice = statusBlock("danger", null, unreachedText, [retry]);
  // The alert stays in the page with no content, so the text written into it is announced.
  const unreachedParts = [...unreachedNotice.childNodes];
  unreachedNotice.replaceChildren();
  function retryMessage() {
    const names = workspaceFiles.map(({ name }) => name).filter((name) => offered.has(name));
    const listed =
      names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    return names.length
      ? `${listed} could not be read. Retry reads ${names.length > 1 ? "them" : "it"} again.`
      : "";
  }
  function showUnreached() {
    if (!reading) {
      offered = new Map(unreached);
      retryingGroup = false;
      unreachedText.style.minBlockSize = "";
    }
    const text = retryMessage() || (retryingGroup ? "Retrying workspace files…" : "");
    setText(unreachedText, text);
    setUnavailable(retry, retryingGroup && !offered.size, unreachedText);
    if (text && !unreachedNotice.hasChildNodes()) {
      unreachedNotice.append(...unreachedParts);
    } else if (!text && unreachedNotice.hasChildNodes()) {
      const held = document.activeElement === retry;
      unreachedNotice.replaceChildren();
      if (held && context.isCurrent()) {
        const tab = choices.find((file) => file.name === selectedFile)?.tab;
        const picker = tab?.offsetParent ? tab : fileSelect;
        picker.focus();
      }
    }
  }
  surface.before(unreachedNotice);
  function chooseFile(name: string) {
    const chosen = choices.find((file) => file.name === name);
    if (!chosen) {
      return;
    }
    selectedFile = name;
    fileSelect.value = name;
    title.textContent = chosen.title;
    description.textContent = chosen.description;
    for (const file of choices) {
      const active = file === chosen;
      file.panel.hidden = !active;
      file.tab.setAttribute("aria-selected", String(active));
      file.tab.tabIndex = active ? 0 : -1;
    }
  }
  fileSelect.addEventListener("change", () => chooseFile(fileSelect.value));
  fileTabs.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const at = choices.findIndex((file) => file.tab === document.activeElement);
    const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: choices.length - 1 }[
      event.key
    ];
    if (at < 0 || next === undefined) {
      return;
    }
    event.preventDefault();
    const file = choices[(next + choices.length) % choices.length];
    if (file) {
      chooseFile(file.name);
      file.tab.focus();
    }
  });
  for (const file of workspaceFiles) {
    const { name, label } = file;
    const fileId = `workspace-choice-${name.toLowerCase().replace(".", "-")}`;
    const badge = element("span", {
      className: "badge workspace-file-badge",
      id: `${fileId}-status`,
      hidden: true,
    });
    const tab = button("", () => chooseFile(name), {
      className: "workspace-file-tab",
      id: `${fileId}-tab`,
      role: "tab",
      "aria-label": `${label} · ${name}`,
      "aria-controls": `${fileId}-panel`,
      "aria-describedby": badge.id,
    });
    tab.append(
      element("span", { className: "workspace-file-role" }, label),
      element("code", { className: "workspace-file-name" }, name),
      badge,
    );
    const option = element("option", { value: name }, `${label} · ${name}`);
    fileTabs.append(tab);
    fileSelect.append(option);
    const draftKey = `workspace:${name}`;
    const retained = context.drafts.get(draftKey) as WorkspaceDraft | undefined;
    const endpoint = `${path}/workspace/files/${encodeURIComponent(name)}`;
    async function readFile(): Promise<string> {
      const file = responseFields(await context.request(endpoint, { expectedStatus: 200 }));
      if (file.name !== name || typeof file.content !== "string") {
        throw new Error("Workspace response did not identify the requested file");
      }
      return file.content;
    }

    const editor = element("textarea", {
      id: `workspace-${name}`,
      rows: "10",
      spellcheck: "false",
      className: "configuration-editor",
      disabled: true,
      "aria-describedby": `workspace-${name}-hint ${description.id}`,
    });
    const status = element("p", { className: "hint", role: "status" }, `Loading ${name}…`);
    const errorNotice = statusBlock("danger", null, null);
    let pending = false;
    let retrying = false;
    let loaded = false;
    let baseline: string | undefined;
    // Save compares against the latest read. A dirty draft keeps the version its edits began on.
    let editBaseline = retained?.editBaseline;
    let outcomeUnknown = retained?.outcomeUnknown ?? false;
    let writing = false;
    let initialized = false;
    // Counts reads and saves, so an in-place reread never overwrites a later answer.
    let operations = 0;
    let refreshAfterPending = false;
    // Set while the status says a reread failed, so a later good reread clears it (finding 1878).
    let rereadFailed = false;
    context.drafts.track(draftKey, (): WorkspaceDraft | undefined => {
      if (!loaded && !initialized) {
        return retained;
      }
      return writing || outcomeUnknown || editor.value !== (baseline ?? "")
        ? { text: editor.value, baseline, editBaseline, outcomeUnknown: outcomeUnknown || writing }
        : undefined;
    });
    // A secondary button: the view's one primary action is the draft's Deploy new version or
    // a deployment recovery, not each file's Save (finding 1968).
    const save = element("button", { type: "submit", disabled: true }, `Save ${name}`);
    const reload = button(`Reload ${name}`, () => startReads(() => load(true)));
    // The closed phone picker can clip the state. Its option already names it for screen readers.
    const editorBadge = element("span", {
      className: "badge",
      "aria-hidden": "true",
      hidden: true,
    });
    const changedFile = `${name} changed since you started editing. Save replaces the current file with your edits. Reload discards your edits.`;
    const missingCreate = `${name} is missing. Save to create it.`;
    const missingText = () => (operateDenied ? `${name} is missing.` : missingCreate);
    const form = element(
      "form",
      { className: "agent-card agent-form", novalidate: "" },
      element(
        "div",
        { className: "form-field" },
        element(
          "div",
          { className: "workspace-file-caption" },
          element("label", { for: editor.id }, name),
          editorBadge,
        ),
        editor,
        element(
          "p",
          { id: `workspace-${name}-hint`, className: "hint" },
          "Up to 16 KiB of UTF-8 text. Reload replaces your unsaved edits with the current file.",
        ),
      ),
      status,
      errorNotice,
      element("div", { className: "form-actions" }, reload, save),
    );
    const panel = element(
      "div",
      {
        className: "workspace-file-panel",
        id: `${fileId}-panel`,
        role: "tabpanel",
        "aria-labelledby": tab.id,
      },
      form,
    );
    choices.push({ ...file, tab, panel });
    surface.append(panel);
    const updateControls = () => {
      editor.disabled = pending || !loaded;
      // The file stays readable and selectable, but an edit no Save can keep is not offered.
      editor.readOnly = operateDenied;
      reload.disabled = pending;
      const hideSave = compact() && operateDenied;
      const saveFocused = document.activeElement === save;
      save.hidden = hideSave;
      if (hideSave && saveFocused) {
        reload.focus({ preventScroll: true });
      }
      save.disabled =
        !operateDenied && (pending || !loaded || outcomeUnknown || editor.value === baseline);
      if (operateDenied) {
        save.setAttribute("aria-disabled", "true");
        save.setAttribute("aria-describedby", operateNote.id);
      } else {
        save.removeAttribute("aria-disabled");
        save.removeAttribute("aria-describedby");
      }
      const dirty = loaded && editor.value !== (baseline ?? "");
      if (loaded && !dirty && !outcomeUnknown) {
        editBaseline = baseline;
        if (status.textContent === changedFile) {
          status.textContent = "";
        }
      }
      if (retrying) {
        return;
      }
      const needsAttention =
        (Boolean(errorNotice.textContent) && !unreached.has(name)) || rereadFailed;
      let state = "";
      let tone = "neutral";
      if (outcomeUnknown) {
        state = "Check save";
        tone = "warning";
      } else if (pending) {
        state = writing ? "Saving" : "Loading";
      } else if (needsAttention) {
        state = "Needs attention";
        tone = "danger";
      } else if (dirty) {
        state = "Unsaved";
        tone = "warning";
      } else if (loaded && baseline === undefined) {
        state = "Missing";
        tone = "warning";
      } else if (operateDenied && !compact()) {
        state = "Read-only";
      }
      for (const indicator of [badge, editorBadge]) {
        setText(indicator, state);
        setHidden(indicator, state === "");
        indicator.dataset.tone = tone;
      }
      option.textContent = `${label} · ${name}${state ? ` — ${state}` : ""}`;
    };
    const missingDenied = `${name} is missing.`;
    denials.push(() => {
      if (status.textContent === missingCreate) {
        status.textContent = missingDenied;
      }
      updateControls();
    });
    restorations.push(() => {
      if (status.textContent === missingDenied) {
        status.textContent = missingCreate;
      }
      updateControls();
    });
    editor.addEventListener("input", () => {
      editor.setCustomValidity("");
      updateControls();
    });
    // Save and Reload are disabled while their request runs, which drops focus to the page.
    // Focus that was in this file's form goes back to `target` when the request settles
    // (finding 2366).
    const returnFocus = (held: boolean, target: HTMLElement) => {
      if (held && context.isCurrent() && document.activeElement === document.body) {
        target.focus();
      }
    };
    async function load(discard = false) {
      if (pending || !context.isCurrent()) {
        return;
      }
      const held = form.contains(document.activeElement);
      operations += 1;
      pending = true;
      rereadFailed = false;
      const wasUnreached = unreached.delete(name);
      retrying = wasUnreached && !discard && (offered.size > 0 || retryingGroup);
      offered.delete(name);
      if (retrying) {
        if (!retryingGroup) {
          retryingGroup = true;
          // The shorter progress message must not move the focused button.
          unreachedText.style.minBlockSize = `${unreachedText.getBoundingClientRect().height}px`;
        }
        // The group reports progress. Keep the last error's space without showing its request ID.
        errorNotice.style.visibility = "hidden";
      } else {
        errorNotice.textContent = "";
        status.textContent = `Loading ${name}…`;
      }
      reading += 1;
      updateControls();
      try {
        const content = await readFile();
        if (!context.isCurrent()) {
          return;
        }
        errorNotice.textContent = "";
        editor.value = content;
        // Compare edits in the textarea's LF representation; reading never rewrites the file.
        baseline = editor.value;
        // A file read without an input event drops the last check's error with its validity.
        editor.setCustomValidity("");
        setFieldError(editor, "");
        loaded = true;
        outcomeUnknown = false;
        status.textContent = `${name} loaded.`;
        if (!discard && retained && !initialized) {
          editor.value = retained.text;
          outcomeUnknown = retained.outcomeUnknown;
          if (outcomeUnknown) {
            status.textContent = "Outcome unknown. Reload this file before saving again.";
          } else if (editor.value !== baseline) {
            status.textContent =
              baseline === editBaseline
                ? "Unsaved edits restored. Reload replaces them with the current file."
                : changedFile;
          }
        }
        initialized = true;
      } catch (failure) {
        if (!context.isCurrent()) {
          return;
        }
        const cause = requestFailure(failure);
        if (cause.status === 401) {
          errorNotice.textContent = "";
          context.onExpired();
          return;
        }
        // Explicit Reload can settle an unknown write only when the API confirms file absence.
        const canCreate = confirmsMissingFile(cause) && (discard || !outcomeUnknown);
        if (canCreate) {
          editor.value = !discard && retained ? retained.text : "";
          baseline = !discard && retained ? retained.baseline : undefined;
          initialized = true;
          editor.setCustomValidity("");
          setFieldError(editor, "");
          loaded = true;
          outcomeUnknown = false;
        } else {
          loaded = false;
        }
        status.textContent = canCreate ? missingText() : "";
        errorNotice.replaceChildren(...(canCreate ? [] : fileError(cause, false, failure)));
        // Retry never replaces unsaved edits or settles an unknown save. A file that holds
        // either waits for its own Reload, and Retry reads without Reload's discard, so edits
        // kept from an earlier visit come back.
        if (unanswered(cause.status) && !outcomeUnknown && editor.value === (baseline ?? "")) {
          unreached.set(name, load);
        }
      } finally {
        reading -= 1;
        if (context.isCurrent()) {
          retrying = false;
          errorNotice.style.visibility = "";
          pending = false;
          writing = false;
          updateControls();
          returnFocus(held, reload);
          // A version change during this request may have been answered by the old version.
          if (refreshAfterPending) {
            refreshAfterPending = false;
            startReads(refresh);
          }
          if (!reading) {
            showUnreached();
          }
        }
      }
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (
        operateDenied ||
        pending ||
        !loaded ||
        outcomeUnknown ||
        !context.isCurrent() ||
        editor.value === baseline
      ) {
        return;
      }
      const content = editor.value;
      const problem = workspaceFileProblem(name, content);
      if (problem) {
        editor.setCustomValidity(problem);
        // The error goes under the file, without the browser's bubble (UX plan C3).
        validateFields([editor]);
        return;
      }
      const held = form.contains(document.activeElement);
      operations += 1;
      pending = true;
      writing = true;
      rereadFailed = false;
      updateControls();
      errorNotice.textContent = "";
      status.textContent = `Saving ${name}…`;
      try {
        const saved = responseFields(
          await context.request(endpoint, {
            method: "PUT",
            expectedStatus: 200,
            body: { content },
          }),
        );
        if (!context.isCurrent()) {
          return;
        }
        if (saved.name !== name) {
          throw new Error("Workspace save response did not identify the requested file");
        }
        baseline = content;
        outcomeUnknown = false;
        status.textContent = `${name} saved.`;
      } catch (failure) {
        if (!context.isCurrent()) {
          return;
        }
        const cause = requestFailure(failure);
        if (cause.status === 401) {
          context.onExpired();
          return;
        }
        outcomeUnknown = unanswered(cause.status);
        status.textContent = "";
        errorNotice.replaceChildren(...fileError(cause, true, failure));
      } finally {
        if (context.isCurrent()) {
          pending = false;
          writing = false;
          updateControls();
          returnFocus(held, editor);
          // A version change during this request may have been answered by the old version.
          if (refreshAfterPending) {
            refreshAfterPending = false;
            startReads(refresh);
          }
        }
      }
    });
    // Rereads a file the reader has not changed without disabling its editor, so focus and caret
    // stay; unsaved edits and an unknown save outcome are kept as they are (finding 1836).
    async function refresh() {
      if (!context.isCurrent()) {
        return;
      }
      if (pending) {
        refreshAfterPending = true;
        return;
      }
      if (!loaded) {
        // A first read that failed is retried. After an explicit Reload failed, an unknown save
        // outcome still waits for the reader's next Reload.
        if (!initialized) {
          await load();
        }
        return;
      }
      const shown = editor.value;
      if (outcomeUnknown || shown !== (baseline ?? "")) {
        return;
      }
      // Only a file the API confirms is missing can be edited without a baseline.
      const missing = baseline === undefined;
      const started = (operations += 1);
      let content: string;
      try {
        content = await readFile();
      } catch (failure) {
        if (!context.isCurrent() || operations !== started) {
          return;
        }
        const cause = requestFailure(failure);
        if (cause.status === 401) {
          context.onExpired();
          return;
        }
        if (missing && confirmsMissingFile(cause)) {
          // Still missing, and nothing new failed (finding 1878). After a Reload the status, not
          // the error, says the file is missing, so unless an error is shown, a failed reread's
          // status gives way to that notice again rather than to nothing (finding 1885).
          if (rereadFailed) {
            rereadFailed = false;
            status.textContent = errorNotice.textContent ? "" : missingText();
            updateControls();
          }
          return;
        }
        // The file stays as last read, and the reader learns it may be out of date.
        status.textContent = `${name} could not be reread. Reload to check its current contents.`;
        rereadFailed = true;
        updateControls();
        return;
      }
      if (!context.isCurrent() || operations !== started || pending || editor.value !== shown) {
        return;
      }
      // An identical value leaves the caret where it was. A different one moves it to the end, where
      // the next key would land, so a reader who clicked into the file without editing gets caret
      // and scroll back at the same offsets; setSelectionRange clamps them to the new length
      // (finding 1889).
      const focused = editor.ownerDocument.activeElement === editor;
      const { selectionStart, selectionEnd, selectionDirection, scrollTop } = editor;
      editor.value = content;
      if (focused && editor.value !== shown) {
        editor.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        editor.scrollTop = scrollTop;
      }
      baseline = editor.value;
      if (missing || baseline !== shown) {
        errorNotice.textContent = "";
        status.textContent = `${name} reloaded with its current contents.`;
        rereadFailed = false;
        updateControls();
      } else {
        clearRereadFailure();
      }
    }
    // A reread that answered clears the status left by an earlier failed one.
    function clearRereadFailure() {
      if (rereadFailed) {
        rereadFailed = false;
        status.textContent = "";
        updateControls();
      }
    }
    refreshers.push(refresh);
    void load();
  }
  chooseFile(selectedFile);
  // An answer already settled applies before this section is first painted. It also applies while
  // the tab is parked (another tab is shown), since the page restores these nodes on return; it
  // changes only this section's own nodes.
  function applyOperate(allowed: boolean | undefined) {
    const denied = allowed === false;
    const hideNotes = compact() && denied;
    saveNote.hidden = hideNotes;
    operateNote.hidden = !denied || hideNotes;
    if (denied === operateDenied && !denied) {
      return;
    }
    operateDenied = denied;
    if (denied) {
      operateNote.textContent = OPERATE_DENIED;
      operateNote.hidden = compact();
      for (const deny of denials) {
        deny();
      }
      return;
    }
    operateNote.hidden = true;
    operateNote.textContent = "";
    for (const restore of restorations) {
      restore();
    }
  }
  // Once the page has passed a newer answer, a late first answer must not replace it.
  let operateAnswered = false;
  void operateAllowed?.then((allowed) => {
    if (!operateAnswered) {
      applyOperate(allowed);
    }
  });
  return {
    section,
    applyOperate(allowed: boolean | undefined) {
      operateAnswered = true;
      applyOperate(allowed);
    },
    refresh: () => startReads(...refreshers),
  };
}
