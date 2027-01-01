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
  runSharedNativeScenario,
);

// Separate top-level cases keep the production and fixture workers sequential.
test(
  "an embedded Agent continues a restored standalone session after Gateway replacement",
  nativeAdminOptions,
  runRestoreScenario,
);
