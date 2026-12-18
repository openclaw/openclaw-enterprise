import type { ModelProvider } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { ModelProviderRepository } from "../ports/model-providers.ts";
import { decodeQueryRows, optionalText, text, type PostgresRow } from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

const columns =
  "id, display_name, base_url, protocol, models, default_model_id, discovery, openclaw_provider";
const selectProviders = `SELECT ${columns},
  ARRAY(SELECT connection_template_id FROM occ.model_provider_templates
        WHERE model_provider_id = p.id ORDER BY connection_template_id COLLATE "C") AS template_ids
  FROM occ.model_providers p`;

function providerFromRow(row: PostgresRow): Readonly<ModelProvider> {
  const defaultModelId = optionalText(row, "default_model_id");
  const openClawProvider = optionalText(
    row,
    "openclaw_provider",
  ) as ModelProvider["openClawProvider"];
  const discovery = optionalText(row, "discovery") as ModelProvider["discovery"];
  return immutableCopy({
    id: text(row, "id"),
    displayName: text(row, "display_name"),
    baseUrl: text(row, "base_url"),
    protocol: text(row, "protocol") as ModelProvider["protocol"],
    ...(openClawProvider === undefined ? {} : { openClawProvider }),
    ...(discovery === undefined ? {} : { discovery }),
    models: row.models as ModelProvider["models"],
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    connectionTemplateIds: row.template_ids as string[],
  });
}

function parameters(provider: ModelProvider) {
  return [
    provider.id,
    provider.displayName,
    provider.baseUrl,
    provider.protocol,
    JSON.stringify(provider.models),
    provider.defaultModelId ?? null,
    provider.discovery ?? null,
    provider.openClawProvider ?? null,
  ];
}

export function postgresModelProviders(
  client: PostgresQueryClient,
  requireInitialized: () => Promise<unknown>,
): ModelProviderRepository {
  async function findModelProvider(id: string) {
    const [row] = decodeQueryRows(await client.query(`${selectProviders} WHERE p.id = $1`, [id]));
    return row === undefined ? undefined : providerFromRow(row);
  }

  async function insertTemplates(provider: ModelProvider) {
    await client.query(
      `INSERT INTO occ.model_provider_templates (model_provider_id, connection_template_id)
       SELECT $1, unnest($2::text[])`,
      [provider.id, provider.connectionTemplateIds],
    );
  }

  return {
    findModelProvider,
    lockModelProvider: async (id) => {
      // Read the links in a fresh statement after any concurrent editor commits.
      await client.query("SELECT id FROM occ.model_providers WHERE id = $1 FOR UPDATE", [id]);
      return findModelProvider(id);
    },
    listModelProviders: async () => {
      const result = await client.query(`${selectProviders} ORDER BY p.id`, []);
      return Object.freeze(decodeQueryRows(result).map(providerFromRow));
    },
    createModelProvider: async (provider) => {
      await requireInitialized();
      await client.query(
        `INSERT INTO occ.model_providers (${columns})
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        parameters(provider),
      );
      await insertTemplates(provider);
    },
    updateModelProvider: async (provider) => {
      await client.query(
        `UPDATE occ.model_providers
         SET display_name = $2, base_url = $3, protocol = $4, models = $5::jsonb,
             default_model_id = $6, discovery = $7, openclaw_provider = $8 WHERE id = $1`,
        parameters(provider),
      );
      await client.query("DELETE FROM occ.model_provider_templates WHERE model_provider_id = $1", [
        provider.id,
      ]);
      await insertTemplates(provider);
    },
  };
}
