import test from "node:test";

process.env.OCC_TEST_OPENSHELL_HARNESS = "codex";
const { privateModelTestOptions, runPrivateModelTest } =
  await import("../helpers/openshell-sandbox-workflows.mjs");

test(
  "OpenShell codex reaches a private model by IP and Service DNS",
  privateModelTestOptions,
  runPrivateModelTest,
);
