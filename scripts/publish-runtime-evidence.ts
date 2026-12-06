import {
  createPostgresPool,
  publishRuntimeEvidence,
  runtimeEvidencePublicationStatus,
} from "../packages/occ/src/index.ts";

async function run() {
  const [command, batchId, installationId, namespaceId, agentId, ...ids] = process.argv.slice(2);
  const url = process.env.OCC_MIGRATION_DATABASE_URL;
  if (
    url === undefined ||
    batchId === undefined ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(batchId)
  ) {
    throw new Error();
  }
  const pool = await createPostgresPool(url, {
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  try {
    if (command === "publish") {
      const directory = process.env.OCC_LOCAL_RUNTIME_EVIDENCE_DIRECTORY;
      if (!directory || !installationId || !namespaceId || !agentId || ids.length === 0) {
        throw new Error();
      }
      await publishRuntimeEvidence(
        pool,
        directory,
        batchId,
        { installationId, namespaceId, agentId },
        ids,
      );
    } else if (command !== "status" || installationId !== undefined) {
      throw new Error();
    }
    const publication = await runtimeEvidencePublicationStatus(pool, batchId);
    process.stdout.write(JSON.stringify({ batchId, publication }) + "\n");
  } finally {
    await pool.end();
  }
}
run().catch(() => {
  process.stderr.write(
    "Runtime evidence command failed. Check the batch with status before retrying publication.\n",
  );
  process.exitCode = 1;
});
