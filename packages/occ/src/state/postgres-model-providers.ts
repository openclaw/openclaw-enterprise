import type { ModelProvider } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { ModelProviderRepository } from "../ports/model-providers.ts";
import { decodeQueryRows, optionalText, text, type PostgresRow } from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

const columns =
  "id, display_name, base_url, protocol, models, default_model_id, connection_template_id, namespace_id";

function providerFromRow(row: PostgresRow): Readonly<ModelProvider> {
  const namespaceId = optionalText(row, "namespace_id");
  const defaultModelId = optionalText(row, "default_model_id");
  return immutableCopy({
    id: text(row, "id"),
    ...(namespaceId === undefined ? {} : { namespaceId }),
    displayName: text(row, "display_name"),
    baseUrl: text(row, "base_url"),
    protocol: text(row, "protocol") as ModelProvider["protocol"],
    models: row.models as ModelProvider["models"],
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    connectionTemplateId: text(row, "connection_template_id"),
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
    provider.connectionTemplateId,
  ];
}

export function postgresModelProviders(
  client: PostgresQueryClient,
  requireInitialized: () => Promise<unknown>,
): ModelProviderRepository {
  async function readProvider(id: string, lock: boolean) {
    const [row] = decodeQueryRows(
      await client.query(
        `SELECT ${columns} FROM occ.model_providers WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
        [id],
      ),
    );
    return row === undefined ? undefined : providerFromRow(row);
  }

  return {
    findModelProvider: (id) => readProvider(id, false),
    lockModelProvider: (id) => readProvider(id, true),
    listModelProviders: async () => {
      const result = await client.query(
        `SELECT ${columns} FROM occ.model_providers ORDER BY id`,
        [],
      );
      return Object.freeze(decodeQueryRows(result).map(providerFromRow));
    },
    createModelProvider: async (provider) => {
      await requireInitialized();
      await client.query(
        `INSERT INTO occ.model_providers (${columns})
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [...parameters(provider), provider.namespaceId ?? null],
      );
    },
    updateModelProvider: async (provider) => {
      await client.query(
        `UPDATE occ.model_providers
         SET display_name = $2, base_url = $3, protocol = $4, models = $5::jsonb,
             default_model_id = $6, connection_template_id = $7 WHERE id = $1`,
        parameters(provider),
      );
    },
  };
}
