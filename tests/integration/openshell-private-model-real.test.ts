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
    const { peer, chat, stop, deploy } = await preparePrivateModelInstallation(t);
    async function verifyTurn(baseUrl: string) {
      await chat();
      await peer.assertToolRoundTrip(baseUrl);
    }

    // A successful startup probe does not establish that the Harness can run a tool.
    await verifyTurn(peer.ipUrl);
    await stop();

    // Start with the closed port. Reusing the previous healthy route would succeed.
    // Then require a new TLS failure for the alias missing from the certificate.
    for (const baseUrl of [peer.unreachableUrl, peer.untrustedUrl]) {
      await assert.rejects(
        deploy(baseUrl),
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
    await deploy(peer.serviceUrl);
    await verifyTurn(peer.serviceUrl);
  },
);
