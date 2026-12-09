import assert from "node:assert/strict";
import type {
  OpenShellGatewayClient,
  OpenShellProviderResponse,
  OpenShellSandboxResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { waitFor } from "./wait-for.ts";

/** Follow one receipt so a later update cannot satisfy an earlier version's check. */
export async function waitForAppliedProvider(
  gateway: OpenShellGatewayClient,
  workspace: string,
  sandbox: OpenShellSandboxResponse,
  provider: OpenShellProviderResponse,
) {
  assert.ok(provider.id && sandbox.id);
  const status = (receiptId?: string) =>
    gateway.getSandboxProviderStatus(
      workspace,
      sandbox.name,
      provider.name,
      AbortSignal.timeout(20_000),
      receiptId,
    );
  const initial = await status();
  const receiptId = initial.receipt?.receiptId;
  assert.ok(receiptId);
  assert.equal(initial.receipt?.desired?.providerResourceVersion, provider.resourceVersion);
  return waitFor(
    "the exact Provider version to reach the running Sandbox",
    async () => {
      const { state, receipt, observed, networkInstanceId } = await status(receiptId);
      assert.equal(receipt?.receiptId, receiptId);
      if (state !== "PROVIDER_READINESS_STATE_READY") {
        return undefined;
      }
      const desired = receipt?.desired;
      assert.ok(desired);
      assert.equal(desired.providerResourceVersion, provider.resourceVersion);
      assert.equal(receipt.provider, provider.name);
      assert.equal(receipt.workspace, workspace);
      assert.equal(desired.providerId, provider.id);
      assert.equal(desired.sandboxId, sandbox.id);
      assert.ok(
        observed?.credentialsInstalled &&
          observed.policyActive &&
          observed.launchEnvironmentInstalled,
      );
      assert.equal(observed.providerEnvRevision, desired.providerEnvRevision);
      assert.equal(observed.configRevision, desired.configRevision);
      assert.equal(observed.attachmentEpoch, desired.attachmentEpoch);
      assert.equal(observed.policyHash, desired.policyHash);
      return { desired, networkInstanceId };
    },
    { intervalMs: 1_000, timeoutMs: 120_000 },
  );
}
