import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import {
  openShellProviderName,
  SOURCE_ID_LABEL,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { providerClockSkewMs } from "../../apps/controller/src/drivers/repo/github/access/driver/lifetime.ts";
import type {
  OpenShellGatewayClient,
  OpenShellProviderResponse,
  OpenShellSandboxResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { sameOpenShellPolicy } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { openShellEffectivePolicyMatches } from "../../apps/controller/src/drivers/credential-proxy/openshell/pushed-provider.ts";
import { waitForAppliedProvider } from "./openshell-applied-provider.ts";

/** An anonymous or still-valid original token would make a successful Git read ambiguous. */
async function requirePrivateRepository(repository: string) {
  // A local issuer can forward the same TLS name through a loopback port.
  const port = process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_GITHUB_LOOPBACK_PORT;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      {
        hostname: port ? "127.0.0.1" : "github.com",
        port: port ? Number(port) : 443,
        servername: "github.com",
        headers: { host: "github.com" },
        path: `/${repository}.git/info/refs?service=git-upload-pack`,
        signal: AbortSignal.timeout(20_000),
      },
      resolve,
    ).on("error", reject);
  });
  response.resume();
  assert.equal(response.statusCode, 401, "Anonymous Git discovery must require authentication.");
  const time = Date.parse(response.headers.date ?? "");
  assert.ok(Number.isFinite(time), "GitHub must report its clock.");
  return time;
}

export async function verifyOpenShellGitRenewal(
  gateway: OpenShellGatewayClient,
  workspace: string,
  sandbox: OpenShellSandboxResponse,
  sourceId: string,
  repository: string,
  initialPolicy: Readonly<Record<string, unknown>>,
  readRepositories: () => Promise<void>,
  signal: AbortSignal,
) {
  const providerName = openShellProviderName(sourceId);
  async function current() {
    const provider = await gateway.getProvider(
      workspace,
      providerName,
      AbortSignal.timeout(20_000),
    );
    assert.ok(provider?.id);
    assert.equal(provider.labels[SOURCE_ID_LABEL], sourceId);
    assert.equal(provider.labels["openclaw.dev/token-service"], "openshell");
    assert.ok(gateway.getProviderRefreshStatus);
    const status = await gateway.getProviderRefreshStatus(
      workspace,
      providerName,
      "GITHUB_TOKEN",
      AbortSignal.timeout(20_000),
    );
    assert.equal(status?.providerId, provider.id);
    assert.equal(status?.strategy, "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_GITHUB_APP_INSTALLATION");
    const expiry = Date.parse(status?.expirationTime ?? "");
    assert.ok(expiry > Date.now(), "The native Provider must have a usable installation token.");
    return { provider, expiry };
  }

  const checkApplied = (provider: OpenShellProviderResponse) =>
    waitForAppliedGitProvider(gateway, workspace, sandbox, provider, initialPolicy);

  await requirePrivateRepository(repository);
  const initial = await current();
  await checkApplied(initial.provider);
  await readRepositories();
  await checkApplied(initial.provider);

  // Wait for the issuer clock to confirm that the original token has expired.
  const issuerExpiry = initial.expiry;
  await delay(Math.max(0, issuerExpiry + providerClockSkewMs - Date.now()), undefined, { signal });
  assert.ok(
    (await requirePrivateRepository(repository)) > issuerExpiry,
    "GitHub must consider the original token expired before the second read.",
  );
  const renewed = await current();
  assert.equal(renewed.provider.id, initial.provider.id);
  assert.ok(BigInt(renewed.provider.resourceVersion) > BigInt(initial.provider.resourceVersion));
  assert.ok(renewed.expiry > initial.expiry);
  await checkApplied(renewed.provider);
  await readRepositories();
  await checkApplied(renewed.provider);
}

/** Check continuity with the initially observed policy at a sampled generation.
 * This neither reconstructs the complete authorized grant set nor observes intervening rotations. */
export async function waitForAppliedGitProvider(
  gateway: OpenShellGatewayClient,
  workspace: string,
  sandbox: OpenShellSandboxResponse,
  provider: OpenShellProviderResponse,
  initialPolicy: Readonly<Record<string, unknown>>,
) {
  const { desired, networkInstanceId } = await waitForAppliedProvider(
    gateway,
    workspace,
    sandbox,
    provider,
  );
  assert.ok(gateway.getPolicyStatus && gateway.getSandboxConfig);
  const [loaded, effective, live] = await Promise.all([
    gateway.getPolicyStatus({ workspace, sandbox: sandbox.name }, AbortSignal.timeout(20_000)),
    gateway.getSandboxConfig(workspace, sandbox.name, AbortSignal.timeout(20_000)),
    gateway.getSandbox({ workspace, name: sandbox.name }, AbortSignal.timeout(20_000)),
  ]);
  assert.ok(live?.id && live.mainProcessInstanceId);
  assert.equal(live.id, sandbox.id);
  assert.equal(networkInstanceId, live.mainProcessInstanceId);
  assert.equal(desired.sandbox, live.name);
  assert.ok(desired.attachmentEpoch);
  assert.match(desired.providerEnvRevision, /^[1-9]\d*$/);
  assert.match(desired.configRevision, /^[1-9]\d*$/);
  assert.match(desired.policyHash, /^[0-9a-f]{64}$/);
  assert.equal(live.spec?.provider_attachment_epoch, desired.attachmentEpoch);
  const admission = live.configurationAdmission;
  assert.ok(
    admission?.state === 2 &&
      !admission.error &&
      typeof admission.instance_id === "string" &&
      admission.instance_id,
  );
  assert.ok(Number.isSafeInteger(loaded.version) && loaded.version > 0);
  assert.equal(admission.instance_id, effective.configuration_instance_id);
  assert.equal(admission.policy_version, loaded.version);
  assert.equal(admission.policy_hash, desired.policyHash);
  assert.equal(admission.config_revision, desired.configRevision);
  assert.equal(admission.provider_env_revision, desired.providerEnvRevision);
  assert.equal(live.mainProcessInstanceId, sandbox.mainProcessInstanceId);
  const attached = live.spec?.providers;
  assert.ok(Array.isArray(attached) && attached.includes(provider.name));
  assert.deepEqual(attached, sandbox.spec?.providers);
  assert.equal(loaded.state, "POLICY_STATUS_LOADED");
  assert.equal(loaded.activeVersion, loaded.version);
  assert.equal(effective.version, loaded.version);
  assert.equal(effective.configuration_admitted, true);
  assert.ok(!effective.configuration_error);
  assert.equal(effective.workspace, workspace);
  assert.equal(effective.provider_attachment_epoch, desired.attachmentEpoch);
  assert.equal(effective.provider_env_revision, desired.providerEnvRevision);
  assert.equal(effective.config_revision, desired.configRevision);
  assert.equal(effective.policy_hash, desired.policyHash);
  assert.ok(
    sameOpenShellPolicy(initialPolicy, loaded.policy),
    "The loaded Git policy changed during renewal.",
  );
  assert.ok(
    openShellEffectivePolicyMatches(initialPolicy, effective.policy, attached),
    "The effective Git policy changed during renewal.",
  );
  // The policy comparison normalizes this Gateway-derived marker. Verify it separately.
  const networks = asRecord(asRecord(effective.policy)?.network_policies);
  assert.ok(networks);
  for (const rule of Object.values(networks)) {
    const endpoints = asRecord(rule)?.endpoints;
    if (!Array.isArray(endpoints)) {
      continue;
    }
    for (const value of endpoints) {
      const endpoint = asRecord(value);
      if (endpoint?.credential_binding) {
        assert.equal(
          endpoint.provider_credentialed,
          true,
          "A bound endpoint lost credential delivery.",
        );
      }
    }
  }
}
