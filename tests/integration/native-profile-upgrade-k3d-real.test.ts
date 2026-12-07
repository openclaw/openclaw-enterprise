import test from "node:test";

import type { NativeProfileUpgradeStage } from "../../scripts/ci/reporter-diagnostics.ts";
import { runNativeProfileUpgradeScenario } from "../helpers/native-profile-upgrade.ts";
import { requiresNativeAdminRouting } from "../helpers/harness-topology-k3d-real.mjs";

test(
  "pre-feature OCE installation upgrades the same retained Agent from shared to delegated native profiles",
  { ...requiresNativeAdminRouting, timeout: 1_800_000 },
  async (t) => {
    let stage: NativeProfileUpgradeStage | undefined;
    try {
      await runNativeProfileUpgradeScenario(t, (next) => {
        stage = next;
      });
    } catch (error) {
      if (
        stage &&
        !t.signal.aborted &&
        error instanceof Error &&
        !("openclawCiDiagnostic" in error)
      ) {
        // Preserve the original error, even if it cannot accept a diagnostic.
        Reflect.defineProperty(error, "openclawCiDiagnostic", {
          value: { kind: "native-profile-upgrade-failure", stage },
        });
      }
      throw error;
    }
  },
);
