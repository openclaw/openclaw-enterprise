import type {
  PluginBatchResult,
  PluginMarketplaceListing,
  PluginPackagePreview as Preview,
  PublishPluginPackageBody,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure } from "./api-client.mjs";
import { button, dismissOnBackdrop, element, field, withRequestId } from "./dom.mjs";
import {
  marketplacePicker,
  pluginMetadata,
  type MarketplaceResult,
  type MarketplaceSelection,
} from "./plugin-marketplace-picker.mjs";
import { pluginComponents } from "./plugin-components.mjs";

interface PluginImportContext {
  namespaceId: string | null;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

type PackageSource = { archiveBase64: string } | { repositoryUrl: string; commit: string };
type Batch = Extract<PublishPluginPackageBody, { selections: unknown }>;

function fileContents(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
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
  options: {
    footer?: HTMLElement;
    onMarketplaceChange?(open: boolean): void;
    onWritingChange?(writing: boolean): void;
  } = {},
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
  const metadata = pluginMetadata();
  const { displayName, description } = metadata;
  const archive = element("input", { type: "file", accept: ".tar,.tgz,.tar.gz" });
  const status = element("p", { className: "hint", role: "status" });
  const review = element("div");
  const rootSlot = element("div");
  let rootComponents: ReturnType<typeof pluginComponents> | undefined;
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
  const sourceFields = element(
    "div",
    {},
    field({ label: "Import from", control: source }),
    upload,
    github,
    mcp,
  );
  const form = element("div", {}, sourceFields, metadata.panel);
  const actions = options.footer ?? element("div", { className: "form-actions" });
  actions.append(preview, publish);
  const content = element(
    "div",
    { className: "plugin-import" },
    form,
    review,
    rootSlot,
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
  const selected = () => picker?.selected() ?? [];
  let standalone = false;
  const reviewed = new Map<string, MarketplaceResult>();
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
      displayName,
      description,
      publish,
    ]) {
      control.disabled = value;
    }
    if (rootComponents) {
      rootComponents.panel.disabled = value;
    }
    preview.disabled = value || previewBlocked();
    if (picker) {
      picker.panel.disabled = value;
    }
  }
  function previewBlocked(count = selected().length) {
    return !count && ((!!picker && !standalone) || !!rootComponents?.empty());
  }
  function resetReview() {
    reviewed.clear();
    approved = undefined;
    if (source.value === "mcp") {
      rootSlot.replaceChildren();
      rootComponents = undefined;
    }
    const count = selected().length;
    metadata.panel.hidden =
      (source.value === "github" && !loaded) || (!!picker && (count > 0 || !standalone));
    rootSlot.hidden = count > 0;
    preview.disabled = pending || previewBlocked(count);
    review.replaceChildren();
    preview.hidden = false;
    publish.hidden = true;
    preview.textContent =
      source.value === "github" && !loaded
        ? "Load marketplace"
        : count > 1
          ? "Preview " + count + " plugins"
          : "Preview package";
    status.textContent = "";
  }
  function resetMarketplace() {
    if (picker) {
      options.onMarketplaceChange?.(false);
      form.replaceChildren(sourceFields, metadata.panel);
      rootSlot.after(status);
    }
    rootSlot.replaceChildren();
    rootComponents = undefined;
    loaded = picker = undefined;
    standalone = false;
    displayName.value = description.value = "";
    resetReview();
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
  mcpUrl.addEventListener("input", resetReview);
  metadata.panel.addEventListener("input", resetReview);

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
    }
    standalone = !!listing.standalone;
    if (listing.entries.length) {
      const snapshot = loaded;
      picker = marketplacePicker(listing, {
        async inspect(marketplaceEntry) {
          return (await post("/preview", { ...snapshot, marketplaceEntry })) as Preview;
        },
        sourceName:
          "repositoryUrl" in loaded
            ? loaded.repositoryUrl.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "")
            : archive.files![0]!.name,
        status,
        changeSource() {
          resetMarketplace();
          source.focus();
        },
        onChange: resetReview,
      });
      form.replaceChildren(picker.panel);
      if (standalone) {
        form.append(metadata.panel);
      }
      options.onMarketplaceChange?.(true);
    }
    resetReview();
    if (!standalone && !listing.entries.some((item) => item.available)) {
      status.textContent = "No plugins are available in this marketplace.";
    }
  }

  async function previewBatch(input: PackageSource, selections: MarketplaceSelection[]) {
    const { results } = (await post("/preview", { ...input, selections })) as {
      results: PluginBatchResult[];
    };
    if (!context.isCurrent()) {
      return;
    }
    const ready: Batch["selections"] = [];
    const byName = new Map(results.map((item) => [item.marketplaceEntry, item]));
    for (const item of selections) {
      const result = byName.get(item.marketplaceEntry);
      const data = result?.preview;
      const error = !data
        ? (result?.error ?? "Preview unavailable")
        : "commit" in input && input.commit !== data.commit
          ? "Commit changed"
          : !data.skills.length && !data.mcpServers.length
            ? "No supported components"
            : undefined;
      reviewed.set(item.marketplaceEntry, {
        ...(data && { preview: data }),
        ...(error && { error }),
      });
      if (data && !error) {
        ready.push({ ...item, digest: data.digest, archiveSha256: data.archiveSha256 });
      }
    }
    picker?.renderResults(ready.length + " of " + selections.length + " plugins ready", reviewed);
    if (ready.length) {
      approved = { ...input, selections: ready };
      publish.textContent = "Publish " + ready.length + " to " + scope;
    }
    status.textContent = "";
  }

  async function inspect() {
    if (source.value !== "mcp" && !loaded) {
      await loadMarketplace();
      if (!context.isCurrent() || picker || !standalone) {
        return;
      }
    }
    const selections = selected();
    if (loaded && selections.length > 1) {
      await previewBatch(loaded, selections);
    } else {
      const entry = selections[0];
      const body = {
        ...(loaded ?? { mcpUrl: mcpUrl.value.trim() }),
        ...(entry ?? { ...metadata.overrides(), ...rootComponents?.overrides() }),
      };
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
      if (entry && picker) {
        reviewed.set(entry.marketplaceEntry, {
          preview: result,
          ...(!result.skills.length &&
            !result.mcpServers.length && { error: "No supported components" }),
        });
        picker.renderResults("Review plugin", reviewed);
      } else {
        review.replaceChildren(
          element(
            "h3",
            { tabindex: -1 },
            result.name + (result.version ? " " + result.version : ""),
          ),
          ...(result.description ? [element("p", {}, result.description)] : []),
        );
        rootComponents ??= pluginComponents(
          result,
          loaded
            ? () => {
                resetReview();
                status.textContent = rootComponents?.empty()
                  ? "Select at least one skill or MCP server."
                  : "Preview your changes before publishing.";
              }
            : undefined,
        );
        rootSlot.replaceChildren(rootComponents.panel);
        review.querySelector("h3")?.focus();
        review.scrollIntoView({ block: "start" });
      }
      if (result.skills.length || result.mcpServers.length) {
        approved = { ...body, digest: result.digest, archiveSha256: result.archiveSha256 };
        publish.textContent = "Publish to " + scope;
      }
      status.textContent = entry
        ? ""
        : approved
          ? "Review the components before publishing this release."
          : "This package has no components supported on this Harness.";
    }
    preview.hidden = !!approved;
    publish.hidden = !approved;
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
      let saved = 0;
      for (const item of body.selections) {
        const response = byName.get(item.marketplaceEntry);
        if (confirmRelease(response?.preview, item, commit)) {
          saved++;
          reviewed.set(item.marketplaceEntry, {
            ...reviewed.get(item.marketplaceEntry),
            published: true,
          });
        } else {
          reviewed.set(item.marketplaceEntry, {
            error: response?.error ?? "Check the catalog to confirm publication.",
          });
        }
      }
      picker?.renderResults("Publication results", reviewed);
      resetReview();
      const remaining = selected().length;
      status.textContent =
        "Published " +
        saved +
        (saved === 1 ? " plugin" : " plugins") +
        " to this " +
        scope +
        "’s plugin catalog." +
        (remaining ? " " + remaining + " still selected." : "");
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
      if (loaded && !selected().length && !standalone) {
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
        picker.panel.scrollIntoView({ block: "start" });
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
  const destination = scopes.length > 1 ? field({ label: "Publish to", control: target }) : null;
  const heading = element("h2", {}, title);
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
          onMarketplaceChange(open) {
            dialog.classList.toggle("dialog--wide", open);
            heading.textContent = open
              ? "Import plugins into " + (scope.id === null ? "Installation" : scope.name)
              : title;
            if (destination) {
              destination.hidden = open;
            }
          },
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
    element("header", { className: "dialog-header" }, heading),
    element("div", { className: "dialog-body" }, destination, form),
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
