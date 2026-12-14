process.env.OCC_TEST_OPENSHELL_HARNESS = "openclaw";
const { registerPrivateModelTest } = await import("../helpers/openshell-sandbox-workflows.mjs");

registerPrivateModelTest();
