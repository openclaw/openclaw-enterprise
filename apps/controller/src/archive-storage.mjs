import { removeArchiveScratch } from "./audit-archive/volume.ts";
import { startArchiveService } from "./audit-archive/service.ts";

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
  await removeArchiveScratch(directory);
}
const server = await startArchiveService({
  role,
  locationId,
  directory,
  host: role === "writer" ? "127.0.0.1" : "0.0.0.0",
  port: role === "writer" ? 8081 : 8080,
  // TODO: Supply the State job's measured progress snapshot when archive publication is implemented.
  ...(role === "reader"
    ? { writerStatusUrl: "http://127.0.0.1:8081/internal/audit-archive/status" }
    : {}),
});

const shutdown = () => {
  server.close();
  // close() keeps connections that are silent or mid-request; drop them so such a
  // client cannot hold the stop until the kubelet's SIGKILL.
  server.closeAllConnections();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
