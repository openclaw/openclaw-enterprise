import assert from "node:assert/strict";

// The certificate scenario changes the installation's shared HTTPS listener.
// Its Agent and cleanup must finish before later installation-wide work starts.
export async function runSelectedQaAgentScenarios({ selected, scenarios, independent, run }) {
  assert.equal(new Set(scenarios.map(([name]) => name)).size, scenarios.length);
  const chosen = scenarios.filter(([name]) => selected.includes(name));
  await independent(async (workers) => {
    const results = await Promise.allSettled(
      chosen
        .filter(([name]) => name !== "private-gateway-certificate")
        .map(([name, work]) => run(workers, name, work)),
    );
    const failures = results.filter(({ status }) => status === "rejected");
    if (failures.length) {
      throw new AggregateError(
        failures.map(({ reason }) => reason),
        "Independent QA Agent scenarios failed",
      );
    }
  });
  const certificate = chosen.find(([name]) => name === "private-gateway-certificate");
  if (certificate) {
    await run(undefined, ...certificate);
  }
}
