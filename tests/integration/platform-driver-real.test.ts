import test from "node:test";
import { verifyPlatformDriver } from "../helpers/platform-driver-real.mjs";

test(
  "The Agent Gateway uses approved Platform contributions with a native Harness",
  {
    skip:
      process.env.OCC_TEST_GATEWAY_ROUTING_REAL !== "1" &&
      "Requires the prepared gateway-routing lane.",
    timeout: 1800000,
  },
  async (t) => {
    await verifyPlatformDriver(t);
  },
);
