import {
  createArchiveWriter,
  createPostgresPool,
  PostgresAuditArchiveWorker,
} from "@openclaw-enterprise/occ";
import { prepareArchiveVolume } from "./audit-archive/volume.ts";
import { archiveCredentialFile } from "./audit-archive/evidence.ts";
import { startArchiveService } from "./audit-archive/service.ts";
import { createOccLogger, emitOccLogEvent } from "./logging.ts";

const role = process.argv[2];
if (role !== "reader" && role !== "writer") {
  throw new Error("Select the archive reader or writer role.");
}
const locationId = process.env.OCC_AUDIT_ARCHIVE_LOCATION_ID;
const directory = process.env.OCC_AUDIT_ARCHIVE_DIRECTORY;
if (!locationId || !directory) {
  throw new Error("Archive storage requires a location ID and directory.");
}
if (role === "writer") {
  await prepareArchiveVolume(directory, locationId, process.env.OCC_AUDIT_ARCHIVE_OWNER);
}
let pool;
let worker;
const logger = createOccLogger({ component: "occ-audit-archive", destination: "stderr" });
if (role === "writer" && process.env.OCC_AUDIT_ARCHIVE_PUBLISH === "true") {
  const url = process.env.OCC_AUDIT_ARCHIVE_DATABASE_URL;
  if (!url) {
    throw new Error("Archive publication requires a dedicated writer database URL.");
  }
  pool = await createPostgresPool(url, {
    max: 1,
    connectionTimeoutMillis: 1000,
    statement_timeout: 3000,
  });
  worker = new PostgresAuditArchiveWorker({
    pool,
    writer: createArchiveWriter({ [locationId]: directory }),
    locationId,
    paused: process.env.OCC_AUDIT_ARCHIVE_PAUSED === "true",
    minimumAgeSeconds: Number(process.env.OCC_AUDIT_ARCHIVE_MINIMUM_AGE_SECONDS),
    pressurePercent: Number(process.env.OCC_AUDIT_ARCHIVE_PRESSURE_PERCENT),
    report: (progress) => {
      if (progress.reasonCode) {
        emitOccLogEvent(logger, { event: "audit.archive_health", ...progress });
      }
    },
  });
}
const server = await startArchiveService({
  role,
  locationId,
  directory,
  host: role === "writer" && !worker ? "127.0.0.1" : "0.0.0.0",
  port: role === "writer" ? 8081 : 8080,
  ...(role === "reader"
    ? {
        writerStatusUrl:
          process.env.OCC_AUDIT_ARCHIVE_REMOTE_WRITER === "true"
            ? "http://openclaw-enterprise-audit-archive-writer:8081/internal/audit-archive/status"
            : "http://127.0.0.1:8081/internal/audit-archive/status",
        readCredential: process.env.OCC_AUDIT_ARCHIVE_READ_CREDENTIAL_FILE
          ? archiveCredentialFile(process.env.OCC_AUDIT_ARCHIVE_READ_CREDENTIAL_FILE)
          : undefined,
      }
    : {}),
  ...(worker ? { progress: () => worker.progress() } : {}),
});
worker?.start();
let closing = false;
async function close() {
  if (closing) {
    return;
  }
  closing = true;
  await worker?.stop();
  await new Promise((resolve) => server.close(resolve));
  await pool?.end();
}
process.once("SIGTERM", () => void close());
process.once("SIGINT", () => void close());
