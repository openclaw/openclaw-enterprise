import type {
  Namespace,
  PluginBatchResult,
  PluginMarketplaceListing,
  PluginPackagePreview as Preview,
  PublishPluginPackageBody,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure } from "./api-client.mjs";
import { openConnectionTemplateEditor } from "./connection-templates.mjs";
import { isOAuthTemplate, type OAuthTemplate } from "./credential-consent.mjs";
import { openCredentialClientRegistration } from "./oauth-client-registration.mjs";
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
  namespace?: Namespace | undefined;
  installationAdmin?: boolean | null;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

type PackageSource = { archiveBase64: string } | { repositoryUrl: string; commit: string };
type Batch = Extract<PublishPluginPackageBody, { selections: unknown }>;

// Discovery contacts the provider only when the publisher chooses an endpoint.
function offerConnections(context: PluginImportContext, published: Preview[]) {
  if (!context.installationAdmin) {
    return;
  }
  const endpoints = new Map<string, string>();
  for (const plugin of published) {
    for (const { name, url } of plugin.mcpServers) {
      endpoints.set(url, plugin.mcpServers.length > 1 ? plugin.name + " · " + name : plugin.name);
    }
  }
  if (!endpoints.size) {
    return;
  }
  const panel = element(
    "section",
    { "aria-label": "Connect MCP servers" },
    element("h3", {}, "Connect MCP servers (optional)"),
    element(
      "p",
      { className: "hint" },
      "Discover OAuth settings now or set up connections later from Plugins.",
    ),
  );
  const namespaces = context.namespace ? [context.namespace] : [];
  for (const [url, name] of endpoints) {
    const notice = element("span", { role: "status" });
    const actions = element(
      "p",
      { className: "plugin-connection-actions" },
      element("span", { className: "resource-id" }, url),
    );
    function offerRegistration(template: OAuthTemplate) {
      const register = button(
        "Register client",
        () =>
          openCredentialClientRegistration(context, {
            parent: panel,
            namespaces,
            selected: template,
            lockAvailability: true,
            onRegistration(client) {
              register.remove();
              notice.textContent = client
                ? "Client registered · " + client.displayName
                : "Check Credential clients before trying again.";
            },
          }),
        { size: "sm" },
      );
      actions.append(register);
      register.focus();
    }
    const setup = button(
      "Set up OAuth",
      () => {
        openConnectionTemplateEditor(context, {
          parent: panel,
          namespaces,
          currentNamespace: context.namespaceId,
          initialAvailability: context.namespaceId,
          lockAvailability: true,
          prefill: { mcpServerUrl: url, discover: true, displayName: name },
          onSaved(template) {
            notice.textContent = "Template created · " + template.displayName;
            setup.remove();
            if (isOAuthTemplate(template)) {
              offerRegistration(template);
            }
          },
          onUnconfirmed() {
            setup.remove();
            notice.textContent = "Check Connection templates before trying again.";
          },
        });
      },
      { size: "sm" },
    );
    actions.append(setup, notice);
    panel.append(actions);
  }
  return panel;
}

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
  options: {
    footer?: HTMLElement;
    onMarketplaceChange?(open: boolean): void;
    onBusyChange?(busy: boolean, publishing: boolean): void;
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
  const preview = button("Preview package", () => {
    if (form.hidden) {
      resetReview();
      source.focus();
    } else {
      void submit(false);
    }
  });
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
  let standalone = false;
  const reviewed = new Map<string, MarketplaceResult>();
  let approved: PublishPluginPackageBody | undefined;
  let pending = false;
  let connections: HTMLElement | undefined;

  function setBusy(value: boolean, publishing = false) {
    pending = value;
    options.onBusyChange?.(value, publishing);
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
  function previewBlocked(count = picker?.selectedCount ?? 0) {
    return !count && ((!!picker && !standalone) || !!rootComponents?.empty());
  }
  function resetReview() {
    connections?.remove();
    form.hidden = false;
    reviewed.clear();
    approved = undefined;
    if (source.value === "mcp") {
      rootSlot.replaceChildren();
      rootComponents = undefined;
    }
    const count = picker?.selectedCount ?? 0;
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
  async function previewEntries(input: PackageSource, selections: MarketplaceSelection[]) {
    const { results } = (await post("/preview", { ...input, selections })) as {
      results: PluginBatchResult[];
    };
    return new Map(results.map((item) => [item.marketplaceEntry, item]));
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
          const results = await previewEntries(snapshot, [{ marketplaceEntry }]);
          return results.get(marketplaceEntry);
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

  async function previewMarketplace(input: PackageSource, selections: MarketplaceSelection[]) {
    const byName = await previewEntries(input, selections);
    if (!context.isCurrent()) {
      return;
    }
    const ready: Batch["selections"] = [];
    for (const item of selections) {
      const result = byName.get(item.marketplaceEntry);
      const data = result?.preview;
      if (!data) {
        reviewed.set(item.marketplaceEntry, { error: result?.error ?? "Preview unavailable" });
        continue;
      }
      const error =
        !data.skills.length && !data.mcpServers.length ? "No supported components" : undefined;
      reviewed.set(item.marketplaceEntry, { preview: data, ...(error && { error }) });
      if (!error) {
        ready.push({ ...item, digest: data.digest, archiveSha256: data.archiveSha256 });
      }
    }
    const single = selections.length === 1;
    picker?.renderResults(
      single ? "Review plugin" : ready.length + " of " + selections.length + " plugins ready",
      reviewed,
    );
    if (ready.length) {
      approved = { ...input, selections: ready };
      publish.textContent = single
        ? "Publish to " + scope
        : "Publish " + ready.length + " to " + scope;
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
    const selections = picker?.selected() ?? [];
    if (loaded && selections.length) {
      await previewMarketplace(loaded, selections);
    } else {
      const body = {
        ...(loaded ?? { mcpUrl: mcpUrl.value.trim() }),
        ...metadata.overrides(),
        ...rootComponents?.overrides(),
      };
      const result = (await post("/preview", body)) as Preview;
      if (!context.isCurrent()) {
        return;
      }
      review.replaceChildren(
        element("h3", { tabindex: -1 }, result.name + (result.version ? " " + result.version : "")),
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
  }

  async function publishApproved(body: PublishPluginPackageBody) {
    const result = await post("", body);
    if (!context.isCurrent()) {
      return;
    }
    const published: Preview[] = [];
    if ("selections" in body) {
      const { results } = result as { results: PluginBatchResult[] };
      for (const { marketplaceEntry, preview: release, error } of results) {
        if (release) {
          published.push(release);
          reviewed.set(marketplaceEntry, { preview: release, published: true });
        } else {
          reviewed.set(marketplaceEntry, {
            error: error ?? "Check the catalog to confirm publication.",
          });
        }
      }
      picker?.renderResults("Publication results", reviewed);
      resetReview();
      const remaining = picker?.selectedCount ?? 0;
      status.textContent =
        "Published " +
        published.length +
        (published.length === 1 ? " plugin" : " plugins") +
        " to this " +
        scope +
        "’s plugin catalog." +
        (remaining ? " " + remaining + " still selected." : "");
    } else {
      published.push(result as Preview);
      resetMarketplace();
      for (const control of [archive, repository, ref, mcpUrl]) {
        control.value = "";
      }
      status.textContent = "Release published to this " + scope + "’s plugin catalog.";
    }
    connections = offerConnections(context, published);
    if (connections) {
      if (picker) {
        content.prepend(connections);
      } else {
        form.hidden = true;
        preview.textContent = "Import another";
        status.after(connections);
      }
    }
    (connections ?? status).scrollIntoView({ block: "nearest" });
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
      if (loaded && !picker?.selectedCount && !standalone) {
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
    setBusy(true, publishing);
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
          namespace: context.namespace,
          installationAdmin: context.installationAdmin === true,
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
          onBusyChange(busy, publishing) {
            target.disabled = busy;
            close.disabled = publishing;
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
