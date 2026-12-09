// The model lane prepares an independent PostgreSQL database, routing, runtime
// images and Codex seccomp. Run the same exclusive scenario as the QA selector.
if (process.env.OCC_TEST_HARNESS_K3D_REAL === "1") {
  Object.assign(process.env, {
    OCC_TEST_QA_MATRIX: "1",
    OCC_TEST_QA_INSTALLATION: "kubernetes",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_SCENARIOS: "platform-driver",
  });
  await import("./qa-matrix-real.test.mjs");
} else {
  const { test } = await import("node:test");
  test.skip("Platform Driver requires the Kubernetes model lane");
}
