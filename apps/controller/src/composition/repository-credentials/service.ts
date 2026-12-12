import type { Clock } from "../../drivers/repo/access/backend-contracts.ts";
import type { CredentialService } from "../../drivers/repo/access/service-contracts.ts";
import type { LoadedConfiguration } from "./contracts.ts";
import type { BoundListeners } from "../../drivers/repo/access/server.ts";

export interface RunningService {
  readonly service: CredentialService;
  readonly listeners: BoundListeners;
}

/** Start the service using its protected, operator-owned configuration. */
export async function startCredentialService(configurationPath: string): Promise<RunningService> {
  const [{ createSystemClock }, { loadConfiguration }] = await Promise.all([
    import("../../drivers/repo/access/clock.ts"),
    import("./config.ts"),
  ]);
  const clock = createSystemClock();
  const loaded = await loadConfiguration(configurationPath, clock);
  return runService(loaded, clock);
}

/** Trusted process composition, shared by the CLI and embedded process launchers. */
export async function runService(
  loaded: LoadedConfiguration,
  clock: Clock,
): Promise<RunningService> {
  const [{ createCredentialService }, { startListeners }] = await Promise.all([
    import("../../drivers/repo/access/service.ts"),
    import("../../drivers/repo/access/server.ts"),
  ]);
  const constructSession =
    "createPrepared" in loaded.factory
      ? (
          await import("../../drivers/repo/access/session-construction.ts")
        ).preparedSessionConstructor(loaded.factory)
      : (await import("../../drivers/repo/access/owned-session.ts")).ownedSessionConstructor({
          config: loaded.config,
          factory: loaded.factory,
          clock,
        });
  const service = createCredentialService(
    {
      config: loaded.config,
      factory: loaded.factory,
      clock,
    },
    constructSession,
  );
  let listeners: BoundListeners;
  try {
    // One JSON line per refused request (finding 2411), next to this process's other events.
    listeners = await startListeners({
      ...loaded,
      service,
      clock,
      log: (record) => process.stderr.write(`${JSON.stringify(record)}\n`),
    });
  } catch {
    await service.shutdown(loaded.config.limits.shutdownGraceMs);
    loaded.close();
    throw new Error("startup-failed");
  }
  let stopping = false;
  const shutdown = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    listeners.stopAdmission();
    const grace = loaded.config.limits.shutdownGraceMs;
    // Wall-time process guard is independent of provider callbacks and injected clocks.
    const pending = service.shutdown(grace);
    const forceExit = () => {
      process.stderr.write(
        `${JSON.stringify({ event: "shutdown", graceExpired: true, unresolved: true })}\n`,
      );
      loaded.close();
      process.exit(1);
    };
    let forced = setTimeout(forceExit, grace);
    void (async () => {
      try {
        const summary = await pending;
        if (!summary.graceExpired) {
          // Provider ownership has drained. Reserve a separate bounded window
          // for committing the original broker's terminal observations.
          clearTimeout(forced);
          forced = setTimeout(forceExit, 10_000);
        }
        await listeners.close();
        loaded.close();
        process.stdout.write(`${JSON.stringify({ event: "shutdown", ...summary })}\n`);
        clearTimeout(forced);
        process.exit(summary.graceExpired ? 1 : 0);
      } catch {
        process.stderr.write(
          `${JSON.stringify({ event: "shutdown", graceExpired: true, unresolved: true })}\n`,
        );
        loaded.close();
        process.exit(1);
      }
    })();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  const controls = Object.freeze<CredentialService>({
    open: (input) => service.open(input),
    status: (sessionId) => service.status(sessionId),
    close: (sessionId) => service.close(sessionId),
    shutdown: (graceMs) => service.shutdown(graceMs),
  });
  return Object.freeze({ service: controls, listeners });
}
