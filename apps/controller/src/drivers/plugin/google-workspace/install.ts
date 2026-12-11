import { bundledReleases } from "../managed-catalog.ts";

const install = bundledReleases.find(({ packageName }) => packageName === "oce-google-workspace");
if (!install || !("executable" in install)) {
  throw new Error("The reviewed Google Workspace CLI package is unavailable.");
}
export const managedGoogleInstall = install;
