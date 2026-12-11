import type {
  InspectedPluginPackage,
  PublishPluginPackageBody,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure, responseFields } from "./api-client.mjs";
import { button, dismissOnBackdrop, element, field, withRequestId } from "./dom.mjs";

interface PluginImportContext {
  namespaceId: string | null;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

type Preview = Omit<InspectedPluginPackage, "skills"> & {
  skills: readonly string[];
  commit?: string;
};

interface Marketplace {
  commit: string;
  entries: { name: string; description?: string; available: boolean; unavailableReason?: string }[];
}

type Source =
  | { archiveBase64: string; marketplaceEntry?: string }
  | { repositoryUrl: string; commit: string; marketplaceEntry: string }
  | { mcpUrl: string };

function fileContents(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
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
  const selection = element("select");
  const commit = element("p", { className: "resource-id" });
  const picker = element(
    "div",
    { hidden: true },
    field({ label: "Marketplace plugin", control: selection }),
    commit,
  );
  const github = element(
    "div",
    { hidden: true },
    field({
      label: "GitHub repository URL",
      control: repository,
      help: "Use a public repository or a link to its marketplace.json file.",
    }),
    field({ label: "Branch, tag or commit (optional)", control: ref }),
    picker,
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
  const entry = element("input", { type: "text", placeholder: "Entry name", maxLength: 128 });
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
      help: "Choose a .tar, .tgz or .tar.gz file.",
    }),
    field({ label: "Marketplace entry (optional)", control: entry }),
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
    field({ label: "Display name (optional)", control: displayName }),
    field({ label: "Description (optional)", control: description }),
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
  let marketplace: Marketplace | undefined;
  let approved: PublishPluginPackageBody | undefined;
  let pending = false;
  function setBusy(value: boolean) {
    pending = value;
    options.onWritingChange?.(value);
    for (const control of [
      source,
      archive,
      entry,
      repository,
      ref,
      selection,
      mcpUrl,
      displayName,
      description,
      preview,
      publish,
    ]) {
      control.disabled = value;
    }
  }
  function reset() {
    approved = undefined;
    review.replaceChildren();
    preview.hidden = false;
    publish.hidden = true;
    status.textContent = "";
  }
  function setMetadata(name = "", text = "") {
    // Keep text entered before the first selection, but never carry it to another entry.
    if (!name || displayName.defaultValue) {
      displayName.value = description.value = "";
    }
    displayName.defaultValue = name;
    description.defaultValue = text;
    displayName.value ||= name;
    description.value ||= text;
  }
  function resetMarketplace() {
    reset();
    if (marketplace) {
      setMetadata();
    }
    marketplace = undefined;
    picker.hidden = true;
    selection.replaceChildren();
    commit.textContent = "";
    preview.textContent = source.value === "github" ? "Load marketplace" : "Preview package";
  }
  source.addEventListener("change", () => {
    upload.hidden = source.value !== "archive";
    github.hidden = source.value !== "github";
    mcp.hidden = source.value !== "mcp";
    setMetadata();
    displayName.placeholder = mcp.hidden ? "Use the plugin name" : "Use the server hostname";
    resetMarketplace();
  });
  repository.addEventListener("input", resetMarketplace);
  ref.addEventListener("input", resetMarketplace);
  archive.addEventListener("change", reset);
  for (const control of [entry, mcpUrl, displayName, description]) {
    control.addEventListener("input", reset);
  }
  selection.addEventListener("change", () => {
    reset();
    const plugin = marketplace?.entries.find((item) => item.name === selection.value);
    setMetadata(plugin?.name, plugin?.description);
  });

  async function loadMarketplace() {
    const repositoryUrl = repository.value.trim();
    const branch = ref.value.trim();
    const result = (await context.request(base + "/marketplace", {
      method: "POST",
      body: { repositoryUrl, ...(branch ? { ref: branch } : {}) },
      readOnly: true,
    })) as Marketplace;
    if (!context.isCurrent()) {
      return;
    }
    if (!result.commit || !result.entries.some((item) => item.available)) {
      status.textContent =
        "No plugins are available in this repository. Check the marketplace and branch.";
      return;
    }
    marketplace = result;
    selection.replaceChildren(
      element("option", { value: "" }, "Choose a plugin"),
      ...result.entries.map((item) =>
        element(
          "option",
          { value: item.name, disabled: !item.available },
          item.available ? item.name : `${item.name} · ${item.unavailableReason ?? "Unavailable"}`,
        ),
      ),
    );
    commit.textContent = "Commit " + result.commit;
    picker.hidden = false;
    preview.textContent = "Preview package";
    status.textContent = "Choose a plugin to review its contents.";
  }

  async function previewSource(): Promise<Source> {
    if (source.value === "mcp") {
      return { mcpUrl: mcpUrl.value.trim() };
    }
    if (marketplace) {
      return {
        repositoryUrl: repository.value.trim(),
        commit: marketplace.commit,
        marketplaceEntry: selection.value,
      };
    }
    const marketplaceEntry = entry.value.trim();
    return {
      archiveBase64: await fileContents(archive.files![0]!),
      ...(marketplaceEntry ? { marketplaceEntry } : {}),
    };
  }
  function render(data: Preview) {
    const heading = element(
      "h3",
      { tabindex: -1 },
      data.name + (data.version ? " " + data.version : ""),
    );
    review.replaceChildren(heading);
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
    publish.hidden = !data.skills.length && !data.mcpServers.length;
    preview.hidden = !publish.hidden;
    heading.focus();
    review.scrollIntoView({ block: "start" });
  }
  async function submit(publishing: boolean) {
    if (pending || !context.isCurrent() || (publishing && !approved)) {
      return;
    }
    const loading = !publishing && source.value === "github" && !marketplace;
    if (!publishing) {
      reset();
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
      if (
        marketplace &&
        !marketplace.entries.some((item) => item.available && item.name === selection.value)
      ) {
        status.textContent = "Choose an available plugin.";
        selection.focus();
        return;
      }
      if (source.value === "mcp" && !mcpUrl.value.trim()) {
        status.textContent = "Enter an MCP server URL.";
        mcpUrl.focus();
        return;
      }
    }
    setBusy(true);
    status.textContent = publishing ? "Publishing release…" : "Inspecting package…";
    try {
      if (loading) {
        status.textContent = "Loading marketplace…";
        await loadMarketplace();
      } else if (publishing) {
        const result = responseFields(
          await context.request(base, { method: "POST", body: approved }),
        );
        if (context.isCurrent()) {
          const confirmed =
            approved &&
            result.digest === approved.digest &&
            result.archiveSha256 === approved.archiveSha256 &&
            (!("commit" in approved) || result.commit === approved.commit);
          resetMarketplace();
          setMetadata();
          for (const control of [archive, entry, repository, ref, mcpUrl]) {
            control.value = "";
          }
          status.textContent = confirmed
            ? `Release published to this ${scope}’s plugin catalog.`
            : `Publication outcome is unknown. Refresh the ${scope} plugin catalog to check whether the release was saved.`;
          onPublished();
        }
      } else {
        const name = displayName.value.trim();
        const text = description.value.trim();
        const body = {
          ...(await previewSource()),
          ...(name && name !== displayName.defaultValue.trim() && { displayName: name }),
          ...(text && text !== description.defaultValue.trim() && { description: text }),
        };
        if (!context.isCurrent()) {
          return;
        }
        const result = (await context.request(base + "/preview", {
          method: "POST",
          body,
          readOnly: true,
        })) as Preview;
        if (context.isCurrent()) {
          if ("commit" in body && result.commit !== body.commit) {
            resetMarketplace();
            status.textContent =
              "The preview did not match the selected commit. Load the marketplace again.";
            return;
          }
          render(result);
          approved = { ...body, digest: result.digest, archiveSha256: result.archiveSha256 };
          status.textContent = publish.hidden
            ? "This package has no components supported on this Harness."
            : "Review the components before publishing this release.";
        }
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
                ? "Could not publish this release. Retry publication."
                : "Could not inspect this source. Check the details and try again."),
            error.requestId,
          );
        }
      }
    } finally {
      setBusy(false);
      if (loading && marketplace && context.isCurrent()) {
        selection.focus();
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
