import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  openShellProviderName,
  type OpenShellGateway,
} from "../../apps/controller/src/backends/openshell/backend.ts";

function required(name: string): string {
  const value = process.env[`OCC_TEST_OPENSHELL_TOKEN_SERVICE_${name}`];
  assert.ok(value, `Missing OpenShell TokenService test input: ${name}`);
  return value;
}

export function operatorTls() {
  return {
    certificatePath: required("OPERATOR_CERT_FILE"),
    privateKeyPath: required("OPERATOR_KEY_FILE"),
  };
}

export function openShellSourceBackend(sandbox: string | undefined, operator: boolean) {
  const endpoint = new URL(required("GATEWAY_ENDPOINT"));
  assert.equal(endpoint.protocol, "https:");
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname));
  return {
    type: "openshell",
    id: "openshell-token-service-gateway",
    drivers: { ...(sandbox && { sandbox }), token_service: "openshell" },
    configuration: {
      endpoint: endpoint.origin,
      rootCertificatePath: required("CA_FILE"),
      auth: {
        mode: "mtls",
        certificatePath: required("MANAGEMENT_CERT_FILE"),
        privateKeyPath: required("MANAGEMENT_KEY_FILE"),
      },
      ...(operator && { operatorTls: operatorTls() }),
    },
  };
}

export async function createSourceWorkspace(
  t: TestContext,
  gateway: OpenShellGateway,
  workspace: string,
  namespaceId: string,
) {
  const client = gateway.clientForNamespace(workspace);
  const { id: workspaceId } = await client
    .createWorkspace(
      workspace,
      { [MANAGED_BY_LABEL]: MANAGED_BY, "openclaw.dev/namespace-id": namespaceId },
      t.signal,
    )
    .catch((error: unknown) => {
      gateway.close();
      throw error;
    });
  assert.ok(workspaceId);
  return trackSourceWorkspace(t, gateway, workspace, workspaceId);
}

export function trackSourceWorkspace(
  t: TestContext,
  gateway: OpenShellGateway,
  workspace: string,
  workspaceId: string,
) {
  const client = gateway.clientForNamespace(workspace);
  const retainedSources: string[] = [];
  const retainedSecrets: { name: string; id: string }[] = [];
  t.after(async () => {
    try {
      const signal = AbortSignal.timeout(15_000);
      // Worker shutdown can close the client that created the Workspace.
      const cleanup = gateway.clientForNamespace(workspace);
      const current = await cleanup.getWorkspace(workspace, signal);
      if (current !== undefined) {
        assert.equal(
          current.id,
          workspaceId,
          "Cleanup owns only the Workspace created by this test.",
        );
        // The Worker fixture drops its database with the Agent still referencing
        // these Sources. Remove only its enrolled Providers in the verified Workspace.
        for (const sourceId of retainedSources) {
          const name = openShellProviderName(sourceId);
          await cleanup.deleteProvider(workspace, name, signal);
          await cleanup.deleteProviderProfile(workspace, name, signal);
        }
        for (const secret of retainedSecrets) {
          assert.ok(cleanup.getSecret && cleanup.deleteSecret);
          const stored = await cleanup.getSecret(workspace, secret.name, signal);
          assert.equal(stored?.id, secret.id, "Only remove this run's signing key");
          await cleanup.deleteSecret(workspace, secret.name, signal);
        }
        await cleanup.deleteWorkspace(workspace, signal);
        assert.equal(await cleanup.getWorkspace(workspace, signal), undefined);
      }
    } finally {
      gateway.close();
    }
  });
  return { client, workspaceId, retainedSources, retainedSecrets };
}
