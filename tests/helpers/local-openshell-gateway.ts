import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import type { OpenShellGatewayClientOptions } from "../../apps/controller/src/backends/openshell/gateway-client.ts";

const execute = promisify(execFile);

export async function localOpenShellGatewayOptions(
  context: Pick<TestContext, "after">,
  kubectl: readonly string[],
  environment: NodeJS.ProcessEnv,
  namespace: string,
  port: number,
): Promise<OpenShellGatewayClientOptions> {
  return {
    endpoint: `https://127.0.0.1:${port}`,
    ...(await localOpenShellGatewayIdentity(context, kubectl, environment, namespace)),
  };
}

// Read only the disposable installation's administrative client identity. Never
// project it into an Agent; these private host files are removed with the test.
export async function localOpenShellGatewayIdentity(
  context: Pick<TestContext, "after">,
  kubectl: readonly string[],
  environment: NodeJS.ProcessEnv,
  namespace: string,
  signal?: AbortSignal,
): Promise<Omit<OpenShellGatewayClientOptions, "endpoint">> {
  const directory = await mkdtemp(join(tmpdir(), "oce-gateway-client-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let result;
  try {
    result = await execute(
      "kubectl",
      [...kubectl, "get", "secret", "openshell-client-tls", "-n", namespace, "-o", "json"],
      { env: environment, signal, timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
  } catch {
    signal?.throwIfAborted();
    // Do not attach subprocess output, which may contain private key material.
    throw new Error("Cannot read the disposable Gateway client identity.");
  }
  const { data }: { data?: Record<string, unknown> } = JSON.parse(result.stdout);
  for (const name of ["ca.crt", "tls.crt", "tls.key"]) {
    const value = data?.[name];
    if (typeof value === "string") {
      await writeFile(join(directory, name), Buffer.from(value, "base64"), { mode: 0o600 });
    } else {
      assert.equal(typeof value, "string", `Gateway client Secret is missing ${name}`);
    }
  }
  return {
    rootCertificatePath: join(directory, "ca.crt"),
    auth: {
      mode: "mtls",
      certificatePath: join(directory, "tls.crt"),
      privateKeyPath: join(directory, "tls.key"),
    },
  };
}
