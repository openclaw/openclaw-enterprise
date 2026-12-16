import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";

import type { createQaAgent, createQaInstallation } from "./qa-installation.mjs";
import { registerQaSecret } from "./qa-secrets.ts";
import { waitFor } from "./qa-wait.ts";

export async function verifyQaTeamsRejection(
  fixture: Awaited<ReturnType<typeof createQaInstallation>>,
  agent: Awaited<ReturnType<typeof createQaAgent>>,
) {
  assert.equal(fixture.controlPlane, "kubernetes");
  assert.equal(agent.preset, "Codex");
  const base = `/namespaces/${agent.namespaceId}`;
  const agentPath = `${base}/agents/${agent.id}`;
  const configurationPath = `${base}/configurations/${agent.configurationId}`;
  const configuration = await fixture.api("GET", configurationPath);
  const previous = await fixture.api("GET", agentPath);
  const gateway = await fixture.pod(agent, "gateway");
  assert.ok(previous.activeRevisionId);

  // The non-existent app and password reach the real Microsoft OAuth service. A refusal must
  // leave the current revision serving, even though the operator saved the new draft.
  const password = randomBytes(24).toString("hex");
  registerQaSecret(password);
  const source = await fixture.api("POST", `${base}/credential-sources`, {
    name: `${agent.name}-invalid-teams-password`,
    type: "static",
    secret: password,
  });
  await fixture.api("PATCH", configurationPath, {
    values: {
      ...configuration.values,
      channels: {
        ...configuration.values.channels,
        msteams: {
          enabled: true,
          appId: randomUUID(),
          tenantId: randomUUID(),
          appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
          authType: "secret",
          dmPolicy: "disabled",
          groupPolicy: "disabled",
        },
      },
    },
    secretBindings: {
      ...configuration.secretBindings,
      MSTEAMS_APP_PASSWORD: { source: source.ref, delivery: { type: "env" } },
    },
  });
  // The Helm update can finish before Envoy serves the reserved OCC listener.
  await waitFor("Microsoft OAuth to reject the Teams credential through Envoy", async () => {
    let unavailable = false;
    // QA Agents run without a Sandbox, which OCC admits only as a development deployment.
    await assert.rejects(
      // Missing IDs return the same 400 locally, before OCC contacts Microsoft.
      fixture.api(
        "POST",
        `${agentPath}/deploy`,
        { development: true },
        {
          expectedErrorPath: "/channels/msteams/appPassword",
        },
      ),
      (error: Error) => {
        unavailable = error.message.endsWith("HTTP 503 (CHANNEL_CREDENTIAL_UNAVAILABLE)");
        return (
          unavailable ||
          error.message.endsWith("HTTP 400 (CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED)")
        );
      },
    );
    return !unavailable;
  });
  const current = await fixture.api("GET", agentPath);
  assert.equal(current.activeRevisionId, previous.activeRevisionId);
  assert.equal((await fixture.pod(agent, "gateway")).metadata.uid, gateway.metadata.uid);
  await fixture.record("Codex-teams-credential-rejection", {
    agentId: agent.id,
    activeRevisionId: current.activeRevisionId,
    gatewayPodUid: gateway.metadata.uid,
  });
}
