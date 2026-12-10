import { managedInstalls } from "../managed-catalog.ts";

const install = managedInstalls.find(({ packageName }) => packageName === "oce-google-workspace");
if (!install || !("executable" in install)) {
  throw new Error("The reviewed Google Workspace CLI package is unavailable.");
}
export const managedGoogleInstall = install;
