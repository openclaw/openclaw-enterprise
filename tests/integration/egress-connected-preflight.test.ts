import test from "node:test";
import { verifyCustodyFailures } from "./egress-connected-custody-observation-cases.ts";
import { registerConnectedEgressGatewayPreflightCases } from "./egress-connected-gateway-preflight-cases.ts";
import { registerConnectedEgressInputPreflightCases } from "./egress-connected-input-preflight-cases.ts";

registerConnectedEgressInputPreflightCases();

registerConnectedEgressGatewayPreflightCases();

test(
  "custody failures retain bounded last observations without supplier payloads",
  verifyCustodyFailures,
);
