import type {
  CredentialSourceReference,
  SecretBinding,
  SecretBindings,
} from "@openclaw-enterprise/contracts";
import { button, element, field } from "../dom.mjs";
import { createInlineStaticCredentialSourcePicker } from "../credential-source-picker.mjs";
import { isAllowedSecretBindingDestination } from "../secret-bindings.mjs";

type PickerContext = Parameters<typeof createInlineStaticCredentialSourcePicker>[0];
type SourcePicker = ReturnType<typeof createInlineStaticCredentialSourcePicker>;
type BindingRow = {
  node: HTMLElement;
  picker: SourcePicker;
  pending: boolean;
};

function sourceFor(binding: SecretBinding | undefined, namespaceId: string) {
  const source = binding?.source;
  return source?.kind === "credential_source" && source.namespaceId === namespaceId ? source : null;
}

/** Edit non-Channel Gateway environment bindings beside the Configuration JSON. */
export function createConfigurationCredentialBindings(
  context: PickerContext,
  options: {
    bindings(): SecretBindings;
    excludedKeys(): readonly string[];
    disabled(): boolean;
    onChange(name: string, binding: SecretBinding | undefined): void;
    onStateChange(): void;
  },
) {
  const rows = new Map<string, BindingRow>();
  const name = element("input", {
    id: "configuration-credential-name",
    autocomplete: "off",
    maxlength: "253",
    pattern: "[A-Za-z_][A-Za-z0-9_]*",
  });
  const rowHost = element("div", {});
  const status = element("p", { className: "hint", role: "status" });
  const addButton = button("Add binding", () => addRow());
  const addControls = element(
    "div",
    {},
    field({
      label: "Environment variable",
      control: name,
      className: "form-field",
    }),
    addButton,
  );
  const controls = element(
    "fieldset",
    {
      className: "credential-binding-controls",
      "aria-label": "Gateway credential binding controls",
    },
    addControls,
    rowHost,
  );
  const section = element(
    "section",
    { className: "credential-binding-fields" },
    element("h3", {}, "Gateway credential bindings"),
    element(
      "p",
      { className: "hint" },
      "Use ${NAME} in Configuration JSON. The Gateway receives the value directly, outside Connection Template and Credential Proxy restrictions. In Embedded mode, the Harness and its tools share the Gateway Pod and can read the value. Deploy a new version after updating the Source.",
    ),
    status,
    controls,
  );

  function createRow(key: string, initial: CredentialSourceReference | null) {
    const node = element("div", { className: "form-field" });
    const picker = createInlineStaticCredentialSourcePicker(context, node, {
      id: `configuration-credential-${key}`,
      label: `Credential Source for ${key}`,
      initial,
      inputClassName: "form-field",
      deliveryHint: "Save Configuration and deploy a new version to apply this credential.",
      loadOnFocus: true,
      onChange(source) {
        // Keep a saved binding until a replacement Source is actually selected.
        if (source) {
          options.onChange(key, { source, delivery: { type: "env" } });
        }
        options.onStateChange();
      },
      onPending(pending) {
        row.pending = pending;
        options.onStateChange();
      },
    });
    const removeButton = button(`Remove ${key} binding`, () => {
      rows.delete(key);
      node.querySelectorAll("input").forEach((input) => {
        input.value = "";
      });
      node.remove();
      if (options.bindings()[key]?.source.kind === "credential_source") {
        options.onChange(key, undefined);
      }
      options.onStateChange();
    });
    const row: BindingRow = { node, picker, pending: false };
    picker.setActive(true);
    node.prepend(picker.field);
    node.append(removeButton);
    rows.set(key, row);
    rowHost.append(node);
  }

  function addRow() {
    const key = name.value.trim();
    name.setCustomValidity("");
    if (!key) {
      name.setCustomValidity("Enter an environment variable name.");
    } else if (!isAllowedSecretBindingDestination(key)) {
      name.setCustomValidity(
        "This environment variable is reserved or invalid for Gateway credentials.",
      );
    } else if (options.excludedKeys().includes(key)) {
      name.setCustomValidity("Manage this binding in Channels.");
    } else if (rows.has(key)) {
      name.setCustomValidity("This binding is already listed.");
    }
    if (!name.reportValidity()) {
      return;
    }
    createRow(key, sourceFor(options.bindings()[key], context.namespaceId));
    name.value = "";
    rows.get(key)?.picker.control.focus();
    options.onStateChange();
  }
  name.addEventListener("input", () => name.setCustomValidity(""));

  function refresh() {
    const excluded = new Set(options.excludedKeys());
    for (const [key, row] of rows) {
      const current = sourceFor(options.bindings()[key], context.namespaceId);
      if (excluded.has(key) || (row.picker.source && row.picker.source.id !== current?.id)) {
        row.node.remove();
        rows.delete(key);
      }
    }
    for (const [key, binding] of Object.entries(options.bindings())) {
      const source = sourceFor(binding, context.namespaceId);
      if (source && !excluded.has(key) && !rows.has(key)) {
        createRow(key, source);
      }
    }
    const missing = [...rows].filter(([, row]) => row.picker.source === null).map(([key]) => key);
    if (missing.length) {
      status.textContent = `Choose a ready static Credential Source for ${missing.join(", ")} before saving Configuration.`;
    } else {
      status.textContent = "Saving checks operate permission on each selected Credential Source.";
    }
    controls.disabled = options.disabled() || [...rows.values()].some((row) => row.pending);
    for (const row of rows.values()) {
      row.picker.setDisabled(controls.disabled);
    }
  }

  refresh();
  return {
    section,
    refresh,
    valid: () =>
      [...rows.values()].every(({ picker, pending }) => picker.source !== null && !pending),
    reset() {
      for (const row of rows.values()) {
        row.node.querySelectorAll("input").forEach((input) => {
          input.value = "";
        });
        row.picker.reset();
        row.node.remove();
      }
      rows.clear();
      name.value = "";
      name.setCustomValidity("");
      refresh();
    },
    pending: () => [...rows.values()].some((row) => row.pending),
  };
}
