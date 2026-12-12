import { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { createRecoveryFixture } from "../helpers/production-upgrade-recovery-fixture.ts";
import { createRecoveryTools } from "../helpers/production-upgrade-recovery-tools.ts";
import { registerStartupPreflightCases } from "./production-upgrade-startup-preflight-cases.ts";

// Every case owns its command server, state, and evidence directory. Three sibling
// cases can overlap while the existing nested groups keep their own limits.
await describe("production image upgrade startup preflight", { concurrency: 3 }, async () => {
  const repository = fileURLToPath(new URL("../..", import.meta.url));
  const tools = await createRecoveryTools(repository);
  const fixture = createRecoveryFixture(tools);

  registerStartupPreflightCases({ fixture, realHelm: tools.realHelm, repository });
});
