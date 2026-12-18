import { createHash, randomUUID } from "node:crypto";
import {
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
  type AuditEvent,
  type ConnectionTemplate,
  type ModelProvider,
  type ModelProviderAuthenticationOption,
  type ModelProviderSettings,
  type ModelProviderView,
} from "@openclaw-enterprise/contracts";
import { canonicalProvisioningJson } from "./agent-provisioning.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  ModelProviderValidationError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { exactNamespace } from "./resource-scope.ts";

function settingsFingerprint(provider: Readonly<ModelProvider>) {
  // JSONB can reorder object keys between a write and the next read.
  return createHash("sha256").update(canonicalProvisioningJson(provider)).digest("hex");
}

type CatalogAccess = "admin" | "enroll" | "select";

function providerView(
  provider: Readonly<ModelProvider>,
  templates: ReadonlyMap<string, Readonly<ConnectionTemplate>>,
  access: CatalogAccess,
): ModelProviderView {
  const { connectionTemplateIds, ...fields } = provider;
  const authenticationOptions: ModelProviderAuthenticationOption[] = [];
  for (const id of connectionTemplateIds) {
    const template = templates.get(id);
    if (!template) {
      throw new ResourceStateConflictError(
        "The model provider's Connection Template is unavailable.",
      );
    }
    // A Template edit can withdraw one method without disabling the others.
    // Administrators still need all the references to repair the provider.
    if (access !== "admin" && !providerTemplateApproved(provider, template)) {
      continue;
    }
    const { mode } = template.current;
    authenticationOptions.push({
      connectionTemplateId: id,
      credentialType: mode === "manual" || mode === "mcp_discovery" ? "oauth2-refresh-token" : mode,
      ...(access !== "select" && { displayName: template.displayName }),
    });
  }
  return { ...fields, authenticationOptions, settingsFingerprint: settingsFingerprint(provider) };
}

export function providerTemplateApproved(
  provider: ModelProviderSettings,
  template: Readonly<ConnectionTemplate>,
): boolean {
  return (
    template.namespaceId === undefined && modelProviderRequestApproved(provider, template.current)
  );
}

export function createModelProviderOperations({
  installationId,
  transactions,
  authority,
}: {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "authorizationDecision">;
}) {
  function authorizeAdministration(principalId: string) {
    return authority.authorize(principalId, "administer", {
      kind: "installation",
      id: installationId,
    });
  }

  async function listModelProviders(principalId: string, namespaceId?: string) {
    let access: CatalogAccess = "admin";
    if (namespaceId === undefined) {
      await authorizeAdministration(principalId);
    } else {
      await authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespaceId,
        namespaceId,
      });
      // Listing Templates requires Source creation, not just Agent creation.
      const { decision } = await authority.authorizationDecision(principalId, "create", {
        kind: "credential_source",
        id: namespaceId,
        namespaceId,
      });
      access = decision.allowed ? "enroll" : "select";
    }
    return transactions.read(async (state) => {
      if (namespaceId !== undefined) {
        await exactNamespace(state, namespaceId);
      }
      const providers = await state.modelProviders.listModelProviders();
      if (!providers.length) {
        return [];
      }
      const ids = providers.flatMap((provider) => provider.connectionTemplateIds);
      const templates = new Map(
        (await state.connectionTemplates.listConnectionTemplates(ids)).map((t) => [t.id, t]),
      );
      return providers
        .map((provider) => providerView(provider, templates, access))
        .filter((view) => view.authenticationOptions.length > 0);
    });
  }

  async function getModelProvider(principalId: string, id: string) {
    await authorizeAdministration(principalId);
    return transactions.read(async (state) => {
      const provider = await state.modelProviders.findModelProvider(id);
      if (!provider) {
        throw new ScopeViolationError("The model provider does not exist.");
      }
      const templates = await state.connectionTemplates.listConnectionTemplates(
        provider.connectionTemplateIds,
      );
      return providerView(
        provider,
        new Map(templates.map((template) => [template.id, template])),
        "admin",
      );
    });
  }

  async function saveModelProvider(
    principalId: string,
    previous: { id: string; expectedSettingsFingerprint: string } | undefined,
    input: ModelProviderSettings,
    audit: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ): Promise<ModelProviderView> {
    return transactions.transact(async (state) => {
      await authorizeAdministration(principalId);
      if (previous) {
        const current = await state.modelProviders.lockModelProvider(previous.id);
        if (!current) {
          throw new ScopeViolationError("The model provider does not exist.");
        }
        if (settingsFingerprint(current) !== previous.expectedSettingsFingerprint) {
          throw new ResourceStateConflictError(
            "Another administrator changed this model provider. Reload the settings before saving.",
            [{ path: "/expectedSettingsFingerprint", code: "INVALID_VALUE" }],
          );
        }
      }
      const displayName = input.displayName.trim();
      if (!displayName) {
        throw new ModelProviderValidationError("displayName", "Enter a model provider name.");
      }
      const modelIds = new Set(input.models.map((model) => model.id));
      if (modelIds.size !== input.models.length) {
        throw new ModelProviderValidationError("models", "List each model ID only once.");
      }
      if (input.discovery !== "all") {
        if (modelIds.size === 0) {
          throw new ModelProviderValidationError("models", "List at least one model.");
        }
        if (input.defaultModelId !== undefined && !modelIds.has(input.defaultModelId)) {
          throw new ModelProviderValidationError(
            "defaultModelId",
            "Choose a default from the listed models.",
          );
        }
      }
      const provider = {
        ...input,
        // Canonical order keeps fingerprints stable and concurrent saves lock Templates in the same order.
        connectionTemplateIds: [...input.connectionTemplateIds].sort(),
        displayName,
        baseUrl: normalizeInferenceBaseUrl(input.baseUrl),
        id: previous?.id ?? `mpr_${randomUUID()}`,
      };
      const templates = new Map<string, Readonly<ConnectionTemplate>>();
      for (const id of provider.connectionTemplateIds) {
        const template = await state.connectionTemplates.lockConnectionTemplate(id);
        if (!template || !providerTemplateApproved(provider, template)) {
          throw new ResourceStateConflictError(
            "Choose Installation static or manual OAuth Connection Templates that each approve this inference POST.",
            [
              {
                path: `/connectionTemplateIds/${input.connectionTemplateIds.indexOf(id)}`,
                code: "INVALID_VALUE",
              },
            ],
          );
        }
        templates.set(id, template);
      }
      if (previous) {
        await state.modelProviders.updateModelProvider(provider);
      } else {
        await state.modelProviders.createModelProvider(provider);
      }
      await holdSession?.(state);
      await state.audit.append(audit(provider.id));
      return providerView(provider, templates, "admin");
    });
  }
  return { listModelProviders, getModelProvider, saveModelProvider };
}
