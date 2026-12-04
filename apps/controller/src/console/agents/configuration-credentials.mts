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
};

export function changeConfigurationBinding(
  bindings: SecretBindings,
  key: string,
  binding: SecretBinding | undefined,
): SecretBindings {
  if (binding) {
    return { ...bindings, [key]: binding };
  }
  const next = { ...bindings };
  delete next[key];
  return next;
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
  // The fieldset permits one enrollment at a time. Editing JSON can remove its row.
  let enrolling = false;
  function sourceFor(key: string) {
    const bindings = options.bindings();
    const source = Object.hasOwn(bindings, key) ? bindings[key]?.source : undefined;
    return source?.kind === "credential_source" && source.namespaceId === context.namespaceId
      ? source
      : null;
  }

  const name = element("input", {
    id: "configuration-binding-environment",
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
        if (rows.get(key)?.node !== node) {
          return;
        }
        // Keep a saved binding until a replacement Source is actually selected.
        if (source) {
          options.onChange(key, { source, delivery: { type: "env" } });
        }
        options.onStateChange();
      },
      onPending(pending) {
        enrolling = pending;
        options.onStateChange();
      },
    });
    const removeButton = button(`Remove ${key} binding`, () => {
      rows.delete(key);
      node.querySelectorAll("input").forEach((input) => {
        input.value = "";
      });
      node.remove();
      if (Object.hasOwn(options.bindings(), key)) {
        options.onChange(key, undefined);
      }
      options.onStateChange();
    });
    rows.set(key, { node, picker });
    picker.setActive(true);
    node.prepend(picker.field);
    node.append(removeButton);
    rowHost.append(node);
  }

  function addRow() {
    const key = name.value.trim();
    name.setCustomValidity("");
    if (!key) {
      name.setCustomValidity("Enter an environment variable name.");
    } else if (
      !isAllowedSecretBindingDestination(key) ||
      // OCC rejects these JSON property names throughout request bodies.
      ["__proto__", "constructor", "prototype"].includes(key)
    ) {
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
    createRow(key, sourceFor(key));
    name.value = "";
    rows.get(key)?.picker.control.focus();
    options.onStateChange();
  }
  name.addEventListener("input", () => name.setCustomValidity(""));

  function refresh() {
    const excluded = new Set(options.excludedKeys());
    for (const [key, row] of rows) {
      const current = sourceFor(key);
      if (excluded.has(key) || (row.picker.source && row.picker.source.id !== current?.id)) {
        row.node.remove();
        rows.delete(key);
      }
    }
    for (const key of Object.keys(options.bindings())) {
      const source = sourceFor(key);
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
    controls.disabled = options.disabled() || enrolling;
    for (const row of rows.values()) {
      row.picker.setDisabled(controls.disabled);
    }
  }

  refresh();
  return {
    section,
    refresh,
    valid: () => !enrolling && [...rows.values()].every(({ picker }) => picker.source !== null),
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
    pending: () => enrolling,
  };
}
