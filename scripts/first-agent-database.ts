type Database = (sql: string, variables: Record<string, string>) => Promise<string>;

const unexpectedLookupResult =
  "The local database returned an unexpected Secret lookup result. Check Local Setup and retry with the same Agent name.";

export async function findFirstAgentSecret(
  database: Database,
  namespaceId: string,
  secretName: string,
): Promise<string | undefined> {
  const result = await database(
    `SELECT COALESCE(json_agg(secret.id), '[]'::json)
       FROM occ.secrets AS secret
       JOIN occ.namespaces AS namespace ON namespace.id = secret.namespace_id
      WHERE namespace.id = :'namespace_id'
        AND namespace.deleted_at IS NULL
        AND namespace.status <> 'deleting'
        AND secret.name = :'secret_name';`,
    { namespace_id: namespaceId, secret_name: secretName },
  );
  let ids: unknown;
  try {
    ids = JSON.parse(result);
  } catch {
    throw new Error(unexpectedLookupResult);
  }
  if (!Array.isArray(ids)) {
    throw new Error(unexpectedLookupResult);
  }
  if (ids.length === 0) {
    return undefined;
  }
  const [id]: unknown[] = ids;
  if (ids.length !== 1 || typeof id !== "string" || !/^sec_[a-f\d-]+$/u.test(id)) {
    throw new Error(unexpectedLookupResult);
  }
  return id;
}
