import test, { type TestOptions } from "node:test";

import { requiresNativeAdminRouting } from "../helpers/harness-topology-k3d-real.mjs";
import {
  runNativeAdminScenario,
  runRestoreScenario,
  runSharedNativeScenario,
} from "../helpers/native-admin-browser.mjs";

const nativeAdminOptions: TestOptions = { ...requiresNativeAdminRouting, timeout: 1_200_000 };

test(
  "production native admin UI opens through OCC and preserves Agent boundaries",
  nativeAdminOptions,
  runNativeAdminScenario,
);

test(
  "two people share an embedded native Gateway with selective stream withdrawal",
  nativeAdminOptions,
  async (context) => {
    // The two worker entries must never consume work from the same installation concurrently.
    await context.test("shared chat and withdrawal", runSharedNativeScenario);
    await context.test(
      "continue a restored session across Gateway replacement",
      runRestoreScenario,
    );
  },
);
