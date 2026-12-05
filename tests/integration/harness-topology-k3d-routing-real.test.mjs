import assert from "node:assert/strict";
import test from "node:test";
import {
  arrangeProductionTopology,
  assertActualModelTurn,
  assertActualPublicGithubRead,
  assertGatewayWorkspaceReconnect,
  assertRoutedWorkspaceFileReads,
  assertRoutedWorkspaceFilesThroughOcc,
  assertRoutedWorkspaceModelTurn,
  deployPreviewPeer,
  kubectl,
  requiresGatewayRouting,
  resource,
  waitFor,
  waitForReadyGatewayPod,
} from "../helpers/harness-topology-k3d-real.mjs";

test(
  "production dedicated Codex consumes Envoy-routed workspace files through OCC",
  { ...requiresGatewayRouting, timeout: 1_200_000 },
  async (context) => {
    try {
      const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
        gatewayPassword: true,
        workspaceGateway: true,
        sandboxPreview: true,
        publicGithubRead: true,
      });
      const connection = await topology.workspaceGateway.connect(topology);
      // Trusted-proxy routing must retain password-authenticated direct loopback access.
      await assertActualModelTurn(topology);
      await assertActualPublicGithubRead(topology);
      const routeBefore = await resource(
        "httproute",
        topology.gatewayServiceName,
        topology.gatewayPlacement,
      );
      for (const verb of ["get", "create", "patch", "delete"]) {
        for (const resourceName of [
          "httproutes.gateway.networking.k8s.io",
          "securitypolicies.gateway.envoyproxy.io",
        ]) {
          const denied = await kubectl(
            "auth",
            "can-i",
            verb,
            resourceName,
            "--namespace",
            topology.gatewayPlacement,
            `--as=system:serviceaccount:${topology.platformNamespace}:${topology.apiAccount}`,
          ).catch(({ stdout }) => stdout);
          assert.equal(
            denied.trim(),
            "no",
            "the OCC API must not manage tenant routes or policies",
          );
        }
      }
      const proof = await assertRoutedWorkspaceFilesThroughOcc(topology, connection);
      context.diagnostic(
        "Real Envoy and Compute-created HTTPRoute passed four OCC file writes/reads and fresh native model consumption without API restart.",
      );
      await connection.assertSecurity();
      await connection.assertNodeAuthentication();
      const original = await connection.assertSandboxPreview();
      context.diagnostic(
        "Compute enrollment observed native pairing and reconnect; missing attachment upload support failed readiness. Forged proxy identity and operator escalation were denied.",
      );
      await connection.rotateApiKey(() => assertRoutedWorkspaceFileReads(topology, proof.files));
      await assertRoutedWorkspaceFileReads(topology, proof.files);
      const certificates = await connection.renewCertificate();
      assert.notEqual(certificates.previous.serialNumber, certificates.next.serialNumber);
      await assertRoutedWorkspaceFileReads(topology, proof.files);
      context.diagnostic(
        "Real Envoy rejected missing/invalid credentials and direct peers; key rotation and served certificate renewal preserved OCC access without restart.",
      );

      // Replace only the Pod: the stable route and Service must preserve the same workspace.
      const recoveryStartedAt = Date.now();
      const previousUid = topology.gatewayPod.metadata.uid;
      await kubectl(
        "delete",
        "pod",
        topology.gatewayPod.metadata.name,
        "--namespace",
        topology.gatewayPlacement,
        "--wait=true",
        "--timeout=120s",
      );
      topology.gatewayPod = await waitForReadyGatewayPod(
        topology,
        topology.revision.id,
        previousUid,
      );
      context.diagnostic(
        "Replacement Gateway Pod is Ready; waiting for its native workspace connection.",
      );
      await assertGatewayWorkspaceReconnect(topology, proof.files.get("AGENTS.md"));
      context.diagnostic(
        `Replacement Gateway read the retained workspace through native RPC after ${Date.now() - recoveryStartedAt} ms; checking OCC routing.`,
      );
      const routeAfter = await resource(
        "httproute",
        topology.gatewayServiceName,
        topology.gatewayPlacement,
      );
      assert.equal(routeAfter.metadata.uid, routeBefore.metadata.uid);
      assert.deepEqual(routeAfter.spec, routeBefore.spec);
      // Pod readiness does not prove route propagation or workspace-node reconnection.
      // Require the real OCC read path to recover before the strict continuity checks.
      await waitFor(
        "OCC workspace access after Gateway Pod replacement",
        async () => {
          const observed = await topology.workspaceRequest(
            "GET",
            `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/workspace/files/AGENTS.md`,
          );
          if (observed.status === 503 && observed.error?.code === "DEPENDENCY_UNAVAILABLE") {
            return undefined;
          }
          assert.equal(observed.status, 200, "the replacement must restore OCC workspace access");
          assert.deepEqual(observed.data, {
            name: "AGENTS.md",
            content: proof.files.get("AGENTS.md"),
          });
          return true;
        },
        60_000,
      );
      await assertRoutedWorkspaceFileReads(topology, proof.files);
      await assertRoutedWorkspaceModelTurn(topology, connection, proof.marker);
      await connection.assertNodeAuthentication();
      const recovered = await connection.assertSandboxPreview();
      assert.equal(recovered.origin, original.origin);
      const peer = await deployPreviewPeer(topology);
      const surviving = await peer.assertSandboxPreview();
      assert.notEqual(surviving.origin, recovered.origin);
      await topology.workspaceGateway.assertPublishedPreviews([recovered.origin, surviving.origin]);
      context.diagnostic(
        "Gateway Pod UID changed; unchanged route served four persisted files and a second fresh model session.",
      );
      // Delay actual removal after Kubernetes accepts DELETE. The worker must
      // retain the policy until the route is gone, then finish on retry.
      const preview = `${topology.gatewayServiceName}-sandbox`;
      const namespace = topology.gatewayPlacement;
      const route = await resource("httproute", preview, namespace);
      const hold = "tests.openclaw.dev/hold-preview";
      const patchRoute = (...operations) =>
        kubectl(
          "patch",
          "httproute",
          preview,
          "--namespace",
          namespace,
          "--type=json",
          "-p",
          JSON.stringify([
            { op: "test", path: "/metadata/uid", value: route.metadata.uid },
            ...operations,
          ]),
        );
      await patchRoute(
        { op: "test", path: "/metadata/resourceVersion", value: route.metadata.resourceVersion },
        {
          op: "add",
          path: "/metadata/finalizers",
          value: [...(route.metadata.finalizers ?? []), hold],
        },
      );
      try {
        const stopped = await topology.request(
          "POST",
          `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/stop`,
        );
        assert.equal(stopped.status, 202, JSON.stringify(stopped.error));
        await waitFor(
          "worker to withdraw the preview route",
          async () => (await resource("httproute", preview, namespace)).metadata.deletionTimestamp,
        );
        const policy = await resource("securitypolicy", preview, namespace);
        assert.equal(policy.metadata.deletionTimestamp, undefined);
      } finally {
        const held = await resource("httproute", preview, namespace);
        const index = held.metadata.finalizers.indexOf(hold);
        assert.ok(index >= 0);
        const path = `/metadata/finalizers/${index}`;
        await patchRoute({ op: "test", path, value: hold }, { op: "remove", path });
      }
      await waitFor("worker to remove stopped Agent routing", async () => {
        for (const [kind, name] of [
          ["service", topology.gatewayServiceName],
          ["httproute", topology.gatewayServiceName],
          ["httproute", `${topology.gatewayServiceName}-node`],
          ["securitypolicy", `${topology.gatewayServiceName}-node`],
          ["httproute", `${topology.gatewayServiceName}-sandbox`],
          ["securitypolicy", `${topology.gatewayServiceName}-sandbox`],
          ["networkpolicy", `${topology.gatewayServiceName}-sandbox`],
        ]) {
          const remaining = await kubectl(
            "get",
            kind,
            name,
            "--namespace",
            topology.gatewayPlacement,
            "--ignore-not-found=true",
            "-o",
            "name",
          );
          if (remaining.trim()) {
            return undefined;
          }
        }
        return true;
      });
      // Confirm withdrawal at the listener. The surviving Agent still needs the
      // chart's shared preview egress after Compute removes the first Agent's grants.
      await waitFor("Envoy to withdraw the stopped preview", async () =>
        (await recovered.get()).status === 404 ? true : undefined,
      );
      assert.equal((await surviving.get()).status, 200);
      await topology.workspaceGateway.assertPublishedPreviews([surviving.origin]);
    } catch (error) {
      // Emit the failure before Kubernetes teardown so the live run can be diagnosed promptly.
      process.stderr.write(`Gateway routing proof failed: ${error.message}\n`);
      throw error;
    }
  },
);
