import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "../../../apps/controller/src/drivers/repo/access/backend-contracts.ts";
import type { CredentialServiceOwner } from "../../../apps/controller/src/drivers/repo/access/internal-contracts.ts";
import type {
  BoundListeners,
  StartListenersOptions,
} from "../../../apps/controller/src/drivers/repo/access/server.ts";
import type {
  RepositoryCredentialSessionResult,
  ServiceConfig,
} from "../../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import { appFunction } from "./app-functions.ts";
import type { FixtureOwner } from "./resources.ts";
import { temporaryDirectory, type createTlsMaterial } from "./process.ts";
import { registryFixtureData } from "./registry/material.ts";
import { fixtureRepositoryId, fixtureRepository } from "./github.ts";

type FixtureClock = Clock & { advance?(milliseconds: number): Promise<void> };
type TlsMaterial = Awaited<ReturnType<typeof createTlsMaterial>>;

type ListenerOptions = Pick<StartListenersOptions, "config" | "factory"> & {
  clock: FixtureClock;
  tls: TlsMaterial;
  upstreamOrigins?: readonly string[] | undefined;
  trustedUpstreamOrigins?: StartListenersOptions["trustedUpstreamOrigins"];
  log?: StartListenersOptions["log"];
};

// These transport tests control the Worker socket and the Git upstream. The
// broker still opens a bound session, checks each request and obtains a permit
// over the wire. Worker issuance and settlement have separate PostgreSQL tests.
export async function startPreparedGitFixtureOwner(
  resources: FixtureOwner,
  socketPath: string,
  token: string,
  {
    clock = { wallNow: Date.now },
    beforeUse,
  }: {
    clock?: Pick<Clock, "wallNow">;
    beforeUse?: (() => Promise<void>) | undefined;
  } = {},
) {
  const owner = createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/prepared-git/use");
    const use = JSON.parse((await buffer(request)).toString());
    assert.match(use.requestDigestSha256, /^[0-9a-f]{64}$/);
    await beforeUse?.();
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        exchangeId: use.exchangeId,
        preparationAttemptId: "fixture-attempt",
        materialVersion: "fixture-version",
        sendStartBy: new Date(
          Math.min(Date.parse(use.deadlineAt), clock.wallNow() + 5000),
        ).toISOString(),
        value: token,
      }),
    );
  });
  resources.after(() => owner[Symbol.asyncDispose]());
  await once(owner.listen(socketPath), "listening");
}

export async function createPreparedGitFixtureFactory({
  config,
  clock,
  repository = fixtureRepository,
  pushRef = "refs/heads/agent-feature",
  gitOrigin,
}: {
  config: ServiceConfig;
  clock: Clock;
  repository?: string;
  pushRef?: string | undefined;
  gitOrigin?: string;
}) {
  const namespaceId = "namespace-fixture";
  const backendId = "github-fixture";
  const repositoryRef = "repo-a";
  const data = registryFixtureData({
    definitions: [
      { repositoryRef, repository, repositoryId: fixtureRepositoryId, pushRefAllowlist: [pushRef] },
    ],
    namespaceId,
    backendId,
    maximumDurationSeconds: config.sessionPolicy.maximumDurationSeconds,
  });
  const [validateRegistry, resolve, createFactory] = await Promise.all([
    appFunction("drivers/repo/github/access/registry", "validateGitHubRepositoryRegistry"),
    appFunction("drivers/repo/github/access/registry", "resolveGitHubRepositoryBinding"),
    appFunction(
      "drivers/repo/github/access/warm-registry-factory",
      "createPreparedGitHubRegistryFactory",
    ),
  ]);
  const registry = validateRegistry(data, backendId);
  const socketPath = join(dirname(config.gateway.controlSocket), "prepared-git-use.sock");
  const factory = createFactory({
    registry,
    socketPath,
    clock,
    gatewayOrigin: config.gateway.publicOrigin,
    limits: config.limits,
    ...(gitOrigin && { gitOrigin }),
  });
  const selection = { namespaceId, repositoryRef, profile: "git-write" };
  const expectedBinding = resolve(registry, selection).grant;
  const sessionInput = (durationSeconds: number) => ({
    ...selection,
    expectedBinding,
    durationSeconds,
    deadlineWallMs: clock.wallNow() + durationSeconds * 1000,
    preparedOnly: true as const,
  });
  return { factory, sessionInput, socketPath };
}

const fixtureGitToken = `ghs_${"p".repeat(36)}`;

export function acceptsPreparedGitToken(authorization: string | undefined) {
  return (
    authorization === `Basic ${Buffer.from("x-access-token:" + fixtureGitToken).toString("base64")}`
  );
}

export async function startPreparedGitFixture(
  resources: FixtureOwner,
  options: {
    config: ServiceConfig;
    clock: Clock;
    gitOrigin: string;
    pushRef?: string | undefined;
    beforeUse?: () => Promise<void>;
  },
) {
  const prepared = await createPreparedGitFixtureFactory(options);
  await startPreparedGitFixtureOwner(resources, prepared.socketPath, fixtureGitToken, options);
  return prepared;
}

async function shutdownService(service: CredentialServiceOwner, clock: FixtureClock) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const watchdog = new Promise<never>((_, reject: (reason: unknown) => void) => {
      timer = setTimeout(() => {
        Promise.resolve(clock.advance?.(1000)).then(
          () => reject(new Error("credential fixture shutdown exceeded its grace")),
          reject,
        );
      }, 1500);
    });
    const summary = await Promise.race([service.shutdown(1000), watchdog]);
    assert.equal(summary.graceExpired, false, "fixture shutdown grace expired");
    assert.equal(summary.disposedSessions, summary.closedSessions);
    assert.equal(summary.pendingActions, 0);
    assert.equal(summary.pendingCredentials, 0);
    assert.equal(summary.pendingAuxiliary, 0);
  } finally {
    clearTimeout(timer);
  }
}

export async function startServiceListeners(
  resources: FixtureOwner,
  {
    config,
    factory,
    clock,
    tls,
    upstreamOrigins,
    trustedUpstreamOrigins = new Set(upstreamOrigins),
    log,
  }: ListenerOptions,
) {
  const [{ createCredentialService }, startListeners] = await Promise.all([
    import("./service.ts"),
    appFunction("drivers/repo/access/server", "startListeners"),
  ]);
  const service = createCredentialService({ config, factory, clock });
  const lifetime: { listeners?: BoundListeners; closing: boolean } = { closing: false };
  // Registered first, so it runs last: teardown must have closed the listeners it started.
  resources.after(() =>
    assert.ok(lifetime.listeners === undefined || lifetime.closing, "listeners never closed"),
  );
  // Separate hooks retain every cleanup failure and keep upstreams alive for revocation.
  resources.after(() => {
    lifetime.closing = true;
    return lifetime.listeners?.close();
  });
  resources.after(() => shutdownService(service, clock));
  resources.after(() => lifetime.listeners?.stopAdmission());
  const listeners = await startListeners({
    config,
    tls,
    service,
    factory,
    trustedUpstreamOrigins,
    clock,
    upstreamCa: tls.ca,
    ...(log === undefined ? {} : { log }),
  });
  lifetime.listeners = listeners;
  return { service, listeners };
}

export async function writeSessionClientConfiguration(
  resources: FixtureOwner,
  { opened, ca }: { opened: RepositoryCredentialSessionResult; ca?: Uint8Array },
) {
  const writeClientConfiguration = await appFunction(
    "drivers/repo/github/access/client/config",
    "writeClientConfiguration",
  );
  const parent = await temporaryDirectory(resources, "rcs-client-");
  await chmod(parent, 0o700);
  const clientDirectory = join(parent, "session");
  await writeClientConfiguration(opened, clientDirectory, ca);
  return clientDirectory;
}
