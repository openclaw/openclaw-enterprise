import assert from "node:assert/strict";
import test from "node:test";

import { OpenShellDeploymentFailedError } from "../helpers/openshell-kubernetes-real.mjs";
import { preparePrivateModelInstallation } from "../helpers/openshell-sandbox-workflows.mjs";

test(
  "OpenShell reaches a private model and verifies its tool result through a Dedicated Harness",
  {
    skip: process.env.OCC_TEST_OPENSHELL_K3D_REAL !== "1" && "requires the OpenShell k3d fixture",
    timeout: 2_400_000,
  },
  async (t) => {
    const { peer, chat, stop, deploy, waitForDeployment } =
      await preparePrivateModelInstallation(t);
    async function verifyTurn(baseUrl: string) {
      await chat();
      await peer.assertToolRoundTrip(baseUrl);
    }

    // A successful startup probe does not establish that the Harness can run a tool.
    await verifyTurn(peer.ipUrl);
    await stop();

    // A second HTTPS listener on the same IP has no Template approval.
    const refused = await deploy(peer.unauthorizedUrl);
    assert.equal(refused.status, 409);
    assert.match(refused.error.message, /not approved.*Connection Template/);
    await peer.assertNoInjection();

    // Start with the closed port. Reusing the previous healthy route would succeed.
    // Then require a new TLS failure for the alias missing from the certificate.
    for (const baseUrl of [peer.unreachableUrl, peer.untrustedUrl]) {
      const pending = await deploy(baseUrl);
      assert.equal(pending.status, 202, JSON.stringify(pending.error));
      await assert.rejects(
        waitForDeployment(pending.data.id),
        (error) =>
          error instanceof OpenShellDeploymentFailedError &&
          /^RUNTIME_MODEL_PROBE_(FAILED|TIMEOUT)$/.test(error.code ?? ""),
      );
      // A failed startup probe can leave its revision selected for diagnostics.
      // Stop the retained Harness before replacing its managed credential route.
      await stop();
    }
    await peer.assertRejectedCertificate();

    // A later revision can use the same Source via Service DNS after the failed probes.
    const recovered = await deploy(peer.serviceUrl);
    assert.equal(recovered.status, 202, JSON.stringify(recovered.error));
    await waitForDeployment(recovered.data.id);
    await verifyTurn(peer.serviceUrl);
  },
);
