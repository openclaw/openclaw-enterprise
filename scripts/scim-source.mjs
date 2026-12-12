import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { directoryProviderId } from "../apps/controller/src/auth/directory-anchor.ts";
import { createPostgresPool } from "../packages/occ/src/state/postgres-pool.ts";

export async function manageScimSource(client, args) {
  const [operation, installation, source, issuer, clientId, expected, ...options] = args;
  /** @type {"sub" | "oid"} */
  let anchor = "sub";
  let remaining = options;
  if (options[0] === "--oid") {
    anchor = "oid";
    remaining = options.slice(1);
  }
  const [output, ...extra] = remaining;
  if (
    !["provision", "rotate", "revoke"].includes(operation) ||
    !installation ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(source ?? "") ||
    !issuer ||
    new URL(issuer).protocol !== "https:" ||
    !clientId ||
    !/^(0|[1-9]\d{0,8})$/.test(expected ?? "") ||
    (expected === "0") !== (operation === "provision") ||
    (operation === "revoke") !== (output === undefined) ||
    remaining.includes("--oid") ||
    remaining.includes("--verified-email") ||
    extra.length
  ) {
    throw new Error("Invalid source operation.");
  }
  const provider = directoryProviderId(issuer, clientId, anchor);
  const identityMode = "reserved";
  let digest = null;
  if (output !== undefined) {
    const token = randomBytes(32).toString("base64url");
    const file = await open(output, "wx", 0o600);
    try {
      await file.writeFile(token + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    digest = createHash("sha256").update(token).digest();
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(1868785005,hashtext($1))", [installation]);
    const values = [installation, source, provider, digest, identityMode];
    const changed =
      operation === "provision"
        ? await client.query(
            "INSERT INTO occ.scim_sources(installation_id,source_id,provider_id,token_digest,identity_mode) VALUES ($1,$2,$3,$4,$5) RETURNING generation",
            values,
          )
        : await client.query(
            `UPDATE occ.scim_sources SET token_digest=$4,generation=generation+1,version=version+1
          WHERE installation_id=$1 AND source_id=$2 AND provider_id=$3 AND identity_mode=$5 AND generation=$6 RETURNING generation`,
            [...values, Number(expected)],
          );
    if (changed.rowCount !== 1) {
      throw new Error("Source or generation mismatch.");
    }
    const generation = changed.rows[0].generation;
    await client.query(
      `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome,details)
       VALUES($1,clock_timestamp(),'mutation',session_user,$2,'installation',$3,'success',$4)`,
      [
        "aud_" + randomUUID(),
        "authentication.scim.source." + operation,
        installation,
        JSON.stringify({ source, generation }),
      ],
    );
    await client.query("COMMIT");
    return generation;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const databaseUrl = process.env.OCC_MIGRATION_DATABASE_URL;
    if (typeof databaseUrl !== "string" || databaseUrl.trim().length === 0) {
      throw new Error("OCC_MIGRATION_DATABASE_URL is required.");
    }
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
      throw new Error("The source connection must identify a PostgreSQL database.");
    }
    const pool = await createPostgresPool(databaseUrl, { max: 1 });
    try {
      const client = await pool.connect();
      try {
        const generation = await manageScimSource(client, process.argv.slice(2));
        console.log("Source generation", generation);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } catch {
    process.exitCode = 1;
    console.error(
      "Source operation unconfirmed. Check source generation and audit before retrying.",
    );
  }
}
