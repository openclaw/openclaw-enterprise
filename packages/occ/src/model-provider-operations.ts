import { createHash, randomUUID } from "node:crypto";
import {
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
  type AuditEvent,
  type ConnectionTemplate,
  type ModelProvider,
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
import { availableInNamespace, exactNamespace, lockCatalogScope } from "./resource-scope.ts";

function settingsFingerprint(provider: Readonly<ModelProvider>) {
  // JSONB can reorder object keys between a write and the next read.
  return createHash("sha256").update(canonicalProvisioningJson(provider)).digest("hex");
}

function providerView(provider: Readonly<ModelProvider>): ModelProviderView {
  return { ...provider, settingsFingerprint: settingsFingerprint(provider) };
}

export function providerTemplateApproved(
  provider: ModelProviderSettings,
  template: Readonly<ConnectionTemplate> | undefined,
): boolean {
  return (
    template !== undefined &&
    availableInNamespace(template, provider.namespaceId) &&
    modelProviderRequestApproved(provider, template.current)
  );
}

export function createModelProviderOperations({
  installationId,
  transactions,
  authority,
}: {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<ControllerAuthority, "authorize">;
}) {
  function authorizeAdministration(principalId: string) {
    return authority.authorize(principalId, "administer", {
      kind: "installation",
      id: installationId,
    });
  }

  async function listModelProviders(principalId: string, namespaceId?: string) {
    if (namespaceId === undefined) {
      await authorizeAdministration(principalId);
    } else {
      await authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespaceId,
        namespaceId,
      });
    }
    return transactions.read(async (state) => {
      if (namespaceId === undefined) {
        return (await state.modelProviders.listModelProviders()).map(providerView);
      }
      await exactNamespace(state, namespaceId);
      const providers = (await state.modelProviders.listModelProviders()).filter((provider) =>
        availableInNamespace(provider, namespaceId),
      );
      if (!providers.length) {
        return [];
      }
      // Template edits can withdraw one approval without disabling the others.
      const ids = providers.flatMap((provider) => provider.connectionTemplateIds);
      const templates = new Map(
        (await state.connectionTemplates.listConnectionTemplates(ids)).map((t) => [t.id, t]),
      );
      const views = [];
      for (const provider of providers) {
        const connectionTemplateIds = provider.connectionTemplateIds.filter((id) =>
          providerTemplateApproved(provider, templates.get(id)),
        );
        if (connectionTemplateIds.length) {
          views.push({ ...providerView(provider), connectionTemplateIds });
        }
      }
      return views;
    });
  }

  async function getModelProvider(principalId: string, id: string) {
    await authorizeAdministration(principalId);
    return transactions.read(async (state) => {
      const provider = await state.modelProviders.findModelProvider(id);
      if (!provider) {
        throw new ScopeViolationError("The model provider does not exist.");
      }
      return providerView(provider);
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
      const { namespaceId: requestedNamespace, ...settings } = input;
      let namespaceId = requestedNamespace;
      if (previous) {
        const current = await state.modelProviders.lockModelProvider(previous.id);
        if (!current) {
          throw new ScopeViolationError("The model provider does not exist.");
        }
        namespaceId = current.namespaceId;
        if (settingsFingerprint(current) !== previous.expectedSettingsFingerprint) {
          throw new ResourceStateConflictError(
            "Another administrator changed this model provider. Reload the settings before saving.",
            [{ path: "/expectedSettingsFingerprint", code: "INVALID_VALUE" }],
          );
        }
      }
      await lockCatalogScope(state, namespaceId);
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
        ...settings,
        ...(namespaceId !== undefined && { namespaceId }),
        // Canonical order keeps fingerprints stable and concurrent saves lock Templates in the same order.
        connectionTemplateIds: [...input.connectionTemplateIds].sort(),
        displayName,
        baseUrl: normalizeInferenceBaseUrl(input.baseUrl),
        id: previous?.id ?? `mpr_${randomUUID()}`,
      };
      for (const id of provider.connectionTemplateIds) {
        const template = await state.connectionTemplates.lockConnectionTemplate(id);
        if (!providerTemplateApproved(provider, template)) {
          throw new ResourceStateConflictError(
            "Choose Connection Templates that approve this inference POST and are available throughout the provider’s scope.",
            [
              {
                path: `/connectionTemplateIds/${input.connectionTemplateIds.indexOf(id)}`,
                code: "INVALID_VALUE",
              },
            ],
          );
        }
      }
      if (previous) {
        await state.modelProviders.updateModelProvider(provider);
      } else {
        await state.modelProviders.createModelProvider(provider);
      }
      await holdSession?.(state);
      await state.audit.append(audit(provider.id));
      return providerView(provider);
    });
  }
  return { listModelProviders, getModelProvider, saveModelProvider };
}
