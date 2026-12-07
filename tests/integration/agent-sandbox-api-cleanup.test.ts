import assert from "node:assert/strict";
import test from "node:test";
import {
  runSandboxApiWithCleanup,
  sandboxApiStatus,
} from "../helpers/agent-sandbox-api-cleanup.ts";

test("Agent Sandbox API keeps the primary error and reports a redacted cleanup refusal", async () => {
  const fakeValue = "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000001-v1";
  const previous = process.env.OCC_TEST_AGENT_SANDBOX_MODEL_KEY;
  process.env.OCC_TEST_AGENT_SANDBOX_MODEL_KEY = fakeValue;
  try {
    const status = sandboxApiStatus("Namespace deletion", {
      status: 409,
      body: {
        error: { code: "RESOURCE_CONFLICT", message: `Cannot delete; credential ${fakeValue}` },
      },
    });
    assert.ok(status.includes("HTTP 409 RESOURCE_CONFLICT"));
    assert.ok(!status.includes(fakeValue));
    await assert.rejects(
      runSandboxApiWithCleanup(
        async () => {
          throw new Error("Gateway did not become ready");
        },
        async () => {
          throw new Error(status);
        },
      ),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.errors[0].message, /Provisioning failed: Gateway did not become ready/);
        assert.match(error.errors[1].message, /Cleanup failed; preserve the disposable tenant/);
        assert.match(error.errors[1].message, /HTTP 409 RESOURCE_CONFLICT/);
        assert.ok(!error.errors[1].message.includes(fakeValue));
        return true;
      },
    );
    await assert.rejects(
      runSandboxApiWithCleanup(
        async () => {},
        async () => {
          throw new Error(status);
        },
      ),
      /Cleanup failed; preserve the disposable tenant/,
    );
  } finally {
    if (previous === undefined) {delete process.env.OCC_TEST_AGENT_SANDBOX_MODEL_KEY;}
    else {process.env.OCC_TEST_AGENT_SANDBOX_MODEL_KEY = previous;}
  }
});
