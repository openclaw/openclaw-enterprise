import type {
  Agent,
  AgentCallerPermissionsResponse,
  Configuration,
  CredentialSourceReference,
  SecretBinding,
  SecretBindings,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import { sameValue } from "../carry.mjs";
import { button, element, field } from "../dom.mjs";
import { createInlineStaticCredentialSourcePicker } from "../credential-source-picker.mjs";
import type { ConsolePageContext } from "../page-context.mjs";
import { isAllowedSecretBindingDestination } from "../secret-bindings.mjs";
import { askForGrant, CONFIGURATION_UPDATE_DENIED } from "./access-reasons.mjs";
import {
  CHANNEL_CREDENTIALS_CONFIGURATION_READ_ONLY,
  channelBindingsToReplace,
  channelCredentialsOperateReadOnly,
  slackCredentialBindingKeys,
} from "./credentials.mjs";
import { agentSaveDenial, agentSaveGap } from "./list.mjs";

type Permissions = Static<typeof AgentCallerPermissionsResponse>["data"];
type SavedBindings = {
  generation: number;
  sources: Record<string, SecretBinding["source"]>;
};

type RetainedCheck = {
  generation: number;
  bound: boolean;
  pending: SavedBindings | undefined;
};

const checking = "Checking access to the saved Credential Sources.";
const retry =
  "Could not check access to the saved Credential Sources. Select Refresh to try again.";

function sourcesOf(configuration: Configuration): SavedBindings["sources"] {
  const bindings: SecretBindings = configuration.secretBindings ?? {};
  return Object.fromEntries(
    Object.entries(bindings).map(([key, binding]) => [key, binding.source] as const),
  );
}

// Permission answers name keys only. Keep the newest observed generation even when the
// Sources stay the same. A changed map gets a new identity, including a change back to A.
export function trackSavedBindings(drafts: ConsolePageContext["drafts"], id?: string) {
  const key = `savedSources/${id}`;
  const retained = id ? (drafts.get(key) as RetainedCheck | undefined) : undefined;
  let latest = retained?.pending;
  let reason: string | undefined = latest ? checking : undefined;
  // Refresh can read permissions before the new draft. Keep the generation in this
  // session even after a grant, but keep Source references only for unresolved checks.
  const capture = (): RetainedCheck | undefined => {
    if (!latest) {
      return retained;
    }
    return {
      generation: latest.generation,
      bound: Object.keys(latest.sources).length > 0,
      pending: reason ? latest : undefined,
    };
  };
  if (id) {
    drafts.track(key, capture);
    drafts.unsavedWhen(key, () => false);
  }
  function explain(next: string | undefined) {
    reason = next;
    // Switching tabs suspends captures. The page can still learn about a replacement.
    drafts.record(key, capture);
  }
  return {
    get reason() {
      return reason;
    },
    get hasDraft() {
      return Boolean(latest || retained);
    },
    observe(configuration: Configuration, from: "snapshot" | "save" | "foreground" | "preflight") {
      const { generation } = configuration;
      const sources = sourcesOf(configuration);
      const unchanged = latest && sameValue(latest.sources, sources);
      if (
        latest &&
        (generation < latest.generation || (generation === latest.generation && !unchanged))
      ) {
        // A late receipt can confirm its own save while the displayed bindings need Refresh.
        if (!unchanged) {
          explain(retry);
        }
        return false;
      }
      // An opening answer can describe an intervening Source even if the same
      // Source is back by the time we read the changed draft.
      const changedDraft =
        from === "snapshot" &&
        retained &&
        generation !== retained.generation &&
        (retained.bound || Object.keys(sources).length > 0);
      if (latest && unchanged && !changedDraft) {
        latest.generation = generation;
        return true;
      }
      const opening = !latest && from === "snapshot" && !changedDraft;
      latest = { generation, sources };
      if (!opening) {
        explain(from === "preflight" ? retry : checking);
      }
      return true;
    },
    begin() {
      if (reason) {
        reason = checking;
      }
      return latest?.sources;
    },
    current(target: SavedBindings["sources"] | undefined, newest: boolean) {
      return newest && (!reason || target === latest?.sources);
    },
    answer(
      displayed: Configuration | undefined,
      permissions: Permissions | null,
      current: boolean,
      correlated = true,
    ) {
      if (!displayed || !latest || (reason && !current)) {
        return;
      }
      const denied = permissions?.configurationSecretsOperateDeniedBindings ?? [];
      if (
        !correlated ||
        !Array.isArray(denied) ||
        denied.some((key) => !Object.hasOwn(displayed.secretBindings ?? {}, key)) ||
        (reason &&
          (!permissions ||
            !permissions.configurationRead ||
            displayed.generation < latest.generation ||
            !sameValue(sourcesOf(displayed), latest.sources)))
      ) {
        explain(retry);
      } else {
        explain(undefined);
      }
    },
  };
}

export function deniedSourceIds(
  bindings: SecretBindings | undefined,
  keys: readonly string[],
  namespaceId: string,
) {
  return [
    ...new Set(
      keys.flatMap((key) => {
        const source = bindings?.[key]?.source;
        return source?.kind === "credential_source" && source.namespaceId === namespaceId
          ? [source.id]
          : [];
      }),
    ),
  ];
}

export function agentBindingAccess(
  permissions: Permissions | null,
  agent: Partial<Pick<Agent, "harnessAuth">>,
  checkingReason: string | undefined,
  temporary: boolean,
  sourceIds: readonly string[],
) {
  const gap = agentSaveGap(permissions, agent);
  if (checkingReason && gap !== "update" && gap !== "configurationRead") {
    return { reason: checkingReason, temporary: true };
  }
  const denial = agentSaveDenial(permissions, agent);
  return {
    reason:
      gap === "sources" && sourceIds.length
        ? `${denial} Missing Credential Source operate on ${sourceIds.join(", ")}.`
        : denial,
    temporary,
  };
}

// Credentials can replace only the active Slack fields. Channels can change the setup too.
export function channelBindingAccess(
  permissions: Permissions | null,
  checkingReason: string | undefined,
  bindings: SecretBindings | undefined,
  values?: Record<string, unknown>,
) {
  if (permissions?.configurationUpdate === false) {
    return {
      replace: null,
      reason: values ? CHANNEL_CREDENTIALS_CONFIGURATION_READ_ONLY : CONFIGURATION_UPDATE_DENIED,
    };
  }
  if (permissions?.configurationRead === false) {
    return { replace: null, reason: "Saving channels requires Configuration read access." };
  }
  if (checkingReason) {
    return { replace: null, reason: checkingReason };
  }
  const replace = channelBindingsToReplace(permissions, values);
  if (replace || permissions?.configurationSecretsOperate !== false) {
    return { replace, reason: undefined };
  }
  const editable = values ? slackCredentialBindingKeys(values) : [];
  return {
    replace: null,
    reason: channelCredentialsOperateReadOnly(
      (permissions.configurationSecretsOperateDeniedBindings ?? []).filter(
        (key) => !editable.includes(key),
      ),
      values
        ? undefined
        : `Saving this Configuration needs Credential Source operate on each bound Source, which your access does not include. ${askForGrant("Credential Source operate on each of them")}`,
      bindings,
    ),
  };
}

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
