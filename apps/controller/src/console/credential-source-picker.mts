import type { CredentialSourceReference } from "@openclaw-enterprise/contracts";
import { namedDenial, requestFailure } from "./api-client.mjs";
import {
  readCredentialSourceMetadata,
  type CredentialSourceSummary,
} from "./credential-source-metadata.mjs";
import {
  button,
  element,
  replaceChildrenIfChanged,
  setDescription,
  setUnavailable,
} from "./dom.mjs";
import { openStaticCredentialSourceDialog } from "./credential-source-dialog.mjs";
import type { createDraftStore } from "./drafts.mjs";
import type { NamespacePageContext } from "./namespaces.mjs";

type PickerContext = Pick<NamespacePageContext, "request" | "isCurrent" | "onExpired"> & {
  namespaceId: string;
  sourceListOwner?: object;
};

// The Agent page and its active tab wrap requests separately. Their pickers can share
// an in-flight read on that page. A later refresh checks access again.
const pendingSourceLists = new WeakMap<object, { namespaceId: string; read: Promise<unknown> }>();
function readSourceList(context: PickerContext) {
  const owner = context.sourceListOwner ?? context;
  const pending = pendingSourceLists.get(owner);
  if (pending?.namespaceId === context.namespaceId) {
    return pending.read;
  }
  const namespaceId = context.namespaceId;
  const read = context
    .request(`/namespaces/${encodeURIComponent(namespaceId)}/credential-sources`)
    .finally(() => {
      if (pendingSourceLists.get(owner)?.read === read) {
        pendingSourceLists.delete(owner);
      }
    });
  pendingSourceLists.set(owner, { namespaceId, read });
  return read;
}

/** Readable static Sources are candidates; the consuming operation checks exact authority and owner support. */
export const staticCredentialSourceSelection = {
  eligible: (source: CredentialSourceSummary) =>
    source.type === "static" && source.state === "ready",
  listStatus: (hasEligible: boolean) =>
    hasEligible
      ? "Listing confirms read access. Using this Source requires exact Credential Source operate permission."
      : "No ready static Credential Sources are readable in this Namespace. Create a Credential Source in Credentials first.",
  listFailure: (cause: unknown) =>
    namedDenial(cause) ??
    requestFailure(cause).serverMessage ??
    "Could not load Credential Sources. Retry the Source list.",
};

/** Discover readable Sources and let the caller define which ones it can bind. */
export function createCredentialSourcePicker<Criteria>(
  context: PickerContext,
  options: {
    id: string;
    label?: string;
    initial?: CredentialSourceReference | null;
    currentId?: string;
    criteria?: Criteria;
    loadOnFocus?: boolean;
    listLabel?: string;
    eligible(source: CredentialSourceSummary, criteria: Criteria | undefined): boolean;
    onCurrentSource?(source: CredentialSourceSummary): void;
    listStatus(hasEligible: boolean, criteria: Criteria | undefined): string;
    listFailure(cause: unknown): string;
    // Return false for a choice that stays in the picker, such as OAuth sign-in.
    addNew?: { label: string; initial?: boolean; onCreate(): void | false };
    onChange(source: CredentialSourceReference | null): void;
  },
) {
  const addNewValue = "new";
  let selected = options.initial ?? null;
  let currentId = options.currentId;
  let confirmedCreated: CredentialSourceSummary | null = null;
  let creating = Boolean(options.addNew?.initial && !selected);
  let addNewLabel = options.addNew?.label;
  let addNewDisabled = false;
  let criteria = options.criteria;
  let sources: CredentialSourceSummary[] = [];
  let loaded = false;
  let loading = false;
  let attempted = false;
  let listError: string | undefined;
  let active = false;
  let disabled = false;
  let disabledReason: HTMLElement | null = null;
  let required = true;
  const hint = element("p", { id: `${options.id}-status`, className: "hint", role: "status" });
  const select = element("select", { id: options.id });
  const listLabel = options.listLabel ?? "Source list";
  const retry = button(`Retry ${listLabel}`, () => void load(true), { tone: "ghost", size: "sm" });
  retry.hidden = true;
  const field = element(
    "div",
    { className: "form-field", hidden: true },
    element("label", { for: select.id }, options.label ?? "Existing Credential Source"),
    select,
    hint,
    retry,
  );
  const eligibleSource = (source: CredentialSourceSummary) => options.eligible(source, criteria);
  const knownSelection = () =>
    selected && (selected.id === currentId || selected.id === confirmedCreated?.id);
  const availableSources = () => {
    const eligible = sources.filter(eligibleSource);
    const created = confirmedCreated;
    return created &&
      eligibleSource(created) &&
      !eligible.some((source) => source.id === created.id)
      ? [...eligible, created]
      : eligible;
  };
  function acceptedSelection() {
    return selected &&
      (knownSelection() ||
        (loaded && sources.some((source) => source.id === selected!.id && eligibleSource(source))))
      ? selected
      : null;
  }
  function showListStatus() {
    // A successful create confirms this reference, not permission to list other Sources.
    hint.textContent =
      listError ??
      (confirmedCreated &&
      eligibleSource(confirmedCreated) &&
      !sources.some((source) => source.id === confirmedCreated?.id)
        ? "Saving checks Credential Source operate permission."
        : options.listStatus(sources.some(eligibleSource), criteria));
  }
  function renderOptions() {
    const eligible = availableSources();
    const choices = [
      element(
        "option",
        { value: "" },
        options.addNew ? "Choose a saved credential" : "Choose a Credential Source",
      ),
      ...eligible.map((source) =>
        element("option", { value: source.id }, `${source.name} · ${source.id}`),
      ),
    ];
    if (
      selected &&
      selected.id === currentId &&
      !eligible.some((source) => source.id === selected!.id)
    ) {
      choices.push(
        element("option", { value: selected.id }, `Current Credential Source · ${selected.id}`),
      );
    }
    if (addNewLabel !== undefined) {
      const add = element("option", { value: addNewValue }, addNewLabel);
      add.disabled = addNewDisabled;
      choices.push(add);
    }
    replaceChildrenIfChanged(select, choices);
    select.value = creating ? addNewValue : (selected?.id ?? "");
    setDescription(select, hint.id, !disabled);
    setUnavailable(
      select,
      disabled || (!loaded && !selected && addNewLabel === undefined),
      disabled ? disabledReason : hint,
    );
    select.required = active && required && !creating;
  }
  async function load(force = false) {
    if (loading || (!force && (loaded || attempted))) {
      return;
    }
    attempted = true;
    loading = true;
    const wasLoaded = loaded;
    if (force) {
      retry.textContent = `Refreshing ${listLabel}…`;
      retry.setAttribute("aria-busy", "true");
    }
    hint.textContent = "Loading readable Credential Sources…";
    renderOptions();
    try {
      const result = await readSourceList(context);
      if (!context.isCurrent()) {
        return;
      }
      if (!Array.isArray(result)) {
        throw new Error("The API did not return a Credential Source list.");
      }
      sources = result.flatMap((value) => {
        const source = readCredentialSourceMetadata(value, context.namespaceId);
        return source ? [source] : [];
      });
      listError = undefined;
      loaded = true;
      if (options.onCurrentSource && selected && selected.id === currentId) {
        const current = sources.find((source) => source.id === currentId);
        if (current) {
          options.onCurrentSource(current);
        }
      }
      if (selected && !knownSelection()) {
        const accepted = acceptedSelection();
        if (!wasLoaded || accepted?.id !== selected.id) {
          selected = accepted;
          options.onChange(selected);
        }
      }
      showListStatus();
      retry.textContent = `Refresh ${listLabel}`;
      retry.hidden = false;
    } catch (error) {
      if (!context.isCurrent()) {
        return;
      }
      const status = requestFailure(error).status;
      if (status === 401) {
        context.onExpired();
        return;
      }
      if (status === 400 || status === 403 || status === 404) {
        sources = [];
        loaded = false;
        if (selected && !knownSelection()) {
          selected = null;
          options.onChange(null);
        }
      }
      retry.textContent = `Retry ${listLabel}`;
      retry.hidden = false;
      listError = options.listFailure(error);
      hint.textContent = listError;
    } finally {
      loading = false;
      retry.removeAttribute("aria-busy");
      if (context.isCurrent()) {
        renderOptions();
      }
    }
  }
  if (options.loadOnFocus) {
    select.addEventListener("focus", () => {
      if (active && !disabled) {
        void load();
      }
    });
  }
  select.addEventListener("change", () => {
    const add = addNewLabel !== undefined && select.value === addNewValue;
    if (add && options.addNew) {
      // Adding a Source is an action. Keep the prior selection until creation succeeds.
      select.value = selected?.id ?? "";
      if (addNewDisabled || disabled || options.addNew.onCreate() !== false) {
        return;
      }
      select.value = addNewValue;
    }
    creating = add;
    selected = creating
      ? null
      : (availableSources().find((source) => source.id === select.value)?.ref ??
        (selected?.id === select.value ? selected : null));
    select.required = active && required && !creating;
    options.onChange(selected);
  });
  renderOptions();
  return {
    field,
    control: select,
    setActive(value: boolean, ...criteriaChange: [] | [Criteria | undefined]) {
      const nextCriteria = criteriaChange.length === 0 ? criteria : criteriaChange[0];
      active = value;
      field.hidden = !value;
      if (nextCriteria !== criteria) {
        criteria = nextCriteria;
        if (
          selected &&
          ((selected.id === confirmedCreated?.id && !eligibleSource(confirmedCreated)) ||
            sources.some((source) => source.id === selected!.id && !eligibleSource(source)))
        ) {
          selected = null;
          options.onChange(null);
        }
        if (loaded && !loading) {
          showListStatus();
        }
      }
      renderOptions();
      if (value && !options.loadOnFocus) {
        void load();
      }
    },
    setDisabled(value: boolean, reason: HTMLElement | null = null) {
      disabled = value;
      disabledReason = reason;
      retry.disabled = value;
      renderOptions();
    },
    setRequired(value: boolean) {
      required = value;
      renderOptions();
    },
    setCurrent(source: CredentialSourceReference | null) {
      currentId = source?.id;
      selected = source;
      creating = false;
      renderOptions();
      options.onChange(selected);
    },
    reset() {
      selected = null;
      creating = false;
      renderOptions();
    },
    selectCreated(source: CredentialSourceSummary) {
      if (source.namespaceId !== context.namespaceId || !eligibleSource(source)) {
        throw new Error("The created Credential Source is not eligible for this field.");
      }
      confirmedCreated = source;
      selected = source.ref;
      creating = false;
      if (!loading) {
        showListStatus();
      }
      renderOptions();
      options.onChange(selected);
    },
    setAddNewLabel(label: string) {
      if (options.addNew && label !== addNewLabel) {
        addNewLabel = label;
        renderOptions();
      }
    },
    setAddNewDisabled(value: boolean) {
      if (addNewDisabled !== value) {
        addNewDisabled = value;
        renderOptions();
      }
    },
    get creating() {
      return creating;
    },
    get source() {
      return acceptedSelection();
    },
    get summary(): CredentialSourceSummary | undefined {
      const source = acceptedSelection();
      if (!source) {
        return undefined;
      }
      return (
        (confirmedCreated?.id === source.id ? confirmedCreated : undefined) ??
        sources.find((item) => item.id === source.id)
      );
    },
  };
}

/** Select or enroll a ready static Source without coupling enrollment to its consumer. */
export function createStaticCredentialSourcePicker<Criteria = never>(
  context: PickerContext & { drafts?: ReturnType<ReturnType<typeof createDraftStore>["scope"]> },
  body: HTMLElement,
  options: {
    id: string;
    label: string;
    initial: CredentialSourceReference | null;
    currentId?: string | null;
    deliveryHint: string;
    loadOnFocus?: boolean;
    listLabel?: string;
    criteria?: Criteria;
    selection?: {
      eligible(source: CredentialSourceSummary, criteria: Criteria | undefined): boolean;
      onCurrentSource?(source: CredentialSourceSummary): void;
      listStatus(hasEligible: boolean, criteria: Criteria | undefined): string;
      listFailure(cause: unknown): string;
    };
    enrollmentPreset?(): "openai" | "codex-pat" | undefined;
    connectionTemplateId?: string | undefined;
    alternateEnrollment?(): { label: string; onCreate(): void } | undefined;
    enrollmentAllowed?(): boolean;
    onChange(source: CredentialSourceReference | null): void;
    onPending(pending: boolean): void;
  },
) {
  const { id, label, initial } = options;
  const enrollmentKey = `credential-source-create-${id}`;
  const retained = context.drafts?.get(enrollmentKey);
  let unresolvedName = typeof retained === "string" ? retained : undefined;
  const currentId =
    options.currentId === undefined ? initial?.id : (options.currentId ?? undefined);
  const selection: NonNullable<typeof options.selection> =
    options.selection ?? staticCredentialSourceSelection;
  const picker = createCredentialSourcePicker<Criteria>(context, {
    ...selection,
    listStatus: (hasEligible, criteria) => {
      if (options.selection) {
        const status = selection.listStatus(hasEligible, criteria);
        return !hasEligible &&
          !options.alternateEnrollment?.() &&
          (options.enrollmentAllowed?.() ?? true)
          ? `${status} Select Add new credential… to create one here.`
          : status;
      }
      return hasEligible
        ? staticCredentialSourceSelection.listStatus(true)
        : "No ready static Credential Sources are readable in this Namespace. Select Add new credential… to create one here.";
    },
    id,
    label,
    addNew: { label: "Add new credential…", onCreate: openCreate },
    initial,
    ...(options.criteria === undefined ? {} : { criteria: options.criteria }),
    loadOnFocus: options.loadOnFocus ?? false,
    ...(options.listLabel === undefined ? {} : { listLabel: options.listLabel }),
    ...(currentId === undefined ? {} : { currentId }),
    onChange: (source) => {
      options.onChange(source);
      feedback.textContent = "";
      renderEnrollment();
    },
  });
  const feedback = element("p", { className: "hint", role: "status" });
  picker.field.append(feedback);
  function renderEnrollment() {
    const alternate = options.alternateEnrollment?.();
    picker.setAddNewLabel(alternate?.label ?? "Add new credential…");
    picker.setAddNewDisabled(
      (!alternate && unresolvedName !== undefined) || options.enrollmentAllowed?.() === false,
    );
    if (alternate) {
      feedback.textContent = "";
    } else if (unresolvedName !== undefined) {
      feedback.textContent = `The credential save for "${unresolvedName}" could not be confirmed. Check Credential Sources and the credential owner, then reload this page before creating another Source.`;
    }
  }
  function openCreate() {
    const alternate = options.alternateEnrollment?.();
    if (alternate) {
      alternate.onCreate();
      return;
    }
    const preset = options.enrollmentPreset?.();
    openStaticCredentialSourceDialog(context, {
      anchor: picker.control,
      preset,
      connectionTemplateId: options.connectionTemplateId,
      deliveryHint: options.deliveryHint,
      onBusy(pending) {
        options.onPending(pending);
        if (!pending) {
          renderEnrollment();
          body.dispatchEvent(new Event("change"));
        }
      },
      onCreated(source) {
        picker.selectCreated(source);
        feedback.textContent = `Credential Source created: ${source.id}. Using it requires exact Source operate permission.`;
      },
      onUnconfirmed(name) {
        unresolvedName = name;
        if (context.drafts) {
          const capture = () => name;
          context.drafts.track(enrollmentKey, capture);
          context.drafts.unsavedWhen(enrollmentKey, () => false);
          context.drafts.record(enrollmentKey, capture);
        }
      },
    });
  }
  renderEnrollment();
  return Object.assign(picker, { refreshEnrollment: renderEnrollment });
}
