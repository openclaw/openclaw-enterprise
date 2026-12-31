import type { OpenClawConfigurationDocument } from "@openclaw-enterprise/contracts";
import { pluginPolicyId } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { RevisionGatewayConfigurationError } from "./failures.ts";
import { SYSTEM_PROMPT_ID, SYSTEM_PROMPT_PATH } from "./gateway-extension-policy.ts";

export const SYSTEM_PROMPT_FILE = "system-prompt.txt";

export function gatewaySystemPromptDocument(
  document: OpenClawConfigurationDocument,
  addition: string | undefined,
): OpenClawConfigurationDocument {
  if (addition === undefined) {
    return document;
  }
  const id = SYSTEM_PROMPT_ID;
  const plugins = asRecord(document.plugins) ?? {};
  const entries = { ...asRecord(plugins.entries) };
  const load = asRecord(plugins.load);
  const paths = Array.isArray(load?.paths) ? load.paths : [];
  const allow = Array.isArray(plugins.allow) ? plugins.allow : [];
  const entry = asRecord(entries[id]);
  const hooks = asRecord(entry?.hooks);
  if (!addition) {
    // A retained native configuration may include the previous revision's projection.
    // Remove only the image path and its generated opt-ins. Keep explicit denials.
    if (!paths.includes(SYSTEM_PROMPT_PATH)) {
      return document;
    }
    if (entry) {
      const remaining = { ...entry };
      const permissions = { ...hooks };
      if (remaining.enabled === true) {
        delete remaining.enabled;
      }
      if (permissions.allowConversationAccess === true) {
        delete permissions.allowConversationAccess;
      }
      if (permissions.allowPromptModification === true) {
        delete permissions.allowPromptModification;
      }
      if (Object.keys(permissions).length) {
        remaining.hooks = permissions;
      } else {
        delete remaining.hooks;
      }
      if (Object.keys(remaining).length) {
        entries[id] = remaining;
      } else {
        delete entries[id];
      }
    }
    return {
      ...document,
      plugins: {
        ...plugins,
        entries,
        load: { ...load, paths: paths.filter((path) => path !== SYSTEM_PROMPT_PATH) },
        ...(allow.includes(id) && { allow: allow.filter((name) => name !== id) }),
      },
    } as OpenClawConfigurationDocument;
  }

  if (
    plugins.enabled === false ||
    entry?.enabled === false ||
    hooks?.allowConversationAccess === false ||
    hooks?.allowPromptModification === false ||
    (Array.isArray(plugins.deny) && plugins.deny.some((name) => pluginPolicyId(name) === id))
  ) {
    throw new RevisionGatewayConfigurationError(
      "Enable the oce-system-prompt Gateway plugin and allow conversation access and prompt modification.",
    );
  }
  // Another load directory can export the same ID. Never give its code conversation access.
  if (
    paths.some(
      (path) =>
        path !== SYSTEM_PROMPT_PATH &&
        path !== "/app/oce-plugins/oce-runtime-audit" &&
        path !== "/usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy",
    ) ||
    Object.keys(entries).some((name) => name !== id && pluginPolicyId(name) === id) ||
    Object.keys(asRecord(plugins.installs) ?? {}).some((name) => pluginPolicyId(name) === id)
  ) {
    throw new RevisionGatewayConfigurationError(
      "The Gateway plugin configuration conflicts with the oce-system-prompt image plugin.",
    );
  }
  return {
    ...document,
    plugins: {
      ...plugins,
      ...(allow.some((name) => pluginPolicyId(name)) && { allow: [...new Set([...allow, id])] }),
      load: { ...load, paths: [...new Set([...paths, SYSTEM_PROMPT_PATH])] },
      entries: {
        ...entries,
        [id]: {
          ...entry,
          enabled: true,
          hooks: { ...hooks, allowConversationAccess: true, allowPromptModification: true },
        },
      },
    },
  } as OpenClawConfigurationDocument;
}
