import { join } from "node:path";
import { chmod } from "node:fs/promises";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from "node:http";
import { request } from "node:https";
import { createControlledClock } from "./clock.ts";
import { createTlsMaterial } from "./process.ts";
import { startGitSmartHttpFixture } from "./git.ts";
import { createResourceScope, createTestResourceScope, type FixtureOwner } from "./resources.ts";
import { socketDirectory } from "../../helpers/socket-directory.ts";
import { waitFor } from "../../helpers/wait-for.ts";
import { serviceConfigurationData } from "./builders.ts";
import {
  acceptsPreparedGitToken,
  startPreparedGitFixture,
  startServiceListeners,
  writeSessionClientConfiguration,
} from "./service-resources.ts";

import type {
  ServiceConfig,
  ServiceLimits,
} from "../../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import { appFunction } from "./app-functions.ts";

type TlsMaterial = Awaited<ReturnType<typeof createTlsMaterial>>;
export function validateFixtureServiceConfiguration(
  validateServiceConfig: typeof import("../../../apps/controller/src/drivers/repo/access/configuration.ts").validateServiceConfig,
  directory: string,
  {
    limits,
    sessionPolicy,
  }: {
    limits?: Partial<ServiceLimits> | undefined;
    sessionPolicy: Pick<ServiceConfig["sessionPolicy"], "maximumDurationSeconds">;
  },
  gateway?: Partial<ServiceConfig["gateway"]>,
) {
  const configured = validateServiceConfig(
    serviceConfigurationData({
      gateway: {
        publicOrigin: "https://credentials.example.test",
        listen: "0.0.0.0:443",
        controlSocket: join(directory, "control.sock"),
      },
      sessionPolicy,
      ...(limits === undefined ? {} : { limits }),
    }),
  );
  // Test listeners may request a kernel-assigned port after production validation.
  return gateway === undefined
    ? configured
    : { ...configured, gateway: { ...configured.gateway, ...gateway } };
}

export async function createServiceConfiguration(
  t: FixtureOwner,
  limits: Partial<ServiceLimits> = {},
  gateway?: Partial<ServiceConfig["gateway"]>,
) {
  const validateServiceConfig = await appFunction(
    "drivers/repo/access/configuration",
    "validateServiceConfig",
  );
  const directory = await socketDirectory(t, "rcs-");
  await chmod(directory, 0o700);
  return validateFixtureServiceConfiguration(
    validateServiceConfig,
    directory,
    { limits, sessionPolicy: { maximumDurationSeconds: 172800 } },
    gateway,
  );
}

/** createServiceConfiguration with the gateway on an ephemeral loopback port. */
export async function createLoopbackServiceConfiguration(
  owner: FixtureOwner,
  limits?: Partial<ServiceLimits>,
) {
  return createServiceConfiguration(owner, limits, { listen: "127.0.0.1:0" });
}

export async function startServiceScope(t: FixtureOwner, limits: Partial<ServiceLimits>) {
  const resources = createTestResourceScope(t);
  const clock = (await appFunction("drivers/repo/access/clock", "createSystemClock"))();
  const tls = await createTlsMaterial(resources);
  const config = await createLoopbackServiceConfiguration(resources, limits);
  return { resources, clock, tls, config };
}

export type DefaultServiceFixture = Awaited<ReturnType<typeof startCredentialServiceFixture>>;

export async function startCredentialServiceFixture(
  t: FixtureOwner,
  options: {
    tls?: TlsMaterial;
    limits?: Partial<ServiceLimits>;
    gateway?: Partial<ServiceConfig["gateway"]>;
    pushRef?: string;
  } = {},
) {
  const resources = createResourceScope();
  try {
    const clock = createControlledClock();
    const tls = options.tls ?? (await createTlsMaterial(resources));
    const config = await createServiceConfiguration(resources, options.limits, options.gateway);
    let permits = 0;
    const git = await startGitSmartHttpFixture(resources, {
      authorize: acceptsPreparedGitToken,
      tls,
    });
    const { factory, sessionInput } = await startPreparedGitFixture(resources, {
      config,
      clock,
      beforeUse: async () => {
        permits++;
      },
      gitOrigin: git.origin,
      pushRef: options.pushRef,
    });
    const { service, listeners } = await startServiceListeners(resources, {
      config,
      clock,
      tls,
      factory,
      trustedUpstreamOrigins: factory.trustedUpstreamOrigins,
    });
    const opened = service.open(sessionInput(3600));
    const clientDirectory = await writeSessionClientConfiguration(resources, {
      opened,
      ca: tls.ca,
    });
    t.after(() => resources.close());
    return {
      clock,
      tls,
      config,
      factory,
      service,
      listeners,
      opened,
      clientDirectory,
      get permits() {
        return permits;
      },
      git,
    };
  } catch (error) {
    await resources.close(error);
    throw error;
  }
}

type GatewayFixture = {
  listeners: { address: { port: number } };
  tls: Pick<TlsMaterial, "ca">;
  config: Pick<ServiceConfig, "gateway">;
  opened: { bearer: string };
};
type GatewayRequestOptions = { method?: string; body?: unknown; headers?: OutgoingHttpHeaders };

export function gatewayRequest(
  fixture: GatewayFixture,
  target: string,
  { method = "GET", body, headers = {} }: GatewayRequestOptions = {},
) {
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }>(
    (resolve, reject: (reason: unknown) => void) => {
      const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const outgoing = request(
        {
          hostname: "127.0.0.1",
          port: fixture.listeners.address.port,
          path: target,
          method,
          ca: fixture.tls.ca,
          headers: {
            host: new URL(fixture.config.gateway.publicOrigin).host,
            authorization: `Bearer ${fixture.opened.bearer}`,
            ...(encoded
              ? { "content-type": "application/json", "content-length": encoded.length }
              : {}),
            ...headers,
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("end", () =>
            resolve({
              status: incoming.statusCode,
              headers: incoming.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
          incoming.once("error", reject);
        },
      );
      outgoing.setTimeout(10000, () => outgoing.destroy(new Error("fixture request timeout")));
      outgoing.once("error", reject);
      outgoing.end(encoded);
    },
  );
}

/**
 * One JSON request to the service's Unix-socket control API. `value` is the JSON body (none
 * when undefined); `headers` adds or replaces headers, such as x-admission-id. Resolves to
 * `{ status, body }` with the parsed JSON answer.
 */
export function controlRequest(
  socketPath: string,
  method: string,
  path: string,
  value?: unknown,
  headers: OutgoingHttpHeaders = {},
) {
  const body = value === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value));
  return new Promise<{ status: number | undefined; body: unknown }>(
    (resolve, reject: (reason: unknown) => void) => {
      const outgoing = httpRequest(
        {
          socketPath,
          method,
          path,
          agent: false,
          headers: {
            host: "localhost",
            "content-type": "application/json",
            "content-length": body.length,
            ...headers,
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("error", reject);
          incoming.once("end", () => {
            try {
              const answer: unknown = JSON.parse(Buffer.concat(chunks).toString());
              resolve({ status: incoming.statusCode, body: answer });
            } catch (error) {
              // A non-JSON answer rejects the request instead of throwing from the stream.
              reject(error);
            }
          });
        },
      );
      outgoing.once("error", reject);
      outgoing.end(body);
    },
  );
}

// Polls `check` every 10 ms until it returns a truthy value, and returns that value.
export function eventually<T>(
  check: () => T | undefined,
  {
    timeoutMs = 3000,
    description = "the expected fixture state",
  }: { timeoutMs?: number; description?: string } = {},
) {
  return waitFor(description, () => check() || undefined, { timeoutMs, intervalMs: 10 });
}
