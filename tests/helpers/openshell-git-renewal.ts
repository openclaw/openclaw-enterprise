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
  OpenShellSandboxResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { waitForAppliedProvider } from "./openshell-applied-provider.ts";

/** An anonymous or still-valid original token would make a successful Git read ambiguous. */
async function requirePrivateRepository(repository: string) {
  // A local issuer can forward the same TLS name through a loopback port.
  const port = process.env.OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_GIT_AGENT_GITHUB_LOOPBACK_PORT;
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

  await requirePrivateRepository(repository);
  const initial = await current();
  await waitForAppliedProvider(gateway, workspace, sandbox, initial.provider);
  await readRepositories();
  await waitForAppliedProvider(gateway, workspace, sandbox, initial.provider);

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
  await waitForAppliedProvider(gateway, workspace, sandbox, renewed.provider);
  await readRepositories();
  await waitForAppliedProvider(gateway, workspace, sandbox, renewed.provider);
}
