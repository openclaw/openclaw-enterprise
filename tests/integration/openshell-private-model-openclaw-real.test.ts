import test from "node:test";

process.env.OCC_TEST_OPENSHELL_HARNESS = "openclaw";
const { privateModelTestOptions, runPrivateModelTest } =
  await import("../helpers/openshell-sandbox-workflows.mjs");

test(
  "OpenShell openclaw reaches a private model by IP and Service DNS",
  privateModelTestOptions,
  runPrivateModelTest,
);
