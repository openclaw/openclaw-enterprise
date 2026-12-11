import type {
  PluginBatchResult,
  PluginMarketplaceListing,
  PluginPackagePreview as Preview,
  PublishPluginPackageBody,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure } from "./api-client.mjs";
import { button, dismissOnBackdrop, element, field, withRequestId } from "./dom.mjs";
import { marketplacePicker, type MarketplaceEntry } from "./plugin-marketplace-picker.mjs";

interface PluginImportContext {
  namespaceId: string | null;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

type PackageSource = { archiveBase64: string } | { repositoryUrl: string; commit: string };
type Metadata = { displayName?: string; description?: string };
type Batch = Extract<PublishPluginPackageBody, { selections: unknown }>;

function fileContents(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}

function previewContents(data: Preview) {
  const review = element("div");
  if (data.description) {
    review.append(element("p", {}, data.description));
  }
  for (const [heading, rows] of [
    ["Skills", data.skills],
    [
      "Hosted MCP servers",
      data.mcpServers.map(
        (s) => s.name + " · " + s.url + (s.bearerEnv ? " · Requires " + s.bearerEnv : ""),
      ),
    ],
    ["Excluded components", data.unsupported.map((s) => s.component + " · " + s.reason)],
  ] as const) {
    if (rows.length) {
      review.append(
        element("h4", {}, heading),
        element("ul", {}, ...rows.map((row) => element("li", {}, row))),
      );
    }
  }
  if (data.mcpServers.length) {
    review.append(
      element(
        "p",
        { className: "hint" },
        "When adding this plugin to an Agent, choose tools for each server and connect an account if needed.",
      ),
    );
  }
  if (data.skills.length) {
    review.append(
      element(
        "p",
        { className: "hint" },
        "A workspace skill with the same name can override an imported skill. Review skill names before deployment.",
      ),
    );
  }

  return review;
}

function componentSummary(data: Preview) {
  const skills = data.skills.length;
  const servers = data.mcpServers.length;
  return [
    skills && skills + (skills === 1 ? " skill" : " skills"),
    servers && servers + (servers === 1 ? " MCP server" : " MCP servers"),
    data.unsupported.length && data.unsupported.length + " excluded",
  ]
    .filter(Boolean)
    .join(" · ");
}

function confirmRelease(
  result: Preview | undefined,
  approved: { digest: string; archiveSha256: string },
  commit?: string,
) {
  return (
    result?.digest === approved.digest &&
    result.archiveSha256 === approved.archiveSha256 &&
    (!commit || commit === result.commit)
  );
}

export function pluginImportControl(
  context: PluginImportContext,
  onPublished: () => void,
  options: { footer?: HTMLElement; onWritingChange?(writing: boolean): void } = {},
) {
  const source = element(
    "select",
    {},
    element("option", { value: "archive" }, "Package archive"),
    element("option", { value: "github" }, "GitHub marketplace"),
    element("option", { value: "mcp" }, "MCP server URL"),
  );
  const repository = element("input", {
    type: "url",
    maxLength: 1024,
    placeholder: "https://github.com/owner/repository",
  });
  const ref = element("input", { type: "text", maxLength: 255, placeholder: "Default branch" });
  const github = element(
    "div",
    { hidden: true },
    field({
      label: "GitHub repository URL",
      control: repository,
      help: "Use a public repository or a link to its marketplace.json file.",
    }),
    field({ label: "Branch, tag or commit (optional)", control: ref }),
  );
  const mcpUrl = element("input", {
    type: "url",
    maxLength: 2048,
    placeholder: "https://example.com/mcp",
  });
  const mcp = element(
    "div",
    { hidden: true },
    field({
      label: "MCP server URL",
      control: mcpUrl,
      help: "Use an HTTPS endpoint without credentials.",
    }),
  );
  const displayName = element("input", {
    name: "displayName",
    type: "text",
    maxLength: 128,
    placeholder: "Use the plugin name",
  });
  const description = element("textarea", {
    name: "description",
    rows: 2,
    maxLength: 4096,
    placeholder: "What does this plugin do?",
  });
  const archive = element("input", { type: "file", accept: ".tar,.tgz,.tar.gz" });
  const status = element("p", { className: "hint", role: "status" });
  const review = element("div");
  const preview = button("Preview package", () => void submit(false));
  const scope = context.namespaceId === null ? "Installation" : "Namespace";
  const publish = button("Publish to " + scope, () => void submit(true), { tone: "primary" });
  publish.hidden = true;
  const upload = element(
    "div",
    {},
    field({
      label: "Package archive",
      control: archive,
      help: "Choose a plugin or marketplace in a .tar, .tgz or .tar.gz file.",
    }),
  );
  const pickerSlot = element("div");
  const editor = element("select");
  const editTarget = field({ label: "Edit details for", control: editor });
  editTarget.hidden = true;
  const metadata = element(
    "div",
    {},
    editTarget,
    field({ label: "Display name (optional)", control: displayName }),
    field({ label: "Description (optional)", control: description }),
  );
  const actions = options.footer ?? element("div", { className: "form-actions" });
  actions.append(preview, publish);
  const content = element(
    "div",
    { className: "plugin-import" },
    field({ label: "Import from", control: source }),
    upload,
    github,
    mcp,
    pickerSlot,
    metadata,
    review,
    status,
    options.footer ? null : actions,
  );
  const panel = options.footer
    ? content
    : element(
        "details",
        { className: "plugin-import" },
        element("summary", {}, "Import plugin"),
        content,
      );
  const base = pluginReleasePath(context.namespaceId);
  let loaded: PackageSource | undefined;
  let picker: ReturnType<typeof marketplacePicker> | undefined;
  let selected: MarketplaceEntry[] = [];
  let standalone = false;
  const edits = new Map<string, Metadata>();
  let approved: PublishPluginPackageBody | undefined;
  let pending = false;

  function setBusy(value: boolean) {
    pending = value;
    options.onWritingChange?.(value);
    for (const control of [
      source,
      archive,
      repository,
      ref,
      mcpUrl,
      editor,
      displayName,
      description,
      preview,
      publish,
    ]) {
      control.disabled = value;
    }
    if (picker) {
      picker.panel.disabled = value;
    }
  }
  function resetReview() {
    approved = undefined;
    review.replaceChildren();
    preview.hidden = false;
    publish.hidden = true;
    preview.textContent =
      source.value === "github" && !loaded
        ? "Load marketplace"
        : selected.length > 1
          ? "Preview " + selected.length + " plugins"
          : "Preview package";
    status.textContent = "";
  }
  function overrides(): Metadata {
    const name = displayName.value.trim();
    const text = description.value.trim();
    return {
      ...(name && name !== displayName.defaultValue.trim() && { displayName: name }),
      ...(text && text !== description.defaultValue.trim() && { description: text }),
    };
  }
  function showEditor() {
    const item = selected.find((entry) => entry.name === editor.value);
    const values = edits.get(editor.value);
    displayName.defaultValue = item?.name ?? "";
    description.defaultValue = item?.description ?? "";
    displayName.value = values?.displayName ?? displayName.defaultValue;
    description.value = values?.description ?? description.defaultValue;
  }
  function selectionChanged(items: MarketplaceEntry[]) {
    const previous = editor.value;
    selected = items;
    editor.replaceChildren(
      ...items.map(({ name }) =>
        element("option", { value: name, selected: name === previous }, name),
      ),
    );
    editTarget.hidden = items.length < 2;
    metadata.hidden = !!picker && !items.length && !standalone;
    showEditor();
    resetReview();
  }
  function resetMarketplace() {
    loaded = picker = undefined;
    standalone = false;
    edits.clear();
    pickerSlot.replaceChildren();
    selectionChanged([]);
  }
  source.addEventListener("change", () => {
    upload.hidden = source.value !== "archive";
    github.hidden = source.value !== "github";
    mcp.hidden = source.value !== "mcp";
    displayName.placeholder = mcp.hidden ? "Use the plugin name" : "Use the server hostname";
    resetMarketplace();
  });
  repository.addEventListener("input", resetMarketplace);
  ref.addEventListener("input", resetMarketplace);
  archive.addEventListener("change", resetMarketplace);
  editor.addEventListener("change", showEditor);
  mcpUrl.addEventListener("input", resetReview);
  for (const control of [displayName, description]) {
    control.addEventListener("input", () => {
      edits.set(editor.value, overrides());
      resetReview();
    });
  }

  function post(path: string, body: unknown) {
    return context.request(base + path, {
      method: "POST",
      body,
      ...(path && { readOnly: true as const }),
      timeoutMs: 90_000,
    });
  }
  async function loadMarketplace() {
    const branch = ref.value.trim();
    const input =
      source.value === "archive"
        ? { archiveBase64: await fileContents(archive.files![0]!) }
        : { repositoryUrl: repository.value.trim(), ...(branch && { ref: branch }) };
    if (!context.isCurrent()) {
      return;
    }
    const listing = (await post("/marketplace", input)) as PluginMarketplaceListing;
    if (!context.isCurrent()) {
      return;
    }
    if (input.archiveBase64 !== undefined) {
      loaded = input;
    } else {
      if (!listing.commit) {
        throw new Error("Missing marketplace commit");
      }
      loaded = { repositoryUrl: input.repositoryUrl, commit: listing.commit };
      pickerSlot.append(element("p", { className: "resource-id" }, "Commit " + listing.commit));
    }
    standalone = !!listing.standalone;
    if (listing.entries.length) {
      picker = marketplacePicker(listing, (items) => {
        // Apply prefilled text once, only when importing a single entry.
        const initial = edits.get("");
        if (initial && !standalone) {
          if (items.length === 1) {
            edits.set(items[0]!.name, initial);
          }
          edits.delete("");
        }
        selectionChanged(items);
      });
      pickerSlot.append(picker.panel);
      metadata.hidden = !standalone;
    }
    resetReview();
    if (!standalone && !listing.entries.some((item) => item.available)) {
      status.textContent = "No plugins are available in this marketplace.";
    }
  }

  async function previewBatch(input: PackageSource) {
    const selections = selected.map(({ name }) => ({ marketplaceEntry: name, ...edits.get(name) }));
    const { results } = (await post("/preview", { ...input, selections })) as {
      results: PluginBatchResult[];
    };
    if (!context.isCurrent()) {
      return;
    }
    const ready: Batch["selections"] = [];
    const rows = element("div", { className: "plugin-import-review" });
    const skipped = element("details", { className: "plugin-import-skipped" });
    for (const { marketplaceEntry, preview: data, error } of results) {
      if (!data) {
        skipped.append(
          element(
            "p",
            { className: "hint" },
            marketplaceEntry + " · " + (error ?? "Preview unavailable"),
          ),
        );
        continue;
      }
      const reason =
        "commit" in input && input.commit !== data.commit
          ? "Commit changed"
          : !data.skills.length && !data.mcpServers.length
            ? "No supported components"
            : undefined;
      if (!reason) {
        ready.push({
          marketplaceEntry,
          ...edits.get(marketplaceEntry),
          digest: data.digest,
          archiveSha256: data.archiveSha256,
        });
      }
      const label = data.name + " · " + (reason ?? componentSummary(data));
      (reason ? skipped : rows).append(
        element("details", {}, element("summary", {}, label), previewContents(data)),
      );
    }
    const heading = element(
      "h3",
      { tabindex: -1 },
      ready.length + " of " + selections.length + " plugins ready",
    );
    if (skipped.childElementCount) {
      skipped.prepend(element("summary", {}, "Skipped (" + skipped.childElementCount + ")"));
      rows.prepend(skipped);
    }
    review.replaceChildren(heading, rows);
    if (ready.length) {
      approved = { ...input, selections: ready };
      publish.textContent = "Publish " + ready.length + " to " + scope;
    }
    status.textContent =
      ready.length < selections.length
        ? "Only ready plugins will be published."
        : "Review the plugins before publishing.";
  }

  async function inspect() {
    if (source.value !== "mcp" && !loaded) {
      await loadMarketplace();
      if (!context.isCurrent() || picker || !standalone) {
        return;
      }
    }
    if (loaded && selected.length > 1) {
      await previewBatch(loaded);
    } else {
      const entry = selected[0]?.name;
      const input = loaded
        ? { ...loaded, ...(entry && { marketplaceEntry: entry }) }
        : { mcpUrl: mcpUrl.value.trim() };
      const body = { ...input, ...overrides() };
      const result = (await post("/preview", body)) as Preview;
      if (!context.isCurrent()) {
        return;
      }
      if ("commit" in body && result.commit !== body.commit) {
        resetMarketplace();
        status.textContent =
          "The preview did not match the selected commit. Load the marketplace again.";
        return;
      }
      review.replaceChildren(
        element("h3", { tabindex: -1 }, result.name + (result.version ? " " + result.version : "")),
        previewContents(result),
      );
      if (result.skills.length || result.mcpServers.length) {
        approved = { ...body, digest: result.digest, archiveSha256: result.archiveSha256 };
        publish.textContent = "Publish to " + scope;
      }
      status.textContent = approved
        ? "Review the components before publishing this release."
        : "This package has no components supported on this Harness.";
    }
    preview.hidden = !!approved;
    publish.hidden = !approved;
    review.querySelector("h3")?.focus();
    review.scrollIntoView({ block: "start" });
  }

  async function publishApproved(body: PublishPluginPackageBody) {
    const result = await post("", body);
    if (!context.isCurrent()) {
      return;
    }
    const commit = "commit" in body ? body.commit : undefined;
    if ("selections" in body) {
      const { results } = result as { results: PluginBatchResult[] };
      const byName = new Map(results.map((item) => [item.marketplaceEntry, item]));
      const saved = new Set<string>();
      const failures: HTMLElement[] = [];
      for (const item of body.selections) {
        const response = byName.get(item.marketplaceEntry);
        if (confirmRelease(response?.preview, item, commit)) {
          saved.add(item.marketplaceEntry);
        } else {
          failures.push(
            element(
              "li",
              {},
              item.marketplaceEntry +
                " · " +
                (response?.error ?? "Check the catalog to confirm publication."),
            ),
          );
        }
      }
      const skipped = review.querySelector(".plugin-import-skipped");
      picker?.markPublished(saved);
      if (skipped) {
        review.append(skipped);
      }
      status.textContent =
        "Published " +
        saved.size +
        (saved.size === 1 ? " plugin" : " plugins") +
        " to this " +
        scope +
        "’s plugin catalog." +
        (selected.length ? " " + selected.length + " still selected." : "");
      if (failures.length) {
        review.append(element("ul", {}, ...failures));
      }
    } else {
      const confirmed = confirmRelease(result as Preview, body, commit);
      resetMarketplace();
      for (const control of [archive, repository, ref, mcpUrl]) {
        control.value = "";
      }
      status.textContent = confirmed
        ? "Release published to this " + scope + "’s plugin catalog."
        : "Publication outcome is unknown. Refresh the " +
          scope +
          " plugin catalog to check whether the release was saved.";
    }
    status.scrollIntoView({ block: "nearest" });
    onPublished();
  }

  async function submit(publishing: boolean) {
    if (pending || !context.isCurrent() || (publishing && !approved)) {
      return;
    }
    if (!publishing) {
      resetReview();
      const file = archive.files?.[0];
      if (source.value === "archive" && (!file || file.size > 16 * 1024 * 1024)) {
        status.textContent = "Choose a package archive of at most 16 MiB.";
        archive.focus();
        return;
      }
      if (source.value === "github" && !repository.value.trim()) {
        status.textContent = "Enter a GitHub repository URL.";
        repository.focus();
        return;
      }
      if (loaded && !selected.length && !standalone) {
        status.textContent = "Choose an available plugin.";
        picker?.search.focus();
        return;
      }
      if (source.value === "mcp" && !mcpUrl.value.trim()) {
        status.textContent = "Enter an MCP server URL.";
        mcpUrl.focus();
        return;
      }
    }
    const loading = !loaded && source.value !== "mcp";
    setBusy(true);
    status.textContent = publishing
      ? "Publishing…"
      : loading && source.value === "github"
        ? "Loading marketplace…"
        : "Inspecting package…";
    try {
      if (publishing && approved) {
        await publishApproved(approved);
      } else {
        await inspect();
      }
    } catch (cause) {
      if (context.isCurrent()) {
        const error = requestFailure(cause);
        if (error.status === 401) {
          context.onExpired();
        } else {
          status.textContent = withRequestId(
            error.serverMessage ??
              (publishing
                ? "Could not confirm publication. Check the plugin catalog before retrying."
                : "Could not inspect this source. Check the details and try again."),
            error.requestId,
          );
        }
      }
    } finally {
      setBusy(false);
      if (loading && context.isCurrent() && picker) {
        picker.search.focus({ preventScroll: true });
        pickerSlot.scrollIntoView({ block: "start" });
      }
    }
  }
  return panel;
}

export type PublicationScope = { id: string | null; name: string };

export function pluginReleasePath(namespaceId: string | null) {
  return namespaceId === null
    ? "/plugin-releases"
    : `/namespaces/${encodeURIComponent(namespaceId)}/plugin-releases`;
}

export function openPluginImport(
  context: Omit<PluginImportContext, "namespaceId"> & { view: HTMLElement },
  opener: HTMLButtonElement,
  scopes: readonly PublicationScope[],
  onPublished?: (scope: PublicationScope) => void,
) {
  const title = scopes.length === 1 ? `Import plugin into ${scopes[0]!.name}` : "Import plugin";
  const dialog = element("dialog", {
    className: "dialog dialog--framed plugin-import-dialog",
    "aria-label": title,
  });
  const close = button("Close", () => dialog.close());
  const target = element(
    "select",
    {},
    ...scopes.map(({ id, name }) =>
      element(
        "option",
        { value: id === null ? "installation" : "namespace" },
        id === null ? "Installation" : `Namespace · ${name}`,
      ),
    ),
  );
  const form = element("div");
  const footer = element("div", { className: "dialog-actions" });
  function mount() {
    const scope = scopes[target.selectedIndex]!;
    // A preview belongs to the scope where the caller requested it.
    footer.replaceChildren(close);
    form.replaceChildren(
      pluginImportControl(
        {
          namespaceId: scope.id,
          request: context.request,
          isCurrent: () => context.isCurrent() && dialog.open,
          onExpired: context.onExpired,
        },
        () => onPublished?.(scope),
        {
          footer,
          onWritingChange(value) {
            target.disabled = close.disabled = value;
          },
        },
      ),
    );
  }
  target.addEventListener("change", mount);
  mount();
  dialog.append(
    element("header", { className: "dialog-header" }, element("h2", {}, title)),
    element(
      "div",
      { className: "dialog-body" },
      scopes.length > 1 ? field({ label: "Publish to", control: target }) : null,
      form,
    ),
    footer,
  );
  dialog.addEventListener("cancel", (event) => {
    if (close.disabled) {
      event.preventDefault();
    }
  });
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      if (context.isCurrent() && opener.isConnected) {
        opener.focus();
      }
    },
    { once: true },
  );
  dismissOnBackdrop(dialog);
  context.view.append(dialog);
  dialog.showModal();
}
