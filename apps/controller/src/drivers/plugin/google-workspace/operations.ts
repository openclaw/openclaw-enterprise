import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { normalizeConnectionDestinations } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

interface GoogleRoute {
  origin: string;
  path: string;
  method: string;
}
interface Catalog {
  operations: Record<string, GoogleRoute>;
}

// The account selection pins release.json, which in turn pins the operation catalog.
const directory = new URL(
  "../../../../plugins/oce-google-workspace/ai.openclaw.oce/",
  import.meta.url,
);
const releaseBytes = readFileSync(new URL("release.json", directory));
const googleRelease = asRecord(JSON.parse(releaseBytes.toString("utf8")));
const bytes = readFileSync(new URL("operations.json", directory));
if (createHash("sha256").update(bytes).digest("hex") !== googleRelease?.operationsSha256) {
  throw new Error("The Google Workspace operation catalog does not match the reviewed release.");
}
export const googleCatalog: Catalog = JSON.parse(bytes.toString("utf8"));

/** Service roots represented by the verified Google Workspace release, before account-specific grants. */
export const googleWorkspaceDestinations = normalizeConnectionDestinations(
  Object.values(googleCatalog.operations).map((operation) => {
    const root = operation.path.split("/")[1];
    if (!root || !/^[A-Za-z0-9_-]+$/.test(root)) {
      throw new Error("Google operation lacks a literal service path.");
    }
    return { host: new URL(operation.origin).hostname, path: "/" + root + "/**" };
  }),
);

/** The service-hosted fallback applies only to service/version pairs in the reviewed map. */
export function googleDiscoveryRoutes() {
  const root = "www.googleapis.com";
  const directory = "/discovery/v1/apis";
  const publicRequests = [{ host: root, path: directory }];
  for (const api of new Set(Object.keys(googleCatalog.operations).map((id) => id.split("/")[0]!))) {
    const [service, version] = api.split(":");
    if (!service || !version) {
      continue;
    }
    publicRequests.push(
      { host: root, path: directory + "/" + service + "/" + version + "/rest" },
      { host: service + ".googleapis.com", path: "/$discovery/rest" },
    );
  }
  return publicRequests;
}
