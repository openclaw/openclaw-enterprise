import { describe, test } from "node:test";
import {
  publishesFileDeliveredCa,
  rebuildsLinkedHookPaths,
  removesPreviousHookCredentials,
} from "./workspace-node-supervisor-hook-cases.ts";
import {
  confinesManagedOpenShellWorker,
  preservesNativeCas,
  preservesNaturalNativeExitCode,
  refusesInvalidPrivatePort,
  refusesUnboundNativeIsolation,
  retiresNativeWorkerWithLatestEnvelope,
  stopsPendingNativeRenewal,
} from "./workspace-node-supervisor-native-cases.ts";
import {
  preservesSavedIdentityOnProviderReadFailure,
  restartsAndReapsIndependently,
  retiresNodeGroupWithLatestProjection,
  retriesSavedIdentityProbe,
  startsBeforeSetupAndReconnects,
  stopsBetweenRestarts,
} from "./workspace-node-supervisor-cases.ts";
import {
  acceptsLargeSetupOutput,
  servesHeldStatus,
  waitsForSetupBeforeStopping,
} from "./workspace-node-supervisor-setup-cases.ts";

// Every case creates its own temporary directory, child processes and dynamic ports,
// and spends most of its time waiting on supervision timers. Start the longest cases
// first so four concurrent slots finish near the longest single-case duration.
describe("workspace node supervisor", { concurrency: 4 }, () => {
  test(
    "managed OpenShell native worker owns filesystem isolation and denies direct exec",
    { timeout: 15_000 },
    confinesManagedOpenShellWorker,
  );
  test(
    "native worker refuses unbound writable-ancestor policies",
    { timeout: 15_000 },
    refusesUnboundNativeIsolation,
  );

  test(
    "Codex starts before the node setup file and the node reconnects after the code is removed",
    {
      timeout: 40_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    startsBeforeSetupAndReconnects,
  );

  test(
    "native provider renewal preserves a rolled-back envelope while retiring its node group",
    { timeout: 25_000, skip: process.platform !== "linux" && "Linux process groups are required." },
    retiresNativeWorkerWithLatestEnvelope,
  );

  test(
    "setup renewal preserves a rolled-back file projection while retiring its node group",
    {
      timeout: 20_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    retiresNodeGroupWithLatestProjection,
  );

  test(
    "provider read failures preserve a running saved-identity node",
    {
      timeout: 20_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    preservesSavedIdentityOnProviderReadFailure,
  );

  test(
    "operator stop cancels a pending native provider renewal",
    { timeout: 18_000, skip: process.platform !== "linux" && "Linux process groups are required." },
    stopsPendingNativeRenewal,
  );

  test(
    "workspace node and Codex restart independently and retire their process groups",
    {
      timeout: 15_000,
      // These are Linux container entrypoints. Darwin can report EPERM when a
      // process group contains only zombies, unlike the production kernel.
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    restartsAndReapsIndependently,
  );

  test(
    "a failed saved-identity probe is retried and the node starts without a code",
    {
      timeout: 20_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    retriesSavedIdentityProbe,
  );

  test(
    "each Codex start rebuilds the hook directory without following a planted link",
    {
      timeout: 15_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    rebuildsLinkedHookPaths,
  );

  test(
    "a Harness stopped during native setup lets setup finish before it exits",
    {
      timeout: 15_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    waitsForSetupBeforeStopping,
  );

  for (const topology of ["Compute-owned", "provider-owned"] as const) {
    test(
      `native worker preserves model-proxy and Gateway CAs when ${topology}`,
      { timeout: 15_000 },
      (t) => preservesNativeCas(t, topology),
    );
  }

  test(
    "Harness holds a failed native setup and serves the held check on the Compute status port",
    { timeout: 15_000 },
    servesHeldStatus,
  );

  test(
    "a stop with no running child exits at once",
    {
      timeout: 15_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    stopsBetweenRestarts,
  );

  test(
    "Codex hooks trust a file-delivered Gateway CA from the Harness HOME",
    {
      timeout: 15_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    publishesFileDeliveredCa,
  );

  test(
    "the first Codex start removes credentials left by an earlier Harness lifetime",
    {
      timeout: 15_000,
      skip: process.platform !== "linux" && "Run the container entrypoint test on Linux.",
    },
    removesPreviousHookCredentials,
  );

  test(
    "Harness starts its children after a native setup whose result outgrows a pipe buffer",
    { timeout: 15_000 },
    acceptsLargeSetupOutput,
  );

  test(
    "native provider wrapper preserves a natural child exit code",
    { timeout: 10_000 },
    preservesNaturalNativeExitCode,
  );

  test(
    "native worker refuses an invalid configured private port",
    { timeout: 10_000 },
    refusesInvalidPrivatePort,
  );
});
